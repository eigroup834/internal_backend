const nodemailer = require('nodemailer');

const RECIPIENT = process.env.CRON_ALERT_EMAIL || 'meghak@eigroup.in';

const THROTTLE_MS = (parseInt(process.env.CRON_ALERT_THROTTLE_MIN, 10) || 360) * 60 * 1000;
const lastSent = new Map();

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function describe(err) {
  const message = (err && err.message) || String(err);
  const cause = err && err.cause ? (err.cause.code || err.cause.message || String(err.cause)) : null;
  return { message, cause, stack: err && err.stack };
}

/** Fire-and-forget: never throws, never blocks the job. */
function notifyCronFailure(jobName, err) {
  try {
    const { message, cause, stack } = describe(err);
    const key = `${jobName}|${message}`;
    const now = Date.now();
    if (now - (lastSent.get(key) || 0) < THROTTLE_MS) return;
    lastSent.set(key, now);

    if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
      console.warn('[CronAlert] SMTP not configured; alert not sent for', jobName);
      return;
    }

    const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' });
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    transporter.sendMail({
      from: `"EI Portal" <${process.env.SMTP_USER}>`,
      to: RECIPIENT,
      subject: `[EI Portal] Cron job failed — ${jobName}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px">
        <p><b>Job:</b> ${esc(jobName)}<br><b>Time (IST):</b> ${esc(when)}<br>
        <b>Error:</b> ${esc(message)}${cause ? `<br><b>Cause:</b> ${esc(cause)}` : ''}</p>
        ${stack ? `<pre style="background:#f5f5f5;padding:8px;font-size:12px;white-space:pre-wrap">${esc(stack)}</pre>` : ''}
        <p style="color:#888;font-size:12px">Automated alert — EI Internal Portal. Repeats of the same error are suppressed for ${Math.round(THROTTLE_MS / 60000)} minutes.</p>
      </div>`,
    }).then(
      () => console.log('[CronAlert] Failure mail sent for', jobName),
      (e) => console.error('[CronAlert] Email failed:', e.message)
    );
  } catch (e) {
    console.error('[CronAlert] Error:', e.message);
  }
}

module.exports = { notifyCronFailure };
