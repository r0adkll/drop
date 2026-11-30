# Drop holds Testers' GitHub tokens and hands out its own sessions

A Tester signs in to a Private product through the deployment's GitHub App: on a Build page with the
App's web flow, in an app with its device flow, which Drop runs on the app's behalf. Either way Drop
receives the GitHub user access token and refresh token, keeps them encrypted in D1 with a Worker
secret, and gives the browser or app only an opaque Drop session: a random ID in an HttpOnly cookie,
or a bearer token the SDK stores. Drop asks GitHub whether the session's user can read a Product's
repository with that user token, whose view is limited to repositories both the user and the App can
see (ADR 0010), and keeps each answer for 10 minutes.

## Considered Options

- **A stateless encrypted cookie holding the GitHub tokens:** needs no table, but a session can't be
  revoked before it expires, and every request carries GitHub credentials.
- **The device talking to GitHub directly** and trading its GitHub token for a Drop token: Drop
  would still have to keep the GitHub tokens to recheck access, and they would pass through the
  device on the way.
- **Checking access on every request:** removal would take effect at once, at the cost of a GitHub
  call on every page view and Update check. Ten minutes was judged short enough.

## Consequences

- A leak of D1 alone exposes no usable token; with the Worker's `SESSION_ENCRYPTION_KEY` it exposes
  Testers' GitHub user tokens, which can read only what the App can read and what they can, and
  expire within 8 hours.
- Someone removed from a repository keeps access for up to 10 minutes. A session whose GitHub
  refresh fails, or whose authorisation the Tester revoked on GitHub, ends.
- The App needs *Enable Device Flow* ticked in its settings, which its manifest can't set.
- A Private product's downloads go through URLs signed for an hour after the access check, so
  `DownloadManager` can resume them without a session.
