// Testers' sessions and what they may read (docs/design.md#sign-in, ADR 0020).

import type { AuthKeys } from "./keys";
import { randomToken, tokenId } from "./keys";
import type { GitHubOAuth, GitHubUser, UserTokens } from "./github-oauth";

export const WEB_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
/** An app's session lasts as long as its refresh token, or this long when GitHub's tokens don't expire. */
export const APP_SESSION_MS = 180 * 24 * 60 * 60 * 1000;
export const ACCESS_TTL_MS = 10 * 60 * 1000;
/** A user token this close to expiring is refreshed before it is used. */
const REFRESH_MARGIN_MS = 60 * 1000;

export type SessionKind = "web" | "app";

export interface Session {
  id: string;
  kind: SessionKind;
  githubUserId: number;
  login: string;
}

/** What sessions need: D1, the keys, GitHub's OAuth and the clock. */
export interface Auth {
  db: D1Database;
  keys: AuthKeys;
  oauth: GitHubOAuth;
  now: () => number;
}

interface SessionRow {
  id: string;
  kind: SessionKind;
  github_user_id: number;
  github_login: string;
  access_token: string;
  access_expires_at: number | null;
  refresh_token: string | null;
  refresh_expires_at: number | null;
  expires_at: number;
}

const toSession = (row: SessionRow): Session => ({ id: row.id, kind: row.kind, githubUserId: row.github_user_id, login: row.github_login });

