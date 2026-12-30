-- 0009_material_files_semesters.sql
-- Один и тот же файл (sha256) теперь можно хранить в материалах разных семестров:
-- глобальный UNIQUE(sha256) заменяем на UNIQUE(material_id, sha256) + обычный индекс по sha256.
-- R2-ключ files/<sha256> остаётся общим; deleteMaterial уже проверяет, используется ли он ещё.

CREATE TABLE material_files_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT 'file',
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'document',
  ord INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (material_id, sha256)
);

INSERT INTO material_files_new
  (id, material_id, file_id, file_unique_id, file_name, mime, size, r2_key, sha256, kind, ord, created_at)
SELECT id, material_id, file_id, file_unique_id, file_name, mime, size, r2_key, sha256, kind, ord, created_at
FROM material_files;

DROP TABLE material_files;
ALTER TABLE material_files_new RENAME TO material_files;

CREATE INDEX IF NOT EXISTS idx_material_files_material ON material_files (material_id, ord);
CREATE INDEX IF NOT EXISTS idx_material_files_r2 ON material_files (r2_key);
CREATE INDEX IF NOT EXISTS idx_material_files_sha ON material_files (sha256);
