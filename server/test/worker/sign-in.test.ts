import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { GitHubUnavailableError, type DeviceCode, type DevicePoll, type GitHubOAuth, type RepositoryAccess, type UserTokens } from "../../src/auth/github-oauth";
import { createTestApp, NOW, seedBuild } from "./support";

// Sign-in for Private products (docs/design.md#sign-in, ADR 0020), against a fake GitHub.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A GitHub that knows one user, octocat, and which repositories they can read. */
function fakeGitHub() {
  const state = {
    readable: new Set<number>(),
    /** Tokens GitHub still honours. */
    live: new Set<string>(),
    refreshWorks: true,
    accessChecks: 0,
    devicePolls: [] as DevicePoll["status"][],
    deviceFlowEnabled: true,
    issued: 0,
    now: NOW,
  };
  const issue = (): UserTokens => {
    state.issued += 1;
    const accessToken = `ghu_${state.issued}`;
    state.live.add(accessToken);
    return { accessToken, accessExpiresAt: state.now + 8 * HOUR, refreshToken: `ghr_${state.issued}`, refreshExpiresAt: state.now + 180 * 24 * HOUR };
  };
  const oauth: GitHubOAuth = {
    webFlowAvailable: true,
    authorizeUrl: (redirectUri, s) => `https://github.com/login/oauth/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${s}`,
    exchangeCode: async (code) => (code === "good-code" ? issue() : undefined),
    refresh: async () => (state.refreshWorks ? issue() : undefined),
    startDeviceFlow: async (): Promise<DeviceCode | undefined> =>
      state.deviceFlowEnabled
        ? { deviceCode: "device-1", userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device", expiresAt: state.now + 15 * MINUTE, interval: 5 }
        : undefined,
    pollDeviceFlow: async (): Promise<DevicePoll> => {
      const status = state.devicePolls.shift() ?? "pending";
      return status === "approved" ? { status, tokens: issue() } : status === "slow_down" ? { status, interval: 10 } : ({ status } as DevicePoll);
    },
    user: async (token) => (state.live.has(token) ? { id: 583231, login: "octocat" } : undefined),
    repositoryAccess: async (token, repositoryId): Promise<RepositoryAccess> => {
      state.accessChecks += 1;
      if (!state.live.has(token)) return "token_invalid";
      return state.readable.has(repositoryId) ? "readable" : "not_readable";
    },
  };
  return { oauth, state };
}

async function setUp() {
  const github = fakeGitHub();
  const test = await createTestApp({ oauth: () => github.oauth });
  const advance = (ms: number) => {
    test.advance(ms);
    github.state.now += ms;
  };
  return { ...test, github, advance };
}

let repositories = 90_000;
async function privateBuild() {
  repositories += 1;
  const build = await seedBuild({ repositoryId: repositories, visibility: "private" });
  await env.BUILDS.put(`builds/${build.id}/1/app.apk`, new Uint8Array([1, 2, 3, 4]));
  return { ...build, repositoryId: repositories };
}

const cookiesOf = (response: Response) => response.headers.getSetCookie();
const cookieValue = (response: Response, name: string) =>
  cookiesOf(response)
    .map((c) => c.split(";")[0]!)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** Signs a browser in through /auth/sign-in and /auth/callback, answering its session cookie. */
async function signInOnTheWeb(app: Awaited<ReturnType<typeof setUp>>["app"], returnTo: string): Promise<string> {
  const start = await app.request(`/auth/sign-in?return=${encodeURIComponent(returnTo)}`, {}, env);
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const signInCookie = cookieValue(start, "drop_sign_in")!;
  const callback = await app.request(`/auth/callback?code=good-code&state=${state}`, { headers: { cookie: `drop_sign_in=${signInCookie}` } }, env);
  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toBe(returnTo);
  return cookieValue(callback, "drop_session")!;
}

describe("signing in on the web", () => {
  it("returns to the Build page, which then shows the Build to a Tester who can read its repository", async () => {
    const { app, github } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);

    const before = await app.request(`/b/${build.id}`, {}, env);
    expect(before.status).toBe(403);
    expect(await before.text()).toContain(`href="/auth/sign-in?return=%2Fb%2F${build.id}"`);

    const session = await signInOnTheWeb(app, `/b/${build.id}`);
    const page = await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    const html = await page.text();
    expect(html).toContain("@octocat");
    expect(html).toContain('class="chip private"');
    expect(html).toMatch(new RegExp(`href="/b/${build.id}/download\\?expires=\\d+&amp;sig=[\\w-]+"`));
  });

  it("refuses a callback that didn't start in this browser", async () => {
    const { app } = await setUp();
    const response = await app.request("/auth/callback?code=good-code&state=forged", {}, env);
    expect(response.status).toBe(400);
    expect(cookieValue(response, "drop_session")).toBeUndefined();
  });

  it("never sends the browser to another site after signing in", async () => {
    const { app } = await setUp();
    const session = await signInOnTheWeb(app, "/");
    expect(session).toBeTruthy();
    const start = await app.request(`/auth/sign-in?return=${encodeURIComponent("//evil.example.com/")}`, {}, env);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const callback = await app.request(`/auth/callback?code=good-code&state=${state}`, { headers: { cookie: `drop_sign_in=${cookieValue(start, "drop_sign_in")}` } }, env);
    expect(callback.headers.get("location")).toBe("/");
  });

  it("keeps a no for 10 minutes, and Try again asks GitHub at once", async () => {
    const { app, github, advance } = await setUp();
    const build = await privateBuild();
    const session = await signInOnTheWeb(app, `/b/${build.id}`);
    const get = (query = "") => app.request(`/b/${build.id}${query}`, { headers: { cookie: `drop_session=${session}` } }, env);

    const refused = await get();
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Your account can’t see this Build");

    github.state.readable.add(build.repositoryId);
    expect((await get()).status).toBe(403);
    expect((await get("?retry=1")).status).toBe(200);

    github.state.readable.delete(build.repositoryId);
    advance(11 * MINUTE);
    expect((await get()).status).toBe(403);
  });

  it("ends the session when GitHub's refresh no longer works", async () => {
    const { app, github, advance } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);
    const session = await signInOnTheWeb(app, `/b/${build.id}`);

    advance(9 * HOUR);
    const refreshed = await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env);
    expect(refreshed.status).toBe(200);

    github.state.refreshWorks = false;
    advance(9 * HOUR);
    const ended = await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env);
    expect(ended.status).toBe(403);
    expect(await ended.text()).toContain("Sign in to see this Build");
    expect(cookiesOf(ended).some((c) => c.startsWith("drop_session=;"))).toBe(true);
  });

  it("signs out with the page's own form, and ignores one posted from elsewhere", async () => {
    const { app, github } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);
    const session = await signInOnTheWeb(app, `/b/${build.id}`);
    const signOut = (origin: string) =>
      app.request(
        "/auth/sign-out",
        { method: "POST", headers: { cookie: `drop_session=${session}`, origin, "content-type": "application/x-www-form-urlencoded" }, body: `return=${encodeURIComponent(`/b/${build.id}`)}` },
        env,
      );

    expect((await signOut("https://evil.example.com")).status).toBe(303);
    expect((await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env)).status).toBe(200);

    const out = await signOut("https://drop.example.com");
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe(`/b/${build.id}`);
    expect((await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env)).status).toBe(403);
  });

  it("lists a Private product on the index only for a Tester who can read it", async () => {
    const { app, github } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);
    const session = await signInOnTheWeb(app, "/");
    const signedOut = await (await app.request("/", {}, env)).text();
    expect(signedOut).not.toContain(build.applicationId);
    expect(signedOut).toContain('href="/auth/sign-in?return=%2F"');
    const signedIn = await (await app.request("/", { headers: { cookie: `drop_session=${session}` } }, env)).text();
    expect(signedIn).toContain(`/p/${build.applicationId}`);
  });
});

