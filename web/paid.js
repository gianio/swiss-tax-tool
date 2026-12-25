// Return page after the Stripe checkout. It only wakes up the Taxtli tab, which
// verifies the payment itself; nothing shown or sent here unlocks anything.
(function () {
  "use strict";
  const ok = new URLSearchParams(location.search).get("status") === "success";
  document.getElementById("t").textContent = ok ? "Zahlung abgeschlossen" : "Zahlung abgebrochen";
  document.getElementById("m").textContent = ok
    ? "Wechseln Sie zurück zum Taxtli-Tab. Der Download startet dort automatisch. Dieses Fenster können Sie schliessen."
    : "Es wurde nichts belastet. Wechseln Sie zurück zum Taxtli-Tab, um es erneut zu versuchen.";
  try { const c = new BroadcastChannel("taxtli-payment"); c.postMessage(ok ? "success" : "cancelled"); c.close(); } catch (e) { /* tab polls anyway */ }
})();
