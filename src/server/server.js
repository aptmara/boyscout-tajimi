/**
 * server.js (full)
 * - Only entrypoint that loads .env and listens on PORT
 * - Session/Postgres, static, webhooks (raw body), main DB-backed APIs
 * - Mounts /json-api (router from server-json.js) and serves /uploads globally
 */

const { loadEnv } = require("./config/env");
loadEnv();

const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const path = require('path');
const fs = require('fs');
const expressLayouts = require('express-ejs-layouts');
const compression = require('compression'); // Frontend Optimization

// Security Packages
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const csurf = require('csurf');

const db = require('./database.js');
const { logSecretFingerprint } = require('./utils/logSecretFingerprint');
const { resolveSessionSecret } = require('./utils/security-utils');

const app = express();
const isProduction = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
app.use(compression()); // Enable Gzip compression
app.set('trust proxy', 1);

// === Security Middleware ===
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  hsts: isProduction ? {
    maxAge: 15552000,
    includeSubDomains: true,
  } : false,
  referrerPolicy: {
    policy: 'strict-origin-when-cross-origin',
  },
}));
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(), payment=()');
  next();
});
app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://unpkg.com", "https://www.googletagmanager.com"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "blob:", "https:", "https://placehold.co", "https://drive.google.com", "https://*.googleusercontent.com", "https://www.google-analytics.com"], // Allow all HTTPS images to prevent broken user content
      frameSrc: ["'self'", "https://www.google.com", "https://docs.google.com"], // For Google Maps & Forms
      connectSrc: ["'self'", "https://unpkg.com", "https://*.googleapis.com", "https://www.google-analytics.com"], // Sometimes needed for fetching resources
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [],
    },
  })
);

// Rate limiting for login
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // Limit each IP to 10 login requests per windowMs
  message: 'Too many login attempts from this IP, please try again after 15 minutes'
});


// === secret fingerprint (ログ最小限)
logSecretFingerprint('WEBHOOK_SECRET', process.env.WEBHOOK_SECRET);

// ------------------------------
// View Engine Setup (EJS)
// ------------------------------
const projectRoot = path.join(__dirname, '../..');
app.set('view engine', 'ejs');
app.set('views', path.join(projectRoot, 'src', 'views'));
app.use(expressLayouts);
app.set('layout', 'layouts/main');


// ------------------------------
// 静的配信・圧縮など（必要に応じ追加）
// ------------------------------
app.use(express.static(path.join(projectRoot, 'public')));
// app.use(express.static(path.join(projectRoot, 'src', 'views'))); // EJSレンダリングのため削除
app.use(express.static(path.join(projectRoot, 'src', 'js')));
app.use(express.static(path.join(projectRoot, 'src', 'assets')));

// フロントエンドはルート直下の task.txt を直接取得するため、明示的に送信する
app.get('/task.txt', (req, res) => {
  const taskFilePath = path.join(projectRoot, 'task.txt');
  if (!fs.existsSync(taskFilePath)) {
    return res.status(404).type('text/plain').send('Not Found');
  }
  return res.sendFile(taskFilePath);
});

// ------------------------------
// セッション（Postgres or File）
// ------------------------------
let sessionStore;
if (db.useSqlite) {
  const FileStore = require('session-file-store')(session);
  sessionStore = new FileStore({
    path: path.join(__dirname, '../../sessions'),
    ttl: 86400,
  });
  console.log('Using FileStore for sessions.');
} else {
  sessionStore = new pgSession({
    pool: db.pool,
    tableName: 'session',
  });
}

const sessionSecretInfo = resolveSessionSecret(process.env, {
  secretFilePath: path.join(projectRoot, 'sessions', '.session-secret'),
});
if (sessionSecretInfo.source === 'generated') {
  console.warn('[Security] SESSION_SECRET is not set. Using an ephemeral development secret.');
}
if (sessionSecretInfo.source === 'file') {
  console.warn('[Security] SESSION_SECRET is not set. Using the persistent server-side session secret file.');
}

