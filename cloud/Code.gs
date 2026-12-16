const HK_TABS = {
  books: 'کتاب‌ها', copies: 'نسخه‌های اعضا', review: 'نیازمند بررسی', log: 'ورود عکس‌ها',
  ledger: 'ورود ابری',
};
const HK_BIB = ['title', 'author', 'language', 'translator', 'isbn', 'publisher', 'year', 'edition'];
const HK_LEDGER = ['file_id', 'sha256', 'state', 'plan_json', 'updated_at', 'error'];
const HK_FIELDS = {
  books: ['book_id', ...HK_BIB, 'approved', 'genre', 'topics'],
  copies: ['copy_id', 'book_id', 'member_id', 'copy_ref', 'city', 'loan_allowed', 'loan_status'],
  review: ['observation_id', 'photo_id', 'slot', 'reason', 'visible_title', 'member_id', 'city', 'status'],
  log: ['observation_id', 'photo_id', 'slot', 'result'],
};

function hkConfig() {
  const props = PropertiesService.getScriptProperties();
  const fields = ['SHEET_ID', 'INBOX_ID', 'ARCHIVE_ID', 'ROOT_ID'];
  const result = Object.fromEntries(fields.map(key => [key, props.getProperty(key)]));
  if (fields.some(key => !result[key])) throw Error('missing_configuration');
  result.members = JSON.parse(props.getProperty('MEMBERS_JSON') || '{}');
  return { ...result, props };
}

function installHourly() {
  const config = hkConfig();
  const book = hkProduction(config);
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'hkEdited')) {
    ScriptApp.newTrigger('hkEdited').forSpreadsheet(book).onEdit().create();
  }
  if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === 'hourly')) {
    ScriptApp.newTrigger('hourly').timeBased().everyHours(1).create();
  }
}

function hourly(event) {
  if (!event || !event.triggerUid) throw Error('scheduled_trigger_required');
  hkLocked(() => {
    const config = hkConfig();
    const spreadsheet = hkProduction(config);
    try {
      hkRunInbox(config, spreadsheet);
    } finally {
      try { hkMaintain(spreadsheet); } finally { hkRefresh(config, spreadsheet); }
      if (spreadsheet.getSheetByName('آزمون ابری ' + HK_TABS.books)) hkRefresh(config, spreadsheet, true);
    }
  });
}

function refreshCatalog() {
  hkLocked(() => {
    const config = hkConfig();
    hkRefresh(config, hkProduction(config));
  });
}

function hkLocked(work) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try { work(); } finally { lock.releaseLock(); }
}

function hkRead(sheet, required) {
  if (!sheet) throw Error('missing_tab');
  const grid = sheet.getDataRange().getDisplayValues();
  const headers = grid[0].map(value =>
    ({ 'وضعیت امانت': 'loan_status', 'امکان امانت': 'loan_allowed' })[value] || value);
  if (required.some(key => !headers.includes(key))) throw Error('missing_column');
  const rows = grid.slice(1).map((cells, index) => {
    const data = Object.fromEntries(headers.flatMap((name, i) => name ? [[name, cells[i].trim()]] : []));
    return { row: index + 2, data };
  }).filter(row => row.data[headers[0]] || (headers[0]==='city_key' && (row.data.genre||row.data.topic)));
  return { sheet, headers, rows };
}

function hkLedger(spreadsheet) {
  let sheet = spreadsheet.getSheetByName(HK_TABS.ledger);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(HK_TABS.ledger);
    sheet.getRange(1, 1, 1, HK_LEDGER.length).setValues([HK_LEDGER]);
    sheet.setFrozenRows(1);
  }
  return hkRead(sheet, HK_LEDGER);
}

function hkParents(file, id) {
  const parents = file.getParents();
  while (parents.hasNext()) if (parents.next().getId() === id) return true;
  return false;
}

function hkHash(blob) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, blob.getBytes())
    .map(byte => (byte & 255).toString(16).padStart(2, '0')).join('');
}

