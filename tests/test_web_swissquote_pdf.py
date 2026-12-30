"""Only the Swissquote "Kontoauszug" PDF is accepted; other documents are named."""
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
const b = require('fs').readFileSync('sample_data/' + process.argv[1]);
self.SQPdf.parseKontoauszug(new Uint8Array(b).buffer, L).then(
  (r) => console.log('OK', r.transactions.length, r.warnings.length),
  (e) => console.log('ERROR', e.wrongDocument, e.message));
"""


def run(name):
    out = subprocess.run([node, "-e", JS, name], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return out.strip().splitlines()[-1]


def test_transaktionsaufstellung_is_rejected_as_wrong_document():
    msg = run("sample_transaktionsaufstellung.pdf")
    assert msg.startswith("ERROR true Falsches Dokument («Transaktionsaufstellung»)")


def test_kontoauszug_for_full_year_is_accepted():
    assert run("sample_kontoauszug.pdf") == "OK 3 0"
