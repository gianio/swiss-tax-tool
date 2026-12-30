"use strict";
// Browser-only app glue. Everything runs client-side; the Content-Security-
// Policy in index.html prevents any request to a foreign server.
pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";

const $ = (id) => document.getElementById(id);
const CANTONS = {
  AG: "Aargau", AI: "Appenzell Innerrhoden", AR: "Appenzell Ausserrhoden", BE: "Bern",
  BL: "Basel-Landschaft", BS: "Basel-Stadt", FR: "Freiburg", GE: "Genf", GL: "Glarus",
  GR: "Graubünden", JU: "Jura", LU: "Luzern", NE: "Neuenburg", NW: "Nidwalden", OW: "Obwalden",
  SG: "St. Gallen", SH: "Schaffhausen", SO: "Solothurn", SZ: "Schwyz", TG: "Thurgau", TI: "Tessin",
  UR: "Uri", VD: "Waadt", VS: "Wallis", ZG: "Zug", ZH: "Zürich",
};
const DEFAULT_FX = { USD: "0.80", EUR: "0.93", CAD: "0.58", DKK: "0.125", GBP: "1.08", SEK: "0.083", NOK: "0.080", JPY: "0.0055", XAU: "3400" };

let txns = null, cashBalances = [], account = {}, currencies = [], sourceLabel = "";
let importSkipped = [], importWarnings = [];
let table = null;
let lastXml = null, lastCfg = null;
let bankName = ""; // detected bank, used for the file name only

const chf = (n) => new Intl.NumberFormat("de-CH", { style: "currency", currency: "CHF", maximumFractionDigits: 2 }).format(n || 0);
const num = (n, d = 0) => new Intl.NumberFormat("de-CH", { minimumFractionDigits: d, maximumFractionDigits: d }).format(n || 0);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---- chrome ----------------------------------------------------------------
$("themeToggle").addEventListener("click", () => {
  const root = document.documentElement, cur = root.getAttribute("data-theme");
  const dark = cur ? cur === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.setAttribute("data-theme", dark ? "light" : "dark");
});
SQConsent.show();
$("howPrice").textContent = SQPay.isLocked() ? `CHF ${SQPay.priceChf} pro Steuerauszug.` : "Zurzeit kostenlos.";
$("showConsent").addEventListener("click", () => SQConsent.show(true));

// Card stages: 1 file, 2 column check, 3 details, 4 result. The progress bar
// shows the user's four steps; the column check still belongs to step 1.
const LEFT = { 1: "noch ca. 3 Min.", 2: "noch ca. 2–3 Min.", 3: "noch ca. 2 Min.", 4: "fast fertig" };
function progress(step) {
  document.querySelectorAll("#stepper li").forEach((li) => {
    const s = +li.dataset.step;
    li.classList.toggle("active", s === step);
    li.classList.toggle("done", s < step);
  });
  $("progressText").textContent = `Schritt ${step} von 4 · ${LEFT[step]}`;
}
function setStep(n) {
  progress({ 1: 1, 2: 1, 3: 2, 4: 3 }[n]);
  // Once started, only the current task stays on screen.
  document.body.classList.toggle("working", n > 1);
  $("srcCard").classList.toggle("collapsed", n > 2);
  if (n > 2) $("srcSummary").textContent = $("parseStatus").textContent.replace(/^✓\s*/, "") || "Werte manuell erfasst.";
}
function showErr(id, msg) { const el = $(id); el.textContent = msg; el.hidden = !msg; }
function resetAfterSource() {
  setStep(1);
  ["mapCard", "manualCard", "formCard", "resultCard"].forEach((id) => ($(id).hidden = true));
  $("dashboardHost").innerHTML = "";
  lastXml = null; cashBalances = []; account = {}; importSkipped = []; importWarnings = []; txns = null; reparse = null; bankName = "";
  if (!$("f_institution").dataset.touched) $("f_institution").value = "Musterbank AG";
}

// ---- intro & progress -------------------------------------------------------
$("startBtn").addEventListener("click", () => $("fileInput").click());
$("changeFile").addEventListener("click", () => $("fileInput").click());

// ---- step 1: file ------------------------------------------------------------
const dz = $("dropzone"), fi = $("fileInput");
dz.addEventListener("click", () => fi.click());
dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fi.click(); } });
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("drag"); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
fi.addEventListener("change", () => { if (fi.files[0]) loadFile(fi.files[0]); fi.value = ""; });

// reparse(year) is set for imports whose content depends on the tax year
// (Revolut CSV may span several years).
let reparse = null;
function useBroker(r, label, again) {
  reparse = again || null;
  txns = r.transactions; cashBalances = r.balances; account = r.account;
  importWarnings = r.warnings || [];
  sourceLabel = label; bankName = label.split(" – ")[0];
  $("parseStatus").textContent = `✓ ${label}: ${txns.length} Transaktionen, ${cashBalances.length} Kontostände` +
    (importWarnings.length ? ` · ${importWarnings.length} Hinweis${importWarnings.length > 1 ? "e" : ""}` : "");
  goToForm();
  if (r.year && $("f_year").value !== String(r.year)) { $("f_year").value = String(r.year); renderFx(); }
  if (r.institution && !$("f_institution").dataset.touched) $("f_institution").value = r.institution;
}

