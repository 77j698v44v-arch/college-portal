// Online admissions: apply with documents -> approval -> KSh 1,000 admission fee by Paybill -> admission letter
const express = require('express')
const router = express.Router()
const { Pool } = require('pg')
const dotenv = require('dotenv')
const bcrypt = require('bcryptjs')
const { sendEmail, sendSMS } = require('../notify')
dotenv.config()

const pool = new Pool({ connectionString: process.env.DB_URL, ssl: { rejectUnauthorized: false } })

const PAYBILL = process.env.PAYBILL_NUMBER || '247247'
const PAYBILL_ACCOUNT = process.env.PAYBILL_ACCOUNT || '681071'
const ADMISSION_FEE = parseFloat(process.env.ADMISSION_FEE || '1000')
const CPA_FEE = parseFloat(process.env.CPA_ACCESS_FEE || '2500')
const isCPA = a => /CPA/i.test(a.campus || '')
const MAX_FILE_BYTES = 5 * 1024 * 1024
const OK_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']

let ready = null
function setup() {
  if (!ready) ready = pool.query(`
    CREATE TABLE IF NOT EXISTS admissions (
      id SERIAL PRIMARY KEY,
      ref VARCHAR(30) UNIQUE,
      full_name VARCHAR(120) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      email VARCHAR(120),
      id_number VARCHAR(30),
      course VARCHAR(150) NOT NULL,
      study_mode VARCHAR(40),
      campus VARCHAR(80),
      message TEXT,
      status VARCHAR(30) DEFAULT 'submitted',
      admin_note TEXT,
      fee_amount DECIMAL(10,2) DEFAULT 1000,
      txn_method VARCHAR(20),
      txn_code VARCHAR(40),
      txn_amount DECIMAL(10,2),
      txn_submitted_at TIMESTAMP,
      decided_by VARCHAR(30),
      decided_at TIMESTAMP,
      verified_by VARCHAR(30),
      verified_at TIMESTAMP,
      student_id VARCHAR(20),
      notify_log TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE admissions ADD COLUMN IF NOT EXISTS notify_log TEXT;
    CREATE TABLE IF NOT EXISTS admission_documents (
      id SERIAL PRIMARY KEY,
      admission_id INT REFERENCES admissions(id) ON DELETE CASCADE,
      doc_label VARCHAR(80),
      file_name VARCHAR(200),
      file_type VARCHAR(100),
      file_data TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS enquiries (
      id SERIAL PRIMARY KEY,
      ref VARCHAR(30) UNIQUE,
      full_name VARCHAR(120) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      email VARCHAR(120),
      course VARCHAR(150),
      campus VARCHAR(80),
      message TEXT NOT NULL,
      reply TEXT,
      replied_by VARCHAR(30),
      replied_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS admissions_txn_code_uq ON admissions (UPPER(txn_code)) WHERE txn_code IS NOT NULL;
  `)
  return ready
}

async function getRole(code) {
  if (!code) return null
  const r = await pool.query('SELECT role FROM employees WHERE employee_code = $1', [code])
  return r.rows.length ? r.rows[0].role : null
}
const phoneKey = p => String(p || '').replace(/\D/g, '').slice(-9)
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '')

async function findOwn(ref, phone) {
  await setup()
  const r = await pool.query('SELECT * FROM admissions WHERE UPPER(ref) = UPPER($1)', [String(ref || '').trim()])
  if (!r.rows.length || phoneKey(r.rows[0].phone) !== phoneKey(phone)) return null
  return r.rows[0]
}

