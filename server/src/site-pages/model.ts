// What the index, Product and Channel pages show (docs/design.md#site-pages), read from D1. Public
// products are listed to everyone, and Private products to signed-in Testers who can read their
// repositories (docs/design.md#sign-in); to anyone else, a Private product's pages ask them to sign in.

import type { Viewer } from "../auth/viewer";
import { config } from "../config";
import { describeChange } from "../headline";
import { keptUntil, type Kept } from "../retention";

export interface BuildSummary {
  id: string;
  versionName: string | null;
  versionCode: number;
  headline: string;
  commitSha: string;
  commitLine: string | null;
  workflow: string;
  runNumber: number;
  runId: number;
  uploadedAt: number;
  fileSize: number;
  /** Where Install fetches it: signed for an hour for a Private product. */
  downloadPath: string;
}

export interface ChannelSummary {
  name: string;
  isDefault: boolean;
  pullRequest: number | null;
  /** The pull request's title, from its newest Build. */
  pullRequestTitle: string | null;
  endedAt: number | null;
  merged: boolean;
  newest: BuildSummary;
  liveBuilds: number;
}

export interface ProductSummary {
  applicationId: string;
  name: string;
  repository: string;
  isPrivate: boolean;
  /** A Build whose /icon route serves the Product's icon, if it has one. */
  iconBuildId: string | null;
  channels: ChannelSummary[];
  lastUploadAt: number;
}

/** A Private product's page for someone who may not see it. */
export type Refused = { kind: "sign_in" } | { kind: "no_access" };

export type ProductPageModel = { kind: "product"; product: ProductSummary } | Refused | { kind: "not_found" };

export interface ChannelBuild extends BuildSummary {
  newest: boolean;
  kept: Kept;
}

export type ChannelPageModel =
  | { kind: "channel"; product: ProductSummary; channel: ChannelSummary; builds: ChannelBuild[] }
  | {
      kind: "ended";
      product: ProductSummary;
      channel: { name: string; pullRequest: number | null; pullRequestTitle: string | null; endedAt: number; merged: boolean };
      /** The default Channel's newest Build, where Testers are sent. */
      next: { channel: string; build: BuildSummary } | null;
    }
  | Refused
  | { kind: "not_found" };

interface BuildRow {
  id: string;
  label: string | null;
  version_name: string | null;
  version_code: number;
  uploaded_at: number;
  file_size: number;
  commit_sha: string;
  commit_message: string | null;
  pull_request_title: string | null;
  release_notes: string | null;
  workflow: string;
  run_number: number;
  run_id: number;
  icon_key: string | null;
}

// Site pages list mobile Builds only, until Wear Builds have a design of their own (docs/design.md#form-factors).
const LISTED = "b.form_factor = 'mobile'";

const BUILD_COLUMNS = `b.id, b.label, b.version_name, b.version_code, b.uploaded_at, b.file_size, b.commit_sha, b.commit_message,
  b.pull_request_title, b.release_notes, b.workflow, b.run_number, b.run_id, b.icon_key`;

async function summary(row: BuildRow, name: string, viewer: Viewer, isPrivate: boolean): Promise<BuildSummary> {
  const { headline, commitLine } = describeChange(row, name);
  return {
    downloadPath: await viewer.downloadPath(row.id, !isPrivate),
    id: row.id,
    versionName: row.version_name,
    versionCode: row.version_code,
    headline,
    commitSha: row.commit_sha,
    commitLine,
    workflow: row.workflow,
    runNumber: row.run_number,
    runId: row.run_id,
    uploadedAt: row.uploaded_at,
    fileSize: row.file_size,
  };
}

/**
 * Every Product with at least one Build that the viewer may see, most recently active first: the
 * Public ones, and the Private ones a signed-in Tester can read.
 */
