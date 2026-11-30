import { closedPullRequestHours } from "../config";
import { describeChange, firstLine } from "../headline";
import { DROP_ICON_SVG } from "../icon";
import { intentUrl } from "../open-in-app";
import { qrSvg } from "../qr";
import { buildDays, pullRequestBuildDays, type Kept } from "../retention";
import type { BuildPageModel, LinkedBuild, PageBuild } from "./model";

// The Build page (docs/design.md#build-pages), rendered on the server as one self-contained
// document: system fonts, inline CSS, an inline QR code and one small inline script, so a Tester's
// browser makes no request beyond this deployment.

export interface RenderedPage {
  status: 200 | 403 | 404;
  html: string;
}

export interface RenderContext {
  /** The deployment's URL, without a trailing slash. */
  baseUrl: string;
  /** Who is looking, for the account strip and the sign-in pages (docs/design.md#sign-in). */
  viewer?: PageViewer;
}

export interface PageViewer {
  /** The signed-in Tester's GitHub login, or null. */
  login: string | null;
  /** Whether this deployment can sign Testers in. */
  signInAvailable: boolean;
  /** This page's path, which signing in and out come back to. */
  path: string;
}

export interface BuildPageContext extends RenderContext {
  /** Open in App fell back to the page: the browser found no app to open (docs/design.md#open-in-app). */
  openFailed?: boolean;
}

export function renderBuildPage(model: BuildPageModel, ctx: BuildPageContext): RenderedPage {
  switch (model.kind) {
    case "not_found":
      return { status: 404, html: notFoundPage(ctx) };
    case "sign_in":
      return { status: 403, html: signInPage("Build", ctx) };
    case "no_access":
      return { status: 403, html: noAccessPage("Build", ctx) };
    case "available":
      return { status: 200, html: availablePage(model.build, model.newer, model.kept, ctx) };
    case "expired":
      return { status: 200, html: expiredPage(model.build, model.next, ctx) };
  }
}

// ---------------------------------------------------------------------------------------------
// Pages

function availablePage(build: PageBuild, newer: LinkedBuild | null, kept: Kept, ctx: BuildPageContext): string {
  const url = pageUrl(ctx, build.id);
  const download = build.downloadPath;
  const { headline, commitLine, whatsNew } = headlineOf(build);
  const ended = build.channel.endedAt !== null;
  const wear = build.formFactor === "wear";
  const chips =
    privateChip(build.isPrivate) +
    wearChip(build) +
    `<span class="chip">${esc(build.channel.name)}</span>` +
    (ended ? `<span class="chip">Ended</span>` : newer === null ? `<span class="chip new">Newest on ${esc(build.channel.name)}</span>` : "");

  const banner = newer
    ? `<div class="banner" role="note"><p><b>A newer Build is on ${esc(build.channel.name)}</b></p>` +
      `<p>${esc(version(newer))}, uploaded ${time(newer.uploadedAt)}.</p>` +
      `<a class="btn quiet" href="/b/${esc(newer.id)}">Open the newest Build</a></div>`
    : "";

  const facts: [string, string][] = [];
  if (build.channel.pullRequest !== null) facts.push(["Pull request", pullRequestLink(build)]);
  if (commitLine === null) facts.push(["Commit", commitLink(build)]);
  facts.push(
    ["CI run", runLink(build)],
    ["Uploaded", time(build.uploadedAt, true)],
    ["Size", esc(formatSize(build.fileSize))],
    ["Kept", keptText(build, kept)],
  );
  if (!wear && build.sibling) {
    facts.push(["Watch app", `<a href="/b/${esc(build.sibling.id)}">${esc(version(build.sibling))}</a> <span class="muted">· Wear OS Build from this run</span>`]);
  }

  const help = wear
    ? `<div class="banner phone-only" role="note"><p><b>This is the watch app.</b> Your phone can’t install it. Install it on your ` +
      `watch from a computer with adb; this page’s link works there too.</p>` +
      (build.sibling ? `<p><a href="/b/${esc(build.sibling.id)}">Open the phone app from this run</a></p>` : "") +
      `</div>`
    : `<div class="help phone-only"><p><b>First install from Drop?</b> Tap Install, then open the downloaded file. ` +
    `Android asks you to allow installs from this browser once.</p>` +
    `<p><b>“App not installed”?</b> The copy on your phone was signed with a different key. Uninstall it, then install this Build.</p></div>`;

  // Open in App (docs/design.md#open-in-app): phones only, since only they can open the app.
  const openInApp = !wear && build.openInApp ? intentUrl(build.openInApp, build.applicationId, `${url}?open=failed`) : null;
  const openFailed =
    openInApp && ctx.openFailed
      ? `<div class="banner" role="status"><p><b>${esc(build.name)} didn’t open.</b> It isn’t on this phone, or the copy you have ` +
        `doesn’t support Open in App yet. Tap Install to get this Build.</p></div>`
      : "";

  const installPanel = wear ? watchPanel(build, url, download) : qrPanel(url, download);
  const install = `<a class="btn primary" href="${esc(download)}">${DOWNLOAD_ICON}Install · ${esc(formatSize(build.fileSize))}</a>`;
  const installBar = wear
    ? `<div class="install-bar phone-only"><div class="bar-btns"><button class="btn quiet" type="button" data-copy="bar-copy-field" hidden>Copy link for your computer</button>` +
      `<a class="btn quiet" href="${esc(download)}">Download APK · ${esc(formatSize(build.fileSize))}</a></div>` +
      `<input class="copy-field" id="bar-copy-field" type="text" readonly value="${esc(url)}" aria-label="Build page link" hidden></div>`
    : openInApp
      ? `<div class="install-bar phone-only"><div class="bar-btns">${install}<a class="btn quiet" href="${esc(openInApp)}">${OPEN_ICON}Open in App</a></div></div>`
      : `<div class="install-bar phone-only">${install}</div>`;

  const body =
    accountStrip(ctx) +
    `<header class="head"><div class="wrap">${banner}${appRow(build, chips)}` +
    `<div class="hero"><h1>${esc(headline)}</h1>${commitLine ?? ""}</div></div></header>` +
    `<main class="wrap body${wear ? " watch" : ""}"><section class="details" aria-labelledby="about">${openFailed}` +
    (whatsNew
      ? `<section class="notes" aria-labelledby="whats-new"><h2 class="label" id="whats-new">What’s new</h2>` +
        `<p class="notes-text">${linkified(whatsNew)}</p></section>`
      : "") +
    `<h2 class="label" id="about">About this Build</h2>${dl(facts)}${help}${technical(build)}</section>${installPanel}</main>` +
    footer(ctx) +
    installBar;

  const forWear = wear ? " for Wear OS" : "";
  return document(
    {
      title: `${build.name} ${version(build)}${forWear} · ${build.channel.name}`,
      description: `${headline} · ${build.channel.name}`,
      ogTitle: `${build.name} ${version(build)}${forWear}`,
      url,
      image: build.hasIcon ? `${ctx.baseUrl}/b/${build.id}/icon` : null,
    },
    body,
  );
}

