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

function installTwiceDaily() {
  const config=hkConfig(), book=hkProduction(config);
  const inbox=DriveApp.getFolderById(config.INBOX_ID);
  if(!hkParents(inbox,config.ROOT_ID)||!hkParents(DriveApp.getFolderById(config.ARCHIVE_ID),config.INBOX_ID))
    throw Error('unexpected_folders');
  const handlers=ScriptApp.getProjectTriggers().map(t=>t.getHandlerFunction());
  if(handlers.includes('hourly')) throw Error('Inspect the previous trigger before switching');
  if(!handlers.includes('hkEdited')) ScriptApp.newTrigger('hkEdited').forSpreadsheet(book).onEdit().create();
  if(!handlers.includes('intakeMorning')) ScriptApp.newTrigger('intakeMorning').timeBased()
    .atHour(1).nearMinute(30).everyDays(1).inTimezone('Etc/UTC').create();
  if(!handlers.includes('intakeAfternoon')) ScriptApp.newTrigger('intakeAfternoon').timeBased()
    .atHour(13).nearMinute(30).everyDays(1).inTimezone('Etc/UTC').create();
}

function intakeMorning(event) { hkScheduled(event); }
function intakeAfternoon(event) { hkScheduled(event); }

function hkScheduled(event) {
  if (!event || !event.triggerUid) throw Error('scheduled_trigger_required');
  hkLocked(() => {
    const config=hkConfig(), spreadsheet=hkProduction(config);
    try { hkRunInbox(config,spreadsheet); } finally {
      if(config.props.getProperty('TEST_ONLY')!=='true') hkMaintain(spreadsheet);
    }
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
  plan.approvals = [];
  const books = state.books.slice();
  const copies = state.copies.slice();
  const samePhoto=new Map();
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
    const fingerprint=JSON.stringify(HK_BIB.map(k=>hkNorm(book[k])));
    let match = reason ? false : samePhoto.get(fingerprint)||hkMatch(books, book);
    if (!reason && match === false) reason = 'تطبیق نسخه نیاز به بررسی دارد';
    if (!reason && !match) {
      match = { ...book, book_id: makeId(), approved: '' };
      books.push(match);
      plan.books.push(match);
      if(raw.autoApprove===true && raw.verifiedISBN===true && hkISBN(book.isbn) && member && city &&
         !raw.metadata_issue && HK_BIB.every(k=>k==='isbn'||hkSafeText(book[k]))) plan.approvals.push(match.book_id);
    }
    if(match) samePhoto.set(fingerprint,match);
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
  const files = inbox.getFiles(), until=Date.now()+165000;
  let visited=0, failed=0;
  while(files.hasNext() && visited<15 && Date.now()<until) {
    const file=files.next();
    if(!['image/jpeg','image/png','image/webp'].includes(file.getMimeType())) continue;
    const id=file.getId(), fixture=fixtures[id], testOnly=Boolean(fixture);
    if(!testOnly && config.props.getProperty('TEST_ONLY')==='true') continue;
    if(!testOnly && /^TEST-/i.test(file.getName())) {
      hkAwaitReview(file,spreadsheet,{},hkLedger(spreadsheet));
      continue;
    }
    try {
      if(!hkParents(file,config.INBOX_ID)) continue;
      const ledger=hkLedger(spreadsheet);
      if(file.getSize()>12000000 || file.getMimeType()==='image/webp') {
        if(!ledger.rows.some(r=>r.data.file_id===id&&r.data.error==='unsupported_image')) {
          hkSaveLedger(ledger,ledger.sheet.getLastRow()+1,{file_id:id,sha256:file.getSize()<=12000000?hkHash(file.getBlob()):'',state:'needs_review',error:'unsupported_image'});
        }
        continue;
      }
      const pending=ledger.rows.find(r=>r.data.file_id===id && ['needs_photo_review','historical_match'].includes(r.data.error));
      if(pending && Date.parse(pending.data.updated_at)>=file.getLastUpdated().getTime()) continue;
      const blob=file.getBlob(), hash=hkHash(blob);
      if(fixture && fixture.sha256!==hash) throw Error('fixture_hash_mismatch');
      const existing=ledger.rows.find(r=>r.data.file_id===id && r.data.sha256===hash);
      const prior=existing?.data;
      if(prior?.error==='needs_photo_review' || prior?.error==='historical_match') continue;
      let source=fixture ? null : reviewed[id];
      if(!source) {
        const previous=ledger.rows.find(r=>r.data.sha256===hash && r.data.plan_json &&
          ['verified','archived'].includes(r.data.state));
        const saved=prior?.plan_json || previous?.data.plan_json;
        if(saved) {
          const plan=JSON.parse(saved);
          const [member]=hkMember(file.getName(),config.members);
          if(plan.links?.some(l=>l.member_id!==member) || previous && Boolean(fixtures[previous.data.file_id])!==testOnly) {
            if(!existing) hkSaveLedger(ledger,ledger.sheet.getLastRow()+1,
              {file_id:id,sha256:hash,state:'needs_review',error:'conflicting_member'});
            continue;
          }
          source={sha256:hash,observations:plan.log.map(x=>({slot:x.slot}))};
        } else {
          if(ledger.rows.some(r=>r.data.sha256===hash && r.data.file_id!==id &&
             ['prepared','retry','recognizing'].includes(r.data.state))) continue;
          const row=existing?.row || ledger.sheet.getLastRow()+1;
          const record={file_id:id,sha256:hash,state:'recognizing',error:''};
          const state=hkWorksheetState(spreadsheet,testOnly);
          if(state.log.rows.some(r=>r.data.photo_id===hash)) {
            hkSaveLedger(ledger,row,{...record,state:'needs_review',error:'historical_match'});
            continue;
          }
          visited++;
          hkSaveLedger(ledger,row,record);
          try {
            const text=hkDriveText(blob);
            const observations=hkExtract(text,state.books.rows.map(r=>r.data),fixture);
            if(!testOnly) {
              const known=hkRead(spreadsheet.getSheetByName('واژگان'),['city_key','city_fa']).rows;
              const [member,city]=hkMember(file.getName(),config.members);
              for(const o of observations) if(o.verifiedISBN) {
                o.autoApprove=!!member && !!city && known.some(v=>v.data.city_key===city.toLowerCase() || v.data.city_fa===city);
                if(!o.autoApprove) o.metadata_issue='پیش از تأیید، عضو و شهر نسخه را بررسی کنید';
              }
            }
            source={sha256:hash,observations,failOnce:testOnly&&fixture.failOnce===true};
          } catch(e) {
            const code=/^(ocr_text_failed|conversion_failed|isbn_lookup_failed|too_many_books|incomplete_test_read)$/.test(e.message)?e.message:'ocr_service_error';
            hkSaveLedger(ledger,row,{...record,state:'retry',error:code});
            failed++;
            continue;
          }
        }
      }
      hkProcessFile(file,inbox,archive,spreadsheet,source,config.members,testOnly);
    } catch (error) {
      if(error.message!=='needs_photo_review') failed++;
      console.warn('Photo retained for retry or review.');
    }
  }
  console.info('Recognition attempts: '+visited+', failures: '+failed);
  if(failed) throw Error('Check the private intake ledger');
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
      const stored=hkLedger(spreadsheet).rows.find(r=>r.row===row)?.data;
      if(stored?.file_id!==file.getId() || stored.sha256!==hash || stored.plan_json!==record.plan_json)
        throw Error('unconfirmed_sheet_write_ledger');
      hkCommit(state, plan, testOnly && fixture.failOnce === true && !record.error && plan.books.length > 0);
      if(!testOnly && !plan.approvalAttempted && plan.approvals?.length) {
        // Persist intent first so retries never reapprove a manually cleared cell.
        plan.approvalAttempted=true;
        record.plan_json=JSON.stringify(plan);
        hkSaveLedger(ledger,row,record);
        if(hkLedger(spreadsheet).rows.find(r=>r.row===row)?.data.plan_json!==record.plan_json)
          throw Error('unconfirmed_sheet_write_ledger');
        for(const id of plan.approvals) {
          const tab=hkRead(state.books.sheet,HK_FIELDS.books);
          const found=tab.rows.find(r=>r.data.book_id===id);
          const item=plan.books.find(r=>r.book_id===id);
          if(!found || !item || !hkConfirmed('books',found.data,item) || !plan.links.some(l=>l.book_id===id)) throw Error('readback_conflict_books');
          const cell=tab.sheet.getRange(found.row,tab.headers.indexOf('approved')+1);
          if(cell.isBlank() && !cell.getNote()) {
            cell.setValue('تأیید').setNote('Library metadata · ISBN + title + author verified');
            SpreadsheetApp.flush();
            if(cell.getDisplayValue()!=='تأیید') throw Error('unconfirmed_sheet_write_approval');
          }
        }
      }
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


// Native conversion within this user's Drive. Never upload photos to a third-party endpoint.
function hkDriveText(blob) {
  const temp=Drive.Files.create({name:'Hamketab OCR '+Utilities.getUuid(),
    mimeType:'application/vnd.google-apps.document'}, blob.setName('scan'),
    {fields:'id,mimeType,shared',ocrLanguage:'fa'});
  if(!temp?.id) throw Error('conversion_failed');
  try {
    if(temp.shared || temp.mimeType!=='application/vnd.google-apps.document') throw Error('conversion_failed');
    const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(temp.id)+'/export?mimeType=text%2Fplain';
    for(let i=0;i<3;i++) {
      const r=UrlFetchApp.fetch(url,{headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},
        followRedirects:false,muteHttpExceptions:true});
      if(r.getResponseCode()===200) return r.getContentText('UTF-8').replace(/^\uFEFF/,'');
      Utilities.sleep(1200);
    }
    throw Error('ocr_text_failed');
  } finally { DriveApp.getFileById(temp.id).setTrashed(true); }
}

function hkWords(t) {
  return hkNorm(t).replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)&15))
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}

