# Zahlung und Domain einrichten

Reihenfolge: Domain, Stripe, Zahlungs-Server, Einschalten. Menünamen können leicht abweichen.

## 1. Domain (Infomaniak → GitHub Pages)

1. **GitHub:** Repository → Settings → Pages → *Custom domain*: `www.taxtli.ch` eintragen, Save.
2. **Infomaniak:** Manager → Domains → deine Domain → **DNS-Zone**. Vorhandene A-, AAAA- und CNAME-Einträge für die Hauptdomain (`@` bzw. leer) und für `www` entfernen. MX- und TXT-Einträge (E-Mail) stehen lassen. Dann eintragen:

   | Typ | Quelle/Name | Ziel |
   |---|---|---|
   | CNAME | `www` | `gianio.github.io` |
   | A | leer / `@` | `185.199.108.153` |
   | A | leer / `@` | `185.199.109.153` |
   | A | leer / `@` | `185.199.110.153` |
   | A | leer / `@` | `185.199.111.153` |

3. Warten (Minuten bis 24 Std.), bis GitHub «DNS check successful» zeigt. Dann **Enforce HTTPS** ankreuzen.

Im CNAME steht kein `https://` und kein Repository-Name. Die Nameserver bleiben bei Infomaniak.

## 2. Stripe (TWINT und Karten)

1. Konto auf stripe.com eröffnen, Land Schweiz, Identität und Bankkonto bestätigen.
2. Settings → Payment methods: **TWINT** und **Karten** aktivieren.
3. Settings → Emails: Quittungen für erfolgreiche Zahlungen einschalten.
4. Developers → API keys: den **geheimen** Schlüssel bereithalten, zuerst den Testschlüssel (`sk_test_…`).

Der Schlüssel gehört nur in Schritt 3, nie ins Repository, in GitHub-Variablen oder in einen Chat.

## 3. Zahlungs-Server (Cloudflare Worker, Gratis-Tarif)

1. dash.cloudflare.com → Workers → *Create Worker*, Name z. B. `taxtli-pay`, Deploy.
2. *Edit code*: alles durch den Inhalt von `payment/worker.js` ersetzen, Deploy.
3. Settings → Variables and Secrets:
   - `STRIPE_SECRET_KEY` als **Secret**
   - `ALLOWED_SITES` als Text: `https://www.taxtli.ch,https://taxtli.ch,https://gianio.github.io/swiss-tax-tool`
4. `https://…workers.dev/health` öffnen: es muss `"ok":true` und `"mode":"test"` stehen.

## 4. Einschalten

GitHub → Settings → Secrets and variables → Actions → **Variables**:

| Variable | Beispiel |
|---|---|
| `PAYMENT_API_URL` | `https://taxtli-pay.DEINNAME.workers.dev` (ohne Pfad) |
| `OPERATOR_NAME` | Vorname Name |
| `OPERATOR_ADDRESS` | `Musterstrasse 1, 8000 Zürich` |
| `OPERATOR_EMAIL` | `support@taxtli.ch` |
| `OPERATOR_UID` | nur falls vorhanden |
| `SITE_DOMAIN` | nicht nötig, `taxtli.ch` ist schon eingetragen |

Danach Actions → *Deploy web app to GitHub Pages* → **Run workflow**. Mit gesetzter `PAYMENT_API_URL` ist die Bezahlschranke scharf. Die Betreiberangaben erscheinen in Impressum, AGB und Datenschutz; der Entwurfs-Hinweis verschwindet.

**Test:** mit Testschlüssel und Karte `4242 4242 4242 4242` bezahlen. Dann im Worker den Live-Schlüssel eintragen, `/health` muss `"mode":"live"` zeigen, und einmal echt mit TWINT bezahlen und in Stripe zurückerstatten.

**Preis ändern:** Worker-Variable `PRICE_RAPPEN`, dazu `priceChf` in `web/config.js`, AGB Ziff. 5.1 und Datenschutz Ziff. 6.

**Ausschalten:** `PAYMENT_API_URL` löschen und Workflow neu starten.