function qrPanel(url: string, download: string): string {
  return (
    `<aside class="panel qr-panel" aria-label="Install on your Android phone"><p class="label">Install on your Android phone</p>` +
    `<div class="qr">${qrSvg(url)}</div>` +
    `<ol class="steps"><li>Scan the code with your phone’s camera.</li><li>Tap Install on the page that opens.</li>` +
    `<li>If Android asks, allow installs from your browser. It only asks once.</li></ol>` +
    `<div class="btns"><a class="btn quiet" href="${esc(download)}">Download APK</a>` +
    `<button class="btn quiet" type="button" id="copy-link" data-copy="copy-field" hidden>Copy link</button></div>` +
    `<input class="copy-field" id="copy-field" type="text" readonly value="${esc(url)}" aria-label="Build page link" hidden></aside>`
  );
}

/** Wear OS: Builds a watch installs over adb from a computer, since a phone can't install them (docs/design.md#form-factors). */
function watchPanel(build: PageBuild, url: string, download: string): string {
  const file = `${build.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app"}-wear.apk`;
  // One line each, so a paste runs them whatever the shell; the panel wraps them for show. A Private
  // product's signed URL holds a `&`, so the URL is quoted.
  const source = new URL(download, url).toString();
  const commands = `curl -fLo ${file} ${download.includes("?") ? `"${source}"` : source}\nadb install -r ${file}`;
  const sibling = build.sibling
    ? `<a class="sibling" href="/b/${esc(build.sibling.id)}">${icon(build.sibling.hasIcon ? `/b/${build.sibling.id}/icon` : null, false)}` +
      `<span><span class="small">Phone app from this run</span><span class="sibling-name">${esc(build.sibling.name)} ${esc(version(build.sibling))}</span></span></a>`
    : "";
  return (
    `<aside class="panel qr-panel" aria-label="Install on your Wear OS watch"><p class="label">Install on your Wear OS watch</p>` +
    `<p>This is the watch app. Install it from a computer with adb.</p>` +
    `<ol class="steps watch-steps"><li><p>Connect your watch. Turn on Wireless debugging in its Developer options (the first time, ` +
    `<a href="${ADB_PAIRING_DOCS}">pair it</a>), then connect to the address it shows:</p>` +
    `<pre class="cmd">adb connect &lt;address on your watch&gt;</pre></li>` +
    `<li><p>Download the APK and install it:</p><pre class="cmd" id="watch-commands">${esc(commands)}</pre>` +
    `<div class="btns"><button class="btn quiet" type="button" data-copy="watch-commands" hidden>Copy commands</button>` +
    `<a class="btn quiet" href="${esc(download)}">Download APK</a></div></li></ol>${sibling}</aside>`
  );
}

