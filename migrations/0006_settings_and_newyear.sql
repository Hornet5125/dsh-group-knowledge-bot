-- Настройки оформления, которые администратор меняет из бота (/settings).
-- Ключи и проверка — в src/settings.mjs; значения HTML уже очищены белым списком тегов.
CREATE TABLE IF NOT EXISTS bot_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- Анонимные поздравления с Новым годом: отправитель знает получателя, получатель отправителя — нет.
-- Здесь пара sender/recipient нужна только для лимитов; в само поздравление она не попадает.
CREATE TABLE IF NOT EXISTS newyear_greetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  delivered INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_newyear_sender_day ON newyear_greetings (sender_id, day);
CREATE INDEX IF NOT EXISTS idx_newyear_recipient ON newyear_greetings (recipient_id, created_at DESC);

-- Пока сессия активна, следующее текстовое сообщение пользователя станет поздравлением выбранному получателю.
CREATE TABLE IF NOT EXISTS newyear_sessions (
  chat_id TEXT PRIMARY KEY,
  recipient_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
