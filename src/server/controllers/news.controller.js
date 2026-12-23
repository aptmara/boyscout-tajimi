const db = require('../database.js');
const News = require('../models/news.model');
const { normalizeSlug, normalizeTags, normalizeUnits } = require('../utils/formatters.js');
const { isAllowedImageUrl, sanitizePayload } = require('../utils/simple-sanitizer.js');
const { getClientIP, withAuditTransaction } = require('../middleware/audit.middleware');

// Utility to wrap async route handlers and catch errors
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const getAllNews = asyncHandler(async (req, res) => {
  const { page = 1, limit = 9 } = req.query;

  const { items, total } = await News.findAll(req.query);

  const p = parseInt(page, 10) || 1;
  const lim = parseInt(limit, 10) || 9;

  return res.json({
    items,
    total,
    page: p,
    limit: lim,
    totalPages: total > 0 ? Math.ceil(total / lim) : 1,
  });
});

const getNewsById = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT id, title, content, image_urls, category, unit, tags, created_at
     FROM news
     WHERE id = $1`,
    [req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'News not found' });

  // SQLiteではJSON文字列として保存されているため、配列にパース
  const item = rows[0];
  if (db.useSqlite) {
    if (typeof item.image_urls === 'string') {
      try {
        item.image_urls = JSON.parse(item.image_urls);
      } catch {
        item.image_urls = [];
      }
    }
    if (typeof item.tags === 'string') {
      try {
        item.tags = JSON.parse(item.tags);
      } catch {
        item.tags = [];
      }
    }
  }

  return res.json(item);
});

const createNews = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, images = [], category = null, unit = null, tags = [] } = safeBody;
  if (!title || !content)
    return res.status(400).json({ error: 'Title and content are required' });
  if (Array.isArray(images) && !images.every(isAllowedImageUrl)) {
    return res.status(400).json({ error: '画像URLは https:// または /uploads/ で始まるものを指定してください。' });
  }

  const urls = Array.isArray(images) ? images : [];
  const uni = normalizeUnits(unit);
  const tgs = normalizeTags(tags);
  const created = await withAuditTransaction({
    action: 'news_created',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: ({ id }) => JSON.stringify({ resource: 'news', id, title })
  }, async (query) => {
    const sql = db.useSqlite
      ? `INSERT INTO news (title, content, image_urls, category, unit, tags, display_date)
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
         RETURNING id`
      : `INSERT INTO news (title, content, image_urls, category, unit, tags, display_date)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, CURRENT_TIMESTAMP)
         RETURNING id`;
    const { rows } = await query(
      sql,
      [title, content, JSON.stringify(urls), category, uni, JSON.stringify(tgs)]
    );
    return { id: rows[0].id };
  });
  res.status(201).json({ id: created.id, message: 'Created' });
});

const updateNews = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, images, category, unit, tags } = safeBody;
  if (!title || !content) {
    return res.status(400).json({ error: 'Title and content are required' });
  }
  if (Array.isArray(images) && !images.every(isAllowedImageUrl)) {
    return res.status(400).json({ error: '画像URLは https:// または /uploads/ で始まるものを指定してください。' });
  }

  const updates = {
    title: title,
    content: content,
    category: category,
    unit: normalizeUnits(unit),
  };
  if (images !== undefined) {
    updates.image_urls = JSON.stringify(Array.isArray(images) ? images : []);
  }
  if (tags !== undefined) {
    updates.tags = JSON.stringify(normalizeTags(tags));
  }

  const setClauses = [];
  const params = [];
  let i = 1;
  for (const [key, value] of Object.entries(updates)) {
    setClauses.push(`${key} = $${i++}`);
    params.push(value);
  }

  if (setClauses.length === 0) {
    return res.status(400).json({ error: 'No update fields provided' });
  }

  params.push(req.params.id);
  const sql = `UPDATE news SET ${setClauses.join(', ')} WHERE id = $${i}`;

  const updated = await withAuditTransaction({
    action: 'news_updated',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: JSON.stringify({ resource: 'news', id: req.params.id, title })
  }, async (query) => {
    const { rowCount } = await query(sql, params);
    return rowCount > 0 ? { id: req.params.id } : null;
  });

  if (!updated) {
    return res.status(404).json({ error: 'News not found' });
  }
  res.json({ id: req.params.id, message: 'Updated' });
});

const deleteNews = asyncHandler(async (req, res) => {
  const deleted = await withAuditTransaction({
    action: 'news_deleted',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: ({ item }) => JSON.stringify({ resource: 'news', id: item.id, title: item.title })
  }, async (query) => {
    const selectSql = db.useSqlite
      ? 'SELECT id, title, image_urls FROM news WHERE id = $1'
      : 'SELECT id, title, image_urls FROM news WHERE id = $1 FOR UPDATE';
    const { rows } = await query(selectSql, [req.params.id]);
    if (rows.length === 0) return null;

    const { rowCount } = await query('DELETE FROM news WHERE id = $1', [req.params.id]);
    if (rowCount === 0) return null;
    return { item: rows[0] };
  });
  if (!deleted) return res.status(404).json({ error: 'News not found' });

  // 関連画像を削除（バックグラウンド）
  if (deleted.item.image_urls) {
    let imageUrls = [];
    if (Array.isArray(deleted.item.image_urls)) {
      imageUrls = deleted.item.image_urls;
    } else if (typeof deleted.item.image_urls === 'string') {
      try {
        imageUrls = JSON.parse(deleted.item.image_urls);
      } catch {
        imageUrls = [];
      }
    }
    deleteImages(imageUrls).catch(err =>
      console.error('[DeleteNews] Image cleanup failed:', err)
    );
  }

  res.status(204).send();
});

const { deleteImages } = require('../utils/imageDownloader');
const { FILE_CONVERTERS, buildWebhookArticle } = require('../utils/webhook-content');

const newsWebhook = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, category, unit, tags } = safeBody;
  const fileKeys = Object.keys(FILE_CONVERTERS).filter((key) => Object.hasOwn(safeBody, key));
  if (fileKeys.length > 1) return res.status(400).json({ error: 'multiple_files' });
  const hasFile = fileKeys.length === 1;
  if (!title || (!content && !hasFile)) return res.status(400).json({ error: 'invalid_payload' });

  // 画像をローカルに保存し、プレースホルダーを置換（添付ファイルがあれば変換も行う）
  const article = await buildWebhookArticle(safeBody);
  if (!article.ok) return res.status(article.status).json({ error: article.error });
  const { content: processedContent, imgs } = article;

  const cat = (category && String(category).trim()) || '未分類';
  const uni = normalizeUnits(unit);
  const tgs = normalizeTags(tags);

  try {
    await withAuditTransaction({
      action: 'news_created',
      username: 'webhook',
      ipAddress: getClientIP(req),
      details: ({ id }) => JSON.stringify({ resource: 'news', id, title: String(title) })
    }, async (query) => {
      const sql = db.useSqlite
        ? `INSERT INTO news (title, content, image_urls, category, unit, tags, display_date)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
           RETURNING id`
        : `INSERT INTO news (title, content, image_urls, category, unit, tags, display_date)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, CURRENT_TIMESTAMP)
           RETURNING id`;
      const { rows } = await query(
        sql,
        [String(title), processedContent, JSON.stringify(imgs), cat, uni || null, JSON.stringify(tgs)]
      );
      return { id: rows[0].id };
    });
  } catch (error) {
    if (hasFile) await deleteImages(imgs);
    throw error;
  }
  return res.status(201).json({ ok: true });
});

/**
 * フィルターオプションを取得（実際のデータから集計）
 */
const getNewsFilters = asyncHandler(async (req, res) => {
  // カテゴリ
  const catResult = await db.query(`
    SELECT DISTINCT category FROM news 
    WHERE category IS NOT NULL AND category != '' 
    ORDER BY category
  `);

  // 隊（カンマ区切りを展開）
  const unitResult = await db.query(`
    SELECT DISTINCT TRIM(u) as unit 
    FROM news, unnest(string_to_array(unit, ',')) AS u 
    WHERE unit IS NOT NULL AND unit != ''
    ORDER BY unit
  `);

  // タグ（JSONB配列を展開）
  const tagResult = await db.query(`
    SELECT DISTINCT tag 
    FROM news, jsonb_array_elements_text(tags) AS tag 
    WHERE jsonb_array_length(tags) > 0
    ORDER BY tag
  `);

  return res.json({
    categories: catResult.rows.map(r => r.category),
    units: unitResult.rows.map(r => r.unit),
    tags: tagResult.rows.map(r => r.tag)
  });
});

module.exports = {
  getAllNews,
  getNewsById,
  createNews,
  updateNews,
  deleteNews,
  newsWebhook,
  getNewsFilters,
};