function publicView(a) {
  const v = { ref: a.ref, full_name: a.full_name, course: a.course, campus: a.campus, status: a.status, note: a.admin_note || '', applied_on: a.created_at }
  const fee = parseFloat(a.fee_amount || (isCPA(a) ? CPA_FEE : ADMISSION_FEE))
  v.cpa = isCPA(a)
  if (a.status === 'approved' || a.status === 'payment_submitted' || a.status === 'admitted') {
    v.message = isCPA(a) ? 'Your application is received. Pay the materials access fee of KSh ' + fee.toLocaleString('en-KE') + ' for your level, to open all its notes and video lectures.'
                         : 'Your admission has been approved. Pay your admission fee of KSh ' + fee.toLocaleString('en-KE') + '.'
    v.payment = { fee: fee, paybill: PAYBILL, account: PAYBILL_ACCOUNT,
      steps: ['Go to M-Pesa, then Lipa na M-Pesa, then Pay Bill', 'Business number: ' + PAYBILL, 'Account number: ' + PAYBILL_ACCOUNT,
        'Amount: KSh ' + fee.toLocaleString('en-KE'), 'Enter your M-Pesa PIN and send', 'Type the M-Pesa transaction code and amount below'] }
  }
  if (a.status === 'payment_submitted') v.message = 'We have received your payment code ' + a.txn_code + '. We are confirming it. ' + (isCPA(a) ? 'Your login details' : 'Your admission letter') + ' will be ready here once it is confirmed.'
  if (a.status === 'admitted') { v.message = isCPA(a) ? 'Payment confirmed. Your access is open. Log in to the student portal with your student number.' : 'Payment confirmed. Your admission letter is ready.'; v.letter = true; v.student_id = a.student_id; v.receipt = { code: a.txn_code, amount: a.txn_amount, method: a.txn_method, date: a.verified_at } }
  if (a.status === 'submitted') v.message = 'Your application has been received and is being reviewed. Check again soon.'
  if (a.status === 'rejected') v.message = 'We could not approve your application at this time.' + (a.admin_note ? ' Reason: ' + a.admin_note : '')
  if (a.status === 'more_info') v.message = 'We need more information or documents: ' + (a.admin_note || 'please contact the college.')
  return v
}


const STATUS_URL = process.env.ADMISSION_STATUS_URL || 'https://glorycacollege.pages.dev/admission.html#check'
const CPA_STATUS_URL = process.env.CPA_STATUS_URL || 'https://cpadigitalcampus.pages.dev/admission.html#check'
const PORTAL_URL = process.env.PORTAL_URL || 'https://glorycacollege.pages.dev/portal.html'
const HELP = process.env.HELP_PHONE || '0725 681 070'

// Tell the applicant by email and SMS. kind: accepted | more_info | rejected | admitted | cpa_received
async function notifyApplicant(a, kind) {
  const first = String(a.full_name || '').split(' ')[0]
  const fee = parseFloat(a.fee_amount || (isCPA(a) ? CPA_FEE : ADMISSION_FEE)).toLocaleString('en-KE')
  const school = isCPA(a) ? 'CPA Digital Campus' : 'Gloryca International College'
  const link = isCPA(a) ? CPA_STATUS_URL : STATUS_URL
  const note = a.admin_note ? '\n\nNote from the college: ' + a.admin_note : ''
  let subject, text, sms
  if (kind === 'accepted' || kind === 'cpa_received') {
    subject = (kind === 'accepted' ? 'Admission approved: ' : 'Application received: ') + school + ' (' + a.ref + ')'
    text = 'Dear ' + a.full_name + ',\n\n' + (kind === 'accepted'
      ? 'Congratulations! Your application ' + a.ref + ' to study ' + a.course + ' at ' + school + ' has been accepted.'
      : 'Thank you for applying for access to the ' + a.course + ' notes and video lectures at ' + school + '.') +
      '\n\nHow to proceed:\n1. Pay the ' + (isCPA(a) ? 'materials access fee' : 'admission fee') + ' of KSh ' + fee + ' by M-Pesa: Lipa na M-Pesa, Pay Bill, Business number ' + PAYBILL + ', Account number ' + PAYBILL_ACCOUNT + '.' +
      '\n2. Open ' + link + ' and enter your application number ' + a.ref + ' and your phone number. Type your M-Pesa transaction code and the amount.' +
      '\n3. Once we confirm the payment you will get your ' + (isCPA(a) ? 'student number' : 'admission letter and admission number') + ', and you can log in to the student portal.' +
      note + '\n\nQuestions? Call or WhatsApp ' + HELP + '.\n\n' + school
    sms = school.split(' ')[0] + ': ' + (kind === 'accepted' ? 'Congratulations ' + first + ', your admission ' + a.ref + ' for ' + a.course + ' is approved.' : 'Hi ' + first + ', application ' + a.ref + ' received.') +
      ' Pay KSh ' + fee + ' to Paybill ' + PAYBILL + ' Acc ' + PAYBILL_ACCOUNT + ', then enter the M-Pesa code at ' + link.replace('https://', '') + ' using ' + a.ref + '. Help ' + HELP
  } else if (kind === 'more_info') {
    subject = 'More information needed: ' + school + ' (' + a.ref + ')'
    text = 'Dear ' + a.full_name + ',\n\nWe need more information or documents for your application ' + a.ref + '.' + note + '\n\nPlease call or WhatsApp ' + HELP + '.\n\n' + school
    sms = school.split(' ')[0] + ': Hi ' + first + ', we need more information for application ' + a.ref + '. ' + (a.admin_note ? a.admin_note.slice(0, 80) + '. ' : '') + 'Call/WhatsApp ' + HELP
  } else if (kind === 'rejected') {
    subject = 'Your application: ' + school + ' (' + a.ref + ')'
    text = 'Dear ' + a.full_name + ',\n\nThank you for applying. We are not able to approve application ' + a.ref + ' at this time.' + note + '\n\nYou are welcome to call or WhatsApp ' + HELP + ' for advice.\n\n' + school
    sms = school.split(' ')[0] + ': Hi ' + first + ', we could not approve application ' + a.ref + ' at this time. Call/WhatsApp ' + HELP + ' for advice.'
  } else if (kind === 'admitted') {
    subject = (isCPA(a) ? 'Access confirmed: ' : 'Admission confirmed: ') + school + ' (' + a.student_id + ')'
    text = 'Dear ' + a.full_name + ',\n\nWe have confirmed your payment of KSh ' + Number(a.txn_amount).toLocaleString('en-KE') + ' (code ' + a.txn_code + ').' +
      '\n\nYour ' + (isCPA(a) ? 'student' : 'admission') + ' number is: ' + a.student_id +
      '\nStudent portal: ' + PORTAL_URL + '\nFirst password: the phone number you applied with (for example 0712345678). Please change it after you log in.' +
      (isCPA(a) ? '' : '\n\nYour admission letter: open ' + link + ', enter ' + a.ref + ' and your phone number, then press "Open my admission letter".') +
      '\n\nWelcome!\n' + school
    sms = school.split(' ')[0] + ': Payment confirmed. ' + (isCPA(a) ? 'Student' : 'Admission') + ' no. ' + a.student_id + '. Log in at ' + PORTAL_URL.replace('https://', '') + ', first password = your phone no. Welcome!'
  } else return null
  const [email, sm] = await Promise.all([sendEmail(a.email, subject, text), sendSMS(a.phone, sms)])
  const log = new Date().toISOString() + ' ' + kind + ': email ' + (email.ok ? 'sent' : (email.skipped || email.error)) + '; sms ' + (sm.ok ? 'sent' : (sm.skipped || sm.error))
  await pool.query(`UPDATE admissions SET notify_log = COALESCE(notify_log || E'\n', '') || $1 WHERE id = $2`, [log, a.id]).catch(() => {})
  return { email, sms: sm, log }
}
const said = n => n ? ' Email: ' + (n.email.ok ? 'sent' : (n.email.skipped || 'failed, ' + n.email.error)) + '. SMS: ' + (n.sms.ok ? 'sent' : (n.sms.skipped || 'failed, ' + n.sms.error)) + '.' : ''

