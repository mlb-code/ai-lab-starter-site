#!/usr/bin/env node
// Blog build for starter.ai-lab.co.il — zero dependencies, Node 22+.
// Reads blog/src/*.md + blog/queue.json, renders every "live" article to blog/<slug>/index.html,
// plus blog/index.html, blog/feed.xml, the blog section of sitemap.xml, and the article list in llms.txt.
// Deterministic: output depends only on the source files and queue.json (no clock reads).
// Usage: node tools/blog-build.mjs [--root=<repo dir>] [--check]
//   --check  validate only, write nothing (exit 1 on errors in live articles)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SITE = "https://starter.ai-lab.co.il";
export const GENERATOR = "ai-lab-blog-build";
const CTA_TYPES = ["learn", "private", "pro", "live"];
const WHATSAPP_PRIVATE = "https://wa.me/972546500795?text=%D7%94%D7%99%D7%99%2C%20%D7%90%D7%A0%D7%99%20%D7%9E%D7%A2%D7%95%D7%A0%D7%99%D7%99%D7%9F%20%D7%91%D7%A9%D7%99%D7%A2%D7%95%D7%A8%D7%99%D7%9D%20%D7%A4%D7%A8%D7%98%D7%99%D7%99%D7%9D%201-%D7%A2%D7%9C-1%20%D7%91-AI.%20%D7%90%D7%A4%D7%A9%D7%A8%20%D7%A4%D7%A8%D7%98%D7%99%D7%9D%3F";
const WHATSAPP_GENERAL = "https://wa.me/972546500795?text=%D7%94%D7%99%D7%99%2C%20%D7%99%D7%A9%20%D7%9C%D7%99%20%D7%A9%D7%90%D7%9C%D7%94%20%D7%A2%D7%9C%20%D7%94%D7%A7%D7%95%D7%A8%D7%A1";
const ALLOWED_EXTERNAL = ["claude.ai", "anthropic.com", "ai-lab.co.il"];

export function repoRoot(argv = process.argv) {
  const a = argv.find(x => x.startsWith("--root="));
  if (a) return path.resolve(a.slice(7));
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

// ---------------------------------------------------------------- escaping
export const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escAttr = s => esc(s).replace(/"/g, "&quot;");
const escXml = s => esc(s).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const jsonLd = obj => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;

// ---------------------------------------------------------------- dates
const HE_MONTHS = ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];
export const isDate = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
export const heDate = d => { const [y, m, dd] = d.split("-").map(Number); return `${dd} ב${HE_MONTHS[m - 1]} ${y}`; };
export const readingLabel = n => (n === 1 ? "דקת קריאה אחת" : `<span class="num">${n}</span> דקות קריאה`);
const isoTime = d => `${d}T06:00:00Z`;
const rfc822 = d => new Date(isoTime(d)).toUTCString().replace("GMT", "+0000");

// ---------------------------------------------------------------- frontmatter (small YAML subset)
function unquote(v) {
  v = v.trim();
  if (v.startsWith('"')) {
    const end = findClosingQuote(v, '"');
    try { return JSON.parse(v.slice(0, end + 1)); } catch { return v.slice(1, end); }
  }
  if (v.startsWith("'")) {
    const m = v.match(/^'((?:[^']|'')*)'/);
    return m ? m[1].replace(/''/g, "'") : v.slice(1);
  }
  v = v.replace(/\s+#.*$/, "").trim();
  if (v === "") return "";
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  return v;
}
function findClosingQuote(s, q) {
  for (let i = 1; i < s.length; i++) { if (s[i] === "\\") { i++; continue; } if (s[i] === q) return i; }
  return s.length - 1;
}
function inlineArray(v) {
  const inner = v.trim().replace(/^\[/, "").replace(/\]\s*(#.*)?$/, "");
  const out = []; let cur = "", q = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (q) { cur += c; if (c === "\\" && q === '"') { cur += inner[++i] ?? ""; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === ",") { if (cur.trim()) out.push(unquote(cur)); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(unquote(cur));
  return out;
}
function scalarOrBlock(raw, lines, i, indent) {
  // returns [value, nextIndex]; supports | and > block scalars
  const t = raw.trim();
  if (t === "|" || t === ">" || t === "|-" || t === ">-") {
    const buf = [];
    while (i < lines.length && (lines[i].trim() === "" || lines[i].search(/\S/) > indent)) { buf.push(lines[i]); i++; }
    const min = Math.min(...buf.filter(l => l.trim()).map(l => l.search(/\S/)));
    const body = buf.map(l => l.slice(Number.isFinite(min) ? min : 0));
    const text = t.startsWith("|") ? body.join("\n") : body.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ");
    return [text.trim(), i];
  }
  if (t.startsWith("[")) return [inlineArray(t), i];
  return [unquote(t), i];
}
export function parseFrontmatter(text) {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const m = src.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!m) return { data: {}, body: src };
  const lines = m[1].split("\n"), data = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) { i++; continue; }
    const km = line.match(/^([A-Za-z_][\w-]*):(.*)$/);
    if (!km) { i++; continue; }
    const key = km[1], rest = km[2];
    i++;
    if (rest.trim() !== "" && !rest.trim().startsWith("#")) { [data[key], i] = scalarOrBlock(rest, lines, i, 0); continue; }
    // block: list of scalars or list of maps
    const items = [];
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) { i++; continue; }
      const ind = l.search(/\S/);
      if (ind === 0) break;
      const im = l.match(/^(\s*)-\s?(.*)$/);
      if (!im) { i++; continue; }
      const itemIndent = im[1].length, first = im[2];
      i++;
      const mm = first.match(/^([A-Za-z_][\w-]*):(.*)$/);
      if (!mm) { items.push(scalarOrBlock(first, lines, i, itemIndent)[0]); continue; }
      const obj = {};
      let v; [v, i] = scalarOrBlock(mm[2], lines, i, itemIndent + 2); obj[mm[1]] = v;
      while (i < lines.length) {
        const l2 = lines[i];
        if (!l2.trim()) { i++; continue; }
        const ind2 = l2.search(/\S/);
        if (ind2 <= itemIndent) break;
        const m2 = l2.trim().match(/^([A-Za-z_][\w-]*):(.*)$/);
        i++;
        if (m2) { [v, i] = scalarOrBlock(m2[2], lines, i, ind2); obj[m2[1]] = v; }
      }
      items.push(obj);
    }
    data[key] = items;
  }
  return { data, body: src.slice(m[0].length) };
}

