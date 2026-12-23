const db = require('../database.js');
const { normalizeSlug, normalizeTags, normalizeUnits } = require('../utils/formatters.js');
const { isAllowedImageUrl, sanitizePayload } = require('../utils/simple-sanitizer.js');
const { getClientIP, withAuditTransaction } = require('../middleware/audit.middleware');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const getAllActivities = asyncHandler(async (req, res) => {
  const { category, unit, tags, tags_any, limit, offset } = req.query || {};
  const lim = Math.min(parseInt(limit || '20', 10), 100);
  const off = Math.max(parseInt(offset || '0', 10), 0);

  const where = [];
  const params = [];
  if (category && String(category).trim()) {
    params.push(String(category).trim());
    where.push(`category = $${params.length}`);
  }
  if (unit && String(unit).trim()) {
    // unit複数選択対応: カンマ区切りで検索（部分一致）
    const normalizedUnit = normalizeSlug(unit);
    params.push('%' + normalizedUnit + '%');
    where.push(`unit LIKE $${params.length}`);
  }
  if (tags && String(tags).trim()) {
    const t = normalizeTags(tags);
    if (t.length) {
      params.push(JSON.stringify(t));
      where.push(`tags @> $${params.length}::jsonb`);
    }
  }
  if (!tags && tags_any && String(tags_any).trim()) {
    const anyList = normalizeTags(tags_any);
    if (anyList.length) {
      params.push(anyList);
      where.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) z WHERE z.value = ANY($${params.length}))`);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(lim, off);

  // SQLiteとPostgreSQLで異なるクエリを使用
  let query;
  let queryParams;
  if (db.useSqlite) {
    // SQLite用: JSON関数を使わずシンプルに取得
    query = `SELECT 
        id,
        title,
        SUBSTR(REPLACE(REPLACE(REPLACE(content, '<', ' '), '>', ' '), '  ', ' '), 1, 150) AS summary,
        image_urls AS thumbnail,
        category,
        unit,
        tags,
        activity_date,
        created_at,
        display_date
       FROM activities
       ${whereSql}
      ORDER BY display_date DESC
      LIMIT ? OFFSET ?`;
    queryParams = params;
  } else {
    // PostgreSQL用: JSONB関数を使用
    query = `SELECT 
        id,
        title,
        LEFT(regexp_replace(content, '<[^>]*>', '', 'g'), 150) AS summary,
        CASE 
          WHEN jsonb_array_length(image_urls) > 0 THEN jsonb_build_array(image_urls->0)
          ELSE '[]'::jsonb
        END AS thumbnail,
        category,
        unit,
        tags,
        activity_date,
        created_at,
        display_date
       FROM activities
       ${whereSql}
      ORDER BY display_date DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`;
    queryParams = params;
  }

  const { rows } = await db.query(query, queryParams);

  // SQLiteではJSON文字列として保存されているため、配列にパース
  const items = rows.map(item => {
    if (db.useSqlite) {
      if (typeof item.tags === 'string') {
        try {
          item.tags = JSON.parse(item.tags);
        } catch {
          item.tags = [];
        }
      }
      if (typeof item.thumbnail === 'string') {
        try {
          const parsed = JSON.parse(item.thumbnail);
          // 最初の画像のみを配列として返す
          item.thumbnail = Array.isArray(parsed) && parsed.length > 0 ? [parsed[0]] : [];
        } catch {
          item.thumbnail = [];
        }
      }
    }
    return item;
  });

  return res.json(items);
});

const getActivityById = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT id, title, content, category, unit, tags, activity_date, image_urls, created_at
     FROM activities
     WHERE id = $1`,
    [req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'Activity not found' });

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

  res.json(item);
});

const createActivity = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, category = null, unit = null, tags = [], activity_date = null, images = [] } = safeBody;
  if (!title || !content)
    return res.status(400).json({ error: 'Title and content are required' });
  if (Array.isArray(images) && !images.every(isAllowedImageUrl)) {
    return res.status(400).json({ error: '画像URLは https:// または /uploads/ で始まるものを指定してください。' });
  }

  const urls = Array.isArray(images) ? images : [];
  const uni = normalizeUnits(unit);
  const tgs = normalizeTags(tags);
  const created = await withAuditTransaction({
    action: 'activity_created',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: ({ id }) => JSON.stringify({ resource: 'activity', id, title })
  }, async (query) => {
    const sql = db.useSqlite
      ? `INSERT INTO activities(title, content, category, unit, tags, activity_date, image_urls, display_date)
         VALUES($1, $2, $3, $4, $5, $6, $7, COALESCE($6, CURRENT_TIMESTAMP))
         RETURNING id`
      : `INSERT INTO activities(title, content, category, unit, tags, activity_date, image_urls, display_date)
         VALUES($1, $2, $3, $4, $5::jsonb, $6::date, $7::jsonb, COALESCE($6::date, CURRENT_TIMESTAMP))
         RETURNING id`;
    const { rows } = await query(sql, [
      title, content, category, uni, JSON.stringify(tgs), activity_date, JSON.stringify(urls)
    ]);
    return { id: rows[0].id };
  });
  res.status(201).json({ id: created.id, message: 'Created' });
});

