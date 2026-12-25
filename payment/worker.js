/*
 * Taxtli payment endpoint (Cloudflare Worker, single file, no dependencies).
 *
 *   POST /checkout {ref, method, returnUrl} -> {url, id}   creates a Stripe Checkout session
 *   GET  /verify?id=cs_...&ref=...          -> {paid, ...} asks Stripe whether it is paid
 *   GET  /health                            -> {ok, mode}
 *
 * The price is fixed HERE, never taken from the browser. The worker stores
 * nothing and never receives tax data: only a random reference.
 *
 * Settings (Worker -> Settings -> Variables and Secrets):
 *   STRIPE_SECRET_KEY  secret  sk_test_... or sk_live_... (or a restricted
 *                              key rk_... with "Checkout Sessions: Write",
 *                              "PaymentIntents: Read", "Charges: Read")
 *   ALLOWED_SITES      text    comma separated site URLs, e.g.
 *                              https://www.example.ch,https://example.ch
 *   PRICE_RAPPEN       text    optional, default 1000 (= CHF 10.00)
 */
const PRODUCT = "taxtli-steuerauszug";
const DEFAULT_SITES = "https://gianio.github.io/swiss-tax-tool";
const REF = /^[0-9a-f]{24}$/;
const SESSION = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

const sites = (env) => (env.ALLOWED_SITES || DEFAULT_SITES).split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
const price = (env) => {
  const n = Number(env.PRICE_RAPPEN || 1000);
  if (!Number.isInteger(n) || n < 100) throw new Error("PRICE_RAPPEN invalid");
  return n;
};

async function stripe(env, method, path, params) {
  const r = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const j = await r.json();
  if (!r.ok) {
    // Visible in the Worker logs only; the browser gets a generic message.
    console.error("stripe", r.status, j.error && j.error.type, j.error && j.error.message);
    const e = new Error("stripe"); e.status = r.status; throw e;
  }
  return j;
}

async function checkout(req, env) {
  const text = await req.text();
  if (text.length > 2000) return [400, { error: "bad_request" }];
  let b;
  try { b = JSON.parse(text) || {}; } catch (e) { return [400, { error: "bad_request" }]; }
  if (!REF.test(b.ref || "") || !["twint", "card"].includes(b.method)) return [400, { error: "bad_request" }];
  // Only return to our own paid.html (no open redirect).
  if (!sites(env).some((s) => b.returnUrl === s + "/paid.html")) return [400, { error: "bad_return_url" }];
  const s = await stripe(env, "POST", "checkout/sessions", {
    mode: "payment",
    locale: "de",
    "payment_method_types[0]": b.method,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "chf",
    "line_items[0][price_data][unit_amount]": String(price(env)),
    "line_items[0][price_data][product_data][name]": "Taxtli – Download Steuerauszug (XML und PDF mit Barcode)",
    client_reference_id: b.ref,
    "metadata[product]": PRODUCT,
    "payment_intent_data[metadata][ref]": b.ref,
    success_url: b.returnUrl + "?status=success",
    cancel_url: b.returnUrl + "?status=cancelled",
  });
  return [200, { id: s.id, url: s.url }];
}

async function verify(url, env) {
  const id = url.searchParams.get("id") || "", ref = url.searchParams.get("ref") || "";
  if (!SESSION.test(id) || !REF.test(ref)) return [400, { error: "bad_request" }];
  let s;
  try { s = await stripe(env, "GET", `checkout/sessions/${id}?expand[]=payment_intent.latest_charge`); }
  catch (e) { if (e.status === 404) return [200, { paid: false, status: "unknown" }]; throw e; }
  const ours = s.client_reference_id === ref && s.metadata && s.metadata.product === PRODUCT;
  if (!ours) return [200, { paid: false, status: "unknown" }];
  const charge = s.payment_intent && s.payment_intent.latest_charge;
  const refunded = !!(charge && charge.refunded);
  const paid = s.payment_status === "paid" && s.currency === "chf" && s.amount_total > 0 && !refunded;
  return [200, { paid, status: refunded ? "refunded" : s.status, created: s.created }];
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get("Origin");
    const allowed = sites(env).some((s) => new URL(s).origin === origin);
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin" };
    if (allowed) headers["Access-Control-Allow-Origin"] = origin;
    const send = ([status, body]) => new Response(JSON.stringify(body), { status, headers });
    if (req.method === "OPTIONS") {
      headers["Access-Control-Allow-Methods"] = "GET, POST";
      headers["Access-Control-Allow-Headers"] = "Content-Type";
      headers["Access-Control-Max-Age"] = "86400";
      return new Response(null, { status: 204, headers });
    }
    if (url.pathname === "/health") {
      const k = env.STRIPE_SECRET_KEY || "";
      return send([200, { ok: !!k, mode: /_live_/.test(k) ? "live" : (k ? "test" : "missing key"), priceRappen: price(env) }]);
    }
    if (!allowed) return send([403, { error: "origin" }]);
    try {
      if (req.method === "POST" && url.pathname === "/checkout") return send(await checkout(req, env));
      if (req.method === "GET" && url.pathname === "/verify") return send(await verify(url, env));
    } catch (e) {
      return send([502, { error: "payment_unavailable" }]);
    }
    return send([404, { error: "not_found" }]);
  },
};