async function loadFile(file) {
  showErr("err", ""); resetAfterSource();
  $("parseStatus").textContent = "Verarbeite lokal …";
  $("fileName").textContent = "✓ " + file.name; $("fileName").hidden = false;
  try {
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 5)).reduce((s, b) => s + String.fromCharCode(b), "");
    if (head === "%PDF-" || /\.pdf$/i.test(file.name)) {
      // Broker statements with their own layout first (each returns null if
      // the PDF is not theirs); pdf.js detaches the buffer, so pass copies.
      for (const [mod, label] of [[SQIbkr, "Interactive Brokers – Activity Statement (PDF)"], [SQRevolut, "Revolut – Account Statement (PDF)"]]) {
        const r = await mod.parsePdf(buf.slice(0), pdfjsLib);
        if (r) return useBroker(r, label);
      }
      let k;
      try { k = await SQPdf.parseKontoauszug(buf.slice(0), pdfjsLib); }
      catch (e) {
        if (e.wrongDocument) throw e;
        throw new Error(e.message + " – Automatisch gelesen werden PDF‑Auszüge von Swissquote, Interactive Brokers und Revolut. Für andere Banken laden Sie bitte den CSV‑Export aus dem E‑Banking hoch oder erfassen die Werte manuell.");
      }
      txns = k.transactions; cashBalances = k.balances; account = k.account; importWarnings = k.warnings;
      sourceLabel = "Swissquote‑Kontoauszug (PDF)"; bankName = "Swissquote";
      $("parseStatus").textContent = `✓ ${sourceLabel}: ${txns.length} Transaktionen, ${k.balances.length} Kontostände`;
      return goToForm();
    }
    const text = SQImport.decodeBytes(buf);
    if (SQIbkr.isIbkrCsv(text)) return useBroker(SQIbkr.parseCsv(text), "Interactive Brokers – Activity Statement (CSV)");
    if (SQRevolut.isRevolutCsv(text)) {
      const again = (year) => SQRevolut.parseCsv(text, year ? { year } : {});
      return useBroker(again(), "Revolut – Trading‑Export (CSV)", again);
    }
    table = SQImport.readTable(text);
    if (SQImport.isSwissquote(table.header)) {
      txns = SQCore.parseCsv(text);
      sourceLabel = "Swissquote‑Transaktionsexport (CSV)"; bankName = "Swissquote";
      $("parseStatus").textContent = `✓ ${sourceLabel}: ${txns.length} Transaktionen`;
      return goToForm();
    }
    sourceLabel = "CSV‑Export";
    $("parseStatus").textContent = `✓ ${table.rows.length} Zeilen, ${table.header.length} Spalten erkannt – bitte Zuordnung prüfen.`;
    openMapping();
  } catch (e) {
    showErr("err", e.message); $("parseStatus").textContent = "";
  }
}

// ---- step 2a: column mapping ----------------------------------------------------
let mapState = null;
function openMapping() {
  const profile = SQImport.findProfile(table.header);
  mapState = {
    mapping: profile ? { ...profile.mapping } : SQImport.guessMapping(table.header),
    typeMap: profile ? { ...profile.typeMap } : {},
  };
  $("profileNote").innerHTML = profile
    ? `<div class="banner info" style="margin-bottom:12px"><span class="ico mi mi-star"></span><div>Gespeichertes Profil <strong>${esc(profile.name || "Bank")}</strong> angewendet.</div></div>`
    : "";
  $("profileName").value = profile ? profile.name || "" : "";
  if (profile && profile.decimal) $("m_decimal").value = profile.decimal;
  if (profile && profile.dateOrder) $("m_date").value = profile.dateOrder;

  const sample = (i) => { const r = table.rows.find((row) => row[i]); return r ? r[i] : ""; };
  $("mapGrid").innerHTML = SQImport.FIELDS.map((f) => {
    const opts = ['<option value="">— nicht vorhanden —</option>'].concat(table.header.map((h, i) =>
      `<option value="${i}"${mapState.mapping[f.id] === i ? " selected" : ""}>${esc(h)}${sample(i) ? " · " + esc(String(sample(i)).slice(0, 18)) : ""}</option>`));
    return `<div class="field"><label>${esc(f.label)}${f.required ? ' <span class="req">*</span>' : ""}</label><select class="map-sel" data-f="${f.id}">${opts.join("")}</select></div>`;
  }).join("");
  document.querySelectorAll(".map-sel").forEach((s) => s.addEventListener("change", () => {
    if (s.value === "") delete mapState.mapping[s.dataset.f]; else mapState.mapping[s.dataset.f] = +s.value;
    renderTypes(); renderMapPreview();
  }));
  ["m_decimal", "m_date", "m_ccy"].forEach((id) => ($(id).onchange = renderMapPreview));
  renderTypes(); renderMapPreview();
  $("mapCard").hidden = false; setStep(2);
  $("mapCard").scrollIntoView({ behavior: "smooth" });
}

