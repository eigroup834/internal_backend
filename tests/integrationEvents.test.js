const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { parsePage } = require('../utils/integrationEvents');
const sql = require('mssql');
const event = { id: '1ab67612-429d-4636-ab62-55ac991b3b69', name: 'CI', editionYear: 2027 };

function load(relative, replacements, globals = {}) {
  const filename = path.join(__dirname, '..', relative);
  const module = { exports: {} };
  const sandbox = { module, exports: module.exports, console: { log() {}, warn() {}, error() {} },
    process: { env: { POST_SHOW_API_KEY: 'fixture', POST_SHOW_SYNC_DISABLED: '1', POST_SHOW_REGISTRATION_SYNC_ENABLED: '1' } },
    URL, AbortSignal, ...globals,
    require: name => Object.hasOwn(replacements, name) ? replacements[name] : require(name) };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  return module.exports;
}

function mockPool(handler) {
  const calls = [];
  return { calls, request() {
    const params = {};
    return { input(k, type, value) { params[k] = value; return this; },
      async query(query) { calls.push({ query, params }); return handler(query, params); } };
  } };
}

function job(pool, extra = {}, globals = {}) {
  return load('jobs/postShowSyncJob.js', {
    'node-cron': { schedule() { throw Error('No scheduler allowed in tests'); } },
    '../db': { getPool: async () => pool, withRetry: fn => fn() },
    '../helper': { TABLES: { VISITOR_EXTERNAL_LEAD: 'VISITOR_EXTERNAL_LEAD', VISITOR_SYNC_STATE: 'VISITOR_SYNC_STATE' } },
    '../utils/integrationEvents': { parsePage, isReady: async () => true, saveEvents: async () => {}, ...extra }
  }, globals);
}

test('new API shape retains separate event catalogue and registration rows', () => {
  const rows = [{ id: 'registration', eventId: event.id }];
  const result = parsePage({ success: true, data: { events: [event], eventsData: rows }, meta: { pages: 2 } });
  assert.deepEqual(result.rows, rows);
  assert.deepEqual(result.events, [event]);
  assert.equal(result.meta.pages, 2);
  assert.equal(parsePage({ success: true, data: rows }).rows, rows);
});

test('malformed responses and unsafe pagination fail before writes', () => {
  for (const body of [{ success: false }, { success: true, data: {} },
    { success: true, data: [], meta: { pages: -1 } }]) assert.throws(() => parsePage(body));
});

test('lead import inserts new leads, corrects event IDs, and skips deleted registrations', async () => {
  const pool = mockPool(() => ({ recordset: [{ inserted: 1 }] }));
  const api = job(pool);
  const inserted = await api.upsertRows(pool, [
    { id: 'new', eventId: event.id, event, name: 'Fixture', category: 'VISITOR', dataCategory: 'EXHIBITOR_TURNED_VISITOR' },
    { id: 'deleted', isDeleted: true, eventId: event.id }
  ], true, true);
  assert.equal(inserted, 1);
  assert.equal(pool.calls.length, 1);
  const { query, params } = pool.calls[0];
  assert.equal(params.eventId, event.id);
  assert.match(query, /INDUSTRY, EVENT_ID, EVENT_NAME/);
  assert.match(query, /@industry, @eventId, @eventName/);
  assert.equal(params.sourceName, 'EXHIBITOR_TURNED_VISITOR');
  assert.match(query, /IF NOT EXISTS[\s\S]*INSERT INTO/);
  assert.match(query, /WITH \(UPDLOCK, SERIALIZABLE\)/);
  assert.match(query, /UPDATE lead\s+SET EVENT_ID = @eventId/);
  assert.doesNotMatch(query, /DELETE\s/i);
  assert.match(query, /UPDATE dbo.VISITOR_INTEGRATION_REGISTRATION_EVENT/);
  assert.match(query, /COMMIT/);
  await assert.rejects(api.upsertRows(pool, [{ id: 'missing-event' }], true, true), /missing eventId/);
  assert.equal(pool.calls.length, 1);
});