// ---------------------------------------------------------------- markdown
const PH = "\u0000";
export function inline(text, ctx = { links: [] }) {
  const store = [];
  const keep = html => `${PH}${store.push(html) - 1}${PH}`;
  let s = String(text);
  s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => keep(`<code>${esc(code.trim())}</code>`));
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, u) => keep(linkHtml(u, esc(u), ctx)));
  s = s.replace(/\[((?:[^\[\]]|\[[^\]]*\])+)\]\(\s*<?([^\s)>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, t, u) => keep(linkHtml(u, inline(t, { links: [] }), ctx)));
  s = esc(s);
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>");
  s = s.replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  for (let k = 0; k < 3 && s.includes(PH); k++) s = s.replace(new RegExp(`${PH}(\\d+)${PH}`, "g"), (_, n) => store[Number(n)]);
  return s;
}
function linkHtml(url, textHtml, ctx) {
  ctx.links?.push(url);
  const internal = url.startsWith("/") || url.startsWith("#") || url.startsWith(SITE) || url.startsWith("mailto:") || url.startsWith("tel:");
  const href = url.startsWith(SITE) ? url.slice(SITE.length) || "/" : url;
  return internal ? `<a href="${escAttr(href)}">${textHtml}</a>` : `<a href="${escAttr(url)}" target="_blank" rel="noopener">${textHtml}</a>`;
}

