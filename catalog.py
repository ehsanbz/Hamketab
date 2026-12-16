"""Append-only intake and read-only public export for Hamketab."""
import argparse
import hashlib
import json
import os
import re
import tempfile
import unicodedata
import uuid
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

BOOKS, COPIES, REVIEW, LOG = "کتاب‌ها", "نسخه‌های اعضا", "نیازمند بررسی", "ورود عکس‌ها"
REQUIRED = ("title", "author", "language")
EDITION = ("publisher", "year", "edition")
PUBLIC = (*REQUIRED, "translator", "isbn", *EDITION)
PREVIEW = PUBLIC
PUBLIC_CITY_COLUMNS = ("public_cities", "public_lending_cities")
HEADER_KEYS = {"امکان امانت": "loan_allowed", "وضعیت امانت": "loan_status"}
SCHEMA = {
    BOOKS: ("book_id", *REQUIRED, "isbn", *EDITION, "approved", "private_note", "translator"),
    COPIES: ("copy_id", "book_id", "member_id", "copy_ref", "loan_status", "city", "loan_allowed"),
    REVIEW: ("observation_id", "photo_id", "slot", "reason", "visible_title", "member_id", "city", "status"),
    LOG: ("observation_id", "photo_id", "slot", "result"),
}
SITE = Path(__file__).with_name("site")


def normalize(value):
    value = unicodedata.normalize("NFKC", value).casefold().translate(str.maketrans("يك", "یک"))
    value = re.sub(r"[\u200c\u200d]", " ", value)
    return " ".join("".join(c for c in value if not unicodedata.combining(c)).split())


def isbn13(value):
    digits = re.sub(r"[-\s]", "", value).upper()
    digits = "".join(str(unicodedata.decimal(c)) if c.isdecimal() else c for c in digits)
    if re.fullmatch(r"[0-9]{9}[0-9X]", digits):
        check = 10 if digits[-1] == "X" else int(digits[-1])
        if (sum(int(c) * (10 - i) for i, c in enumerate(digits[:9])) + check) % 11:
            return ""
        digits = "978" + digits[:9]
    elif not re.fullmatch(r"97[89][0-9]{10}", digits):
        return ""
    weight = sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(digits[:12]))
    check = str((-weight) % 10)
    return digits[:12] + check if len(digits) == 12 or digits[-1] == check else ""


def canonical_headers(headers):
    return tuple(HEADER_KEYS.get(value, value) for value in headers)


def table(name, values, fields):
    headers = canonical_headers(values[0]) if values else ()
    if len(set(headers)) != len(headers) or not set(fields) <= set(headers):
        raise ValueError(f"Invalid headers in {name}")
    return [
        {key: str(row[i]).strip() if i < len(row) and row[i] is not None else ""
         for i, key in enumerate(headers)}
        for row in values[1:] if any(value is not None and str(value).strip() for value in row)
    ]


def match(books, item):
    isbn = isbn13(item["isbn"])
    same_isbn = [book for book in books if isbn and isbn13(book["isbn"]) == isbn]
    identity = (*REQUIRED, *EDITION, "translator")
    if same_isbn:
        book = same_isbn[0]
        conflict = any(item[key] and book[key] and normalize(item[key]) != normalize(book[key])
                       for key in identity)
        return (book, "") if len(same_isbn) == 1 and not conflict else (None, "تعارض در ISBN یا مشخصات")
    peers = [book for book in books if all(
        normalize(book[key]) == normalize(item[key]) for key in ("title", "author")
    )]
    possible = [book for book in peers if not any(
        book[key] and item[key] and normalize(book[key]) != normalize(item[key])
        for key in ("language", *EDITION, "translator")
    ) and not (isbn and isbn13(book["isbn"]) and isbn13(book["isbn"]) != isbn)]
    if not possible:
        return None, ""
    if len(possible) == 1 and any(item[key] for key in EDITION) and all(
        normalize(possible[0][key]) == normalize(item[key]) for key in identity
    ):
        return possible[0], ""
    return None, "نسخه یا تطبیق کتاب نامطمئن است"