function wearChip(build: PageBuild): string {
  return build.formFactor === "wear" ? `<span class="chip wear">Wear OS</span>` : "";
}

function expiredPage(build: PageBuild, next: Extract<BuildPageModel, { kind: "expired" }>["next"], ctx: RenderContext): string {
  const channel = build.channel.name;
  const removed = build.deletedReason === "operator";
  const chips = `${privateChip(build.isPrivate)}${wearChip(build)}<span class="chip">${esc(channel)}</span><span class="chip">${removed ? "Removed" : "Expired"}</span>`;

  let explanation: string;
  if (removed) {
    explanation = `This Drop deployment’s operator removed it on ${date(build.deletedAt!)}.`;
  } else if (next.because === "channel_ended" && build.channel.pullRequest !== null && build.channel.endedAt !== null) {
    explanation =
      `Pull request #${build.channel.pullRequest} was closed on ${date(build.channel.endedAt)}, and the Builds on ` +
      `<code>${esc(channel)}</code> were deleted ${hoursLater(closedPullRequestHours(build.applicationId))}.`;
  } else {
    const days = build.channel.pullRequest !== null ? pullRequestBuildDays(build.applicationId) : buildDays(build.applicationId);
    explanation =
      `Builds on <code>${esc(channel)}</code> are deleted ${days} days after upload, unless they are the newest. ` +
      `This one was uploaded on ${date(build.uploadedAt)} and deleted on ${date(build.deletedAt!)}.`;
  }

  let nextPanel: string;
  if (next.build) {
    nextPanel =
      `<aside class="panel next-panel" aria-labelledby="newest"><p class="label" id="newest">Newest on ${esc(next.channel!)}</p>` +
      `<div class="app">${icon(next.build.hasIcon ? `/b/${next.build.id}/icon` : null, false)}<div><span class="app-name">${esc(next.build.name)}</span>` +
      `<span class="ver">${esc(version(next.build))} · ${time(next.build.uploadedAt)}</span></div></div>` +
      `<a class="btn primary" href="/b/${esc(next.build.id)}">Open its Build page</a></aside>`;
  } else {
    const sentence =
      next.channel === null
        ? `${esc(build.name)} has no default Channel yet, so there is no newer Build to offer.`
        : `There is no Build on <code>${esc(next.channel)}</code> to offer instead yet.`;
    nextPanel = `<aside class="panel next-panel"><p class="muted">${sentence}</p></aside>`;
  }

  const facts: [string, string][] = [];
  if (build.channel.pullRequest !== null) facts.push(["Pull request", pullRequestLink(build, true)]);
  facts.push(
    ["Commit", commitLink(build, true)],
    ["CI run", runLink(build)],
    ["Uploaded", time(build.uploadedAt)],
    [removed ? "Removed" : "Deleted", time(build.deletedAt!)],
  );

  const body =
    accountStrip(ctx) +
    `<header class="head"><div class="wrap">${appRow(build, chips, true)}` +
    `<div class="hero"><h1>${removed ? "This Build was removed" : "This Build has expired"}</h1><p class="lede">${explanation}</p></div></div></header>` +
    `<main class="wrap body"><section class="details" aria-labelledby="about"><h2 class="label" id="about">About this Build</h2>` +
    `${dl(facts)}${technical(build)}</section>${nextPanel}</main>${footer(ctx)}`;

  return document(
    {
      title: `${removed ? "Removed" : "Expired"}: ${build.name} ${version(build)}`,
      description: removed ? "This Build was removed." : "This Build has expired.",
      ogTitle: `${build.name} ${version(build)} (${removed ? "removed" : "expired"})`,
      url: pageUrl(ctx, build.id),
      image: build.hasIcon ? `${ctx.baseUrl}/b/${build.id}/icon` : null,
    },
    body,
  );
}

// A minimal placeholder: it hasn't been through a design pass yet (AGENTS.md, Design before UI).

function notFoundPage(ctx: RenderContext): string {
  return messagePage("No Build here", "There is no Build at this address. Check the link, or ask whoever sent it for a new one.", ctx);
}

/** What a sign-in page stands in front of. */
export type Gated = "Build" | "app" | "channel";

