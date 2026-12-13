
require('dotenv').config();

const express = require('express');
const { pool, waitForDb, migrate } = require('./db');
const { createClient } = require('./lib/http');

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 3003);

const cartClient = createClient({
  name: 'cart-service',
  baseURL: process.env.CART_SERVICE_URL || 'http://localhost:3002'
});

const productClient = createClient({
  name: 'product-service',
  baseURL: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001'
});

// ---------- Helpers ----------

const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(code), { status, code, ...extra });

function getUserId(req) {
  const userId = req.header('X-User-Id');

  if (!userId) {
    throw httpError(401, 'MISSING_USER_ID');
  }

  return userId;
}

async function loadOrder(id) {
  const [[order]] = await pool.query(
    'SELECT * FROM orders WHERE id = ?',
    [id]
  );

  if (!order) return null;

  const [items] = await pool.query(
    `SELECT
       product_id AS productId,
       name,
       unit_price AS unitPrice,
       qty
     FROM order_items
     WHERE order_id = ?`,
    [id]
  );

  return { ...order, items };
}

async function setStatus(id, status, reason = null) {
  await pool.query(
    'UPDATE orders SET status = ?, failure_reason = ? WHERE id = ?',
    [status, reason, id]
  );
}

// ---------- Health Check ----------

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');

    res.json({
      service: 'order-service',
      status: 'UP',
      db: 'UP'
    });
  } catch {
    res.status(503).json({
      service: 'order-service',
      status: 'DOWN',
      db: 'DOWN'
    });
  }
});

// ---------- POST /orders ----------

app.post('/orders', async (req, res, next) => {
  let orderId;

  try {
    const userId = getUserId(req);
    const idempotencyKey = req.header('Idempotency-Key');

    if (idempotencyKey) {
      const [existingOrders] = await pool.query(
        `SELECT id FROM orders
        WHERE user_id = ? AND idempotency_key = ?`,
        [userId, idempotencyKey]
      );

      if (existingOrders.length > 0) {
        const existingOrder = await loadOrder(existingOrders[0].id);
        return res.status(200).json(existingOrder);
      }
    }

    const headers = {
      'X-User-Id': userId,
      'X-Request-Id': req.header('X-Request-Id') || ''
    };

    // 1. Get cart from Cart Service
    const cart = await cartClient.get('/cart', { headers });

    if (cart.status !== 200) {
      throw httpError(502, 'CART_READ_FAILED');
    }

    const items = cart.data.items || [];

    if (items.length === 0) {
      throw httpError(400, 'CART_EMPTY');
    }

    if (items.some(item => !item.available)) {
      throw httpError(409, 'PRODUCT_UNAVAILABLE');
    }

    // 2. Calculate total
    const total = items.reduce(
      (sum, item) => sum + Number(item.price) * item.qty,
      0
    );

    // 3. Create PENDING order in database
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [result] = await conn.query(
      `INSERT INTO orders (user_id, status, total, idempotency_key)
      VALUES (?, 'PENDING', ?, ?)`,
      [userId, total, idempotencyKey || null]
    );

      orderId = result.insertId;

      for (const item of items) {
        await conn.query(
          `INSERT INTO order_items
           (order_id, product_id, name, unit_price, qty)
           VALUES (?, ?, ?, ?, ?)`,
          [
            orderId,
            item.productId,
            item.name,
            item.price,
            item.qty
          ]
        );
      }

      await conn.commit();

    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // 4. Reserve stock from Product Service
    try {
      const reservation = await productClient.post(
        '/internal/stock/reserve',
        {
          orderRef: `order-${orderId}`,
          items: items.map(item => ({
            productId: item.productId,
            qty: item.qty
          }))
        },
        { headers }
      );

      if (reservation.status !== 200) {
        await setStatus(
          orderId,
          'FAILED',
          reservation.data?.error || 'STOCK_RESERVATION_FAILED'
        );

        throw httpError(
          reservation.status === 409 ? 409 : 502,
          reservation.data?.error || 'STOCK_RESERVATION_FAILED'
        );
      }

    } catch (err) {
      await setStatus(orderId, 'FAILED', err.code || 'STOCK_RESERVATION_FAILED');
      throw err;
    }

    
    // 5. Simulate payment
    if (req.header('X-Simulate-Payment') === 'fail') {
      // Release reserved stock (Saga compensation)
      await productClient.post(
        '/internal/stock/release',
        { orderRef: `order-${orderId}` },
        { headers }
      );

      await setStatus(orderId, 'FAILED', 'PAYMENT_FAILED');

      // Return failed order to E2E test
      const failedOrder = await loadOrder(orderId);
      return res.status(402).json(failedOrder);
    }

    // 6. Confirm order
    await setStatus(orderId, 'CONFIRMED');

    // 7. Clear cart after successful order
    const clearResult = await cartClient.delete('/cart', { headers });

    if (clearResult.status !== 200) {
      console.log('[order] Warning: could not clear cart');
    }

    // 8. Return created order
    const order = await loadOrder(orderId);

    res.status(201).json(order);

  } catch (err) {
    next(err);
  }
});

// ---------- GET /orders ----------

app.get('/orders', async (req, res, next) => {
  try {
    const userId = getUserId(req);

    const [rows] = await pool.query(
      `SELECT * FROM orders
       WHERE user_id = ?
       ORDER BY id DESC`,
      [userId]
    );

    res.json({ data: rows });

  } catch (err) {
    next(err);
  }
});

// ---------- GET /orders/:id ----------

app.get('/orders/:id', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    const order = await loadOrder(id);

    if (!order || order.user_id !== userId) {
      throw httpError(404, 'ORDER_NOT_FOUND');
    }

    res.json(order);

  } catch (err) {
    next(err);
  }
});


// ---------- PUT /orders/:id/cancel ----------

app.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    const order = await loadOrder(id);

    if (!order || order.user_id !== userId) {
      throw httpError(404, 'ORDER_NOT_FOUND');
    }

    if (order.status !== 'CONFIRMED') {
      throw httpError(409, 'ORDER_CANNOT_BE_CANCELLED');
    }

    const headers = {
      'X-User-Id': userId,
      'X-Request-Id': req.header('X-Request-Id') || ''
    };

    // Release reserved stock
    await productClient.post(
      '/internal/stock/release',
      { orderRef: `order-${id}` },
      { headers }
    );

    // Mark order as cancelled
    await setStatus(id, 'CANCELLED');

    const cancelledOrder = await loadOrder(id);
    res.json(cancelledOrder);

  } catch (err) {
    next(err);
  }
});

// ---------- 404 & Error Handler ----------

app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND' });
});

app.use((err, req, res, next) => {
  const status = err.status || 500;

  if (status >= 500) console.error(err);

  res.status(status).json({
    error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR')
  });
});

// ---------- Start Server ----------

(async () => {
  await waitForDb();
  await migrate();

  app.listen(PORT, () => {
    console.log('order-service listening on :' + PORT);
  });
})();