def plan(state, observations):
    additions = {name: [] for name in SCHEMA}
    books = list(state[BOOKS])
    copies = {(row["book_id"], row["member_id"], row["copy_ref"]) for row in state[COPIES]}
    seen = {row["observation_id"] for row in state[LOG]}
    counts = dict(books=0, copies=0, duplicates=0, review=0)
    for source in observations:
        photo = source["photo_id"]
        slot = source["slot"]
        if not re.fullmatch(r"[0-9a-f]{64}", photo) or not re.fullmatch(r"[a-zA-Z0-9_-]+", slot):
            raise ValueError("Use the original photo SHA-256 and a stable slot")
        key = f"{photo}:{slot}"
        if key in seen:
            counts["duplicates"] += 1
            continue
        seen.add(key)
        item = {field: source.get(field, "").strip() for field in PREVIEW}
        member = source.get("member_id", "").strip()
        city = source.get("city", "").strip() if member else ""
        reason = source.get("reason", "").strip()
        if not reason and not all(item[field] for field in REQUIRED):
            reason = "عنوان، نویسنده یا زبان نیاز به بررسی دارد"
        if not reason and item["isbn"] and not isbn13(item["isbn"]):
            reason = "ISBN خوانده‌شده معتبر نیست"
        book = None
        if not reason:
            book, reason = match(books, item)
        if not reason and book is None:
            book = dict(item, book_id=uuid.uuid4().hex, approved="", private_note="")
            books.append(book)
            additions[BOOKS].append(book)
            counts["books"] += 1
        # A known book can still need review for missing copy ownership or imprint details.
        metadata_issue = source.get("metadata_issue", "").strip()
        reason = "؛ ".join(filter(None, (reason, metadata_issue,
                                         "" if member else "عضو قفسه مشخص نشده است")))
        if reason:
            additions[REVIEW].append(dict(observation_id=key, photo_id=photo, slot=slot,
                                          reason=reason, visible_title=item["title"],
                                          member_id=member, city=city, status=""))
            result = "review"
            counts[result] += 1
        if book and member:
            copy = (book["book_id"], member, source.get("copy_ref", "").strip())
            copy_result = "duplicates" if copy in copies else "copies"
            if copy_result == "copies":
                copies.add(copy)
                additions[COPIES].append(dict(zip(
                    SCHEMA[COPIES], (uuid.uuid4().hex, *copy, source.get("loan_status", "").strip(), city,
                                     source.get("loan_allowed", "").strip())
                )))
            counts[copy_result] += 1
            if not reason:
                result = copy_result
        additions[LOG].append(dict(observation_id=key, photo_id=photo, slot=slot, result=result))
    return additions, counts


def publishable(rows):
    output = []
    for row in rows:
        if row["approved"] != "تأیید":
            continue
        book = {key: row.get(key, "") for key in PUBLIC}
        if (not all(book[key] for key in REQUIRED) or
                (book["isbn"] and not isbn13(book["isbn"])) or any(
            re.search(r"https?\s*:|www\.|@|(?:t\.me|drive\.google\.com|docs\.google\.com)/|"
                      r"(?:[+＋]?[\d][\s().-]*){8,}|\b[A-Za-z0-9_-]{25,}\b", value, re.I)
            for key, value in book.items() if key != "isbn"
        )):
            raise ValueError("An approved row failed the public metadata check")
        cities, lendable = (
            list(dict.fromkeys(part.strip() for part in re.split(r"[,،;؛\n]", row.get(key, ""))
                               if part.strip()))
            for key in PUBLIC_CITY_COLUMNS
        )
        if (not set(lendable) <= set(cities) or any(
                len(city) > 60 or not all(c.isalpha() or c in " -'’\u200c" for c in city)
                for city in cities)):
            raise ValueError("Use only approved city names and a subset for lending")
        book["access"] = [{"city": city, "lendable": city in lendable} for city in cities]
        output.append(book)
    return output