const LOCK_ICON =
  `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ` +
  `stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;

/**
 * A Private product's page with no one signed in (board A of the sign-in canvas): nothing about the
 * Product, only the way to sign in.
 */
export function signInPage(gated: Gated, ctx: RenderContext): string {
  const viewer = ctx.viewer;
  const lede =
    gated === "app"
      ? "It’s private. Drop shows it to people whose GitHub account can read its repository."
      : "It belongs to a private app. Drop shows it to people whose GitHub account can read the app’s repository.";
  const action = viewer?.signInAvailable
    ? `<a class="btn primary" href="${esc(signInHref(viewer.path))}">Sign in with GitHub</a>` +
      `<p class="small">The first time, GitHub asks you to authorise this Drop deployment. It can only check which of the repositories it’s installed on you can read.</p>`
    : `<p class="small">This Drop deployment hasn’t set up sign-in yet, so private apps can’t be opened here.</p>`;
  return gatePage(`Sign in to see this ${gated}`, `<p class="muted">${lede}</p>`, action, ctx);
}

/** Signed in, but the GitHub account can't read the Private product's repository (board B). */
export function noAccessPage(gated: Gated, ctx: RenderContext): string {
  const login = ctx.viewer?.login ?? "";
  const path = ctx.viewer?.path ?? "/";
  const retry = `${path}${path.includes("?") ? "&" : "?"}retry=1`;
  return gatePage(
    `Your account can’t see this ${gated}`,
    `<p class="muted">GitHub says <span class="mono">@${esc(login)}</span> can’t read the repository this ${gated} comes from. ` +
      `Ask whoever sent you the link to give that account access, then try again.</p>`,
    `<div class="gate-btns"><a class="btn primary" href="${esc(retry)}">Try again</a>${signOutButton(path, "btn quiet")}</div>` +
      `<p class="small">Signed in to GitHub as someone else? Sign out here and on github.com, then sign in again.</p>`,
    ctx,
  );
}

function gatePage(heading: string, text: string, action: string, ctx: RenderContext): string {
  return document(
    { title: heading, description: null, ogTitle: null, url: null, image: null },
    `<header class="top"><div class="wrap top-row"><a class="top-brand" href="/"><span class="mark" aria-hidden="true">${DROP_ICON_SVG}</span>Drop</a>` +
      `${accountLinks(ctx)}</div></header>` +
      `<main class="wrap gate"><span class="lock">${LOCK_ICON}</span><div class="hero"><h1>${esc(heading)}</h1>${text}</div>${action}</main>${footer(ctx)}`,
  );
}

/** The signed-in Tester above a page's header (board C): who they are and Sign out. */
export function accountStrip(ctx: RenderContext): string {
  const viewer = ctx.viewer;
  if (!viewer?.login) return "";
  return `<div class="acct"><div class="wrap acct-row">Signed in as <span class="mono">@${esc(viewer.login)}</span>${signOutButton(viewer.path, "link")}</div></div>`;
}

/** The account at the right of a site page's header (boards B and D), or Sign in. */
export function accountLinks(ctx: RenderContext): string {
  const viewer = ctx.viewer;
  if (!viewer) return "";
  if (viewer.login) return `<span class="account"><span class="mono">@${esc(viewer.login)}</span>${signOutButton(viewer.path, "link")}</span>`;
  return viewer.signInAvailable ? `<span class="account"><a href="${esc(signInHref(viewer.path))}">Sign in</a></span>` : "";
}

function signOutButton(path: string, cls: string): string {
  return (
    `<form class="inline" method="post" action="/auth/sign-out"><input type="hidden" name="return" value="${esc(path)}">` +
    `<button class="${cls}" type="submit">Sign out</button></form>`
  );
}

export function signInHref(path: string): string {
  return `/auth/sign-in?return=${encodeURIComponent(path)}`;
}

export function privateChip(isPrivate: boolean): string {
  return isPrivate
    ? `<span class="chip private"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" ` +
        `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/>` +
        `<path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>Private</span>`
    : "";
}

/** A heading and a sentence in the Build page's style, for the few pages that need no more. */
export function renderMessagePage(heading: string, text: string, ctx: RenderContext): string {
  return messagePage(heading, text, ctx);
}

function messagePage(heading: string, text: string, ctx: RenderContext): string {
  return document(
    { title: heading, description: null, ogTitle: null, url: null, image: null },
    `<header class="head"><div class="wrap"><div class="hero"><h1>${esc(heading)}</h1><p class="lede">${esc(text)}</p></div></div></header>${footer(ctx)}`,
  );
}

// ---------------------------------------------------------------------------------------------
// Pieces

function headlineOf(build: PageBuild): { headline: string; commitLine: string | null; whatsNew: string | null } {
  const change = describeChange(
    { release_notes: build.releaseNotes, pull_request_title: build.pullRequestTitle, commit_message: build.commitMessage },
    build.name,
  );
  const message = change.commitLine;
  const commitSpan = (text: string | null) =>
    `<p class="commit">${commitLink(build)}${text ? `<span>${esc(text)}</span>` : ""}</p>`;
  // Under a headline from the release notes or pull request title, the commit shows with its message;
  // under the message itself, without; with no message at all, the commit moves into the details.
  const commitLine = build.releaseNotes || build.pullRequestTitle ? commitSpan(message) : message ? commitSpan(null) : null;
  return { headline: change.headline, commitLine, whatsNew: change.whatsNew };
}

