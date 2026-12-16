# Hosted worker

The standalone Apps Script project uses the existing private workbook. Its installer verifies SHEET_ID and TAB_IDS_JSON (books, copies, review, log), then installs one hourly handler and an on-edit handler for lending validation. The owner must authorize Drive, Sheets, external ISBN requests and trigger management. Google manages this OAuth grant. GitHub uses an independent read-only federated identity.

Keep ROOT_ID, INBOX_ID, ARCHIVE_ID, MEMBERS_JSON and PREVIEW_TEMPLATE_ID in private project properties. Keep originals and observations private. The member lookup supplies the city. Missing cities require review. Upload an empty template produced by cloud/build_preview.py when the interface changes.

FIXTURES_JSON is for synthetic fixtures only. REVIEWED_JSON holds verified production transcriptions by Drive file ID with sha256 and observations. Each observation needs a unique stable slot. The script does not use a vision provider. Unconfigured images remain in Inbox. Test writes use isolated tabs. Never scan archive during intake. The ledger records the hash, file ID, attempt details and expected book and copy keys. Review-only imports stay in Inbox. Resolve incomplete or conflicting plans in the private ledger before retrying.

Classification sends only a validated ISBN to Open Library. It requires a matching title, author, ISBN and unambiguous genre and subject mapping. Uncertain matches enter review. Existing classifications and manually edited lending values are preserved on replay. The edit trigger normalizes non-lendable copies to Not applicable, and the hourly pass covers API edits. The public website uses sync.py with a separate read-only identity. No credentials or configuration payloads belong in this repository.