/* ---------- PUBLIC (students applying from the websites) ---------- */

// Apply with documents. documents: [{label, name, type, data(base64)}]
router.post('/apply', async (req, res) => {
  const { full_name, phone, email, id_number, course, study_mode, campus, message, documents, qualification } = req.body || {}
  try {
    await setup()
    if (!full_name || !phone || !course) return res.status(400).json({ error: 'Please give your full name, phone number and course.' })
    if (phoneKey(phone).length < 9) return res.status(400).json({ error: 'Please give a correct phone number.' })
    const docs = Array.isArray(documents) ? documents.slice(0, 8) : []
    const cpa = /CPA/i.test(campus || '')
    if (!docs.length && !cpa) return res.status(400).json({ error: 'Please attach at least one document (for example your ID and certificates).' })
    for (const d of docs) {
      if (!d || !d.data || !OK_TYPES.includes(d.type)) return res.status(400).json({ error: 'Documents must be PDF, Word or photos (JPG or PNG).' })
      if (Buffer.byteLength(d.data, 'base64') > MAX_FILE_BYTES) return res.status(400).json({ error: 'Each document must be smaller than 5 MB.' })
    }
    const ins = await pool.query(
      `INSERT INTO admissions (full_name, phone, email, id_number, course, study_mode, campus, message, fee_amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [String(full_name).slice(0, 120), String(phone).slice(0, 20), email || null, id_number || null, String(course).slice(0, 150),
        study_mode || null, campus || null, (qualification ? 'Qualification: ' + qualification + (message ? '. ' : '') : '') + (message || '') || null, cpa ? CPA_FEE : ADMISSION_FEE, cpa ? 'approved' : 'submitted'])
    const id = ins.rows[0].id
    const ref = (cpa ? 'CPA-' : 'GIC-') + new Date().getFullYear() + '-' + String(id).padStart(4, '0')
    await pool.query('UPDATE admissions SET ref=$1 WHERE id=$2', [ref, id])
    for (const d of docs)
      await pool.query(`INSERT INTO admission_documents (admission_id, doc_label, file_name, file_type, file_data) VALUES ($1,$2,$3,$4,$5)`,
        [id, String(d.label || 'Document').slice(0, 80), String(d.name || 'document').slice(0, 200), d.type, d.data])
    if (cpa) { const a = (await pool.query('SELECT * FROM admissions WHERE id=$1', [id])).rows[0]; notifyApplicant(a, 'cpa_received').catch(() => {}) }
    res.json({ message: 'Application received!', ref })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Check status (reference number + the phone used to apply)
router.get('/status', async (req, res) => {
  try {
    const a = await findOwn(req.query.ref, req.query.phone)
    if (!a) return res.status(404).json({ error: 'No application found with that reference number and phone number.' })
    res.json(publicView(a))
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Submit the admission fee transaction code (M-Pesa code or bank slip number) and amount
router.post('/pay', async (req, res) => {
  const { ref, phone, method, txn_code, amount } = req.body || {}
  try {
    const a = await findOwn(ref, phone)
    if (!a) return res.status(404).json({ error: 'No application found with that reference number and phone number.' })
    if (a.status !== 'approved' && a.status !== 'payment_submitted') return res.status(400).json({ error: 'You can pay once your admission has been approved.' })
    const code = cleanCode(txn_code)
    if (code.length < 6) return res.status(400).json({ error: 'Please type the full transaction code, for example SLK4H7XY2P.' })
    const amt = parseFloat(amount)
    if (!(amt > 0)) return res.status(400).json({ error: 'Please type the amount you paid.' })
    const dup = await pool.query(`SELECT 1 FROM admissions WHERE UPPER(txn_code)=$1 AND id<>$2
                                  UNION SELECT 1 FROM payments WHERE UPPER(mpesa_receipt)=$1 LIMIT 1`, [code, a.id])
    if (dup.rows.length) return res.status(400).json({ error: 'That transaction code has already been used.' })
    await pool.query(`UPDATE admissions SET txn_method=$1, txn_code=$2, txn_amount=$3, txn_submitted_at=NOW(), status='payment_submitted' WHERE id=$4`,
      [method === 'bank' ? 'bank' : 'mpesa', code, amt, a.id])
    res.json({ message: 'Thank you. We are confirming your payment.' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Admission letter (printable page) once payment is confirmed
router.get('/letter', async (req, res) => {
  try {
    const a = await findOwn(req.query.ref, req.query.phone)
    if (!a || a.status !== 'admitted') return res.status(404).send('Your admission letter is not ready yet.')
    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
    const d = new Date(a.verified_at || Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    res.set('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${isCPA(a) ? 'Access confirmation' : 'Admission letter'} ${esc(a.ref)}</title>
<style>body{font:16px/1.6 Georgia,serif;color:#1b1c3a;max-width:760px;margin:30px auto;padding:0 24px}h1{font:800 26px Arial,sans-serif;color:#26286f;margin:0}
.top{border-bottom:3px solid #ef7a1a;padding-bottom:12px;margin-bottom:24px}.top p{margin:2px 0;font:14px Arial,sans-serif}table{border-collapse:collapse;margin:14px 0}td{padding:4px 14px 4px 0}
.sig{margin-top:50px}.btn{font:700 15px Arial;background:#ef7a1a;border:0;padding:10px 18px;border-radius:6px;cursor:pointer}@media print{.btn{display:none}}</style></head><body>
<button class="btn" onclick="print()">Print or save as PDF</button>
<div class="top"><h1>GLORYCA INTERNATIONAL COLLEGE</h1><p>Migori, Kenya &middot; glorycainternationalcollege.org &middot; +254 725 681 070</p></div>
<p>Ref: <b>${esc(a.ref)}</b><br>Date: ${esc(d)}</p>
<p>Dear <b>${esc(a.full_name)}</b>,</p>
<p><b>${isCPA(a) ? 'RE: CPA DIGITAL CAMPUS MATERIALS ACCESS' : 'RE: LETTER OF ADMISSION'}</b></p>
<p>${isCPA(a) ? 'Thank you for paying the materials access fee. You now have full access to the CPA Digital Campus notes and video lectures for:' : 'We are pleased to inform you that you have been admitted to Gloryca International College' + (a.campus ? ' (' + esc(a.campus) + ')' : '') + ' to study:'}</p>
<table><tr><td>Course</td><td><b>${esc(a.course)}</b></td></tr>${a.study_mode ? `<tr><td>Mode of study</td><td>${esc(a.study_mode)}</td></tr>` : ''}
${a.student_id ? `<tr><td>Student number</td><td><b>${esc(a.student_id)}</b></td></tr>` : ''}<tr><td>${isCPA(a) ? 'Materials access fee' : 'Admission fee'}</td><td>KSh ${Number(a.txn_amount).toLocaleString('en-KE')} received, code ${esc(a.txn_code)}</td></tr></table>
<p>Please keep this letter. Bring it, together with the originals of the documents you sent, when you report.</p>${a.student_id ? `<p><b>Student portal:</b> log in with your admission number <b>${esc(a.student_id)}</b>. Your first password is the phone number you applied with (for example 0712345678). Please change it after you log in. In the portal you will find your course notes and all the video lessons for every unit.</p>` : ''}
<p>Congratulations, and welcome to Gloryca International College.</p>
<div class="sig">______________________<br><b>Vivean Achieng Guto</b><br>Director, Gloryca International College</div></body></html>`)
  } catch (err) { res.status(500).send('Error: ' + err.message) }
})

