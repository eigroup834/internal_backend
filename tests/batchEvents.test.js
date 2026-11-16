const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ExcelJS = require('exceljs');
const realSql = require('mssql');

function setup(active = true) {
  const calls = [];
  let begins = 0;
  function request() {
    const params = {};
    return { input(name, type, value) { params[name] = value; return this; }, async query(query) {
      calls.push({ query, params });
      if (query.includes('FROM dbo.VISITOR_EVENT_LIST')) return { recordset: active ? [{ EVENT_ID: 'event-1' }] : [] };
      if (query.includes('AS activeTotal')) return { recordset: [{ activeTotal: 0 }] };
      if (query.includes('AS UNIQUE_ROWS')) return { recordsets: [[{ BATCH_ID: 'batch-1', UNIQUE_ROWS: 1, MISSING_SKIPPED: 0, IMPORTED: 1 }], []] };
      return { recordset: [{ BATCH_ID: 'batch-1', TOTAL_CONTACTS: 1 }] };
    } };
  }
  const pool = { request };
  class Transaction { async begin() { begins++; } async commit() {} async rollback() {} }
  const sql = { ...realSql, Transaction, Request: function () { return request(); } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../controllers/visitorController'), 'utf8'), {
    module, exports: module.exports, console: { log() {}, table() {}, error() {} },
    require(name) {
      if (name === '../db') return { poolPromise: Promise.resolve(pool), sql };
      if (name === '../helper') return { TABLES: { VISITOR_BATCH: 'VISITOR_BATCH', VISITOR_BATCH_CONTACT: 'VISITOR_BATCH_CONTACT' } };
      if (name === '../utils/accessLevels') return { hasAccessLevel: () => true };
      return require(name);
    }
  });
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  return { ctrl: module.exports, calls, res, begins: () => begins };
}

for (const method of ['createBatch', 'uploadBatch']) {
  test(method + ' rejects missing, blank, and malformed event IDs before creation', async () => {
    for (const eventId of [undefined, '', '  ', {}, 'x'.repeat(101)]) {
      const { ctrl, res, calls, begins } = setup();
      await ctrl[method]({ body: { batchName: 'Fixture', batchYear: 2026, eventId } }, res);
      assert.equal(res.code, 400);
      assert.match(res.body.error, /select an event/i);
      assert(!calls.some(c => c.query.includes('INSERT INTO')));
      assert.equal(begins(), 0);
    }
  });
  test(method + ' rejects unknown or inactive events', async () => {
    const { ctrl, res, calls, begins } = setup(false);
    await ctrl[method]({ body: { batchName: 'Fixture', batchYear: 2026, eventId: 'inactive' } }, res);
    assert.equal(res.code, 400);
    assert.match(res.body.error, /inactive/);
    assert(calls[0].query.includes('ACTIVE = 1'));
    assert(!calls.some(c => c.query.includes('INSERT INTO')));
    assert.equal(begins(), 0);
  });
  test(method + ' saves selected event ID with the batch', async () => {
    const { ctrl, res, calls } = setup();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Contacts');
    sheet.addRow(['Person Code', 'Company Code']);
    sheet.addRow(['person-1', 'company-1']);
    const buffer = await workbook.xlsx.writeBuffer();
    await ctrl[method]({ body: { batchName: 'Fixture', batchYear: 2026, eventId: ' event-1 ' }, file: { buffer }, user: { user_code: 'creator' } }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.success, true);
    const insert = calls.find(c => c.query.includes('INSERT INTO dbo.[VISITOR_BATCH]'));
    assert(insert);
    assert.equal(insert.params.eventId, 'event-1');
    assert.match(insert.query, /BATCH_YEAR, EVENT_ID, REMARKS/);
    assert.match(insert.query, /@batchYear, @eventId, @remarks/);
  });
}
