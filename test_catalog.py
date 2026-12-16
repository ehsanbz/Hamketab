import json
import unittest
import uuid
from pathlib import Path

from catalog import BOOKS, COPIES, SCHEMA, isbn13, plan, table
from inbox import filename_member
from sync import build, project, loan_state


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
                    isbn="9780140328721", publisher="ناشر نمونه", year="۱۴۰۲", city="برلین")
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
        self.assertEqual(additions[COPIES][0]["loan_status"], "Unknown")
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

    def test_review_and_manual_edits(self):
        item = dict(photo_id="1" * 64, slot="1", title="عنوان", author="نویسنده",
                    language="فارسی", publisher="Press", member_id="m1", loan_status="Available",
                    loan_allowed="Yes")
        data, counts = plan({key: [] for key in SCHEMA}, [item])
        self.assertEqual(counts["review"], 1)
        self.assertEqual(data[COPIES][0]["loan_allowed"], "Unknown")
        data[COPIES][0].update(city="برلین", loan_allowed="Yes", loan_status="On loan")
        data[BOOKS][0].update(genre="رمان", topics="هویت")
        replay, counts = plan(data, [item, dict(item, photo_id="b" * 64, city="برلین")])
        self.assertFalse(replay[BOOKS] or replay[COPIES])
        self.assertEqual(counts["duplicates"], 2)
        self.assertEqual(data[COPIES][0]["loan_status"], "On loan")
        self.assertEqual(data[BOOKS][0]["topics"], "هویت")

    def test_projection(self):
        reg = [dict(city_key="berlin", city_fa="برلین", genre="رمان", topic="هویت"),
               dict(city_key="hamburg", city_fa="هامبورگ", genre="تاریخ", topic="جامعه")]
        book = dict(book_id="k1", title="الف", author="نویسنده", language="فارسی", approved="تأیید",
                    translator="مترجم", isbn="9780140328721", genre="رمان", topics="هویت؛ جامعه",
                    private_note="SENSITIVE", photo_id="SENSITIVE")
        copies = [dict(book_id="k1", member_id="SENSITIVE", city="Berlin", loan_allowed="Yes",
                       loan_status="Available"), dict(book_id="k1", city="Hamburg", loan_allowed="Yes",
                                                      loan_status="On loan")]
        result = project([book, dict(book, approved="", book_id="k2")], copies, reg)
        self.assertEqual(len(result), 1)
        self.assertNotIn("SENSITIVE", json.dumps(result))
        self.assertEqual(result[0]["topics"], ["هویت","جامعه"])
        self.assertEqual(result[0]["access"], [{"city":"برلین","states":["available"]},
                                                {"city":"هامبورگ","states":["on_loan"]}])
        for bad in [dict(city="Unregistered"), dict(city="Private street 7")]:
            with self.assertRaises((ValueError, KeyError)):
                project([book], [dict(copies[0], **bad)], reg)
        for key, value in [("author","https://example.test"), ("publisher","PERSON-01"),
                           ("translator","test@example.org"), ("edition","+49 123 456 789"),
                           ("topics","unknown"), ("isbn","12345")]:
            with self.assertRaises(ValueError):
                project([dict(book, **{key:value})], copies, reg)

    def test_status(self):
        for permission, status, expected in [
            ("No", "Available", "not_lendable"), ("Unknown","Available","unknown"),
            ("Yes","","status_unknown"), ("Yes","Unknown","status_unknown"),
            ("Yes","On loan","on_loan"), ("Yes","Available","available"), ("","","unknown")]:
            self.assertEqual(loan_state(dict(loan_allowed=permission,loan_status=status)),expected)

    def test_last_good(self):
        out = Path(__file__).with_name(f"catalog-test-{uuid.uuid4().hex}.local.json")
        try:
            out.write_bytes(b"previous")
            with self.assertRaises(ValueError):
                build([[["corrupt"]]], out)
            self.assertEqual(out.read_bytes(),b"previous")
        finally:
            out.unlink(missing_ok=True)

if __name__ == "__main__":
    unittest.main()
