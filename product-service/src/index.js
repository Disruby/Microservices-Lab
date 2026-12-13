const express = require('express');
const { pool, waitForDb, migrate } = require('./db');

const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || 3001);

// ---------- helpers ----------
const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(code), { status, code, ...extra });

function validateProduct(body, { partial = false } = {}) {
  const errors = [];
  const { name, description, price, stock } = body;

  if (!partial || name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') {
      errors.push('name is required');
    }
  }

  if (!partial || price !== undefined) {
    if (typeof price !== 'number' || price < 0) {
      errors.push('price must be a number >= 0');
    }
  }

  if (stock !== undefined && (!Number.isInteger(stock) || stock < 0)) {
    errors.push('stock must be an integer >= 0');
  }

  if (description !== undefined && typeof description !== 'string') {
    errors.push('description must be a string');
  }

  if (errors.length) {
    throw httpError(400, 'VALIDATION_ERROR', { details: errors });
  }
}


app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ service: 'product-service', status: 'UP', db: 'UP' });
  } catch {
    res.status(503).json({ service: 'product-service', status: 'DOWN', db: 'DOWN' });
  }
});

// TODO Level 1: GET /products, GET /products/:id, POST /products, PUT /products/:id, DELETE /products/:id

app.get('/products', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;
    const q = req.query.q ? `%${req.query.q}%` : '%';

    const [rows] = await pool.query(
      'SELECT * FROM products WHERE name LIKE ? ORDER BY id LIMIT ? OFFSET ?',
      [q, limit, offset]
    );

    res.json({ data: rows, limit, offset });
  } catch (err) {
    next(err);
  }
});


app.get('/products/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    const [rows] = await pool.query(
      'SELECT * FROM products WHERE id = ?',
      [id]
    );

    if (rows.length === 0) {
      throw httpError(404, 'PRODUCT_NOT_FOUND');
    }

    res.json(rows[0]);

  } catch (err) {
    next(err);
  }
});

// POST /products - Create a new product
app.post('/products', async (req, res, next) => {
  try {
    validateProduct(req.body);

    const {
      name,
      description = null,
      price,
      stock = 0
    } = req.body;

    const [result] = await pool.query(
      `INSERT INTO products (name, description, price, stock)
       VALUES (?, ?, ?, ?)`,
      [name, description, price, stock]
    );

    const [rows] = await pool.query(
      'SELECT * FROM products WHERE id = ?',
      [result.insertId]
    );

    res.status(201).json(rows[0]);

  } catch (err) {
    next(err);
  }
});


app.put('/products/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    const allowedFields = ['name', 'description', 'price', 'stock'];
    const updates = {};

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    if (Object.keys(updates).length === 0) {
      throw httpError(400, 'NO_FIELDS_TO_UPDATE');
    }

    validateProduct(updates, { partial: true });

    const [existing] = await pool.query(
      'SELECT * FROM products WHERE id = ?',
      [id]
    );

    if (existing.length === 0) {
      throw httpError(404, 'PRODUCT_NOT_FOUND');
    }

    const fields = Object.keys(updates);
    const values = Object.values(updates);

    const setClause = fields.map(field => `${field} = ?`).join(', ');

    await pool.query(
      `UPDATE products SET ${setClause} WHERE id = ?`,
      [...values, id]
    );

    const [rows] = await pool.query(
      'SELECT * FROM products WHERE id = ?',
      [id]
    );

    res.json(rows[0]);

  } catch (err) {
    next(err);
  }
});


app.delete('/products/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);

    // Validate ID
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    // Check if product exists
    const [existing] = await pool.query(
      'SELECT * FROM products WHERE id = ?',
      [id]
    );

    if (existing.length === 0) {
      throw httpError(404, 'PRODUCT_NOT_FOUND');
    }

    // Delete product
    await pool.query(
      'DELETE FROM products WHERE id = ?',
      [id]
    );

    res.status(204).send();

  } catch (err) {
    next(err);
  }
});


// TODO Level 2: POST /internal/stock/reserve, POST /internal/stock/release


// ---------- Level 2: Stock Reservation ----------

// POST /internal/stock/reserve
app.post('/internal/stock/reserve', async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const { orderRef, items } = req.body;

    if (
      typeof orderRef !== 'string' ||
      !orderRef.trim() ||
      orderRef.length > 64 ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    // Validate and combine duplicate product IDs
    const quantities = new Map();

    for (const item of items) {
      if (
        !Number.isInteger(item.productId) ||
        item.productId <= 0 ||
        !Number.isInteger(item.qty) ||
        item.qty <= 0
      ) {
        throw httpError(400, 'VALIDATION_ERROR');
      }

      quantities.set(
        item.productId,
        (quantities.get(item.productId) || 0) + item.qty
      );
    }

    const normalizedItems = Array.from(
      quantities,
      ([productId, qty]) => ({ productId, qty })
    );

    await conn.beginTransaction();

    // Check whether this order was already reserved
    const [existing] = await conn.query(
      'SELECT * FROM stock_reservations WHERE order_ref = ? FOR UPDATE',
      [orderRef]
    );

    if (existing.length > 0) {
      if (existing[0].status === 'RESERVED') {
        await conn.commit();
        return res.json({
          message: 'Stock already reserved',
          orderRef
        });
      }

      throw httpError(409, 'RESERVATION_ALREADY_RELEASED');
    }

    // Lock products and check stock
    for (const item of normalizedItems) {
      const [products] = await conn.query(
        'SELECT id, stock FROM products WHERE id = ? FOR UPDATE',
        [item.productId]
      );

      if (products.length === 0) {
        throw httpError(404, 'PRODUCT_NOT_FOUND');
      }

      if (products[0].stock < item.qty) {
        throw httpError(409, 'INSUFFICIENT_STOCK');
      }

      await conn.query(
        'UPDATE products SET stock = stock - ? WHERE id = ?',
        [item.qty, item.productId]
      );
    }

    // Save reservation record
    await conn.query(
      `INSERT INTO stock_reservations
       (order_ref, items, status)
       VALUES (?, ?, 'RESERVED')`,
      [orderRef, JSON.stringify(normalizedItems)]
    );

    await conn.commit();

    res.status(200).json({
      message: 'Stock reserved successfully',
      orderRef,
      items: normalizedItems
    });

  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});


// POST /internal/stock/release
app.post('/internal/stock/release', async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const { orderRef } = req.body;

    if (
      typeof orderRef !== 'string' ||
      !orderRef.trim() ||
      orderRef.length > 64
    ) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    await conn.beginTransaction();

    const [reservations] = await conn.query(
      'SELECT * FROM stock_reservations WHERE order_ref = ? FOR UPDATE',
      [orderRef]
    );

    if (reservations.length === 0) {
      throw httpError(404, 'RESERVATION_NOT_FOUND');
    }

    if (reservations[0].status === 'RELEASED') {
      await conn.commit();
      return res.json({
        message: 'Stock already released',
        orderRef
      });
    }

    const items = JSON.parse(reservations[0].items);

    // Return stock to each product
    for (const item of items) {
      await conn.query(
        'UPDATE products SET stock = stock + ? WHERE id = ?',
        [item.qty, item.productId]
      );
    }

    await conn.query(
      `UPDATE stock_reservations
       SET status = 'RELEASED'
       WHERE order_ref = ?`,
      [orderRef]
    );

    await conn.commit();

    res.json({
      message: 'Stock released successfully',
      orderRef
    });

  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});



app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR') });
});

(async () => {
  await waitForDb();
  await migrate();
  app.listen(PORT, () => console.log('product-service listening on :' + PORT));
})();
