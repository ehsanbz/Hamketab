const HK_TABS = {
  books: 'کتاب‌ها', copies: 'نسخه‌های اعضا', review: 'نیازمند بررسی', log: 'ورود عکس‌ها',
  ledger: 'ورود ابری',
};
const HK_BIB = ['title', 'author', 'language', 'translator', 'isbn', 'publisher', 'year', 'edition'];
const HK_LEDGER = ['file_id', 'sha256', 'state', 'plan_json', 'updated_at', 'error'];
const HK_FIELDS = {
  books: ['book_id', ...HK_BIB, 'approved'],
  copies: ['copy_id', 'book_id', 'member_id', 'copy_ref', 'city'],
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
  hkConfig();
  if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === 'hourly')) {
    ScriptApp.newTrigger('hourly').timeBased().everyHours(1).create();
  }
}

function hourly(event) {
  if (!event || !event.triggerUid) throw Error('scheduled_trigger_required');
  hkLocked(() => {
    const config = hkConfig();
    const spreadsheet = SpreadsheetApp.openById(config.SHEET_ID);
    try {
      hkRunInbox(config, spreadsheet);
    } finally {
      hkRefresh(config, spreadsheet);
      if (spreadsheet.getSheetByName('آزمون ابری ' + HK_TABS.books)) hkRefresh(config, spreadsheet, true);
    }
  });
}

function refreshCatalog() {
  hkLocked(() => {
    const config = hkConfig();
    hkRefresh(config, SpreadsheetApp.openById(config.SHEET_ID));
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
  }).filter(row => row.data[headers[0]]);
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
    reason = [reason, hkText(raw.metadata_issue).slice(0, 400), member ? '' : 'عضو قفسه مشخص نشده است']
      .filter(Boolean).join('؛ ');
    let result = reason ? 'review' : 'duplicates';
    if (match && member && !copies.some(copy => copy.book_id === match.book_id &&
        copy.member_id === member && !copy.copy_ref)) {
      const copy = { copy_id: makeId(), book_id: match.book_id, member_id: member, city };
      copies.push(copy);
      plan.copies.push(copy);
      if (!reason) result = 'copies';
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

function hkCommit(state, plan, simulateFailure) {
  const order = Object.keys(HK_FIELDS);
  for (const key of order) {
    const table = state[key];
    const primary = HK_FIELDS[key][0];
    const missing = plan[key].filter(record => {
      const current = table.rows.filter(row => row.data[primary] === record[primary]);
      if (current.length > 1 || current.length && Object.entries(record).some(([field, value]) =>
        current[0].data[field] !== value)) throw Error('readback_conflict_' + key);
      return !current.length;
    });
    hkCells(table, missing, table.sheet.getLastRow() + 1);
    if (simulateFailure && key === 'books') throw Error('injected_sheet_write_failure');
  }
  SpreadsheetApp.flush();
  for (const key of order) {
    const table = hkRead(state[key].sheet, HK_FIELDS[key]);
    if (!plan[key].every(record => table.rows.filter(row =>
        Object.entries(record).every(([field, value]) => row.data[field] === value)).length === 1)) {
      throw Error('unconfirmed_sheet_write_' + key);
    }
  }
}

function hkSaveLedger(table, row, data) {
  hkCells(table, [{ ...data, updated_at: new Date().toISOString() }], row);
  SpreadsheetApp.flush();
}

function hkRunInbox(config, spreadsheet) {
  const inbox = DriveApp.getFolderById(config.INBOX_ID);
  const archive = DriveApp.getFolderById(config.ARCHIVE_ID);
  if (!hkParents(archive, inbox.getId()) || !hkParents(inbox, config.ROOT_ID)) throw Error('unexpected_folders');
  const fixtures = JSON.parse(config.props.getProperty('FIXTURES_JSON') || '{}');
  const files = inbox.getFiles();
  const until = Date.now() + 160000;
  let visited = 0;
  while (files.hasNext() && visited < 25 && Date.now() < until) {
    const file = files.next();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.getMimeType())) continue;
    if (!fixtures[file.getId()]) continue; // Production recognition is disabled.
    visited++;
    try {
      hkProcessFile(file, inbox, archive, spreadsheet, fixtures[file.getId()], config.members);
    } catch (error) {
      console.warn('Photo retained after cloud intake failure.');
    }
  }
}