function hkFindISBN(text) {
  const source=text.replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)&15));
  const found=[];
  for(const match of source.matchAll(/(?:^|[^\d])(97[89](?:[ \t\-–]*\d){10})(?!\d)|(?:ISBN(?:-10)?|شابک)[ :：]*(\d(?:[ \t\-–]*\d){8}[ \t\-–]*[0-9Xx])(?!\d)/gim)) {
    const n=hkISBN((match[1]||match[2]).replace(/–/g,'-'));
    if(n) found.push(n);
  }
  return [...new Set(found)];
}
function hkSafeText(value) {
  const s=hkText(value).normalize('NFKC');
  return s.length<=250 && !/^[=+@-]|[<>@\\/\u0000-\u001f\u202a-\u202e\u2066-\u2069]|www\.|https?:|[a-z]{2,}-\d{2,}|[A-Za-z0-9_-]{24,}|(?:\p{Nd}[\s().+-]*){7,}|(?:[a-z0-9-]+\.)+(?:de|ir|com|net|org|io|me)\b|(?:straße|strasse|platz|weg)\s*\d|(?:خیابان|کوچه|پلاک)\s*\d/iu.test(s);
}

function hkLookup(isbn) {
  if(!isbn || hkISBN(isbn)!==isbn) return null;
  // Only a checksum-valid ISBN leaves Drive. No image, names or OCR transcript in the query.
  Utilities.sleep(1100);
  const primary=UrlFetchApp.fetch('https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys=ISBN:'+isbn,
    {muteHttpExceptions:true,followRedirects:false});
  if(primary.getResponseCode()===200) {
    const b=JSON.parse(primary.getContentText())['ISBN:'+isbn];
    const valid=ids=>[...(ids?.isbn_13||[]),...(ids?.isbn_10||[])].some(n=>hkISBN(n)===isbn);
    if(valid(b?.identifiers) && /^\/books\/OL\d+M$/.test(b?.key) && b.title && b.authors?.length &&
       b.authors.every(a=>hkText(a.name))) {
      Utilities.sleep(1100);
      const ed=UrlFetchApp.fetch('https://openlibrary.org'+b.key+'.json',{muteHttpExceptions:true,followRedirects:false});
      if(ed.getResponseCode()===200) {
        const e=JSON.parse(ed.getContentText()), code=e.languages?.[0]?.key?.split('/').pop();
        const language=({per:'فارسی',fas:'فارسی',eng:'انگلیسی',deu:'آلمانی',ger:'آلمانی',fra:'فرانسوی',
          fre:'فرانسوی',spa:'اسپانیایی',ara:'عربی',ita:'ایتالیایی',tur:'ترکی',rus:'روسی',kur:'کردی'})[code];
        if(valid(e) && hkWords(e.title)===hkWords(b.title) && e.languages?.length===1 && language)
          return {title:b.title, author:b.authors.map(a=>a.name).join('، '),isbn,language,
            publisher:hkText(b.publishers?.[0]?.name),year:hkText(b.publish_date).match(/\b\d{4}\b/)?.[0]||''};
      }
    }
  }
  const response=UrlFetchApp.fetch('https://www.googleapis.com/books/v1/volumes?q=isbn:'+isbn,
    {muteHttpExceptions:true,followRedirects:false});
  if(response.getResponseCode()!==200) {
    if(primary.getResponseCode()!==200) throw Error('isbn_lookup_failed');
    return null;
  }
  const matches=(JSON.parse(response.getContentText()).items||[]).map(r=>r.volumeInfo)
    .filter(v=>v?.industryIdentifiers?.some(x=>hkISBN(x.identifier)===isbn));
  if(matches.length!==1) return null;
  const v=matches[0];
  const language=({fa:'فارسی',en:'انگلیسی',de:'آلمانی',fr:'فرانسوی',es:'اسپانیایی',
    ar:'عربی',it:'ایتالیایی',tr:'ترکی',ru:'روسی',ku:'کردی'})[v.language];
  if(!language || !v.title || !v.authors?.length || v.authors.some(a=>!hkText(a))) return null;
  return {title:hkText(v.title),author:v.authors.join('، '),language,isbn,
    publisher:hkText(v.publisher),year:hkText(v.publishedDate).match(/^\d{4}/)?.[0]||''};
}

