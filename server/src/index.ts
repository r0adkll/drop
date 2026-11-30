import { Hono, type Context } from "hono";
import { installationAllowedRepositories, type AllowedRepositories, type AllowList } from "./allowed-repositories";
import { createGitHubOAuth, GitHubUnavailableError, type GitHubOAuth } from "./auth/github-oauth";
import { randomToken } from "./auth/keys";
import { createSession, deleteExpiredSessions, pollDeviceSignIn, startDeviceSignIn, WEB_SESSION_MS, type SessionKind } from "./auth/sessions";
import {
  authSetup,
  bearerToken,
  createViewer,
  SESSION_COOKIE,
  sessionCookie,
  signOut,
  verifyDownloadSignature,
  type AuthSetup,
  type Viewer,
} from "./auth/viewer";
import type { PageViewer } from "./build-page/render";
import { renderMessagePage } from "./build-page/render";
import { config, indexPagesEnabled, lock } from "./config";
import { ApiError, type ErrorBody } from "./errors";
import type { components } from "./generated/openapi";
import { handlePullRequestEvent, handleWebhook, verifyWebhookSignature, WebhookPayloadError } from "./github-webhook";
import { createGitHubApp, NO_APP, type GitHubApp } from "./github/client";
import { postCommitComment } from "./github/commit-comment";
import { claimResync, resyncInstallations } from "./github/installations";
import { noteDeletedBuilds, updatePullRequestComment, type CommentTarget } from "./github/pull-request-comment";
import { createTokenVerifier, type GitHubClaims, type TokenVerifier } from "./oidc";
import { r2Presigner, type Presigner } from "./presign";
import { loadBuildPage } from "./build-page/model";
import { PAGE_SCRIPT, renderBuildPage } from "./build-page/render";
import { serveDownload } from "./download";
import { loadChannelPage, loadIndex, loadProductPage } from "./site-pages/model";
import { renderChannelPage, renderIndex, renderProductPage } from "./site-pages/render";
import { DROP_ICON_SVG } from "./icon";
import { sendBuildWebhooks } from "./notifications";
import { qrPng, qrSvg } from "./qr";
import { applyRetention } from "./retention-job";
import { checkBuild, checkForUpdate, parseUpdateCheck } from "./update-check";
import { buildUrl, completeUpload, createUpload, parseCreateUpload } from "./uploads";

type Health = components["schemas"]["Health"];
type WebhookResult = components["schemas"]["WebhookResult"];

export interface Dependencies {
  /** Listed Owners and repository exceptions, from the config and its lockfile. */
  allowList: AllowList;
  allowedRepositories: (env: Env) => AllowedRepositories;
  verifyToken: TokenVerifier;
  presigner: (env: Env) => Presigner;
  /** The deployment's GitHub App, or undefined until setup has created it and its key is set. */
  github: (env: Env) => GitHubApp | undefined;
  /** The GitHub App's OAuth, for signing Testers in; undefined until setup has created the App. */
  oauth: (env: Env) => GitHubOAuth | undefined;
  now: () => number;
  /** The fetch outgoing webhooks use; tests replace it. */
  webhookFetch?: typeof fetch;
}

const BUILD_ID = /^[0-9A-Za-z]{8}$/;