function hkText(value) { return typeof value === 'string' ? value.trim() : ''; }
function hkNorm(value) {
  return hkText(value).normalize('NFKC').toLowerCase().replace(/ي/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u200c\u200d]/g, ' ').replace(/\p{M}/gu, '').replace(/\s+/g, ' ');
}

function hkISBN(value) {
  const digits = hkText(value).toUpperCase().replace(/[\s-]/g, '')
    .replace(/[۰-۹٠-٩]/g, char => String(char.charCodeAt(0) & 15));
  const sum = (text, weight) => [...text].reduce((total, digit, i) => total + Number(digit) * weight(i), 0);
  if (/^[0-9]{9}[0-9X]$/.test(digits)) {
    if ((sum(digits.slice(0, 9), i => 10 - i) + (digits[9] === 'X' ? 10 : Number(digits[9]))) % 11) return '';
    const body = '978' + digits.slice(0, 9);
    return body + ((10 - sum(body, i => i % 2 ? 3 : 1) % 10) % 10);
  }
  return /^97[89][0-9]{10}$/.test(digits) && sum(digits, i => i % 2 ? 3 : 1) % 10 === 0 ? digits : '';
}

function hkMember(name, members) {
  const match = /^([a-z0-9][a-z0-9-]*)(?:_+[^_].*)?\.[a-z0-9]+$/i.exec(name);
  const key = match ? match[1].toUpperCase() : '';
  return Object.prototype.hasOwnProperty.call(members, key) ? [key, hkText(members[key])] : ['', ''];
}

function hkMatch(books, book) {
  const isbn = hkISBN(book.isbn);
  const imprint = ['publisher', 'year', 'edition', 'translator'];
  const conflict = (existing, keys) => keys.some(key => book[key] && existing[key] &&
    hkNorm(book[key]) !== hkNorm(existing[key]));
  const exact = books.filter(existing => isbn && hkISBN(existing.isbn) === isbn);
  if (exact.length) return exact.length === 1 && !conflict(exact[0], HK_BIB.filter(key => key !== 'isbn'))
    ? exact[0] : false;
  const possible = books.filter(existing => ['title', 'author'].every(key => hkNorm(book[key]) === hkNorm(existing[key])) &&
    !conflict(existing, ['language', ...imprint]) &&
    !(isbn && hkISBN(existing.isbn) && isbn !== hkISBN(existing.isbn)));
  if (!possible.length) return null;
  return possible.length === 1 && imprint.slice(0, 3).some(key => book[key]) &&
    ['language', ...imprint].every(key => hkNorm(book[key]) === hkNorm(possible[0][key]))
    ? possible[0] : false;
}

function hkPlan(state, observations, hash, member, city, makeId) {
  const plan = Object.fromEntries(Object.keys(HK_FIELDS).map(key => [key, []]));
  plan.links = [];
  const books = state.books.slice();
  const copies = state.copies.slice();
  const seen = new Set(state.log.map(item => item.observation_id));
  const slots = new Set();
  if (!Array.isArray(observations) || !observations.length || observations.length > 50) throw Error('invalid_observations');
  for (const raw of observations) {
    const slot = hkText(raw.slot);
    if (!/^[\w-]{1,40}$/.test(slot) || slots.has(slot)) throw Error('invalid_slot');
    slots.add(slot);
    const observation_id = hash + ':' + slot;
    if (seen.has(observation_id)) continue;
    const book = Object.fromEntries(HK_BIB.map(key => [key, hkText(raw[key]).slice(0, 400)]));
    let reason = hkText(raw.reason).slice(0, 400);
    if (!reason && (!book.title || !book.author || !book.language)) reason = 'عنوان، نویسنده یا زبان نیاز به بررسی دارد';
    if (!reason && book.isbn && !hkISBN(book.isbn)) reason = 'شابک خوانده‌شده معتبر نیست';
    let match = reason ? false : hkMatch(books, book);
    if (!reason && match === false) reason = 'تطبیق نسخه نیاز به بررسی دارد';
    if (!reason && !match) {
      match = { ...book, book_id: makeId(), approved: '' };
      books.push(match);
      plan.books.push(match);
    }
    reason = [reason, hkText(raw.metadata_issue).slice(0, 400), member ? (city ? '' : 'شهر نسخه مشخص نیست') : 'عضو قفسه مشخص نشده است']
      .filter(Boolean).join('؛ ');
    let result = reason ? 'review' : 'duplicates';
    if (match && member && !copies.some(copy => copy.book_id === match.book_id &&
        copy.member_id === member && !copy.copy_ref)) {
      const copy = { copy_id: makeId(), book_id: match.book_id, member_id: member, city, loan_allowed:'Unknown', loan_status:'Unknown' };
      copies.push(copy);
      plan.copies.push(copy);
      if (!reason) result = 'copies';
    }
    if (match && member) {
      const owned = copies.filter(c=>c.book_id===match.book_id && c.member_id===member && !c.copy_ref);
      if (owned.length!==1) throw Error('ambiguous_copy');
      plan.links.push({observation_id, book_id:match.book_id, copy_id:owned[0].copy_id, member_id:member});
    }
    if (reason) plan.review.push({ observation_id, photo_id: hash, slot, reason,
      visible_title: book.title, member_id: member, city, status: '' });
    plan.log.push({ observation_id, photo_id: hash, slot, result });
  }
  return plan;
}

