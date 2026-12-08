if (require.main === module) require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
const cron = require('node-cron');
const { getPool, withRetry } = require('../db');
const { TABLES } = require('../helper');
const sql = require('mssql');
const { notifyCronFailure } = require('../utils/cronFailureAlert');

const SOURCE_NAME = 'HOSTED_BUYER';
const T = `dbo.[${TABLES.VISITOR_EXTERNAL_LEAD}]`;
const STATE = `dbo.[${TABLES.VISITOR_SYNC_STATE}]`;
const API_TIMEOUT_MS = parseInt(process.env.HOSTED_BUYER_API_TIMEOUT_MS, 10) || 20000;
const BATCH_SIZE = 500;

const CI_EVENT_ID = process.env.VISITOR_REG_SYNC_EVENT_ID || '1ab67612-429d-4636-ab62-55ac991b3b69';
const WELLNESS_EVENT_ID = process.env.WELLNESS_VISITOR_SYNC_EVENT_ID || 'f59b4d7c-f203-4b30-a02f-c5aef8309a71';

const clean = (v) => {
  const s = String(v ?? '').trim();
  return s || null;
};
const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const pickFrom = (obj, ...keys) => {
  for (const k of keys) { const v = clean(obj?.[k]); if (v) return v; }
  return null;
};
const splitName = (full) => {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || null, last: parts.length > 1 ? parts.slice(1).join(' ') : null };
};

function toLead(feed, id, f, extra) {
  const name = pickFrom(f, 'Full_Name', 'full_name') || clean(extra.name);
  const { first, last } = splitName(name);
  return {
    id,
    refId: feed.refPrefix + id,
    name, first, last,
    company: pickFrom(f, 'Organisation', 'company', 'organisation') || clean(extra.company),
    designation: pickFrom(f, 'Designation', 'designation'),
    email: pickFrom(f, 'Email', 'email') || clean(extra.email),
    mobile: pickFrom(f, 'Mobile_No', 'mobile') || clean(extra.phone),
    city: pickFrom(f, 'City', 'city'),
    state: pickFrom(f, 'State', 'state'),
    country: pickFrom(f, 'Country', 'country'),
    website: pickFrom(f, 'Website', 'website'),
    industry: pickFrom(f, 'Product_Interest', 'product_interest'),
    eventName: pickFrom(f, 'event_name') || feed.eventName,
    registeredDate: toDate(extra.date),
    raw: extra.raw,
  };
}