test('missing schema stops before any lead or cursor write', async () => {
  const pool = mockPool(() => { throw Error('No writes allowed'); });
  await assert.rejects(job(pool, { isReady: async () => false }).runPostShowSync(), /No leads changed/);
  assert.equal(pool.calls.length, 0);
});

test('sync reads every page, saves the event catalogue, and is repeatable', async () => {
  const ids = new Set(), urls = [], catalogs = [];
  const pool = mockPool((query, params) => {
    if (params.sourceRefId) {
      const inserted = ids.has(params.sourceRefId) ? 0 : 1;
      ids.add(params.sourceRefId);
      return { recordset: [{ inserted }] };
    }
    return { recordset: [] };
  });
  const api = job(pool, { saveEvents: async (p, events) => catalogs.push(events) }, {
    fetch: async url => {
      urls.push(String(url));
      const page = Number(url.searchParams.get('page'));
      return { ok: true, json: async () => ({ success: true,
        data: { events: [event], eventsData: [{ id: 'r' + page, eventId: event.id, event }] }, meta: { pages: 2 } }) };
    }
  });
  const first = await api.runPostShowSync();
  assert.equal(first.seen, 2);
  assert.equal(first.inserted, 2);
  assert.equal((await api.runPostShowSync()).inserted, 0);
  assert.equal(urls.length, 4);
  assert.ok(urls.every(url => !new URL(url).searchParams.has('category')));
  const eventUpdates = pool.calls.filter(({ params }) => params.syncEvent === event.id);
  assert.deepEqual(eventUpdates.map(({ params }) => params.message), ['2 fetched, 2 new', '2 fetched, 0 new']);
  assert.ok(eventUpdates.every(({ query }) => query.includes('SOURCE_NAME = @src AND EVENT_ID = @syncEvent')));
  assert.equal(catalogs.length, 4);
  assert.equal(catalogs[0].length, 1);
});

test('event filters retain member restrictions and apply to all count queries', async () => {
  const pool = mockPool(query => query.includes('AS ready') ? { recordset: [{ ready: 1 }] } :
    { recordsets: [[], [{ total: 0 }], [], [], [], [], []] });
  const ctrl = load('controllers/externalLeadController.js', {
    '../db': { poolPromise: Promise.resolve(pool), sql },
    '../helper': { TABLES: { VISITOR_EXTERNAL_LEAD: 'VISITOR_EXTERNAL_LEAD', USER: 'USER', VISITOR_EXTERNAL_LEAD_LOG: 'VISITOR_EXTERNAL_LEAD_LOG' } },
    '../utils/accessLevels': { hasAccessLevel: () => false },
    '../utils/integrationEvents': { isReady: async () => true }
  });
  let response;
  await ctrl.list({ query: { eventId: event.id, member: 'another-user' }, user: { user_code: 'own-user' } },
    { json: value => { response = value; }, status: () => { throw Error('Controller failed'); } });
  const call = pool.calls[0];
  assert.equal(response.total, 0);
  assert.equal(call.params.scopeUser, 'own-user');
  assert.equal(call.params.eventId, event.id);
  assert.equal((call.query.match(/l.EVENT_ID = @eventId/g) || []).length, 7);
  assert.equal((call.query.match(/l.ASSIGNED_TO_USER_CODE = @scopeUser/g) || []).length, 7);
});


test('staged event setup disables registration imports unless explicitly enabled', async () => {
  const pool = mockPool(() => { throw Error('No database access allowed'); });
  const api = job(pool, {}, { process: { env: { POST_SHOW_API_KEY: 'fixture', POST_SHOW_SYNC_DISABLED: '1' } } });
  const result = await api.runPostShowSync();
  assert.equal(result.skipped, true);
  assert.match(result.reason, /staged event setup/);
  assert.equal(pool.calls.length, 0);
});

test('lead insert uses nested event id when top-level eventId is absent', async () => {
  const pool = mockPool(() => ({ recordset: [{ inserted: 1 }] }));
  await job(pool).upsertRows(pool, [{ id: 'nested-event', event }], true, true);
  assert.equal(pool.calls[0].params.eventId, event.id);
  assert.equal(pool.calls[0].params.sourceName, 'POST_SHOW_SALES');
  assert.match(pool.calls[0].query, /@industry, @eventId, @eventName/);
});