function hkWorksheetState(spreadsheet, testOnly) {
  return Object.fromEntries(Object.entries(HK_FIELDS).map(([key, required]) => {
    const name = (testOnly ? 'آزمون ابری ' : '') + HK_TABS[key];
    let sheet = spreadsheet.getSheetByName(name);
    if (!sheet && testOnly) {
      sheet = spreadsheet.insertSheet(name);
      sheet.getRange(1, 1, 1, required.length).setValues([required]);
      sheet.setFrozenRows(1);
    }
    return [key, hkRead(sheet, required)];
  }));
}

function hkCells(table, records, row) {
  if (!records.length) return;
  const cells = records.map(record => table.headers.map(key => hkText(record[key])));
  const range = table.sheet.getRange(row, 1, cells.length, cells[0].length);
  range.setNumberFormat('@');
  range.setValues(cells.map(values => values.map(value => /^[=+\-@]/.test(value) ? "'" + value : value)));
}

function hkVerify(state, plan) {
  const fresh = Object.fromEntries(Object.keys(HK_FIELDS).map(k=>
    [k,hkRead(state[k].sheet,HK_FIELDS[k]).rows.map(r=>r.data)]));
  for (const k of Object.keys(HK_FIELDS)) {
    const pk=HK_FIELDS[k][0];
    for (const row of plan[k]) {
      const found=fresh[k].filter(r=>r[pk]===row[pk]);
      if (found.length!==1 || !hkConfirmed(k,found[0],row)) throw Error('unconfirmed_sheet_write_'+k);
    }
  }
  for(const link of plan.links||[]) {
    if(fresh.books.filter(b=>b.book_id===link.book_id).length!==1 ||
       fresh.copies.filter(c=>c.copy_id===link.copy_id && c.book_id===link.book_id &&
                           c.member_id===link.member_id).length!==1) throw Error('unconfirmed_sheet_write_link');
  }
  return fresh;
}

function hkConfirmed(k,data,row) {
  const editable = k==='copies' ? ['loan_status','loan_allowed','city'] : k==='books' ?
    ['approved','genre','topics'] : k==='review' ? ['status'] : [];
  return Object.entries(row).every(([key,v])=>editable.includes(key)||data[key]===v);
}

function hkCommit(state, plan, simulateFailure) {
  const order = Object.keys(HK_FIELDS);
  for (const key of order) {
    const table = state[key];
    const primary = HK_FIELDS[key][0];
    const missing = plan[key].filter(record => {
      const current = table.rows.filter(row => row.data[primary] === record[primary]);
      if (current.length > 1 || current.length && !hkConfirmed(key,current[0].data,record)) throw Error('readback_conflict_' + key);
      return !current.length;
    });
    hkCells(table, missing, table.sheet.getLastRow() + 1);
    if (simulateFailure && key === 'books') throw Error('injected_sheet_write_failure');
  }
  SpreadsheetApp.flush();
  hkVerify(state, plan);
}

