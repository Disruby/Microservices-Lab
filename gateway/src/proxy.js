
const config = require('./config');

// กำหนด Header ที่อนุญาตให้ส่งต่อไปยัง Service
const PASS_THROUGH = [
  'content-type',
  'accept',
  'idempotency-key',
  'x-simulate-payment',
];

function proxyTo(route) {
  const base = config.services[route.service];

  return async (req, res) => {
    // แปลง URL จาก Gateway ให้เป็น URL ของ Service ปลายทาง
    const target = new URL(
      route.upstreamPrefix +
        req.originalUrl.slice(route.prefix.length),
      base
    );

    // ป้องกันการเรียก URL ที่อยู่นอกเส้นทางที่อนุญาต
    if (!target.pathname.startsWith(route.upstreamPrefix)) {
      return res.status(400).json({ error: 'BAD_PATH' });
    }

    // เตรียม Header ที่จะส่งต่อ
    const headers = {
      'x-request-id': req.id,
    };

    for (const h of PASS_THROUGH) {
      if (req.headers[h]) {
        headers[h] = req.headers[h];
      }
    }

    if (req.user) {
      headers['x-user-id'] = req.user.sub;
      headers['x-user-role'] = req.user.role;
    }

    const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);

    req.upstream = route.service;

    try {
      // ส่ง Request ไปยัง Service ปลายทาง
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });

      // ส่ง Status Code กลับไปให้ Client
      res.status(upstream.status);

      // ส่ง Header บางตัวกลับไปด้วย
      for (const h of ['content-type', 'idempotent-replayed']) {
        const v = upstream.headers.get(h);

        if (v) {
          res.set(h, v);
        }
      }

      // ส่ง Response Body กลับไป
      res.send(Buffer.from(await upstream.arrayBuffer()));

    } catch (err) {
      const timeout = err.name === 'TimeoutError';

      res.status(timeout ? 504 : 503).json({
        error: timeout
          ? 'GATEWAY_TIMEOUT'
          : 'SERVICE_UNAVAILABLE',
        service: route.service,
      });
    }
  };
}

module.exports = { proxyTo };
