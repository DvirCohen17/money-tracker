-- MoneyTracker multi-user schema (Cloudflare D1 / SQLite).
-- Every account owns exactly one household; the budget state is one JSON document per household.
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  password_changed_at TEXT
);
CREATE TABLE IF NOT EXISTS households(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS household_members(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  UNIQUE(household_id,name)
);
CREATE TABLE IF NOT EXISTS household_data(
  household_id INTEGER PRIMARY KEY REFERENCES households(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Fixed-window rate limiting shared by every Worker isolate (in-memory counters would not be).
CREATE TABLE IF NOT EXISTS rate_limits(
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  reset INTEGER NOT NULL
);