function hkProcessFile(file, inbox, archive, spreadsheet, fixture, members) {
  if (!hkParents(file, inbox.getId())) return;
  const hash = hkHash(file.getBlob());
  if (hash !== fixture.sha256) throw Error('fixture_hash_mismatch');
  const ledger = hkLedger(spreadsheet);
  const prior = ledger.rows.find(entry => entry.data.file_id === file.getId() && entry.data.sha256 === hash);
  if (!prior && ledger.rows.some(entry => entry.data.sha256 === hash &&
      !['verified', 'archived'].includes(entry.data.state))) throw Error('duplicate_waits_for_original');
  const row = prior ? prior.row : ledger.sheet.getLastRow() + 1;
  const record = prior ? { ...prior.data } : { file_id: file.getId(), sha256: hash, state: 'prepared', error: '' };
  try {
    if (!['verified', 'archived'].includes(record.state)) {
      const state = hkWorksheetState(spreadsheet, true);
      if (!record.plan_json) {
        const [member, city] = hkMember(file.getName(), members);
        const input = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, value.rows.map(x => x.data)]));
        const planned = JSON.stringify(hkPlan(input, fixture.observations, hash, member, city, Utilities.getUuid));
        if (planned.length > 40000) throw Error('plan_too_large');
        record.plan_json = planned;
        hkSaveLedger(ledger, row, record);
      }
      const plan = JSON.parse(record.plan_json);
      hkCommit(state, plan, fixture.failOnce === true && !record.error && plan.books.length > 0);
      record.state = 'verified';
      record.error = '';
      hkSaveLedger(ledger, row, record);
    }
    if (!hkParents(file, inbox.getId()) || hkHash(file.getBlob()) !== hash) throw Error('file_changed');
    file.moveTo(archive);
    if (!hkParents(file, archive.getId()) || hkParents(file, inbox.getId())) throw Error('move_unconfirmed');
    record.state = 'archived';
    hkSaveLedger(ledger, row, record);
  } catch (error) {
    record.error = /^(?:readback_conflict|unconfirmed_sheet_write|injected_sheet_write_failure|file_changed|move_unconfirmed|plan_too_large)/.test(error.message)
      ? error.message : 'service_error';
    hkSaveLedger(ledger, row, record);
    throw error;
  }
}

function hkPublic(rows) {
  return rows.filter(row => row.approved === 'تأیید').map(row => {
    const book = Object.fromEntries(HK_BIB.map(key => [key, hkText(row[key])]));
    if (!book.title || !book.author || !book.language || book.isbn && !hkISBN(book.isbn) ||
        Object.entries(book).some(([key, value]) => key !== 'isbn' &&
          /https?\s*:|www\.|@|(?:t\.me|drive\.google\.com|docs\.google\.com)\/|(?:[+＋]?[\d][\s().-]*){8,}|\b[A-Za-z0-9_-]{25,}\b/i.test(value))) {
      throw Error('invalid_public_metadata');
    }
    const names = key => [...new Set(hkText(row[key]).split(/[,،;؛\n]/).map(hkText).filter(Boolean))];
    const cities = names('public_cities');
    const lending = names('public_lending_cities');
    if (lending.some(city => !cities.includes(city)) ||
        cities.some(city => !/^[\p{L}\p{M} '’\u200c-]{1,60}$/u.test(city))) throw Error('invalid_public_city');
    return { ...book, access: cities.map(city => ({ city, lendable: lending.includes(city) })) };
  });
}

function hkRefresh(config, spreadsheet, testOnly) {
  const table = hkRead(spreadsheet.getSheetByName((testOnly ? 'آزمون ابری ' : '') + HK_TABS.books), HK_FIELDS.books);
  const json = JSON.stringify(hkPublic(table.rows.map(row => row.data))).replace(/</g, '\\u003c');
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