/** Plain text with its line breaks kept and its web addresses linked. */
function linkified(text: string): string {
  let html = "";
  let at = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const url = match[0].replace(/[.,;:!?)\]'’]+$/, "");
    html += esc(text.slice(at, match.index)) + `<a href="${esc(url)}">${esc(url)}</a>`;
    at = match.index + url.length;
  }
  return html + esc(text.slice(at));
}

function appRow(build: PageBuild, chips: string, gone = false): string {
  return (
    `<div class="app-row"><div class="app">${icon(build.hasIcon ? `/b/${build.id}/icon` : null, gone)}` +
    `<div><span class="app-name">${esc(build.name)}</span><span class="ver mono">${esc(version(build))}</span></div></div>` +
    `<div class="chips">${chips}</div></div>`
  );
}

export function icon(src: string | null, gone: boolean): string {
  const cls = `icon${gone ? " gone" : ""}`;
  return src ? `<span class="${cls}"><img src="${esc(src)}" alt="" width="44" height="44"></span>` : `<span class="${cls}" aria-hidden="true"></span>`;
}

function technical(build: PageBuild): string {
  return (
    `<details class="tech"><summary>Technical details</summary>` +
    dl([
      ["Application ID", `<span class="mono">${esc(build.applicationId)}</span>`],
      ["Version code", `<span class="mono">${build.versionCode}</span>`],
      ["Signer SHA-256", `<span class="mono">${esc(colonHex(build.signerSha256))}</span>`],
      ["APK SHA-256", `<span class="mono">${esc(build.fileSha256)}</span>`],
      ["Run ID", `<span class="mono">${build.runId}</span>`],
    ]) +
    `</details>`
  );
}

function keptText(build: PageBuild, kept: Kept): string {
  if (kept.kind === "while_newest") return `While it is the newest on <code>${esc(build.channel.name)}</code>`;
  if (kept.reason === "channel_ended") {
    const hours = closedPullRequestHours(build.applicationId);
    const when = hours === 0 ? "when" : `${duration(hours)} after`;
    return `Until ${time(kept.at)}, ${when} pull request #${build.channel.pullRequest} closed`;
  }
  const days = build.channel.pullRequest !== null ? pullRequestBuildDays(build.applicationId) : buildDays(build.applicationId);
  return `Until ${time(kept.at)}, ${days} days after upload`;
}

function duration(hours: number): string {
  if (hours === 24) return "a day";
  if (hours % 24 === 0) return `${hours / 24} days`;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

function hoursLater(hours: number): string {
  return hours === 0 ? "right away" : `${duration(hours)} later`;
}

const github = (build: PageBuild) => `https://github.com/${build.repository.split("/").map(encodeURIComponent).join("/")}`;

function pullRequestLink(build: PageBuild, withTitle = false): string {
  const title = withTitle && build.pullRequestTitle ? ` <span class="muted">${esc(build.pullRequestTitle)}</span>` : "";
  return `<a class="ext" href="${github(build)}/pull/${build.channel.pullRequest}">#${build.channel.pullRequest}</a>${title}`;
}

function commitLink(build: PageBuild, withMessage = false): string {
  const message = withMessage ? firstLine(build.commitMessage) : null;
  return (
    `<a class="mono sha" href="${github(build)}/commit/${esc(build.commitSha)}">${esc(build.commitSha.slice(0, 7))}</a>` +
    (message ? ` <span class="muted">${esc(message)}</span>` : "")
  );
}

function runLink(build: PageBuild): string {
  return `<a class="ext" href="${github(build)}/actions/runs/${build.runId}">${esc(build.workflow)} #${build.runNumber}</a>`;
}

function dl(rows: [string, string][]): string {
  return `<dl class="facts">${rows.map(([term, value]) => `<dt>${esc(term)}</dt><dd>${value}</dd>`).join("")}</dl>`;
}

export function footer(ctx: RenderContext): string {
  return `<footer class="wrap foot"><span class="mark" aria-hidden="true">${DROP_ICON_SVG}</span>Served by Drop · ${esc(new URL(ctx.baseUrl).host)}</footer>`;
}

/** UTC on the server; the page's script rewrites it in the Tester's own time zone. */
export function time(at: number, relative = false): string {
  return `<time datetime="${new Date(at).toISOString()}"${relative ? " data-relative" : ""}>${formatUtc(at)}</time>`;
}

/** "2 hours ago" once the page's script runs; the UTC date and time until then. */
export function ago(at: number): string {
  return `<time datetime="${new Date(at).toISOString()}" data-ago>${formatUtc(at)}</time>`;
}

/** A date alone, for running sentences; localized by the page's script like time(). */
export function date(at: number): string {
  return `<time datetime="${new Date(at).toISOString()}" data-date>${formatUtcDate(at)}</time>`;
}

// ---------------------------------------------------------------------------------------------
// Document

export interface Meta {
  title: string;
  description: string | null;
  ogTitle: string | null;
  url: string | null;
  image: string | null;
}

export function document(meta: Meta, body: string): string {
  const og = meta.ogTitle
    ? [
        `<meta property="og:type" content="website">`,
        `<meta property="og:site_name" content="Drop">`,
        `<meta property="og:title" content="${esc(meta.ogTitle)}">`,
        meta.description ? `<meta property="og:description" content="${esc(meta.description)}">` : "",
        meta.url ? `<meta property="og:url" content="${esc(meta.url)}">` : "",
        meta.image ? `<meta property="og:image" content="${esc(meta.image)}">` : "",
        `<meta name="twitter:card" content="summary">`,
      ].join("")
    : "";
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
    `<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex">` +
    `<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)">` +
    `<meta name="theme-color" content="#161D1A" media="(prefers-color-scheme: dark)">` +
    `<title>${esc(meta.title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">` +
    (meta.description ? `<meta name="description" content="${esc(meta.description)}">` : "") +
    og +
    `<style>${STYLES}</style></head><body>${body}<script>${PAGE_SCRIPT}</script></body></html>`
  );
}

