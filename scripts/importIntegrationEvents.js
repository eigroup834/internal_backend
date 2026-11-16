// Event catalogue only. Never imports registrations or writes registration links.
const path = require('node:path');
const sql = require('mssql');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

async function main() {
  const url = new URL(process.env.POST_SHOW_API_URL || 'https://eiindia.info/api/v1/integration/registrations');
  url.searchParams.set('page', '1');
  url.searchParams.set('limit', '1');
  const key = process.env.POST_SHOW_API_KEY;
  if (!key) throw new Error('POST_SHOW_API_KEY is missing');
  const response = await fetch(url, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('Event catalogue API HTTP ' + response.status);
  const body = await response.json();
  const events = body?.data?.events;
  if (!body.success || !Array.isArray(events) || !events.length) throw new Error('Missing event catalogue; nothing written');
  const ids = new Set();
  for (const event of events) {
    if (typeof event.id !== 'string' || !event.id || event.id.length > 100 ||
        typeof event.name !== 'string' || !event.name.trim() || event.name.length > 200 ||
        !Number.isInteger(event.editionYear) || ids.has(event.id)) throw new Error('Invalid or duplicate event metadata; nothing written');
    ids.add(event.id);
  }
  console.log(JSON.stringify({ events: events.map(e => ({ id: e.id, name: e.name, editionYear: e.editionYear })) }, null, 2));
  if (!process.argv.includes('--apply')) {
    console.log('Preview only. No database connection opened. Use --apply to insert missing event metadata only.');
    return;
  }
  const pool = new sql.ConnectionPool({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    server: process.env.DB_HOST, database: process.env.DB_NAME,
    port: parseInt(process.env.DB_PORT, 10) || 1433,
    options: { encrypt: false, trustServerCertificate: true, useUTC: false },
    connectionTimeout: 15000, requestTimeout: 15000,
    pool: { max: 1, min: 0, idleTimeoutMillis: 1000 }
  });
  let transaction;
  try {
    await pool.connect();
    // Refuse unknown trigger side effects before starting any write.
    const checks = await pool.request().query("SELECT OBJECT_ID('dbo.VISITOR_EVENT_LIST', 'U') AS tableId; SELECT name FROM sys.triggers WHERE parent_id=OBJECT_ID('dbo.VISITOR_EVENT_LIST', 'U') AND is_disabled=0;");
    if (!checks.recordsets[0][0].tableId) throw new Error('Event table does not exist; nothing written');
    if (checks.recordsets[1].length) throw new Error('Event table has enabled triggers; review them before importing. Nothing written');
    transaction = new sql.Transaction(pool);
    await transaction.begin();
    let inserted = 0;
    for (const event of events) {
      const result = await new sql.Request(transaction)
        .input('id', sql.VarChar(100), event.id)
        .input('name', sql.NVarChar(200), event.name)
        .input('year', sql.Int, event.editionYear)
        .input('raw', sql.NVarChar(sql.MAX), JSON.stringify(event))
        .query("IF NOT EXISTS (SELECT 1 FROM dbo.VISITOR_EVENT_LIST WITH (UPDLOCK, HOLDLOCK) WHERE EVENT_ID=@id) BEGIN INSERT dbo.VISITOR_EVENT_LIST (EVENT_ID, EVENT_NAME, EDITION_YEAR, RAW_JSON) VALUES (@id, @name, @year, @raw); SELECT 1 AS inserted; END ELSE SELECT 0 AS inserted;");
      inserted += result.recordset[0].inserted;
    }
    const verified = await new sql.Request(transaction).query('SELECT EVENT_ID, EVENT_NAME, EDITION_YEAR FROM dbo.VISITOR_EVENT_LIST ORDER BY EDITION_YEAR DESC, EVENT_NAME');
    for (const id of ids) if (!verified.recordset.some(e => e.EVENT_ID === id)) throw new Error('Event verification failed; rolling back');
    await transaction.commit();
    transaction = null;
    console.log(JSON.stringify({ committed: true, inserted, alreadyPresent: events.length - inserted, verifiedEvents: verified.recordset }, null, 2));
    console.log('Registration links, leads, assignments, logs and sync cursors were not written.');
  } catch (error) {
    if (transaction) { try { await transaction.rollback(); } catch (_) {} }
    throw error;
  } finally {
    await pool.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
