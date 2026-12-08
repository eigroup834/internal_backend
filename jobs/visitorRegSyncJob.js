if (require.main === module) require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
const cron = require('node-cron');
const { getPool, withRetry } = require('../db');
const { TABLES } = require('../helper');
const sql = require('mssql');
const { notifyCronFailure } = require('../utils/cronFailureAlert');

const SYNC_EVENT_ID = process.env.VISITOR_REG_SYNC_EVENT_ID || '1ab67612-429d-4636-ab62-55ac991b3b69';
const SOURCE_NAME = 'VISITOR_REGISTRATION';
const T = `dbo.[${TABLES.VISITOR_EXTERNAL_LEAD}]`;
const STATE = `dbo.[${TABLES.VISITOR_SYNC_STATE}]`;

const API_TIMEOUT_MS = parseInt(process.env.VISITOR_API_TIMEOUT_MS, 10) || 20000;
const BATCH_SIZE = 500;
const CI_2027_FORMS = new Set([
  '34th Convergence India 2027 expo - Visitor Registration',
  '34th Convergence India 2027 expo - Student Registration',
]);

const CI_FEED = {
  eventId: SYNC_EVENT_ID,
  cursorId: 'ci-crm-v1:' + SYNC_EVENT_ID,
  url: process.env.VISITOR_API_URL,
  key: process.env.VISITOR_API_KEY,
  keySetting: 'VISITOR_API_KEY',
  refPrefix: '',
  refId: (row) => row._legacyId ?? 'ci:' + row.id,
  leadEventId: (row) => CI_2027_FORMS.has(clean(row.event_name)) ? SYNC_EVENT_ID : null,
};
const WELLNESS_EVENT_ID = process.env.WELLNESS_VISITOR_SYNC_EVENT_ID || 'f59b4d7c-f203-4b30-a02f-c5aef8309a71';
const WELLNESS_FEED = {
  eventId: WELLNESS_EVENT_ID,
  url: process.env.WELLNESS_VISITOR_API_URL || 'http://wellnessindiaexpo.com:4010/api/crm/leads/visitors',
  key: process.env.WELLNESS_VISITOR_API_KEY,
  keySetting: 'WELLNESS_VISITOR_API_KEY',
  refPrefix: 'wellness:',
  leadEventId: () => WELLNESS_EVENT_ID,
};

function fullName(r) {
  return [r.title, r.fname, r.lname]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' ') || null;
}

const clean = (v) => {
  const s = String(v ?? '').trim();
  return s || null;
};

const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

async function readCursor(pool, feed) {
  const r = await withRetry(() => pool.request()
    .input('src', sql.VarChar(40), SOURCE_NAME)
    .input('syncEvent', sql.VarChar(100), feed.cursorId || feed.eventId)
    .query(`SELECT LAST_SYNCED_ID FROM ${STATE} WHERE SOURCE_NAME = @src AND EVENT_ID = @syncEvent`));
  const n = parseInt(r.recordset[0]?.LAST_SYNCED_ID, 10);
  return Number.isInteger(n) ? n : 0;
}

async function writeCursor(pool, feed, lastId, status, message) {
  await withRetry(() => pool.request()
    .input('src', sql.VarChar(40), SOURCE_NAME)
    .input('syncEvent', sql.VarChar(100), feed.cursorId || feed.eventId)
    .input('lastId', sql.VarChar(100), lastId === null ? null : String(lastId))
    .input('status', sql.VarChar(20), status)
    .input('message', sql.NVarChar(1000), message || null)
    .query(`
      UPDATE ${STATE}
      SET LAST_SYNCED_ID  = COALESCE(@lastId, LAST_SYNCED_ID),
          LAST_RUN_DATE   = GETDATE(),
          LAST_RUN_STATUS = @status,
          LAST_RUN_MESSAGE = @message
      WHERE SOURCE_NAME = @src AND EVENT_ID = @syncEvent;

      IF @@ROWCOUNT = 0
        INSERT INTO ${STATE} (SOURCE_NAME, EVENT_ID, LAST_SYNCED_ID, LAST_RUN_DATE, LAST_RUN_STATUS, LAST_RUN_MESSAGE)
        VALUES (@src, @syncEvent, @lastId, GETDATE(), @status, @message);
    `));
}

