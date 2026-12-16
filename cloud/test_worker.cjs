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
    member_id: "PRIVATE", private_note: "SECRET", book_id:"k" };
  const first = JSON.parse(JSON.stringify(hkPublic([pending, approved],
    [{city:"Berlin",book_id:"k",loan_allowed:"Yes",loan_status:"Available"},
     {city:"هامبورگ",book_id:"k",loan_allowed:"Yes",loan_status:"On loan"}],
    [{city_key:"berlin",city_fa:"برلین"},{city_key:"hamburg",city_fa:"هامبورگ"}])));
  assert.equal(first.length, 1);
  assert.equal(first[0].isbn, approved.isbn);
  assert.equal(first[0].access[0].city, "برلین");
  assert.deepEqual(first[0].access.map(x=>x.states),[["available"],["on_loan"]]);
  assert.equal(JSON.stringify(first).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(first).includes("SECRET"), false);
  assert.equal(hkPublic([{ ...approved, title: "Edited" }])[0].title, "Edited");
  assert.throws(() => hkPublic([{ ...approved, publisher: "https://example.test/private" }]), /invalid_public_metadata/);
  assert.equal(hkMember("unregistered.jpg", {})[0], "");
});

test("classification requires exact ISBN, author and title", ()=>{
  const b={title:"Example",author:"Writer",isbn:"9780140328721"};
  const m={title:b.title,authors:[{name:b.author}],identifiers:{isbn_13:[b.isbn]},
    subjects:[{name:"Fiction"},{name:"Family"}]};
  assert.equal(runtime.hkClassify(b,m).genre,"رمان");
  assert.equal(runtime.hkClassify(b,m).topics,"خانواده");
  assert.equal(runtime.hkClassify({...b,author:"Other"},m),null);
  assert.equal(runtime.hkClassify({...b,isbn:""},m),null);
  assert.equal(runtime.hkClassify(b,{...m,subjects:[{name:"Fiction"}]}),null);
});

test("lending is normalized independently of import",()=>{
  const values=["Available","On loan","","Not applicable"];
  runtime.hkNormalizeLending({headers:["loan_status"],rows:values.map((v,i)=>({
    row:i+2,data:{loan_allowed:i?"Yes":"No",loan_status:v}})),
    sheet:{getRange:n=>({getFormula:()=>"",getDisplayValue:()=>values[n-2],
      setValue:v=>{values[n-2]=v}})}},2,5);
  assert.deepEqual(values,["Not applicable","On loan","Unknown","Unknown"]);
});

test("verify physical links before archive, survive a partial write and replay",()=>{
  const sheets=emptySheets();
  let tab;
  const records = [];
  const ledger={getLastRow:()=>records.length,
    getDataRange:()=>({getDisplayValues:()=>records}),
    getRange:row=>({setValues:data=>records.splice(row-1,data.length,...data),setNumberFormat(){}})};
  const book={getSheetByName:n=>n==="ورود ابری"?tab:null,
    insertSheet:()=>{tab=ledger;tab.setFrozenRows=()=>{};return tab;}};
  const inbox={id:1,getId:()=>1}, archive={id:2,getId:()=>2};
  let storage=inbox, moves=0,seq=0;
  Object.assign(runtime,{Utilities:{getUuid:()=>"key-"+ ++seq},
    hkParents:(f,id)=>storage.id===id,hkHash:()=>hash,
    hkWorksheetState:()=>Object.fromEntries(Object.entries(sheets).map(([k,s])=>[k,hkRead(s,HK_FIELDS[k])]))});
  const file={getId:()=>"sample",getName:()=>"EXAMPLE-01__shelf.jpg",getBlob:()=>null,
    moveTo:dest=>{storage=dest;moves++;}};
  const run=()=>runtime.hkProcessFile(file,inbox,archive,book,
    {sha256:hash,observations,failOnce:true},{"EXAMPLE-01":"برلین"});
  file.getLastUpdated=()=>new Date(0);
  assert.equal(runtime.hkAwaitReview(file,book,{},runtime.hkLedger(book)),true);
  assert.equal(runtime.hkAwaitReview(file,book,{},runtime.hkLedger(book)),false);
  assert.equal(records.length,2);
  assert.equal(records[1][2],"needs_review");
  assert.equal(records[1][5],"unknown_member");
  assert.equal(moves,0);
  assert.throws(run,/injected_sheet_write_failure/);
  assert.equal(storage,inbox);
  assert.equal(records[1][2],"retry");
  assert.equal(sheets.books.getLastRow(),3);
  assert.equal(sheets.copies.getLastRow(),1);
  run();
  assert.equal(records[1][2],"archived");
  assert.equal(storage,archive);
  assert.deepEqual(Object.values(sheets).map(s=>s.getLastRow()-1),[2,2,1,4]);
  run();
  assert.equal(moves,1);
  storage=inbox;
  const cp=sheets.copies.getDataRange().getDisplayValues();
  cp[1][cp[0].indexOf("book_id")]="broken";
  assert.throws(run,/unconfirmed_sheet_write/);
  assert.equal(storage,inbox);
  assert.equal(moves,1);
});
