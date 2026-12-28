/*
 * Client-side Swissquote Kontoauszug PDF parser (browser, via pdf.js).
 *
 * A JS port of backend/pdf_parser.py: reads the column layout by text
 * coordinates and returns { transactions, balances, account }. Runs entirely
 * in the browser — the PDF is never uploaded anywhere.
 *
 * If a page has no text layer (a scanned statement), the caller can fall back
 * to OCR (see ocr.js); normal Swissquote downloads have a text layer and are
 * parsed exactly, which is more reliable than OCR.
 */
(function (root, factory) {
  root.SQPdf = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function columnOf(x) {
    if (x < 74) return "date";
    if (x < 223) return "info";
    if (x < 276) return "ref";
    if (x < 345) return "belastung";
    if (x < 418) return "gutschrift";
    if (x < 505) return "valuta";
    return "saldo";
  }

  const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
  const SECTION_RE = /Kontoauszug in (\w{3})/;
  const ISIN_RE = /ISIN:\s*([A-Z0-9]{12})/;
  const SYMBOL_RE = /\(([^)]+)\)\s*$/;
  const CCY_RE = /^[A-Z]{3}$/;

  const TYPE_MAP = {
    "Kauf": "Kauf", "Verkauf": "Verkauf", "Dividende": "Dividende",
    "Kapitalgewinn": "Capital Gain", "Zahlung per Debitkarte": "Kartentransaktion",
    "Zahlung von": "Zahlung", "Depotgebühren": "Depotgebühren",
    "Börsengebühren": "Berichtigung Börsengeb.", "Kommission": "Berichtigung Börsengeb.",
    "Sollzinsen": "Berichtigung Börsengeb.", "Zinsen aus anderen Konten": "Zinsen auf Einlagen",
    "zu zahlende Optionsprämie": "Buy-to-Open", "Rückzahlung": "Rückzahlung",
  };
  const SKIP = new Set(["Anfangsbestand", "Schlussbilanz"]);

  function num(s) {
    if (s == null) return null;
    let t = String(s).trim().replace(/[’'\s]/g, "");
    if (t === "" || t === "-" || t === "--") return null;
    let n = Number(t);
    return Number.isNaN(n) ? null : n;
  }

  function parseDate(s) {
    const m = String(s || "").trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (!m) return null;
    return { iso: `${m[3]}-${m[2]}-${m[1]}`, key: +(m[3] + m[2] + m[1]) };
  }

  // Group a page's text items into visual lines (by rounded y), top-to-bottom.
  function pageLines(items) {
    const byY = new Map();
    for (const it of items) {
      const x = it.transform[4], y = it.transform[5];
      const key = Math.round(y);
      if (!byY.has(key)) byY.set(key, []);
      byY.get(key).push({ x, y, s: it.str });
    }
    // pdf.js y grows upward → sort descending for top-to-bottom reading order.
    return [...byY.entries()].sort((a, b) => b[0] - a[0]).map(([, toks]) => toks.sort((a, b) => a.x - b.x));
  }

  function colText(toks, col) {
    return toks.filter((t) => columnOf(t.x) === col).map((t) => t.s).join(" ").replace(/\s+/g, " ").trim();
  }

  function extractInfo(lines) {
    const out = { name: "", symbol: "", isin: "" };
    const labels = { "Anzahl": "anzahl", "Preis": "preis", "Betrag": "betrag",
      "Kommission": "kommission", "Taxen": "taxen", "Total": "total" };
    for (const line of lines) {
      let matched = false;
      for (const label in labels) {
        if (line.startsWith(label + ":")) {
          const rest = line.slice(label.length + 1).trim();
          const parts = rest.split(/\s+/);
          out[labels[label]] = parts.length ? num(parts[parts.length - 1]) : null;
          if (parts.length >= 2 && CCY_RE.test(parts[parts.length - 2]))
            out[labels[label] + "_ccy"] = parts[parts.length - 2];
          matched = true; break;
        }
      }
      if (matched) continue;
      const mi = line.match(ISIN_RE);
      if (mi) { out.isin = mi[1]; continue; }
      if (/^(Handelsplatz:|Referenz|Kurs:)/.test(line)) continue;
      if (!out.name) {
        const ms = line.match(SYMBOL_RE);
        if (ms) { out.symbol = ms[1]; out.name = line.slice(0, ms.index).trim(); }
        else if (line) out.name = line;
      }
    }
    return out;
  }

  function recordToTxn(rec) {
    const base = (rec.type || "").split("\n")[0].trim();
    if (!base || SKIP.has(base)) return null;
    const ccy = rec.ccy || "CHF";
    const bel = num(rec.belastung), gut = num(rec.gutschrift);
    const info = extractInfo(rec.infoLines);
    let mapped;
    if (base === "Automatisierter Währungstausch" || base === "Währungsumtausch")
      mapped = gut ? "Fx-Gutschrift Comp." : "Fx-Belastung Comp.";
    else if (base === "Kauf FOREX" || base === "Verkauf FOREX")
      mapped = gut ? "Forex-Gutschrift" : "Forex-Belastung";
    else mapped = TYPE_MAP[base] || base;

    const d = parseDate(rec.date);
    if (!d) return null;
    const net = gut != null ? gut : (bel != null ? -bel : null);
    let costs;
    if (mapped === "Dividende" || mapped === "Capital Gain") {
      const betrag = info.betrag, bccy = info.betrag_ccy;
      costs = (betrag != null && net != null && (bccy == null || bccy === ccy)) ? betrag - net : 0;
    } else {
      costs = (info.taxen || 0) + (info.kommission || 0);
    }
    return {
      row: 0, date: d.iso, dateKey: d.key, type: mapped,
      symbol: info.symbol || "", name: info.name || "", isin: info.isin || "",
      quantity: info.anzahl != null ? info.anzahl : null,
      unitPrice: info.preis != null ? info.preis : null,
      costs, net, currency: ccy,
    };
  }

  function backfillIsins(txns) {
    const bySym = {}, byName = {};
    for (const t of txns) if (t.isin) {
      if (t.symbol && !(t.symbol in bySym)) bySym[t.symbol] = t.isin;
      if (t.name && !(t.name.toUpperCase() in byName)) byName[t.name.toUpperCase()] = t.isin;
    }
    for (const t of txns) if (!t.isin) t.isin = bySym[t.symbol] || byName[(t.name || "").toUpperCase()] || "";
  }

  function parseIdentity(text) {
    const acc = { holderName: "", iban: "", customerNumber: "" };
    let m = text.match(/(?:Herrn|Frau|Herr)\s+([^\n]+)/); if (m) acc.holderName = m[1].trim();
    m = text.match(/IBAN[^\n]*\n\s*([A-Z]{2}[0-9 ]{15,34})/); if (m) acc.iban = m[1].replace(/\s+/g, "");
    m = text.match(/Kunde\s*\n?\s*(\d{4,})/); if (m) acc.customerNumber = m[1];
    return acc;
  }

  function parseBalances(text) {
    const out = [];
    // pdf.js emits each token on its own line, so normalise whitespace before
    // locating the "…aufgeteilt auf alle Währungen" block.
    const KNOWN = new Set(["CHF", "EUR", "USD", "GBP", "CAD", "DKK", "SEK", "NOK",
      "JPY", "AUD", "NZD", "SGD", "HKD", "XAU", "XAG", "XPT", "XPD"]);
    const flat = text.replace(/\s+/g, " ");
    const parts = flat.split(/aufgeteilt auf alle/);   // ü-free anchor for robustness
    if (parts.length < 2) return out;
    // The balance block is short; bound the scan so we don't pick up amounts
    // from the transaction pages that follow.
    const block = parts[1].slice(0, 400);
    const seen = new Set();
    const re = /(-?[\d'’]+(?:\.\d+)?)\s+([A-Z]{3})/g;
    let m;
    while ((m = re.exec(block))) {
      const a = num(m[1]);
      if (a == null || !KNOWN.has(m[2]) || seen.has(m[2])) continue;
      seen.add(m[2]);
      out.push({ currency: m[2], amount: a });
    }
    return out;
  }

  // ---- "Transaktionsaufstellung" (Swissquote layout since 2026) -----------
  // One section per currency; columns: Datum, Referenz, Information, Gebühren
  // und Steuern, Betrag, Valuta-Datum, Saldo. Every row carries the running
  // balance, so each booking is checked against it.
  function columnOf2(x) {
    if (x < 70) return "date";
    if (x < 140) return "ref";
    if (x < 300) return "info";
    if (x < 380) return "fees";
    if (x < 446) return "amount";
    if (x < 500) return "valuta";
    return "saldo";
  }
  const AMOUNT_RE = /^([+-]?[\d'’.]+)\s*([A-Z]{3})$/;
  const FIELD_RE = /^(Börse|ISIN|Symbol|Anzahl|Stückpreis|Betrag|Wechselkurs|IBAN|BIC\/SWIFT):\s*(.*)$/;
  function amount(s) {
    const m = String(s || "").trim().match(AMOUNT_RE);
    return m ? { v: num(m[1].replace("+", "")), ccy: m[2] } : null;
  }
  const cents = (x) => Math.round(x * 100) / 100;
  const money2 = (x) => (x == null ? "?" : x.toFixed(2));

  // The PDF appends a market digit to the ISIN of SIX-traded titles
  // (13 characters); the first 12 are the ISIN, proven by its check digit.
  function isinFrom(s) {
    const c = String(s || "").trim().slice(0, 12);
    if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(c)) return "";
    const digits = c.replace(/[A-Z]/g, (l) => String(l.charCodeAt(0) - 55));
    let sum = 0;
    for (let i = digits.length - 1, dbl = false; i >= 0; i--, dbl = !dbl) {
      let d = +digits[i]; if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d;
    }
    return sum % 10 === 0 ? c : "";
  }

  // lines: [{ page, cols: {date, ref, info, fees, amount, saldo}, text }]
  function parseAufstellung(lines, fullText) {
    const records = [], sections = [], problems = [];
    let sec = null, rec = null, inTable = false, wantTotals = false;
    for (const l of lines) {
      const m = l.text.match(/^Transaktionsaufstellung in ([A-Z]{3})/);
      if (m) {
        if (!sec || sec.ccy !== m[1]) { sec = { ccy: m[1], open: null, close: null }; sections.push(sec); rec = null; }
        inTable = false; continue;
      }
      if (!sec) continue;
      if (/^Anfangssaldo/.test(l.text)) { wantTotals = true; continue; }
      if (wantTotals) {
        const a = l.text.match(/[+-]?[\d'’]+\.\d+\s*[A-Z]{3}/g) || [];
        if (a.length === 4) { sec.open = amount(a[0]).v; sec.close = amount(a[3]).v; }
        wantTotals = false; continue;
      }
      if (/^Datum\s+Referenz/.test(l.text)) { inTable = true; continue; }
      if (/^(Dieses gedruckte Dokument|Vertriebsentsch|Swissquote Bank AG,)/.test(l.text)) { inTable = false; continue; }
      if (!inTable || l.text === "Steuern") continue;
      const c = l.cols;
      if (DATE_RE.test(c.date)) {
        rec = { sec, date: c.date, title: c.info, info: [], fees: [], amount: amount(c.amount), saldo: amount(c.saldo) };
        records.push(rec);
      } else if (rec && c.info) rec.info.push(c.info);
      if (rec) { const f = amount(c.fees); if (f) rec.fees.push(f); }
    }

    // Balance check: opening balance plus all bookings must give the closing
    // balance. (Single printed balances may be off by a back-dated booking, so
    // only a difference that lasts until the end counts.)
    for (const s of sections) {
      let bal = s.open, since = null;
      for (const r of records.filter((x) => x.sec === s)) {
        bal = bal == null || !r.amount ? null : cents(bal + r.amount.v);
        const ok = bal != null && r.saldo && Math.abs(bal - r.saldo.v) < 0.011;
        since = ok ? null : (since || r.date);
      }
      if (bal == null || s.close == null || Math.abs(bal - s.close) > 0.011)
        problems.push({ date: since, ccy: s.ccy, text: `Konto ${s.ccy}: Endsaldo stimmt nicht mit den gelesenen Buchungen überein${since ? ` (Abweichung ab ${since})` : ""}. Es fehlen vermutlich Buchungen.` });
    }

    const txns = [], warnings = [];
    const p = fullText.match(/(\d{2}\.\d{2}\.\d{4}) bis (\d{2}\.\d{2}\.\d{4})/);
    const from = p && parseDate(p[1]), to = p && parseDate(p[2]);
    for (const r of records) {
      const d = parseDate(r.date);
      const f = {}; let name = [];
      const cut = r.title.indexOf(" - ");
      const base = (cut < 0 ? r.title : r.title.slice(0, cut)).trim();
      if (cut >= 0) name.push(r.title.slice(cut + 3).trim());
      for (const line of r.info) {
        const m = line.match(FIELD_RE);
        if (m) f[m[1]] = m[2].trim();
        else if (cut >= 0 && !Object.keys(f).length) name.push(line);
      }
      name = name.join(" ");
      const ccy = r.sec.ccy, net = r.amount ? r.amount.v : null;
      const isin = isinFrom(f.ISIN);
      const fee = (c) => cents(r.fees.filter((x) => x.ccy === c).reduce((a, x) => a + x.v, 0));
      const t = { row: 0, date: d.iso, dateKey: d.key, type: base, symbol: f.Symbol || "", name, isin,
        quantity: num(f.Anzahl), unitPrice: null, costs: fee(ccy), net, currency: ccy };
      const label = `${r.date} ${r.title}`;
      const note = (text) => { t.note = `${label}: ${text}`; };
      const crypto = /^Kryptos? /.test(base);
      if (f.ISIN && !isin) note(`ISIN '${f.ISIN}' ist ungültig, Buchung nicht übernommen.`);
      else if (/^(Kaufen|Verkaufen)$/.test(base) || /^Kryptos? (ver)?kaufen$/.test(base)) {
        const sell = /verkaufen$/i.test(base), price = amount(f["Stückpreis"]);
        t.type = sell ? "Verkauf" : "Kauf"; t.crypto = crypto;
        if (!price || !t.quantity || net == null) note("Anzahl oder Preis nicht lesbar, Buchung nicht übernommen.");
        else {
          t.unitPrice = price.v;
          const foreign = r.fees.some((x) => x.ccy !== price.ccy);
          // Settled in another currency: keep the title in its own currency.
          if (price.ccy !== ccy) {
            t.currency = price.ccy; t.costs = fee(price.ccy);
            t.net = cents(sell ? t.quantity * price.v - t.costs : -(t.quantity * price.v + t.costs));
          } else if (!foreign) {
            const want = t.quantity * price.v + (sell ? -1 : 1) * t.costs;
            if (!crypto && Math.abs(Math.abs(net) - want) > 0.05 + want * 0.001)
              warnings.push(`${label}: Anzahl × Preis und Gebühren ergeben nicht den verbuchten Betrag – bitte prüfen.`);
          }
        }
      } else if (base === "Dividende" || base === "Capital Gain") {
        const gross = amount(f.Betrag);
        if (!isin) note(`Swissquote nennt keinen Titel (${money2(net)} ${ccy}). Bitte mit dem Einzelbeleg prüfen und falls steuerbar selbst erfassen.`);
        else if (gross && gross.ccy === ccy) t.costs = cents(gross.v - net);
        t.quantity = null;
      } else if (base === "Zinsen") t.type = net > 0 ? "Zinsen auf Einlagen" : "Berichtigung Börsengeb.";
      else if (base === "Verwahrungsgebühr Edelmetalle") t.type = "Depotgebühren";
      else if (/^Automatisierte Überweisung /.test(base)) t.type = net > 0 ? "Fx-Gutschrift Comp." : "Fx-Belastung Comp.";
      else if (/^(Eingehende|Ausgehende) Zahlung$/.test(base)) t.type = "Zahlung";
      else if (base === "Erstattung" && net != null && Math.abs(net) < 1) t.type = "Berichtigung Börsengeb.";
      else if (!/^(Depotgebühren|Berichtigung Börsengeb\.)$/.test(base))
        note(`Buchungsart nicht eindeutig (netto ${money2(net)} ${ccy}${t.costs ? `, Abzug ${money2(t.costs)} ${ccy}` : ""}), nicht übernommen. Bitte mit dem Einzelbeleg prüfen und falls steuerbar selbst erfassen.`);
      txns.push(t);
    }
    for (const x of problems) {
      const d = parseDate(x.date) || to;
      txns.push({ row: 0, date: d.iso, dateKey: d.key, type: "", symbol: "", name: "", isin: "", quantity: null,
        unitPrice: null, costs: 0, net: null, currency: x.ccy, note: x.text });
    }

    const year = to ? Math.floor(to.key / 10000) : null;
    if (from && to && (from.key !== year * 10000 + 101 || to.key !== year * 10000 + 1231))
      warnings.push(`Der Auszug umfasst nur ${p[1]} bis ${p[2]}. Für die Steuererklärung braucht es 01.01. bis 31.12.${year}.`);
    const traded = new Set(txns.filter((t) => /^(Kauf|Verkauf)$/.test(t.type)).map((t) => t.isin));
    const held = new Map(txns.filter((t) => !t.note && t.type === "Dividende" && !traded.has(t.isin)).map((t) => [t.isin, t.name]));
    if (held.size)
      warnings.push(`Dividende erhalten, aber kein Kauf oder Verkauf im Auszug: ${[...held.values()].join(", ")}. Der Bestand per 31.12. ist nicht bekannt und erscheint als 0 – bitte mit der Vermögensaufstellung ergänzen.`);
    warnings.push("Dieses PDF enthält keine Bestände. Titel ohne Buchung im Steuerjahr fehlen – bitte mit der Vermögensaufstellung per 31.12. vergleichen.");
    if (records.some((r) => /Edelmetalle/.test(r.title)))
      warnings.push("Edelmetallkonto (z. B. Gold/XAU) erkannt: Sein Saldo steht nur in der Grafik des PDFs und fehlt im Auszug – bitte selbst erfassen.");
    return { transactions: txns, warnings, year,
      balances: sections.filter((s) => s.close != null).map((s) => ({ currency: s.ccy, amount: s.close })) };
  }

  function aufstellungLines(pages) {
    return pages.flatMap((items) => pageLines(items).map((toks) => {
      const cols = {};
      for (const c of ["date", "ref", "info", "fees", "amount", "saldo"])
        cols[c] = toks.filter((t) => columnOf2(t.x) === c).map((t) => t.s).join(" ").replace(/\s+/g, " ").trim();
      return { cols, text: toks.map((t) => t.s).join(" ").replace(/\s+/g, " ").trim() };
    }));
  }

  function parseIdentity2(items) {
    const at = items.map((i) => ({ x: i.transform[4], y: i.transform[5], s: i.str.trim() }));
    const right = (label) => {
      const l = at.find((i) => i.s === label);
      const v = l && at.find((i) => i.x > l.x + 5 && Math.abs(i.y - l.y) < 2);
      return v ? v.s : "";
    };
    const box = at.find((i) => i.s === "IBAN");
    const above = box ? at.filter((i) => Math.abs(i.x - box.x) < 2 && i.y > box.y).sort((a, b) => b.y - a.y) : [];
    return { holderName: above.length ? above[0].s : "", iban: right("IBAN").replace(/\s+/g, ""), customerNumber: right("Kunde") };
  }

  async function parseKontoauszug(arrayBuffer, pdfjsLib) {
    const doc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    let fullText = "";
    const pages = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = content.items.filter((i) => i.str && i.str.trim() !== "");
      pages.push(items);
      fullText += items.map((i) => i.str).join("\n") + "\n";
    }
    // A scanned/photographed statement has (almost) no text layer. Coordinate
    // parsing needs the text layer; OCR can't recover the column structure
    // reliably, so we ask for the original digital PDF instead of guessing.
    if (fullText.trim().length < 200)
      throw new Error("Dieses PDF enthält keine Textebene (evtl. gescannt/fotografiert). "
        + "Bitte das digitale Original‑Kontoauszug‑PDF aus Swissquote verwenden.");
    if (/Transaktionsaufstellung/.test(fullText) && /Swissquote/.test(fullText)) {
      const r = parseAufstellung(aufstellungLines(pages), fullText);
      if (!r.transactions.length) throw new Error("Keine Transaktionen im PDF gefunden.");
      r.transactions.reverse();
      r.transactions.forEach((t, i) => (t.row = i + 1));
      return { ...r, account: parseIdentity2(pages[0]), hasTextLayer: true };
    }
    if (!/Kontoauszug/.test(fullText) || !/Swissquote/.test(fullText))
      throw new Error("Das sieht nicht nach einem Swissquote-Kontoauszug-PDF aus.");

    const account = parseIdentity(fullText);
    const balances = parseBalances(fullText);

    const raw = [];
    let ccy = null, pending = null;
    const finalise = () => { if (pending) { const t = recordToTxn(pending); if (t) raw.push(t); } };
    for (const items of pages) {
      const pageText = items.map((i) => i.str).join(" ");
      const sm = pageText.match(SECTION_RE);
      if (sm) { finalise(); pending = null; ccy = sm[1]; }
      for (const toks of pageLines(items)) {
        const dateText = colText(toks, "date");
        const infoText = colText(toks, "info");
        if (DATE_RE.test(dateText)) {
          finalise();
          pending = { ccy, date: dateText, type: infoText, belastung: colText(toks, "belastung"),
            gutschrift: colText(toks, "gutschrift"), infoLines: [] };
        } else if (pending) {
          if (infoText) pending.infoLines.push(infoText);
          for (const k of ["belastung", "gutschrift"]) {
            const v = colText(toks, k);
            if (v && !pending[k]) pending[k] = v;
          }
        }
      }
    }
    finalise();
    backfillIsins(raw);
    raw.reverse();
    raw.forEach((t, i) => (t.row = i + 1));
    if (!raw.length) throw new Error("Keine Transaktionen im PDF gefunden.");
    return { transactions: raw, balances, account, hasTextLayer: fullText.trim().length > 200 };
  }

  return { parseKontoauszug, columnOf, _isinFrom: isinFrom };
});