const RE = {
  fence: /^\s{0,3}(```|~~~)\s*([\w-]*)\s*$/,
  heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^\s{0,3}([-*_])(\s*\1){2,}\s*$/,
  quote: /^\s{0,3}>\s?/,
  list: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};
const splitRow = l => l.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));

export function markdown(md, ctx = { links: [], headings: [] }) {
  ctx.links ??= []; ctx.headings ??= [];
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  return blocks(lines, ctx);
}
function blocks(lines, ctx) {
  const out = [];
  let i = 0;
  const isBlockStart = l => RE.fence.test(l) || RE.heading.test(l) || RE.hr.test(l) || RE.quote.test(l) || RE.list.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(RE.fence))) {
      const buf = []; i++;
      while (i < lines.length && !RE.fence.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if ((m = line.match(RE.heading))) {
      const level = Math.min(Math.max(m[1].length, 2), 4); // body H1 is demoted to H2 (the page H1 is the title)
      const n = ctx.headings.length + 1;
      const id = `s${n}`;
      ctx.headings.push({ level, id, text: m[2] });
      out.push(`<h${level} id="${id}">${inline(m[2], ctx)}</h${level}>`);
      i++; continue;
    }
    if (RE.hr.test(line)) { out.push("<hr>"); i++; continue; }
    if (RE.quote.test(line)) {
      const buf = [];
      while (i < lines.length && lines[i].trim() && (RE.quote.test(lines[i]) || !isBlockStart(lines[i]))) { buf.push(lines[i].replace(RE.quote, "")); i++; }
      out.push(`<blockquote>${blocks(buf, ctx)}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
      const head = splitRow(line), aligns = splitRow(lines[i + 1]).map(c => c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "left" : "");
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const al = k => aligns[k] ? ` style="text-align:${aligns[k]}"` : "";
      out.push(`<div class="tbl"><table><thead><tr>${head.map((c, k) => `<th${al(k)}>${inline(c, ctx)}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, k) => `<td${al(k)}>${inline(r[k] ?? "", ctx)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (RE.list.test(line)) { i = list(lines, i, out, ctx); continue; }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !(buf.length && isBlockStart(lines[i])) && !(lines[i].includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]))) buf.push(lines[i++].trim());
    out.push(`<p>${inline(buf.join("\n"), ctx).replace(/\n/g, " ")}</p>`);
  }
  return out.join("\n");
}
function list(lines, i, out, ctx) {
  const first = lines[i].match(RE.list);
  const base = first[1].length, ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  let cur = null, sawBlank = false;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { sawBlank = true; i++; continue; }
    const m = l.match(RE.list), ind = l.search(/\S/);
    if (m && m[1].length <= base + 1 && /\d/.test(m[2]) === ordered) { cur = { lines: [m[3]], loose: sawBlank && items.length > 0 }; items.push(cur); sawBlank = false; i++; continue; }
    if (m && m[1].length <= base + 1) break;          // other list type at same level
    if (ind > base && cur) { cur.lines.push(l.slice(Math.min(ind, base + 2))); if (sawBlank) cur.loose = true; sawBlank = false; i++; continue; }
    if (!sawBlank && cur && !RE.heading.test(l) && !RE.quote.test(l) && !RE.fence.test(l)) { cur.lines.push(l.trim()); i++; continue; } // lazy continuation
    break;
  }
  const tag = ordered ? "ol" : "ul";
  const html = items.map(it => {
    const nested = it.lines.slice(1).some(l => RE.list.test(l) || !l.trim());
    if (!nested && !it.loose) return `<li>${inline(it.lines.join("\n"), ctx).replace(/\n/g, " ")}</li>`;
    const inner = blocks(it.lines, ctx);
    return `<li>${it.loose ? inner : inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1")}</li>`;
  }).join("");
  out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${html}</${tag}>`);
  return i;
}
export const plainText = html => html.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- data loading
export function readQueue(root) {
  const p = path.join(root, "blog", "queue.json");
  if (!fs.existsSync(p)) return [];
  const q = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!Array.isArray(q)) throw new Error("blog/queue.json must be a JSON array");
  return q;
}
export function writeQueue(root, queue) {
  return writeIfChanged(path.join(root, "blog", "queue.json"), JSON.stringify(queue, null, 2) + "\n");
}

export function loadArticles(root) {
  const dir = path.join(root, "blog", "src");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith(".md") && !f.startsWith("_") && !f.startsWith(".")).sort() : [];
  const articles = new Map();
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    const { data, body } = parseFrontmatter(raw);
    const fileSlug = f.replace(/\.md$/, "");
    const a = { file: `blog/src/${f}`, ...data, body, errors: [], warnings: [] };
    a.slug = typeof data.slug === "string" && data.slug ? data.slug : fileSlug;
    if (a.slug !== fileSlug) a.warnings.push(`slug "${a.slug}" differs from file name "${fileSlug}"`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a.slug)) a.errors.push(`slug "${a.slug}" must be English kebab-case`);
    if (!a.title) a.errors.push("missing title");
    if (!a.description) a.errors.push("missing description");
    if (typeof a.order !== "number" || !Number.isFinite(a.order)) a.errors.push("missing numeric order");
    if (!CTA_TYPES.includes(a.cta)) { if (a.cta) a.warnings.push(`unknown cta "${a.cta}", using "learn"`); a.cta = "learn"; }
    if (a.title && [...a.title].length > 60) a.warnings.push(`title is ${[...a.title].length} chars (target <= 60)`);
    if (a.description) { const n = [...a.description].length; if (n < 120 || n > 155) a.warnings.push(`description is ${n} chars (target 120-155)`); }
    if (!Array.isArray(a.keywords)) a.keywords = a.keywords ? [String(a.keywords)] : [];
    if (!Array.isArray(a.faq)) a.faq = [];
    a.faq = a.faq.filter(x => x && x.q && x.a);
    if (a.updated && !isDate(String(a.updated))) { a.warnings.push(`updated "${a.updated}" is not YYYY-MM-DD, ignored`); a.updated = null; }
    const ctx = { links: [], headings: [] };
    a.html = markdown(body, ctx);
    a.links = ctx.links; a.headings = ctx.headings;
    a.words = plainText(a.html).split(" ").filter(Boolean).length;
    if (typeof a.reading_minutes !== "number" || a.reading_minutes <= 0) a.reading_minutes = Math.max(1, Math.round(a.words / 180));
    if (!a.links.some(u => /^(https:\/\/starter\.ai-lab\.co\.il)?\/learn\/?/.test(u))) a.warnings.push("no internal link to /learn/");
    const ext = a.links.filter(u => /^https?:\/\//.test(u) && !u.startsWith(SITE)).filter(u => { try { const h = new URL(u).hostname; return !ALLOWED_EXTERNAL.some(d => h === d || h.endsWith("." + d)); } catch { return true; } });
    if (ext.length) a.warnings.push(`external links outside claude.ai/anthropic.com: ${ext.join(", ")}`);
    if (/!\[[^\]]*\]\(/.test(body)) a.warnings.push("contains images (not supported in the blog template)");
    if (articles.has(a.slug)) throw new Error(`duplicate slug "${a.slug}" (${articles.get(a.slug).file} and ${a.file})`);
    articles.set(a.slug, a);
  }
  return articles;
}

// Adds new articles to the queue as draft, refreshes order from frontmatter, keeps status/published_at.
export function syncQueue(queue, articles) {
  const bySlug = new Map(queue.map(e => [e.slug, e]));
  const out = queue.map(e => ({ slug: e.slug, order: e.order, status: e.status === "live" ? "live" : "draft", published_at: e.published_at ?? null }));
  for (const e of out) { const a = articles.get(e.slug); if (a && typeof a.order === "number") e.order = a.order; }
  for (const a of articles.values()) if (!bySlug.has(a.slug)) out.push({ slug: a.slug, order: typeof a.order === "number" ? a.order : 9999, status: "draft", published_at: null });
  out.sort((x, y) => (x.order - y.order) || x.slug.localeCompare(y.slug));
  return out;
}

// Live articles in publishing order (oldest first).
export function liveArticles(queue, articles, log = console) {
  const live = [];
  for (const e of queue) {
    if (e.status !== "live") continue;
    const a = articles.get(e.slug);
    if (!a) { log.warn(`! queue entry "${e.slug}" is live but blog/src/${e.slug}.md is missing — skipped`); continue; }
    if (!isDate(e.published_at)) throw new Error(`live entry "${e.slug}" has no valid published_at (YYYY-MM-DD)`);
    if (a.errors.length) throw new Error(`live article ${a.file} is invalid: ${a.errors.join("; ")}`);
    live.push({ ...a, published_at: e.published_at, modified: a.updated && a.updated > e.published_at ? a.updated : e.published_at });
  }
  live.sort((x, y) => x.published_at.localeCompare(y.published_at) || (x.order - y.order) || x.slug.localeCompare(y.slug));
  return live;
}

// ---------------------------------------------------------------- templates
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+Hebrew:wdth,wght@62.5..100,100..900&family=Noto+Sans+Hebrew:wdth,wght@62.5..100,100..900&family=Space+Mono:wght@400;700&display=swap" rel="stylesheet">`;
const ANALYTICS = `<script defer src="/assets/track.js"></script>
  <!-- Google tag (gtag.js) -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-F8LHTWZEMN"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', 'G-F8LHTWZEMN');
  </script>
  <!-- Meta Pixel (AI Lab), 10.12.2026: דפים ציבוריים בלבד, לא באזורים האישיים של תלמידים -->
  <script>
    !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
    fbq('init', '1494500642118868');
    fbq('track', 'PageView');
  </script>`;
const PUBLISHER = { "@type": "Organization", "@id": "https://ai-lab.co.il/#org", name: "AI Lab", url: "https://ai-lab.co.il", logo: { "@type": "ImageObject", url: `${SITE}/apple-touch-icon.png` } };
const AUTHOR = { "@type": "Person", "@id": `${SITE}/#meir`, name: "מאיר לביא", alternateName: "Meir Lavi", url: `${SITE}/#who`, jobTitle: "מנחה ומייסד AI Lab" };
const OG_IMAGE = `${SITE}/og-blog-2026-12.jpg`;

function head({ title, description, canonical, ogType, extraMeta = "", ld = [] }) {
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
  ${ANALYTICS}

  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="theme-color" content="#050605">
  <meta name="robots" content="index, follow, max-image-preview:large">
  <meta name="generator" content="${GENERATOR}">
  <link rel="canonical" href="${escAttr(canonical)}">

  <title>${esc(title)}</title>
  <meta name="description" content="${escAttr(description)}">

  <meta property="og:title" content="${escAttr(title)}">
  <meta property="og:description" content="${escAttr(description)}">
  <meta property="og:type" content="${ogType}">
  <meta property="og:url" content="${escAttr(canonical)}">
  <meta property="og:locale" content="he_IL">
  <meta property="og:site_name" content="AI Lab">
  <meta property="og:image" content="${OG_IMAGE}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escAttr(title)}">
  <meta name="twitter:description" content="${escAttr(description)}">
  <meta name="twitter:image" content="${OG_IMAGE}">
  <meta name="geo.region" content="IL">
  <meta name="author" content="מאיר לביא, AI Lab">${extraMeta}

  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="alternate" type="application/rss+xml" title="AI Lab Starter — מאמרים" href="${SITE}/blog/feed.xml">

  ${FONTS}
  <link rel="stylesheet" href="/blog/blog.css">

  ${ld.map(jsonLd).join("\n  ")}
</head>
<body>
`;
}
function nav(current) {
  return `<header class="nav" id="nav">
  <a href="/" class="logo">AI Lab <small>STARTER</small></a>
  <div class="right">
    <a href="/">הקורס החי בזום</a>
    <a href="/learn/">הקורסים המוקלטים</a>
    <a href="/blog/" class="keep"${current === "blog" ? ' aria-current="page"' : ""}>מאמרים</a>
    <a href="/learn/#price" class="cta">הקורסים והמחיר</a>
  </div>
</header>
`;
}
function footer(year) {
  return `<footer class="wrap">
  <div class="foot">
    <div>
      <div class="brand">AI Lab <small>STARTER</small></div>
      <p>קורסי AI מעשיים למבוגרים, בעברית, בלי רקע טכני. חי בזום או מוקלט ללמידה עצמית. מנחה: מאיר לביא.</p>
    </div>
    <div>
      <h4>יצירת קשר</h4>
      <a href="tel:054-6500795">054-6500795</a>
      <a href="mailto:meir@ai-lab.co.il">meir@ai-lab.co.il</a>
      <a href="${WHATSAPP_GENERAL}" target="_blank" rel="noopener">וואטסאפ</a>
    </div>
    <div>
      <h4>עוד</h4>
      <a href="/">הקורס החי בזום, 2,100 ₪</a>
      <a href="/learn/">הקורסים המוקלטים, מ-359 ₪</a>
      <a href="/blog/">כל המאמרים</a>
      <a href="https://my.starter.ai-lab.co.il/">כניסה לאזור האישי</a>
      <a href="https://ai-lab.co.il" target="_blank" rel="noopener">AI Lab לילדים ונוער, <span class="nw">גילאי 9 עד 17</span></a>
      <a href="https://news.ai-lab.co.il" target="_blank" rel="noopener">חדשות AI בעברית, <span class="nw">news.ailab</span></a>
    </div>
  </div>
  <div class="foot-b">
    <div>© <span id="year">${year}</span> AI Lab · מאיר לביא</div>
    <div class="mono">STARTER / BLOG / ${year}</div>
  </div>
</footer>
<script>document.getElementById('year').textContent = new Date().getFullYear();</script>
</body>
</html>
`;
}

// CTA blocks. Facts and prices follow llms.txt (source of truth). No promises, masculine singular.
const CTA = {
  learn: {
    tag: "הגרסה המוקלטת",
    h: "רוצה לעבור על זה צעד אחר צעד?",
    p: "ב-<b>Starter המוקלט</b> עוברים על הנושאים האלה בשיעורים קצרים: Claude ו-Projects, מסמכים וכתיבה, אקסל ונתונים, מצגות ואתר משלך. אחרי כל שיעור יש תרגיל על החומר שלך.",
    facts: ["<b>21</b> שיעורים קצרים", "כ-<b>150</b> דקות", "<b>359 ₪</b>", "גישה לתמיד"],
    acts: [["/learn/", "לקורס המוקלט", true], ["/", "או הקורס החי בזום", false]],
    fine: "דרוש מנוי Claude Pro (כ-<bdi dir=\"ltr\">$20</bdi> לחודש), נרכש ישירות מ-Anthropic ולא כלול במחיר.",
  },
  private: {
    tag: "שיעור פרטי",
    h: "מעדיף לעבור על זה עם מאיר, על החומר שלך?",
    p: "שיעור <b>1-על-1 בזום</b>, על מה שהכי דחוף לך עכשיו: המסמכים, הטבלאות או העסק שלך, בקצב שלך.",
    facts: ["<b>60</b> דקות", "<b>390 ₪</b> לשיעור", "כולל מע\"מ", "בזום, עם מאיר"],
    acts: [[WHATSAPP_PRIVATE, "לדבר על שיעור פרטי", true, true], ["/private/", "כל הפרטים על שיעור פרטי", false]],
    fine: "התיאום בוואטסאפ, 054-6500795.",
  },
  pro: {
    tag: "Starter Pro",
    h: "Claude Code לעבודה, בלי לכתוב קוד",
    p: "קורס מוקלט למתקדמים: Claude Code בתוך תיקייה במחשב שלך, על <b>עשרות מסמכים וטבלאות בבת אחת</b>, עם הרשאות, גיבויים, Connectors ואוטומציה שבועית.",
    facts: ["<b>20</b> שיעורים", "כ-<b>135</b> דקות", "<b>490 ₪</b>", "מק או ווינדוס"],
    acts: [["/learn/#c2", "לפרטים ולסילבוס", true], ["/learn/#c1", "מתחיל מאפס? Starter", false]],
    fine: "מומלץ אחרי Starter. דרוש Claude Pro ואפליקציית Claude Desktop (חינם).",
  },
  live: {
    tag: "הקורס החי",
    h: "ללמוד את זה בקבוצה קטנה, בזום",
    p: "חמישה מפגשים חיים עם מאיר, פעם בשבוע, ובכל מפגש משימה אמיתית עם Claude: עוזר אישי, מסמכים, אקסל, מצגות ואתר משלך.",
    facts: ["<b>5</b> מפגשים", "<b>45–55</b> דקות", "קבוצה קטנה", "<b>2,100 ₪</b>"],
    acts: [["/", "לפרטים על הקורס החי", true], ["/learn/", "או ללמוד לבד, מ-359 ₪", false]],
    fine: "כל מפגש מוקלט ועולה לאזור האישי תוך 24 שעות.",
  },
};
function ctaBlock(type) {
  const c = CTA[type] || CTA.learn;
  const acts = c.acts.map(([href, label, primary, ext]) => `<a href="${escAttr(href)}" class="btn${primary ? " acc" : ""}"${ext ? ' target="_blank" rel="noopener"' : ""}>${label}${primary ? ' <span class="ar">←</span>' : ""}</a>`).join("\n      ");
  return `<aside class="cta-box" id="cta" aria-label="${escAttr(c.tag)}">
    <span class="tag">${c.tag}</span>
    <h2>${c.h}</h2>
    <p>${c.p}</p>
    <ul class="facts">${c.facts.map(f => `<li>${f}</li>`).join("")}</ul>
    <div class="acts">
      ${acts}
    </div>
    <p class="fine">${c.fine}</p>
  </aside>`;
}

const crumbsLd = items => ({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items.map(([name, item], k) => ({ "@type": "ListItem", position: k + 1, name, item })) });

export function renderArticle(a, prev, next, year) {
  const canonical = `${SITE}/blog/${a.slug}/`;
  const pageTitle = `${a.title} | AI Lab Starter`;
  const ld = [
    {
      "@context": "https://schema.org", "@type": "Article",
      headline: [...a.title].slice(0, 110).join(""), description: a.description, image: [OG_IMAGE],
      datePublished: isoTime(a.published_at), dateModified: isoTime(a.modified),
      inLanguage: "he", author: AUTHOR, publisher: PUBLISHER,
      mainEntityOfPage: { "@type": "WebPage", "@id": canonical }, url: canonical,
      isPartOf: { "@type": "Blog", "@id": `${SITE}/blog/#blog`, name: "AI Lab Starter — מאמרים", url: `${SITE}/blog/` },
      ...(a.keywords.length ? { keywords: a.keywords.join(", ") } : {}),
      ...(a.audience ? { audience: { "@type": "Audience", audienceType: String(a.audience) } } : {}),
      wordCount: a.words, timeRequired: `PT${a.reading_minutes}M`,
    },
    crumbsLd([["ראשי", `${SITE}/`], ["מאמרים", `${SITE}/blog/`], [a.title, canonical]]),
  ];
  if (a.faq.length) ld.push({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: a.faq.map(f => ({ "@type": "Question", name: String(f.q), acceptedAnswer: { "@type": "Answer", text: String(f.a) } })) });
  const extraMeta = `
  <meta property="article:published_time" content="${isoTime(a.published_at)}">
  <meta property="article:modified_time" content="${isoTime(a.modified)}">
  <meta property="article:author" content="מאיר לביא">${a.keywords.length ? `\n  <meta name="keywords" content="${escAttr(a.keywords.join(", "))}">` : ""}`;
  const faq = a.faq.length ? `
  <section class="faqs" id="faq" aria-label="שאלות נפוצות">
    <h2>שאלות נפוצות</h2>
    <div class="faq">
${a.faq.map(f => `      <details><summary>${esc(f.q)}<i></i></summary><div class="a">${inline(String(f.a))}</div></details>`).join("\n")}
    </div>
  </section>` : "";
  const pn = (prev || next) ? `
  <nav class="pn" aria-label="מאמרים נוספים">
    ${prev ? `<a href="/blog/${prev.slug}/" rel="prev"><span>→ המאמר הקודם</span><b>${esc(prev.title)}</b></a>` : '<span class="ph"></span>'}
    ${next ? `<a href="/blog/${next.slug}/" rel="next" class="nx"><span>המאמר הבא ←</span><b>${esc(next.title)}</b></a>` : '<span class="ph"></span>'}
  </nav>` : "";
  const updatedLabel = a.modified !== a.published_at ? `עודכן ב-<time datetime="${a.modified}">${heDate(a.modified)}</time>` : `עודכן ב-<time datetime="${a.published_at}">${heDate(a.published_at)}</time>`;
  return head({ title: pageTitle, description: a.description, canonical, ogType: "article", extraMeta, ld }) + nav("article") + `
<main class="wrap">
  <nav class="crumbs" aria-label="פירורי לחם"><ol><li><a href="/">ראשי</a></li><li><a href="/blog/">מאמרים</a></li><li><span aria-current="page">${esc(a.title)}</span></li></ol></nav>

  <article class="article">
    <header class="bhero">
      <span class="k label acc">${a.audience ? `${esc(a.audience)} · ` : ""}מאמר</span>
      <h1>${esc(a.title)}</h1>
      <p class="lede">${esc(a.description)}</p>
      <div class="meta"><span><b>מאיר לביא</b></span><span>${updatedLabel}</span><span>${readingLabel(a.reading_minutes)}</span></div>
    </header>

    <div class="prose">
${a.html}
    </div>
${faq}

  ${ctaBlock(a.cta)}
${pn}
    <a href="/blog/" class="back">→ לכל המאמרים</a>
  </article>
</main>

` + footer(year);
}

