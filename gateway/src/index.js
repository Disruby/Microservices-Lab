
// TODO Level 3: config.js (route table), middleware.js (X-Request-Id + JSON access log),
//               proxy.js (reverse proxy to PRODUCT_SERVICE_URL, CART_SERVICE_URL, ORDER_SERVICE_URL)
// TODO Level 4: POST /auth/login (JWT), authorize middleware, rate limit, aggregated GET /health

require('dotenv').config();

const {
  authenticateToken,
  requireRole,
} = require('./authMiddleware');

const rateLimit = require('express-rate-limit');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { login } = require('./auth');

const config = require('./config');
const { requestId, accessLog } = require('./middleware');
const { proxyTo } = require('./proxy');

const app = express();

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: config.rateLimit.max,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'TOO_MANY_REQUESTS'
  }
});

const loginLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: config.rateLimit.loginMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'TOO_MANY_LOGIN_ATTEMPTS'
  }
});

// ปิดการแสดงข้อมูล Express
app.disable('x-powered-by');

// Security middleware
app.use(helmet());
app.use(cors());

// Request ID และ Access Log
app.use(requestId);
app.use(accessLog);

// อ่าน JSON จาก Request
app.use(express.json({ limit: '100kb' }));

app.use('/auth/login', loginLimiter);
app.use('/api', apiLimiter);

// Login API
app.post('/auth/login', login);

// Gateway Health Check
app.get('/healthz', (req, res) => {
  res.json({ status: 'UP' });
});

app.get('/health', async (req, res) => {
  const services = {
    product: config.services.product,
    cart: config.services.cart,
    order: config.services.order,
  };

  const results = await Promise.all(
    Object.entries(services).map(async ([name, url]) => {
      try {
        const response = await fetch(`${url}/health`, {
          signal: AbortSignal.timeout(config.upstreamTimeoutMs),
        });

        return {
          status: response.ok ? 'UP' : 'DOWN',
        };
      } catch (error) {
        return {
          status: 'DOWN',
        };
      }
    })
  );

  const health = Object.fromEntries(
    Object.keys(services).map((name, index) => [
      name,
      results[index],
    ])
  );

  const allUp = Object.values(health).every(
    (service) => service.status === 'UP'
  );

  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'UP' : 'DEGRADED',
    services: health,
  });
});



// ส่ง Request ไปยังแต่ละ Microservice

for (const route of config.routes) {
  const proxy = proxyTo(route);

  app.use(route.prefix, (req, res, next) => {
    const access = route.access(req);

    if (access === 'public') {
      return next();
    }

    authenticateToken(req, res, () => {
      if (access === 'admin') {
        return requireRole('admin')(req, res, next);
      }

      if (access === 'user') {
        return requireRole('user', 'admin')(req, res, next);
      }

      return res.status(403).json({ error: 'FORBIDDEN' });
    });
  }, proxy);
}


// ถ้าไม่พบ Route
app.use((req, res) => {
  res.status(404).json({
    error: 'ROUTE_NOT_FOUND',
  });
});

// Error Handler
app.use((err, req, res, next) => {
  const status = err.status || 500;

  res.status(status).json({
    error: status < 500
      ? 'BAD_REQUEST'
      : 'INTERNAL_ERROR',
  });
});

// Start API Gateway
app.listen(config.port, () => {
  console.log(`api-gateway listening on :${config.port}`);
});

