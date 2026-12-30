#!/usr/bin/env python3
"""Build a single self-contained offline filmlab.html + web zip for GitHub Releases.

Browsers block fetch() of .wasm/.json/.bin on file:// URLs, so the standalone HTML
embeds prime_isp.wasm, presets_t3mujinpack.json, sample_k10d_raw.bin, and filmlab.js
directly so double-clicking filmlab.html works offline with zero server.
"""
import base64
import json
import os
import re
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
DIST = os.path.join(ROOT, "dist")


def main() -> int:
    os.makedirs(DIST, exist_ok=True)
    html = open(os.path.join(WEB, "index.html"), "r", encoding="utf-8").read()
    js = open(os.path.join(WEB, "filmlab.js"), "r", encoding="utf-8").read()
    wasm_b64 = base64.b64encode(open(os.path.join(WEB, "prime_isp.wasm"), "rb").read()).decode("ascii")
    sample_b64 = base64.b64encode(open(os.path.join(WEB, "sample_k10d_raw.bin"), "rb").read()).decode("ascii")
    presets_json = open(os.path.join(WEB, "presets_t3mujinpack.json"), "r", encoding="utf-8").read()
    # Validate presets JSON cleanly
    json.loads(presets_json)

    inline_script = (
        "<script>\n"
        f"window.__K10_INLINE__ = {{\n"
        f"  wasmB64: {json.dumps(wasm_b64)},\n"
        f"  sampleB64: {json.dumps(sample_b64)},\n"
        f"  presets: {presets_json}\n"
        f"}};\n"
        "</script>\n"
        "<script>\n"
        f"{js}\n"
        "</script>"
    )
    m = re.search(r'<script src="filmlab\.js(?:\?[^"]*)?"></script>', html)
    if not m:
        print("error: could not find filmlab.js script tag in web/index.html", file=sys.stderr)
        return 1
    standalone = html[:m.start()] + inline_script + html[m.end():]

    out_html = os.path.join(DIST, "filmlab.html")
    with open(out_html, "w", encoding="utf-8") as f:
        f.write(standalone)

    out_zip = os.path.join(DIST, "k10d-film-lab-web.zip")
    web_files = [
        "index.html", "filmlab.js", "prime_isp.wasm", "presets_t3mujinpack.json",
        "sample_k10d_raw.bin", "manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png",
    ]
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for fn in web_files:
            zf.write(os.path.join(WEB, fn), arcname=os.path.join("k10d-film-lab", fn))

    print(f"Built {out_html} ({os.path.getsize(out_html):,} B)")
    print(f"Built {out_zip} ({os.path.getsize(out_zip):,} B)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