async function fetchWellnessRows(feed, afterId) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const url = new URL(feed.url);
    url.searchParams.set('page', String(page));
    url.searchParams.set('limit', String(BATCH_SIZE));
    const res = await fetch(url, {
      headers: { 'X-Api-Key': feed.key, Accept: 'application/json' },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) throw new Error('Wellness API returned HTTP ' + res.status);
    const body = await res.json();
    if (body.form !== 'visitors' || !Array.isArray(body.data) || Number(body.page) !== page ||
        typeof body.hasMore !== 'boolean' || (body.hasMore && body.data.length === 0) || page > 10000) {
      throw new Error('Wellness API returned invalid visitor pagination');
    }
    for (const row of body.data) {
      const id = Number(row?.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Wellness API returned an invalid registration ID');
      if (id > afterId) rows.push({
        ...row,
        fname: row.first_name,
        lname: row.last_name,
        company: row.organisation,
        create_date: row.created_at,
        event_name: 'Wellness India Expo',
      });
    }
    if (!body.hasMore) return { rows };
  }
}

function mapCiSubmission(s) {
  const f = s.fields || {};
  const pick = (...keys) => { for (const k of keys) { const v = clean(f[k]); if (v) return v; } return null; };
  return {
    id: s.id,
    _legacyId: f._legacy?.id ?? null,
    title: pick('title'),
    fname: pick('fname', 'First_Name'),
    lname: pick('lname', 'Last_Name'),
    company: pick('company', 'Organisation') || clean(s.company),
    designation: pick('designation', 'Designation'),
    department: pick('department', 'Department'),
    city: pick('city', 'City'),
    state: pick('state', 'State'),
    country: pick('country', 'Country'),
    mobile: pick('mobile', 'Mobile_No') || clean(s.phone),
    phone: pick('phone'),
    email: pick('email', 'Email') || clean(s.email),
    website: pick('website'),
    ip_address: pick('ip_address'),
    event_name: pick('event_name', 'i_am_pre_registering_for') || [...CI_2027_FORMS][0],
    create_date: pick('create_date') || s.submitted_at,
    raw: s,
  };
}

