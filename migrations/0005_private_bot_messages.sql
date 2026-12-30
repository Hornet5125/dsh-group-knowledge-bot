-- Сообщения бота в личных чатах: что он отправил и что нужно убрать при следующем действии.
-- Нужно, чтобы меню, приветствия, справка и уведомления не копились в переписке.
-- Telegram разрешает боту удалять сообщения только младше 48 часов, поэтому более старые
-- записи считаются непригодными и вычищаются cron.
CREATE TABLE IF NOT EXISTS private_bot_messages (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_private_bot_messages_created ON private_bot_messages (created_at);
