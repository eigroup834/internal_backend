const { hasAccessLevel } = require('../utils/accessLevels');
const { poolPromise, sql } = require('../db');
const { TABLES } = require('../helper');
const nodemailer = require('nodemailer');

const T = `dbo.[${TABLES.VISITOR_EXTERNAL_LEAD}]`;
const USER = `dbo.[${TABLES.USER}]`;
const LEAD_LOG = `dbo.[${TABLES.VISITOR_EXTERNAL_LEAD_LOG}]`;

const FINTECH_EVENT_ID = process.env.FINTECH_SYNC_EVENT_ID || 'ef1c18fa-bc80-4aac-bbbf-a28d4429e4d5';

const FINTECH_SOURCES = "('FINTECH_DELEGATE', 'FINTECH_REGISTRATION')";
const SOURCES = ['POST_SHOW_SALES', 'VISITOR_REGISTRATION', 'EXHIBITOR_TURNED_VISITOR', 'FINTECH_DELEGATE', 'HOSTED_BUYER', 'BUSINESS_MATCHING'];
const CATEGORIES = ['VISITOR', 'DELEGATE', 'PAID_DELEGATE', 'SPEAKER', 'BUYER', 'SPONSOR'];
const INVALID_CATEGORY = 'INVALID';

const LEAD_LOG_JOIN = `
  OUTER APPLY (
    SELECT TOP 1 ll.STATUS, ll.REMARKS, ll.CREATED_DATE
    FROM ${LEAD_LOG} ll
    WHERE ll.LEAD_ID = l.LEAD_ID
    ORDER BY ll.CREATED_DATE DESC
  ) LatestLog
`;

const SORT_EXPR = {
  contact:      'l.NAME',
  company:      'l.COMPANY',
  designation:  'l.DESIGNATION',
  department:   'l.DEPARTMENT',
  industry:     'l.INDUSTRY',
  mobile:       'l.MOBILE',
  email:        'l.EMAIL',
  source:       'l.SOURCE_NAME',
  city:         'l.CITY',
  event:        'l.EVENT_NAME',
  registered:   'l.REGISTERED_DATE',
  status:       'LatestLog.STATUS',
  updated:      'LatestLog.CREATED_DATE',
};

const HEAD_LEVELS = [2, 5];

function scopeToMember(req, request, filters) {
  const userCode = req.user?.user_code;
  const isHead = hasAccessLevel(req.user, HEAD_LEVELS);

  if (!isHead) {
    request.input('scopeUser', sql.VarChar(100), userCode);
    filters.push('l.ASSIGNED_TO_USER_CODE = @scopeUser');
    return;
  }
  if (req.query.member) {
    request.input('scopeUser', sql.VarChar(100), String(req.query.member));
    filters.push('l.ASSIGNED_TO_USER_CODE = @scopeUser');
  }
}

let confirmationColumn = null;
async function hasConfirmationColumn(pool) {
  if (confirmationColumn) return true;
  const r = await pool.request().query(`SELECT COL_LENGTH('${T.replace(/[\[\]]/g, '')}', 'CONFIRMATION_STATUS') AS c`);
  confirmationColumn = r.recordset[0].c ? true : null;
  return !!confirmationColumn;
}

