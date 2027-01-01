// Fees are paid only by Paybill. Students type their M-Pesa code or bank slip code and amount;
// the Chief Admin checks it against the statement and confirms. Only then does it count as paid and show as a receipt.
const express = require('express')
const router = express.Router()
const { Pool } = require('pg')
const dotenv = require('dotenv')
dotenv.config()

const pool = new Pool({ connectionString: process.env.DB_URL, ssl: { rejectUnauthorized: false } })
const PAYBILL = process.env.PAYBILL_NUMBER || '247247'
const PAYBILL_ACCOUNT = process.env.PAYBILL_ACCOUNT || '681071'

async function getRole(code) {
  if (!code) return null
  const r = await pool.query('SELECT role FROM employees WHERE employee_code = $1', [code])
  return r.rows.length ? r.rows[0].role : null
}
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '')

router.get('/paybill', (req, res) => res.json({ paybill: PAYBILL, account: PAYBILL_ACCOUNT }))

// Student submits a code. Status stays 'pending' until confirmed.
router.post('/claim', async (req, res) => {
  const { student_id, method, txn_code, amount, paid_for } = req.body || {}
  try {
    const s = await pool.query('SELECT student_id FROM students WHERE student_id=$1', [student_id])
    if (!s.rows.length) return res.status(404).json({ error: 'Student not found' })
    const code = cleanCode(txn_code)
    if (code.length < 6) return res.status(400).json({ error: 'Please type the full transaction code, for example SLK4H7XY2P.' })
    const amt = parseFloat(amount)
    if (!(amt > 0)) return res.status(400).json({ error: 'Please type the amount you paid.' })
    const dup = await pool.query(`SELECT 1 FROM payments WHERE UPPER(mpesa_receipt)=$1 UNION SELECT 1 FROM admissions WHERE UPPER(txn_code)=$1 LIMIT 1`, [code]).catch(() =>
      pool.query(`SELECT 1 FROM payments WHERE UPPER(mpesa_receipt)=$1 LIMIT 1`, [code]))
    if (dup.rows.length) return res.status(400).json({ error: 'That transaction code has already been sent.' })
    const m = method === 'bank' ? 'bank_transfer' : 'mpesa_paybill'
    await pool.query(`INSERT INTO payments (student_id, amount, mpesa_receipt, phone, status, payment_method, payment_details) VALUES ($1,$2,$3,NULL,'pending',$4,$5)`,
      [student_id, amt, code, m, JSON.stringify({ paid_for: paid_for || 'fees', submitted_by: 'student' })])
    res.json({ message: 'Thank you. Your payment will show as confirmed once the college checks it.' })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Chief Admin: payments waiting to be checked
router.get('/pending', async (req, res) => {
  try {
    if (await getRole(req.query.requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    const r = await pool.query(`SELECT p.*, s.full_name, s.course FROM payments p LEFT JOIN students s ON s.student_id=p.student_id
                                WHERE p.status='pending' ORDER BY p.created_at`)
    res.json(r.rows)
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Chief Admin confirms (with the amount actually on the statement) or rejects.
// Confirmed money is applied to the student's oldest fee balance first.
router.put('/:id/confirm', async (req, res) => {
  const { confirmed, amount_received, note, requester_code } = req.body || {}
  const client = await pool.connect()
  try {
    if (await getRole(requester_code) !== 'chief_admin') return res.status(403).json({ error: 'Not authorized' })
    await client.query('BEGIN')
    const r = await client.query(`SELECT * FROM payments WHERE id=$1 AND status='pending' FOR UPDATE`, [req.params.id])
    if (!r.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No pending payment with that id' }) }
    const p = r.rows[0]
    const details = Object.assign({}, p.payment_details || {}, { checked_by: requester_code, checked_at: new Date().toISOString(), note: note || undefined })
    if (!confirmed) {
      await client.query(`UPDATE payments SET status='rejected', payment_details=$1 WHERE id=$2`, [JSON.stringify(details), p.id])
      await client.query('COMMIT'); return res.json({ message: 'Marked as not found.' })
    }
    let left = parseFloat(amount_received || p.amount)
    const fees = await client.query(`SELECT * FROM fees WHERE student_id=$1 AND balance>0 ORDER BY due_date NULLS LAST, id FOR UPDATE`, [p.student_id])
    for (const f of fees.rows) {
      if (left <= 0) break
      const take = Math.min(left, parseFloat(f.balance))
      await client.query(`UPDATE fees SET paid=paid+$1, balance=balance-$1 WHERE id=$2`, [take, f.id])
      left -= take
    }
    if (left > 0) details.unapplied_credit = left
    await client.query(`UPDATE payments SET status='completed', amount=$1, payment_details=$2 WHERE id=$3`, [parseFloat(amount_received || p.amount), JSON.stringify(details), p.id])
    await client.query('COMMIT')
    res.json({ message: 'Payment confirmed and applied to fees.' + (left > 0 ? ' KSh ' + left + ' is more than the balance and is kept as credit.' : '') })
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); res.status(500).json({ error: err.message }) } finally { client.release() }
})

module.exports = router
