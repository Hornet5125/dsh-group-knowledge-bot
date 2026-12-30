-- 0011_games.sql
-- Игры Mini App: личные рекорды по двум играм и одноразовые попытки.
-- Рейтинг строится по текущему белому списку (users.allowed / role='author' / админ),
-- поэтому запись пользователя сама по себе доступа к рейтингу не даёт.

CREATE TABLE IF NOT EXISTS game_scores (
  chat_id TEXT NOT NULL,
  game TEXT NOT NULL,
  best_score INTEGER NOT NULL DEFAULT 0,
  best_at INTEGER NOT NULL,
  last_score INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, game)
);
CREATE INDEX IF NOT EXISTS idx_game_scores_rank ON game_scores (game, best_score DESC, best_at ASC);

CREATE TABLE IF NOT EXISTS game_runs (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  game TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_game_runs_expires ON game_runs (expires_at);