// ---------------------------------------------------------------------------------------------
// Formatting

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatUtc(at: number): string {
  const d = new Date(at);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${formatUtcDate(at)}, ${hh}:${mm} UTC`;
}

export function formatUtcDate(at: number): string {
  const d = new Date(at);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** Decimal units, as Android's own storage screens show them. */
export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** A certificate digest the way keytool and Play Console print it. */
export function colonHex(hex: string): string {
  return hex.toUpperCase().match(/.{1,2}/g)?.join(":") ?? hex;
}

export function version(build: { versionName: string | null; versionCode: number }): string {
  return build.versionName ? `${build.versionName} (${build.versionCode})` : `(${build.versionCode})`;
}

function pageUrl(ctx: RenderContext, id: string): string {
  return `${ctx.baseUrl}/b/${id}`;
}

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const ADB_PAIRING_DOCS = "https://developer.android.com/training/wearables/get-started/debugging";

const OPEN_ICON =
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ` +
  `stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>`;

const DOWNLOAD_ICON =
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ` +
  `stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"/></svg>`;

// ---------------------------------------------------------------------------------------------
// Inline assets. The script is constant so the Content-Security-Policy can allow it by hash.

/** Localizes times and wires up Copy link; the page works without it. */
export const PAGE_SCRIPT = `(() => {
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
  const rel = typeof Intl.RelativeTimeFormat === "function" ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }) : null;
  for (const t of document.querySelectorAll("time[datetime]")) {
    const d = new Date(t.getAttribute("datetime"));
    if (isNaN(d.getTime())) continue;
    if (rel && t.hasAttribute("data-ago")) {
      const s = (d.getTime() - Date.now()) / 1000, a = Math.abs(s);
      const [v, u] = a < 3600 ? [s / 60, "minute"] : a < 86400 ? [s / 3600, "hour"] : [s / 86400, "day"];
      t.title = full.format(d);
      t.textContent = rel.format(Math.round(v), u);
      continue;
    }
    t.textContent = (t.hasAttribute("data-date") ? day : full).format(d);
    if (rel && t.hasAttribute("data-relative")) {
      const s = (d.getTime() - Date.now()) / 1000, a = Math.abs(s);
      const [v, u] = a < 3600 ? [s / 60, "minute"] : a < 86400 ? [s / 3600, "hour"] : [s / 86400, "day"];
      const span = document.createElement("span");
      span.className = "muted";
      span.textContent = " · " + rel.format(Math.round(v), u);
      t.after(span);
    }
  }
  for (const button of document.querySelectorAll("button[data-copy]")) {
    const source = document.getElementById(button.getAttribute("data-copy"));
    if (!source) continue;
    const label = button.textContent;
    button.hidden = false;
    button.addEventListener("click", () => {
      const field = source instanceof HTMLInputElement;
      const fallback = () => {
        source.hidden = false;
        if (field) source.select(); else getSelection().selectAllChildren(source);
      };
      if (!navigator.clipboard) return fallback();
      navigator.clipboard.writeText(field ? source.value : source.textContent).then(() => {
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = label; }, 1600);
      }, fallback);
    });
  }
})();`;

const STYLES = `
:root{color-scheme:light dark;
--bg:#F4F5F3;--surface:#FFFFFF;--fg:#16201C;--muted:#5C6863;--line:#DCE1DE;--chip:#E8ECEA;
--accent:#0B7A66;--on-accent:#FFFFFF;--accent-soft:#DDF1EB;--accent-text:#0A6A58;--info-bg:#E6EEF9;--info-fg:#1D3A66;
--qr-bg:#FFFFFF}
@media (prefers-color-scheme:dark){:root{
--bg:#0E1311;--surface:#161D1A;--fg:#E5ECE8;--muted:#97A49E;--line:#28322E;--chip:#1E2724;
--accent:#3CCBAA;--on-accent:#04201A;--accent-soft:#12352C;--accent-text:#5ED8BB;--info-bg:#16243A;--info-fg:#BFD3F2}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
.mono,code{font-family:ui-monospace,"SF Mono","Roboto Mono",Menlo,Consolas,monospace;font-size:.93em}
a{color:var(--accent-text);text-underline-offset:2px;text-decoration-thickness:1px}
a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.muted{color:var(--muted)}
[hidden]{display:none!important}
.wrap{max-width:1040px;margin:0 auto;padding-left:max(48px,env(safe-area-inset-left));padding-right:max(48px,env(safe-area-inset-right))}
.head{background:var(--surface);border-bottom:1px solid var(--line)}
.head .wrap{padding-block:36px 28px;display:grid;gap:22px}
.app-row{display:flex;justify-content:space-between;align-items:center;gap:12px 16px;flex-wrap:wrap}
.app{display:flex;gap:12px;align-items:center;min-width:0}
.app-name{display:block;font-weight:600;overflow-wrap:anywhere}
.ver{display:block;color:var(--muted);font-size:13px}
.icon{display:block;width:44px;height:44px;flex:none;border-radius:22%;overflow:hidden;background:var(--chip);box-shadow:0 0 0 1px var(--line)}
.icon img{display:block;width:100%;height:100%}
.icon.gone{filter:grayscale(1);opacity:.55}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{font-family:ui-monospace,"SF Mono","Roboto Mono",Menlo,monospace;font-size:12.5px;line-height:1.2;padding:4px 9px;border-radius:999px;background:var(--chip);color:var(--fg)}
.chip.new{background:var(--accent-soft);color:var(--accent-text)}
.chip.wear{background:var(--info-bg);color:var(--info-fg)}
.hero{display:grid;gap:10px;max-width:46rem;min-width:0}
h1{margin:0;font-size:32px;line-height:1.15;letter-spacing:-.01em;font-weight:700;text-wrap:balance;overflow-wrap:anywhere}
.lede{margin:0;color:var(--muted);max-width:40rem}
.commit{margin:0;display:flex;gap:10px;align-items:baseline;color:var(--muted);min-width:0}
.commit .sha{flex:none}
.commit span{overflow-wrap:anywhere}
.body{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:48px;align-items:start;padding-block:32px 24px}
.details{display:grid;gap:22px;min-width:0}
.label{margin:0;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)}
.notes{display:grid;gap:10px}
.notes-text{margin:0;white-space:pre-line;overflow-wrap:anywhere;max-width:40rem}
.facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px 22px;margin:0}
.facts dt{color:var(--muted)}
.facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.ext::after{content:"\\2009\\2197";color:var(--muted);font-size:.85em}
.tech summary{cursor:pointer;color:var(--muted);font-size:14px}
.tech .facts{margin-top:12px;font-size:13.5px}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:22px;display:grid;gap:16px;align-content:start;min-width:0}
.panel p{margin:0}
.qr{justify-self:center;background:var(--qr-bg);border:1px solid var(--line);border-radius:14px;padding:12px;line-height:0}
.qr svg{display:block;width:200px;height:200px}
.steps{margin:0;padding-left:20px;display:grid;gap:6px}
.watch-steps{gap:14px}
.watch-steps li>*+*{margin-top:8px}
.watch-steps p{margin:0}
.body.watch{grid-template-columns:minmax(0,1fr) 400px}
.cmd{margin:0;background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:10px 12px;font-family:ui-monospace,"SF Mono","Roboto Mono",Menlo,monospace;font-size:12.5px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.sibling{display:flex;gap:12px;align-items:center;border-top:1px solid var(--line);padding-top:16px;color:var(--fg);text-decoration:none}
.sibling .icon{width:32px;height:32px}
.sibling .small,.sibling-name{display:block}
.btns{display:flex;flex-wrap:wrap;gap:8px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:12px;padding:14px 18px;font:inherit;font-size:16px;font-weight:600;text-decoration:none;cursor:pointer}
.btn.primary{background:var(--accent);color:var(--on-accent)}
.btn.quiet{background:var(--surface);color:var(--fg);border:1px solid var(--line);font-size:14px;font-weight:500;padding:9px 14px}
.copy-field{width:100%;font-family:ui-monospace,"SF Mono","Roboto Mono",Menlo,monospace;font-size:13px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
.banner{display:grid;gap:8px;background:var(--info-bg);color:var(--info-fg);border-radius:12px;padding:12px 14px;font-size:14px}
.banner p{margin:0}
.banner .btn{justify-self:start}
.help{display:grid;gap:8px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 16px;font-size:14px}
.help p{margin:0}
.next-panel .btn{width:100%}
.foot{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:12.5px;padding-block:8px 28px}
.foot .mark svg{display:block;width:14px;height:14px}
.phone-only{display:none}
.install-bar.phone-only{display:none}
@media (max-width:720px){
body{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
.body{flex:1 0 auto;align-content:start}
.body,.foot{width:100%}
.wrap{padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right))}
.head .wrap{padding-block:18px 20px;gap:16px}
h1{font-size:22px}
.body,.body.watch{grid-template-columns:minmax(0,1fr);gap:18px;padding-block:18px 20px}
.qr-panel{display:none}
.next-panel{order:-1}
.help.phone-only,.banner.phone-only{display:grid}
.install-bar.phone-only{display:block;position:sticky;bottom:0;background:var(--surface);border-top:1px solid var(--line);
padding:12px max(16px,env(safe-area-inset-right)) calc(16px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
.install-bar .btn{width:100%}
.install-bar .btn.quiet{padding-block:11px}
.bar-btns{display:grid;gap:8px}}
.crumbs{font-size:13px;color:var(--muted);margin:0}
.brand{display:flex;align-items:center;gap:18px;min-width:0}
.brand .logo{flex:none}
.brand .logo svg{display:block;width:64px;height:64px}
.site{padding-block:28px 24px;display:grid;gap:28px}
.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:22px;display:grid;gap:16px;align-content:start;min-width:0}
.card-top{display:flex;gap:12px;align-items:center;min-width:0}
.card-name{font-weight:600;font-size:17px;color:var(--fg);text-decoration:none;overflow-wrap:anywhere}
.card-mid{display:flex;gap:16px;align-items:flex-start;justify-content:space-between}
.card-mid .qr{padding:8px;border-radius:12px}
.card-mid .qr svg{width:120px;height:120px}
.card-foot{display:flex;flex-wrap:wrap;gap:6px;align-items:center;border-top:1px solid var(--line);padding-top:14px}
.card-foot .all{margin-left:auto;font-size:14px}
a.chip{text-decoration:none}
.stack{display:grid;gap:4px;min-width:0}
.small{font-size:13px;color:var(--muted)}
.list{background:var(--surface);border:1px solid var(--line);border-radius:18px;overflow:hidden}
.item{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 20px;align-items:center;padding:16px 20px;border-top:1px solid var(--line)}
.item:first-child{border-top:0}
.item .acts{display:flex;gap:10px;align-items:center}
.item-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dim{opacity:.75}
.icon.big{width:56px;height:56px}
.ended{max-width:560px}
.phone-flex{display:none}
.chip.private{display:inline-flex;align-items:center;gap:4px;font-family:inherit;font-size:12px;background:var(--fg);color:var(--bg)}
.acct{background:var(--surface);border-bottom:1px solid var(--line);font-size:13px;color:var(--muted)}
.acct-row{display:flex;justify-content:flex-end;align-items:center;gap:10px;padding-block:8px}
.inline{display:inline;margin:0}
button.link{background:none;border:0;padding:0;font:inherit;color:var(--accent-text);text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px;cursor:pointer}
.account{display:flex;align-items:center;gap:10px;font-size:13px;color:var(--muted)}
.top{background:var(--surface);border-bottom:1px solid var(--line)}
.top-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding-block:14px}
.top-brand{display:flex;align-items:center;gap:10px;font-weight:600;color:var(--fg);text-decoration:none}
.top-brand .mark svg{display:block;width:28px;height:28px}
.gate{max-width:560px;display:grid;gap:20px;padding-block:56px 40px;justify-items:start}
.gate .hero p{margin:0}
.gate .btn{width:100%}
.gate-btns{display:grid;gap:8px;width:100%}
.lock{width:56px;height:56px;border-radius:16px;background:var(--chip);display:flex;align-items:center;justify-content:center;color:var(--fg)}
.brand-row{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
@media (max-width:720px){.cards{grid-template-columns:minmax(0,1fr)}.card-mid .qr{display:none}.phone-flex{display:flex}
.item{grid-template-columns:minmax(0,1fr)}.site{padding-block:18px 20px;gap:20px}
.brand{gap:14px}.brand .logo svg{width:48px;height:48px}}
`;
