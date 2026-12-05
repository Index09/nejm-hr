const nodemailer = require('nodemailer');
const env = require('../config/env');

let transporter = null;

/** Built lazily so the app still boots with no SMTP configured. */
function getTransporter() {
  if (transporter) return transporter;
  if (!env.mail.host || !env.mail.user) return null;
  transporter = nodemailer.createTransport({
    host: env.mail.host,
    port: env.mail.port,
    secure: env.mail.secure,
    auth: { user: env.mail.user, pass: env.mail.pass },
  });
  return transporter;
}

/**
 * Sends an email. Never throws — a failed email must not fail the request
 * that triggered it.
 */
async function sendEmail({ to, subject, html }) {
  const tx = getTransporter();
  if (!to) return { sent: false, skipped: 'no recipient' };
  if (!tx) {
    console.log(`[email] not configured, skipped -> ${to} | ${subject}`);
    return { sent: false, skipped: 'transport not configured' };
  }

  try {
    await tx.sendMail({ from: env.mail.from, to, subject, html });
    return { sent: true };
  } catch (err) {
    console.error('[email] failed:', err.message);
    return { sent: false, error: err.message };
  }
}

const wrap = (title, body) => `
  <div style="font-family:Arial,Helvetica,sans-serif;direction:rtl;text-align:right;
              background:#f4f6fa;padding:24px">
    <div style="max-width:560px;margin:auto;background:#fff;border-radius:14px;
                border:1px solid #e3e6ee;padding:26px">
      <h2 style="margin:0 0 14px;color:#141a2e">${title}</h2>
      <div style="color:#3b4257;font-size:14px;line-height:1.9">${body}</div>
      <p style="margin-top:22px;color:#8e95a6;font-size:12px">
        نظام الموارد البشرية — نجم الغدراء
      </p>
    </div>
  </div>`;

function sendPasswordReset({ to, name, code, expiresInMinutes }) {
  return sendEmail({
    to,
    subject: 'رمز إعادة تعيين كلمة المرور',
    html: wrap(
      `مرحبًا ${name || ''}`,
      `<p>رمز إعادة تعيين كلمة المرور الخاص بك:</p>
       <p style="font-size:26px;letter-spacing:6px;font-weight:bold;color:#2f6bff">${code}</p>
       <p>الرمز صالح لمدة ${expiresInMinutes} دقيقة. إذا لم تطلب ذلك، تجاهل هذه الرسالة.</p>`
    ),
  });
}

function sendWelcome({ to, name, accountNumber, password }) {
  return sendEmail({
    to,
    subject: 'تم إنشاء حسابك',
    html: wrap(
      `أهلًا ${name || ''}`,
      `<p>تم إنشاء حسابك في نظام الموارد البشرية.</p>
       <p><b>رقم الحساب:</b> ${accountNumber}<br><b>كلمة المرور:</b> ${password}</p>
       <p>يمكنك الدخول بالبريد الإلكتروني أو برقم الحساب.</p>`
    ),
  });
}

module.exports = { sendEmail, sendPasswordReset, sendWelcome };