const sessionMiddleware = session({
  store: sessionStore,
  secret: sessionSecretInfo.secret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isProduction,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24, // 1 day
  },
});
app.use(sessionMiddleware);

// ------------------------------
// Webhook Routes (MUST be before global body parsers)
// ------------------------------
// Webhookは生のbodyで署名検証するため、express.json()より前に配置
// Webhook（外部GAS等）：CSRF不要（HMAC認証で保護）、raw bodyで受信
// フォームからの画像添付(Base64)が30MBを超えるケースがあるため50mbまで許容
const { webhookAuth } = require('./middleware/auth.middleware.js');
const webhookRawJson = express.raw({ type: 'application/json', limit: '50mb' });

// Rate limiting for webhooks (1分間に10回まで)
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many requests, please try again later' }
});

// News Webhook
const { newsWebhook } = require('./controllers/news.controller.js');
app.post('/api/news/webhook', webhookLimiter, webhookRawJson, webhookAuth, newsWebhook);

// Activity Webhook
const { activityWebhook } = require('./controllers/activity.controller.js');
app.post('/api/activities/webhook', webhookLimiter, webhookRawJson, webhookAuth, activityWebhook);

// ------------------------------
// Global Body Parsers
// ------------------------------
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// ------------------------------
// CSRF Protection
// ------------------------------
// API endpoints called by external webhooks or public forms might need exclusion,
// but for now we apply globally and allow exclusion via route ordering or shim.
// However, since we have a mix of API and View, we will use it with cookie: false (default uses session).
const csrfProtection = csurf();
// APIの参照系リクエストは検証対象外なので、匿名アクセスでセッションが作られないように除外する
const apiCsrfProtection = (req, res, next) => (
  ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : csrfProtection(req, res, next)
);

// ------------------------------
// 認証ミドルウェア
// ------------------------------
const { authMiddleware } = require('./middleware/auth.middleware.js');

// ================================================================
// News API
// ================================================================
const newsRoutes = require('./routes/news.routes.js');
// Webhookは上部で定義済み（グローバルボディパーサーより前）
app.use('/api/news', apiCsrfProtection, newsRoutes);

// ================================================================
// Activity API
// ================================================================
const activityRoutes = require('./routes/activity.routes.js');
// Webhookは上部で定義済み（グローバルボディパーサーより前）
app.use('/api/activities', apiCsrfProtection, activityRoutes);

// ================================================================
// Settings API
// ================================================================
const settingsRoutes = require('./routes/settings.routes.js');
const { getPublicSettings } = require('./controllers/settings.controller.js');
app.use('/api/settings', apiCsrfProtection, settingsRoutes);
// 既存フロントエンド資産は /api/public-settings を参照しているため、後方互換のために公開設定用エイリアスを追加
app.get('/api/public-settings', getPublicSettings);

// ================================================================
// Admin API (Backup, etc)
// ================================================================
const adminRoutes = require('./routes/admin.routes.js');
app.use('/api/admin', apiCsrfProtection, adminRoutes);

// ================================================================
// Users Management API (Admin Only)
// ================================================================
const usersRoutes = require('./routes/users.routes.js');
app.use('/api/users', apiCsrfProtection, usersRoutes);

// ================================================================
// Auth API
// ================================================================
const authRoutes = require('./routes/auth.routes.js');
// Login needs rate limit and CSRF
app.use('/api/login', loginLimiter, apiCsrfProtection);
app.use('/api', apiCsrfProtection, authRoutes); // Mount at /api to handle /api/login, /api/logout, etc.

// ================================================================


// ================================================================
// Contact API
// ================================================================
const contactRoutes = require('./routes/contact.routes.js');
// Contact form is public POST. It needs CSRF.
// Using session-based CSRF requires the user to visit the page strictly first to get a token.
app.use('/api/contact', apiCsrfProtection, contactRoutes);

