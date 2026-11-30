-- Sign-in for Private products (docs/design.md#sign-in, ADR 0020).

-- A signed-in Tester: a web session behind a cookie, or an app's session behind a bearer token. The
-- ID is the SHA-256 of that cookie or token, never the token itself. The GitHub user tokens are
-- encrypted with the Worker secret SESSION_ENCRYPTION_KEY.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('web', 'app')),
  github_user_id INTEGER NOT NULL,
  github_login TEXT NOT NULL,
  access_token TEXT NOT NULL,
  -- Null when the App's user tokens don't expire.
  access_expires_at INTEGER,
  refresh_token TEXT,
  refresh_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX sessions_by_expiry ON sessions (expires_at);

-- Whether a session's GitHub user could read a repository, kept for 10 minutes.
CREATE TABLE session_access (
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  repository_id INTEGER NOT NULL,
  can_read INTEGER NOT NULL CHECK (can_read IN (0, 1)),
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, repository_id)
);

-- A device-flow sign-in in progress for an app, which Drop polls GitHub for. The ID is the SHA-256
-- of the token the app polls with; GitHub's device code is encrypted.
CREATE TABLE device_sign_ins (
  id TEXT PRIMARY KEY NOT NULL,
  device_code TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