/** Starts a session for a GitHub user and answers its token: the cookie's value, or the app's bearer token. */
export async function createSession(auth: Auth, kind: SessionKind, user: GitHubUser, tokens: UserTokens): Promise<{ token: string; session: Session }> {
  const token = randomToken();
  const id = await tokenId(token);
  const now = auth.now();
  const expiresAt = kind === "web" ? now + WEB_SESSION_MS : (tokens.refreshExpiresAt ?? now + APP_SESSION_MS);
  await auth.db
    .prepare(
      `INSERT INTO sessions (id, kind, github_user_id, github_login, access_token, access_expires_at, refresh_token, refresh_expires_at, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      kind,
      user.id,
      user.login,
      await auth.keys.encrypt(tokens.accessToken),
      tokens.accessExpiresAt,
      tokens.refreshToken ? await auth.keys.encrypt(tokens.refreshToken) : null,
      tokens.refreshExpiresAt,
      now,
      expiresAt,
    )
    .run();
  return { token, session: { id, kind, githubUserId: user.id, login: user.login } };
}

/** The live session a cookie or bearer token names, if any. */
export async function findSession(auth: Pick<Auth, "db" | "now">, token: string, kind: SessionKind): Promise<Session | undefined> {
  const row = await auth.db
    .prepare("SELECT * FROM sessions WHERE id = ? AND kind = ? AND expires_at > ?")
    .bind(await tokenId(token), kind, auth.now())
    .first<SessionRow>();
  return row ? toSession(row) : undefined;
}

export async function endSession(db: D1Database, sessionId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM session_access WHERE session_id = ?").bind(sessionId),
    db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId),
  ]);
}

/** "ended" when GitHub no longer honours the session's tokens, which ends it. */
export type Access = "readable" | "not_readable" | "ended";

/**
 * Whether the session's GitHub user can read a repository, kept for 10 minutes; `fresh` asks GitHub
 * again whatever is kept, for Try again.
 */
export async function repositoryAccess(auth: Auth, session: Session, repositoryId: number, options: { fresh?: boolean } = {}): Promise<Access> {
  const now = auth.now();
  if (!options.fresh) {
    const kept = await auth.db
      .prepare("SELECT can_read FROM session_access WHERE session_id = ? AND repository_id = ? AND checked_at > ?")
      .bind(session.id, repositoryId, now - ACCESS_TTL_MS)
      .first<{ can_read: number }>();
    if (kept) return kept.can_read === 1 ? "readable" : "not_readable";
  }
  const token = await userToken(auth, session.id);
  if (!token) return "ended";
  const answer = await auth.oauth.repositoryAccess(token, repositoryId);
  if (answer === "token_invalid") {
    await endSession(auth.db, session.id);
    return "ended";
  }
  await auth.db
    .prepare(
      `INSERT INTO session_access (session_id, repository_id, can_read, checked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (session_id, repository_id) DO UPDATE SET can_read = excluded.can_read, checked_at = excluded.checked_at`,
    )
    .bind(session.id, repositoryId, answer === "readable" ? 1 : 0, now)
    .run();
  return answer;
}

/** The session's GitHub user token, refreshed when it is about to expire; undefined ends the session. */
async function userToken(auth: Auth, sessionId: string): Promise<string | undefined> {
  const row = await auth.db.prepare("SELECT * FROM sessions WHERE id = ?").bind(sessionId).first<SessionRow>();
  if (!row) return undefined;
  const now = auth.now();
  if (row.access_expires_at === null || row.access_expires_at > now + REFRESH_MARGIN_MS) {
    const token = await auth.keys.decrypt(row.access_token);
    if (token) return token;
  }
  const refreshToken = row.refresh_token && (row.refresh_expires_at === null || row.refresh_expires_at > now) ? await auth.keys.decrypt(row.refresh_token) : undefined;
  const tokens = refreshToken ? await auth.oauth.refresh(refreshToken) : undefined;
  if (!tokens) {
    await endSession(auth.db, sessionId);
    return undefined;
  }
  // An app's session follows its refresh token, which GitHub renews with every refresh.
  const expiresAt = row.kind === "app" && tokens.refreshExpiresAt ? tokens.refreshExpiresAt : row.expires_at;
  await auth.db
    .prepare("UPDATE sessions SET access_token = ?, access_expires_at = ?, refresh_token = ?, refresh_expires_at = ?, expires_at = ? WHERE id = ?")
    .bind(
      await auth.keys.encrypt(tokens.accessToken),
      tokens.accessExpiresAt,
      tokens.refreshToken ? await auth.keys.encrypt(tokens.refreshToken) : null,
      tokens.refreshExpiresAt,
      expiresAt,
      sessionId,
    )
    .run();
  return tokens.accessToken;
}

// ---------------------------------------------------------------------------------------------
// The device flow, run on an app's behalf (ADR 0014)

export interface DeviceSignIn {
  /** The token the app polls with. */
  signInId: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  interval: number;
}

/** Undefined when the App's *Enable Device Flow* setting is off. */
export async function startDeviceSignIn(auth: Auth): Promise<DeviceSignIn | undefined> {
  const code = await auth.oauth.startDeviceFlow();
  if (!code) return undefined;
  const signInId = randomToken();
  const now = auth.now();
  await auth.db
    .prepare("INSERT INTO device_sign_ins (id, device_code, interval_seconds, next_poll_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await tokenId(signInId), await auth.keys.encrypt(code.deviceCode), code.interval, now + code.interval * 1000, code.expiresAt, now)
    .run();
  return { signInId, userCode: code.userCode, verificationUri: code.verificationUri, expiresAt: code.expiresAt, interval: code.interval };
}

export type DevicePollResult =
  | { status: "pending"; interval: number }
  | { status: "signed_in"; token: string; login: string }
  | { status: "denied" }
  | { status: "expired" };

/**
 * Asks GitHub whether the Tester has approved, at most as often as GitHub allows: a poll that comes
 * too soon answers pending without asking. An unknown sign-in answers expired.
 */
export async function pollDeviceSignIn(auth: Auth, signInId: string): Promise<DevicePollResult> {
  const id = await tokenId(signInId);
  const now = auth.now();
  const row = await auth.db
    .prepare("SELECT device_code, interval_seconds, next_poll_at, expires_at FROM device_sign_ins WHERE id = ?")
    .bind(id)
    .first<{ device_code: string; interval_seconds: number; next_poll_at: number; expires_at: number }>();
  if (!row || row.expires_at <= now) {
    if (row) await auth.db.prepare("DELETE FROM device_sign_ins WHERE id = ?").bind(id).run();
    return { status: "expired" };
  }
  if (now < row.next_poll_at) return { status: "pending", interval: row.interval_seconds };
  const deviceCode = await auth.keys.decrypt(row.device_code);
  const poll = deviceCode ? await auth.oauth.pollDeviceFlow(deviceCode) : ({ status: "expired" } as const);
  const finish = () => auth.db.prepare("DELETE FROM device_sign_ins WHERE id = ?").bind(id).run();
  switch (poll.status) {
    case "pending":
    case "slow_down": {
      const interval = poll.status === "slow_down" ? poll.interval : row.interval_seconds;
      await auth.db.prepare("UPDATE device_sign_ins SET interval_seconds = ?, next_poll_at = ? WHERE id = ?").bind(interval, now + interval * 1000, id).run();
      return { status: "pending", interval };
    }
    case "approved": {
      await finish();
      const user = await auth.oauth.user(poll.tokens.accessToken);
      if (!user) throw new Error("GitHub didn't say who approved the sign-in.");
      const { token } = await createSession(auth, "app", user, poll.tokens);
      return { status: "signed_in", token, login: user.login };
    }
    case "denied":
      await finish();
      return { status: "denied" };
    case "expired":
    case "disabled":
      await finish();
      return { status: "expired" };
  }
}

/** Deletes expired sessions and sign-ins, for the hourly job. */
export async function deleteExpiredSessions(db: D1Database, now: number): Promise<number> {
  const [, sessions] = await db.batch([
    db.prepare("DELETE FROM session_access WHERE session_id IN (SELECT id FROM sessions WHERE expires_at <= ?)").bind(now),
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM session_access WHERE checked_at <= ?").bind(now - ACCESS_TTL_MS),
    db.prepare("DELETE FROM device_sign_ins WHERE expires_at <= ?").bind(now),
  ]);
  return sessions?.meta.changes ?? 0;
}