export function renderIndex(live, year) {
  const canonical = `${SITE}/blog/`;
  const title = "מאמרים על AI ו-Claude לעבודה, בעברית | AI Lab Starter";
  const description = "מדריכים מעשיים בעברית על עבודה עם Claude ובינה מלאכותית: מסמכים, אקסל, אתר, Claude Code, ואיך לבחור דרך ללמוד AI. למבוגרים, בלי רקע טכני.";
  const list = [...live].reverse().sort((x, y) => y.published_at.localeCompare(x.published_at) || (x.order - y.order));
  const ld = [
    { "@context": "https://schema.org", "@type": "Blog", "@id": `${SITE}/blog/#blog`, name: "AI Lab Starter — מאמרים", url: canonical, description, inLanguage: "he", publisher: PUBLISHER, author: AUTHOR,
      blogPost: list.map(a => ({ "@type": "Article", headline: [...a.title].slice(0, 110).join(""), url: `${SITE}/blog/${a.slug}/`, datePublished: isoTime(a.published_at), dateModified: isoTime(a.modified), author: { "@type": "Person", name: "מאיר לביא" } })) },
    crumbsLd([["ראשי", `${SITE}/`], ["מאמרים", canonical]]),
  ];
  const items = list.length ? `<ol class="posts" reversed>
${list.map(a => `    <li class="post"><a href="/blog/${a.slug}/">
      <h2>${esc(a.title)}</h2>
      <p>${esc(a.description)}</p>
      <div class="pm"><time datetime="${a.published_at}">${heDate(a.published_at)}</time><span>${readingLabel(a.reading_minutes)}</span>${a.audience ? `<span class="aud">${esc(a.audience)}</span>` : ""}</div>
      <span class="go" aria-hidden="true">←</span>
    </a></li>`).join("\n")}
  </ol>` : `<p class="empty">המאמרים הראשונים עולים בקרוב. בינתיים אפשר להציץ ב<a href="/learn/" style="color:var(--acc);border-bottom:1px solid var(--acc)">קורסים המוקלטים</a>.</p>`;
  return head({ title, description, canonical, ogType: "website", ld }) + nav("blog") + `
<main class="wrap">
  <nav class="crumbs" aria-label="פירורי לחם"><ol><li><a href="/">ראשי</a></li><li><span aria-current="page">מאמרים</span></li></ol></nav>
  <header class="bhero">
    <span class="k label acc"><bdi>AI Lab Starter</bdi> · מאמרים · בעברית</span>
    <h1>מאמרים על עבודה עם AI.</h1>
    <p class="lede">מדריכים קצרים בעברית על Claude ועל עבודה יומיומית עם בינה מלאכותית: מסמכים, אקסל, אתר, Claude Code, ואיך לבחור דרך ללמוד. בלי רקע טכני.</p>
    ${list.length ? `<div class="meta"><span><span class="num">${list.length}</span> מאמרים</span><span><a href="/blog/feed.xml" style="border-bottom:1px solid var(--line-2)">RSS</a></span></div>` : ""}
  </header>
  ${items}
</main>

` + footer(year);
}

