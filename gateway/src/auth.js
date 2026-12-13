
const jwt = require('jsonwebtoken');
const config = require('./config');

// ตรวจสอบ Username และ Password
function login(req, res) {
  const { username, password } = req.body;

  // ค้นหาผู้ใช้จาก Demo Users
  const user = config.demoUsers.find(
    (u) =>
      u.username === username &&
      u.password === password
  );

  // ถ้าไม่พบผู้ใช้
  if (!user) {
    return res.status(401).json({
      error: 'INVALID_CREDENTIALS',
    });
  }

  // สร้าง JWT Token
  const token = jwt.sign(
    {
      sub: user.id,
      username: user.username,
      role: user.role,
    },
    config.jwtSecret,
    {
      expiresIn: config.jwtExpiresIn,
    }
  );

  // ส่ง Token กลับไป
  res.json({
    access_token: token,
    token_type: 'Bearer',
    expires_in: config.jwtExpiresIn,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
    },
  });
}

module.exports = { login };
