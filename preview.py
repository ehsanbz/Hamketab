"""Bundle an exported catalog and the Pages UI into a local file preview."""
import json
import re
import argparse
import base64
from pathlib import Path

from catalog import BOOKS, COPIES, PREVIEW, PUBLIC, SITE, atomic_text, table
from sync import project, VOCAB

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("source", type=Path)
parser.add_argument("destination", type=Path)
parser.add_argument("--sheet-snapshot", action="store_true", help="Private preview, including pending books")
parser.add_argument("--design-snapshot", action="store_true", help="Local public-layout proof using bibliographic fields")
args = parser.parse_args()
if args.sheet_snapshot and args.design_snapshot:
    parser.error("Choose one preview mode")
source = json.loads(args.source.read_text(encoding="utf-8-sig"))
if args.sheet_snapshot or args.design_snapshot:
    rows = table(BOOKS, source[BOOKS]["values"], ("book_id", *PREVIEW))
    copies = table(COPIES, source[COPIES]["values"], ("book_id", "member_id", "city"))
    registry = table(VOCAB, source[VOCAB]["values"], ("city_key", "city_fa", "genre", "topic"))
    books = project([dict(row, approved="تأیید") for row in rows], copies, registry)
    if args.sheet_snapshot:
        for book, row in zip(books, rows, strict=True):
            book["copies"] = [{k: c[k] for k in ("member_id", "city")} for c in copies
                              if c["book_id"] == row["book_id"] and c["member_id"]]
else:
    books = source
fields = {*PUBLIC, "access", "genre", "topics"}
if args.sheet_snapshot:
    fields.add("copies")
if not isinstance(books, list) or not all(isinstance(book, dict) and set(book) == fields for book in books):
    raise ValueError("Expected the public export")
html = (SITE / "index.html").read_text(encoding="utf-8")
css = (SITE / "style.css").read_text(encoding="utf-8")
font = base64.b64encode((SITE / "Vazirmatn.woff2").read_bytes()).decode("ascii")
css = css.replace("./Vazirmatn.woff2", f"data:font/woff2;base64,{font}")
js = (SITE / "catalog.js").read_text(encoding="utf-8")
data = json.dumps(books, ensure_ascii=False).replace("<", "\\u003c")
js = js.replace('await fetch("./catalog.json", { cache: "no-cache" })',
                'new Response(document.querySelector("#catalog-data").textContent)')
html = html.replace('<link rel="stylesheet" href="style.css">', f"<style>{css}</style>")
html = html.replace('<script src="catalog.js" defer></script>', "")
if args.sheet_snapshot:
    html = html.replace("<body>", '<body data-preview="private">')
html = html.replace("</body>", f'<script type="application/json" id="catalog-data">{data}</script>\n'
                    f"<script>{js}</script>\n</body>")
html = re.sub(r"<title>(.*?)</title>", r"<title>پیش‌نمایش \1</title>", html)
atomic_text(args.destination, html)
