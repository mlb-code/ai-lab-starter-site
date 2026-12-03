#!/usr/bin/env node
// Moves the next draft article to "live" and rebuilds the blog. Zero dependencies, Node 22+.
//
// Rules (checked on every run; the GitHub Action runs this daily at 06:00 UTC):
//   1. Launch batch: every draft with order <= 12 is published at once (first run after the launch).
//   2. Cadence: otherwise, the lowest-order draft is published only if the newest published_at
//      is at least 5 days before today (or nothing is live yet).
//   Drafts with validation errors (missing title/description/order, bad slug) are skipped.
//
// Flags:
//   --dry-run            print what would happen, write nothing, ping nothing
//   --force              publish the next draft now, ignoring the 5-day cadence
//   --today=YYYY-MM-DD   pretend today is this date (testing)
//   --notify             after publishing, ping IndexNow + Google right away
//   --notify-only URL..  only ping IndexNow + Google for the given URLs (used by the workflow after deploy)
//   --inspect            Search Console URL Inspection for all live blog URLs (report only)
//   --root=<dir>         repo root (default: parent of tools/)
// Env: GSC_SERVICE_ACCOUNT_JSON (optional; without it the Google step is skipped), GSC_SITE (optional property override)
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SITE, build, loadArticles, readQueue, syncQueue, writeQueue, repoRoot, isDate } from "./blog-build.mjs";

export const CADENCE_DAYS = 5;
export const LAUNCH_MAX_ORDER = 12;

const argv = process.argv.slice(2);
const flag = f => argv.includes(f);
const opt = k => (argv.find(a => a.startsWith(`--${k}=`)) || "").split("=")[1];
const ROOT = repoRoot(process.argv);

const todayUtc = () => new Date().toISOString().slice(0, 10);
const dayDiff = (from, to) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 864e5);
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const urlOf = slug => `${SITE}/blog/${slug}/`;

// ---------------------------------------------------------------- planning (pure)
export function plan(queue, articles, today, { force = false } = {}) {
  const live = queue.filter(e => e.status === "live");
  const lastDate = live.map(e => e.published_at).filter(isDate).sort().pop() || null;
  const skipped = [];
  const drafts = queue.filter(e => e.status !== "live").filter(e => {
    const a = articles.get(e.slug);
    if (!a) { skipped.push(`${e.slug}: no source file`); return false; }
    if (a.errors.length) { skipped.push(`${e.slug}: ${a.errors.join("; ")}`); return false; }
    return true;
  }).sort((x, y) => (x.order - y.order) || x.slug.localeCompare(y.slug));

  const launch = drafts.filter(e => e.order <= LAUNCH_MAX_ORDER);
  if (launch.length) return { action: "launch", publish: launch, lastDate, skipped, reason: `השקה: ${launch.length} מאמרים עם order <= ${LAUNCH_MAX_ORDER} עולים יחד` };
  if (!drafts.length) return { action: "none", publish: [], lastDate, skipped, reason: "אין טיוטות בתור" };
  const since = lastDate ? dayDiff(lastDate, today) : Infinity;
  if (force) return { action: "force", publish: [drafts[0]], lastDate, skipped, reason: `--force: מפרסם את ${drafts[0].slug} בלי לחכות` };
  if (since >= CADENCE_DAYS) return { action: "cadence", publish: [drafts[0]], lastDate, skipped, reason: lastDate ? `עברו ${since} ימים מהפרסום האחרון (${lastDate})` : "עדיין אין מאמרים באוויר" };
  return { action: "wait", publish: [], lastDate, skipped, nextDate: addDays(lastDate, CADENCE_DAYS), reason: `עברו ${since} ימים מהפרסום האחרון (${lastDate}); הבא בתור (${drafts[0].slug}) יעלה ב-${addDays(lastDate, CADENCE_DAYS)} או אחריו` };
}

// ---------------------------------------------------------------- IndexNow (Bing, Yandex, Seznam...; ChatGPT search uses Bing)
export async function indexNow(urls) {
  const keyFile = path.join(ROOT, "blog", "indexnow-key.txt");
  if (!fs.existsSync(keyFile)) { console.log("IndexNow: no blog/indexnow-key.txt — skipped"); return; }
  const key = fs.readFileSync(keyFile, "utf8").trim();
  try {
    const r = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host: new URL(SITE).host, key, keyLocation: `${SITE}/${key}.txt`, urlList: urls }),
    });
    console.log(`IndexNow: HTTP ${r.status} for ${urls.length} URLs${r.status === 200 || r.status === 202 ? " ✓" : " (not critical)"}`);
  } catch (e) { console.log("IndexNow failed (not critical):", e.message); }
}

