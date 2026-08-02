const { Pool } = require('pg')
const dotenv = require('dotenv')
dotenv.config()

const pool = new Pool({ connectionString: process.env.DB_URL, ssl: { rejectUnauthorized: false } })

const migrate = async () => {
  try {
    await pool.query(`ALTER TABLE notices ADD COLUMN IF NOT EXISTS document_data TEXT`)
    await pool.query(`ALTER TABLE notices ADD COLUMN IF NOT EXISTS document_name VARCHAR(200)`)
    await pool.query(`ALTER TABLE notices ADD COLUMN IF NOT EXISTS document_type VARCHAR(50)`)
    console.log('Notice document columns added!')
  } catch (err) {
    console.error('Error:', err.message)
  } finally {
    pool.end()
  }
}

migrate()
