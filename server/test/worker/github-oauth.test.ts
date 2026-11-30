import { describe, expect, it } from "vitest";
import { createGitHubOAuth, GitHubUnavailableError } from "../../src/auth/github-oauth";

/** A fetch that answers each request with the next status, and a device code once it's 200. */
function answering(...statuses: number[]) {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    const status = statuses.shift() ?? 200;
    return status === 200
      ? Response.json({ device_code: "d", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 })
      : new Response("", { status });
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

describe("GitHub's OAuth endpoints", () => {
  const sleeps: number[] = [];
  const oauth = (fetch: typeof globalThis.fetch) =>
    createGitHubOAuth({ clientId: "Iv1.abc", clientSecret: undefined, now: () => 0, fetch, sleep: async (ms) => void sleeps.push(ms) });

  it("retries a 429 or 5xx, then gives up with GitHubUnavailableError", async () => {
    sleeps.length = 0;
    const flaky = answering(429, 502);
    expect((await oauth(flaky.fetch).startDeviceFlow())?.userCode).toBe("WDJB-MJHT");
    expect(flaky.urls).toHaveLength(3);
    expect(sleeps).toEqual([400, 1200]);

    const busy = answering(429, 429, 429);
    await expect(oauth(busy.fetch).startDeviceFlow()).rejects.toBeInstanceOf(GitHubUnavailableError);
    expect(busy.urls).toHaveLength(3);
  });

  it("doesn't retry a refusal", async () => {
    const refused = answering(400);
    await expect(oauth(refused.fetch).startDeviceFlow()).rejects.not.toBeInstanceOf(GitHubUnavailableError);
    expect(refused.urls).toHaveLength(1);
  });
});
