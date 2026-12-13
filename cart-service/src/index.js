require('dotenv').config();
const express = require('express');
const { pool, waitForDb, migrate } = require('./db');
const { httpError, createClient } = require('./lib/http');

const app = express();
app.use(express.json());


const PORT = Number(process.env.PORT || 3002);

const productClient = createClient({
  name: 'product-service',
  baseURL: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001'
});

app.get('/cart', async (req, res, next) => {
  try {
    const userId = req.header('X-User-Id');

    if (!userId) {
      throw httpError(400, 'USER_ID_REQUIRED');
    }

    const [rows] = await pool.query(
      'SELECT * FROM cart_items WHERE user_id = ?',
      [userId]
    );

    const items = await Promise.all(
      rows.map(async (item) => {
        const productRes = await productClient.get(
      `/products/${item.product_id}`
    );

    if (productRes.status !== 200) {
      return {
        productId: item.product_id,
        qty: item.quantity,
        available: false
      };
    }

    const product = productRes.data;

        return {
          productId: product.id,
          name: product.name,
          price: product.price,
          qty: item.quantity,
          available: product.stock >= item.quantity
        };
      })
    );

      const total = items.reduce(
    (sum, item) => sum + (item.price || 0) * item.qty,
    0
  );

  res.json({
    userId,
    items,
    total
  });

  } catch (err) {
    next(err);
  }
});


app.post('/cart/items', async (req, res, next) => {
  try {
    const userId = req.header('X-User-Id');

    if (!userId) {
      throw httpError(400, 'USER_ID_REQUIRED');
    }

    const product_id = req.body.productId ?? req.body.product_id;
const quantity = req.body.qty ?? req.body.quantity ?? 1;

if (!Number.isInteger(Number(product_id)) ||
    Number(product_id) <= 0 ||
    !Number.isInteger(quantity) ||
    quantity <= 0) {
  throw httpError(400, 'VALIDATION_ERROR');
}
    // Check whether the product exists
    const response = await productClient.get(
      `/products/${product_id}`
    );

    if (response.status === 404) {
      throw httpError(404, 'PRODUCT_NOT_FOUND');
    }

    if (response.status !== 200) {
      throw httpError(502, 'PRODUCT_SERVICE_ERROR');
    }

    const product = response.data;

    // Check stock before adding to cart
    if (quantity > product.stock) {
      throw httpError(409, 'INSUFFICIENT_STOCK');
    }

    // Check whether this product is already in the cart
    const [existing] = await pool.query(
      'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ?',
      [userId, product_id]
    );

    const currentQuantity = existing.length > 0
    ? existing[0].quantity
    : 0;

    if (currentQuantity + quantity > product.stock) {
      throw httpError(409, 'INSUFFICIENT_STOCK');
    }


    if (existing.length > 0) {
      await pool.query(
        'UPDATE cart_items SET quantity = quantity + ? WHERE user_id = ? AND product_id = ?',
        [quantity, userId, product_id]
      );
    } else {
      await pool.query(
        'INSERT INTO cart_items (user_id, product_id, quantity) VALUES (?, ?, ?)',
        [userId, product_id, quantity]
      );
    }

    res.status(201).json({
      message: 'Item added to cart',
      user_id: userId,
      product_id,
      quantity
    });

  } catch (err) {
    next(err);
  }
});


app.patch('/cart/items/:productId', async (req, res, next) => {
  try {
    const userId = req.header('X-User-Id');

    if (!userId) {
      throw httpError(400, 'USER_ID_REQUIRED');
    }

    const productId = Number(req.params.productId);
    const { quantity } = req.body;

    // Validate product ID and quantity
    if (
      !Number.isInteger(productId) ||
      productId <= 0 ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    // Check whether the item exists in this user's cart
    const [existing] = await pool.query(
      'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ?',
      [userId, productId]
    );

    if (existing.length === 0) {
      throw httpError(404, 'CART_ITEM_NOT_FOUND');
    }

    // Update quantity
    await pool.query(
      'UPDATE cart_items SET quantity = ? WHERE user_id = ? AND product_id = ?',
      [quantity, userId, productId]
    );

    res.json({
      message: 'Cart item updated',
      user_id: userId,
      product_id: productId,
      quantity
    });

  } catch (err) {
    next(err);
  }
});


app.delete('/cart/items/:productId', async (req, res, next) => {
  try {
    const userId = req.header('X-User-Id');

    if (!userId) {
      throw httpError(400, 'USER_ID_REQUIRED');
    }

    const productId = Number(req.params.productId);

    if (!Number.isInteger(productId) || productId <= 0) {
      throw httpError(400, 'VALIDATION_ERROR');
    }

    // Check whether the item exists in the user's cart
    const [existing] = await pool.query(
      'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ?',
      [userId, productId]
    );

    if (existing.length === 0) {
      throw httpError(404, 'CART_ITEM_NOT_FOUND');
    }

    // Delete the item
    await pool.query(
      'DELETE FROM cart_items WHERE user_id = ? AND product_id = ?',
      [userId, productId]
    );

    res.json({
      message: 'Cart item deleted',
      user_id: userId,
      product_id: productId
    });

  } catch (err) {
    next(err);
  }
});


app.delete('/cart', async (req, res, next) => {
  try {
    const userId = req.header('X-User-Id');

    if (!userId) {
      throw httpError(400, 'USER_ID_REQUIRED');
    }

    await pool.query(
      'DELETE FROM cart_items WHERE user_id = ?',
      [userId]
    );

    res.json({
      message: 'Cart cleared',
      user_id: userId
    });

  } catch (err) {
    next(err);
  }
});


app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ service: 'cart-service', status: 'UP', db: 'UP' });
  } catch {
    res.status(503).json({ service: 'cart-service', status: 'DOWN', db: 'DOWN' });
  }
});

// TODO Level 2: create src/lib/http.js, then GET /cart, POST /cart/items,
//               PATCH /cart/items/:productId, DELETE /cart/items/:productId, DELETE /cart
// The user comes from header X-User-Id; Product Service is at process.env.PRODUCT_SERVICE_URL









app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR') });
});

(async () => {
  await waitForDb();
  await migrate();
  app.listen(PORT, () => console.log('cart-service listening on :' + PORT));
})();
