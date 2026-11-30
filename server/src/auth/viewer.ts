// Who is asking, and what they may see: the session behind a request's cookie or bearer token, its
// access to Private products, and the signed download URLs it is given (docs/design.md#sign-in).

import { isPublicProduct } from "../build-page/model";
import type { GitHubOAuth } from "./github-oauth";
import { authKeys, type AuthKeys } from "./keys";
import { endSession, findSession, repositoryAccess, type Auth, type Session, type SessionKind } from "./sessions";

export const SESSION_COOKIE = "drop_session";
/** How long a signed download URL works (docs/design.md#sign-in). */
export const DOWNLOAD_URL_TTL_MS = 60 * 60 * 1000;

/** A Product as access is decided for it. */
export interface ProductRef {
  applicationId: string;
  repositoryId: number;
  repositoryVisibility: string;
}

/**
 * "public": anyone may see it. "sign_in": a Private product and no session. "no_access": the
 * session's GitHub user can't read its repository. "granted": they can.
 */
export type ProductAccess = "public" | "sign_in" | "no_access" | "granted";

export interface Viewer {
  /** The signed-in Tester, if any. */
  readonly session: Session | undefined;
  /** Whether this deployment can sign Testers in (its key and App are set up). */
  readonly signInAvailable: boolean;
  /** Whether a session the request carried has ended, so its cookie should be cleared. */
  readonly sessionEnded: boolean;
  access(product: ProductRef, options?: { fresh?: boolean }): Promise<ProductAccess>;
  /** A Build's download path: plain for a Public product, signed for an hour for a Private one. */
  downloadPath(buildId: string, isPublic: boolean): Promise<string>;
}

export interface AuthSetup {
  keys: AuthKeys;
  oauth: GitHubOAuth;
}

/** The deployment's sign-in, or undefined until its SESSION_ENCRYPTION_KEY and GitHub App are set. */
export async function authSetup(secret: string | undefined, oauth: GitHubOAuth | undefined): Promise<AuthSetup | undefined> {
  if (!secret || !oauth) return undefined;
  return { keys: await authKeys(secret), oauth };
}

export async function createViewer(db: D1Database, setup: AuthSetup | undefined, now: () => number, credential: { token: string; kind: SessionKind } | undefined): Promise<Viewer> {
  const auth: Auth | undefined = setup && { db, keys: setup.keys, oauth: setup.oauth, now };
  let session = auth && credential ? await findSession(auth, credential.token, credential.kind) : undefined;
  let sessionEnded = credential !== undefined && session === undefined;

  return {
    get session() {
      return session;
    },
    signInAvailable: auth !== undefined,
    get sessionEnded() {
      return sessionEnded;
    },
    async access(product, options) {
      if (isPublicProduct(product.applicationId, product.repositoryVisibility)) return "public";
      if (!auth || !session) return "sign_in";
      const answer = await repositoryAccess(auth, session, product.repositoryId, options);
      if (answer === "ended") {
        session = undefined;
        sessionEnded = true;
        return "sign_in";
      }
      return answer === "readable" ? "granted" : "no_access";
    },
    async downloadPath(buildId, isPublic) {
      const path = `/b/${buildId}/download`;
      if (isPublic || !setup) return path;
      return signedDownloadPath(setup.keys, buildId, now());
    },
  };
}

export async function signedDownloadPath(keys: AuthKeys, buildId: string, now: number): Promise<string> {
  const expires = Math.floor((now + DOWNLOAD_URL_TTL_MS) / 1000);
  const sig = await keys.sign(`download:${buildId}:${expires}`);
  return `/b/${buildId}/download?expires=${expires}&sig=${sig}`;
}

/** Whether a download URL's signature is this deployment's, for this Build, and unexpired. */
export async function verifyDownloadSignature(keys: AuthKeys, buildId: string, query: URLSearchParams, now: number): Promise<boolean> {
  const expires = query.get("expires");
  const sig = query.get("sig");
  if (!expires || !sig || !/^\d{1,12}$/.test(expires) || Number(expires) * 1000 <= now) return false;
  return keys.verify(`download:${buildId}:${expires}`, sig);
}

/** Signs a session out: its row goes, and with it the GitHub tokens Drop kept. */
export async function signOut(db: D1Database, viewer: Viewer): Promise<void> {
  if (viewer.session) await endSession(db, viewer.session.id);
}

/** The session cookie a browser sent, if any. */
export function sessionCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=") || undefined;
  }
  return undefined;
}

/** An app's session token, sent as a bearer token. */
export function bearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer (\S+)$/i)?.[1];
}
