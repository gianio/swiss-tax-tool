#!/usr/bin/env python3
"""Fill deploy settings into a COPY of web/ (used by .github/workflows/pages.yml).

    python3 scripts/configure_site.py _site

Reads environment variables (GitHub: Settings -> Secrets and variables ->
Actions -> Variables):

  PAYMENT_API_URL   https address of payment/worker.js. Turns the paywall HARD
                    and allows this one origin in the Content-Security-Policy.
  OPERATOR_NAME, OPERATOR_ADDRESS ("Strasse 1, 8000 Zürich"), OPERATOR_EMAIL,
  OPERATOR_UID (optional)   operator details for the legal pages.
  SITE_DOMAIN       domain shown in texts and on the PDF, e.g. example.ch
"""
import datetime
import html
import os
import re
import sys
from pathlib import Path

LEGAL = ("agb.html", "datenschutz.html", "haftungsausschluss.html", "impressum.html")
CSP = "connect-src 'self'"


def main(site: Path, env) -> list:
    get = lambda k: (env.get(k) or "").strip()
    notes = []

    domain = re.sub(r"^https?://|/.*$", "", get("SITE_DOMAIN")).removeprefix("www.").lower()
    if domain:
        if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", domain):
            sys.exit("SITE_DOMAIN is not a domain")
        for p in [*site.glob("*.html"), site / "barcode.js", site / "config.js", site / "manifest.webmanifest"]:
            p.write_text(p.read_text("utf-8").replace("taxtli.ch", domain), "utf-8")

    name, address, email, uid = (html.escape(get("OPERATOR_" + k)) for k in ("NAME", "ADDRESS", "EMAIL", "UID"))
    complete = all((name, address, email))
    if complete:
        town = re.search(r"\b\d{4}\s+(.+)$", address)
        if not town:
            sys.exit('OPERATOR_ADDRESS must look like "Strasse 1, 8000 Zürich"')
        values = {"[Name / Firma]": name, "[Strasse Nr., PLZ Ort]": address, "[E‑Mail]": email,
                  "[Ort]": town[1], "[Datum]": datetime.date.today().strftime("%d.%m.%Y")}
        for f in LEGAL:
            p = site / f
            s = p.read_text("utf-8")
            for k, v in values.items():
                s = s.replace(k, v)
            s = s.replace("[UID]", (("<br>UID: " if f == "impressum.html" else ", UID ") + uid) if uid else "")
            s = re.sub(r'\n *<div class="banner warn draft">.*?</div></div>', "", s, flags=re.S)
            p.write_text(s, "utf-8")

    api = get("PAYMENT_API_URL").rstrip("/")
    if api:
        if not re.fullmatch(r"https://[a-z0-9.-]+|http://(localhost|127\.0\.0\.1):\d+", api):
            sys.exit("PAYMENT_API_URL must be an https origin without a path")
        for f, old, new in (("config.js", 'apiUrl: ""', f'apiUrl: "{api}"'), ("index.html", CSP, f"{CSP} {api}")):
            p = site / f
            s = p.read_text("utf-8")
            if s.count(old) != 1:
                sys.exit(f"{f}: marker {old!r} not found exactly once")
            p.write_text(s.replace(old, new), "utf-8")
        notes.append("::notice::Paywall aktiv")
        if not complete:
            notes.append("::warning::Paywall aktiv, aber OPERATOR_NAME/ADDRESS/EMAIL fehlen: Impressum unvollständig (Pflicht nach Art. 3 Abs. 1 lit. s UWG)")
    else:
        notes.append("::warning::PAYMENT_API_URL fehlt: Downloads sind kostenlos (Testphase)")
    return notes


if __name__ == "__main__":
    print("\n".join(main(Path(sys.argv[1]), os.environ)))
