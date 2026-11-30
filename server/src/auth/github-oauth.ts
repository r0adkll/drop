// GitHub's side of sign-in (docs/design.md#sign-in): the deployment's GitHub App's OAuth web flow
// and device flow, refreshing user tokens, and asking GitHub what a user can read with their token.
// Tests replace it with a fake.

export interface UserTokens {
  accessToken: string;
  /** When the access token expires; null when the App's tokens don't expire. */
  accessExpiresAt: number | null;
  refreshToken: string | null;
  refreshExpiresAt: number | null;
}

export interface GitHubUser {
  id: number;
  login: string;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  /** Seconds GitHub asks between polls. */
  interval: number;
}

export type DevicePoll =
  | { status: "pending" }
  /** Polled too soon: GitHub asks for a longer interval from now on. */
  | { status: "slow_down"; interval: number }
  | { status: "approved"; tokens: UserTokens }
  | { status: "denied" }
  | { status: "expired" }
  /** The App's *Enable Device Flow* setting is off. */
  | { status: "disabled" };

/** Whether the user can read a repository, or their token no longer works. */
export type RepositoryAccess = "readable" | "not_readable" | "token_invalid";

export interface GitHubOAuth {
  /** Whether the web flow can run: it needs the App's client secret, which the device flow doesn't. */
  readonly webFlowAvailable: boolean;
  authorizeUrl(redirectUri: string, state: string): string;
  /** Exchanges the web flow's code; undefined when GitHub refuses it. */
  exchangeCode(code: string, redirectUri: string): Promise<UserTokens | undefined>;
  /** Undefined when the refresh token no longer works, so the session must end. */
  refresh(refreshToken: string): Promise<UserTokens | undefined>;
  /** Undefined when the App's *Enable Device Flow* setting is off. */
  startDeviceFlow(): Promise<DeviceCode | undefined>;
  pollDeviceFlow(deviceCode: string): Promise<DevicePoll>;
  user(accessToken: string): Promise<GitHubUser | undefined>;
  repositoryAccess(accessToken: string, repositoryId: number): Promise<RepositoryAccess>;
}

const GITHUB = "https://github.com";
const API = "https://api.github.com";
const USER_AGENT = "Drop";

export interface GitHubOAuthOptions {
  clientId: string;
  /** Needed for the web flow and refreshing, not for the device flow. */
  clientSecret: string | undefined;
  now: () => number;
  fetch?: typeof fetch;
}

export function createGitHubOAuth(options: GitHubOAuthOptions): GitHubOAuth {
  const fetchFn = options.fetch ?? fetch;

  async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetchFn(`${GITHUB}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
      body: new URLSearchParams({ client_id: options.clientId, ...params }),
    });
    if (!response.ok) throw new Error(`GitHub's token endpoint answered ${response.status}.`);
    return (await response.json()) as Record<string, unknown>;
  }

  function tokensOf(body: Record<string, unknown>): UserTokens | undefined {
    if (typeof body.access_token !== "string") return undefined;
    const now = options.now();
    const seconds = (value: unknown) => (typeof value === "number" && value > 0 ? now + value * 1000 : null);
    return {
      accessToken: body.access_token,
      accessExpiresAt: seconds(body.expires_in),
      refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : null,
      refreshExpiresAt: seconds(body.refresh_token_expires_in),
    };
  }

  function withSecret(params: Record<string, string>): Record<string, string> {
    if (!options.clientSecret) throw new Error("GITHUB_APP_CLIENT_SECRET is not set.");
    return { ...params, client_secret: options.clientSecret };
  }

  const api = (path: string, token: string) =>
    fetchFn(`${API}${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": USER_AGENT, "x-github-api-version": "2022-11-28" },
    });

  return {
    webFlowAvailable: Boolean(options.clientSecret),

    authorizeUrl(redirectUri, state) {
      const query = new URLSearchParams({ client_id: options.clientId, redirect_uri: redirectUri, state });
      return `${GITHUB}/login/oauth/authorize?${query}`;
    },

    async exchangeCode(code, redirectUri) {
      return tokensOf(await tokenRequest(withSecret({ code, redirect_uri: redirectUri })));
    },

    async refresh(refreshToken) {
      return tokensOf(await tokenRequest(withSecret({ grant_type: "refresh_token", refresh_token: refreshToken })));
    },

    async startDeviceFlow() {
      const response = await fetchFn(`${GITHUB}/login/device/code`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
        body: new URLSearchParams({ client_id: options.clientId }),
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (body.error === "device_flow_disabled") return undefined;
      if (!response.ok || typeof body.device_code !== "string" || typeof body.user_code !== "string") {
        throw new Error(`GitHub's device code endpoint answered ${response.status}${typeof body.error === "string" ? ` (${body.error})` : ""}.`);
      }
      return {
        deviceCode: body.device_code,
        userCode: body.user_code,
        verificationUri: typeof body.verification_uri === "string" ? body.verification_uri : `${GITHUB}/login/device`,
        expiresAt: options.now() + (typeof body.expires_in === "number" ? body.expires_in : 900) * 1000,
        interval: typeof body.interval === "number" ? body.interval : 5,
      };
    },

    async pollDeviceFlow(deviceCode) {
      const body = await tokenRequest({ device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
      const tokens = tokensOf(body);
      if (tokens) return { status: "approved", tokens };
      switch (body.error) {
        case "authorization_pending":
          return { status: "pending" };
        case "slow_down":
          return { status: "slow_down", interval: typeof body.interval === "number" ? body.interval : 10 };
        case "access_denied":
          return { status: "denied" };
        case "expired_token":
          return { status: "expired" };
        case "device_flow_disabled":
          return { status: "disabled" };
        default:
          throw new Error(`GitHub refused the device code: ${String(body.error ?? "no reason given")}.`);
      }
    },

    async user(accessToken) {
      const response = await api("/user", accessToken);
      if (!response.ok) return undefined;
      const body = (await response.json()) as { id?: unknown; login?: unknown };
      return typeof body.id === "number" && typeof body.login === "string" ? { id: body.id, login: body.login } : undefined;
    },

    async repositoryAccess(accessToken, repositoryId) {
      // A user token sees only repositories both the user and the App can access (ADR 0010), so a
      // repository it can't read answers 404, as if it didn't exist.
      const response = await api(`/repositories/${repositoryId}`, accessToken);
      if (response.ok) return "readable";
      if (response.status === 401) return "token_invalid";
      if (response.status === 403 || response.status === 404) return "not_readable";
      throw new Error(`GitHub answered ${response.status} for repository ${repositoryId}.`);
    },
  };
}