def export(rows, path):
    atomic_text(path, json.dumps(publishable(rows), ensure_ascii=False, indent=2) + "\n")


def atomic_text(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as temp:
        temporary = Path(temp.name)
    try:
        temporary.write_text(data, encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


class Sheets:
    def __init__(self):
        sheet_id = os.environ["HAMKETAB_SHEET_ID"]
        if not re.fullmatch(r"[A-Za-z0-9_-]+", sheet_id):
            raise ValueError("Expected a spreadsheet ID")
        self.url = "https://sheets.googleapis.com/v4/spreadsheets/" + sheet_id
        self.token = os.environ["HAMKETAB_SHEETS_TOKEN"]

    def call(self, suffix, body=None):
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}
        request = Request(self.url + suffix, headers=headers,
                          data=None if body is None else json.dumps(body).encode())
        with urlopen(request, timeout=30) as reply:
            return json.load(reply)

    def read(self, fields_by_tab):
        query = urlencode([("valueRenderOption", "FORMATTED_VALUE"), *(
            ("ranges", f"'{name}'!A:{chr(64 + width)}") for name, width in fields_by_tab.items()
        )])
        ranges = self.call("/values:batchGet?" + query)["valueRanges"]
        return [result.get("values", []) for result in ranges]

    def append(self, additions, header_rows):
        tabs = self.call("?" + urlencode({"fields": "sheets(properties(sheetId,title))"}))["sheets"]
        ids = {tab["properties"]["title"]: tab["properties"]["sheetId"] for tab in tabs}
        requests = []
        for name, rows in additions.items():
            if rows:
                requests.append({"appendCells": {
                    "sheetId": ids[name], "fields": "userEnteredValue",
                    "rows": [{"values": [{"userEnteredValue": {"stringValue": row[key]}}
                                         for key in header_rows[name]]} for row in rows],
                }})
        if requests:
            self.call(":batchUpdate", {"requests": requests})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    sync = subs.add_parser("sync")
    sync.add_argument("--out", type=Path, default=SITE / "catalog.json")
    sync.add_argument("--values", type=Path, help="Local connector readback of Books as a JSON cell grid")
    ingest = subs.add_parser("ingest")
    ingest.add_argument("observations", type=Path)
    ingest.add_argument("--apply", action="store_true")
    identify = subs.add_parser("photo-id")
    identify.add_argument("photo", type=Path)
    args = parser.parse_args()
    if args.command == "photo-id":
        print(hashlib.sha256(args.photo.read_bytes()).hexdigest())
        return
    if args.command == "sync":
        if args.values:
            values = json.loads(args.values.read_text(encoding="utf-8-sig"))
        else:
            values, = Sheets().read({BOOKS: len(SCHEMA[BOOKS]) + len(PUBLIC_CITY_COLUMNS)})
        export(table(BOOKS, values, (*PUBLIC, "approved")), args.out)
        return
    sheets = Sheets()
    values_by_tab = dict(zip(SCHEMA, sheets.read({name: len(fields) for name, fields in SCHEMA.items()}),
                             strict=True))
    if any(canonical_headers(values[0]) != SCHEMA[name] for name, values in values_by_tab.items() if values):
        raise ValueError("Intake requires the expected header order")
    state = {name: table(name, values, SCHEMA[name]) for name, values in values_by_tab.items()}
    additions, counts = plan(state, json.loads(args.observations.read_text(encoding="utf-8-sig")))
    if args.apply:
        sheets.append(additions, {name: canonical_headers(values[0]) for name, values in values_by_tab.items()})
    print(json.dumps(counts))


if __name__ == "__main__":
    main()
