"use strict";
const $ = id => document.getElementById(id);
const numbers = new Intl.NumberFormat("fa");
const compare = new Intl.Collator("fa").compare;
const privateView = document.body.dataset.preview === "private";
const states = {
  available: "آمادهٔ امانت", on_loan: "در امانت", not_lendable: "امانت داده نمی‌شود",
  status_unknown: "امانت مجاز، وضعیت نامشخص", unknown: "امکان امانت نامشخص"
};
const imprint = { language:"زبان", publisher:"ناشر", year:"سال", edition:"چاپ یا ویرایش", isbn:"شابک" };
const normalize = value => value.normalize("NFKC").toLowerCase()
  .replace(/ي/g,"ی").replace(/ك/g,"ک").replace(/[۰-۹٠-٩]/g,c=>String(c.charCodeAt(0)&15))
  .replace(/[\u200c\u200d]/g," ").replace(/\p{M}/gu,"").replace(/(\d)-(?=\d)/g,"$1").trim();
function el(tag, value="", cls="") {
  const node=document.createElement(tag);
  node.textContent=value;
  if (cls) node.className=cls;
  return node;
}
function validate(book) {
  const keys=["title","author","translator","genre",...Object.keys(imprint)];
  return book && Object.keys(book).length===keys.length+2+Number(privateView) &&
    keys.every(k=>typeof book[k]==="string") && book.title && book.author && book.language &&
    Array.isArray(book.topics) && book.topics.every(t=>typeof t==="string") &&
    Array.isArray(book.access) && book.access.every(p=>p && Object.keys(p).length===2 &&
      typeof p.city==="string" && Array.isArray(p.states) && p.states.length &&
      p.states.every(s=>Object.hasOwn(states,s))) &&
    (!privateView || Array.isArray(book.copies));
}
function entry(book, places) {
  const li=el("li"), info=el("div","","info"), title=el("h2"), by=el("p","","byline");
  title.append(el("bdi",book.title));
  by.append(el("bdi",book.author));
  if (book.translator) by.append("  ·  ترجمهٔ ",el("bdi",book.translator));
  const subjects=el("p","","subjects");
  if (book.genre) subjects.append(el("strong",book.genre));
  if (book.topics.length) subjects.append(el("span",book.topics.join("، ")));
  info.append(title,by,subjects);
  const details=el("dl");
  for (const [k,label] of Object.entries(imprint)) {
    if (!book[k]) continue;
    const value=el("dd");
    value.append(el("bdi",book[k]));
    details.append(el("dt",label), value);
  }
  const access=el("div","","access");
  for (const place of places) {
    const line=el("div","","place");
    line.append(el("strong",place.city));
    for (const state of place.states) line.append(el("span",states[state],"badge "+state));
    access.append(line);
  }
  if (!places.length) access.append(el("span","شهر نامشخص","badge unknown"));
  if (privateView) for (const copy of book.copies) {
    if ((!$("member").value || copy.member_id===$("member").value) &&
        (!$("city").value || copy.city===$("city").value)) access.append(el("bdi",copy.member_id));
  }
  li.append(info,details,access);
  return li;
}
async function load() {
  const response = await fetch("./catalog.json", { cache: "no-cache" });
  if (!response.ok) throw Error();
  const books=await response.json();
  if (!Array.isArray(books) || !books.every(validate)) throw Error();
  books.sort((a,b)=>compare(a.title,b.title));
  const options = (id,values)=>{
    for (const value of [...new Set(values.filter(Boolean))].sort(compare)) $(id).add(new Option(value,value));
  };
  options("city",books.flatMap(b=>b.access.map(a=>a.city)));
  options("topic",books.flatMap(b=>b.topics));
  for (const key of ["language","genre"]) options(key,books.map(b=>b[key]));
  if (privateView) {
    $("member-filter").hidden=false;
    options("member",books.flatMap(b=>b.copies.map(c=>c.member_id)));
  }
  const items=books.map(b=>[b,normalize([b.title,b.author,b.translator,b.isbn].join(" "))]);
  const form=$("filters");
  form.hidden=false;
  function render() {
    const terms=normalize($("query").value).split(/\s+/).filter(Boolean);
    const city=$("city").value, loan=$("available").checked, member=$("member").value;
    const output=[];
    for (const [b,haystack] of items) {
      if (!terms.every(t=>haystack.includes(t)) ||
          ["genre","language"].some(k=>$(k).value && $(k).value!==b[k]) ||
          ($("topic").value && !b.topics.includes($("topic").value)) ||
          (member && !b.copies.some(c=>c.member_id===member && (!city || c.city===city)))) continue;
      const places=b.access.filter(p=>(!city || city===p.city) && (!loan || p.states.includes("available")));
      if ((city || loan) && !places.length) continue;
      output.push(entry(b,places));
    }
    $("books").replaceChildren(...output);
    $("status").textContent=numbers.format(output.length)+" کتاب";
    const active=Array.from(form.querySelectorAll("select")).map(s=>{
      s.classList.toggle("selected",!!s.value);
      return s.value;
    }).some(Boolean) || !!$("query").value || loan;
    $("reset").disabled=!active;
    $("message").hidden=output.length>0;
    $("message").textContent=!books.length ? "هنوز کتابی برای نمایش تأیید نشده است." :
      loan ? "با این فیلترها کتابی با وضعیت «آمادهٔ امانت» پیدا نشد. گزینهٔ «فقط قابل امانت» را بردارید." :
      "کتابی پیدا نشد. واژهٔ دیگری جست‌وجو کنید یا فیلترها را پاک کنید.";
  }
  form.addEventListener("input",render);
  form.addEventListener("submit",e=>e.preventDefault());
  form.addEventListener("reset",()=>setTimeout(()=>{render();$("query").focus();},0));
  render();
}
load().catch(()=>{ $("message").hidden=false; $("message").textContent="دریافت فهرست ممکن نشد. صفحه را دوباره بارگیری کنید."; });
