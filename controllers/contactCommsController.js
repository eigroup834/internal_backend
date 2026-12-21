// Email + WhatsApp for batch (internal) contacts. Mirrors the external-lead handlers in
// externalLeadController.js; activity is logged to VISITOR_CONTACT_LOG.
const nodemailer = require('nodemailer');
const { hasAccessLevel } = require('../utils/accessLevels');
const { poolPromise, sql } = require('../db');
const { TABLES } = require('../helper');
const { comms } = require('./externalLeadController');
const {
  escapeHtml, sanitizeEmailHtml, htmlToText, looksLikeHtml,
  parseAddresses, splitPhone, leadFirstName, fetchInteraktTemplates, isSelectableWaTemplate, hasVariables,
} = comms;

const HEAD_LEVELS = [2, 5];
const BC = `dbo.[${TABLES.VISITOR_BATCH_CONTACT}]`;
const LOG = `dbo.[${TABLES.VISITOR_CONTACT_LOG}]`;
const USER = `dbo.[${TABLES.USER}]`;
const EMAIL_LOG = 'dbo.[VISITOR_CONTACT_EMAIL]';

const CONTACT_SELECT = `
  SELECT c.ASSIGNED_TO_USER_CODE,
    LTRIM(RTRIM(ISNULL(CP.PREFIX,'') + ' ' + ISNULL(CP.FNAME,'') + ' ' + ISNULL(CP.LNAME,''))) AS NAME,
    CASE WHEN CM.ACTIVE = 0 THEN NULL WHEN ISJSON(CP.MOBILE)=1 THEN JSON_VALUE(CP.MOBILE,'$[0].number') ELSE NULL END AS MOBILE,
    CASE WHEN CM.ACTIVE = 0 THEN NULL WHEN ISJSON(CP.MOBILE)=1 THEN CP.MOBILE ELSE NULL END AS MOBILE_JSON,
    CASE WHEN CM.ACTIVE = 0 THEN NULL WHEN ISJSON(CP.PERSON_EMAIL)=1 THEN JSON_VALUE(CP.PERSON_EMAIL,'$[0]') ELSE NULL END AS EMAIL
  FROM ${BC} c
  LEFT JOIN dbo.[${TABLES.COMP_PERSON}]    CP ON CP.PERSON_CODE  = c.PERSON_CODE
  LEFT JOIN dbo.[${TABLES.COMP_MASTER}]    CM ON CM.COMPANY_CODE = c.COMPANY_CODE
  WHERE c.CONTACT_CODE = @contactId`;

async function loadContact(pool, contactId) {
  return (await pool.request().input('contactId', sql.VarChar(100), contactId).query(CONTACT_SELECT)).recordset[0];
}

function contactNumbers(contact) {
  let arr = [];
  try { arr = JSON.parse(contact.MOBILE_JSON || '[]'); } catch (_) { /* ignore */ }
  const raw = [contact.MOBILE, ...(Array.isArray(arr) ? arr.map((m) => (m && typeof m === 'object' ? m.number : m)) : [])];
  const seen = new Set();
  const out = [];
  raw.forEach((r) => {
    const phone = splitPhone(r);
    if (!phone) return;
    const key = phone.countryCode + phone.phoneNumber;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ phone, display: `${phone.countryCode} ${phone.phoneNumber}` });
  });
  return out.map((n, i) => ({ ...n, label: i === 0 ? 'Primary' : `Alternate${out.length > 2 ? ` ${i}` : ''}` }));
}

