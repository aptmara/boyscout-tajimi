const bcrypt = require('bcrypt');
const db = require('../database.js');
const { createAuthStamp, resolveSessionUser } = require('../middleware/auth.middleware');
const { logAudit, getClientIP } = require('../middleware/audit.middleware');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const login = asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  console.log('Login attempt for:', username);

  const { rows } = await db.query(
    'SELECT id, username, password, role FROM admins WHERE username = $1',
    [username]
  );
  const admin = rows[0];

  if (!admin) {
    console.log('Login failed: User not found:', username);
    await logAudit({ action: 'login', username: String(username).slice(0, 100), ipAddress: getClientIP(req), status: 'failed' });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const match = await bcrypt.compare(password, admin.password);
  if (!match) {
    console.log('Login failed: Password mismatch for:', username);
    await logAudit({ action: 'login', username: admin.username, ipAddress: getClientIP(req), status: 'failed' });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  // Prevent session fixation
  if (!req.session) {
    console.error('Critical Error: req.session is undefined in login handler');
    return res.status(500).json({ error: 'Server misconfiguration: No session' });
  }

  console.log('Regenerating session for user:', admin.username);
  req.session.regenerate((err) => {
    if (err) {
      console.error('Session regeneration failed:', err);
      return res.status(500).json({ error: 'Login failed: Session error' });
    }

    req.session.user = { id: admin.id, username: admin.username, role: admin.role || 'admin' };
    req.session.authStamp = createAuthStamp(admin.password);
    console.log('Session regenerated successfully. User logged in:', admin.username, 'role:', admin.role);

    req.session.save(async (saveErr) => {
      if (saveErr) {
        console.error('Session save failed:', saveErr);
        return res.status(500).json({ error: 'Login failed: Session save error' });
      }
      await logAudit({ action: 'login', username: admin.username, ipAddress: getClientIP(req) });
      res.json({ message: 'Login successful' });
    });
  });
});

const logout = asyncHandler(async (req, res) => {
  await new Promise((resolve, reject) => {
    req.session.destroy((err) => {
      if (err) {
        console.error('Logout error:', err);
        return reject(new Error('Could not log out'));
      }
      resolve();
    });
  });
  res.clearCookie('connect.sid');
  res.json({ message: 'Logout successful' });
});

const getSession = asyncHandler(async (req, res) => {
  const user = await resolveSessionUser(req);
  if (user) {
    return res.json({ loggedIn: true, user });
  }
  return res.json({ loggedIn: false });
});

module.exports = {
  login,
  logout,
  getSession,
};