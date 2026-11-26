const nodemailer = require('nodemailer');

const RECIPIENT = 'loknathd@eigroup.in';
const INTERNAL_PREFIX = '10.0.';
const THROTTLE_MS = 60 * 60 * 1000; 
const lastSent = new Map();

function clientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = fwd || req.ip || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '');
}

function isInternal(ip) {
  return ip.startsWith(INTERNAL_PREFIX) || ip === '::1' || ip === '127.0.0.1';
}

function alertIfOutsideLogin(req) {
  try {
    const ip = clientIp(req);
    if (!ip || isInternal(ip)) return;

    const now = Date.now();
    if (now - (lastSent.get(ip) || 0) < THROTTLE_MS) return;
    lastSent.set(ip, now);

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    transporter.sendMail({
      from: `"EI Portal" <${process.env.SMTP_USER}>`,
      to: RECIPIENT,
      subject: `[EI Portal] Login attempt from outside network — ${ip}`,
      text: ip,
    }).then(
      () => console.log('[OutsideLogin] Alert sent for', ip),
      err => console.error('[OutsideLogin] Email failed:', err.message)
    );
  } catch (err) {
    console.error('[OutsideLogin] Error:', err.message);
  }
}

module.exports = { alertIfOutsideLogin };
