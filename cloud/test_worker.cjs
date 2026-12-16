const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const runtime = vm.createContext({ SpreadsheetApp: { flush() {} } });
vm.runInContext(fs.readFileSync(path.join(__dirname, "Code.gs"), "utf8") +
  "\nthis.worker={hkPlan,hkCommit,hkRead,hkPublic,hkMember,HK_FIELDS};", runtime);
const { hkPlan, hkCommit, hkRead, hkPublic, hkMember, HK_FIELDS } = runtime.worker;
const hash = "a".repeat(64);
const observations = [
  { slot: "r1c1", title: "Test shelf A", author: "Test author A", language: "فارسی", isbn: "9780140328721" },
  { slot: "r1c2", title: "Test shelf B", author: "Test author B", language: "فارسی", publisher: "Press" },
  { slot: "r1c3", title: "Test shelf A", author: "Test author A", language: "فارسی", isbn: "9780140328721" },
  { slot: "r1c4", reason: "Title unreadable" },
];

function emptySheets() {
  return Object.fromEntries(Object.entries(HK_FIELDS).map(([key, header]) => {
    const rows = [Array.from(header)];
    return [key, {
      getDataRange: () => ({ getDisplayValues: () => rows }),
      getLastRow: () => rows.length,
      getRange: (row) => ({
        setValues: (data) => rows.splice(row - 1, data.length, ...data),
        setNumberFormat() {},
      }),
    }];
  }));
}

test("multiple books, repeated title, review, partial failure and same-plan retry", () => {
  const sheets = emptySheets();
  const snapshot = () => Object.fromEntries(Object.entries(sheets).map(([key, sheet]) =>
    [key, hkRead(sheet, HK_FIELDS[key])]));
  const state = Object.fromEntries(Object.keys(HK_FIELDS).map(key => [key, []]));
  let id = 0;
  const plan = hkPlan(state, observations, hash, "MEMBER-01", "برلین", () => "id-" + ++id);
  assert.equal(plan.books.length, 2);
  assert.equal(plan.copies.length, 2);
  assert.equal(plan.review.length, 1);
  assert.equal(plan.log.length, 4);
  assert.throws(() => hkCommit(snapshot(), plan, true), /injected_sheet_write_failure/);
  assert.equal(snapshot().books.rows.length, 2);
  assert.equal(snapshot().copies.rows.length, 0);
  hkCommit(snapshot(), plan, false);
  hkCommit(snapshot(), plan, false);
  const fresh = snapshot();
  assert.deepEqual(Object.values(fresh).map(tab => tab.rows.length), [2, 2, 1, 4]);
  const data = Object.fromEntries(Object.entries(fresh).map(([key, table]) =>
    [key, table.rows.map(row => row.data)]));
  assert.equal(hkPlan(data, observations, hash, "MEMBER-01", "برلین", () => "unneeded").books.length, 0);
  const other = hkPlan(data, observations, "b".repeat(64), "MEMBER-02", "", () => "id-" + ++id);
  assert.equal(other.books.length, 0);
  assert.equal(other.copies.length, 2);
});

test("public edit updates export and private fields never leave the worker", () => {
  const pending = { title: "Pending", author: "Author", language: "فارسی", approved: "" };
  const approved = { ...pending, title: "Approved", approved: "تأیید", isbn: "9780140328721",
    member_id: "PRIVATE", private_note: "SECRET", public_cities: "برلین" };
  const first = JSON.parse(JSON.stringify(hkPublic([pending, approved])));
  assert.equal(first.length, 1);
  assert.equal(first[0].isbn, approved.isbn);
  assert.equal(first[0].access[0].city, "برلین");
  assert.equal(JSON.stringify(first).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(first).includes("SECRET"), false);
  assert.equal(hkPublic([{ ...approved, title: "Edited" }])[0].title, "Edited");
  assert.throws(() => hkPublic([{ ...approved, publisher: "https://example.test/private" }]), /invalid_public_metadata/);
  assert.equal(hkMember("unregistered.jpg", {})[0], "");
});
