const cron = require('node-cron');
const { parsePage, isReady, saveEvents } = require('../utils/integrationEvents');
const { getPool, withRetry } = require('../db');
const { TABLES } = require('../helper');
const sql = require('mssql');

const SOURCE_NAME = 'POST_SHOW_SALES';
const EXHIBITOR_TURNED_VISITOR = 'EXHIBITOR_TURNED_VISITOR';
const T = `dbo.[${TABLES.VISITOR_EXTERNAL_LEAD}]`;
const STATE = `dbo.[${TABLES.VISITOR_SYNC_STATE}]`;

const BASE_URL = process.env.POST_SHOW_API_URL || 'https://eiindia.info/api/v1/integration/registrations';
const API_KEY = process.env.POST_SHOW_API_KEY || '';
const PAGE_SIZE = 500;
const CATEGORIES = 'VISITOR,DELEGATE,SPEAKER';

function textValue(value, maxLength) {
  if (value === null || value === undefined) return null;
  let text;
  if (Array.isArray(value)) text = value.map((item) => textValue(item, maxLength)).filter(Boolean).join(', ');
  else if (typeof value === 'object') text = value.name || value.label || value.value || JSON.stringify(value);
  else text = String(value);
  return text.trim().slice(0, maxLength) || null;
}

async function writeCursor(pool, lastDate, status, message) {
  await withRetry(() => pool.request()
    .input('src', sql.VarChar(40), SOURCE_NAME)
    .input('lastDate', sql.DateTime, lastDate)
    .input('status', sql.VarChar(20), status)
    .input('message', sql.NVarChar(1000), message || null)
    .query(`
      UPDATE ${STATE}
      SET LAST_SYNCED_DATE = COALESCE(@lastDate, LAST_SYNCED_DATE),
          LAST_RUN_DATE    = GETDATE(),
          LAST_RUN_STATUS  = @status,
          LAST_RUN_MESSAGE = @message
      WHERE SOURCE_NAME = @src;

      IF @@ROWCOUNT = 0
        INSERT INTO ${STATE} (SOURCE_NAME, LAST_SYNCED_DATE, LAST_RUN_DATE, LAST_RUN_STATUS, LAST_RUN_MESSAGE)
        VALUES (@src, @lastDate, GETDATE(), @status, @message);
    `));
}

async function fetchPage(page, since) {
  const url = new URL(BASE_URL);
  url.searchParams.set('category', CATEGORIES);
  url.searchParams.set('page', String(page));
  url.searchParams.set('limit', String(PAGE_SIZE));
  if (since) url.searchParams.set('since', new Date(since).toISOString());

  const res = await fetch(url, { headers: { 'x-api-key': API_KEY }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${SOURCE_NAME} API ${res.status} ${res.statusText}`);
  const body = await res.json();
  return parsePage(body);
}

// Third argument retained for existing callers; existing leads are always preserved.
async function upsertRows(pool, rows, preserveLogged = true, mapEvents = false) {
  let written = 0;
  for (const r of rows) {
    if (!r?.id || r.isDeleted) continue;
    const eventId = r.eventId || r.event?.id || null;
    if (mapEvents && !eventId) throw new Error('Registration is missing eventId');
    const rowSourceName = r.dataCategory === 'EXHIBITOR_TURNED_VISITOR' ? EXHIBITOR_TURNED_VISITOR : SOURCE_NAME;
    const result = await withRetry(() => pool.request()
      .input('mapEvents', sql.Bit, mapEvents)
      .input('eventId', sql.VarChar(100), eventId)
      .input('sourceName', sql.VarChar(40), rowSourceName)
      .input('sourceRefId', sql.VarChar(100), String(r.id))
      .input('category', sql.VarChar(20), textValue(r.category, 20) || 'VISITOR')
      .input('name', sql.NVarChar(200), textValue(r.name, 200))
      .input('firstName', sql.NVarChar(100), textValue(r.firstName, 100))
      .input('lastName', sql.NVarChar(100), textValue(r.lastName, 100))
      .input('email', sql.NVarChar(200), textValue(r.email, 200))
      .input('mobile', sql.VarChar(50), textValue(r.mobile, 50))
      .input('designation', sql.NVarChar(150), textValue(r.designation, 150))
      .input('company', sql.NVarChar(250), textValue(r.company, 250))
      .input('industry', sql.NVarChar(200), textValue(r.industry, 200))
      .input('eventName', sql.NVarChar(200), textValue(r.eventName, 200))
      .input('registeredDate', sql.DateTime, r.registeredAt ? new Date(r.registeredAt) : null)
      .input('rawJson', sql.NVarChar(sql.MAX), JSON.stringify(r))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        -- Keep existing contacts and user work untouched.
        IF NOT EXISTS (
          SELECT 1 FROM ${T} WITH (UPDLOCK, SERIALIZABLE)
          WHERE SOURCE_NAME = @sourceName AND SOURCE_REF_ID = @sourceRefId
        )
        BEGIN
          INSERT INTO ${T}
            (SOURCE_NAME, SOURCE_REF_ID, CATEGORY, NAME, FIRST_NAME, LAST_NAME, EMAIL, MOBILE,
             DESIGNATION, COMPANY, INDUSTRY, EVENT_ID, EVENT_NAME, REGISTERED_DATE, RAW_JSON, CREATED_DATE)
          VALUES
            (@sourceName, @sourceRefId, @category, @name, @firstName, @lastName, @email, @mobile,
             @designation, @company, @industry, @eventId, @eventName, @registeredDate, @rawJson, GETDATE());
          SELECT 1 AS inserted;
        END
        ELSE SELECT 0 AS inserted;
        IF @mapEvents = 1
        BEGIN
          UPDATE dbo.VISITOR_INTEGRATION_REGISTRATION_EVENT WITH (UPDLOCK, SERIALIZABLE)
          SET EVENT_ID=@eventId WHERE SOURCE_NAME=@sourceName AND SOURCE_REF_ID=@sourceRefId;
          IF @@ROWCOUNT=0 INSERT dbo.VISITOR_INTEGRATION_REGISTRATION_EVENT (SOURCE_NAME, SOURCE_REF_ID, EVENT_ID)
          VALUES (@sourceName, @sourceRefId, @eventId);
        END;
        COMMIT;
      `));
    written += result.recordset?.[0]?.inserted || 0;
  }
  return written;
}

