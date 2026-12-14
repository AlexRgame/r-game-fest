-- 2026-12-14: on-site team invitations.
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id    INTEGER NOT NULL,
  player_id  INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (team_id, player_id)
);
CREATE INDEX IF NOT EXISTS invites_player ON invites(player_id);
