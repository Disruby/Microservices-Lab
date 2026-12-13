
const crypto = require('node:crypto');

// สร้าง Request ID ให้ทุก Request
function requestId(req, res, next) {
  req.id = req.header('x-request-id') || crypto.randomUUID();

  res.set('X-Request-Id', req.id);

  next();
}

// บันทึกข้อมูล Request ลง Terminal
function accessLog(req, res, next) {
  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const ms =
      Number(process.hrtime.bigint() - start) / 1e6;

    console.log(JSON.stringify({
      time: new Date().toISOString(),
      reqId: req.id,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms: Math.round(ms),
      user: req.user?.sub || null,
      upstream: req.upstream || null,
    }));
  });

  next();
}

module.exports = {
  requestId,
  accessLog,
};
