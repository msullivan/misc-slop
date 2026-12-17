"""The QR code has to say what the link says, to a decoder other than its maker."""

import json
import pathlib
import subprocess

import pytest
import zxingcpp
from PIL import Image

PUBLIC = pathlib.Path(__file__).parent.parent / "public"


@pytest.mark.parametrize("link", [
    "https://stop-leaks.vercel.app/monitor#ABCDE-12345",
    "https://stop-leaks-git-some-branch-some-long-team-name.vercel.app/monitor#ZZZZZ-00000",
])
def test_qr_decodes_to_the_link(link):
    script = "const { encode } = await import(process.argv[1]); console.log(JSON.stringify(encode(process.argv[2], { ecc: 'M', border: 4 }).data))"
    out = subprocess.run(["node", "--input-type=module", "-e", script, (PUBLIC / "share-qr.js").as_uri(), link], capture_output=True, check=True, text=True)
    rows = json.loads(out.stdout)
    image = Image.new("L", (len(rows), len(rows)))
    image.putdata([0 if dark else 255 for row in rows for dark in row])
    [found] = zxingcpp.read_barcodes(image.resize((len(rows) * 6,) * 2, Image.Resampling.NEAREST))
    assert found.text == link
