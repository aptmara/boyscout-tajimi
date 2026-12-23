const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { buffer } = require('node:stream/consumers');

const db = require('../src/server/database');
const { downloadBackup } = require('../src/server/controllers/admin.controller');

test('downloadBackup returns a ZIP with the database dump and uploads', async (t) => {
  const uploadsDir = path.join(__dirname, '../public/uploads');
  const image = path.join(uploadsDir, `backup-test-${process.pid}.webp`);
  const useSqlite = db.useSqlite;
  t.after(() => {
    db.useSqlite = useSqlite;
    fs.rmSync(image, { force: true });
  });
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(image, 'image');
  db.useSqlite = false;
  t.mock.method(db, 'query', async () => ({ rows: [{ id: 1 }] }));

  const res = new PassThrough();
  res.attachment = () => {};
  const [zip] = await Promise.all([
    buffer(res),
    downloadBackup({ headers: {}, session: { user: { username: 'admin' } }, ip: '127.0.0.1' }, res),
  ]);

  assert.equal(zip.toString('latin1', 0, 4), 'PK\x03\x04');
  // 終端レコードまで書き込まれ、必要なファイルがすべて含まれること
  assert.notEqual(zip.lastIndexOf('PK\x05\x06', undefined, 'latin1'), -1);
  for (const name of ['news', 'activities', 'settings', 'contacts']) {
    assert.ok(zip.includes(`db_dump/${name}.json`), name);
  }
  assert.ok(zip.includes(`uploads/${path.basename(image)}`));
});