function hkEvidence(book, isbn, words) {
  return !!book && !!isbn && hkISBN(book.isbn)===isbn && !!book.language &&
    !!hkWords(book.title) && !!hkWords(book.author) &&
    words.includes(' '+hkWords(book.title)+' ') && words.includes(' '+hkWords(book.author)+' ') &&
    HK_BIB.every(k=>k==='isbn'||hkSafeText(book[k]));
}

function hkExtract(text,existing,fixture,lookup=hkLookup) {
  const words=' '+hkWords(text)+' ', rows=[];
  const add=entry=>rows.push({...entry,slot:'ocr_'+(rows.length+1)});
  if(fixture) {
    // Test only. Count observed title/author pairs against the isolated fixture dictionary.
    const used=new Map();
    for(const ref of fixture.observations) {
      if(!ref.title||!ref.author) continue;
      const title=hkWords(ref.title), author=hkWords(ref.author);
      const n=used.get(title)||0;
      if(words.split(' '+title+' ').length-1>n && words.split(' '+author+' ').length-1>n) {
        add({title:ref.title,author:ref.author,language:ref.language});
        used.set(title,n+1);
      }
    }
    if(/[□☐�]/.test(text)) add({reason:'عنوان روی تصویر خوانا نیست'});
    if(rows.length!==fixture.observations.length) throw Error('incomplete_test_read');
    return rows;
  }
  const numbers=hkFindISBN(text);
  if(numbers.length>30) throw Error('too_many_books');
  for(const isbn of numbers) {
    const book=lookup(isbn);
    if(!hkEvidence(book,isbn,words)) {
      add({reason:'تطبیق شابک با عنوان و نویسنده روی تصویر قطعی نیست',visible_title:isbn,title:isbn});
      continue;
    }
    const ambiguous=existing.some(e=>hkWords(e.title)===hkWords(book.title) &&
      hkWords(e.author)===hkWords(book.author) && !hkISBN(e.isbn));
    if(ambiguous) add({...book,reason:'ویرایش مشابه بدون شابک در فهرست وجود دارد'});
    else add({...book,verifiedISBN:true});
  }
  // Existing copies still require edition evidence. Never merge by a title alone.
  for(const b of existing) {
    if(!hkWords(b.title)||!hkWords(b.author)||!words.includes(' '+hkWords(b.title)+' ') ||
       !words.includes(' '+hkWords(b.author)+' ') || numbers.includes(hkISBN(b.isbn))) continue;
    if(rows.some(r=>hkWords(r.title)===hkWords(b.title))) continue;
    add({title:b.title,author:b.author,reason:'عنوان و نویسنده خوانده شد؛ ویرایش یا شابک را بررسی کنید'});
  }
  let remaining=text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  for(const r of rows.filter(r=>r.verifiedISBN)) {
    const matched=[r.title,r.author,r.publisher,r.year].map(hkWords).filter(Boolean);
    remaining=remaining.filter(s=>!matched.includes(hkWords(s)) && !hkFindISBN(s).includes(r.isbn));
  }
  for(const snippet of remaining.slice(0,Math.max(0,48-rows.length))) {
    add({title:hkSafeText(snippet)?snippet.slice(0,180):'',reason:'متن خوانده‌شده به نسخهٔ قطعی متصل نشد'});
  }
  if(!rows.length || remaining.length>0 && rows.length>=48 || /[□☐�]/.test(text))
    add({reason:'بخش ناخوانا یا چندپهلو؛ عکس اصلی را بررسی کنید'});
  if(rows.length>50) throw Error('too_many_books');
  return rows;
}