function hkSaveLedger(table, row, data) {
  hkCells(table, [{ ...data, updated_at: new Date().toISOString() }], row);
  SpreadsheetApp.flush();
}

function hkAwaitReview(file, spreadsheet, members, ledger) {
  const id = file.getId(), modified = file.getLastUpdated().getTime();
  const prior = ledger.rows.filter(r => r.data.file_id === id);
  if (prior.some(r => Date.parse(r.data.updated_at) >= modified)) return false;
  const hash = hkHash(file.getBlob());
  if (prior.some(r => r.data.sha256 === hash)) return false;
  const [member, city] = hkMember(file.getName(),members);
  const error = !member ? 'unknown_member' : !city ? 'missing_city' : 'awaiting_transcription';
  const record = {file_id:id, sha256:hash, state:'needs_review', error};
  const row = ledger.sheet.getLastRow()+1;
  hkSaveLedger(ledger,row,record);
  const stored = hkLedger(spreadsheet).rows.find(r=>r.row===row)?.data;
  if (!stored || Object.keys(record).some(k=>stored[k]!==record[k])) throw Error('unconfirmed_sheet_write_ledger');
  return true;
}

function hkRunInbox(config, spreadsheet) {
  const inbox = DriveApp.getFolderById(config.INBOX_ID);
  const archive = DriveApp.getFolderById(config.ARCHIVE_ID);
  if (!hkParents(archive, inbox.getId()) || !hkParents(inbox, config.ROOT_ID)) throw Error('unexpected_folders');
  const fixtures = JSON.parse(config.props.getProperty('FIXTURES_JSON') || '{}');
  const reviewed = JSON.parse(config.props.getProperty('REVIEWED_JSON') || '{}');
  const files = inbox.getFiles();
  const until = Date.now() + 160000;
  let visited = 0, pending;
  while (files.hasNext() && visited < 25 && Date.now() < until) {
    const file = files.next();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.getMimeType())) continue;
    const testOnly = Boolean(fixtures[file.getId()]);
    const source = testOnly ? fixtures[file.getId()] : reviewed[file.getId()];
    try {
      if (!source) {
        if (!pending) pending=hkLedger(spreadsheet);
        if (hkAwaitReview(file,spreadsheet,config.members,pending)) visited++;
        continue;
      }
      visited++;
      hkProcessFile(file, inbox, archive, spreadsheet, source, config.members, testOnly);
    } catch (error) {
      console.warn('Photo retained for retry or review.');
    }
  }
}

