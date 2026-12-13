const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'cart_user',
  password: process.env.DB_PASSWORD || 'cart_pass',
  database: process.env.DB_NAME || 'cart_db',
  allowPublicKeyRetrieval: true,
  connectionLimit: 10,
});

async function waitForDb(retries = 30) {
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      console.log(`[db] waiting for MySQL (${i}/${retries}): ${err.code || err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('MySQL not reachable');
}


  // TODO (Level 1/2): CREATE TABLE IF NOT EXISTS ... for this service
  // See the table definitions in the lab guide
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cart_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      product_id INT NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY unique_user_product (user_id, product_id)
    )
  `);

  console.log('[db] cart_items table is ready');
}

module.exports = { pool, waitForDb, migrate };
