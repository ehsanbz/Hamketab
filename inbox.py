"""Plan a photo's atomic Sheets append, then archive after verified readback."""
import argparse
import hashlib
import json
import os
import re
import uuid
from pathlib import Path

from catalog import BOOKS, COPIES, LOG, SCHEMA, canonical_headers, plan, table

ROOT = Path(__file__).resolve().parent
INBOX = ROOT / "Inbox"
MEMBERS = ROOT / ".local" / "members.local.json"
EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".tif", ".tiff", ".bmp", ".avif"}


def scan(inbox=INBOX):
    return sorted(path for path in inbox.iterdir() if path.suffix.casefold() in EXTENSIONS
                  and not path.is_symlink() and not path.is_junction() and path.is_file())


def photo_id(path):
    with path.open("rb") as photo:
        return hashlib.file_digest(photo, "sha256").hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def filename_member(photo, members):
    match = re.fullmatch(r"([a-zA-Z0-9][a-zA-Z0-9-]*)(?:_+[^_].*)?", photo.stem)
    if not match:
        return "", ""
    identifier = match[1].upper()
    return (identifier, members[identifier]) if identifier in members else ("", "")


def write(path, data):
    temporary = path.with_name(f".{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def check_tabs(snapshot):
    expected = read(ROOT / ".local" / "production-tabs.local.json")
    if any(snapshot[tab].get("sheetId") != expected.get(tab) for tab in SCHEMA):
        raise ValueError("Check the original production workbook and tab IDs")


def prepare(photo, observations, snapshot, members=None):
    check_tabs(snapshot)
    digest = photo_id(photo)
    positions = [item["slot"] for item in observations]
    if not positions or len(positions) != len(set(positions)):
        raise ValueError("Provide each visible book or unreadable area once")
    member, city = filename_member(photo, members or {})
    observations = [dict(item, photo_id=digest) for item in observations]
    for item in observations:
        if member and item.get("member_id") and item["member_id"].upper() != member:
            raise ValueError("The declared owner conflicts with the registered filename prefix")
        # Inbox attribution requires a registered filename, independent of photo contents.
        item.update(member_id=member, city=city)
    state = {}
    for tab, columns in SCHEMA.items():
        grid = snapshot[tab]["values"]
        if not grid or canonical_headers(grid[0]) != columns:
            raise ValueError(f"Unexpected header order for {tab}")
        state[tab] = table(tab, grid, columns)
    additions, counts = plan(state, observations)
    requests = [
        {"appendCells": {"sheetId": snapshot[tab]["sheetId"], "fields": "userEnteredValue",
            "rows": [{"values": [{"userEnteredValue": {"stringValue": row[key]}}
                                 for key in SCHEMA[tab]]} for row in rows]}}
        for tab, rows in additions.items() if rows
    ]
    return {"photo_id": digest, "counts": counts, "rows": additions, "requests": requests}


def confirmed(journal, snapshot):
    present, expected = 0, 0
    for tab, rows in journal["rows"].items():
        columns = SCHEMA[tab]
        stored = table(tab, snapshot[tab]["values"], columns)
        by_id = {}
        for row in stored:
            by_id.setdefault(row[columns[0]], []).append(row)
        for row in rows:
            expected += 1
            matches = by_id.get(row[columns[0]], [])
            if not matches:
                continue
            if len(matches) != 1 or (not journal.get("verified") and
                                     any(matches[0][key] != value for key, value in row.items())):
                raise ValueError(f"Readback differs from the planned row in {tab}")
            present += 1
    return "confirmed" if present == expected else "absent" if present == 0 else "partial"


def archive(photo, journal, snapshot, inbox=INBOX, journal_path=None):
    if photo not in scan(inbox) or photo_id(photo) != journal["photo_id"]:
        raise ValueError("The original inbox image is no longer available or has changed")
    check_tabs(snapshot)
    events = journal["rows"][LOG]
    if not events or all(event["result"] == "review" for event in events) and not journal["rows"][COPIES]:
        raise ValueError("Review-only photo retained for reconciliation")
    keys = {r["book_id"] for r in table(BOOKS, snapshot[BOOKS]["values"], ("book_id",))}
    if any(row["book_id"] not in keys for row in journal["rows"][COPIES]):
        raise ValueError("A copy's book is missing")
    if confirmed(journal, snapshot) != "confirmed":
        raise ValueError("Sheets has not confirmed every expected row")
    if journal_path and not journal.get("verified"):
        journal["verified"] = True
        write(journal_path, journal)
    folder = inbox / "archive"
    if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != inbox.resolve():
        raise ValueError("Archive folder must stay inside Inbox")
    folder.mkdir(exist_ok=True)
    target = folder / photo.name
    if target.exists() or target.is_symlink():
        target = folder / f"{photo.stem}-{uuid.uuid4().hex}{photo.suffix}"
    # Windows rename is no-clobber. On POSIX use a no-clobber hard link then unlink.
    if os.name == "nt":
        photo.rename(target)
    else:
        target.hardlink_to(photo)
        photo.unlink()
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    subs.add_parser("scan")
    for name in ("prepare", "status", "archive"):
        command = subs.add_parser(name)
        command.add_argument("photo", type=Path)
        command.add_argument("journal", type=Path)
        command.add_argument("snapshot", type=Path)
        if name == "prepare":
            command.add_argument("observations", type=Path)
    args = parser.parse_args()
    members = read(MEMBERS) if MEMBERS.is_file() else {}
    if args.command == "scan":
        print(json.dumps([{"name": path.name, "photo_id": photo_id(path),
                           "member_id": member, "city": city}
                          for path in scan() for member, city in [filename_member(path, members)]]))
        return
    if args.photo not in scan():
        raise ValueError("Provide the absolute path of a top-level inbox photo")
    snapshot = read(args.snapshot)
    if args.command == "prepare":
        if args.journal.exists():
            raise ValueError("Reuse the existing journal")
        write(args.journal, prepare(args.photo, read(args.observations), snapshot, members))
    else:
        journal = read(args.journal)
        if args.command == "status":
            print(confirmed(journal, snapshot))
        else:
            print(archive(args.photo, journal, snapshot, journal_path=args.journal))


if __name__ == "__main__":
    main()