function hkProcessFile(file, inbox, archive, spreadsheet, fixture, members, testOnly=true) {
  if (!hkParents(file, inbox.getId())) return;
  const hash = hkHash(file.getBlob());
  if (hash !== fixture.sha256) throw Error('fixture_hash_mismatch');
  const ledger = hkLedger(spreadsheet);
  const prior = ledger.rows.find(entry => entry.data.file_id === file.getId() && entry.data.sha256 === hash);
  if (!prior && ledger.rows.some(entry => entry.data.sha256 === hash &&
      !['verified', 'archived','needs_review'].includes(entry.data.state))) throw Error('duplicate_waits_for_original');
  const row = prior ? prior.row : ledger.sheet.getLastRow() + 1;
  const record = prior ? { ...prior.data } : { file_id: file.getId(), sha256: hash, state: 'prepared', error: '' };
  try {
    const state = hkWorksheetState(spreadsheet, testOnly);
    if (!['verified', 'archived'].includes(record.state)) {
      if (!record.plan_json) {
        const [member, city] = hkMember(file.getName(), members);
        const input = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, value.rows.map(x => x.data)]));
        const other=ledger.rows.find(x=>x.data.sha256===hash && x.data.plan_json &&
          ['verified','archived'].includes(x.data.state));
        const newPlan=hkPlan(input,fixture.observations,hash,member,city,Utilities.getUuid);
        if (!newPlan.log.length && !other) throw Error('missing_original_plan');
        if (other && JSON.parse(other.data.plan_json).links?.some(x=>x.member_id!==member))
          throw Error('conflicting_member');
        const planned=other ? other.data.plan_json : JSON.stringify(newPlan);
        if (planned.length > 40000) throw Error('plan_too_large');
        record.plan_json = planned;
        record.state = 'prepared';
        record.error = '';
        hkSaveLedger(ledger, row, record);
      }
      const plan = JSON.parse(record.plan_json);
      hkCommit(state, plan, testOnly && fixture.failOnce === true && !record.error && plan.books.length > 0);
      record.state = 'verified';
      record.error = '';
      hkSaveLedger(ledger, row, record);
    }
    const expected=JSON.parse(record.plan_json);
    hkVerify(state,expected);
    const readback=hkLedger(spreadsheet).rows.find(r=>r.row===row)?.data;
    if(!readback || readback.file_id!==file.getId() || readback.sha256!==hash ||
       readback.plan_json!==record.plan_json) throw Error('unconfirmed_sheet_write_ledger');
    if (!expected.links?.length || expected.log.length!==fixture.observations.length ||
        expected.log.some(e=>!expected.links.some(l=>l.observation_id===e.observation_id) &&
          !expected.review.some(r=>r.observation_id===e.observation_id))) throw Error('needs_photo_review');
    if (!hkParents(file, inbox.getId()) || hkHash(file.getBlob()) !== hash) throw Error('file_changed');
    file.moveTo(archive);
    if (!hkParents(file, archive.getId()) || hkParents(file, inbox.getId())) throw Error('move_unconfirmed');
    record.state = 'archived';
    hkSaveLedger(ledger, row, record);
  } catch (error) {
    record.state = 'retry';
    record.error = /^(?:needs_photo_review|conflicting_member|missing_original_plan|readback_conflict|unconfirmed_sheet_write|injected_sheet_write_failure|file_changed|move_unconfirmed|plan_too_large)/.test(error.message)
      ? error.message : 'service_error';
    hkSaveLedger(ledger, row, record);
    throw error;
  }
}

function hkPublic(rows, copies=[], vocabulary=[]) {
  const cities = new Map(), genres = new Set(), topics = new Set();
  for (const r of vocabulary) {
    if(r.city_key && r.city_fa) {
      cities.set(r.city_key.toLowerCase(),r.city_fa);
      cities.set(r.city_fa,r.city_fa);
    }
    if(r.genre) genres.add(r.genre);
    if(r.topic) topics.add(r.topic);
  }
  return rows.filter(row => row.approved === 'تأیید').map(row => {
    const book = Object.fromEntries(HK_BIB.map(key => [key, hkText(row[key])]));
    if (!book.title || !book.author || !book.language || book.isbn && !hkISBN(book.isbn) ||
        Object.entries(book).some(([key, value]) => key !== 'isbn' &&
          /https?\s*:|www\.|@|(?:t\.me|drive\.google\.com|docs\.google\.com)\/|(?:[+＋]?[\d][\s().-]*){8,}|\b[A-Za-z0-9_-]{25,}\b/i.test(value))) {
      throw Error('invalid_public_metadata');
    }
    const tags=[...new Set(hkText(row.topics).split(/[,،;؛\n]/).map(hkText).filter(Boolean))];
    if (row.genre && !genres.has(row.genre) || tags.some(t=>!topics.has(t))) throw Error('unknown_tag');
    const places=new Map();
    for(const c of copies.filter(c=>c.book_id===row.book_id && c.city)) {
      const city=cities.get(c.city.toLowerCase());
      if(!city) throw Error('unknown_city');
      const s=c.loan_allowed==='No'?'not_lendable':c.loan_allowed!=='Yes'?'unknown':
        c.loan_status==='Available'?'available':c.loan_status==='On loan'?'on_loan':'status_unknown';
      if(!places.has(city)) places.set(city,new Set());
      places.get(city).add(s);
    }
    return { ...book, genre:row.genre||'', topics:tags,
      access:[...places].map(([city,states])=>({city,states:[...states]})) };
  });
}