export function createApp(deps: Dependencies) {
  const app = new Hono<{ Bindings: Env }>();

  async function claimsOf(c: Context<{ Bindings: Env }>): Promise<GitHubClaims> {
    const header = c.req.header("authorization");
    const token = header?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) throw new ApiError(401, "token_missing", "Send the GitHub Actions OIDC token as a Bearer token.");
    return deps.verifyToken(token);
  }

  function waitUntil(c: Context): (promise: Promise<unknown>) => void {
    return (promise) => {
      try {
        c.executionCtx.waitUntil(promise);
      } catch {
        // No execution context (app.request in tests): let it run unawaited.
        promise.catch((error) => console.error(error));
      }
    };
  }

  // -------------------------------------------------------------------------------------------
  // Sign-in (docs/design.md#sign-in, ADR 0020)

  const setupFor = (env: Env): Promise<AuthSetup | undefined> => authSetup((env as AuthEnv).SESSION_ENCRYPTION_KEY, deps.oauth(env));

  /** The viewer behind a browser's session cookie, or an app's bearer token. */
  async function viewerOf(c: Context<{ Bindings: Env }>, kind: SessionKind): Promise<Viewer> {
    const token = kind === "web" ? sessionCookie(c.req.header("cookie")) : bearerToken(c.req.header("authorization"));
    return createViewer(c.env.DB, await setupFor(c.env), deps.now, token ? { token, kind } : undefined);
  }

  /** What a page needs to know about its viewer, and the headers that go with it. */
  function pageViewer(c: Context<{ Bindings: Env }>, viewer: Viewer): PageViewer {
    const url = new URL(c.req.url);
    url.searchParams.delete("retry");
    return {
      login: viewer.session?.login ?? null,
      signInAvailable: viewer.signInAvailable && (deps.oauth(c.env)?.webFlowAvailable ?? false),
      path: safeReturn(url.pathname + url.search),
    };
  }

  app.get("/auth/sign-in", async (c) => {
    const setup = await setupFor(c.env);
    const returnTo = safeReturn(c.req.query("return"));
    if (!setup || !setup.oauth.webFlowAvailable) {
      return c.html(
        renderMessagePage("Sign-in isn’t set up", "This Drop deployment can’t sign Testers in yet. Its operator finishes setting it up with ./drop setup.", { baseUrl: config.url }),
        503,
        pageHeaders(await pageContentSecurityPolicy(), false),
      );
    }
    const state = randomToken();
    c.header("set-cookie", cookie(SIGN_IN_COOKIE, `${state}.${btoa(returnTo)}`, { path: "/auth", maxAge: 600 }));
    return c.redirect(setup.oauth.authorizeUrl(`${config.url}/auth/callback`, state), 302);
  });

  app.get("/auth/callback", async (c) => {
    const setup = await setupFor(c.env);
    const [state, encodedReturn] = (readCookie(c.req.header("cookie"), SIGN_IN_COOKIE) ?? "").split(".");
    let returnTo = "/";
    try {
      returnTo = safeReturn(encodedReturn ? atob(encodedReturn) : undefined);
    } catch {
      // A mangled cookie: start again from the index.
    }
    const failed = async (heading: string, text: string) =>
      c.html(renderMessagePage(heading, text, { baseUrl: config.url }), 400, {
        ...pageHeaders(await pageContentSecurityPolicy(), false),
        "set-cookie": cookie(SIGN_IN_COOKIE, "", { path: "/auth", maxAge: 0 }),
      });
    if (!setup || !state || c.req.query("state") !== state) {
      return failed("Sign-in didn’t finish", "It didn’t start from this browser, or took too long. Go back to the page and sign in again.");
    }
    c.header("set-cookie", cookie(SIGN_IN_COOKIE, "", { path: "/auth", maxAge: 0 }));
    // Cancelled on GitHub: back to the page, still signed out.
    if (c.req.query("error")) return c.redirect(returnTo, 302);
    const code = c.req.query("code");
    const tokens = code ? await setup.oauth.exchangeCode(code, `${config.url}/auth/callback`) : undefined;
    const user = tokens ? await setup.oauth.user(tokens.accessToken) : undefined;
    if (!tokens || !user) return failed("Sign-in didn’t finish", "GitHub didn’t accept the sign-in. Go back to the page and try again.");
    const { token } = await createSession({ db: c.env.DB, keys: setup.keys, oauth: setup.oauth, now: deps.now }, "web", user, tokens);
    c.header("set-cookie", cookie(SESSION_COOKIE, token, { path: "/", maxAge: WEB_SESSION_MS / 1000 }), { append: true });
    return c.redirect(returnTo, 302);
  });

  app.post("/auth/sign-out", async (c) => {
    // A form on this deployment's own pages; a post from anywhere else is ignored.
    const origin = c.req.header("origin");
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const returnTo = safeReturn(typeof form.return === "string" ? form.return : undefined);
    if (origin && origin !== new URL(config.url).origin) return c.redirect(returnTo, 303);
    await signOut(c.env.DB, await viewerOf(c, "web"));
    c.header("set-cookie", cookie(SESSION_COOKIE, "", { path: "/", maxAge: 0 }));
    return c.redirect(returnTo, 303);
  });

  app.post("/api/v1/sign-in", async (c) => {
    const setup = await setupFor(c.env);
    const signIn = setup ? await startDeviceSignIn({ db: c.env.DB, keys: setup.keys, oauth: setup.oauth, now: deps.now }) : undefined;
    if (!signIn) throw new ApiError(503, "sign_in_unavailable", "This deployment can't sign apps in: its sign-in isn't set up, or its GitHub App's device flow is off.");
    return c.json<components["schemas"]["SignIn"]>(
      { signInId: signIn.signInId, userCode: signIn.userCode, verificationUri: signIn.verificationUri, expiresAt: new Date(signIn.expiresAt).toISOString(), interval: signIn.interval },
      201,
      { "cache-control": "no-store" },
    );
  });

  app.post("/api/v1/sign-in/poll", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { signInId?: unknown };
    if (typeof body.signInId !== "string" || body.signInId.length > 200) throw new ApiError(400, "invalid_request", "signInId is required.");
    const setup = await setupFor(c.env);
    if (!setup) throw new ApiError(503, "sign_in_unavailable", "This deployment can't sign apps in.");
    const result = await pollDeviceSignIn({ db: c.env.DB, keys: setup.keys, oauth: setup.oauth, now: deps.now }, body.signInId);
    return c.json<components["schemas"]["SignInPollResult"]>(result, 200, { "cache-control": "no-store" });
  });

  app.delete("/api/v1/session", async (c) => {
    await signOut(c.env.DB, await viewerOf(c, "app"));
    return c.body(null, 204);
  });

  app.get("/api/v1/health", (c) => c.json<Health>({ status: "ok" }));

  app.get("/favicon.svg", (c) => c.body(DROP_ICON_SVG, 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" }));

  app.post("/api/v1/uploads", async (c) => {
    const claims = await claimsOf(c);
    const body = await c.req.json().catch(() => {
      throw new ApiError(400, "invalid_request", "The body must be JSON.");
    });
    const response = await createUpload(
      {
        env: c.env,
        claims,
        allowedRepositories: deps.allowedRepositories(c.env),
        presigner: deps.presigner(c.env),
        now: deps.now(),
        waitUntil: waitUntil(c),
        resyncInstallations: () => resyncIfDue(deps, c.env),
      },
      parseCreateUpload(body),
    );
    return c.json(response, 201);
  });

  app.post("/api/v1/uploads/:buildId/complete", async (c) => {
    const buildId = c.req.param("buildId");
    if (!BUILD_ID.test(buildId)) throw new ApiError(404, "build_not_found", `There is no Build ${buildId}.`);
    const claims = await claimsOf(c);
    // Only a Build's first confirmation goes to webhooks; a later attempt of its run posts nothing.
    const isNew = !(await c.env.DB.prepare("SELECT 1 FROM builds WHERE id = ?").bind(buildId).first());
    const uploaded = await completeUpload({ env: c.env, claims, now: deps.now(), waitUntil: waitUntil(c) }, buildId);
    waitUntil(c)(announceBuild(deps, c.env, buildId, claims.repositoryOwnerId));
    // Wear Builds go to webhooks once those have a design of their own (docs/design.md#form-factors).
    const mobile = await c.env.DB.prepare("SELECT 1 FROM builds WHERE id = ? AND form_factor = 'mobile'").bind(buildId).first();
    if (mobile && isNew) {
      waitUntil(c)(
        sendBuildWebhooks(c.env as unknown as Record<string, unknown> & { DB: D1Database }, config.url, buildId, { fetch: deps.webhookFetch }).catch((error: unknown) => {
          console.error(`Sending webhooks for Build ${buildId} failed:`, error);
        }),
      );
    }
    return c.json(uploaded);
  });

  app.get("/api/v1/update", async (c) => {
    const installed = parseUpdateCheck(new URL(c.req.url).searchParams);
    const answer = await checkForUpdate(c.env.DB, installed, deps.now(), await viewerOf(c, "app"));
    return c.json(answer, 200, { "cache-control": "no-store" });
  });

  // Open in App (docs/design.md#open-in-app): one chosen Build, whatever the installed Channel.
  app.get("/api/v1/builds/:buildId/update", async (c) => {
    const buildId = c.req.param("buildId");
    const installed = parseUpdateCheck(new URL(c.req.url).searchParams);
    if (!BUILD_ID.test(buildId)) throw new ApiError(404, "build_not_found", `There is no Build ${buildId}.`);
    const answer = await checkBuild(c.env.DB, buildId, installed, deps.now(), await viewerOf(c, "app"));
    return c.json(answer, 200, { "cache-control": "no-store" });
  });

  app.post("/api/v1/github/webhook", async (c) => {
    const body = await c.req.arrayBuffer();
    if (!(await verifyWebhookSignature(c.env.GITHUB_WEBHOOK_SECRET, body, c.req.header("x-hub-signature-256")))) {
      throw new ApiError(401, "webhook_signature_invalid", "The X-Hub-Signature-256 header doesn't match the webhook secret.");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new ApiError(400, "invalid_request", "The body must be JSON.");
    }
    try {
      const event = c.req.header("x-github-event") ?? "";
      if (event === "pull_request") {
        const { outcome, comment } = await handlePullRequestEvent(c.env.DB, deps.allowList.owners, payload, deps.now());
        if (comment) waitUntil(c)(refreshComment(deps, c.env, comment));
        return c.json<WebhookResult>({ result: outcome });
      }
      const result = await handleWebhook(c.env.DB, deps.allowList.owners, event, payload, deps.now());
      return c.json<WebhookResult>({ result });
    } catch (error) {
      if (error instanceof WebhookPayloadError) throw new ApiError(400, "invalid_request", error.message);
      throw error;
    }
  });

  // A Build's QR code never changes: it encodes the Build page URL, which is fixed by its ID. It is
  // served for expired Builds too, so old comments keep their images.
  app.get("/b/:buildId/qr.svg", async (c) => {
    const buildId = await existingBuild(c.env, c.req.param("buildId"));
    return c.body(qrSvg(buildUrl(buildId)), 200, {
      "content-type": "image/svg+xml",
      "cache-control": "public, max-age=31536000, immutable",
    });
  });

  // For chat apps that don't render SVG (docs/design.md#notifications).
  app.get("/b/:buildId/qr.png", async (c) => {
    const buildId = await existingBuild(c.env, c.req.param("buildId"));
    return c.body(await qrPng(buildUrl(buildId)), 200, {
      "content-type": "image/png",
      "cache-control": "public, max-age=31536000, immutable",
    });
  });

  // Icons outlive their Build's file (docs/design.md#retention). A later attempt of the run may
  // bring a new icon under the same ID, so they are cached for an hour, not forever.
  app.get("/b/:buildId/icon", async (c) => {
    const buildId = c.req.param("buildId");
    const build = BUILD_ID.test(buildId)
      ? await c.env.DB.prepare("SELECT application_id, icon_key FROM builds WHERE id = ?").bind(buildId).first<{ application_id: string; icon_key: string | null }>()
      : null;
    // A Product's configured icon replaces the APK's, served from here so Build pages stay same-origin.
    const override = build && config.products?.[build.application_id]?.icon;
    if (override) {
      const upstream = await fetch(override, { cf: { cacheTtl: 3600, cacheEverything: true } });
      if (!upstream.ok || !upstream.body) throw new ApiError(404, "not_found", `Build ${buildId}'s configured icon is unavailable.`);
      return c.body(upstream.body, 200, {
        "content-type": upstream.headers.get("content-type") ?? "image/png",
        "cache-control": "public, max-age=3600",
      });
    }
    const icon = build?.icon_key ? await c.env.BUILDS.get(build.icon_key) : null;
    if (!icon) throw new ApiError(404, "not_found", `Build ${buildId} has no icon.`);
    return c.body(icon.body, 200, {
      "content-type": build!.icon_key!.endsWith(".webp") ? "image/webp" : "image/png",
      "cache-control": "public, max-age=3600",
      etag: icon.httpEtag,
    });
  });

  // The Build page (docs/design.md#build-pages). Every state renders here: available, expired, private
  // and unknown, so a link always lands on a page rather than an error body.
  // The index, Product and Channel pages (docs/design.md#site-pages). The index and Product pages
  // can be turned off in config; Channel pages stay reachable by link.
  // A page that may differ by viewer is kept by no shared cache once someone is signed in, and an
  // ended session's cookie is cleared.
  const sitePage = async (c: Context<{ Bindings: Env }>, viewer: Viewer, page: { status: number; html: string }) =>
    c.html(page.html, page.status as 200 | 403 | 404, {
      ...pageHeaders(await pageContentSecurityPolicy(), viewer.session !== undefined || page.status === 403),
      ...(viewer.sessionEnded ? { "set-cookie": cookie(SESSION_COOKIE, "", { path: "/", maxAge: 0 }) } : {}),
    });
  const renderContext = (c: Context<{ Bindings: Env }>, viewer: Viewer) => ({ baseUrl: config.url, viewer: pageViewer(c, viewer) });
  const fresh = (c: Context<{ Bindings: Env }>) => ({ fresh: c.req.query("retry") === "1" });
  const notFound = async (c: Context<{ Bindings: Env }>) => {
    const viewer = await viewerOf(c, "web");
    return sitePage(c, viewer, renderChannelPage({ kind: "not_found" }, renderContext(c, viewer)));
  };

  app.get("/", async (c) => {
    if (!indexPagesEnabled()) return notFound(c);
    const viewer = await viewerOf(c, "web");
    return sitePage(c, viewer, renderIndex(await loadIndex(c.env.DB, viewer), renderContext(c, viewer)));
  });

  app.get("/p/:applicationId", async (c) => {
    if (!indexPagesEnabled()) return notFound(c);
    const viewer = await viewerOf(c, "web");
    const model = await loadProductPage(c.env.DB, c.req.param("applicationId"), viewer, fresh(c));
    return sitePage(c, viewer, renderProductPage(model, renderContext(c, viewer)));
  });

  app.get("/p/:applicationId/c/*", async (c) => {
    const applicationId = c.req.param("applicationId");
    const prefix = `/p/${encodeURIComponent(applicationId)}/c/`;
    const path = new URL(c.req.url).pathname;
    if (!path.startsWith(prefix)) return notFound(c);
    let channel: string;
    try {
      channel = path.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
    } catch {
      return notFound(c);
    }
    const viewer = await viewerOf(c, "web");
    const model = await loadChannelPage(c.env.DB, applicationId, channel, viewer, fresh(c));
    return sitePage(c, viewer, renderChannelPage(model, renderContext(c, viewer)));
  });

  app.get("/b/:buildId", async (c) => {
    const viewer = await viewerOf(c, "web");
    const model = await loadBuildPage(c.env.DB, c.req.param("buildId"), viewer, fresh(c));
    const page = renderBuildPage(model, {
      ...renderContext(c, viewer),
      // Open in App's fallback: the browser found no app to open (docs/design.md#open-in-app).
      openFailed: c.req.query("open") === "failed",
    });
    // A Private product's page only reaches a signed-in Tester, whose pages no shared cache keeps.
    return sitePage(c, viewer, page);
  });

  // A Private product's file needs its signed URL, or a browser session that can read it.
  app.on(["GET", "HEAD"], "/b/:buildId/download", async (c) => {
    const buildId = c.req.param("buildId");
    return serveDownload(c.env, buildId, c.req.raw, async (product) => {
      const setup = await setupFor(c.env);
      if (setup && (await verifyDownloadSignature(setup.keys, buildId, new URL(c.req.url).searchParams, deps.now()))) return true;
      return (await (await viewerOf(c, "web")).access(product)) === "granted";
    });
  });

  app.notFound((c) => c.json<ErrorBody>({ code: "not_found", message: "Not found" }, 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json<ErrorBody>(err.body, err.status);
    if (err instanceof GitHubUnavailableError) {
      console.error(err.message);
      return c.json<ErrorBody>({ code: "github_unavailable", message: "GitHub is busy; try again in a moment." }, 503, { "retry-after": "5" });
    }
    console.error(err);
    return c.json<ErrorBody>({ code: "internal", message: "Internal error" }, 500);
  });

  return app;
}

/** Brings a pull request's comment up to date, logging rather than failing the request. */
async function refreshComment(deps: Dependencies, env: Env, target: CommentTarget): Promise<void> {
  const github = deps.github(env);
  if (!github) return;
  try {
    await updatePullRequestComment(env.DB, github, config.url, target);
  } catch (error) {
    console.error(`Updating the comment on ${target.repository}#${target.pullRequest} failed:`, error);
  }
}

let contentSecurityPolicy: Promise<string> | undefined;

/** The deployment's optional sign-in secrets (docs/design.md#sign-in); without them sign-in is off. */
type AuthEnv = Env & { SESSION_ENCRYPTION_KEY?: string; GITHUB_APP_CLIENT_SECRET?: string };

/** Carries a web sign-in's state and the page to return to, from /auth/sign-in to /auth/callback. */
const SIGN_IN_COOKIE = "drop_sign_in";

function cookie(name: string, value: string, options: { path: string; maxAge: number }): string {
  return `${name}=${value}; Path=${options.path}; Max-Age=${Math.floor(options.maxAge)}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || undefined;
  }
  return undefined;
}

/** A path on this deployment to come back to; anything else, such as another site, becomes the index. */
export function safeReturn(path: string | undefined): string {
  if (!path || path.length > 2000 || !path.startsWith("/") || path.startsWith("//") || /[\s\\]/.test(path)) return "/";
  return path;
}

/** Headers for every page: no shared cache once someone is signed in. */
function pageHeaders(contentSecurityPolicy: string, personal: boolean): Record<string, string> {
  return {
    "cache-control": personal ? "private, no-store" : "public, max-age=60",
    "content-security-policy": contentSecurityPolicy,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
  };
}

/** Nothing but the page itself: inline styles, its one script by hash, same-origin images, and forms that post back here. */
function pageContentSecurityPolicy(): Promise<string> {
  contentSecurityPolicy ??= crypto.subtle.digest("SHA-256", new TextEncoder().encode(PAGE_SCRIPT)).then((digest) => {
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    return [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `script-src 'sha256-${hash}'`,
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
  });
  return contentSecurityPolicy;
}

/**
 * Announces a newly confirmed Build: in its pull request's comment on a Pull request channel, with a
 * comment on its commit otherwise (docs/design.md#commit-comments). Wear Builds appear only in the
 * pull request comment for now (docs/design.md#form-factors).
 */
async function announceBuild(deps: Dependencies, env: Env, buildId: string, ownerId: number): Promise<void> {
  const github = deps.github(env);
  if (!github) return;
  const build = await env.DB
    .prepare(
      `SELECT c.pull_request, b.form_factor, p.repository_id, p.repository FROM builds b
       JOIN channels c ON c.id = b.channel_id JOIN products p ON p.application_id = b.application_id WHERE b.id = ?`,
    )
    .bind(buildId)
    .first<{ pull_request: number | null; form_factor: string; repository_id: number; repository: string }>();
  if (!build || (build.pull_request === null && build.form_factor === "wear")) return;
  const installation = await env.DB.prepare("SELECT id FROM installations WHERE account_id = ?").bind(ownerId).first<{ id: number }>();
  if (!installation) {
    console.warn(`No installation recorded for ${build.repository}'s owner, so its Build can't be announced on GitHub.`);
    return;
  }
  if (build.pull_request !== null) {
    await refreshComment(deps, env, {
      repositoryId: build.repository_id,
      repository: build.repository,
      pullRequest: build.pull_request,
      installationId: installation.id,
    });
    return;
  }
  try {
    const outcome = await postCommitComment(env.DB, github, config.url, buildId, installation.id, deps.now());
    if (outcome === "not_permitted") {
      console.warn(`The GitHub App can't comment on ${build.repository}'s commits: its installation hasn't accepted Contents read (ADR 0010).`);
    }
  } catch (error) {
    console.error(`Commenting on Build ${buildId}'s commit failed:`, error);
  }
}