async function fetchBatch(feed, afterId) {
  if (feed === WELLNESS_FEED) return fetchWellnessRows(feed, afterId);
  const url = new URL(feed.url);
  url.searchParams.set('after_id', String(afterId));
  url.searchParams.set('limit', String(BATCH_SIZE));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'X-Api-Key': feed.key, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Source API ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
    }
    const payload = await res.json();
    if (!Array.isArray(payload.data) || !payload.paging) {
      throw new Error(`Source API error: ${payload.message || payload.error || 'unexpected response'}`);
    }
    return { rows: payload.data.map(mapCiSubmission) };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Source API timed out after ${API_TIMEOUT_MS}ms`);
    if (err.cause) err.message += ` (${err.cause.code || err.cause.message || err.cause})`;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function upsertRows(pool, feed, rows, recoverMissing) {
  let inserted = 0;
  let deduped = 0;
  for (const r of rows) {
    const result = await withRetry(() => pool.request()
      .input('recoverMissing', sql.Bit, recoverMissing)
      .input('sourceName', sql.VarChar(40), SOURCE_NAME)
      .input('sourceRefId', sql.VarChar(100), feed.refId ? String(feed.refId(r)) : feed.refPrefix + String(r.id))
      .input('category', sql.VarChar(20), 'VISITOR')
      .input('name', sql.NVarChar(200), fullName(r))
      .input('firstName', sql.NVarChar(100), clean(r.fname))
      .input('lastName', sql.NVarChar(100), clean(r.lname))
      .input('email', sql.NVarChar(200), clean(r.email))
      .input('mobile', sql.VarChar(50), clean(r.mobile))
      .input('phone', sql.VarChar(50), clean(r.phone))
      .input('designation', sql.NVarChar(150), clean(r.designation))
      .input('department', sql.NVarChar(200), clean(r.department))
      .input('company', sql.NVarChar(250), clean(r.company))
      .input('city', sql.NVarChar(100), clean(r.city))
      .input('state', sql.NVarChar(100), clean(r.state))
      .input('country', sql.NVarChar(100), clean(r.country))
      .input('website', sql.NVarChar(200), clean(r.website))
      .input('ipAddress', sql.VarChar(45), clean(r.ip_address))
      .input('eventId', sql.VarChar(100), feed.leadEventId(r))
      .input('eventName', sql.NVarChar(200), clean(r.event_name))
      .input('registeredDate', sql.DateTime, toDate(r.create_date))
      .input('rawJson', sql.NVarChar(sql.MAX), JSON.stringify(r.raw || r))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        UPDATE ${T}
        SET NAME = @name, FIRST_NAME = @firstName, LAST_NAME = @lastName,
            EMAIL = @email, MOBILE = @mobile, PHONE = @phone, DESIGNATION = @designation,
            DEPARTMENT = @department, COMPANY = @company, CITY = @city, STATE = @state,
            COUNTRY = @country, WEBSITE = @website, IP_ADDRESS = @ipAddress,
            EVENT_NAME = @eventName, REGISTERED_DATE = @registeredDate,
            RAW_JSON = @rawJson, UPDATED_DATE = GETDATE()
        WHERE SOURCE_NAME = @sourceName AND SOURCE_REF_ID = @sourceRefId
          AND PUSHED_BATCH_CODE IS NULL
          AND @recoverMissing = 0;

        IF @@ROWCOUNT = 0 AND NOT EXISTS (
          SELECT 1 FROM ${T} WITH (UPDLOCK, HOLDLOCK) WHERE SOURCE_NAME = @sourceName AND SOURCE_REF_ID = @sourceRefId
        )
        BEGIN
          -- Not a known source ref id — before creating a new lead, check whether this
          -- person (by email or mobile) already exists in the table, so a single
          -- person re-registering under a new source ref id doesn't create a duplicate lead.
          DECLARE @dupLeadId BIGINT = NULL, @dupPushed BIT = NULL;

          SELECT TOP 1 @dupLeadId = LEAD_ID, @dupPushed = CASE WHEN PUSHED_BATCH_CODE IS NULL THEN 0 ELSE 1 END
          FROM ${T} WITH (UPDLOCK, HOLDLOCK)
          WHERE SOURCE_NAME <> 'FINTECH_DELEGATE'
            AND (EVENT_ID = @eventId OR (EVENT_ID IS NULL AND @eventId IS NULL AND EVENT_NAME = @eventName)) AND (
              (@email IS NOT NULL AND LOWER(LTRIM(RTRIM(EMAIL))) = LOWER(@email))
              OR (@mobile IS NOT NULL AND MOBILE = @mobile)
            )
          ORDER BY CASE WHEN PUSHED_BATCH_CODE IS NULL THEN 0 ELSE 1 END ASC, LEAD_ID DESC;

          IF @dupLeadId IS NOT NULL
          BEGIN
            IF @dupPushed = 0 AND @recoverMissing = 0
            BEGIN
              -- Still an open lead — refresh it with the latest registration details.
              UPDATE ${T}
              SET NAME = @name, FIRST_NAME = @firstName, LAST_NAME = @lastName,
                  EMAIL = @email, MOBILE = @mobile, PHONE = @phone, DESIGNATION = @designation,
                  DEPARTMENT = @department, COMPANY = @company, CITY = @city, STATE = @state,
                  COUNTRY = @country, WEBSITE = @website, IP_ADDRESS = @ipAddress,
                  EVENT_NAME = @eventName, REGISTERED_DATE = @registeredDate,
                  RAW_JSON = @rawJson, UPDATED_DATE = GETDATE()
              WHERE LEAD_ID = @dupLeadId;
            END
            -- else: already pushed/converted — leave that record untouched, just skip the insert.
            SELECT 0 AS inserted, 1 AS deduped;
          END
          ELSE
          BEGIN
            INSERT INTO ${T}
              (SOURCE_NAME, SOURCE_REF_ID, CATEGORY, NAME, FIRST_NAME, LAST_NAME, EMAIL, MOBILE, PHONE,
               DESIGNATION, DEPARTMENT, COMPANY, CITY, STATE, COUNTRY, WEBSITE, IP_ADDRESS,
               EVENT_ID, EVENT_NAME, REGISTERED_DATE, RAW_JSON, CREATED_DATE)
            VALUES
              (@sourceName, @sourceRefId, @category, @name, @firstName, @lastName, @email, @mobile, @phone,
               @designation, @department, @company, @city, @state, @country, @website, @ipAddress,
               @eventId, @eventName, @registeredDate, @rawJson, GETDATE());
            SELECT 1 AS inserted, 0 AS deduped;
          END
        END
        ELSE SELECT 0 AS inserted, 0 AS deduped;
        COMMIT;
      `));
    inserted += result.recordset?.[0]?.inserted || 0;
    deduped += result.recordset?.[0]?.deduped || 0;
  }
  return { inserted, deduped };
}

