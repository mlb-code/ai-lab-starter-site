/* מעקב לחיצות ופניות ל-GA4 (G-F8LHTWZEMN). לא נוגע בקישורים; כל כשל כאן נבלע ולא שובר כפתור או טופס. */
(function () {
  function send(name, params) {
    try {
      if (typeof window.gtag !== 'function') return;
      var p = params || {};
      p.transport_type = 'beacon';
      window.gtag('event', name, p);
    } catch (e) { /* לעולם לא לשבור את הדף */ }
  }
  function section(el) {
    try {
      if (el.closest('footer')) return 'footer';
      if (el.closest('header,.nav,#nav')) return 'header';
      var s = el.closest('section[id]');
      return s ? s.id : 'page';
    } catch (e) { return 'page'; }
  }
  function label(el) {
    try { return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40); } catch (e) { return ''; }
  }
  // פיקסל מטא (1494500642118868): נטען ב-<head> של הדפים הציבוריים. אם אינו בדף, לא קורה כלום.
  function pixel(name, params) {
    try { if (typeof window.fbq === 'function') window.fbq('track', name, params || {}); } catch (e) { /* שקט */ }
  }
  var BUY = {
    'starter-self-paced': { name: 'Starter — ללמוד לבד, בקצב שלך', value: 359 },
    'starter-claude-code': { name: 'Starter Pro: Claude Code לעבודה', value: 490 },
    'starter-bundle': { name: 'החבילה: שני הקורסים', value: 690 }
  };
  window.alTrack = send;
  window.alTrackSection = section;

  document.addEventListener('click', function (ev) {
    try {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a) return;
      var h = a.getAttribute('href') || '';
      if (h.indexOf('wa.me/972546500795') !== -1) {
        send('whatsapp_click', { cta_section: section(a), cta_label: label(a) });
      } else if (h.indexOf('my.starter.ai-lab.co.il/buy/') !== -1) {
        // 13.12.2026: כל כפתור רכישה (קורס Starter, Starter Pro, החבילה) → begin_checkout ב-GA4 + InitiateCheckout בפיקסל מטא.
        // מחיר מחירון (בלי קופון). כשמחיר משתנה מעדכנים גם כאן (וב-PRICES של learn/index.html).
        var slug = (h.split('/buy/')[1] || '').split(/[?#/]/)[0];
        var prod = BUY[slug];
        if (prod && !ev.defaultPrevented) {
          send('begin_checkout', { cta_section: section(a), cta_label: label(a), item_name: slug, value: prod.value, currency: 'ILS', items: [{ item_id: slug, item_name: prod.name, price: prod.value, quantity: 1 }] });
          pixel('InitiateCheckout', { content_name: prod.name, content_ids: [slug], content_type: 'product', value: prod.value, currency: 'ILS', num_items: 1 });
        }
      } else if (h.indexOf('my.starter.ai-lab.co.il/student') !== -1) {
        send('login_click', { cta_section: section(a) });
      }
    } catch (e) { /* שקט */ }
  }, true);
})();
