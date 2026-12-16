import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { Workbook, SpreadsheetFile } = await import(
  pathToFileURL(require.resolve("@oai/artifact-tool")).href
);
const schema = JSON.parse(await readFile(process.argv[3], "utf8"));
const workbook = Workbook.create();
for (const [name, columns] of Object.entries(schema)) {
  const sheet = workbook.worksheets.add(name);
  const header = sheet.getRangeByIndexes(0, 0, 1, columns.length);
  header.values = [columns];
  header.format.fill = "#233B50";
  header.format.font.color = "#FFFFFF";
  header.format.font.bold = true;
  header.format.font.size = 10;
  header.format.rowHeight = 24;
  sheet.freezePanes.freezeRows(1);
  for (const [index, column] of columns.entries()) {
    const width = ["title", "author", "observation_id", "photo_id", "reason",
      "private_note", "visible_title"].includes(column) ? 250 : 130;
    sheet.getRangeByIndexes(0, index, 1, 1).format.columnWidthPx = width;
  }
}
workbook.recalculate();
const output = await SpreadsheetFile.exportXlsx(workbook);
await output.save(process.argv[2]);
