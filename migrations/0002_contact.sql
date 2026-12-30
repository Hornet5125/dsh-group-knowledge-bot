-- «Написать администратору»: входящие сообщения от любых людей (включая тех, кто вне белого списка)
-- и короткие сессии ожидания такого сообщения. Архив и ИИ здесь не участвуют.

CREATE TABLE IF NOT EXISTS contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  user_message_id INTEGER,
  first_message_id INTEGER,
  delivered INTEGER NOT NULL DEFAULT 0,
  replied_at INTEGER,
  reply_text TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contact_created ON contact_messages (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_contact_user_day ON contact_messages (user_id, day);

-- Пока сессия активна, следующее не-командное сообщение пользователя уходит администратору.
-- Храним в D1, а не в памяти: воркер обрабатывает сообщения в разных изолятах.
CREATE TABLE IF NOT EXISTS contact_sessions (
  chat_id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
