/*
 * Download paywall (TWINT / credit card via Stripe Checkout).
 *
 * Mode (config.js, APP_CONFIG.paywall):
 *   apiUrl set  -> HARD: XML and PDF need a payment, the preview is masked.
 *   soft: true  -> test phase: the dialog appears for the barcode PDF only and
 *                  can be skipped. Used until apiUrl is configured.
 *   neither     -> no dialog.
 * `?paywall=demo` simulates a payment, and is ignored in hard mode.
 *
 * Hard flow: payment/worker.js creates the Stripe session and later asks
 * Stripe whether it is paid. Checkout runs in a second window because the
 * statement only exists in this tab's memory. This tab polls the worker, so
 * it does not depend on the second window reporting back.
 *
 * A purchase covers one statement (same account and tax year) for
 * `validDays`: corrections and repeated downloads are included, also after a
 * reload. For that a receipt (Stripe session id, random reference, salted
 * hash of the statement's source) stays in localStorage. No tax data is ever
 * sent; only the random reference.
 *
 * All statements are generated in the browser, so a technically skilled user
 * can bypass any gate here. Accepted in exchange for "no upload".
 */
(function (root) {
  "use strict";
  const cfg = (root.APP_CONFIG && root.APP_CONFIG.paywall) || {};
  const api = String(cfg.apiUrl || "").replace(/\/+$/, "");
  const hard = !!api;
  const demo = !hard && /[?&]paywall=demo\b/.test(location.search);
  const soft = !hard && !demo && !!cfg.soft;
  const PRICE = cfg.priceChf || "10.00", DAYS = cfg.validDays || 30, KEY = "est-receipts-v1";
  let context = "", unlocked = null, skipped = false;

  const active = () => (hard || demo) && (unlocked === null || unlocked !== context);
  const gated = (kind) => active() || (soft && !skipped && kind === "pdf");
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const random = () => hex(crypto.getRandomValues(new Uint8Array(12)));
  const digest = async (salt, text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|" + text))));

  // ---- receipts -----------------------------------------------------------
  function receipts() {
    try {
      const min = Date.now() - DAYS * 864e5;
      return (JSON.parse(localStorage.getItem(KEY)) || []).filter((r) => r && r.t > min);
    } catch (e) { return []; }
  }
  function store(list) { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { /* private mode */ } }
  async function remember(id, ref, ctx) {
    const salt = random();
    store(receipts().concat({ id, ref, salt, h: await digest(salt, ctx), t: Date.now() }));
  }

  async function call(path, opts) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(api + path, Object.assign({ credentials: "omit", referrerPolicy: "no-referrer", signal: ctl.signal }, opts));
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "payment");
      return j;
    } finally { clearTimeout(timer); }
  }
  async function isPaid(id, ref) {
    const j = await call(`/verify?id=${encodeURIComponent(id)}&ref=${ref}`);
    return !!j.paid && Date.now() / 1000 - j.created < DAYS * 86400;
  }

  // Which statement is on screen. Restores an earlier purchase of the same one.
  async function setContext(text) {
    context = text;
    if (!hard || !active()) return;
    await restore(text);
  }
  async function restore(ctx) {
    for (const r of receipts().reverse()) {
      if ((await digest(r.salt, ctx)) !== r.h) continue;
      try { if (await isPaid(r.id, r.ref)) { unlocked = ctx; return true; } } catch (e) { /* offline: stays locked */ }
    }
    return false;
  }

  // ---- dialog ---------------------------------------------------------------
  function requireUnlock(kind) {
    if (!gated(kind || "pdf")) return Promise.resolve(true);
    return new Promise((resolve) => {
      const ctx = context, before = document.activeElement;
      const t = document.createElement("template");
      t.innerHTML = `
        <div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="payTitle">
          <div class="modal">
            <h2 id="payTitle">Steuerauszug herunterladen</h2>
            <p class="pay-price"><strong>CHF ${PRICE}</strong> <span>einmalig für diesen Steuerauszug, kein Abo</span></p>
            ${demo ? '<div class="banner warn" style="margin:10px 0"><span class="ico mi mi-info"></span><div><strong>Demo-Modus:</strong> es wird keine echte Zahlung ausgelöst.</div></div>' : ""}
            ${soft ? '<div class="banner info" style="margin:10px 0"><span class="ico mi mi-info"></span><div><strong>Testphase:</strong> Der Download ist im Moment noch kostenlos. Sie können ohne Zahlung weiterfahren.</div></div>' : ""}
            <ul class="checklist">
              <li>PDF mit Barcode und XML für Ihre Steuersoftware</li>
              <li>Korrekturen und erneuter Download ${DAYS} Tage inbegriffen (gleiches Konto, gleiches Steuerjahr, dieser Browser)</li>
              <li>Ihre Steuerdaten bleiben auf Ihrem Gerät. Übermittelt wird nur eine Zufallsreferenz.</li>
            </ul>
            <div class="pay-methods">
              <button class="pay-btn twint" type="button" data-m="twint"><span class="pm-logo">TWINT</span><span>Mit TWINT bezahlen</span></button>
              <button class="pay-btn card" type="button" data-m="card"><span class="pm-logo">VISA · MC</span><span>Mit Kreditkarte bezahlen</span></button>
            </div>
            <div class="pay-status muted-note" aria-live="polite"></div>
            <p class="muted-note">Mit der Zahlung akzeptieren Sie die <a href="agb.html" target="_blank" rel="noopener">AGB</a>. Lassen Sie diesen Tab während der Zahlung offen.</p>
            <div class="actions" style="justify-content:flex-end"><button class="btn ghost" type="button" data-x>Abbrechen</button>${soft ? '<button class="btn primary" type="button" data-skip>Kostenlos weiter<span class="mi mi-arrow"></span></button>' : ""}</div>
          </div>
        </div>`;
      const ov = t.content.firstElementChild;
      document.body.appendChild(ov);
      const status = ov.querySelector(".pay-status");
      const buttons = ov.querySelectorAll(".pay-btn");
      const enable = (on) => buttons.forEach((b) => (b.disabled = !on));
      const sessions = []; // every checkout opened from this dialog
      let done = false, timer = null, checking = false, channel = null;

      const close = (ok) => {
        if (done) return;
        done = true; clearInterval(timer);
        if (channel) channel.close();
        document.removeEventListener("visibilitychange", check);
        ov.remove(); if (before && before.focus) before.focus();
        resolve(ok);
      };
      const succeed = async () => {
        unlocked = ctx; status.textContent = "✓ Bezahlt – Download startet …";
        setTimeout(() => close(true), 500);
      };
      async function check() {
        if (done || checking || !sessions.length) return;
        checking = true;
        try {
          for (const s of sessions) if (await isPaid(s.id, s.ref)) { clearInterval(timer); await succeed(); return; }
        } catch (e) { /* network hiccup: next round */ }
        finally { checking = false; }
      }

      ov.querySelector("[data-x]").addEventListener("click", () => close(false));
      ov.addEventListener("keydown", (e) => { if (e.key === "Escape") close(false); });
      const skip = ov.querySelector("[data-skip]");
      if (skip) skip.addEventListener("click", () => { skipped = true; close(true); });

      buttons.forEach((btn) => btn.addEventListener("click", async () => {
        const method = btn.dataset.m;
        enable(false);
        if (soft) {
          status.textContent = "Die Zahlung ist in der Testphase noch nicht aktiv – der Download ist kostenlos.";
          setTimeout(() => { skipped = true; close(true); }, 1400);
          return;
        }
        if (demo) { status.textContent = "Simuliere Zahlung …"; setTimeout(succeed, 900); return; }

        // Open the window inside the click, or popup blockers step in.
        const win = window.open("", "_blank");
        status.textContent = "Zahlungsseite wird geöffnet …";
        const ref = random();
        try {
          const s = await call("/checkout", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref, method, returnUrl: new URL("paid.html", location.href.split(/[?#]/)[0]).href }) });
          if (!/^https:\/\//.test(s.url) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(s.url)) throw new Error("url");
          if (done) { if (win) win.close(); return; }
          sessions.push({ id: s.id, ref });
          // Kept before paying: if this tab is lost, the purchase is still found.
          await remember(s.id, ref, ctx);
          if (win) { try { win.opener = null; } catch (e) { /* ignore */ } win.location.href = s.url; }
          status.innerHTML = 'Bitte im anderen Fenster bezahlen. Der Download startet danach hier automatisch. <a target="_blank" rel="noopener">Zahlungsseite öffnen</a>';
          status.querySelector("a").href = s.url;
          clearInterval(timer); timer = setInterval(check, 3000);
          enable(true);
        } catch (e) {
          if (win) win.close();
          status.textContent = "Die Zahlung konnte nicht gestartet werden. Es wurde nichts belastet. Bitte Internetverbindung prüfen und erneut versuchen.";
          enable(true);
        }
      }));

      if (hard) {
        document.addEventListener("visibilitychange", check);
        if (typeof BroadcastChannel !== "undefined") {
          channel = new BroadcastChannel("taxtli-payment");
          channel.onmessage = (e) => {
            if (e.data === "success") check();
            else if (!done) status.textContent = "Zahlung abgebrochen. Sie können es erneut versuchen.";
          };
        }
        // A payment completed just after the dialog was closed earlier.
        restore(ctx).then((ok) => { if (ok && !done) succeed(); });
      }
      (skip || buttons[0]).focus();
    });
  }

  root.SQPay = { requireUnlock, setContext, isLocked: active, isSoft: () => soft, priceChf: PRICE };
})(typeof self !== "undefined" ? self : this);