describe("Private downloads", () => {
  it("serve a signed URL for an hour, and nothing unsigned without a session", async () => {
    const { app, github, advance } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);
    const session = await signInOnTheWeb(app, `/b/${build.id}`);
    const html = await (await app.request(`/b/${build.id}`, { headers: { cookie: `drop_session=${session}` } }, env)).text();
    const signed = html.match(new RegExp(`/b/${build.id}/download\\?expires=\\d+&amp;sig=[\\w-]+`))![0].replace("&amp;", "&");

    const download = await app.request(signed, {}, env);
    expect(download.status).toBe(200);
    expect(download.headers.get("cache-control")).toBe("private, max-age=300");
    expect((await app.request(`/b/${build.id}/download`, {}, env)).status).toBe(404);
    expect((await app.request(signed.replace(/sig=[\w-]+/, "sig=forged"), {}, env)).status).toBe(404);
    expect((await app.request(`/b/${build.id}/download`, { headers: { cookie: `drop_session=${session}` } }, env)).status).toBe(200);

    advance(61 * MINUTE);
    expect((await app.request(signed, {}, env)).status).toBe(404);
  });
});

describe("signing an app in with the device flow", () => {
  const updateQuery = (applicationId: string) =>
    `/api/v1/update?applicationId=${applicationId}&channel=main&runId=1&signer=${"3a".repeat(32)}&versionCode=4127`;

  it("polls GitHub no faster than it allows, then answers the app's session token", async () => {
    const { app, github, advance } = await setUp();
    const build = await privateBuild();
    github.state.readable.add(build.repositoryId);

    const started = await app.request("/api/v1/sign-in", { method: "POST" }, env);
    expect(started.status).toBe(201);
    const signIn = (await started.json()) as { signInId: string; userCode: string; interval: number };
    expect(signIn.userCode).toBe("WDJB-MJHT");
    const poll = async () =>
      (await (await app.request("/api/v1/sign-in/poll", { method: "POST", body: JSON.stringify({ signInId: signIn.signInId }) }, env)).json()) as {
        status: string;
        token?: string;
        login?: string;
      };

    github.state.devicePolls = ["approved"];
    expect((await poll()).status).toBe("pending");
    expect(github.state.devicePolls).toEqual(["approved"]);

    advance(5_000);
    const approved = await poll();
    expect(approved).toMatchObject({ status: "signed_in", login: "octocat" });
    expect(await poll()).toEqual({ status: "expired" });

    const refused = await app.request(updateQuery(build.applicationId), {}, env);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe("sign_in_required");

    const answer = await app.request(updateQuery(build.applicationId), { headers: { authorization: `Bearer ${approved.token}` } }, env);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { status: string; update: { downloadUrl: string } };
    expect(body.status).toBe("update");
    expect(body.update.downloadUrl).toMatch(new RegExp(`^https://drop.example.com/b/${build.id}/download\\?expires=\\d+&sig=`));

    github.state.readable.delete(build.repositoryId);
    advance(11 * MINUTE);
    const noAccess = await app.request(updateQuery(build.applicationId), { headers: { authorization: `Bearer ${approved.token}` } }, env);
    expect(((await noAccess.json()) as { code: string }).code).toBe("no_access");

    expect((await app.request("/api/v1/session", { method: "DELETE", headers: { authorization: `Bearer ${approved.token}` } }, env)).status).toBe(204);
    const signedOut = await app.request(updateQuery(build.applicationId), { headers: { authorization: `Bearer ${approved.token}` } }, env);
    expect(((await signedOut.json()) as { code: string }).code).toBe("sign_in_required");
  });

  it("answers denied when the Tester cancels on GitHub", async () => {
    const { app, github, advance } = await setUp();
    const { signInId } = (await (await app.request("/api/v1/sign-in", { method: "POST" }, env)).json()) as { signInId: string };
    github.state.devicePolls = ["denied"];
    advance(5_000);
    const result = await app.request("/api/v1/sign-in/poll", { method: "POST", body: JSON.stringify({ signInId }) }, env);
    expect(await result.json()).toEqual({ status: "denied" });
  });

  it("says sign-in is unavailable without the App, or with its device flow off", async () => {
    const plain = await createTestApp();
    const response = await plain.app.request("/api/v1/sign-in", { method: "POST" }, env);
    expect(response.status).toBe(503);
    expect(((await response.json()) as { code: string }).code).toBe("sign_in_unavailable");

    const { app, github } = await setUp();
    github.state.deviceFlowEnabled = false;
    expect((await app.request("/api/v1/sign-in", { method: "POST" }, env)).status).toBe(503);
  });

  it("answers a retryable 503 while GitHub keeps refusing", async () => {
    const { app, github } = await setUp();
    github.oauth.startDeviceFlow = async () => {
      throw new GitHubUnavailableError("GitHub's /login/device/code answered 429.");
    };
    const response = await app.request("/api/v1/sign-in", { method: "POST" }, env);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(((await response.json()) as { code: string }).code).toBe("github_unavailable");
  });

  it("keeps an app session's token out of D1", async () => {
    const { app, github, advance } = await setUp();
    const { signInId } = (await (await app.request("/api/v1/sign-in", { method: "POST" }, env)).json()) as { signInId: string };
    github.state.devicePolls = ["approved"];
    advance(5_000);
    const { token } = (await (await app.request("/api/v1/sign-in/poll", { method: "POST", body: JSON.stringify({ signInId }) }, env)).json()) as { token: string };
    const row = await env.DB.prepare("SELECT id, access_token FROM sessions WHERE kind = 'app' ORDER BY created_at DESC LIMIT 1").first<{ id: string; access_token: string }>();
    expect(row!.id).not.toBe(token);
    expect(row!.access_token).not.toContain("ghu_");
  });
});