// ---------------------------------------------------------------- Google (service account, no deps)
async function googleToken(sa, scope) {
  const now = Math.floor(Date.now() / 1000);
  const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({ iss: sa.client_email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(sa.private_key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${unsigned}.${sig}` });
  const data = await res.json();
  if (!data.access_token) throw new Error("Google auth failed: " + JSON.stringify(data).slice(0, 200));
  return data.access_token;
}
function serviceAccount() {
  const raw = process.env.GSC_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { console.log("Google: GSC_SERVICE_ACCOUNT_JSON is not valid JSON — skipped"); return null; }
}
// The domain property sc-domain:ai-lab.co.il covers starter.ai-lab.co.il; a URL-prefix property also works.
const SITE_CANDIDATES = () => [process.env.GSC_SITE, "sc-domain:ai-lab.co.il", `${SITE}/`].filter(Boolean);
async function pickProperty(token) {
  try {
    const r = await fetch("https://searchconsole.googleapis.com/webmasters/v3/sites", { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return { site: SITE_CANDIDATES()[0], note: `sites.list HTTP ${r.status}` };
    const entries = (await r.json()).siteEntry || [];
    for (const c of SITE_CANDIDATES()) { const e = entries.find(s => s.siteUrl === c); if (e) return { site: c, permission: e.permissionLevel }; }
    return { site: null, note: `the service account sees: ${entries.map(e => `${e.siteUrl} (${e.permissionLevel})`).join(", ") || "no properties"}` };
  } catch (e) { return { site: SITE_CANDIDATES()[0], note: e.message }; }
}
export async function notifyGoogle(urls) {
  const sa = serviceAccount();
  if (!sa) { console.log("Google: no GSC_SERVICE_ACCOUNT_JSON secret — skipped (IndexNow + sitemap still work)"); return; }
  let token;
  try { token = await googleToken(sa, "https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/indexing"); }
  catch (e) { console.log("Google:", e.message, "— skipped"); return; }
  const prop = await pickProperty(token);
  if (!prop.site) console.log(`Google: no Search Console property for ${SITE} available to ${sa.client_email} — sitemap submit skipped (${prop.note})`);
  else {
    // 1. (re)submit the sitemap — needs Owner or Full permission on the property
    try {
      const r = await fetch(`https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(prop.site)}/sitemaps/${encodeURIComponent(`${SITE}/sitemap.xml`)}`, { method: "PUT", headers: { Authorization: `Bearer ${token}` } });
      console.log(`Google sitemap submit (${prop.site}${prop.permission ? `, ${prop.permission}` : ""}): HTTP ${r.status}${r.ok ? " ✓" : ` — ${(await r.text()).slice(0, 160)}`}`);
    } catch (e) { console.log("Google sitemap submit failed:", e.message); }
  }
  // 2. Indexing API URL_UPDATED — needs the service account as Owner of the property + the Indexing API enabled in its GCP project
  for (const url of urls) {
    try {
      const r = await fetch("https://indexing.googleapis.com/v3/urlNotifications:publish", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ url, type: "URL_UPDATED" }) });
      if (r.ok) { console.log(`Google Indexing API: ${url} ✓`); continue; }
      const t = await r.text();
      console.log(`Google Indexing API: ${url} HTTP ${r.status}${r.status === 403 ? " (service account is not Owner, or the Indexing API is not enabled)" : ""} — ${t.slice(0, 160).replace(/\s+/g, " ")}`);
      if (r.status === 403 || r.status === 429) break;
    } catch (e) { console.log("Google Indexing API failed:", e.message); break; }
  }
}
async function inspect() {
  const sa = serviceAccount();
  const live = readQueue(ROOT).filter(e => e.status === "live");
  const urls = [`${SITE}/blog/`, ...live.sort((a, b) => b.published_at.localeCompare(a.published_at)).map(e => urlOf(e.slug))].slice(0, 25);
  if (!sa) { console.log("inspect: no GSC_SERVICE_ACCOUNT_JSON — skipped"); return; }
  let token;
  try { token = await googleToken(sa, "https://www.googleapis.com/auth/webmasters.readonly"); }
  catch (e) { console.log("inspect:", e.message, "— skipped"); return; }
  const prop = await pickProperty(token);
  if (!prop.site) { console.log(`inspect: no property available (${prop.note})`); return; }
  const rows = [];
  for (const url of urls) {
    const r = await fetch("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ inspectionUrl: url, siteUrl: prop.site, languageCode: "en-US" }) });
    if (!r.ok) { rows.push(`| ${url} | HTTP ${r.status} | | |`); if (r.status === 429 || r.status === 403) break; continue; }
    const s = (await r.json()).inspectionResult?.indexStatusResult || {};
    rows.push(`| ${url.replace(SITE, "")} | ${s.verdict === "PASS" ? "✅ באינדקס" : s.verdict === "NEUTRAL" ? "⏳ לא באינדקס" : s.verdict || "?"} | ${s.coverageState || ""} | ${s.lastCrawlTime ? s.lastCrawlTime.slice(0, 10) : "עדיין לא נסרק"} |`);
  }
  const md = `# סטטוס אינדוקס — בלוג Starter (${todayUtc()})\nנכס: \`${prop.site}\`\n\n| כתובת | מצב | coverageState | נסרק לאחרונה |\n|---|---|---|---|\n${rows.join("\n")}\n`;
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}

function setOutput(k, v) { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); }

async function notifyAll(urls) {
  const all = [...new Set([...urls, `${SITE}/blog/`])];
  await indexNow(all);
  await notifyGoogle(all);
}

// ---------------------------------------------------------------- main
async function main() {
  if (flag("--inspect")) return inspect();
  if (flag("--notify-only")) {
    const urls = argv.filter(a => /^https:\/\//.test(a) && a.startsWith(SITE));
    if (!urls.length) { console.log("notify-only: no URLs given — nothing to do"); return; }
    return notifyAll(urls);
  }
  const dry = flag("--dry-run");
  const today = opt("today") || todayUtc();
  if (!isDate(today)) throw new Error(`bad --today value "${today}"`);

  const articles = loadArticles(ROOT);
  const queue = syncQueue(readQueue(ROOT), articles);
  const p = plan(queue, articles, today, { force: flag("--force") });
  const liveCount = queue.filter(e => e.status === "live").length;
  console.log(`blog-publish-next ${dry ? "(dry run) " : ""}— today ${today} · ${articles.size} source files · ${liveCount} live · ${queue.length - liveCount} draft`);
  for (const s of p.skipped) console.log(`  ! skipped draft ${s}`);
  console.log(`  → ${p.action}: ${p.reason}`);
  for (const e of p.publish) console.log(`    + ${e.order}. ${e.slug} → ${urlOf(e.slug)}`);
  const upcoming = queue.filter(e => e.status !== "live" && !p.publish.includes(e)).sort((x, y) => x.order - y.order);
  if (upcoming.length) {
    const first = p.publish.length ? addDays(today, CADENCE_DAYS) : (p.nextDate || today);
    console.log(`  queue after this run (${upcoming.length} drafts), earliest dates if the cron runs daily:`);
    upcoming.slice(0, 30).forEach((e, k) => console.log(`    ${addDays(first, k * CADENCE_DAYS)}  ${e.order}. ${e.slug}${articles.get(e.slug)?.errors.length ? "  (invalid — will be skipped)" : ""}`));
  }
  setOutput("published", String(dry ? 0 : p.publish.length));
  if (dry) { setOutput("urls", ""); return; }

  for (const e of p.publish) { e.status = "live"; e.published_at = today; }
  writeQueue(ROOT, queue);
  const r = build({ root: ROOT });
  console.log(`build: ${r.live.length} live${r.changed.length ? `; changed: ${r.changed.join(", ")}` : "; no file changes"}`);
  const urls = p.publish.map(e => urlOf(e.slug));
  setOutput("urls", urls.join(" "));
  if (urls.length && flag("--notify")) await notifyAll(urls);
  else if (urls.length) console.log("notify: skipped (run with --notify, or the workflow pings after the deploy)");
}

main().catch(e => { console.error("blog-publish-next failed:", e.message); process.exit(1); });
