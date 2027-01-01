// Email (SMTP) and SMS (Africa's Talking) for admissions.
// Set these in .env on the server. If a setting is missing, that channel is skipped and the reason is returned.
//   SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS, MAIL_FROM  e.g. "Gloryca International College <admissions@glorycainternationalcollege.org>"
//   AT_USERNAME, AT_API_KEY, AT_SENDER_ID (optional, your approved sender name)
const axios = require('axios')
let transporter = null

function mailer() {
  if (transporter) return transporter
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return null
  const nodemailer = require('nodemailer')
  const port = parseInt(process.env.SMTP_PORT || '587', 10)
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  })
  return transporter
}

async function sendEmail(to, subject, text, html) {
  if (!to) return { ok: false, skipped: 'no email address' }
  const t = mailer()
  if (!t) return { ok: false, skipped: 'email not set up (SMTP settings missing)' }
  try {
    await t.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text, html })
    return { ok: true }
  } catch (err) { return { ok: false, error: err.message } }
}

// Kenyan numbers to +2547XXXXXXXX / +2541XXXXXXXX
function toIntl(phone) {
  const d = String(phone || '').replace(/\D/g, '')
  if (d.startsWith('254') && d.length === 12) return '+' + d
  if (d.startsWith('0') && d.length === 10) return '+254' + d.slice(1)
  if ((d.startsWith('7') || d.startsWith('1')) && d.length === 9) return '+254' + d
  return null
}

async function sendSMS(phone, message) {
  const to = toIntl(phone)
  if (!to) return { ok: false, skipped: 'no valid phone number' }
  if (!process.env.AT_USERNAME || !process.env.AT_API_KEY) return { ok: false, skipped: 'SMS not set up (Africa\'s Talking settings missing)' }
  const sandbox = process.env.AT_USERNAME === 'sandbox'
  const url = process.env.AT_BASE_URL || (sandbox ? 'https://api.sandbox.africastalking.com/version1/messaging' : 'https://api.africastalking.com/version1/messaging')
  const body = new URLSearchParams({ username: process.env.AT_USERNAME, to, message })
  if (process.env.AT_SENDER_ID) body.append('from', process.env.AT_SENDER_ID)
  try {
    const r = await axios.post(url, body.toString(), {
      headers: { apiKey: process.env.AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000
    })
    const rec = (((r.data || {}).SMSMessageData || {}).Recipients || [])[0] || {}
    return rec.status === 'Success' ? { ok: true } : { ok: false, error: rec.status || JSON.stringify(r.data).slice(0, 200) }
  } catch (err) { return { ok: false, error: err.response ? JSON.stringify(err.response.data).slice(0, 200) : err.message } }
}

module.exports = { sendEmail, sendSMS, toIntl }