// Enquiry: a question before applying. The college replies from the admin page; the student reads the reply here.
router.post('/enquiry', async (req, res) => {
  const { full_name, phone, email, course, campus, message } = req.body || {}
  try {
    await setup()
    if (!full_name || !phone || !message) return res.status(400).json({ error: 'Please give your name, phone number and your question.' })
    if (phoneKey(phone).length < 9) return res.status(400).json({ error: 'Please give a correct phone number.' })
    const r = await pool.query(`INSERT INTO enquiries (full_name, phone, email, course, campus, message) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [String(full_name).slice(0, 120), String(phone).slice(0, 20), email || null, course || null, campus || null, String(message).slice(0, 3000)])
    const ref = 'ENQ-' + String(r.rows[0].id).padStart(4, '0')
    await pool.query('UPDATE enquiries SET ref=$1 WHERE id=$2', [ref, r.rows[0].id])
    res.json({ message: 'Enquiry received!', ref })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.get('/enquiry-status', async (req, res) => {
  try {
    await setup()
    const r = await pool.query('SELECT * FROM enquiries WHERE UPPER(ref)=UPPER($1)', [String(req.query.ref || '').trim()])
    if (!r.rows.length || phoneKey(r.rows[0].phone) !== phoneKey(req.query.phone)) return res.status(404).json({ error: 'No enquiry found with that number and phone.' })
    const e = r.rows[0]
    res.json({ ref: e.ref, full_name: e.full_name, question: e.message, reply: e.reply, replied_at: e.replied_at })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

/* ---------- ADMIN (Chief Admin, from the admin page) ---------- */

router.get('/admin/enquiries', async (req, res) => {
  try {
    await setup()
    if (await getRole(req.query.requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const r = await pool.query('SELECT * FROM enquiries ORDER BY (reply IS NULL) DESC, created_at DESC LIMIT 300')
    res.json(r.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.put('/admin/enquiries/:id/reply', async (req, res) => {
  const { reply, requester_code } = req.body || {}
  try {
    if (await getRole(requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    if (!reply) return res.status(400).json({ error: 'Type a reply' })
    await pool.query('UPDATE enquiries SET reply=$1, replied_by=$2, replied_at=NOW() WHERE id=$3', [reply, requester_code, req.params.id])
    res.json({ message: 'Reply saved. The student sees it when they check their enquiry.' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.get('/admin/list', async (req, res) => {
  try {
    await setup()
    if (await getRole(req.query.requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const st = req.query.status
    const r = await pool.query(`SELECT a.id, a.ref, a.full_name, a.phone, a.email, a.id_number, a.course, a.study_mode, a.campus, a.message, a.status, a.admin_note,
      a.txn_method, a.txn_code, a.txn_amount, a.txn_submitted_at, a.student_id, a.notify_log, a.created_at,
      COALESCE(json_agg(json_build_object('id', d.id, 'label', d.doc_label, 'name', d.file_name)) FILTER (WHERE d.id IS NOT NULL), '[]') AS documents
      FROM admissions a LEFT JOIN admission_documents d ON d.admission_id = a.id
      ${st ? 'WHERE a.status = $1' : ''} GROUP BY a.id ORDER BY a.created_at DESC LIMIT 300`, st ? [st] : [])
    res.json(r.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.get('/admin/document/:docId', async (req, res) => {
  try {
    if (await getRole(req.query.requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const r = await pool.query('SELECT file_name, file_type, file_data FROM admission_documents WHERE id=$1', [req.params.docId])
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' })
    res.json(r.rows[0])
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// decision: approved | rejected | more_info
router.put('/admin/:id/decide', async (req, res) => {
  const { decision, note, requester_code } = req.body || {}
  try {
    if (await getRole(requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    if (!['approved', 'rejected', 'more_info'].includes(decision)) return res.status(400).json({ error: 'Unknown decision' })
    const r = await pool.query(`UPDATE admissions SET status=$1, admin_note=$2, decided_by=$3, decided_at=NOW() WHERE id=$4 AND status IN ('submitted','more_info','rejected','approved') RETURNING ref, status`,
      [decision, note || null, requester_code, req.params.id])
    if (!r.rows.length) return res.status(400).json({ error: 'This application can no longer be changed.' })
    const a = (await pool.query('SELECT * FROM admissions WHERE id=$1', [req.params.id])).rows[0]
    const n = await notifyApplicant(a, decision === 'approved' ? 'accepted' : decision)
    res.json({ message: (decision === 'approved' ? 'Accepted. ' : 'Saved. ') + 'The applicant has been told.' + said(n), notified: n, ...r.rows[0] })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Confirm the admission fee after checking the code and amount on the M-Pesa / bank statement
router.put('/admin/:id/confirm-payment', async (req, res) => {
  const { confirmed, amount_received, note, student_id, requester_code } = req.body || {}
  try {
    if (await getRole(requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const r = await pool.query('SELECT * FROM admissions WHERE id=$1', [req.params.id])
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' })
    const a = r.rows[0]
    if (a.status !== 'payment_submitted') return res.status(400).json({ error: 'No payment waiting for this application.' })
    if (!confirmed) {
      await pool.query(`UPDATE admissions SET status='approved', admin_note=$1, txn_code=NULL, txn_amount=NULL WHERE id=$2`,
        [note || 'We could not find that payment. Please check the code and try again.', a.id])
      return res.json({ message: 'Payment not confirmed. The applicant has been asked to check the code.' })
    }
    const amt = parseFloat(amount_received || a.txn_amount)
    // give the student a portal account: admission number + first password = phone number (07...)
    const sid = student_id || (isCPA(a) ? 'CPA' + new Date().getFullYear() + String(a.id).padStart(4, '0') : 'GIC/' + new Date().getFullYear() + '/' + String(a.id).padStart(4, '0'))
    if (sid) { const student_id = sid
      const exists = await pool.query('SELECT 1 FROM students WHERE student_id=$1', [student_id])
      if (!exists.rows.length) {
        const first = '0' + phoneKey(a.phone)
        await pool.query(`INSERT INTO students (student_id, full_name, email, phone, course, password) VALUES ($1,$2,$3,$4,$5,$6)`,
          [student_id, a.full_name, a.email || (String(student_id).replace(/[^A-Za-z0-9]/g, '').toLowerCase() + '@students.glorycacollege'), a.phone, a.course, await bcrypt.hash(first, 10)])
      }
    }
    await pool.query(`UPDATE admissions SET status='admitted', txn_amount=$1, verified_by=$2, verified_at=NOW(), student_id=COALESCE($3, student_id) WHERE id=$4`,
      [amt, requester_code, sid, a.id])
    const a2 = (await pool.query('SELECT * FROM admissions WHERE id=$1', [a.id])).rows[0]
    const n = await notifyApplicant(a2, 'admitted')
    res.json({ message: 'Payment confirmed. Student number ' + a2.student_id + ' created and the letter is available.' + said(n), notified: n })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.post('/admin/:id/notify', async (req, res) => {
  const { requester_code } = req.body || {}
  try {
    if (await getRole(requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const a = (await pool.query('SELECT * FROM admissions WHERE id=$1', [req.params.id])).rows[0]
    if (!a) return res.status(404).json({ error: 'Not found' })
    const kind = a.status === 'approved' ? (isCPA(a) ? 'cpa_received' : 'accepted') : a.status === 'admitted' ? 'admitted' : a.status
    const n = await notifyApplicant(a, kind)
    res.json({ message: n ? 'Sent again.' + said(n) : 'Nothing to send for this status.' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

module.exports = router
