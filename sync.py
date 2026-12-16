"""Read the public projection inputs only. Never log rows or Google errors."""
import hashlib
import json
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import urlencode

from catalog import BOOKS, COPIES, PUBLIC, SCHEMA, Sheets, atomic_text, canonical_headers, isbn13

VOCAB = "واژگان"
BLOCKS = [(BOOKS, "A:I", SCHEMA[BOOKS][:9]), (BOOKS, "K:M", ("translator", "genre", "topics")),
          (COPIES, "B:B", ("book_id",)), (COPIES, "E:G", ("loan_status", "city", "loan_allowed")),
          (VOCAB, "A:D", ("city_key", "city_fa", "genre", "topic"))]
DANGER = re.compile(r'https?\s*:|www\.|[\u202a-\u202e\u2066-\u2069<>@/\\]|'
                    r'(?:\d[\s().+-]*){8,}|[A-Za-z0-9_-]{24,}|[a-z]{2,}-\d{2,}|'
                    r'(?:[a-z0-9-]+\.)+(?:de|ir|com|net|org|io|me)\b|'
                    r'(?:strasse|straße|platz|weg)\s*\d|(?:خیابان|کوچه|پلاک)\s*\d', re.I)


def clean(value):
    return str(value or "").strip()


def fetch():
    query = urlencode([("valueRenderOption", "FORMATTED_VALUE"),
                       *(("ranges", f"'{tab}'!{region}") for tab, region, _ in BLOCKS)])
    data = Sheets().call("/values:batchGet?" + query)
    return [r["values"] for r in data["valueRanges"]]


def decode(blocks):
    tables = {}
    for (name, _, keys), grid in zip(BLOCKS, blocks, strict=True):
        if not grid or canonical_headers(grid[0]) != keys:
            raise ValueError("header mismatch")
        rows = tables.setdefault(name, [])
        for i, raw in enumerate(grid[1:]):
            if i == len(rows):
                rows.append({})
            rows[i].update({k: clean(raw[j]) if j < len(raw) else "" for j, k in enumerate(keys)})
    return tables


def loan_state(row):
    allowed = row.get("loan_allowed", "").casefold()
    status = row.get("loan_status", "").casefold()
    if allowed in {"no", "خیر", "نه"}:
        return "not_lendable"
    if allowed not in {"yes", "بله", "مجاز", "قابل امانت"}:
        return "unknown"
    if status in {"available", "موجود", "آزاد"}:
        return "available"
    if status in {"on loan", "در امانت"}:
        return "on_loan"
    return "status_unknown"


def vocabulary(rows):
    cities, genres, topics = {}, set(), set()
    for r in rows:
        key, label = r.get("city_key", "").casefold(), r.get("city_fa", "")
        for v in (label, r.get("genre"), r.get("topic")):
            if v and not re.fullmatch(r"[آ-غف-یۀءؤئکگپچژ ‌]{1,42}", v):
                raise ValueError("unsafe vocabulary")
        if key or label:
            if not label or not key or len(key) > 48 or not all(c.isalpha() or c in " -." for c in key):
                raise ValueError("invalid city")
            if key in cities or label in cities:
                raise ValueError("duplicate city")
            cities[key] = cities[label] = label
        if r.get("genre"):
            genres.add(r["genre"])
        if r.get("topic"):
            topics.add(r["topic"])
    if not cities or not topics or not genres:
        raise ValueError("empty vocabulary")
    return cities, genres, topics


def project(books, copies, registry):
    cities, genres, topics = vocabulary(registry)
    by_id = {}
    for row in books:
        if not any(row.values()):
            continue
        key = row["book_id"]
        if not key or key in by_id:
            raise ValueError("invalid book key")
        by_id[key] = {}
    order = ("available", "on_loan", "status_unknown", "unknown", "not_lendable")
    for row in copies:
        if not any(row.values()):
            continue
        key = row["book_id"]
        if key not in by_id:
            raise ValueError("orphaned copy")
        if not row.get("city"):
            continue
        city = cities[row["city"].casefold()]
        by_id[key].setdefault(city, set()).add(loan_state(row))
    output = []
    for row in books:
        if row.get("approved") != "تأیید":
            continue
        book = {k: row.get(k, "") for k in PUBLIC}
        if not all(book[k] for k in ("title", "author", "language")):
            raise ValueError("incomplete bibliography")
        for k, v in book.items():
            if k != "isbn" and (DANGER.search(unicodedata.normalize("NFKC", v)) or len(v) > 320 or
                                v.startswith(("=", "+", "@")) or not v.isprintable() and
                                not v.replace("\u200c", "").isprintable()):
                raise ValueError("unsafe bibliography")
        if book["isbn"]:
            book["isbn"] = isbn13(book["isbn"])
            if not book["isbn"]:
                raise ValueError("invalid ISBN")
        tags = list(dict.fromkeys(t.strip() for t in re.split("[؛;،,\n]", row.get("topics","")) if t.strip()))
        genre = row.get("genre", "")
        if genre and genre not in genres or set(tags) - topics:
            raise ValueError("unrecognized classification")
        access = [{"city": city, "states": [s for s in order if s in states]}
                  for city, states in sorted(by_id[row["book_id"]].items())]
        output.append(dict(book, genre=genre, topics=tags, access=access))
    return output


def build(blocks, destination):
    data = decode(blocks)
    books = project(data[BOOKS], data[COPIES], data[VOCAB])
    if not any(row.get("book_id") for row in data[BOOKS]):
        raise ValueError("missing inventory")
    payload = (json.dumps(books, ensure_ascii=False, indent=2) + "\n").encode()
    atomic_text(destination, payload.decode())
    print(f"Approved books {len(books)} / SHA-256 {hashlib.sha256(payload).hexdigest()}")


if __name__ == "__main__":
    try:
        # Only private, local tests supply a saved response as the second argument.
        build(json.loads(Path(sys.argv[2]).read_bytes()) if len(sys.argv) > 2 else fetch(), Path(sys.argv[1]))
    except Exception as exc:
        print("Export blocked. Check source, schema and classifications.", type(exc).__name__, getattr(exc, "code", ""))
        sys.exit(1)
