const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const sql = require('mssql');
function setup(isHead = false) {
  const calls = [];
  const pool = { request() {
    const params = {};
    return { input(key, type, value) { params[key] = value; return this; }, async query(query) {
      calls.push({ query, params });
      return { recordset: [], recordsets: [[], [{ total: 0 }], [{}], []] };
    } };
  } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../controllers/visitorController'), 'utf8'), {
    module, exports: module.exports, console, Date,
    require(name) {
      if (name === '../db') return { poolPromise: Promise.resolve(pool), sql };
      if (name === '../helper') return { TABLES: { VISITOR_BATCH: 'VISITOR_BATCH', VISITOR_BATCH_CONTACT: 'VISITOR_BATCH_CONTACT' } };
      if (name === '../utils/accessLevels') return { hasAccessLevel: () => isHead };
      return require(name);
    }
  });
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  return { ctrl: module.exports, calls, res };
}
for (const method of ['getMyContacts', 'getFollowups', 'getMyStats']) {
  for (const eventId of ['event-a', '']) {
    test(method + ' preserves assignment scope with event ' + (eventId || 'all'), async () => {
      const { ctrl, calls, res } = setup();
      await ctrl[method]({ user: { user_code: 'member-1' }, query: { eventId } }, res);
      assert.equal(res.code, 200);
      const call = calls.find(c => Object.values(c.params).includes('member-1'));
      assert.ok(call);
      assert.match(call.query, /ASSIGNED_TO_USER_CODE = @(uc|me)/);
      if (eventId) {
        assert.equal(call.params.visitorEventId, eventId);
        assert.match(call.query, /EVENT_ID = @visitorEventId/);
        if (method !== 'getMyContacts') assert.match(call.query, /el.EVENT_ID = @visitorEventId/);
        if (method === 'getMyStats') assert.equal((call.query.match(/EVENT_ID = @visitorEventId/g) || []).length, 4);
      } else {
        assert.equal(call.params.visitorEventId, undefined);
        assert.doesNotMatch(call.query, /@visitorEventId/);
      }
    });
  }
}

for (const source of ['batch', 'lead']) {
  test('head follow-ups combine event, member, and batch filters for ' + source, async () => {
    const { ctrl, calls, res } = setup(true);
    await ctrl.getFollowups({ user: { user_code: 'head-1' }, query: {
      eventId: 'fintech-2026', member: 'aniket', batchId: 'selected-batch', source, range: 'overdue',
    } }, res);
    assert.equal(res.code, 200);
    const call = calls.find(c => c.params.mb === 'aniket');
    assert.equal(call.params.visitorEventId, 'fintech-2026');
    assert.equal(call.params.bid, 'selected-batch');
    assert.equal(call.params.src, source === 'lead' ? 'LEAD' : 'BATCH');
    assert.match(call.query, /c.ASSIGNED_TO_USER_CODE = @mb/);
    assert.match(call.query, /el.ASSIGNED_TO_USER_CODE = @mb/);
    assert.match(call.query, /c.BATCH_CODE = @bid/);
    assert.match(call.query, /el.EVENT_ID = @visitorEventId/);
    assert.match(call.query, /FROM #FU WHERE SRC = @src AND NEXT_FOLLOWUP IS NOT NULL/);
  });
}