export async function loadIndex(db: D1Database, viewer: Viewer): Promise<ProductSummary[]> {
  const { results } = await db.prepare("SELECT application_id, repository_id, repository, repository_visibility FROM products").all<ProductRow>();
  const products = await Promise.all(
    results.map(async (row) => {
      const access = await accessOf(viewer, row);
      return access === "public" || access === "granted" ? loadProduct(db, row, viewer, access === "granted") : null;
    }),
  );
  return products.filter((product): product is ProductSummary => product !== null).sort((a, b) => b.lastUploadAt - a.lastUploadAt);
}

export async function loadProductPage(db: D1Database, applicationId: string, viewer: Viewer, options: { fresh?: boolean } = {}): Promise<ProductPageModel> {
  const row = await productRow(db, applicationId);
  if (!row) return { kind: "not_found" };
  const access = await accessOf(viewer, row, options);
  if (access === "sign_in" || access === "no_access") return { kind: access };
  const product = await loadProduct(db, row, viewer, access === "granted");
  return product ? { kind: "product", product } : { kind: "not_found" };
}

export async function loadChannelPage(
  db: D1Database,
  applicationId: string,
  channelName: string,
  viewer: Viewer,
  options: { fresh?: boolean } = {},
): Promise<ChannelPageModel> {
  const row = await productRow(db, applicationId);
  if (!row) return { kind: "not_found" };
  const access = await accessOf(viewer, row, options);
  if (access === "sign_in" || access === "no_access") return { kind: access };
  const isPrivate = access === "granted";
  const channel = await db
    .prepare("SELECT id, name, is_default, pull_request, ended_at FROM channels WHERE application_id = ? AND name = ?")
    .bind(applicationId, channelName)
    .first<{ id: number; name: string; is_default: number; pull_request: number | null; ended_at: number | null }>();
  if (!channel) return { kind: "not_found" };
  const product = (await loadProduct(db, row, viewer, isPrivate)) ?? emptyProduct(row, isPrivate);
  const merged = channel.pull_request !== null && (await mergedPullRequests(db, applicationId)).has(channel.pull_request);

  const { results } = await db
    .prepare(`SELECT ${BUILD_COLUMNS} FROM builds b WHERE b.channel_id = ? AND ${LISTED} AND b.deleted_at IS NULL ORDER BY b.run_id DESC, b.uploaded_at DESC`)
    .bind(channel.id)
    .all<BuildRow>();
  if (results.length === 0) {
    if (channel.ended_at === null) return { kind: "not_found" };
    const title = await db
      .prepare("SELECT pull_request_title FROM builds WHERE channel_id = ? ORDER BY run_id DESC LIMIT 1")
      .bind(channel.id)
      .first<{ pull_request_title: string | null }>();
    const fallback = product.channels.find((c) => c.isDefault);
    return {
      kind: "ended",
      product,
      channel: { name: channel.name, pullRequest: channel.pull_request, pullRequestTitle: title?.pull_request_title ?? null, endedAt: channel.ended_at, merged },
      next: fallback ? { channel: fallback.name, build: fallback.newest } : null,
    };
  }

  const summaries = await Promise.all(results.map((build) => summary(build, product.name, viewer, isPrivate)));
  const builds: ChannelBuild[] = results.map((build, index) => ({
    ...summaries[index]!,
    newest: index === 0,
    kept: keptUntil({
      applicationId,
      uploadedAt: build.uploaded_at,
      pullRequest: channel.pull_request !== null,
      channelEndedAt: channel.ended_at,
      newest: index === 0,
    }),
  }));
  return {
    kind: "channel",
    product,
    channel: {
      name: channel.name,
      isDefault: channel.is_default === 1,
      pullRequest: channel.pull_request,
      pullRequestTitle: results[0]!.pull_request_title,
      endedAt: channel.ended_at,
      merged,
      newest: builds[0]!,
      liveBuilds: builds.length,
    },
    builds,
  };
}

interface ProductRow {
  application_id: string;
  repository_id: number;
  repository: string;
  repository_visibility: string;
}

