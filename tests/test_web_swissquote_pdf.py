"""Swissquote "Transaktionsaufstellung" PDF (layout since 2026), fictitious sample."""
import json
import shutil
import subprocess

import pytest

from tests.conftest import ROOT

node = shutil.which("node")
pytestmark = pytest.mark.skipif(node is None, reason="Node.js not available")

JS = """
global.self = global;
const L = require('./web/vendor/pdf.min.js');
L.GlobalWorkerOptions.workerSrc = process.cwd() + '/web/vendor/pdf.worker.min.js';
require('./web/pdfparse.js');
const C = require('./web/core.js'), b = require('fs').readFileSync('sample_data/sample_transaktionsaufstellung.pdf');
self.SQPdf.parseKontoauszug(new Uint8Array(b).buffer, L).then((r) => {
  const c = C.classify(r.transactions, 'CH');
  console.log('RESULT' + JSON.stringify({ r, c, bad: self.SQPdf._isinFrom('CH00388633514') }));
});
"""


@pytest.fixture(scope="module")
def res():
    out = subprocess.run([node, "-e", JS], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return json.loads(out.split("RESULT", 1)[1])


def inst(res, name):
    return next(i for i in res["c"]["instruments"] if i["name"].startswith(name))


def test_account_and_balances(res):
    assert res["r"]["account"] == {"holderName": "Erika Muster", "iban": "CH0000000000000000000", "customerNumber": "9999999"}
    assert res["r"]["balances"] == [{"currency": "CHF", "amount": 5066.02}, {"currency": "USD", "amount": 245.62}]
    assert res["r"]["year"] == 2025 and len(res["r"]["transactions"]) == 14


def test_isin_market_digit_is_removed_and_checked(res):
    assert inst(res, "NESTLE")["isin"] == "CH0038863350"
    assert res["bad"] == ""


def test_trades_across_page_break_and_dividend_tax(res):
    n = inst(res, "NESTLE")
    assert n["closingQty"] == 15
    assert (round(n["income"][0]["gross"], 2), n["income"][0]["tax"]) == (61, 21.35)


def test_title_keeps_its_own_currency_when_settled_in_another(res):
    f = inst(res, "iSh MSCI Wld")
    assert (f["currency"], f["closingQty"], f["movements"][0]["unitPrice"]) == ("CHF", 5, 80)


def test_multiline_name_crypto_and_interest(res):
    assert inst(res, "VANGUARD")["name"] == "VANGUARD INTRMDIAT TRM TRSRY ETF"
    assert inst(res, "Bitcoin")["secType"] == "crypto"
    # Debit interest is not income.
    assert [i["net"] for i in res["c"]["cashInterest"]] == [1.97]


def test_booking_without_title_is_reported_as_missing(res):
    assert res["c"]["ignored"] == 1
    assert "Capital Gain" in res["c"]["warnings"][0]
    assert not any("Endsaldo" in w for w in res["c"]["warnings"])
