-- Окно последних сообщений в личном чате с ботом.
-- Раньше учитывались только исходящие сообщения бота и удалялись все перед новым действием.
-- Теперь учитываем и входящие, и ответы бота, а удаляем только самое старое сверх последних 10.
CREATE TABLE IF NOT EXISTS private_chat_messages (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_private_chat_messages_created ON private_chat_messages (created_at);

-- Переносим уже известные сообщения бота, чтобы окно работало без потери истории учёта.
INSERT OR IGNORE INTO private_chat_messages (chat_id, message_id, created_at)
SELECT chat_id, message_id, created_at FROM private_bot_messages;

DROP TABLE IF EXISTS private_bot_messages;
