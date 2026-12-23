const db = require('../database.js');
const SITE_CONFIG = require('../utils/siteConfigKeys.js');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { getClientIP, logAudit } = require('../middleware/audit.middleware');
const {
  buildGoogleMapsEmbedHtml,
  extractGoogleMapsEmbedUrl,
} = require('../utils/security-utils');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const PUBLIC_SETTING_KEYS = Object.entries(SITE_CONFIG.KEYS)
  .filter(([, config]) => config.public !== false)
  .map(([key]) => key);
const PUBLIC_SETTING_KEY_SET = new Set(PUBLIC_SETTING_KEYS);
const PUBLIC_SETTING_QUERY_KEYS = Array.from(new Set([...PUBLIC_SETTING_KEYS, 'contact_map_embed_html']));

// 全設定を取得し、グループごとに構造化して返す（管理画面用）
const getSettings = asyncHandler(async (req, res) => {
  const { rows } = await db.query('SELECT key, value FROM site_settings ORDER BY key ASC');

  // DBの値をマップ化
  const settingsMap = {};
  for (const r of rows) settingsMap[r.key] = r.value ?? '';

  // 定義ファイルに基づいてレスポンスを構築
  const structuredSettings = {};

  // キー定義にあるものを優先
  Object.keys(SITE_CONFIG.KEYS).forEach(key => {
    const config = SITE_CONFIG.KEYS[key];
    const group = config.group;
    if (!structuredSettings[group]) structuredSettings[group] = [];

    structuredSettings[group].push({
      key: key,
      value: settingsMap[key] || '', // DBにない場合は空文字
      ...config // label, type, etc.
    });
  });

  // DBにはあるが定義ファイルにないもの（カスタム設定など）は 'CUSTOM' グループへ
  const definedKeys = new Set(Object.keys(SITE_CONFIG.KEYS));
  for (const r of rows) {
    if (!definedKeys.has(r.key)) {
      if (!structuredSettings['CUSTOM']) structuredSettings['CUSTOM'] = [];
      structuredSettings['CUSTOM'].push({
        key: r.key,
        value: r.value,
        type: 'text',
        label: r.key,
        group: 'CUSTOM'
      });
    }
  }

  // フラットなオブジェクト（旧互換性またはEJS直接利用用）
  const flatSettings = { ...settingsMap };

  // 管理画面APIでは常に構造化されたレスポンスを返す
  // (fetchWithAuthからの呼び出しでは正しいAcceptヘッダーが設定されない場合があるため)
  return res.status(200).json({
    groups: SITE_CONFIG.GROUPS,
    settings: structuredSettings,
    flat: flatSettings
  });
});

// 公開用の設定を取得（フロントエンド用）- 変更なしだがキー定義ファイルのリストを使用するように修正推奨
// 今回は既存実装を維持しつつ、定義ファイルにあるキーは全て公開しても良いか判断が必要。
// 一旦既存のリストを維持します。
const getPublicSettings = asyncHandler(async (req, res) => {
  if (PUBLIC_SETTING_QUERY_KEYS.length === 0) return res.json({});

  const placeholders = PUBLIC_SETTING_QUERY_KEYS.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await db.query(
    `SELECT key, value FROM site_settings WHERE key IN (${placeholders})`,
    PUBLIC_SETTING_QUERY_KEYS
  );

  const obj = {};
  for (const r of rows) {
    if (r.key === 'contact_map_embed_html') {
      const embedUrl = extractGoogleMapsEmbedUrl(r.value);
      if (embedUrl) obj.contact_map_embed_url = embedUrl;
      continue;
    }
    if (!PUBLIC_SETTING_KEY_SET.has(r.key)) continue;
    obj[r.key] = r.value ?? '';
  }

  // 画像がない場合のプレースホルダー処理などはフロントエンドで行う
  return res.status(200).json(obj);
});

const updateSettings = asyncHandler(async (req, res) => {
  const body = req.body;

  // Debug log
  console.log('[updateSettings] Received body:', typeof body, Array.isArray(body) ? 'Array' : 'Object');

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    console.error('[updateSettings] Invalid payload');
    return res.status(400).json({ error: 'invalid_payload' });
  }

  let client;
  try {
    client = await db.getClient();
    await client.query('BEGIN');

    const allowedKeys = new Set(Object.keys(SITE_CONFIG.KEYS));
    const updatedKeys = [];

    for (const [key, value] of Object.entries(body)) {
      if (typeof key !== 'string' || !key.length) {
        continue;
      }

      // Prevent Mass Assignment: Only allow predefined keys
      if (!allowedKeys.has(key)) {
        console.warn(`[Security] Attempted to update unauthorized setting key: ${key}`);
        continue;
      }

      const rawValue = (value === null || value === undefined) ? '' : String(value);
      const val = key === 'contact_map_embed_html'
        ? buildGoogleMapsEmbedHtml(rawValue)
        : rawValue;

      await client.query(
        `INSERT INTO site_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, val]
      );
      updatedKeys.push(key);
    }

    if (updatedKeys.length > 0) {
      await client.query(
        `INSERT INTO audit_logs (action, username, ip_address, details, status, created_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        ['settings_updated', req.session?.user?.username || 'unknown', getClientIP(req), JSON.stringify({ keys: updatedKeys }), 'success']
      );
    }

    await client.query('COMMIT');
    console.log(`[updateSettings] Successfully updated ${updatedKeys.length} settings.`);

    // 常にJSONを返す（SPA管理画面用）
    return res.status(200).json({ ok: true, message: 'Settings updated successfully' });

  } catch (e) {
    console.error('[updateSettings] Transaction Error:', e);
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { console.error('Rollback error:', rbErr); }
    }
    // 500エラーを投げずにJSONでエラーを返す方がフロントエンドに優しい
    return res.status(500).json({ error: 'database_error', details: e.message });
  } finally {
    if (client) client.release();
  }
});

// 画像アップロードAPI
const uploadImage = asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  // GPSなどのメタデータを除くため、向きを補正して同じ形式で保存し直す
  try {
    const image = await sharp(await fs.promises.readFile(req.file.path), { animated: true })
      .autoOrient()
      .toBuffer();
    await fs.promises.writeFile(req.file.path, image);
  } catch (err) {
    console.error('[uploadImage] Image processing failed:', err.message);
    await fs.promises.unlink(req.file.path);
    return res.status(400).json({ error: 'invalid_image', message: '画像を処理できませんでした。別の画像をお試しください。' });
  }

  // ファイルのURLパスを生成 (例: /uploads/filename.jpg)
  const fileUrl = `/uploads/${req.file.filename}`;
  const key = req.body.key; // 設定キー（例: 'index_hero_image_url'）

  // キーが指定されていれば、DBも更新する
  if (key && Object.keys(SITE_CONFIG.KEYS).includes(key)) {
    const client = await db.getClient();
    try {
      await client.query(
        `INSERT INTO site_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, fileUrl]
      );
    } finally {
      client.release();
    }
    await logAudit({
      action: 'settings_updated',
      username: req.session?.user?.username || 'unknown',
      ipAddress: getClientIP(req),
      details: JSON.stringify({ keys: [key] })
    });
  }

  return res.status(200).json({ ok: true, url: fileUrl, key: key });
});

module.exports = {
  getSettings,
  getPublicSettings,
  updateSettings,
  uploadImage,
};