const CI_FEED = {
  key: 'ci',
  eventId: CI_EVENT_ID,
  url: process.env.CI_HOSTED_BUYER_API_URL || 'https://www.convergenceindia.org/api/crm/v1/submissions?form=hosted-buyer',
  apiKey: process.env.CI_HOSTED_BUYER_API_KEY || process.env.VISITOR_API_KEY,
  keySetting: 'CI_HOSTED_BUYER_API_KEY / VISITOR_API_KEY',
  refPrefix: 'ci:',
  eventName: 'Convergence India 2027 - Hosted Buyer',
  async fetchRows(afterId) {
    const url = new URL(this.url);
    url.searchParams.set('after_id', String(afterId));
    url.searchParams.set('limit', String(BATCH_SIZE));
    const res = await fetch(url, {
      headers: { 'X-Api-Key': this.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`CI hosted-buyer API returned HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body.data) || !body.paging) throw new Error('CI hosted-buyer API returned an unexpected response');
    return body.data.map((s) => {
      const id = Number(s.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('CI hosted-buyer API returned an invalid ID');
      return toLead(this, id, s.fields || {}, { name: s.name, company: s.company, email: s.email, phone: s.phone, date: s.submitted_at, raw: s });
    });
  },
};

const WELLNESS_FEED = {
  key: 'wellness',
  eventId: WELLNESS_EVENT_ID,
  url: process.env.WELLNESS_HOSTED_BUYER_API_URL || 'http://wellnessindiaexpo.com:4010/api/crm/leads/hosted-buyers',
  apiKey: process.env.WELLNESS_HOSTED_BUYER_API_KEY || process.env.WELLNESS_VISITOR_API_KEY,
  keySetting: 'WELLNESS_HOSTED_BUYER_API_KEY / WELLNESS_VISITOR_API_KEY',
  refPrefix: 'wellness:',
  eventName: 'Wellness India Expo - Hosted Buyer',
  async fetchRows(afterId) {
    const rows = [];
    for (let page = 1; ; page += 1) {
      const url = new URL(this.url);
      url.searchParams.set('page', String(page));
      url.searchParams.set('limit', String(BATCH_SIZE));
      const res = await fetch(url, {
        headers: { 'X-Api-Key': this.apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!res.ok) throw new Error(`Wellness hosted-buyer API returned HTTP ${res.status}`);
      const body = await res.json();
      if (body.form !== 'hosted-buyers' || !Array.isArray(body.data) || Number(body.page) !== page ||
          typeof body.hasMore !== 'boolean' || (body.hasMore && body.data.length === 0) || page > 10000) {
        throw new Error('Wellness hosted-buyer API returned invalid pagination');
      }
      for (const row of body.data) {
        const id = Number(row?.id);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Wellness hosted-buyer API returned an invalid ID');
        if (id > afterId) rows.push(toLead(this, id, row, { date: row.created_at, raw: row }));
      }
      if (!body.hasMore) return rows;
    }
  },
};

async function readCursor(pool, feed) {
  const r = await withRetry(() => pool.request()
    .input('src', sql.VarChar(40), SOURCE_NAME)
    .input('syncEvent', sql.VarChar(100), feed.eventId)
    .query(`SELECT LAST_SYNCED_ID FROM ${STATE} WHERE SOURCE_NAME = @src AND EVENT_ID = @syncEvent`));
  const n = parseInt(r.recordset[0]?.LAST_SYNCED_ID, 10);
  return Number.isInteger(n) ? n : 0;
}

async function writeCursor(pool, feed, lastId, status, message) {
  await withRetry(() => pool.request()
    .input('src', sql.VarChar(40), SOURCE_NAME)
    .input('syncEvent', sql.VarChar(100), feed.eventId)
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

async function upsertRows(pool, feed, rows) {
  let inserted = 0;
  let deduped = 0;
  for (const r of rows) {
    const result = await withRetry(() => pool.request()
      .input('sourceName', sql.VarChar(40), SOURCE_NAME)
      .input('sourceRefId', sql.VarChar(100), r.refId)
      .input('category', sql.VarChar(20), 'BUYER')
      .input('name', sql.NVarChar(200), r.name)
      .input('firstName', sql.NVarChar(100), r.first)
      .input('lastName', sql.NVarChar(100), r.last)
      .input('email', sql.NVarChar(200), r.email)
      .input('mobile', sql.VarChar(50), r.mobile)
      .input('designation', sql.NVarChar(150), r.designation)
      .input('company', sql.NVarChar(250), r.company)
      .input('industry', sql.NVarChar(200), r.industry)
      .input('city', sql.NVarChar(100), r.city)
      .input('state', sql.NVarChar(100), r.state)
      .input('country', sql.NVarChar(100), r.country)
      .input('website', sql.NVarChar(200), r.website)
      .input('eventId', sql.VarChar(100), feed.eventId)
      .input('eventName', sql.NVarChar(200), r.eventName)
      .input('registeredDate', sql.DateTime, r.registeredDate)
      .input('rawJson', sql.NVarChar(sql.MAX), JSON.stringify(r.raw))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        UPDATE ${T}
        SET NAME = @name, FIRST_NAME = @firstName, LAST_NAME = @lastName, EMAIL = @email, MOBILE = @mobile,
            DESIGNATION = @designation, COMPANY = @company, INDUSTRY = @industry, CITY = @city, STATE = @state,
            COUNTRY = @country, WEBSITE = @website, EVENT_NAME = @eventName, REGISTERED_DATE = @registeredDate,
            RAW_JSON = @rawJson, UPDATED_DATE = GETDATE()
        WHERE SOURCE_NAME = @sourceName AND SOURCE_REF_ID = @sourceRefId AND PUSHED_BATCH_CODE IS NULL;

        IF @@ROWCOUNT = 0 AND NOT EXISTS (
          SELECT 1 FROM ${T} WITH (UPDLOCK, HOLDLOCK) WHERE SOURCE_NAME = @sourceName AND SOURCE_REF_ID = @sourceRefId
        )
        BEGIN
          -- The same buyer re-submitting under a new ID must not create a second lead for this event.
          DECLARE @dupLeadId BIGINT = NULL, @dupPushed BIT = NULL;
          SELECT TOP 1 @dupLeadId = LEAD_ID, @dupPushed = CASE WHEN PUSHED_BATCH_CODE IS NULL THEN 0 ELSE 1 END
          FROM ${T} WITH (UPDLOCK, HOLDLOCK)
          WHERE SOURCE_NAME = @sourceName AND EVENT_ID = @eventId AND (
              (@email IS NOT NULL AND LOWER(LTRIM(RTRIM(EMAIL))) = LOWER(@email))
              OR (@mobile IS NOT NULL AND MOBILE = @mobile))
          ORDER BY CASE WHEN PUSHED_BATCH_CODE IS NULL THEN 0 ELSE 1 END ASC, LEAD_ID DESC;

          IF @dupLeadId IS NOT NULL
          BEGIN
            IF @dupPushed = 0
              UPDATE ${T}
              SET NAME = @name, FIRST_NAME = @firstName, LAST_NAME = @lastName, EMAIL = @email, MOBILE = @mobile,
                  DESIGNATION = @designation, COMPANY = @company, INDUSTRY = @industry, CITY = @city, STATE = @state,
                  COUNTRY = @country, WEBSITE = @website, EVENT_NAME = @eventName, REGISTERED_DATE = @registeredDate,
                  RAW_JSON = @rawJson, UPDATED_DATE = GETDATE()
              WHERE LEAD_ID = @dupLeadId;
            SELECT 0 AS inserted, 1 AS deduped;
          END
          ELSE
          BEGIN
            INSERT INTO ${T}
              (SOURCE_NAME, SOURCE_REF_ID, CATEGORY, NAME, FIRST_NAME, LAST_NAME, EMAIL, MOBILE, DESIGNATION, COMPANY,
               INDUSTRY, CITY, STATE, COUNTRY, WEBSITE, EVENT_ID, EVENT_NAME, REGISTERED_DATE, RAW_JSON, CREATED_DATE)
            VALUES
              (@sourceName, @sourceRefId, @category, @name, @firstName, @lastName, @email, @mobile, @designation, @company,
               @industry, @city, @state, @country, @website, @eventId, @eventName, @registeredDate, @rawJson, GETDATE());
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

async function syncFeed(feed) {
  if (!feed.url || !feed.apiKey) {
    console.warn(`hostedBuyerSyncJob: ${feed.key} URL or ${feed.keySetting} is missing. Skipping.`);
    return { skipped: true };
  }
  const pool = await getPool();
  let afterId = await readCursor(pool, feed);
  let seen = 0;
  let inserted = 0;
  let deduped = 0;
  try {
    for (;;) {
      const rows = await feed.fetchRows(afterId);
      if (rows.length === 0) break;
      const maxId = rows.reduce((m, r) => Math.max(m, r.id), afterId);
      if (maxId <= afterId) throw new Error('Hosted-buyer API pagination did not advance');
      seen += rows.length;
      const res = await upsertRows(pool, feed, rows);
      inserted += res.inserted;
      deduped += res.deduped;
      afterId = maxId;
      await writeCursor(pool, feed, afterId, 'RUNNING', `${seen} fetched, ${inserted} new, ${deduped} deduped`);
      if (feed === WELLNESS_FEED) break; // Wellness returns all pages in one call
    }
    const msg = `${seen} fetched, ${inserted} new, ${deduped} deduped`;
    await writeCursor(pool, feed, afterId, 'SUCCESS', msg);
    console.log(`hostedBuyerSyncJob[${feed.key}]: ${msg} (cursor at id ${afterId})`);
    return { seen, inserted, deduped };
  } catch (err) {
    await writeCursor(pool, feed, null, 'FAILED', String(err.message).slice(0, 1000)).catch(() => {});
    console.error(`hostedBuyerSyncJob[${feed.key}] error:`, err.message);
    throw err;
  }
}

const running = new Set();
async function runHostedBuyerSync(which = 'all') {
  const feeds = [CI_FEED, WELLNESS_FEED].filter((f) => which === 'all' || f.key === which);
  const results = {};
  for (const feed of feeds) {
    if (running.has(feed.key)) { results[feed.key] = { skipped: true, reason: 'already running' }; continue; }
    running.add(feed.key);
    try { results[feed.key] = await syncFeed(feed); }
    catch (err) { results[feed.key] = { error: err.message }; }
    finally { running.delete(feed.key); }
  }
  return results;
}

if (require.main === module) {
  const arg = process.argv.includes('--wellness') ? 'wellness' : process.argv.includes('--ci') ? 'ci' : 'all';
  runHostedBuyerSync(arg).then((r) => { console.log(JSON.stringify(r)); process.exit(0); }).catch((e) => { console.error(e.message); process.exit(1); });
} else {
  const schedule = process.env.HOSTED_BUYER_SYNC_CRON || '*/3 * * * *';
  cron.schedule(schedule, () => {
    runHostedBuyerSync().then((results) => {
      for (const [feed, r] of Object.entries(results)) {
        if (r && r.error) notifyCronFailure(`hostedBuyerSyncJob (${feed})`, new Error(r.error));
      }
    }).catch((e) => notifyCronFailure('hostedBuyerSyncJob', e));
  });
  console.log(`hostedBuyerSyncJob scheduled: ${schedule}`);
}

module.exports = { runHostedBuyerSync, feeds: { ci: CI_FEED, wellness: WELLNESS_FEED } };