function hkRefresh(config, spreadsheet, testOnly) {
  const table = hkRead(spreadsheet.getSheetByName((testOnly ? 'آزمون ابری ' : '') + HK_TABS.books), HK_FIELDS.books);
  const copies=hkRead(spreadsheet.getSheetByName((testOnly ? 'آزمون ابری ' : '') + HK_TABS.copies),HK_FIELDS.copies);
  const registry=hkRead(spreadsheet.getSheetByName('واژگان'),['city_key','city_fa','genre','topic']);
  const json = JSON.stringify(hkPublic(table.rows.map(r=>r.data),copies.rows.map(r=>r.data),registry.rows.map(r=>r.data))).replace(/</g, '\\u003c');
  const templateId = config.props.getProperty('PREVIEW_TEMPLATE_ID');
  const root = DriveApp.getFolderById(config.ROOT_ID);
  const template = templateId ? DriveApp.getFileById(templateId) : null;
  if (template && !hkParents(template, root.getId())) throw Error('preview_template_outside_root');
  const html = template ? template.getBlob().getDataAsString('UTF-8') : '';
  if (template && !html.includes('__HAMKETAB_PUBLIC_JSON__')) throw Error('invalid_preview_template');
  if (html) hkSetFile(config, root, testOnly ? 'TEST_PREVIEW_ID' : 'PREVIEW_ID',
    testOnly ? 'test-preview.html' : 'preview.html', html.replace('__HAMKETAB_PUBLIC_JSON__', json));
  hkSetFile(config, root, testOnly ? 'TEST_CATALOG_ID' : 'CATALOG_ID',
    testOnly ? 'test-catalog-preview.json' : 'catalog-preview.json', json);
}

function hkSetFile(config, root, key, name, content) {
  const id = config.props.getProperty(key);
  if (id) {
    const file = DriveApp.getFileById(id);
    if (!hkParents(file, root.getId())) throw Error('output_outside_root');
    if (file.getBlob().getDataAsString('UTF-8') !== content) file.setContent(content);
  } else {
    const file = root.createFile(name, content, MimeType.PLAIN_TEXT);
    config.props.setProperty(key, file.getId());
  }
}

function hkProduction(config) {
  const book=SpreadsheetApp.openById(config.SHEET_ID);
  if(book.getId()!==config.SHEET_ID) throw Error('wrong_workbook');
  const expected=JSON.parse(config.props.getProperty('TAB_IDS_JSON')||'{}');
  for(const k of Object.keys(HK_FIELDS)) {
    if(book.getSheetByName(HK_TABS[k])?.getSheetId()!==expected[k]) throw Error('wrong_tab');
  }
  return book;
}

function hkNormalizeLending(table, first, last) {
  const idx=table.headers.indexOf('loan_status')+1;
  for(const {row,data:c} of table.rows) {
    if(row<first || row>last) continue;
    const target=c.loan_allowed==='No'?'Not applicable':
      !c.loan_status || c.loan_status==='Not applicable'?'Unknown':c.loan_status;
    const cell=table.sheet.getRange(row,idx);
    if(target!==c.loan_status && !cell.getFormula() && cell.getDisplayValue()===c.loan_status)
      cell.setValue(target);
  }
}

function hkEdited(event) {
  const range=event.range;
  if(range.getSheet().getName()!==HK_TABS.copies || range.getColumn()>7 || range.getLastColumn()<5) return;
  hkLocked(()=>{
    const sheet=hkProduction(hkConfig());
    if(event.source.getId()!==sheet.getId()) throw Error('wrong_workbook');
    hkNormalizeLending(hkRead(sheet.getSheetByName(HK_TABS.copies), HK_FIELDS.copies),
      range.getRow(),range.getLastRow());
  });
}

