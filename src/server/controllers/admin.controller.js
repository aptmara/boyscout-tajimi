const fs = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');
const db = require('../database');
const { logAudit, getClientIP } = require('../middleware/audit.middleware');

/**
 * フルバックアップのエクスポート
 * public/uploads ディレクトリと database.sqlite (存在する場合) をZIP圧縮して返す
 * セキュリティ: パスワード再認証必須、操作ログ記録
 */
const downloadBackup = async (req, res) => {
  const username = req.session?.user?.username || 'unknown';
  const clientIP = getClientIP(req);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `backup-${timestamp}.zip`;

  // 監査ログ記録（ダウンロード開始）
  await logAudit({
    action: 'backup_download',
    username,
    ipAddress: clientIP,
    details: JSON.stringify({ filename, userAgent: req.headers['user-agent'] }),
    status: 'success'
  });

  console.log(`[Backup] ダウンロード開始: user=${username}, ip=${clientIP}, file=${filename}`);

  res.attachment(filename);

  const archive = new ZipArchive({
    zlib: { level: 9 } // 最高圧縮率
  });

  archive.on('warning', (err) => {
    if (err.code === 'ENOENT') {
      console.warn('[Backup] Warning:', err);
    } else {
      console.error('[Backup] Error:', err);
      // ヘッダー送信後なのでエラーレスポンスは難しいが、ログには残す
    }
  });

  archive.on('error', (err) => {
    console.error('[Backup] Archive Error:', err);
    // エラーもログに記録
    logAudit({
      action: 'backup_download',
      username,
      ipAddress: clientIP,
      details: JSON.stringify({ filename, error: err.message }),
      status: 'failed'
    });
    if (!res.headersSent) {
      res.status(500).send({ error: 'zip_error' });
    } else {
      res.end();
    }
  });

  // パイプ接続
  archive.pipe(res);

  // 1. 画像ディレクトリ (public/uploads)
  const uploadsDir = path.join(__dirname, '../../../public/uploads');
  if (fs.existsSync(uploadsDir)) {
    archive.directory(uploadsDir, 'uploads');
  }

  // 2. SQLiteデータベース (存在する場合)
  // ※ DBロックの問題があるため、本番稼働中にコピーする場合は注意が必要だが、読み取り専用なら概ねOK
  // WALモードなら checkpoint 後が良いが、簡易バックアップとしては許容
  const sqlitePath = path.join(__dirname, '../../../database.sqlite');
  if (fs.existsSync(sqlitePath)) {
    archive.file(sqlitePath, { name: 'database.sqlite' });
  }

  // 3. PostgreSQLの場合のデータダンプ (簡易JSONエクスポート)
  if (!db.useSqlite) {
    try {
      const newsData = await db.query('SELECT * FROM news ORDER BY id DESC');
      archive.append(JSON.stringify(newsData.rows, null, 2), { name: 'db_dump/news.json' });

      const activityData = await db.query('SELECT * FROM activities ORDER BY id DESC');
      archive.append(JSON.stringify(activityData.rows, null, 2), { name: 'db_dump/activities.json' });

      const settingsData = await db.query('SELECT * FROM site_settings ORDER BY key ASC');
      archive.append(JSON.stringify(settingsData.rows, null, 2), { name: 'db_dump/settings.json' });

      // お問い合わせデータ（個人情報を含むので注意）
      const contactsData = await db.query('SELECT * FROM contacts ORDER BY id DESC');
      archive.append(JSON.stringify(contactsData.rows, null, 2), { name: 'db_dump/contacts.json' });

    } catch (e) {
      console.error('[Backup] DB export failed:', e);
      archive.append(JSON.stringify({ error: e.message }), { name: 'db_dump/error.log' });
    }
  }

  // 完了
  await archive.finalize();
};


/**
 * ダッシュボード用サマリー情報の取得
 */
const getSummary = async (req, res) => {
  try {
    // ニュース件数
    const newsResult = await db.query('SELECT COUNT(*) as count FROM news');
    const newsCount = parseInt(newsResult.rows[0].count);

    // 活動記録件数
    const activityResult = await db.query('SELECT COUNT(*) as count FROM activities');
    const activityCount = parseInt(activityResult.rows[0].count);

    // 設定状況チェック
    const settingsResult = await db.query('SELECT key, value FROM site_settings');
    const settingsMap = {};
    settingsResult.rows.forEach(r => { settingsMap[r.key] = r.value; });

    // 必須キー（簡易チェック）
    const requiredKeys = [
      { key: 'site_title', label: 'サイトタイトル' },
      { key: 'contact_email', label: 'お問い合わせメールアドレス' }
    ];

    const missingKeys = requiredKeys.filter(k => !settingsMap[k.key] || settingsMap[k.key].trim() === '');

    res.json({
      news: {
        total: newsCount,
        trendLabel: '現在公開中の記事'
      },
      activities: {
        total: activityCount,
        trendLabel: '全期間の記録'
      },
      settings: {
        missingKeys: missingKeys
      }
    });

  } catch (err) {
    console.error('[Admin] Summary Error:', err);
    res.status(500).json({ error: 'Failed to fetch summary' });
  }
};

/**
 * 監査ログ取得
 * 直近の操作履歴を返す
 */
const getAuditLogs = async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isNaN(requestedLimit)
      ? 50
      : Math.max(1, Math.min(requestedLimit, 200));
    const { rows } = await db.query(
      'SELECT id, action, username, ip_address, details, status, created_at FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT $1',
      [limit]
    );

    res.json({
      logs: rows,
      total: rows.length
    });
  } catch (err) {
    console.error('[Admin] Audit Logs Error:', err);
    res.status(500).json({ error: 'Failed to fetch audit logs' });
  }
};

module.exports = {
  downloadBackup,
  getSummary,
  getAuditLogs
};