exports.requireContactAccess = async (req, res, next) => {
  try {
    const pool = await poolPromise;
    const contact = await loadContact(pool, req.params.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    if (!hasAccessLevel(req.user, HEAD_LEVELS) && contact.ASSIGNED_TO_USER_CODE !== req.user?.user_code) {
      return res.status(403).json({ error: 'This contact is not assigned to you' });
    }
    req.contact = contact;
    next();
  } catch (err) {
    console.error('contactComms.requireContactAccess error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

let emailLogReady = null;
const ensureEmailLog = (pool) => emailLogReady || (emailLogReady = pool.request().query(`
  IF OBJECT_ID('dbo.VISITOR_CONTACT_EMAIL', 'U') IS NULL
    CREATE TABLE dbo.VISITOR_CONTACT_EMAIL (
      EMAIL_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
      CONTACT_CODE VARCHAR(100) NOT NULL,
      TEMPLATE_ID INT NULL,
      FROM_EMAIL VARCHAR(200) NULL,
      TO_EMAIL VARCHAR(200) NOT NULL,
      SUBJECT NVARCHAR(300) NOT NULL,
      BODY NVARCHAR(MAX) NOT NULL,
      STATUS VARCHAR(10) NOT NULL,
      ERROR_MESSAGE NVARCHAR(500) NULL,
      SENT_BY_USER_CODE VARCHAR(100) NULL,
      SENT_BY_NAME NVARCHAR(200) NULL,
      SENT_DATE DATETIME NOT NULL DEFAULT GETDATE()
    );`).catch((e) => { emailLogReady = null; throw e; }));

async function recordEmail(pool, req, contactId, data) {
  try {
    await ensureEmailLog(pool);
    await pool.request()
      .input('contactId', sql.VarChar(100), contactId)
      .input('templateId', sql.Int, Number.isInteger(Number(req.body?.templateId)) ? Number(req.body.templateId) : null)
      .input('from', sql.VarChar(200), data.from || null)
      .input('to', sql.VarChar(200), data.to)
      .input('subject', sql.NVarChar(300), data.subject)
      .input('body', sql.NVarChar(sql.MAX), data.body)
      .input('status', sql.VarChar(10), data.status)
      .input('error', sql.NVarChar(500), data.error ? String(data.error).slice(0, 500) : null)
      .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
      .input('userName', sql.NVarChar(200), req.user?.username || '')
      .query(`INSERT INTO ${EMAIL_LOG}
        (CONTACT_CODE, TEMPLATE_ID, FROM_EMAIL, TO_EMAIL, SUBJECT, BODY, STATUS, ERROR_MESSAGE, SENT_BY_USER_CODE, SENT_BY_NAME)
        VALUES (@contactId, @templateId, @from, @to, @subject, @body, @status, @error, @userCode, @userName)`);
    return true;
  } catch (err) {
    console.error('contactComms.recordEmail error (email history not saved):', err.message);
    return false;
  }
}

async function logActivity(pool, req, contactId, actionType, remarks) {
  await pool.request()
    .input('contactId', sql.VarChar(100), contactId)
    .input('actionType', sql.VarChar(100), actionType)
    .input('remarks', sql.NVarChar(1000), remarks.slice(0, 1000))
    .input('userCode', sql.VarChar(100), req.user?.user_code || 'SYSTEM')
    .input('userName', sql.NVarChar(200), req.user?.username || '')
    .query(`INSERT INTO ${LOG} (LOG_ID, CONTACT_CODE, ACTION_TYPE, STATUS, REMARKS, USER_CODE, USER_NAME, CREATED_DATE)
      VALUES (CONVERT(VARCHAR(36), NEWID()), @contactId, @actionType, NULL, @remarks, @userCode, @userName, GETDATE())`);
}

// Only generic templates (no lead source) apply to batch contacts.
exports.emailTemplates = async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('code', sql.VarChar(100), req.user?.user_code || '')
      .query(`SELECT TEMPLATE_ID, NAME, SUBJECT, BODY, CATEGORY
        FROM dbo.VISITOR_EMAIL_TEMPLATE WHERE IS_ACTIVE = 1 AND SOURCE_NAME IS NULL ORDER BY NAME;
        SELECT SMTP_USER FROM ${USER} WHERE USER_CODE = @code;`);
    res.json({ templates: r.recordsets[0], from: r.recordsets[1][0]?.SMTP_USER || null });
  } catch (err) {
    console.error('contactComms.emailTemplates error:', err);
    res.status(500).json({ error: 'Email templates are not set up. Run sql/email_templates.sql.' });
  }
};

exports.contactEmails = async (req, res) => {
  try {
    const pool = await poolPromise;
    await ensureEmailLog(pool);
    const r = await pool.request().input('contactId', sql.VarChar(100), req.params.contactId)
      .query(`SELECT EMAIL_ID, FROM_EMAIL, TO_EMAIL, SUBJECT, BODY, STATUS, ERROR_MESSAGE, SENT_BY_NAME, SENT_DATE
        FROM ${EMAIL_LOG} WHERE CONTACT_CODE = @contactId ORDER BY SENT_DATE DESC, EMAIL_ID DESC`);
    res.json(r.recordset);
  } catch (err) {
    console.error('contactComms.contactEmails error:', err);
    res.status(500).json({ error: 'Email history is unavailable.' });
  }
};

exports.sendContactEmail = async (req, res) => {
  const contactId = req.params.contactId;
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
    const toP = parseAddresses(req.body?.to ?? req.contact.EMAIL, 1);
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
      console.error('contactComms.sendContactEmail smtp error:', mailErr.message);
      await recordEmail(pool, req, contactId, { from: u.SMTP_USER, to, subject, body, status: 'FAILED', error: mailErr.message });
      return res.status(502).json({ error: 'Email could not be sent. Check your SMTP settings.' });
    }
    await logActivity(pool, req, contactId, 'EMAIL', `Email sent to ${to}${ccP.list.length ? ` (cc ${ccP.list.join(', ')})` : ''} — Subject: ${subject}`);
    const tracked = await recordEmail(pool, req, contactId, { from: u.SMTP_USER, to, subject, body, status: 'SENT' });
    res.json({ success: true, tracked });
  } catch (err) {
    console.error('contactComms.sendContactEmail error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.whatsappPreview = async (req, res) => {
  try {
    const numbers = contactNumbers(req.contact);
    const phone = numbers[0]?.phone;
    const first = leadFirstName(req.contact.NAME);
    let remote = [];
    try { remote = await fetchInteraktTemplates(); } catch (e) { console.error('contactComms.whatsappPreview interakt error:', e.message); }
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
    res.json({
      to: phone ? `${phone.countryCode} ${phone.phoneNumber}` : null,
      numbers: numbers.map((n) => ({ value: n.display, label: n.label })),
      templates,
    });
  } catch (err) {
    console.error('contactComms.whatsappPreview error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.sendContactWhatsapp = async (req, res) => {
  const contactId = req.params.contactId;
  const apiKey = process.env.INTERAKT_API_KEY;
  const templateName = String(req.body?.template || '').trim();
  if (!apiKey) return res.status(500).json({ error: 'WhatsApp (Interakt) is not configured. Set INTERAKT_API_KEY.' });
  if (!templateName) return res.status(400).json({ error: 'Select a WhatsApp template.' });
  try {
    const pool = await poolPromise;
    const numbers = contactNumbers(req.contact);
    // Optional: send to a chosen saved number, or to any other valid number the user typed (alternate).
    const wanted = String(req.body?.mobile || '').trim();
    const phone = wanted
      ? (numbers.find((n) => n.display === wanted)?.phone || splitPhone(wanted))
      : numbers[0]?.phone;
    if (!phone) return res.status(400).json({ error: wanted ? 'Enter a valid mobile number (with country code if not Indian).' : 'This contact has no valid mobile number.' });
    const firstName = leadFirstName(req.contact.NAME);

    let tpl;
    try { tpl = (await fetchInteraktTemplates()).find((x) => x.name === templateName && isSelectableWaTemplate(x)); }
    catch (e) { console.error('contactComms.sendContactWhatsapp interakt templates error:', e.message); return res.status(502).json({ error: 'Could not reach Interakt.' }); }
    if (!tpl) return res.status(400).json({ error: 'This template is not approved in Interakt yet.' });
    const template = { name: templateName, languageCode: tpl.language || process.env.INTERAKT_TEMPLATE_LANG || 'en' };
    if (tpl.header_format === 'IMAGE' && tpl.header_handle_file_url) template.headerValues = [tpl.header_handle_file_url];
    if (hasVariables(tpl)) template.bodyValues = [firstName];
    const resp = await fetch('https://api.interakt.ai/v1/public/message/', {
      method: 'POST',
      headers: { Authorization: `Basic ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...phone, type: 'Template', template }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.result === false) {
      console.error('contactComms.sendContactWhatsapp interakt error:', resp.status, data?.message);
      return res.status(502).json({ error: data?.message || 'WhatsApp message could not be sent.' });
    }
    try { await logActivity(pool, req, contactId, 'WHATSAPP', `WhatsApp (${templateName}) sent to ${phone.countryCode}${phone.phoneNumber}`); }
    catch (logErr) { console.error('contactComms.sendContactWhatsapp log error:', logErr.message); }
    res.json({ success: true });
  } catch (err) {
    console.error('contactComms.sendContactWhatsapp error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};
