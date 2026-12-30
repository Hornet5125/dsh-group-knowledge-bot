-- «Архив группы»: пользователи, роли, материалы, вложения, черновики и лимиты.

CREATE TABLE IF NOT EXISTS users (
  chat_id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'reader',
  allowed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_username ON users (username);

CREATE TABLE IF NOT EXISTS subscriptions (
  chat_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  semester TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  work TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'note',
  url TEXT NOT NULL DEFAULT '',
  category_id INTEGER,
  category_path TEXT NOT NULL DEFAULT 'Без категории',
  tags TEXT NOT NULL DEFAULT '[]',
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',
  ai_status TEXT NOT NULL DEFAULT 'pending',
  vector_status TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_materials_created ON materials (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_materials_author ON materials (author_id, id);
CREATE INDEX IF NOT EXISTS idx_materials_url ON materials (url);
CREATE INDEX IF NOT EXISTS idx_materials_category ON materials (category_id);

CREATE TABLE IF NOT EXISTS material_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT 'file',
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'document',
  ord INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_material_files_material ON material_files (material_id, ord);
CREATE INDEX IF NOT EXISTS idx_material_files_r2 ON material_files (r2_key);

-- FTS5-подстраховка на случай недоступности Vectorize/эмбеддингов.
-- Внешняя content-таблица: триггеры ниже поддерживают индекс в актуальном состоянии.
CREATE VIRTUAL TABLE IF NOT EXISTS materials_fts USING fts5(
  title, summary, description, content, tags, category_path,
  content='materials',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS materials_ai AFTER INSERT ON materials BEGIN
  INSERT INTO materials_fts(rowid, title, summary, description, content, tags, category_path)
  VALUES (new.id, new.title, new.summary, new.description, new.content, new.tags, new.category_path);
END;

CREATE TRIGGER IF NOT EXISTS materials_ad AFTER DELETE ON materials BEGIN
  INSERT INTO materials_fts(materials_fts, rowid, title, summary, description, content, tags, category_path)
  VALUES ('delete', old.id, old.title, old.summary, old.description, old.content, old.tags, old.category_path);
END;

CREATE TRIGGER IF NOT EXISTS materials_au AFTER UPDATE ON materials BEGIN
  INSERT INTO materials_fts(materials_fts, rowid, title, summary, description, content, tags, category_path)
  VALUES ('delete', old.id, old.title, old.summary, old.description, old.content, old.tags, old.category_path);
  INSERT INTO materials_fts(rowid, title, summary, description, content, tags, category_path)
  VALUES (new.id, new.title, new.summary, new.description, new.content, new.tags, new.category_path);
END;

-- Черновик добавления. Один активный черновик на личный чат.
-- kind: album (собираем альбом), files (ждём описание к файлам), note (ждём текст заметки).
CREATE TABLE IF NOT EXISTS pending_uploads (
  chat_id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  media_group_id TEXT,
  kind TEXT NOT NULL DEFAULT 'files',
  caption TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  media_group_id TEXT,
  file_id TEXT NOT NULL,
  file_unique_id TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT 'file',
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'document',
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_files_chat ON pending_files (chat_id, id);

CREATE TABLE IF NOT EXISTS usage (
  chat_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day)
);

CREATE TABLE IF NOT EXISTS global_usage (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