/** The ID of a confirmed Build, expired or not; 404 otherwise. */
async function existingBuild(env: Env, buildId: string): Promise<string> {
  const found = BUILD_ID.test(buildId) && (await env.DB.prepare("SELECT 1 FROM builds WHERE id = ?").bind(buildId).first());
  if (!found) throw new ApiError(404, "build_not_found", `There is no Build ${buildId}.`);
  return buildId;
}

/** Resyncs installations unless another request did within the last minute. */
async function resyncIfDue(deps: Dependencies, env: Env): Promise<boolean> {
  const github = deps.github(env);
  if (!github || !(await claimResync(env.DB, deps.now()))) return false;
  try {
    await resyncInstallations(env.DB, github, deps.allowList.owners, deps.now());
    return true;
  } catch (error) {
    console.error("Resyncing GitHub App installations failed:", error);
    return false;
  }
}

/** The Cron Trigger's work. Retention (docs/design.md#retention) is not implemented yet. */
export async function runScheduled(deps: Dependencies, env: Env): Promise<void> {
  const failures: unknown[] = [];
  const attempt = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  };

  await attempt(async () => {
    const ended = await deleteExpiredSessions(env.DB, deps.now());
    if (ended > 0) console.log(`Sign-in: ${ended} expired sessions deleted.`);
  });

  await attempt(async () => {
    const result = await applyRetention(env.DB, env.BUILDS, deps.now());
    if (result.expiredBuilds.length > 0 || result.abandonedUploads > 0 || result.deletedObjects > 0) {
      console.log(
        `Retention: ${result.expiredBuilds.length} Builds expired, ${result.abandonedUploads} abandoned uploads dropped, ${result.deletedObjects} files deleted.`,
      );
    }
  });

  const github = deps.github(env);
  if (github) {
    await attempt(async () => {
      // Hourly, whatever the rate limit says; recording it keeps request-triggered resyncs spaced.
      await claimResync(env.DB, deps.now());
      await resyncInstallations(env.DB, github, deps.allowList.owners, deps.now());
    });
    await attempt(async () => {
      await noteDeletedBuilds(env.DB, github, deps.now());
    });
  } else {
    failures.push(new Error(`Can't resync GitHub App installations or edit pull request comments: ${gitHubAppProblem(env)}`));
  }

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join("; "));
}