const updateActivity = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, category, unit, tags, activity_date, images } = safeBody;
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
    activity_date: activity_date,
  };
  if (activity_date) {
    updates.display_date = activity_date;
  }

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
  // 活動日がない場合は作成日時を表示日にする
  if (!activity_date) {
    setClauses.push('display_date = created_at');
  }

  if (setClauses.length === 0) {
    return res.status(400).json({ error: 'No update fields provided' });
  }

  params.push(req.params.id);
  const sql = `UPDATE activities SET ${setClauses.join(', ')} WHERE id = $${i}`;

  const updated = await withAuditTransaction({
    action: 'activity_updated',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: JSON.stringify({ resource: 'activity', id: req.params.id, title })
  }, async (query) => {
    const { rowCount } = await query(sql, params);
    return rowCount > 0 ? { id: req.params.id } : null;
  });

  if (!updated) {
    return res.status(404).json({ error: 'Activity not found' });
  }
  res.json({ id: req.params.id, message: 'Updated' });
});

const deleteActivity = asyncHandler(async (req, res) => {
  const deleted = await withAuditTransaction({
    action: 'activity_deleted',
    username: req.session?.user?.username || 'unknown',
    ipAddress: getClientIP(req),
    details: ({ item }) => JSON.stringify({ resource: 'activity', id: item.id, title: item.title })
  }, async (query) => {
    const selectSql = db.useSqlite
      ? 'SELECT id, title, image_urls FROM activities WHERE id = $1'
      : 'SELECT id, title, image_urls FROM activities WHERE id = $1 FOR UPDATE';
    const { rows } = await query(selectSql, [req.params.id]);
    if (rows.length === 0) return null;

    const { rowCount } = await query('DELETE FROM activities WHERE id = $1', [req.params.id]);
    if (rowCount === 0) return null;
    return { item: rows[0] };
  });
  if (!deleted) return res.status(404).json({ error: 'Activity not found' });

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
    deleteImages(imageUrls).catch(err => console.error('[DeleteActivity] Image cleanup failed:', err));
  }

  res.status(204).send();
});

const { deleteImages } = require('../utils/imageDownloader');
const { FILE_CONVERTERS, buildWebhookArticle } = require('../utils/webhook-content');

const activityWebhook = asyncHandler(async (req, res) => {
  const safeBody = sanitizePayload(req.body || {});
  const { title, content, category, unit, tags, activity_date } = safeBody;
  const fileKeys = Object.keys(FILE_CONVERTERS).filter((key) => Object.hasOwn(safeBody, key));
  if (fileKeys.length > 1) return res.status(400).json({ error: 'multiple_files' });
  const hasFile = fileKeys.length === 1;
  if (!title || (!content && !hasFile)) return res.status(400).json({ error: 'invalid_payload' });

  const ad = activity_date ? new Date(activity_date) : null;
  if (hasFile && ad && Number.isNaN(ad.getTime())) {
    return res.status(400).json({ error: 'invalid_activity_date' });
  }

  const article = await buildWebhookArticle(safeBody);
  if (!article.ok) return res.status(article.status).json({ error: article.error });
  const { content: processedContent, imgs } = article;

  const cat = (category && String(category).trim()) || '未分類';
  const uni = normalizeUnits(unit);
  const tgs = normalizeTags(tags);
  const params = [String(title), processedContent, JSON.stringify(imgs), cat, uni || null, JSON.stringify(tgs), ad];
  try {
    if (db.useSqlite) params[6] = ad && ad.toISOString();
    await withAuditTransaction({
      action: 'activity_created',
      username: 'webhook',
      ipAddress: getClientIP(req),
      details: ({ id }) => JSON.stringify({ resource: 'activity', id, title: String(title) })
    }, async (query) => {
      const sql = db.useSqlite
        ? `INSERT INTO activities(title, content, image_urls, category, unit, tags, activity_date, display_date)
           VALUES($1, $2, $3, $4, $5, $6, $7, COALESCE($7, CURRENT_TIMESTAMP))
           RETURNING id`
        : `INSERT INTO activities(title, content, image_urls, category, unit, tags, activity_date, display_date)
           VALUES($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7::timestamp, COALESCE($7::timestamp, CURRENT_TIMESTAMP))
           RETURNING id`;
      const { rows } = await query(sql, params);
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
const getActivityFilters = asyncHandler(async (req, res) => {
  // カテゴリ
  const catResult = await db.query(`
    SELECT DISTINCT category FROM activities 
    WHERE category IS NOT NULL AND category != '' 
    ORDER BY category
  `);

  // 隊（カンマ区切りを展開）
  const unitResult = await db.query(`
    SELECT DISTINCT TRIM(u) as unit 
    FROM activities, unnest(string_to_array(unit, ',')) AS u 
    WHERE unit IS NOT NULL AND unit != ''
    ORDER BY unit
  `);

  // タグ（JSONB配列を展開）
  const tagResult = await db.query(`
    SELECT DISTINCT tag 
    FROM activities, jsonb_array_elements_text(tags) AS tag 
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
  getAllActivities,
  getActivityById,
  createActivity,
  updateActivity,
  deleteActivity,
  activityWebhook,
  getActivityFilters,
};
