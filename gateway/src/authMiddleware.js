
const jwt = require('jsonwebtoken');
const config = require('./config');

// ตรวจสอบ JWT Token
function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;

  // ตรวจสอบว่ามี Bearer Token หรือไม่
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'TOKEN_REQUIRED',
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    // ตรวจสอบ Token ด้วย Secret Key
    const decoded = jwt.verify(token, config.jwtSecret);

    // เก็บข้อมูล User ไว้ใน Request
    req.user = decoded;

    next();
  } catch (err) {
    return res.status(401).json({
      error: 'INVALID_OR_EXPIRED_TOKEN',
    });
  }
}

// ตรวจสอบ Role ของผู้ใช้
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: 'FORBIDDEN',
      });
    }

    next();
  };
}

module.exports = {
  authenticateToken,
  requireRole,
};