function typeOptions(sel) {
  return ['<option value="">— bitte wählen —</option>'].concat(SQImport.TYPES.map((t) =>
    `<option value="${esc(t.id)}"${t.id === sel ? " selected" : ""}>${esc(t.label)}</option>`)).join("");
}
function renderTypes() {
  if (mapState.mapping.type == null) {
    $("typeTable").innerHTML = '<p class="muted-note">Keine Spalte für die Transaktionsart – Käufe/Verkäufe werden am Vorzeichen der Stückzahl erkannt.</p>';
    return;
  }
  const sugg = SQImport.typeSuggestions(table, mapState.mapping);
  $("typeTable").innerHTML = '<div class="table-wrap"><table><thead><tr><th>Wert in der Datei</th><th class=num>Zeilen</th><th>Bedeutung</th></tr></thead><tbody>' +
    sugg.map((s) => {
      const cur = mapState.typeMap[s.raw] != null ? mapState.typeMap[s.raw] : s.suggestion;
      return `<tr class="${cur ? "" : "needs"}"><td>${esc(s.raw || "(leer)")}</td><td class=num>${s.count}</td><td><select class="type-sel" data-raw="${esc(s.raw)}">${typeOptions(cur)}</select></td></tr>`;
    }).join("") + "</tbody></table></div>";
  document.querySelectorAll(".type-sel").forEach((s) => s.addEventListener("change", () => {
    mapState.typeMap[s.dataset.raw] = s.value || "ignorieren";
    s.closest("tr").classList.toggle("needs", !s.value);
    renderMapPreview();
  }));
}
function currentImport() {
  const typeMap = {};
  document.querySelectorAll(".type-sel").forEach((s) => { typeMap[s.dataset.raw] = s.value || "ignorieren"; });
  return SQImport.normalize(table, {
    mapping: mapState.mapping, typeMap,
    decimal: $("m_decimal").value || undefined, dateOrder: $("m_date").value || undefined,
    defaultCurrency: $("m_ccy").value,
  });
}
function renderMapPreview() {
  if (mapState.mapping.date == null) { $("mapPreview").innerHTML = '<p class="error">Bitte die Spalte „Datum“ zuordnen.</p>'; return; }
  const r = currentImport();
  const rows = r.txns.slice(0, 8).map((t) => `<tr><td>${esc(t.date)}</td><td>${esc(t.type)}</td><td title="${esc(t.name)}">${esc(String(t.name || "").slice(0, 28))}</td><td>${esc(t.isin || "—")}</td><td class=num>${t.quantity == null ? "" : num(t.quantity, t.quantity % 1 ? 4 : 0)}</td><td class=num>${t.net == null ? "" : num(t.net, 2)}</td><td>${esc(t.currency)}</td></tr>`).join("");
  $("mapPreview").innerHTML =
    `<p class="muted-note">${r.txns.length} Transaktionen · ${r.balances.length} Kontostände · ${r.skipped.length} übersprungen · Dezimal „${esc(r.decimal)}“ · Datum ${esc(r.dateOrder)}</p>` +
    (rows ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Art</th><th>Titel</th><th>ISIN</th><th class=num>Stück</th><th class=num>Betrag</th><th>Whg</th></tr></thead><tbody>${rows}</tbody></table></div>` : "") +
    (r.skipped.length ? `<details class="fold"><summary>Übersprungene Zeilen (${r.skipped.length})</summary><ul class="muted-note">${r.skipped.slice(0, 30).map((s) => `<li>Zeile ${s.line}: ${esc(s.reason)}</li>`).join("")}</ul></details>` : "");
}
$("mapApply").addEventListener("click", () => {
  if (mapState.mapping.date == null) return renderMapPreview();
  const r = currentImport();
  if (!r.txns.length && !r.balances.length) { $("mapPreview").insertAdjacentHTML("afterbegin", '<p class="error">Keine verwertbaren Zeilen – bitte Zuordnung prüfen.</p>'); return; }
  if ($("saveProfile").checked) {
    const typeMap = {};
    document.querySelectorAll(".type-sel").forEach((s) => { typeMap[s.dataset.raw] = s.value || "ignorieren"; });
    SQImport.saveProfile({ signature: SQImport.signature(table.header), name: $("profileName").value.trim(),
      mapping: mapState.mapping, typeMap, decimal: $("m_decimal").value, dateOrder: $("m_date").value });
  }
  txns = r.txns; cashBalances = r.balances; importSkipped = r.skipped;
  if ($("profileName").value.trim() && !$("f_institution").dataset.touched) $("f_institution").value = $("profileName").value.trim();
  goToForm();
});

// ---- step 2b: manual entry -------------------------------------------------------
$("manualBtn").addEventListener("click", () => {
  showErr("err", ""); resetAfterSource();
  sourceLabel = "Manuelle Erfassung";
  const tb = $("manualTable").querySelector("tbody");
  if (!tb.children.length) {
    const y = new Date().getFullYear() - 1;
    addManualRow({ type: "Bestand 31.12.", date: `31.12.${y}` });
    addManualRow({ type: "Dividende", date: "" });
    addManualRow({ type: "Kontostand 31.12.", date: `31.12.${y}` });
  }
  $("manualCard").hidden = false; setStep(2);
  $("manualCard").scrollIntoView({ behavior: "smooth" });
});
$("manualAdd").addEventListener("click", () => addManualRow({ type: "Bestand 31.12.", date: `31.12.${new Date().getFullYear() - 1}` }));
function addManualRow(v) {
  const types = SQImport.TYPES.filter((t) => !["Zahlung", "Depotgebühren", "ignorieren"].includes(t.id));
  const tr = document.createElement("tr");
  tr.innerHTML = `<td><select class="m-type">${types.map((t) => `<option value="${esc(t.id)}"${t.id === v.type ? " selected" : ""}>${esc(t.label)}</option>`).join("")}</select></td>
    <td><input class="m-date" value="${esc(v.date || "")}" placeholder="TT.MM.JJJJ" style="width:104px"></td>
    <td><input class="m-isin" placeholder="CH…" style="width:128px" maxlength="12"></td>
    <td><input class="m-name" placeholder="z.B. Nestlé AG"></td>
    <td><input class="m-qty num" inputmode="decimal" style="width:80px"></td>
    <td><input class="m-net num" inputmode="decimal" style="width:96px"></td>
    <td><input class="m-costs num" inputmode="decimal" style="width:84px"></td>
    <td><input class="m-ccy" value="CHF" maxlength="3" style="width:56px"></td>
    <td><button class="btn ghost small" type="button" aria-label="Zeile entfernen">✕</button></td>`;
  tr.querySelector("button").addEventListener("click", () => tr.remove());
  $("manualTable").querySelector("tbody").appendChild(tr);
}
$("manualApply").addEventListener("click", () => {
  const rows = [];
  $("manualTable").querySelectorAll("tbody tr").forEach((tr) => {
    const g = (c) => tr.querySelector(c).value.trim();
    const r = { type: g(".m-type"), date: g(".m-date"), isin: g(".m-isin"), name: g(".m-name"),
      quantity: g(".m-qty"), net: g(".m-net"), costs: g(".m-costs"), currency: g(".m-ccy") || "CHF" };
    if (r.isin || r.name || r.quantity || r.net) rows.push(r);
  });
  const r = SQImport.fromManual(rows, "CHF");
  if (!r.txns.length && !r.balances.length) { showErr("err", "Bitte mindestens eine Zeile ausfüllen."); $("err").scrollIntoView({ behavior: "smooth" }); return; }
  showErr("err", "");
  txns = r.txns; cashBalances = r.balances; importSkipped = r.skipped;
  goToForm();
});

// ---- step 3: form ------------------------------------------------------------------
$("f_institution").addEventListener("input", (e) => { e.target.dataset.touched = "1"; });

function goToForm() {
  setupForm();
  $("formCard").hidden = false; setStep(3);
  $("formCard").scrollIntoView({ behavior: "smooth" });
}

function setupForm() {
  const years = new Set((txns || []).map((t) => Math.floor(t.dateKey / 10000)));
  const y = [...years].sort().reverse()[0] || new Date().getFullYear() - 1;
  const yo = []; for (let yr = Math.max(y + 1, new Date().getFullYear()); yr >= y - 6; yr--) yo.push(yr);
  $("f_year").innerHTML = yo.map((yr) => `<option value="${yr}"${yr === y ? " selected" : ""}>${yr}</option>`).join("");
  $("f_canton").innerHTML = '<option value="">— Kanton wählen —</option>' + Object.entries(CANTONS)
    .map(([k, v]) => `<option value="${k}">${k} – ${esc(v)}</option>`).join("");
  if (account.holderName) { const p = account.holderName.split(" "); $("f_first").value = p.slice(0, -1).join(" "); $("f_last").value = p[p.length - 1]; }
  if (account.customerNumber) $("f_client").value = account.customerNumber;

  const ccyset = new Set((txns || []).map((t) => t.currency).filter((c) => c && c !== "CHF"));
  cashBalances.forEach((b) => { if (b.currency && b.currency !== "CHF") ccyset.add(b.currency); });
  currencies = [...ccyset].sort();
  renderFx();
}

// ---- exchange rates: filled in automatically from the bundled SNB data -------
// (fx-rates.js, refreshed at every deploy). Year-end = SNB end-of-month rate
// of December; dividends/interest use the SNB monthly average of their month.
function fxFor(year) {
  const F = window.SQFX;
  const y = String(year);
  if (F && F.yearEnd && F.yearEnd[y]) return { rates: F.yearEnd[y], label: `SNB‑Kurs per 31.12.${y}`, provisional: false };
  if (F && F.latest && F.latest.month && F.latest.month.slice(0, 4) >= y)
    return { rates: F.latest.rates, label: `vorläufig: SNB‑Monatsendkurs ${F.latest.month.slice(5)}.${F.latest.month.slice(0, 4)} (Jahresendkurs noch nicht publiziert)`, provisional: true };
  return { rates: {}, label: "", provisional: false };
}
function renderFx() {
  const year = Number($("f_year").value);
  const fx = fxFor(year);
  let manual = 0;
  $("fxGrid").innerHTML = currencies.length
    ? currencies.map((c) => {
      const auto = fx.rates[c];
      if (auto == null) manual++;
      const v = auto != null ? auto : (DEFAULT_FX[c] || "1");
      return `<div class="field"><label>1 ${esc(c)} = … CHF ${auto != null ? '<span class="tag">automatisch</span>' : '<span class="tag warn">bitte prüfen</span>'}</label>` +
        `<input class="fx" data-ccy="${esc(c)}" data-auto="${auto != null ? 1 : ""}" type="number" step="0.0001" value="${v}"></div>`;
    }).join("")
    : '<p class="muted-note">Alle Beträge in CHF – keine Umrechnung nötig.</p>';
  document.querySelectorAll(".fx").forEach((i) => i.addEventListener("input", () => { i.dataset.auto = ""; }));
  const shown = currencies.map((c) => `${c} ${fx.rates[c] != null ? fx.rates[c] : "?"}`).join(" · ");
  $("fxSummary").textContent = currencies.length
    ? (manual ? `(${shown} – ${manual} Kurs${manual > 1 ? "e" : ""} manuell prüfen)` : `(${fx.provisional ? "vorläufig" : "automatisch"}: ${shown})`)
    : "(nur CHF)";
  $("fxNote").textContent = currencies.length && fx.label
    ? `Quelle: ${fx.label}. Dividenden und Zinsen werden mit dem SNB‑Monatsmittel ihres Zahlungsmonats umgerechnet. Die Steuersoftware rechnet Wertschriften mit ISIN ohnehin mit der offiziellen ESTV‑Kursliste. Überschreiben ist möglich.`
    : "Für dieses Jahr sind keine Kurse hinterlegt – bitte Devisenkurse per 31.12. (ESTV‑Kursliste) eintragen.";
  // Only open the section when something needs attention.
  $("fxFold").open = currencies.length > 0 && (manual > 0 || fx.provisional);
}
function fxMonthlyFor(year) {
  const F = window.SQFX, out = {};
  if (!F || !F.monthly) return out;
  document.querySelectorAll(".fx").forEach((i) => {
    const c = i.dataset.ccy, m = F.monthly[c];
    if (!i.dataset.auto || !m) return; // user override: use the single rate
    out[c] = {};
    for (const [k, v] of Object.entries(m)) if (k.startsWith(year + "-")) out[c][k] = v;
  });
  return out;
}

function collectCfg() {
  const fx = { CHF: 1 };
  document.querySelectorAll(".fx").forEach((i) => (fx[i.dataset.ccy] = Number(i.value) || 1));
  return {
    taxYear: Number($("f_year").value), canton: $("f_canton").value,
    firstName: $("f_first").value.trim(), lastName: $("f_last").value.trim(),
    clientNumber: $("f_client").value.trim(), taxValueMode: $("f_taxmode").value,
    institution: $("f_institution").value.trim() || "Musterbank AG",
    clearing: $("f_clearing").value.trim() || "00000",
    fxRates: fx, fxMonthly: fxMonthlyFor(Number($("f_year").value)), cashBalances, openingPositions: collectCarry(),
  };
}
function validateCfg(cfg) {
  const miss = [];
  if (!cfg.firstName) miss.push("Vorname");
  if (!cfg.lastName) miss.push("Nachname");
  if (!cfg.canton) miss.push("Wohnkanton");
  if (!cfg.taxYear) miss.push("Steuerjahr");
  ["f_first", "f_last", "f_canton"].forEach((id) => $(id).classList.toggle("invalid", !$(id).value.trim()));
  if (cfg.clearing && !/^\d{1,5}$/.test(cfg.clearing)) return "Die BC‑/Clearing‑Nummer besteht aus bis zu 5 Ziffern.";
  return miss.length ? "Bitte ausfüllen: " + miss.join(", ") + "." : "";
}

// ---- carry-forward -----------------------------------------------------------------
$("cfBtn").addEventListener("click", () => $("cfInput").click());
$("cfInput").addEventListener("change", async () => {
  const file = $("cfInput").files[0]; if (!file) return;
  $("cfStatus").textContent = "Lese Positionen …";
  try {
    const buf = await file.arrayBuffer();
    const positions = await SQCarry.parse(buf, file.name, pdfjsLib);
    renderCarryTable(positions);
    const withQ = positions.filter((p) => p.quantity !== "").length;
    $("cfStatus").textContent = `✓ ${positions.length} Positionen (${withQ} mit Bestand) – bitte prüfen.`;
  } catch (e) { $("cfStatus").textContent = "⚠ " + e.message; }
});
function renderCarryTable(positions) {
  if (!positions.length) { $("cfTableHost").innerHTML = ""; return; }
  const rows = positions.map((p) => `<tr>
    <td><input class="cf-isin" value="${esc(p.isin)}" style="width:118px"></td>
    <td title="${esc(p.name)}">${esc(p.name.length > 24 ? p.name.slice(0, 23) + "…" : p.name)}</td>
    <td><input class="cf-valor" value="${esc(p.valor ?? "")}" style="width:92px" placeholder="—"></td>
    <td><input class="cf-qty" value="${esc(p.quantity)}" style="width:78px" placeholder="Bestand"></td></tr>`).join("");
  $("cfTableHost").innerHTML = '<div class="banner info" style="margin-bottom:8px"><span class="ico mi mi-history"></span><div>Anfangsbestand (01.01.) je Titel – aus der Datei vorausgefüllt. Stückzahl/Valor prüfen; leere Bestände werden ignoriert.</div></div>' +
    '<div class="table-wrap"><table><thead><tr><th>ISIN</th><th>Titel</th><th>Valor</th><th>Bestand 01.01.</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}
function collectCarry() {
  const host = $("cfTableHost"); if (!host || !host.querySelector("table")) return [];
  const out = [];
  host.querySelectorAll("tbody tr").forEach((tr) => {
    const isin = tr.querySelector(".cf-isin").value.trim();
    const valor = tr.querySelector(".cf-valor").value.trim();
    const qty = tr.querySelector(".cf-qty").value.trim();
    if (isin) out.push({ isin, valor: valor || null, quantity: qty || "" });
  });
  return out;
}

// ---- generate --------------------------------------------------------------------
$("f_year").addEventListener("change", () => {
  if (reparse) {
    const r = reparse(Number($("f_year").value));
    txns = r.transactions; cashBalances = r.balances; importWarnings = r.warnings || [];
  }
  renderFx();
});

$("genBtn").addEventListener("click", async () => {
  const btn = $("genBtn");
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const cfg = collectCfg();
    const problem = validateCfg(cfg);
    showErr("formErr", problem);
    if (problem) return;
    // One purchase = this account and tax year (never sent anywhere).
    await SQPay.setContext([cfg.taxYear, sourceLabel.replace(/\s*\((PDF|CSV)\)$/, ""), account.customerNumber || cfg.clientNumber].join("|"));
    const res = SQCore.classify(txns || [], "CH");
    // Bookings that were not recognised are missing from the statement. A few
    // are flagged; above 10 % the format is not understood, so nothing is sold.
    const missing = res.ignored + importSkipped.filter((s) => s.reason !== "ignoriert").length;
    const total = (txns || []).length + importSkipped.filter((s) => s.reason !== "ignoriert").length;
    const blocked = missing > 0 && missing > total * 0.1;
    const out = SQCore.buildXml(res, cfg);
    const sum = SQCore.summarize(res, cfg, cashBalances);
    lastXml = blocked ? null : out.xml; lastCfg = cfg;
    const wf = !new DOMParser().parseFromString(out.xml, "application/xml").querySelector("parsererror");
    $("badge").innerHTML = blocked ? '<span class="badge bad">✗ Auszug unvollständig</span>' : (wf
      ? `<span class="badge ok"><span class="mi mi-check-circle"></span>eCH‑0196 v2.2 · Kanton ${esc(cfg.canton)} · ${esc(cfg.taxYear)}</span>`
      : '<span class="badge bad">✗ XML‑Fehler</span>')
      + (out.carriedCount ? ` <span class="badge ok"><span class="mi mi-history"></span>${out.carriedCount} aus Vorjahr weitergeführt</span>` : "");
    const warns = importWarnings.concat(res.warnings).concat(importSkipped.filter((s) => s.reason !== "ignoriert").map((s) => `Zeile ${s.line}: ${s.reason}`));
    $("warnHost").innerHTML = (missing ? `<div class="banner err" role="alert"><span class="ico mi mi-warning"></span><div><strong>${missing} von ${total} Buchungen wurden nicht erkannt und fehlen im Auszug.</strong> ${blocked
      ? "Das Format dieser Datei wird noch nicht unterstützt. Download und Zahlung sind deshalb gesperrt. Bitte versuchen Sie den CSV‑Export Ihrer Bank."
      : "Bitte prüfen Sie die Hinweise unten und ergänzen Sie steuerrelevante Buchungen selbst."}</div></div>` : "") + (warns.length
      ? `<details class="fold"><summary><span class="mi mi-warning"></span>${warns.length} Hinweis${warns.length > 1 ? "e" : ""} zur Datenqualität</summary><ul class="muted-note">${warns.slice(0, 40).map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : "");
    $("resultCard").classList.toggle("incomplete", blocked);
    $("dashboardHost").classList.toggle("incomplete", blocked);
    $("priceNote").textContent = SQPay.isLocked()
      ? `Download einmalig CHF ${SQPay.priceChf} · TWINT oder Kreditkarte`
      : (SQPay.isSoft() ? `Testphase: Download kostenlos (später CHF ${SQPay.priceChf} pro Steuerauszug).` : "✓ Download freigeschaltet");
    $("ackCheck").checked = false; showErr("ackErr", "");
    $("previewHost").innerHTML = previewHtml(cfg, out, res, SQPay.isLocked());
    $("resultCard").hidden = false; setStep(4);
    $("dashboardHost").innerHTML = dashboardHtml(sum);
    $("resultCard").scrollIntoView({ behavior: "smooth" });
  } catch (e) { showErr("formErr", e.message); }
  finally { btn.disabled = false; }
});

