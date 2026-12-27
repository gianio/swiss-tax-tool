"""Paywall: payment/worker.js against a fake Stripe, and scripts/configure_site.py."""

import json
import shutil
import subprocess

import pytest

from scripts.configure_site import main as configure
from tests.conftest import ROOT

node = shutil.which("node")

HARNESS = """
const calls=[]; let session={};
globalThis.fetch=async(u,o)=>{calls.push([u,o]);
  if(session.fail) return new Response(JSON.stringify({error:{type:'x',message:'secret detail'}}),{status:session.fail});
  return new Response(JSON.stringify(session),{status:200});};
console.error=()=>{};
const w=(await import(ROOT+'/payment/worker.js')).default;
const env={STRIPE_SECRET_KEY:'sk_test_x',ALLOWED_SITES:'https://www.a.ch,https://x.github.io/app'};
const ref='a'.repeat(24), id='cs_test_abcdefghijkl', O='https://www.a.ch';
const go=async(m,p,b,origin=O)=>{const r=await w.fetch(new Request('https://w'+p,{method:m,headers:origin?{Origin:origin}:{},body:b&&JSON.stringify(b)}),env);
  return [r.status,await r.json(),r.headers.get('Access-Control-Allow-Origin')];};
const body={ref,method:'twint',returnUrl:'https://www.a.ch/paid.html'};
"""


def run(script):
    src = f"const ROOT={json.dumps(ROOT.as_uri())};" + HARNESS + script
    out = subprocess.run([node, "--input-type=module", "-e", src], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


@pytest.mark.skipif(node is None, reason="Node.js not available")
def test_checkout_price_is_fixed_by_the_server():
    r, params = run("""session={id,url:'https://checkout.stripe.com/x'};
      const r=await go('POST','/checkout',{...body,amount:1,price:1});
      console.log(JSON.stringify([r,Object.fromEntries(new URLSearchParams(calls[0][1].body))]));""")
    assert r == [200, {"id": "cs_test_abcdefghijkl", "url": "https://checkout.stripe.com/x"}, "https://www.a.ch"]
    assert params["line_items[0][price_data][unit_amount]"] == "1000"
    assert params["line_items[0][price_data][currency]"] == "chf"
    assert params["payment_method_types[0]"] == "twint"


@pytest.mark.skipif(node is None, reason="Node.js not available")
def test_checkout_rejects_bad_input_without_calling_stripe():
    statuses, calls = run("""const s=[];
      s.push((await go('POST','/checkout',body,'https://evil.ch'))[0]);
      s.push((await go('POST','/checkout',body,null))[0]);
      s.push((await go('POST','/checkout',{...body,returnUrl:'https://evil.ch/paid.html'}))[0]);
      s.push((await go('POST','/checkout',{...body,returnUrl:'https://www.a.ch.evil.ch/paid.html'}))[0]);
      s.push((await go('POST','/checkout',{...body,ref:'x'}))[0]);
      s.push((await go('POST','/checkout',{...body,method:'paypal'}))[0]);
      s.push((await go('GET','/verify?id=../charges&ref='+ref))[0]);
      console.log(JSON.stringify([s,calls.length]));""")
    assert statuses == [403, 403, 400, 400, 400, 400, 400] and calls == 0


@pytest.mark.skipif(node is None, reason="Node.js not available")
def test_verify_only_accepts_own_paid_unrefunded_sessions():
    paid = run("""const ok={client_reference_id:ref,metadata:{product:'taxtli-steuerauszug'},payment_status:'paid',currency:'chf',amount_total:1000,created:5,status:'complete',payment_intent:{latest_charge:{refunded:false}}};
      const out=[];
      for (const s of [ok,{...ok,payment_status:'unpaid'},{...ok,client_reference_id:'b'.repeat(24)},{...ok,metadata:{}},{...ok,payment_intent:{latest_charge:{refunded:true}}},{fail:404}]) {
        session=s; out.push((await go('GET',`/verify?id=${id}&ref=${ref}`))[1].paid);}
      session={fail:401}; const e=await go('GET',`/verify?id=${id}&ref=${ref}`);
      console.log(JSON.stringify([out,e]));""")
    assert paid[0] == [True, False, False, False, False, False]
    assert paid[1][0] == 502 and "secret" not in json.dumps(paid[1])


@pytest.fixture
def site(tmp_path):
    for f in ("*.html", "*.js", "*.webmanifest"):
        for p in (ROOT / "web").glob(f):
            shutil.copy(p, tmp_path)
    return tmp_path


def test_configure_nothing_set_changes_nothing(site):
    before = {p.name: p.read_bytes() for p in site.iterdir()}
    assert "Testphase" in configure(site, {})[0]
    assert before == {p.name: p.read_bytes() for p in site.iterdir()}


def test_configure_all(site):
    notes = configure(site, {
        "PAYMENT_API_URL": "https://pay.example.workers.dev/", "OPERATOR_NAME": "Muster & Co",
        "OPERATOR_ADDRESS": "Musterstrasse 1, 8000 Zürich", "OPERATOR_EMAIL": "a@example.ch",
        "SITE_DOMAIN": "https://www.example.ch/"})
    assert notes == ["::notice::Paywall aktiv"]
    assert 'apiUrl: "https://pay.example.workers.dev"' in (site / "config.js").read_text()
    assert "connect-src 'self' https://pay.example.workers.dev;" in (site / "index.html").read_text()
    for f in ("agb", "datenschutz", "impressum", "haftungsausschluss"):
        s = (site / f"{f}.html").read_text()
        body = s[s.index("<body"):]
        assert "[" not in body and "Entwurf" not in body and "taxtli.ch" not in body, f
    assert "Muster &amp; Co" in (site / "impressum.html").read_text()
    assert "Gerichtsstand ist Zürich." in (site / "agb.html").read_text()
    assert "(example.ch)" in (site / "barcode.js").read_text()


@pytest.mark.parametrize("bad", ["http://pay.example.ch", "https://a.ch/path", "https://a.ch; script-src *"])
def test_configure_rejects_bad_api_url(site, bad):
    with pytest.raises(SystemExit):
        configure(site, {"PAYMENT_API_URL": bad})


def test_unknown_bookings_are_counted_as_missing():
    js = """const c=require('./web/core.js');
      const t=(type,row)=>({row,dateKey:20250105,date:'2025-01-05',type,symbol:'X',name:'X',isin:'US0378331005',
        quantity:1,unitPrice:10,costs:0,net:10,currency:'USD'});
      const r=c.classify([t('Kauf',1),t('1000000001 Verkaufen - MUSTER ORD',2),t('1000000002 Dividende - MUSTER ORD',3)],'CH');
      console.log(r.ignored, r.warnings.length)"""
    out = subprocess.run(["node", "-e", js], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    assert out.split() == ["2", "2"]
