const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  isApiRequest,
  resolveSessionSecret,
  extractGoogleMapsEmbedUrl,
  buildGoogleMapsEmbedHtml,
} = require('../src/server/utils/security-utils');
const { generateFullJsonLD } = require('../src/server/utils/seo-helpers');
const {
  isAllowedImageUrl,
  sanitizePayload,
  sanitizePlainText,
} = require('../src/server/utils/simple-sanitizer');
const db = require('../src/server/database');
const { deleteImages } = require('../src/server/utils/imageDownloader');
const {
  authMiddleware,
  adminOnlyMiddleware,
  createAuthStamp,
} = require('../src/server/middleware/auth.middleware');

function createResponseRecorder() {
  return {
    statusCode: null,
    jsonBody: null,
    redirectTarget: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.jsonBody = body;
      return this;
    },
    redirect(target) {
      this.redirectTarget = target;
      return this;
    },
  };
}

test('isApiRequest detects mounted API routes from originalUrl', () => {
  assert.equal(isApiRequest({
    path: '/audit-logs',
    baseUrl: '/api/admin',
    originalUrl: '/api/admin/audit-logs',
  }), true);
  assert.equal(isApiRequest({
    path: '/admin',
    baseUrl: '',
    originalUrl: '/admin',
  }), false);
});

test('authMiddleware returns JSON 401 for API requests even when router is mounted', async () => {
  const req = {
    path: '/audit-logs',
    baseUrl: '/api/admin',
    originalUrl: '/api/admin/audit-logs',
    session: null,
  };
  const res = createResponseRecorder();

  await authMiddleware(req, res, () => {
    throw new Error('next should not be called');
  });

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.jsonBody, { error: 'Authentication required' });
  assert.equal(res.redirectTarget, null);
});