let running = false;
async function runPostShowSync() {
  if (running) return { skipped: true, reason: 'Sync already running' };
  running = true;
  try { return await syncOnce(); } finally { running = false; }
}

async function syncOnce() {
  if (process.env.POST_SHOW_REGISTRATION_SYNC_ENABLED !== '1') {
    return { skipped: true, reason: 'Registration import disabled during staged event setup' };
  }
  if (!API_KEY) {
    console.warn('postShowSyncJob: POST_SHOW_API_KEY is not set — skipping.');
    return { skipped: true };
  }

  const pool = await getPool();
  if (!await isReady(pool)) throw new Error('Review and apply sql/integration_events.sql before syncing. No leads changed.');
  // Full pagination recovers registrations missed by the old response parser.
  const since = null;
  let page = 1;
  let pages = 1;
  let seen = 0;
  let inserted = 0;
  let newest = since ? new Date(since) : null;

  try {
    do {
      const { rows, events, meta } = await fetchPage(page, since);
      if (meta.pages < page) throw new Error('Registration pagination changed; retry sync');
      const catalog = new Map(events.map(event => [event.id, event]));
      for (const row of rows) {
        if (!row.isDeleted && row.event?.id) catalog.set(row.event.id, row.event);
      }
      await saveEvents(pool, [...catalog.values()]);
      pages = meta.pages || 1;
      seen += rows.length;
      inserted += await upsertRows(pool, rows, true, true);

      for (const r of rows) {
        const t = r.createdAt ? new Date(r.createdAt) : null;
        if (t && (!newest || t > newest)) newest = t;
      }
      page += 1;
    } while (page <= pages);

    const msg = `${seen} fetched, ${inserted} new`;
    await writeCursor(pool, newest, 'SUCCESS', msg);
    console.log(`postShowSyncJob: ${msg}`);
    return { seen, inserted };
  } catch (err) {
    await writeCursor(pool, null, 'FAILED', String(err.message).slice(0, 1000));
    console.error('postShowSyncJob error:', err.message);
    throw err;
  }
}

if (require.main === module) {
  runPostShowSync().then(() => process.exit(0)).catch(() => process.exit(1));
} else if (process.env.POST_SHOW_SYNC_DISABLED !== '1') {
  const schedule = process.env.POST_SHOW_SYNC_CRON || '0 * * * *';
  cron.schedule(schedule, () => { runPostShowSync().catch(() => {}); });
  console.log(`postShowSyncJob scheduled: ${schedule}`);
}

module.exports = { runPostShowSync, fetchPage, upsertRows, writeCursor };
