const crypto = require('crypto');
const db = require('../database.js');
const { isApiRequest } = require('../utils/security-utils');

/**
 * パスワード変更を検知するため、セッションに保存する照合値
 */
function createAuthStamp(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash)).digest('hex');
}

/**
 * セッションのユーザーをDBと照合し、最新のユーザー名と権限を反映する
 * 削除済み、またはパスワードが変更されたユーザーは未ログインとして扱う
 */
async function resolveSessionUser(req) {
  const sessionUser = req.session?.user;
  if (!sessionUser) return null;

  const { rows } = await db.query(
    'SELECT id, username, password, role FROM admins WHERE id = $1',
    [sessionUser.id]
  );
  const admin = rows[0];
  if (!admin || req.session.authStamp !== createAuthStamp(admin.password)) {
    delete req.session.user;
    delete req.session.authStamp;
    return null;
  }

  req.session.user = { id: admin.id, username: admin.username, role: admin.role || 'admin' };
  return req.session.user;
}

/**
 * 基本認証ミドルウェア
 * セッションのユーザーが現在も有効かチェック
 */
const authMiddleware = async (req, res, next) => {
  try {
    if (await resolveSessionUser(req)) return next();
  } catch (err) {
    return next(err);
  }
  if (isApiRequest(req)) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return res.redirect('/admin/login');
};

/**
 * 管理者専用ミドルウェア
 * role が 'admin' でなければアクセス拒否
 */
const adminOnlyMiddleware = (req, res, next) => {
  const role = req.session?.user?.role || 'editor';
  if (role !== 'admin') {
    if (isApiRequest(req)) {
      return res.status(403).json({ error: 'Admin access required', message: 'この操作は管理者のみ実行できます。' });
    }
    return res.redirect('/admin?error=forbidden');
  }
  return next();
};

function verifyHmacSignature({ bodyRaw, timestamp, signature }) {
  const secret = process.env.WEBHOOK_SECRET || '';
  if (!secret) return false;

  const tol = parseInt(process.env.HMAC_TOLERANCE_SEC || '300', 10);
  const now = Math.floor(Date.now() / 1000);
  const ts = parseInt(String(timestamp || ''), 10);
  if (!ts || Math.abs(now - ts) > tol) return false;

  const m =
    String(signature || '').match(/^sha256=([0-9a-fA-F]{64})$/) ||
    String(signature || '').match(/^([0-9a-fA-F]{64})$/);
  if (!m) return false;
  const gotBuf = Buffer.from(m[1], 'hex');
  if (gotBuf.length !== 32) return false;

  const expBuf = crypto.createHmac('sha256', secret).update(`${ts}.${bodyRaw}`, 'utf8').digest();
  return gotBuf.length === expBuf.length && crypto.timingSafeEqual(gotBuf, expBuf);
}

function webhookAuth(req, res, next) {
  try {
    const secret = process.env.WEBHOOK_SECRET || '';
    if (!secret) return res.status(500).json({ error: 'server misconfigured' });

    const timestamp = req.get('X-Timestamp');
    const signature = req.get('X-Signature');

    // デバッグログ（本番運用中は無効化またはレベル調整）
    // console.log('[Webhook] Received:', { ts: timestamp, len: bodyRaw.length });

    const bodyRaw = Buffer.isBuffer(req.body)
      ? req.body.toString('utf8')
      : JSON.stringify(req.body || {});

    if (!verifyHmacSignature({ bodyRaw, timestamp, signature })) {
      console.warn('[SIG_FAIL] Invalid Signature:', { ts: timestamp, len: bodyRaw.length });
      return res.status(401).json({ error: 'invalid signature' });
    }

    if (Buffer.isBuffer(req.body)) {
      try {
        req.body = JSON.parse(bodyRaw);
      } catch (e) {
        console.error('[Webhook] JSON Parse Error:', e.message);
        return res.status(400).json({ error: 'bad json' });
      }
    }
    return next();
  } catch (e) {
    console.error('[webhookAuth:error]', e);
    return res.status(401).json({ error: 'unauthorized' });
  }
}

module.exports = {
  createAuthStamp,
  resolveSessionUser,
  authMiddleware,
  adminOnlyMiddleware,
  webhookAuth,
};
