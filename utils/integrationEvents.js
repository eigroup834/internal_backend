const sql = require('mssql');

function parsePage(body) {
  if (!body?.success) throw new Error('Registration API returned success=false');
  const rows = Array.isArray(body.data) ? body.data : body.data?.eventsData;
  const events = Array.isArray(body.data) ? [] : body.data?.events;
  if (!Array.isArray(rows) || !Array.isArray(events)) throw new Error('Invalid registration API response');
  const pages = Number(body.meta?.pages || 1);
  if (!Number.isInteger(pages) || pages < 1 || pages > 10000) throw new Error('Invalid registration pagination');
  return { rows, events, meta: { ...body.meta, pages } };
}

async function isReady(pool) {
  const r = await pool.request().query(`SELECT CASE WHEN
    OBJECT_ID('dbo.VISITOR_EVENT_LIST', 'U') IS NOT NULL AND
    OBJECT_ID('dbo.VISITOR_INTEGRATION_REGISTRATION_EVENT', 'U') IS NOT NULL
    THEN 1 ELSE 0 END AS ready`);
  return !!r.recordset[0].ready;
}

async function saveEvents(pool, events) {
  for (const event of events) {
    if (!event?.id || !event?.name) throw new Error('Invalid integration event');
    await pool.request()
      .input('id', sql.VarChar(100), String(event.id))
      .input('name', sql.NVarChar(200), String(event.name).slice(0, 200))
      .input('year', sql.Int, Number.isInteger(event.editionYear) ? event.editionYear : null)
      .input('raw', sql.NVarChar(sql.MAX), JSON.stringify(event))
      .query(`SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        UPDATE dbo.VISITOR_EVENT_LIST WITH (UPDLOCK, SERIALIZABLE)
        SET EVENT_NAME=@name, EDITION_YEAR=@year, RAW_JSON=@raw, UPDATED_DATE=SYSUTCDATETIME()
        WHERE EVENT_ID=@id;
        IF @@ROWCOUNT=0 INSERT dbo.VISITOR_EVENT_LIST (EVENT_ID, EVENT_NAME, EDITION_YEAR, RAW_JSON)
        VALUES (@id, @name, @year, @raw);
        COMMIT;`);
  }
}

module.exports = { parsePage, isReady, saveEvents };