test('adminOnlyMiddleware returns JSON 403 for non-admin API requests', () => {
  const req = {
    path: '/summary',
    baseUrl: '/api/admin',
    originalUrl: '/api/admin/summary',
    session: { user: { role: 'editor' } },
  };
  const res = createResponseRecorder();

  adminOnlyMiddleware(req, res, () => {
    throw new Error('next should not be called');
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.jsonBody.error, 'Admin access required');
});

test('resolveSessionSecret prefers env and uses deterministic file fallback in production', () => {
  assert.equal(resolveSessionSecret({
    NODE_ENV: 'development',
    SESSION_SECRET: ' dev-secret ',
  }).secret, 'dev-secret');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tajimi-session-secret-'));
  const secretFilePath = path.join(tempDir, '.session-secret');

  const firstResult = resolveSessionSecret(
    { NODE_ENV: 'production' },
    { secretFilePath }
  );
  const secondResult = resolveSessionSecret(
    { NODE_ENV: 'production' },
    { secretFilePath }
  );

  assert.equal(firstResult.source, 'file');
  assert.equal(secondResult.source, 'file');
  assert.match(firstResult.secret, /^[a-f0-9]{64}$/);
  assert.equal(secondResult.secret, firstResult.secret);
  assert.equal(fs.readFileSync(secretFilePath, 'utf8').trim(), firstResult.secret);
  assert.match(resolveSessionSecret({ NODE_ENV: 'development' }).secret, /^[a-f0-9]{64}$/);
});

test('Google Maps helper extracts only safe embed URLs', () => {
  const embedHtml = '<iframe src="https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d123" width="600"></iframe>';
  assert.equal(
    extractGoogleMapsEmbedUrl(embedHtml),
    'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d123'
  );
  assert.equal(extractGoogleMapsEmbedUrl('https://evil.example.com/maps/embed?pb=123'), '');
  assert.match(buildGoogleMapsEmbedHtml(embedHtml), /^<iframe src="https:\/\/www\.google\.com\/maps\/embed\?pb=/);
});

test('sanitizePayload strips active content while preserving safe placeholders', () => {
  const payload = sanitizePayload({
    title: '<img src=x onerror=alert(1)>Title',
    content: '<p onclick="evil()">Hi<script>alert(1)</script><img src="https://example.com/a.png" data-image-index="0" onerror="x"><a href="javascript:alert(1)" target="_blank">x</a><a href="/safe" target="_blank">safe</a></p>',
  });

  assert.equal(sanitizePlainText('<b>hello</b>'), 'hello');
  assert.match(payload.title, /^Title$/);
  assert.ok(payload.content.includes('<p>Hi'));
  assert.ok(payload.content.includes('data-image-index="0"'));
  assert.ok(payload.content.includes('<a href="/safe" target="_blank" rel="noopener noreferrer">safe</a>'));
  assert.ok(!payload.content.includes('<script'));
  assert.ok(!payload.content.includes('onerror'));
  assert.ok(!payload.content.includes('onclick'));
  assert.ok(!payload.content.includes('javascript:'));
});

test('sanitizePayload rejects javascript URLs hidden with control characters', () => {
  for (const url of ['java\tscript:alert(1)', 'java\nscript:alert(1)', 'java\rscript:alert(1)', '\u0001javascript:alert(1)', ' \u0000java\tscript:alert(1)']) {
    const { content } = sanitizePayload({ content: `<a href="${url}">x</a>` });
    assert.equal(content, '<a>x</a>', JSON.stringify(url));
  }
  for (const url of ['https://example.com/a?b=1', 'mailto:a@example.com', '/news/1', '#top', 'news/1']) {
    assert.equal(sanitizePayload({ content: `<a href="${url}">x</a>` }).content, `<a href="${url}">x</a>`);
  }
});

test('deleteImages only deletes files inside uploads', async (t) => {
  const publicDir = path.join(__dirname, '../public');
  const inside = path.join(publicDir, 'uploads', `test-${process.pid}.webp`);
  const outside = path.join(publicDir, `test-${process.pid}.txt`);
  t.after(() => [inside, outside].forEach((file) => fs.rmSync(file, { force: true })));
  fs.writeFileSync(inside, 'x');
  fs.writeFileSync(outside, 'x');

  await deleteImages([`/uploads/../${path.basename(outside)}`, `/uploads/${path.basename(inside)}`]);

  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.existsSync(inside), false);
});

test('authMiddleware rechecks the user in the database', async (t) => {
  let rows;
  t.mock.method(db, 'query', async () => ({ rows }));
  const run = async () => {
    const req = {
      originalUrl: '/api/news',
      session: { user: { id: 1, username: 'a', role: 'admin' }, authStamp: createAuthStamp('hash') },
    };
    const res = createResponseRecorder();
    let passed = false;
    await authMiddleware(req, res, () => { passed = true; });
    return { passed, status: res.statusCode, user: req.session.user };
  };

  rows = [{ id: 1, username: 'a', password: 'hash', role: 'editor' }];
  assert.deepEqual(await run(), { passed: true, status: null, user: { id: 1, username: 'a', role: 'editor' } });
  rows = [{ id: 1, username: 'a', password: 'new-hash', role: 'admin' }];
  assert.deepEqual(await run(), { passed: false, status: 401, user: undefined });
  rows = [];
  assert.deepEqual(await run(), { passed: false, status: 401, user: undefined });
});

test('sanitizePayload drops values it cannot sanitize', () => {
  const script = '<script>alert(1)</script>';
  const payload = sanitizePayload({ title: [script], content: [script], category: { a: script }, unit: ['cub', `boy${script}`] });
  assert.equal(payload.title, undefined);
  assert.equal(payload.content, undefined);
  assert.equal(payload.category, undefined);
  assert.deepEqual(payload.unit, ['cub', 'boy']);
  assert.equal(sanitizePayload({ category: null }).category, null);
});

test('JSON-LD cannot close its script element', () => {
  const name = '</script><script>alert(1)</script>';
  const json = generateFullJsonLD('/news/1', {}, [{ name, url: '/news/1' }]);
  assert.ok(!json.includes('<'));
  assert.ok(JSON.stringify(JSON.parse(json)).includes(name));
});

test('isAllowedImageUrl accepts only http(s) and uploads paths', () => {
  for (const url of ['https://example.com/a.jpg', 'http://example.com/a.jpg', '/uploads/webhook/a.webp']) {
    assert.equal(isAllowedImageUrl(url), true, url);
  }
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '/uploads/../../.env', '/etc/passwd', '"><script>', '', null, {}]) {
    assert.equal(isAllowedImageUrl(url), false, String(url));
  }
});