// ---- downloads (behind the optional paywall) -------------------------------------
// Users confirm that they checked the result themselves, before paying.
function acknowledged() {
  const ok = $("ackCheck").checked;
  showErr("ackErr", ok ? "" : "Bitte zuerst bestätigen, dass Sie alle Angaben selbst prüfen.");
  if (!ok) $("ackCheck").focus();
  return ok;
}
$("ackCheck").addEventListener("change", () => { if ($("ackCheck").checked) showErr("ackErr", ""); });
// Bank and tax year appear in the file name, not on the PDF.
function fileName(ext) {
  const inst = $("f_institution").value.trim();
  const bank = $("f_institution").dataset.touched && inst ? inst : (bankName || (inst === "Musterbank AG" ? "" : inst));
  const slug = bank.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return ["Steuerauszug", lastCfg.taxYear, slug].filter(Boolean).join("_") + "." + ext;
}
async function unlockOrAbort(kind) {
  if (!acknowledged()) return false;
  const wasLocked = SQPay.isLocked();
  const ok = await SQPay.requireUnlock(kind);
  if (ok && wasLocked && lastCfg) $("previewHost").innerHTML = previewHtml(lastCfg, null, null, false);
  if (ok && wasLocked) $("priceNote").textContent = "✓ Freigeschaltet";
  return ok;
}
$("dlBtn").addEventListener("click", async () => {
  if (!lastXml || !(await unlockOrAbort("xml"))) return;
  download(new Blob([lastXml], { type: "application/xml" }), fileName("xml"));
  progress(4);
});
$("dlPdfBtn").addEventListener("click", async () => {
  if (!lastXml || !(await unlockOrAbort("pdf"))) return;
  const btn = $("dlPdfBtn"), orig = btn.textContent; btn.disabled = true;
  const setP = (m) => { $("pdfStatus").textContent = m; };
  btn.innerHTML = '<span class="spinner"></span>Erzeuge …';
  try {
    const idM = lastXml.match(/\bid="([^"]+)"/);
    const y = lastCfg.taxYear;
    const creationTs = Date.UTC(y, 11, 31, 12, 0, 0) / 1000;
    const pdfBytes = await SQBarcode.generate(lastXml, { statementId: idM ? idM[1] : "STATEMENT", creationTs, taxYear: y }, setP);
    download(new Blob([pdfBytes], { type: "application/pdf" }), fileName("pdf"));
    setP("✓ Barcode‑PDF erzeugt. Weiter mit Schritt 4 unten: in die Steuersoftware importieren.");
    progress(4);
  } catch (e) { setP("⚠ " + e.message); }
  finally { btn.disabled = false; btn.textContent = orig; }
});
function download(blob, name) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- statement preview --------------------------------------------------------------
// A partial rendering of the generated statement so users can verify the data
// before paying. When locked, rows after the first few are masked (not just
// blurred) so the preview never contains the full statement.
let previewCache = null;
function previewHtml(cfg, out, res, locked) {
  if (out && res) previewCache = { out, res };
  ({ out, res } = previewCache);
  const rate = (c) => (cfg.fxRates[c] != null ? Number(cfg.fxRates[c]) : 1);
  const VISIBLE = 3;
  const secRows = res.instruments.filter((i) => i.closingQty !== 0 || i.income.length || i.movements.length).map((i) => {
    const inc = i.income.reduce((a, x) => a + x.gross * rate(x.currency), 0);
    const valor = i.valorOverride != null ? i.valorOverride : SQCore.valorFromIsin(i.isin);
    return { valor: valor || "", isin: i.isin || "—", name: i.name, qty: i.closingQty, ccy: i.currency,
      a: i.country === "CH" ? inc : 0, b: i.country === "CH" ? 0 : inc };
  });
  const row = (r) => `<tr><td>${esc(r.valor)}</td><td>${esc(r.isin)}</td><td title="${esc(r.name)}">${esc(String(r.name).slice(0, 34))}</td><td class=num>${num(r.qty, r.qty % 1 ? 4 : 0)} ${esc(r.ccy)}</td><td class=num>${r.a ? num(r.a, 2) : ""}</td><td class=num>${r.b ? num(r.b, 2) : ""}</td></tr>`;
  const maskRow = () => `<tr class="masked"><td>•••••••</td><td>••••••••••••</td><td>•••••••••••••••••</td><td class=num>•••</td><td class=num>••••</td><td class=num>••••</td></tr>`;
  const shown = locked ? secRows.slice(0, VISIBLE) : secRows.slice(0, 60);
  const hidden = locked ? Math.max(0, secRows.length - VISIBLE) : Math.max(0, secRows.length - 60);
  const lockedBlock = locked && hidden
    ? `<tbody class="masked-group">${Array.from({ length: Math.min(hidden, 4) }, maskRow).join("")}</tbody>`
    : "";
  const t = out.totals;
  const cash = (cfg.cashBalances || []).filter((b) => b.currency !== "XAU");
  return `<div class="statement-preview" aria-label="Vorschau Steuerauszug">
    <div class="sp-head">
      <div><div class="sp-bank">Steuerauszug ${esc(cfg.taxYear)}</div><div class="sp-title">per 31.12.${esc(cfg.taxYear)} · selbst erstellt</div></div>
      <dl class="sp-meta">
        <dt>Depotstelle</dt><dd>${esc(cfg.institution)}</dd>
        <dt>Kunde</dt><dd>${esc(cfg.firstName)} ${esc(cfg.lastName)}</dd>
        <dt>Kdnr.</dt><dd>${esc(cfg.clientNumber || "—")}</dd>
        <dt>Periode</dt><dd>01.01.${esc(cfg.taxYear)} – 31.12.${esc(cfg.taxYear)}</dd>
        <dt>Kanton</dt><dd>${esc(cfg.canton)}</dd>
      </dl>
    </div>
    <table class="sp-totals"><thead><tr><th>Steuerwert 31.12.</th><th>Bruttoertrag A<br><span class="desc">mit VSt</span></th><th>Bruttoertrag B<br><span class="desc">ohne VSt</span></th><th>VSt‑Anspruch</th></tr></thead>
      <tbody><tr><td data-l="Steuerwert 31.12.">${cfg.taxValueMode === "estimate" ? chf(t.taxValue) : (t.cashTax ? chf(t.cashTax) + " + Kursliste" : "gem. Kursliste")}</td><td data-l="Bruttoertrag A (mit VSt)">${chf(t.grossA)}</td><td data-l="Bruttoertrag B (ohne VSt)">${chf(t.grossB)}</td><td data-l="VSt‑Anspruch">${chf(t.wht)}</td></tr></tbody></table>
    <div class="sp-sub">Wertschriftenverzeichnis · ${secRows.length} Position${secRows.length === 1 ? "" : "en"}</div>
    <div class="table-wrap sp-wrap"><table>
      <thead><tr><th>Valor</th><th>ISIN</th><th>Bezeichnung</th><th class=num>Bestand 31.12.</th><th class=num>Ertrag A CHF</th><th class=num>Ertrag B CHF</th></tr></thead>
      <tbody>${shown.map(row).join("") || '<tr><td colspan="6" class="muted-note">Keine Wertschriften</td></tr>'}</tbody>
      ${lockedBlock}
    </table>
    ${locked && hidden ? `<div class="sp-lock"><span class="mi mi-lock"></span>${hidden} weitere Position${hidden === 1 ? "" : "en"} im vollständigen Steuerauszug</div>` : (hidden ? `<p class="muted-note">… und ${hidden} weitere</p>` : "")}
    </div>
    ${cash.length ? `<div class="sp-sub">Konten</div><div class="table-wrap"><table><thead><tr><th>Konto</th><th class=num>Saldo 31.12.</th></tr></thead><tbody>${cash.map((b, i) =>
      locked && i >= 1 ? `<tr class="masked"><td>${esc(cfg.institution)} •••</td><td class=num>•••••</td></tr>` : `<tr><td>${esc(cfg.institution)} ${esc(b.currency)}</td><td class=num>${num(b.amount, 2)} ${esc(b.currency)}</td></tr>`).join("")}</tbody></table></div>` : ""}
    <div class="sp-foot">Quelle: ${esc(sourceLabel || "—")} · eCH‑0196 v2.2 · nicht bank‑signiert</div>
  </div>`;
}