// ------------------------------
// Admin UI Routes
// ------------------------------
app.get('/admin', csrfProtection, (req, res) => {
  // Render EJS with CSRF token, using no layout or a dedicated admin layout if preferred.
  // The original was app.html. We use 'admin/app' (admin/app.ejs).
  res.render('admin/app', {
    layout: false, // Don't use the public site layout
    csrfToken: req.csrfToken()
  });
});
app.get('/admin/login', csrfProtection, (req, res) => {
  res.render('admin/login', {
    layout: false,
    csrfToken: req.csrfToken()
  });
});

// ================================================================
// Settings Middleware (All Views)
// ================================================================
const { loadSiteSettings } = require('./middleware/siteConfig.middleware.js');
function attachContactViewCsrf(req, res, next) {
  const needsCsrfToken = req.path === '/contact' || req.path === '/contact.html';
  if (!needsCsrfToken) return next();

  return csrfProtection(req, res, (err) => {
    if (err) return next(err);
    res.locals.csrfToken = req.csrfToken();
    return next();
  });
}

// ================================================================
// Sitemap Route (SEO)
// ================================================================
const sitemapRoutes = require('./routes/sitemap.routes.js');
// サイトマップにもsiteConfig設定を読み込む
app.use('/', loadSiteSettings, sitemapRoutes);

// ================================================================
// View Routes (SSR Pages)
// ================================================================
const viewRoutes = require('./routes/view.routes.js');
// Public view routes should stay cacheable; only pages with forms receive CSRF tokens.
app.use('/', loadSiteSettings, attachContactViewCsrf, viewRoutes);

// ================================================================
// 404 Handling (Must be before Global Error Handler)
// ================================================================
app.use((req, res, next) => {
  // API routes return JSON
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'not_found', message: 'API endpoint not found' });
  }
  // View routes render 404 page
  res.status(404).render('errors/404');
});

// ================================================================
// Global Error Handler (Must be the last middleware)
// ================================================================
const { errorHandler } = require('./middleware/error.middleware.js');
app.use(errorHandler);

// ------------------------------
// /uploads を mount（画像配信）
// ------------------------------
// publicディレクトリは既に静的配信されているが、uploadsフォルダの存在確認と作成を行う
const UPLOAD_DIR = path.join(projectRoot, 'public', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}
// 追加のマウントは不要（publicがルートマウントされているため）ですが、
// 明示的にキャッシュコントロール等をしたい場合は以下のようにしても良い。
// 今回はpublicの設定（特にないのでデフォルト）に任せるか、以下を残すならパスを修正。
app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '7d',
  immutable: false, // アップロード画像は変更される可能性があるためfalse推奨だが一意なファイル名ならtrueでも可
}));

// ------------------------------
// 起動シーケンス
// ------------------------------
async function bootstrap() {
  try {
    // 1. DB Setup
    await db.setupDatabase();

    // 2. Migration (URL形式変換)
    const { runMigration } = require('./migrations/convert-drive-urls.js');
    try {
      await runMigration();
    } catch (err) {
      console.error('!!! Data migration for URL conversion failed !!!', err);
      // Continue even if migration fails in dev
    }

    // 3. Start Server (先にサーバーを起動)
    startServer(app);

    // 4. Background: Google Drive画像をローカルにダウンロード
    // サーバー起動後にバックグラウンドで実行（サーバー起動をブロックしない）
    const { runMigration: localizeDriveImages } = require('./migrations/localize-drive-images.js');
    localizeDriveImages().catch(err => {
      console.error('[LocalizeDrive] Background migration failed:', err);
    });

  } catch (e) {
    console.error('Failed to start server:', e);
    process.exit(1);
  }
}

// ------------------------------
// 起動（唯一の listen ）
// ------------------------------
function startServer(app) {
  const port = Number(process.env.PORT || 10000);
  const host = process.env.HOST || '0.0.0.0';
  const server = app.listen(port, host, () => {
    console.log(`Server is running on http://${host}:${port}`);
    console.log(`env.PORT=${process.env.PORT ?? 'undefined'}`);
  });
  return server;
}

bootstrap();
