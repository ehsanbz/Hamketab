# Hamketab cloud worker

The worker is staged in Google Apps Script. It is intended to run hourly under
the Drive owner's Google account. Apps Script manages the Google OAuth grant.
The deployment uses the existing private spreadsheet and requires the owner
to authorize Sheets and Drive once. Folder sharing does not change.

`Code.gs` only processes explicitly configured, hash-pinned test images.
It never calls a recognition provider. The fixture observations exercise
multiple-book intake, a repeated title, private review and retry. A fixture is
not evidence that OCR or vision was run. Production recognition requires
provider approval and integration.
Fixture rows go into «آزمون ابری» tabs in the same private workbook. They
cannot change the production catalog, copies or review queue.

## Private configuration

Use the Apps Script project's script properties for non-secret configuration.

- `SHEET_ID`, `ROOT_ID`, `INBOX_ID`, `ARCHIVE_ID` are the IDs of the existing
  Hamketab workbook, Ham-Ketab folder and its two nested intake folders.
- `MEMBERS_JSON` maps approved filename labels to cities. Unregistered
  filenames never create an attributed copy.
- `FIXTURES_JSON` maps test Drive file IDs to `sha256`, `observations`
  and optional `failOnce`. Scope the fixtures to synthetic photos only.
- `PREVIEW_TEMPLATE_ID` optionally points to a file in the Ham-Ketab root
  generated with `python -B cloud/build_preview.py PATH`. The current
  public-safe preview HTML and JSON receive stable private Drive IDs stored in
  `PREVIEW_ID` and `CATALOG_ID` after the first successful export.

Run `installHourly` once after saving the project and granting account
authorization. This only installs the timer. `hourly` refuses to process
photos when called manually. The script lock prevents overlap. The private
«ورود ابری» tab records file IDs, content hashes, committed row plans and
safe failure codes. It is created in the existing workbook.

The hourly trigger refreshes the preview from the live Sheet even when there
are no new photos. `refreshCatalog` can retry only that operation. It validates
the payload before replacing a previous private file. The public
output includes approved bibliographic fields and explicitly published city
and lending fields. Until read-only Sheets sync is configured, Pages serves
the reviewed export in `site/catalog.json`. Check the approved rows and
public fields before updating the snapshot and its SHA-256 in the workflow.

Do not commit configuration dumps, tokens, source inventories, photos or
fixture images. Do not pause the existing local task until a real scheduled
cloud worker can process real photos with the approved provider.
