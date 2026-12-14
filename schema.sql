-- R GAME FEST database (Cloudflare D1)

CREATE TABLE IF NOT EXISTS players (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  nick       TEXT NOT NULL,
  rb         TEXT NOT NULL,
  age        TEXT NOT NULL,
  email      TEXT NOT NULL,
  phone      TEXT NOT NULL,
  photo      TEXT NOT NULL DEFAULT '',
  team_id    INTEGER,
  joined_at  TEXT,
  token      TEXT NOT NULL UNIQUE,
  confirmed  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS players_team ON players(team_id);

CREATE TABLE IF NOT EXISTS teams (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  cap        INTEGER,
  code       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Site content edited in the admin panel: one JSON value per key
-- (banner, bt, logo, tg, start, an, abn, intro, events, rules)
CREATE TABLE IF NOT EXISTS content (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Team invitations: a captain invites a player without a team; the player accepts or declines.
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id    INTEGER NOT NULL,
  player_id  INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (team_id, player_id)
);
CREATE INDEX IF NOT EXISTS invites_player ON invites(player_id);