// One client per App and key for the isolate's lifetime, so its JWT and installation tokens are reused.
const gitHubApps = new Map<string, GitHubApp>();

function gitHubAppProblem(env: Env): string {
  if (!lock.app) return NO_APP;
  return "the GITHUB_APP_PRIVATE_KEY secret is not set; add it with `wrangler secret put GITHUB_APP_PRIVATE_KEY`.";
}

function deploymentGitHubApp(env: Env): GitHubApp | undefined {
  const appId = lock.app?.id;
  const privateKey = env.GITHUB_APP_PRIVATE_KEY;
  if (!appId || !privateKey) {
    console.warn(`The GitHub App is unavailable: ${gitHubAppProblem(env)}`);
    return undefined;
  }
  const key = `${appId}:${privateKey}`;
  let github = gitHubApps.get(key);
  if (!github) {
    github = createGitHubApp({ appId, privateKey });
    gitHubApps.set(key, github);
  }
  return github;
}

const allowList: AllowList = { owners: lock.owners, exceptions: config.repositories };

const productionDependencies: Dependencies = {
  allowList,
  allowedRepositories: (env) => installationAllowedRepositories(env.DB, allowList),
  // Module scope, so the GitHub key set is cached for the isolate's lifetime.
  verifyToken: createTokenVerifier({ audience: config.url }),
  presigner: (env) =>
    r2Presigner({
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucket: env.R2_BUCKET_NAME,
    }),
  github: deploymentGitHubApp,
  oauth: (env) =>
    lock.app?.clientId
      ? createGitHubOAuth({ clientId: lock.app.clientId, clientSecret: (env as AuthEnv).GITHUB_APP_CLIENT_SECRET, now: Date.now })
      : undefined,
  now: Date.now,
};

export const app = createApp(productionDependencies);

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runScheduled(productionDependencies, env));
  },
} satisfies ExportedHandler<Env>;