export function renderFeed(live) {
  const list = [...live].sort((x, y) => y.published_at.localeCompare(x.published_at) || (x.order - y.order));
  const last = list.length ? list.reduce((m, a) => (a.modified > m ? a.modified : m), list[0].modified) : null;
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>AI Lab Starter — מאמרים</title>
    <link>${SITE}/blog/</link>
    <atom:link href="${SITE}/blog/feed.xml" rel="self" type="application/rss+xml"/>
    <description>מדריכים מעשיים בעברית על עבודה עם Claude ובינה מלאכותית, למבוגרים בלי רקע טכני.</description>
    <language>he</language>${last ? `\n    <lastBuildDate>${rfc822(last)}</lastBuildDate>` : ""}
${list.map(a => `    <item>
      <title>${escXml(a.title)}</title>
      <link>${SITE}/blog/${a.slug}/</link>
      <guid isPermaLink="true">${SITE}/blog/${a.slug}/</guid>
      <pubDate>${rfc822(a.published_at)}</pubDate>
      <dc:creator>מאיר לביא</dc:creator>
      <description>${escXml(a.description)}</description>
    </item>`).join("\n")}
  </channel>
</rss>
`;
}

// Replaces only the /blog/ entries of sitemap.xml; everything else is kept byte-for-byte.
export function updateSitemap(xml, live) {
  const blogPrefix = `${SITE}/blog/`;
  const out = xml.replace(/\n?[ \t]*<url>\s*<loc>([^<]+)<\/loc>[\s\S]*?<\/url>/g, (block, loc) => (loc.trim().startsWith(blogPrefix) ? "" : block));
  if (!live.length) return out;
  const latest = live.reduce((m, a) => (a.modified > m ? a.modified : m), live[0].modified);
  const entry = (loc, lastmod, freq, prio) => `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>${freq}</changefreq>\n    <priority>${prio}</priority>\n  </url>`;
  const ordered = [...live].sort((x, y) => (x.order - y.order) || x.slug.localeCompare(y.slug));
  const blog = [entry(blogPrefix, latest, "weekly", "0.8"), ...ordered.map(a => entry(`${blogPrefix}${a.slug}/`, a.modified, "monthly", "0.7"))].join("\n");
  return out.replace(/\s*<\/urlset>/, `\n${blog}\n</urlset>`);
}

// Regenerates only the article list under the "## מאמרים בבלוג" heading of llms.txt (up to the next "## " heading);
// everything else is kept byte-for-byte. If the heading is missing, llms.txt is left untouched.
export const LLMS_BLOG_HEADING = "## מאמרים בבלוג";
export function updateLlms(text, live) {
  const marker = `\n${LLMS_BLOG_HEADING}\n`;
  const start = text.indexOf(marker);
  if (start === -1) return text;
  const bodyStart = start + marker.length;
  const rel = text.slice(bodyStart).search(/\n## /);
  const end = rel === -1 ? text.length : bodyStart + rel;
  const oneLine = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const newestFirst = [...live].sort((x, y) => y.published_at.localeCompare(x.published_at) || (y.order - x.order) || x.slug.localeCompare(y.slug));
  const items = newestFirst.map(a => `- [${oneLine(a.title).replace(/([\[\]])/g, "\\$1")}](${SITE}/blog/${a.slug}/): ${oneLine(a.description)}`);
  const body = ["", `- [כל המאמרים](${SITE}/blog/): הרשימה המלאה, מהחדש לישן`, ...items, ""].join("\n");
  return text.slice(0, bodyStart) + body + (rel === -1 ? "" : text.slice(end));
}

// ---------------------------------------------------------------- write
export function writeIfChanged(file, content) {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return true;
}

export function build({ root = repoRoot(), write = true, log = console } = {}) {
  const articles = loadArticles(root);
  for (const a of articles.values()) {
    for (const e of a.errors) log.warn(`✗ ${a.file}: ${e}`);
    for (const w of a.warnings) log.warn(`! ${a.file}: ${w}`);
  }
  const queue = syncQueue(readQueue(root), articles);
  const live = liveArticles(queue, articles, log);
  const year = live.length ? live[live.length - 1].published_at.slice(0, 4) : "2026";
  const outputs = new Map();
  outputs.set("blog/queue.json", JSON.stringify(queue, null, 2) + "\n");
  live.forEach((a, k) => outputs.set(`blog/${a.slug}/index.html`, renderArticle(a, live[k - 1], live[k + 1], year)));
  outputs.set("blog/index.html", renderIndex(live, year));
  outputs.set("blog/feed.xml", renderFeed(live));
  const smPath = path.join(root, "sitemap.xml");
  if (fs.existsSync(smPath)) outputs.set("sitemap.xml", updateSitemap(fs.readFileSync(smPath, "utf8"), live));
  const llmsPath = path.join(root, "llms.txt");
  if (fs.existsSync(llmsPath)) outputs.set("llms.txt", updateLlms(fs.readFileSync(llmsPath, "utf8"), live));

  // stale generated article pages (article moved back to draft or deleted)
  const liveSlugs = new Set(live.map(a => a.slug));
  const stale = [];
  const blogDir = path.join(root, "blog");
  if (fs.existsSync(blogDir)) for (const d of fs.readdirSync(blogDir).sort()) {
    const f = path.join(blogDir, d, "index.html");
    if (d === "src" || liveSlugs.has(d) || !fs.existsSync(f)) continue;
    if (fs.readFileSync(f, "utf8").includes(`<meta name="generator" content="${GENERATOR}">`)) stale.push(`blog/${d}/index.html`);
  }

  const changed = [];
  if (write) {
    for (const [rel, content] of outputs) if (writeIfChanged(path.join(root, rel), content)) changed.push(rel);
    for (const rel of stale) { fs.rmSync(path.join(root, rel)); try { fs.rmdirSync(path.dirname(path.join(root, rel))); } catch { /* not empty */ } changed.push(`${rel} (removed)`); }
  }
  return { articles, queue, live, outputs, stale, changed };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const check = process.argv.includes("--check");
  try {
    const r = build({ root: repoRoot(), write: !check });
    const drafts = r.queue.filter(e => e.status !== "live").length;
    console.log(`blog-build: ${r.articles.size} source files · ${r.live.length} live · ${drafts} draft`);
    if (check) console.log("check only — nothing written");
    else console.log(r.changed.length ? `changed:\n  ${r.changed.join("\n  ")}` : "no changes (output already up to date)");
  } catch (e) {
    console.error("blog-build failed:", e.message);
    process.exit(1);
  }
}
