import json
import unittest
import uuid
from pathlib import Path

from catalog import BOOKS, COPIES, SCHEMA, export, isbn13, plan, table
from inbox import filename_member


class CatalogTests(unittest.TestCase):
    def test_filename_uses_only_registered_owner(self):
        members = {"EXAMPLE-01": "برلین"}
        self.assertEqual(filename_member(Path("example-01__shelf.jpg"), members), ("EXAMPLE-01", "برلین"))
        self.assertEqual(filename_member(Path("EXAMPLE-01.jpg"), members), ("EXAMPLE-01", "برلین"))
        self.assertEqual(filename_member(Path("EXAMPLE-01_new.jpg"), members), ("EXAMPLE-01", "برلین"))
        self.assertEqual(filename_member(Path("EXAMPLE-02__shelf.jpg"), members), ("", ""))

    def test_intake_with_overlaps_replay_owner_and_manual_edits(self):
        state = {tab: [] for tab in SCHEMA}
        book = dict(title="باغ کاغذی", author="نویسندهٔ نمونه", language="فارسی",
                    isbn="9780140328721", publisher="ناشر نمونه", year="۱۴۰۲")
        first = dict(book, photo_id="1" * 64, slot="1", member_id="m1")
        observations = [
            first,
            first,
            dict(first, photo_id="2" * 64),
            dict(first, photo_id="3" * 64, member_id="m2"),
            dict(first, slot="2", title="کتاب دیگر", isbn="", member_id="m1"),
            dict(first, slot="3", title="", reason="عطف پوشیده"),
            dict(first, slot="4", member_id=""),
        ]
        additions, counts = plan(state, observations)
        self.assertEqual(counts, dict(books=2, copies=3, duplicates=2, review=2))
        self.assertEqual(additions[COPIES][0]["loan_status"], "")
        self.assertEqual(additions[COPIES][0]["book_id"], additions[COPIES][1]["book_id"])
        additions[BOOKS][0]["author"] = "اصلاح دستی"
        replay, counts = plan(additions, observations)
        self.assertEqual(counts, dict(books=0, copies=0, duplicates=7, review=0))
        self.assertFalse(any(replay.values()))
        self.assertEqual(additions[BOOKS][0]["author"], "اصلاح دستی")

    def test_isbn_and_uncertain_edition(self):
        self.assertEqual(isbn13("0-14-032872-6"), "9780140328721")
        self.assertEqual(isbn13("9780140328722"), "")
        state = {tab: [] for tab in SCHEMA}
        item = dict(photo_id="1" * 64, slot="1", title="عنوان", author="نویسنده",
                    language="فارسی", edition="اول", member_id="m1")
        state, _ = plan(state, [item])
        _, counts = plan(state, [dict(item, photo_id="2" * 64, edition="")])
        self.assertEqual(counts, dict(books=0, copies=0, duplicates=0, review=1))

    def test_safe_export_and_last_good(self):
        out = Path(__file__).with_name(f"catalog-test-{uuid.uuid4().hex}.local.json")
        try:
            rows = table(BOOKS, [
                ["title", "author", "language", "approved", "private_note"],
                ["A title", "An author", "انگلیسی", "تأیید", "secret marker"],
                ["Unapproved", "Someone", "فارسی", "", "private"],
            ], ("title", "author", "language", "approved"))
            export(rows, out)
            rows[0].update(translator="A translator", isbn="9780140328721",
                           publisher="A publisher", member_id="PRIVATE_ID", city="PRIVATE_CITY",
                           public_cities="برلین؛ هامبورگ", public_lending_cities="برلین")
            export(rows, out)
            self.assertEqual(json.loads(out.read_text(encoding="utf-8")), [{
                "title": "A title", "author": "An author", "language": "انگلیسی",
                "translator": "A translator", "isbn": "9780140328721",
                "publisher": "A publisher", "year": "", "edition": "",
                "access": [{"city": "برلین", "lendable": True}, {"city": "هامبورگ", "lendable": False}],
            }])
            previous = out.read_bytes()
            rows[0]["title"] = "https://example.com/private"
            with self.assertRaises(ValueError):
                export(rows, out)
            self.assertEqual(out.read_bytes(), previous)
        finally:
            out.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