// ---- dashboard ----------------------------------------------------------------------
function kpi(cls, label, value, foot) {
  return `<div class="kpi ${cls}"><div class="label">${esc(label)}</div><div class="value">${value}</div>${foot ? `<div class="foot">${esc(foot)}</div>` : ""}</div>`;
}
function catLabel(c) { return { SHARE: "Aktien", FUND: "Fonds/ETF", OPTION: "Optionen", OTHER: "Krypto/Andere", BOND: "Obligationen", COINBULL: "Edelmetalle" }[c] || c; }
function barChart(rows) {
  if (!rows.length) return '<p class="muted-note">Keine Daten (Steuerwerte kommen aus der Kursliste).</p>';
  const max = Math.max(...rows.map((r) => Math.abs(r.value)), 1);
  return '<div class="chart">' + rows.map((r) => {
    const w = Math.max(2, (Math.abs(r.value) / max) * 100);
    return `<div class="bar-row"><div class="name" title="${esc(r.name)}">${esc(r.name)}</div><div class="bar-track"><div class="bar-fill" style="width:${w}%"></div></div><div class="val">${chf(r.value)}</div></div>`;
  }).join("") + "</div>";
}
function mini(label, value) { return `<div class="field"><label>${esc(label)}</label><div style="font-size:20px;font-weight:700">${value}</div></div>`; }
function signedChf(v) {
  const cls = v > 0.004 ? "perf-pos" : (v < -0.004 ? "perf-neg" : "");
  return `<span class="${cls}">${v > 0.004 ? "+" : (v < -0.004 ? "−" : "")}${chf(Math.abs(v))}</span>`;
}
function dashboardHtml(s) {
  const income = (s.dividenden.grossChf || 0) + (s.bankInterestChf || 0);
  // 1) What goes into the tax return.
  const kpis = '<div class="kpis" style="margin-bottom:20px">' +
    kpi("accent-1", "Steuerbare Erträge", chf(income), "Dividenden & Zinsen brutto · Einkommen") +
    kpi("accent-2", "Verrechnungssteuer", chf(s.dividenden.swissWhtChf), "35 % auf CH‑Erträge · rückforderbar") +
    kpi("accent-3", "Ausländische Quellensteuer", chf(s.dividenden.foreignWhtChf), "teils anrechenbar (DA‑1)") +
    kpi("accent-4", "Konten per 31.12.", chf(s.cashTotalChf || 0), "Vermögen · plus Wertschriften gem. Kursliste") + "</div>";
  const summaryCard = '<div class="card"><h2>Steuerrelevant ' + esc(s.taxYear) + '</h2><p class="hint">Diese Werte stehen im Steuerauszug.</p><div class="grid3">' +
    mini("Positionen per 31.12.", num(s.positions.filter((p) => p.closingQty !== 0).length)) +
    mini("Dividenden brutto", chf(s.dividenden.grossChf)) +
    mini("Zinsen auf Konten", chf(s.bankInterestChf)) +
    mini("Verrechnungssteuer (CH)", chf(s.dividenden.swissWhtChf)) +
    mini("Ausländische Quellensteuer", chf(s.dividenden.foreignWhtChf)) +
    mini("Geschätzter Depotwert", chf(s.portfolioChf)) + "</div></div>";
  // 2) Performance — for information only, not part of the statement.
  const pf = s.performance || { realizedChf: 0, unrealizedChf: 0, feesChf: 0, incomeNetChf: 0 };
  const total = pf.realizedChf + pf.unrealizedChf + pf.incomeNetChf;
  const rows = s.positions.filter((p) => p.trades || p.perf.incomeNetChf).map((p) => {
    const tot = p.perf.realizedChf + (p.perf.unrealizedChf || 0) + p.perf.incomeNetChf;
    return { p, tot };
  }).sort((a, b) => b.tot - a.tot);
  const perfCard = '<div class="card"><h2>Performance ' + esc(s.taxYear) + ' <span class="step-meta">nur Info</span></h2>' +
    '<p class="hint">Private Kapitalgewinne sind in der Schweiz in der Regel steuerfrei und stehen nicht im Steuerauszug. Berechnet mit Durchschnittskosten, nach Gebühren, umgerechnet zum Jahresendkurs.</p>' +
    '<div class="grid3">' +
      mini("Realisierte Gewinne/Verluste", signedChf(pf.realizedChf)) +
      mini("Nicht realisiert (geschätzt)", signedChf(pf.unrealizedChf)) +
      mini("Dividenden & Erträge netto", signedChf(pf.incomeNetChf)) +
      mini("Gebühren & Kommissionen", chf(pf.feesChf)) +
      mini("Gesamt", signedChf(total)) +
    '</div>' +
    (pf.incomplete ? '<p class="muted-note">Für Titel, die schon am 01.01. im Depot waren, fehlt der Kaufpreis. Deren Verkäufe sind in der Performance nicht enthalten.</p>' : "") +
    (rows.length ? '<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Titel</th><th class=num>Gekauft</th><th class=num>Verkauft</th><th class=num>Realisiert</th><th class=num>Erträge netto</th><th class=num>Total</th></tr></thead><tbody>' +
      rows.slice(0, 25).map(({ p, tot }) => `<tr><td title="${esc(p.name)}">${esc(p.name.length > 28 ? p.name.slice(0, 27) + "…" : p.name)}${p.perf.incomplete ? ' <span class="tag">ab 01.01.</span>' : ""}</td><td class=num>${p.perf.buyChf ? chf(p.perf.buyChf) : ""}</td><td class=num>${p.perf.sellChf ? chf(p.perf.sellChf) : ""}</td><td class=num>${signedChf(p.perf.realizedChf)}</td><td class=num>${p.perf.incomeNetChf ? chf(p.perf.incomeNetChf) : ""}</td><td class=num><strong>${signedChf(tot)}</strong></td></tr>`).join("") +
      "</tbody></table></div>" : "") + "</div>";
  const cash = s.cash && s.cash.length ? '<div class="card"><h2>Kontostände per 31.12.</h2><div class="table-wrap"><table><thead><tr><th>Währung</th><th class=num>Saldo</th><th class=num>Wert CHF</th></tr></thead><tbody>' +
    s.cash.map((b) => `<tr><td>${esc(b.currency)}</td><td class=num>${num(b.amount, 2)} ${esc(b.currency)}</td><td class=num>${chf(b.amountChf)}</td></tr>`).join("") +
    `<tr><td><strong>Total</strong></td><td></td><td class=num><strong>${chf(s.cashTotalChf)}</strong></td></tr></tbody></table></div></div>` : "";
  const div = s.dividenden.top.length ? '<div class="card"><h2>Dividenden & Erträge</h2><div class="table-wrap"><table><thead><tr><th>Datum</th><th>Titel</th><th class=num>Brutto</th><th class=num>Steuer</th><th class=num>Netto</th><th>CH</th></tr></thead><tbody>' +
    s.dividenden.top.map((i) => `<tr><td>${esc(i.date)}</td><td title="${esc(i.name)}">${esc(i.name.length > 30 ? i.name.slice(0, 29) + "…" : i.name)}</td><td class=num>${num(i.gross, 2)} ${esc(i.currency)}</td><td class=num>${i.tax ? num(i.tax, 2) : ""}</td><td class=num>${num(i.net, 2)}</td><td>${i.swiss ? '<span class="tag">CH</span>' : ""}</td></tr>`).join("") + "</tbody></table></div></div>" : "";
  const catRows = s.categoryValue.filter((c) => c.valueChf > 0).map((c) => ({ name: catLabel(c.category), value: c.valueChf }));
  const charts = catRows.length ? '<div class="card"><h2>Depot nach Kategorie</h2><p class="hint">Nach letztem Transaktionskurs · nur Schätzung</p>' + barChart(catRows) + '</div>' : "";
  return kpis + summaryCard + div + cash + perfCard + charts;
}

// ---- installable web app (PWA) ------------------------------------------------------
// The service worker caches only the app's own code so it also works offline;
// user files are never fetched over the network and therefore never cached.
if ("serviceWorker" in navigator && (location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname))) {
  navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready)
    .then(() => { $("offlineNote").hidden = false; })
    .catch(() => { /* app still works online without it */ });
}
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; $("installBtn").hidden = false; });
$("installBtn").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null; $("installBtn").hidden = true;
});
window.addEventListener("appinstalled", () => { $("installBtn").hidden = true; });