async function syncFeed(feed, recoverMissing) {
  if (!feed.url || !feed.key) {
    console.warn('visitorRegSyncJob: Feed URL or ' + feed.keySetting + ' is missing. Skipping.');
    return { skipped: true };
  }

  const pool = await getPool();
  let afterId = recoverMissing ? 0 : await readCursor(pool, feed);
  let seen = 0;
  let inserted = 0;
  let deduped = 0;

  try {
    for (;;) {
      const { rows } = await fetchBatch(feed, afterId);
      if (rows.length === 0) break;

      const maxId = rows.reduce((highest, row) => {
        const id = Number(row?.id);
        if (!Number.isSafeInteger(id) || id <= afterId) {
          throw new Error('Visitor API returned a missing or non-advancing registration ID');
        }
        return Math.max(highest, id);
      }, afterId);

      seen += rows.length;
      const batchResult = await upsertRows(pool, feed, rows, recoverMissing);
      inserted += batchResult.inserted;
      deduped += batchResult.deduped;

      afterId = maxId;

      if (!recoverMissing) await writeCursor(pool, feed, afterId, 'RUNNING', `${seen} fetched, ${inserted} new, ${deduped} deduped`);
      if (feed === WELLNESS_FEED) break;
    }

    const msg = `${seen} fetched, ${inserted} new, ${deduped} deduped`;
    if (!recoverMissing) await writeCursor(pool, feed, afterId, 'SUCCESS', msg);
    console.log(`visitorRegSyncJob${recoverMissing ? " recovery" : ""}: ${msg} (cursor at id ${afterId})`);
    return { seen, inserted, deduped };
  } catch (err) {
    if (!recoverMissing) await writeCursor(pool, feed, null, 'FAILED', String(err.message).slice(0, 1000));
    console.error('visitorRegSyncJob error:', err.message);
    throw err;
  }
}

const runningFeeds = new Set();
async function runVisitorRegSync({ recoverMissing = false, wellness = false } = {}) {
  const feed = wellness ? WELLNESS_FEED : CI_FEED;
  if (runningFeeds.has(feed)) return { skipped: true, reason: 'Sync already running for this feed' };
  runningFeeds.add(feed);
  try {
    return await syncFeed(feed, recoverMissing);
  } finally {
    runningFeeds.delete(feed);
  }
}

if (require.main === module) {
  runVisitorRegSync({
    recoverMissing: process.argv.includes('--recover-missing'),
    wellness: process.argv.includes('--wellness'),
  })
    .then(() => process.exit(0)).catch(() => process.exit(1));
} else {
  const schedule = process.env.VISITOR_REG_SYNC_CRON || '*/3 * * * *';
  cron.schedule(schedule, () => {
    runVisitorRegSync().catch((e) => notifyCronFailure('visitorRegSyncJob (Convergence India)', e));
    if (WELLNESS_FEED.key) runVisitorRegSync({ wellness: true }).catch((e) => notifyCronFailure('visitorRegSyncJob (Wellness)', e));
  });
  console.log(`visitorRegSyncJob scheduled: ${schedule}`);
}

module.exports = { runVisitorRegSync };