function productRow(db: D1Database, applicationId: string): Promise<ProductRow | null> {
  return db
    .prepare("SELECT application_id, repository_id, repository, repository_visibility FROM products WHERE application_id = ?")
    .bind(applicationId)
    .first<ProductRow>();
}

function accessOf(viewer: Viewer, row: ProductRow, options?: { fresh?: boolean }) {
  return viewer.access({ applicationId: row.application_id, repositoryId: row.repository_id, repositoryVisibility: row.repository_visibility }, options);
}

function emptyProduct(row: ProductRow, isPrivate: boolean): ProductSummary {
  return {
    applicationId: row.application_id,
    name: config.products?.[row.application_id]?.displayName ?? row.application_id,
    repository: row.repository,
    isPrivate,
    iconBuildId: null,
    channels: [],
    lastUploadAt: 0,
  };
}

/** A Product and each of its Channels that still has Builds, with that Channel's newest. */
async function loadProduct(db: D1Database, row: ProductRow, viewer: Viewer, isPrivate: boolean): Promise<ProductSummary | null> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT ${BUILD_COLUMNS}, c.name AS channel, c.is_default, c.pull_request, c.ended_at,
           COUNT(*) OVER (PARTITION BY c.id) AS live,
           ROW_NUMBER() OVER (PARTITION BY c.id ORDER BY b.run_id DESC, b.uploaded_at DESC) AS position
         FROM channels c JOIN builds b ON b.channel_id = c.id AND ${LISTED} AND b.deleted_at IS NULL
         WHERE c.application_id = ?)
       WHERE position = 1`,
    )
    .bind(row.application_id)
    .all<BuildRow & { channel: string; is_default: number; pull_request: number | null; ended_at: number | null; live: number }>();
  if (results.length === 0) return null;

  const latest = results.reduce((a, b) => (b.uploaded_at > a.uploaded_at ? b : a));
  const overrides = config.products?.[row.application_id];
  const name = overrides?.displayName ?? latest.label ?? row.application_id;
  const withIcon = overrides?.icon ? latest : results.filter((r) => r.icon_key).sort((a, b) => b.uploaded_at - a.uploaded_at)[0];
  const merged = await mergedPullRequests(db, row.application_id);

  const channels = await Promise.all(
    results.map(async (r): Promise<ChannelSummary> => ({
      name: r.channel,
      isDefault: r.is_default === 1,
      pullRequest: r.pull_request,
      pullRequestTitle: r.pull_request_title,
      endedAt: r.ended_at,
      merged: r.pull_request !== null && merged.has(r.pull_request),
      newest: await summary(r, name, viewer, isPrivate),
      liveBuilds: r.live,
    })),
  );
  // The default Channel first, then other named Channels by name, then pull requests: open ones by
  // newest activity, then ended ones.
  channels.sort((a, b) => order(a) - order(b) || compareWithin(a, b));
  return {
    applicationId: row.application_id,
    name,
    repository: row.repository,
    isPrivate,
    iconBuildId: withIcon?.id ?? null,
    channels,
    lastUploadAt: latest.uploaded_at,
  };
}

function order(channel: ChannelSummary): number {
  if (channel.isDefault) return 0;
  if (channel.pullRequest === null) return 1;
  return channel.endedAt === null ? 2 : 3;
}

function compareWithin(a: ChannelSummary, b: ChannelSummary): number {
  if (a.pullRequest === null) return a.name.localeCompare(b.name);
  return b.newest.uploadedAt - a.newest.uploadedAt;
}

async function mergedPullRequests(db: D1Database, applicationId: string): Promise<Set<number>> {
  const { results } = await db
    .prepare(
      `SELECT prc.pull_request FROM pull_request_comments prc JOIN products p ON p.repository_id = prc.repository_id
       WHERE p.application_id = ? AND prc.merged = 1`,
    )
    .bind(applicationId)
    .all<{ pull_request: number }>();
  return new Set(results.map((r) => r.pull_request));
}