// Bibliographic queries contain just an ISBN. Never transmit intake files or identifiers.
function hkClassify(book, meta) {
  const isbn=hkISBN(book.isbn);
  if (!isbn || !meta || hkNorm(meta.title)!==hkNorm(book.title) ||
      !meta.identifiers?.isbn_13?.some(n=>hkISBN(n)===isbn) ||
      !meta.authors?.some(a=>hkNorm(a.name)===hkNorm(book.author))) return null;
  const rules=[
    [/^(novels?|fiction|novels?, fiction|رمان)$/i,'رمان',''],
    [/^(short stories|داستان کوتاه)$/i,'مجموعه‌داستان',''],
    [/^(poetry|شعر)$/i,'شعر',''], [/^(drama|plays|نمایشنامه)$/i,'نمایشنامه',''],
    [/^(memoirs?|autobiography|خاطرات)$/i,'روایت و خاطره',''],
    [/^(essays?|جستار)$/i,'جستار',''], [/^(travel writing|سفرنامه)$/i,'سفرنامه','سفر'],
    [/^(iran,? history|iran -- history|تاریخ ایران)$/i,'تاریخ','تاریخ ایران'],
    [/^(family|families|خانواده)$/i,'','خانواده'], [/^(women|زنان)$/i,'','زنان'],
    [/^(immigration|emigration and immigration|migration|مهاجرت)$/i,'','مهاجرت'],
    [/^(philosophy|فلسفه)$/i,'','فلسفه'], [/^(politics|سیاست)$/i,'','سیاست'],
    [/^(identity|هویت)$/i,'','هویت'], [/^(physics|فیزیک)$/i,'','فیزیک'],
    [/^(society|جامعه)$/i,'','جامعه'], [/^(childhood|کودکی)$/i,'','کودکی']
  ];
  const kinds=new Set(),tags=new Set();
  for(const {name} of meta.subjects||[]) for(const [regex,genre,topic] of rules)
    if(regex.test(hkText(name))) { if(genre) kinds.add(genre); if(topic) tags.add(topic); }
  return kinds.size===1 && tags.size ? {genre:[...kinds][0],topics:[...tags].join('؛ ')} : null;
}

function hkMaintain(spreadsheet) {
  const state=hkWorksheetState(spreadsheet,false), reviews=state.review;
  hkNormalizeLending(state.copies,2,Infinity);
  const seen=new Set(reviews.rows.map(r=>r.data.observation_id)), pending=[];
  function flag(key,reason,title) {
    if(seen.has(key)) return;
    pending.push({observation_id:key, reason,visible_title:title||'',status:'نیازمند بررسی'});
    seen.add(key);
  }
  const vocab=hkRead(spreadsheet.getSheetByName('واژگان'),['city_key','city_fa','genre','topic']).rows;
  for(const {data:c} of state.copies.rows) {
    if(!c.city || !vocab.some(v=>v.data.city_key && [v.data.city_key.toLowerCase(),v.data.city_fa].includes(c.city.toLowerCase())))
      flag('city:'+c.copy_id,'شهر نسخه نیاز به بررسی دارد',state.books.rows.find(r=>r.data.book_id===c.book_id)?.data.title);
  }
  let calls=0;
  for(const {row,data:b} of state.books.rows) {
    if(b.genre && b.topics) continue;
    const isbn=hkISBN(b.isbn), key='class:'+b.book_id+':'+isbn;
    if(seen.has(key)) continue;
    let classified=null;
    if(isbn) {
      if(calls++>=8) break;
      Utilities.sleep(1100);
      const url='https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys=ISBN:'+isbn;
      const res=UrlFetchApp.fetch(url,{muteHttpExceptions:true,followRedirects:false});
      if(res.getResponseCode()!==200) break;
      classified=hkClassify(b,JSON.parse(res.getContentText())['ISBN:'+isbn]);
      if(classified && (!b.genre || b.genre===classified.genre)) {
        const tab=state.books, identity=tab.sheet.getRange(row,1,1,tab.headers.length).getDisplayValues()[0];
        if(['book_id','isbn','title','author'].some(k=>identity[tab.headers.indexOf(k)]!==b[k])) continue;
        for(const field of ['genre','topics']) {
          const cell=tab.sheet.getRange(row,tab.headers.indexOf(field)+1);
          if(!b[field] && cell.isBlank() && !cell.getNote())
            cell.setValue(classified[field]).setNote('Open Library · ISBN '+isbn);
        }
        continue;
      }
    }
    flag(key,'تطبیق رده‌بندی با شابک، عنوان و نویسنده قطعی نیست',b.title);
  }
  hkCells(reviews,pending,reviews.sheet.getLastRow()+1);
  SpreadsheetApp.flush();
}
