const query = document.querySelector("#query");
const language = document.querySelector("#language");
const city = document.querySelector("#city");
const loan = document.querySelector("#loan");
const member = document.querySelector("#member");
const list = document.querySelector("#books");
const status = document.querySelector("#status");
const numbers = new Intl.NumberFormat("fa");
const collator = new Intl.Collator("fa");
const bibliography = {
  publisher: "ناشر", year: "سال", edition: "ویرایش یا نوبت چاپ", isbn: "شابک",
};
const normalize = (value) => value.normalize("NFKC").toLowerCase()
  .replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/[\u200c\u200d]/g, " ")
  .replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim();

function text(tag, value) {
  const element = document.createElement(tag);
  element.dir = "auto";
  element.textContent = value;
  return element;
}

async function load() {
  const response = await fetch("./catalog.json", { cache: "no-cache" });
  if (!response.ok) throw new Error("Catalog request failed");
  const books = await response.json();
  const required = ["title", "author", "language"];
  const privatePreview = document.body.dataset.preview === "private";
  const fields = [...required, "translator", ...Object.keys(bibliography)];
  if (!Array.isArray(books) || !books.every((book) => book &&
    Object.keys(book).length === fields.length + 1 + Number(privatePreview) &&
    fields.every((key) => typeof book[key] === "string") &&
    required.every((key) => book[key]) &&
    Array.isArray(book.access) && book.access.every((place) => place &&
      Object.keys(place).length === 2 && typeof place.city === "string" &&
      typeof place.lendable === "boolean") &&
    (!privatePreview || Array.isArray(book.copies) && book.copies.every((copy) => copy &&
      Object.keys(copy).length === 2 && typeof copy.member_id === "string" &&
      typeof copy.city === "string")))) {
    throw new Error("Invalid catalog");
  }
  if (!books.length) {
    document.querySelector(".results").hidden = true;
    document.querySelector("#welcome").hidden = false;
    return;
  }
  document.querySelector(".controls").hidden = false;
  books.sort((first, second) => collator.compare(first.title, second.title));
  const languages = [...new Set(books.map((book) => book.language))].sort(collator.compare);
  for (const value of languages) language.add(new Option(value, value));
  const cities = [...new Set(books.flatMap((book) => book.access.map((place) => place.city)))].sort(collator.compare);
  for (const value of cities) city.add(new Option(value, value));
  document.querySelector("#city-filter").hidden = !cities.length;
  document.querySelector("#loan-filter").hidden = !cities.length;
  if (privatePreview) {
    document.querySelector("#member-filter").hidden = false;
    const members = [...new Set(books.flatMap((book) => book.copies.map((copy) => copy.member_id)))].sort();
    for (const value of members) member.add(new Option(value, value));
  }

  function render() {
    const terms = normalize(query.value).split(" ").filter(Boolean);
    const matchesPlace = (place) => (!city.value || place.city === city.value) &&
      (!loan.value || place.lendable);
    const matching = books.filter((book) => (!language.value || book.language === language.value) &&
      (!member.value || book.copies.some((copy) => copy.member_id === member.value)) &&
      (!(city.value || loan.value) || book.access.some(matchesPlace)) &&
      terms.every((term) => normalize([book.title, book.author, book.translator, book.isbn].join(" ")).includes(term)));
    const entries = matching.map((book) => {
      const entry = document.createElement("li");
      const heading = document.createElement("div");
      heading.className = "entry-heading";
      const byline = document.createElement("p");
      byline.append(text("bdi", book.author));
      if (book.translator) byline.append(" · ترجمهٔ ", text("bdi", book.translator));
      heading.append(text("h2", book.title), byline);
      const places = book.access.filter(matchesPlace);
      if (places.length) {
        const access = text("p", places.map((place) => place.city +
          (place.lendable ? "، قابل امانت" : "")).join(" · "));
        access.className = "entry-access";
        heading.append(access);
      }
      entry.append(heading);
      const details = document.createElement("dl");
      for (const [key, label] of Object.entries({ language: "زبان", ...bibliography })) {
        if (book[key]) details.append(text("dt", label), text("dd", book[key]));
      }
      entry.append(details);
      if (privatePreview) {
        const copies = book.copies.filter((copy) => !member.value || copy.member_id === member.value);
        if (copies.length) {
          const holders = document.createElement("div");
          holders.className = "holders";
          for (const copy of copies) {
            const holder = document.createElement("span");
            const identifier = text("bdi", copy.member_id);
            holder.append(identifier);
            if (copy.city) holder.append(" · " + copy.city);
            holders.append(holder);
          }
          heading.append(holders);
        }
      }
      return entry;
    });
    list.replaceChildren(...entries);
    document.querySelector("#reset").hidden = !(query.value || language.value || member.value ||
      city.value || loan.value);
    status.textContent = matching.length ? `${numbers.format(matching.length)} کتاب`
      : books.length ? "کتابی با این فیلترها پیدا نشد." : "فهرست هنوز خالی است.";
  }
  query.addEventListener("input", render);
  language.addEventListener("change", render);
  city.addEventListener("change", render);
  loan.addEventListener("change", render);
  member.addEventListener("change", render);
  document.querySelector("#reset").addEventListener("click", () => {
    query.value = language.value = member.value = city.value = loan.value = "";
    render();
  });
  render();
}

load().catch(() => { status.textContent = "دریافت فهرست ممکن نشد. صفحه را دوباره بارگیری کنید."; });
