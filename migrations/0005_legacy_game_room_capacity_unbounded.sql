-- Retire the unused legacy 20-seat default while preserving existing rows.
-- Current paid rooms are stored in room_rounds and coordinated by RoomCoordinator.
-- game_rooms remains for compatibility only and must be unbounded.
CREATE TABLE game_rooms_mission7c_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  entry_fee INTEGER NOT NULL,
  capacity INTEGER,
  status TEXT NOT NULL DEFAULT 'waiting',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO game_rooms_mission7c_v5 (id,name,entry_fee,capacity,status,created_at)
SELECT id,name,entry_fee,NULL,status,created_at FROM game_rooms;
DROP TABLE game_rooms;
ALTER TABLE game_rooms_mission7c_v5 RENAME TO game_rooms;

INSERT OR IGNORE INTO schema_migrations(version,name)
VALUES (5, 'legacy_game_room_capacity_unbounded');