exports.list = async (req, res) => {
  try {
    const { source = '', category = '', designation = '', assigned = '', status = '', worked = '', search = '', sortBy = '', sortDir = '', page = 1, limit = 50 } = req.query;
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 50, 200);
    const offset = (pageNum - 1) * limitNum;

    const sortExpr = SORT_EXPR[sortBy];
    const sortDirSQL = String(sortDir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const orderBySQL = sortExpr
      ? `${sortExpr} ${sortDirSQL}, l.LEAD_ID DESC`
      : 'l.REGISTERED_DATE DESC, l.LEAD_ID DESC';

    const pool = await poolPromise;
    const request = pool.request();
    const confirmationSelect = (await hasConfirmationColumn(pool)) ? 'l.CONFIRMATION_STATUS' : 'CAST(NULL AS VARCHAR(20))';

    const baseFilters = ['l.PUSHED_BATCH_CODE IS NULL'];
    if (req.leadCollection === 'fintech') baseFilters.push(`l.SOURCE_NAME IN ${FINTECH_SOURCES}`);
    scopeToMember(req, request, baseFilters);
    filterEvent(req, request, baseFilters);
    if (search) {
      request.input('search', sql.NVarChar, `%${search}%`);
      baseFilters.push('(l.NAME LIKE @search OR l.COMPANY LIKE @search OR l.EMAIL LIKE @search OR l.MOBILE LIKE @search)');
    }
    if (designation) {
      request.input('designation', sql.NVarChar(150), designation);
      baseFilters.push("LTRIM(RTRIM(ISNULL(l.DESIGNATION, ''))) = @designation");
    }

    let sourceFilter = null;
    if (source && (SOURCES.includes(source) || /^[A-Z][A-Z0-9_]{1,39}$/.test(source))) {
      request.input('source', sql.VarChar(40), source);
      sourceFilter = source === 'FINTECH_DELEGATE' ? `l.SOURCE_NAME IN ${FINTECH_SOURCES}` : 'l.SOURCE_NAME = @source';
    }
    let categoryFilter = null;
    if (category && CATEGORIES.includes(category)) {
      request.input('category', sql.VarChar(20), category);
      categoryFilter = 'l.CATEGORY = @category';
    }
    const excludeInvalid = category === 'INVALID' ? null : "ISNULL(l.CATEGORY, '') <> 'INVALID'";
    let assignedFilter = null;
    if (assigned === 'yes') assignedFilter = 'l.ASSIGNED_TO_USER_CODE IS NOT NULL';
    else if (assigned === 'no') assignedFilter = 'l.ASSIGNED_TO_USER_CODE IS NULL';
    let statusFilter = null;
    if (status === 'NONE') statusFilter = 'LatestLog.STATUS IS NULL';
    else if (status) {
      request.input('status', sql.VarChar(30), status);
      statusFilter = 'LatestLog.STATUS = @status';
    }
    let workedFilter = null;
    if (worked === 'yes') workedFilter = 'LatestLog.STATUS IS NOT NULL';
    else if (worked === 'no') workedFilter = 'LatestLog.STATUS IS NULL';

    const listWhere = `WHERE ${[...baseFilters, excludeInvalid, sourceFilter, categoryFilter, assignedFilter, statusFilter, workedFilter].filter(Boolean).join(' AND ')}`;
    const bySourceWhere = `WHERE ${[...baseFilters, excludeInvalid, categoryFilter, assignedFilter, statusFilter, workedFilter].filter(Boolean).join(' AND ')}`;
    const byCategoryWhere = `WHERE ${[...baseFilters, sourceFilter, assignedFilter, statusFilter, workedFilter].filter(Boolean).join(' AND ')}`;
    const byAssignedWhere = `WHERE ${[...baseFilters, excludeInvalid, sourceFilter, categoryFilter, statusFilter, workedFilter].filter(Boolean).join(' AND ')}`;
    const byStatusWhere = `WHERE ${[...baseFilters, excludeInvalid, sourceFilter, categoryFilter, assignedFilter, workedFilter].filter(Boolean).join(' AND ')}`;
    const byWorkedWhere = `WHERE ${[...baseFilters, excludeInvalid, sourceFilter, categoryFilter, assignedFilter, statusFilter].filter(Boolean).join(' AND ')}`;

    request.input('offset', sql.Int, offset);
    request.input('limitNum', sql.Int, limitNum);

    const q = `
      SELECT
        l.LEAD_ID, CASE WHEN l.SOURCE_NAME = 'FINTECH_REGISTRATION' THEN 'FINTECH_DELEGATE' ELSE l.SOURCE_NAME END AS SOURCE_NAME, l.CATEGORY, l.NAME, l.DESIGNATION, l.DEPARTMENT, l.COMPANY,
        l.EMAIL, l.MOBILE, l.INDUSTRY, l.CITY, l.EVENT_ID, l.EVENT_NAME, l.REGISTERED_DATE,
        CASE WHEN l.SOURCE_NAME = 'EXHIBITOR_TURNED_VISITOR'
          THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.assignedPersonName'),
            JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.assignedpersonname'))
          ELSE NULL END AS assignedpersonname,
        CASE WHEN l.SOURCE_NAME IN ('FINTECH_DELEGATE', 'FINTECH_REGISTRATION')
          THEN JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.status')
          ELSE NULL END AS PAYMENT_STATUS,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Intent_of_Engagement'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Intent_of_Engagement'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.intent_of_engagement'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.intent_of_engagement'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Intent_of_Engagement'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Intent_of_Engagement'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.intent_of_engagement'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.intent_of_engagement')) ELSE NULL END AS HB_INTENT,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Company_Turnover'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Company_Turnover'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.company_turnover'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.company_turnover'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Company_Turnover'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Company_Turnover'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.company_turnover'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.company_turnover')) ELSE NULL END AS HB_TURNOVER,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Linkedin_Profile_Url'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Linkedin_Profile_Url'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.linkedin_profile_url'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.linkedin_profile_url'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Linkedin_Profile_Url'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Linkedin_Profile_Url'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.linkedin_profile_url'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.linkedin_profile_url')) ELSE NULL END AS HB_LINKEDIN,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.No_Outlets'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.No_Outlets'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.no_outlets'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.no_outlets'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.outlets'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.No_Outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.No_Outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.no_outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.no_outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.outlets'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.outlets')) ELSE NULL END AS HB_OUTLETS,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Company_Profile'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Company_Profile'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.company_profile'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.company_profile'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Company_Profile'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Company_Profile'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.company_profile'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.company_profile')) ELSE NULL END AS HB_OVERVIEW,
        CASE WHEN l.SOURCE_NAME = 'HOSTED_BUYER' THEN COALESCE(JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Product_Interest'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Product_Interest'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.product_interest'), JSON_VALUE(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.product_interest'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.Product_Interest'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.Product_Interest'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.fields.product_interest'), JSON_QUERY(CASE WHEN ISJSON(l.RAW_JSON) = 1 THEN l.RAW_JSON ELSE N'{}' END, '$.product_interest')) ELSE NULL END AS HB_PRODUCT_INTEREST,
        CASE WHEN l.CATEGORY = 'BUYER' THEN ${confirmationSelect} ELSE NULL END AS HB_CONFIRMATION,
        l.ASSIGNED_TO_USER_CODE, l.ASSIGNED_DATE, u.USERNAME AS ASSIGNED_TO_NAME,
        LatestLog.STATUS AS CURRENT_STATUS,
        LatestLog.REMARKS AS LAST_REMARK,
        LatestLog.CREATED_DATE AS LAST_ACTIVITY_DATE
      FROM ${T} l
      LEFT JOIN ${USER} u ON u.USER_CODE = l.ASSIGNED_TO_USER_CODE
      ${LEAD_LOG_JOIN}
      ${listWhere}
      ORDER BY ${orderBySQL}
      OFFSET @offset ROWS FETCH NEXT @limitNum ROWS ONLY;

      SELECT COUNT(*) AS total FROM ${T} l ${LEAD_LOG_JOIN} ${listWhere};

      SELECT CASE WHEN l.SOURCE_NAME = 'FINTECH_REGISTRATION' THEN 'FINTECH_DELEGATE' ELSE l.SOURCE_NAME END AS SOURCE_NAME, COUNT(*) AS n FROM ${T} l ${LEAD_LOG_JOIN} ${bySourceWhere} GROUP BY CASE WHEN l.SOURCE_NAME = 'FINTECH_REGISTRATION' THEN 'FINTECH_DELEGATE' ELSE l.SOURCE_NAME END;

      SELECT l.CATEGORY, COUNT(*) AS n FROM ${T} l ${LEAD_LOG_JOIN} ${byCategoryWhere} GROUP BY l.CATEGORY;

      SELECT CASE WHEN l.ASSIGNED_TO_USER_CODE IS NULL THEN 'no' ELSE 'yes' END AS bucket, COUNT(*) AS n
      FROM ${T} l ${LEAD_LOG_JOIN} ${byAssignedWhere}
      GROUP BY CASE WHEN l.ASSIGNED_TO_USER_CODE IS NULL THEN 'no' ELSE 'yes' END;

      SELECT ISNULL(LatestLog.STATUS, 'NONE') AS bucket, COUNT(*) AS n
      FROM ${T} l ${LEAD_LOG_JOIN} ${byStatusWhere}
      GROUP BY ISNULL(LatestLog.STATUS, 'NONE');

      SELECT CASE WHEN LatestLog.STATUS IS NULL THEN 'no' ELSE 'yes' END AS bucket, COUNT(*) AS n
      FROM ${T} l ${LEAD_LOG_JOIN} ${byWorkedWhere}
      GROUP BY CASE WHEN LatestLog.STATUS IS NULL THEN 'no' ELSE 'yes' END;
    `;

    const result = await request.query(q);
    const [rows, totalSet, bySourceSet, byCategorySet, byAssignedSet, byStatusSet, byWorkedSet] = result.recordsets;

    const bySource = {};
    bySourceSet.forEach((r) => { bySource[r.SOURCE_NAME] = r.n; });
    const byCategory = {};
    byCategorySet.forEach((r) => { byCategory[r.CATEGORY] = r.n; });
    const byAssigned = { yes: 0, no: 0 };
    byAssignedSet.forEach((r) => { byAssigned[r.bucket] = r.n; });
    const byStatus = {};
    byStatusSet.forEach((r) => { byStatus[r.bucket] = r.n; });
    const byWorked = { yes: 0, no: 0 };
    byWorkedSet.forEach((r) => { byWorked[r.bucket] = r.n; });

    res.json({
      data: rows,
      total: totalSet[0].total,
      page: pageNum,
      counts: { bySource, byCategory, byAssigned, byStatus, byWorked, unassigned: byAssigned.no },
    });
  } catch (err) {
    console.error('externalLeads.list error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.designations = async (req, res) => {
  try {
    const pool = await poolPromise;
    const request = pool.request();
    const filters = [
      'l.PUSHED_BATCH_CODE IS NULL',
      "l.DESIGNATION IS NOT NULL AND LTRIM(RTRIM(l.DESIGNATION)) <> ''",
    ];
    if (req.leadCollection === 'fintech') filters.push(`l.SOURCE_NAME IN ${FINTECH_SOURCES}`);
    scopeToMember(req, request, filters);
    filterEvent(req, request, filters);

    const result = await request.query(`
      SELECT LTRIM(RTRIM(l.DESIGNATION)) AS DESIGNATION, COUNT(*) AS n
      FROM ${T} l
      WHERE ${filters.join(' AND ')}
      GROUP BY LTRIM(RTRIM(l.DESIGNATION))
      ORDER BY n DESC
    `);
    res.json(result.recordset);
  } catch (err) {
    console.error('externalLeads.designations error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.assign = async (req, res) => {
  try {
    const { ids, userCode } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No leads selected' });
    }
    if (!userCode) return res.status(400).json({ error: 'Assignee is required' });

    const pool = await poolPromise;
    const request = pool.request();

    // Level 5/6 are the working team; a head (1/2) isn't normally assignable, but
    // can always assign to themselves.
    const member = await pool.request()
      .input('uc', sql.VarChar(100), String(userCode))
      .input('me', sql.VarChar(100), req.user?.user_code || '')
      .query(`SELECT USER_CODE FROM ${USER} WHERE USER_CODE = @uc AND ACTIVE = 1 AND ((ACCESS_LEVEL IN (5, 6) OR ',' + REPLACE(ISNULL(ACCESS_LEVELS, ''), ' ', '') + ',' LIKE '%,5,%' OR ',' + REPLACE(ISNULL(ACCESS_LEVELS, ''), ' ', '') + ',' LIKE '%,6,%') OR USER_CODE = @me)`);
    if (!member.recordset.length) {
      return res.status(400).json({ error: 'Assignee is not an active visitor team member' });
    }

    request.input('assignedTo', sql.VarChar(100), String(userCode));

    const safeIds = ids.map((id) => parseInt(id, 10)).filter((n) => Number.isInteger(n));
    if (safeIds.length === 0) return res.status(400).json({ error: 'Invalid lead IDs' });
    const idParams = safeIds.map((id, i) => { request.input(`lid_${i}`, sql.BigInt, id); return `@lid_${i}`; });

    const result = await request.query(`
      UPDATE ${T}
      SET ASSIGNED_TO_USER_CODE = @assignedTo,
          ASSIGNED_DATE         = GETDATE(),
          UPDATED_DATE          = GETDATE()
      WHERE LEAD_ID IN (${idParams.join(',')})
        AND PUSHED_BATCH_CODE IS NULL
        ${req.leadCollection === 'fintech' ? `AND SOURCE_NAME IN ${FINTECH_SOURCES}` : ''};

      SELECT @@ROWCOUNT AS updated;
    `);

    res.json({ success: true, updated: result.recordset[0].updated });
  } catch (err) {
    console.error('externalLeads.assign error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.reclassify = async (req, res) => {
  try {
    const { id } = req.params;
    const { category } = req.body;
    if (![...CATEGORIES, INVALID_CATEGORY].includes(category)) {
      return res.status(400).json({ error: 'Invalid category' });
    }
    const leadId = parseInt(id, 10);
    if (!Number.isInteger(leadId)) return res.status(400).json({ error: 'Invalid lead ID' });

    const userCode = req.user?.user_code || 'SYSTEM';
    const userName = req.user?.username || '';

    const pool = await poolPromise;
    const result = await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .input('category', sql.VarChar(20), category)
      .input('userCode', sql.VarChar(100), userCode)
      .input('userName', sql.NVarChar(200), userName)
      .query(`
        DECLARE @oldCategory VARCHAR(20) = (SELECT CATEGORY FROM ${T} WHERE LEAD_ID = @leadId);

        UPDATE ${T}
        SET CATEGORY = @category, UPDATED_DATE = GETDATE()
        WHERE LEAD_ID = @leadId;

        DECLARE @updated INT = @@ROWCOUNT;

        -- Reclassify history rides on the same activity log the timeline already shows,
        -- so "who changed this to what, and when" is visible right where agents already look.
        IF @updated > 0 AND ISNULL(@oldCategory, '') <> @category
        BEGIN
          INSERT INTO ${LEAD_LOG} (LOG_ID, LEAD_ID, ACTION_TYPE, REMARKS, USER_CODE, USER_NAME, CREATED_DATE)
          VALUES (
            CONVERT(VARCHAR(36), NEWID()), @leadId, 'RECLASSIFY',
            'Reclassified from ' + ISNULL(NULLIF(@oldCategory, ''), '(none)') + ' to ' + @category,
            @userCode, @userName, GETDATE()
          );
        END

        SELECT @updated AS updated, @oldCategory AS oldCategory;
      `);

    if (!result.recordset[0].updated) return res.status(404).json({ error: 'Lead not found' });
    res.json({ success: true, oldCategory: result.recordset[0].oldCategory, newCategory: category });
  } catch (err) {
    console.error('externalLeads.reclassify error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.setConfirmation = async (req, res) => {
  const status = req.body?.status;
  if (!['CONFIRMED', 'NOT_CONFIRMED'].includes(status)) return res.status(400).json({ error: 'Invalid confirmation status' });
  try {
    const pool = await poolPromise;
    if (!(await hasConfirmationColumn(pool))) return res.status(500).json({ error: 'Confirmation is not set up. Run sql/email_templates.sql.' });
    const r = await pool.request()
      .input('leadId', sql.BigInt, Number(req.params.id))
      .input('status', sql.VarChar(20), status)
      .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
      .input('userName', sql.NVarChar(200), req.user?.username || '')
      .query(`
        DECLARE @old VARCHAR(20) = (SELECT CONFIRMATION_STATUS FROM ${T} WHERE LEAD_ID = @leadId AND CATEGORY = 'BUYER' AND PUSHED_BATCH_CODE IS NULL);
        UPDATE ${T} SET CONFIRMATION_STATUS = @status, UPDATED_DATE = GETDATE()
        WHERE LEAD_ID = @leadId AND CATEGORY = 'BUYER' AND PUSHED_BATCH_CODE IS NULL;
        DECLARE @updated INT = @@ROWCOUNT;
        IF @updated > 0 AND ISNULL(@old, '') <> @status
          INSERT INTO ${LEAD_LOG} (LOG_ID, LEAD_ID, ACTION_TYPE, REMARKS, USER_CODE, USER_NAME, CREATED_DATE)
          VALUES (CONVERT(VARCHAR(36), NEWID()), @leadId, 'CONFIRMATION',
            'Buyer marked ' + CASE WHEN @status = 'CONFIRMED' THEN 'Confirmed' ELSE 'Not Confirmed' END,
            @userCode, @userName, GETDATE());
        SELECT @updated AS updated;`);
    if (!r.recordset[0].updated) return res.status(404).json({ error: 'Buyer lead not found' });
    res.json({ success: true, status });
  } catch (err) {
    console.error('externalLeads.setConfirmation error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.addLeadLog = async (req, res) => {
  try {
    const { id } = req.params;
    const { actionType, nextFollowup, remarks, newStatus, callId, callStatus, callDuration } = req.body;
    const leadId = parseInt(id, 10);
    if (!Number.isInteger(leadId)) return res.status(400).json({ error: 'Invalid lead ID' });

    const userCode = req.user?.user_code || 'SYSTEM';
    const userName = req.user?.username || '';
    const pool = await poolPromise;
    const request = pool.request();

    request.input('leadId', sql.BigInt, leadId);
    request.input('actionType', sql.VarChar(30), actionType || null);
    request.input('nextFU', sql.DateTime, nextFollowup || null);
    request.input('remarks', sql.NVarChar(1000), remarks || null);
    request.input('userCode', sql.VarChar(100), userCode);
    request.input('userName', sql.NVarChar(200), userName);
    request.input('newStatus', sql.VarChar(30), newStatus || null);
    request.input('callId', sql.VarChar(100), callId || null);
    request.input('callStatus', sql.VarChar(30), callStatus || null);
    request.input('callDuration', sql.Int, Number.isInteger(callDuration) ? callDuration : null);

    if (nextFollowup) {
      const fuDate = new Date(nextFollowup);
      if (Number.isNaN(fuDate.getTime()) || fuDate <= new Date()) {
        return res.status(400).json({ error: 'Follow-up must be a future date and time.' });
      }
      const cnt = await pool.request()
        .input('leadId', sql.BigInt, leadId)
        .query(`
          SELECT COUNT(*) AS n FROM ${LEAD_LOG}
          WHERE LEAD_ID = @leadId AND NEXT_FOLLOWUP >= CAST(GETDATE() AS DATE);
        `);
      if ((cnt.recordset[0]?.n || 0) >= 5) {
        return res.status(400).json({ error: 'This lead already has 5 pending follow-ups.' });
      }
    }

    const result = await request.query(`
      INSERT INTO ${LEAD_LOG}
        (LOG_ID, LEAD_ID, ACTION_TYPE, STATUS, NEXT_FOLLOWUP, REMARKS, USER_CODE, USER_NAME, CREATED_DATE, CALL_ID, CALL_STATUS, CALL_DURATION)
      VALUES
        (CONVERT(VARCHAR(36), NEWID()), @leadId, @actionType, @newStatus, @nextFU, @remarks, @userCode, @userName, GETDATE(), @callId, @callStatus, @callDuration);

      UPDATE ${T} SET UPDATED_DATE = GETDATE() WHERE LEAD_ID = @leadId;

      SELECT
        l.LEAD_ID, l.ASSIGNED_TO_USER_CODE,
        @newStatus AS CURRENT_STATUS, @remarks AS LAST_REMARK, GETDATE() AS LAST_ACTIVITY_DATE,
        @nextFU AS NEXT_FOLLOWUP
      FROM ${T} l WHERE l.LEAD_ID = @leadId;
    `);

    const rows = result.recordsets[result.recordsets.length - 1];
    res.json({ success: true, lead: rows[0] });
  } catch (err) {
    console.error('externalLeads.addLeadLog error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.editRemark = async (req, res) => {
  try {
    const { id } = req.params;
    const { remarks } = req.body;
    const leadId = parseInt(id, 10);
    if (!Number.isInteger(leadId)) return res.status(400).json({ error: 'Invalid lead ID' });
    if (typeof remarks !== 'string' || !remarks.trim()) {
      return res.status(400).json({ error: 'Remarks cannot be empty' });
    }

    const pool = await poolPromise;
    const result = await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .input('remarks', sql.NVarChar(1000), remarks.trim())
      .query(`
        UPDATE TOP (1) ${LEAD_LOG}
        SET REMARKS = @remarks
        WHERE LOG_ID = (
          SELECT TOP 1 LOG_ID FROM ${LEAD_LOG} WHERE LEAD_ID = @leadId ORDER BY CREATED_DATE DESC
        );

        DECLARE @updated INT = @@ROWCOUNT;
        IF @updated > 0 UPDATE ${T} SET UPDATED_DATE = GETDATE() WHERE LEAD_ID = @leadId;

        SELECT @updated AS updated;
      `);

    if (!result.recordset[0].updated) return res.status(404).json({ error: 'No remark to edit for this lead' });
    res.json({ success: true, leadId, remarks: remarks.trim() });
  } catch (err) {
    console.error('externalLeads.editRemark error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.getLeadLogs = async (req, res) => {
  try {
    const { id } = req.params;
    const leadId = parseInt(id, 10);
    if (!Number.isInteger(leadId)) return res.status(400).json({ error: 'Invalid lead ID' });

    const pool = await poolPromise;
    const result = await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .query(`
        SELECT l.*,
          l.USER_CODE AS DONE_BY,
          l.USER_NAME AS DONE_BY_NAME
        FROM ${LEAD_LOG} l
        WHERE l.LEAD_ID = @leadId
        ORDER BY l.CREATED_DATE DESC;
      `);
    res.json(result.recordset);
  } catch (err) {
    console.error('externalLeads.getLeadLogs error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.details = async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('leadId', sql.BigInt, Number(req.params.id))
      .query(`SELECT SOURCE_NAME, NAME, COMPANY, EMAIL, MOBILE, CITY, STATE, COUNTRY, WEBSITE, EVENT_NAME, REGISTERED_DATE, RAW_JSON
        FROM ${T} WHERE LEAD_ID = @leadId AND PUSHED_BATCH_CODE IS NULL`);
    const row = r.recordset[0];
    if (!row) return res.status(404).json({ error: 'Lead not found' });
    let raw = null;
    try { raw = row.RAW_JSON ? JSON.parse(row.RAW_JSON) : null; } catch { /* leave null */ }
    delete row.RAW_JSON;
    res.json({ lead: row, raw });
  } catch (err) {
    console.error('externalLeads.details error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Active email templates (source-specific ones only for that source); the dialog filters by chosen lead type.
exports.emailTemplates = async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('leadId', sql.BigInt, Number(req.params.id))
      .input('code', sql.VarChar(100), req.user?.user_code || '')
      .query(`SELECT t.TEMPLATE_ID, t.NAME, t.SUBJECT, t.BODY, t.CATEGORY
        FROM dbo.VISITOR_EMAIL_TEMPLATE t
        JOIN ${T} l ON l.LEAD_ID = @leadId
        WHERE t.IS_ACTIVE = 1 AND (t.SOURCE_NAME IS NULL OR t.SOURCE_NAME = l.SOURCE_NAME)
        ORDER BY t.NAME;
        SELECT SMTP_USER FROM ${USER} WHERE USER_CODE = @code;`);
    res.json({ templates: r.recordsets[0], from: r.recordsets[1][0]?.SMTP_USER || null });
  } catch (err) {
    console.error('externalLeads.emailTemplates error:', err);
    res.status(500).json({ error: 'Email templates are not set up. Run sql/email_templates.sql.' });
  }
};

// Every email attempt for a lead, newest first.
exports.leadEmails = async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('leadId', sql.BigInt, Number(req.params.id))
      .query(`SELECT EMAIL_ID, FROM_EMAIL, TO_EMAIL, SUBJECT, BODY, STATUS, ERROR_MESSAGE, SENT_BY_NAME, SENT_DATE
        FROM dbo.VISITOR_EXTERNAL_LEAD_EMAIL WHERE LEAD_ID = @leadId ORDER BY SENT_DATE DESC, EMAIL_ID DESC`);
    res.json(r.recordset);
  } catch (err) {
    console.error('externalLeads.leadEmails error:', err);
    res.status(500).json({ error: 'Email history is not set up. Run sql/email_templates.sql.' });
  }
};

async function recordEmail(pool, req, leadId, data) {
  try {
    await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .input('templateId', sql.Int, Number.isInteger(Number(req.body?.templateId)) ? Number(req.body.templateId) : null)
      .input('from', sql.VarChar(200), data.from || null)
      .input('to', sql.VarChar(200), data.to)
      .input('subject', sql.NVarChar(300), data.subject)
      .input('body', sql.NVarChar(sql.MAX), data.body)
      .input('status', sql.VarChar(10), data.status)
      .input('error', sql.NVarChar(500), data.error ? String(data.error).slice(0, 500) : null)
      .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
      .input('userName', sql.NVarChar(200), req.user?.username || '')
      .query(`INSERT INTO dbo.VISITOR_EXTERNAL_LEAD_EMAIL
        (LEAD_ID, TEMPLATE_ID, FROM_EMAIL, TO_EMAIL, SUBJECT, BODY, STATUS, ERROR_MESSAGE, SENT_BY_USER_CODE, SENT_BY_NAME)
        VALUES (@leadId, @templateId, @from, @to, @subject, @body, @status, @error, @userCode, @userName)`);
    return true;
  } catch (err) {
    console.error('externalLeads.recordEmail error (email history not saved):', err.message);
    return false;
  }
}

const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ALLOWED_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'br', 'p', 'div', 'span', 'ul', 'ol', 'li', 'a']);
const sanitizeEmailHtml = (html) => String(html)
  .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi, (m, slash, tag, attrs) => {
    tag = tag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return '';
    if (slash) return `</${tag}>`;
    if (tag === 'a') {
      const href = (attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || []).slice(1).find((v) => v !== undefined);
      const clean = String(href || '').replace(/&amp;/g, '&').trim();
      return /^(https?:\/\/|mailto:)/i.test(clean) ? `<a href="${escapeHtml(clean).replace(/"/g, '&quot;')}">` : '<a>';
    }
    return `<${tag}>`;
  });
const htmlToText = (html) => html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n')
  .replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
const looksLikeHtml = (t) => /<\/?(p|div|br|b|i|u|strong|em|ul|ol|li|a)\b/i.test(t);

// Sends the edited template to the lead's email using the signed-in user's own SMTP settings.
exports.sendLeadEmail = async (req, res) => {
  const leadId = Number(req.params.id);
  const subject = String(req.body?.subject || '').trim().slice(0, 300);
  const rawBody = String(req.body?.body || '').trim();
  const isHtml = looksLikeHtml(rawBody);
  const body = isHtml ? sanitizeEmailHtml(rawBody) : rawBody;
  const bodyText = isHtml ? htmlToText(body) : body;
  const bodyHtml = isHtml ? body : escapeHtml(body).replace(/\r?\n/g, '<br>');
  if (!subject || !bodyText) return res.status(400).json({ error: 'Subject and message are required.' });
  if (body.length > 20000) return res.status(400).json({ error: 'Message is too long.' });
  try {
    const pool = await poolPromise;
    const lead = (await pool.request().input('leadId', sql.BigInt, leadId)
      .query(`SELECT EMAIL FROM ${T} WHERE LEAD_ID = @leadId AND PUSHED_BATCH_CODE IS NULL`)).recordset[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const toP = parseAddresses(req.body?.to ?? lead.EMAIL, 1);
    if (toP.error || !toP.list.length) return res.status(400).json({ error: toP.error || 'A valid recipient email address is required.' });
    const ccP = parseAddresses(req.body?.cc);
    if (ccP.error) return res.status(400).json({ error: ccP.error });
    const to = toP.list[0];

    const u = (await pool.request().input('code', sql.VarChar(100), req.user?.user_code)
      .query(`SELECT USERNAME, SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS FROM ${USER} WHERE USER_CODE = @code`)).recordset[0];
    if (!u?.SMTP_HOST || !u.SMTP_USER || !u.SMTP_PASS) {
      return res.status(400).json({ error: 'Your email (SMTP) settings are not configured. Ask an admin to set them.' });
    }
    const port = Number(u.SMTP_PORT) || 587;
    const transporter = nodemailer.createTransport({
      host: u.SMTP_HOST, port, secure: u.SMTP_SECURE === null || u.SMTP_SECURE === undefined ? port === 465 : !!u.SMTP_SECURE,
      auth: { user: u.SMTP_USER, pass: u.SMTP_PASS },
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    });
    try {
      await transporter.sendMail({
        from: `"${String(u.USERNAME || '').replace(/["\r\n]/g, '')}" <${u.SMTP_USER}>`,
        to: [to, ...String(process.env.EMAIL_TEST_EXTRA_TO || '').split(',').map((s) => s.trim()).filter(Boolean)], cc: ccP.list.length ? ccP.list : undefined, subject, text: bodyText, html: bodyHtml,
      });
    } catch (mailErr) {
      console.error('externalLeads.sendLeadEmail smtp error:', mailErr.message);
      await recordEmail(pool, req, leadId, { from: u.SMTP_USER, to, subject, body, status: 'FAILED', error: mailErr.message });
      return res.status(502).json({ error: 'Email could not be sent. Check your SMTP settings.' });
    }

    await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .input('remarks', sql.NVarChar(1000), `Email sent to ${to}${ccP.list.length ? ` (cc ${ccP.list.join(', ')})` : ''} — Subject: ${subject}`.slice(0, 1000))
      .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
      .input('userName', sql.NVarChar(200), req.user?.username || '')
      .query(`INSERT INTO ${LEAD_LOG} (LOG_ID, LEAD_ID, ACTION_TYPE, STATUS, REMARKS, USER_CODE, USER_NAME, CREATED_DATE)
        VALUES (CONVERT(VARCHAR(36), NEWID()), @leadId, 'EMAIL', NULL, @remarks, @userCode, @userName, GETDATE());
        UPDATE ${T} SET UPDATED_DATE = GETDATE() WHERE LEAD_ID = @leadId;`);
    const tracked = await recordEmail(pool, req, leadId, { from: u.SMTP_USER, to, subject, body, status: 'SENT' });
    res.json({ success: true, tracked });
  } catch (err) {
    console.error('externalLeads.sendLeadEmail error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.requireLeadAccess = async (req, res, next) => {
  const leadId = Number(req.params.id);
  if (!Number.isSafeInteger(leadId) || leadId <= 0) return res.status(400).json({ error: 'Invalid lead ID' });
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('leadId', sql.BigInt, leadId)
      .query(`SELECT ASSIGNED_TO_USER_CODE FROM ${T} WHERE LEAD_ID = @leadId AND PUSHED_BATCH_CODE IS NULL
        ${req.leadCollection === 'fintech' ? `AND SOURCE_NAME IN ${FINTECH_SOURCES}` : ''}`);
    const lead = result.recordset[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!hasAccessLevel(req.user, HEAD_LEVELS) && lead.ASSIGNED_TO_USER_CODE !== req.user?.user_code) {
      return res.status(403).json({ error: 'This lead is not assigned to you' });
    }
    next();
  } catch (err) {
    console.error('externalLeads.requireLeadAccess error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

function filterEvent(req, request, filters) {
  if (!req.query.eventId || req.leadCollection === 'fintech') return;
  request.input('eventId', sql.VarChar(100), String(req.query.eventId));
  filters.push('l.EVENT_ID = @eventId');
  if (String(req.query.eventId).toLowerCase() === FINTECH_EVENT_ID.toLowerCase()) {
    filters.push("l.SOURCE_NAME <> 'POST_SHOW_SALES'");
  }
}

exports.events = async (req, res) => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().query(`
      SELECT EVENT_ID, EVENT_NAME, EDITION_YEAR
      FROM dbo.VISITOR_EVENT_LIST
      WHERE ACTIVE = 1
      ORDER BY EDITION_YEAR DESC, EVENT_NAME, EVENT_ID
    `);
    res.json(result.recordset);
  } catch (err) {
    console.error('externalLeads.events error:', err.message);
    res.status(500).json({ error: 'Unable to load active integration events' });
  }
};

// "a@x.com, b@y.com" -> { list } or { error } when any address is invalid.
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const parseAddresses = (raw, max = 10) => {
  const list = String(raw || '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  if (list.length > max) return { error: 'Too many email addresses.' };
  const bad = list.find((a) => !EMAIL_RE.test(a));
  return bad ? { error: `Invalid email address: ${bad}` } : { list };
};

const splitPhone = (raw) => {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) { d = d.slice(1); } else if (d.startsWith('00')) { d = d.slice(2); } else if (d.length === 10) { d = `91${d}`; } else if (d.length === 11 && d.startsWith('0')) { d = `91${d.slice(1)}`; }
  d = d.replace(/\D/g, '');
  if (d.length < 11 || d.length > 15) return null;
  const cc = d.startsWith('91') ? '91' : d.slice(0, d.length - 10);
  return { countryCode: `+${cc}`, phoneNumber: d.slice(cc.length) };
};

const WA_CONFIG = require('../config/whatsappTemplates');
const isSelectableWaTemplate = (t) => String(t.approval_status).toUpperCase() === 'APPROVED'
  && WA_CONFIG.prefixes.some((p) => String(t.name).toLowerCase().startsWith(p));
const leadFirstName = (name) => String(name || '').replace(/^(mr|mrs|ms|dr|prof)\.?\s+/i, '').trim().split(/\s+/)[0] || 'there';

// Approved templates are read live from Interakt (cached 5 min) so the preview always matches what is sent.
let waCache = { at: 0, list: null };
const fetchInteraktTemplates = async () => {
  if (waCache.list && Date.now() - waCache.at < 5 * 60 * 1000) return waCache.list;
  const list = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const r = await fetch(`https://api.interakt.ai/v1/public/track/organization/templates?offset=${offset}&limit=100`, {
      headers: { Authorization: `Basic ${process.env.INTERAKT_API_KEY}` }, signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`Interakt templates HTTP ${r.status}`);
    const j = await r.json();
    list.push(...(j.results?.templates || []));
    if (!j.has_next) break;
  }
  waCache = { at: Date.now(), list };
  return list;
};
const hasVariables = (t) => String(t.variable_present || '').toLowerCase() !== 'no';

// Lists the selectable WhatsApp templates (real content from Interakt) for this lead.
exports.whatsappPreview = async (req, res) => {
  try {
    const pool = await poolPromise;
    const lead = (await pool.request().input('leadId', sql.BigInt, Number(req.params.id))
      .query(`SELECT NAME, MOBILE FROM ${T} WHERE LEAD_ID = @leadId AND PUSHED_BATCH_CODE IS NULL`)).recordset[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const phone = splitPhone(lead.MOBILE);
    const first = leadFirstName(lead.NAME);
    let remote = [];
    try { remote = await fetchInteraktTemplates(); } catch (e) { console.error('externalLeads.whatsappPreview interakt error:', e.message); }
    const templates = remote.filter(isSelectableWaTemplate).sort((x, y) => String(x.name).localeCompare(String(y.name))).map((r) => {
      let buttons = [];
      try { buttons = JSON.parse(r.buttons || '[]').map((b) => ({ type: b.type, text: b.text })); } catch (_) { /* ignore */ }
      return {
        name: r.name, label: String(r.display_name || r.name).replace(/_/g, ' ').replace(/(^|\s)(\S)/g, (m, sp, c) => sp + c.toUpperCase()), available: true,
        header_image: r.header_format === 'IMAGE' ? r.header_handle_file_url : null,
        text: String(r.body || '').replace(/\{\{\s*1\s*\}\}/g, first),
        footer: r.footer || null, buttons,
      };
    });
    res.json({ to: phone ? `${phone.countryCode} ${phone.phoneNumber}` : null, templates });
  } catch (err) {
    console.error('externalLeads.whatsappPreview error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.sendLeadWhatsapp = async (req, res) => {
  const leadId = Number(req.params.id);
  const apiKey = process.env.INTERAKT_API_KEY;
  const templateName = String(req.body?.template || '').trim();
  if (!apiKey) return res.status(500).json({ error: 'WhatsApp (Interakt) is not configured. Set INTERAKT_API_KEY.' });
  if (!templateName) return res.status(400).json({ error: 'Select a WhatsApp template.' });
  try {
    const pool = await poolPromise;
    const lead = (await pool.request().input('leadId', sql.BigInt, leadId)
      .query(`SELECT NAME, MOBILE FROM ${T} WHERE LEAD_ID = @leadId AND PUSHED_BATCH_CODE IS NULL`)).recordset[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const phone = splitPhone(lead.MOBILE);
    if (!phone) return res.status(400).json({ error: 'This lead has no valid mobile number.' });
    const firstName = String(lead.NAME || '').replace(/^(mr|mrs|ms|dr|prof)\.?\s+/i, '').trim().split(/\s+/)[0] || 'there';


    let tpl;
    try { tpl = (await fetchInteraktTemplates()).find((x) => x.name === templateName && isSelectableWaTemplate(x)); }
    catch (e) { console.error('externalLeads.sendLeadWhatsapp interakt templates error:', e.message); return res.status(502).json({ error: 'Could not reach Interakt.' }); }
    if (!tpl) return res.status(400).json({ error: 'This template is not approved in Interakt yet.' });
    const template = { name: templateName, languageCode: tpl.language || process.env.INTERAKT_TEMPLATE_LANG || 'en' };
    if (tpl.header_format === 'IMAGE' && tpl.header_handle_file_url) template.headerValues = [tpl.header_handle_file_url];
    if (hasVariables(tpl)) template.bodyValues = [firstName];
    const resp = await fetch('https://api.interakt.ai/v1/public/message/', {
      method: 'POST',
      headers: { Authorization: `Basic ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...phone, type: 'Template',
        template,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.result === false) {
      console.error('externalLeads.sendLeadWhatsapp interakt error:', resp.status, data?.message);
      return res.status(502).json({ error: data?.message || 'WhatsApp message could not be sent.' });
    }
    try {
      await pool.request()
        .input('leadId', sql.BigInt, leadId)
        .input('remarks', sql.NVarChar(1000), `WhatsApp (${templateName}) sent to ${phone.countryCode}${phone.phoneNumber}`)
        .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
        .input('userName', sql.NVarChar(200), req.user?.username || '')
        .query(`INSERT INTO ${LEAD_LOG} (LOG_ID, LEAD_ID, ACTION_TYPE, STATUS, REMARKS, USER_CODE, USER_NAME, CREATED_DATE)
          VALUES (CONVERT(VARCHAR(36), NEWID()), @leadId, 'WHATSAPP', NULL, @remarks, @userCode, @userName, GETDATE());
          UPDATE ${T} SET UPDATED_DATE = GETDATE() WHERE LEAD_ID = @leadId;`);
    } catch (logErr) { console.error('externalLeads.sendLeadWhatsapp log error:', logErr.message); }
    res.json({ success: true });
  } catch (err) {
    console.error('externalLeads.sendLeadWhatsapp error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Shared with contactCommsController (email / WhatsApp for batch contacts).
exports.comms = {
  escapeHtml, sanitizeEmailHtml, htmlToText, looksLikeHtml,
  parseAddresses, splitPhone, leadFirstName, fetchInteraktTemplates, isSelectableWaTemplate, hasVariables,
};
