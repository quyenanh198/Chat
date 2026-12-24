// Creates or upgrades the tables. `db` is better-sqlite3 or cloud/db.js.
export function applySchema(db, schema) {
  db.exec(schema);

  // Lightweight migration for DBs created before display_name existed.
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('display_name')) {
    db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');
  }
  // Thông báo game (farm) tách riêng, bật/tắt trong Cài đặt — mặc định bật.
  if (!userCols.includes('farm_notify')) {
    db.exec('ALTER TABLE users ADD COLUMN farm_notify INTEGER NOT NULL DEFAULT 1');
  }
  if (!userCols.includes('avatar_at')) {
    db.exec('ALTER TABLE users ADD COLUMN avatar_at INTEGER');
  }
  // Giây (cùng đơn vị với `iat` của JWT). Phiên cấp trước mốc này bị từ chối — đặt lại mật
  // khẩu vì bị lộ mà phiên cũ của người kia vẫn sống 30 ngày thì đặt lại cũng bằng không.
  if (!userCols.includes('password_changed_at')) {
    db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER');
  }
  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!msgCols.includes('reply_to')) {
    db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
  }
  if (!msgCols.includes('edited_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
  }
  // Groups created before this column existed keep NULL: only an admin can
  // remove members from those (see the members routes in conversations.js).
  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  if (!convCols.includes('created_by')) {
    db.exec('ALTER TABLE conversations ADD COLUMN created_by INTEGER');
  }
}
