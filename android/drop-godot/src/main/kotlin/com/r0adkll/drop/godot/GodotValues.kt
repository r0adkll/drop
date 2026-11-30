package com.r0adkll.drop.godot

import com.r0adkll.drop.DropState
import com.r0adkll.drop.ExpiredBuild
import com.r0adkll.drop.ReinstallReason
import com.r0adkll.drop.Update
import com.r0adkll.drop.UpdateCheckResult
import org.godotengine.godot.Dictionary

// The SDK's types as the Dictionaries GDScript receives (godot/addons/drop/drop.gd documents their
// keys). Godot can't pass null inside a Dictionary, so an absent value leaves its key out.

internal fun DropState.toGodot(): Dictionary = dictionary(
  "status" to when (this) {
    DropState.Idle -> "idle"
    is DropState.UpdateAvailable -> "update_available"
    is DropState.NotInstallable -> "not_installable"
    is DropState.Downloading -> "downloading"
    is DropState.ReadyToInstall -> "ready_to_install"
    is DropState.Installing -> "installing"
    is DropState.Failed -> "failed"
  },
  "update" to update?.toGodot(),
  "result" to when (this) {
    is DropState.UpdateAvailable -> result.toGodot()
    is DropState.NotInstallable -> result.toGodot()
    else -> null
  },
  "downloaded_bytes" to (this as? DropState.Downloading)?.downloadedBytes,
  "total_bytes" to (this as? DropState.Downloading)?.totalBytes,
  "progress" to (this as? DropState.Downloading)?.progress?.toDouble(),
  "message" to (this as? DropState.Failed)?.message,
)

/** The Update this state is about, if any. */
internal val DropState.update: Update?
  get() = when (this) {
    is DropState.UpdateAvailable -> update
    is DropState.Downloading -> update
    is DropState.ReadyToInstall -> update
    is DropState.Installing -> update
    is DropState.Failed -> update
    DropState.Idle, is DropState.NotInstallable -> null
  }

internal fun UpdateCheckResult.toGodot(): Dictionary = dictionary(
  "status" to when (this) {
    UpdateCheckResult.UpToDate -> "up_to_date"
    is UpdateCheckResult.Available -> "available"
    is UpdateCheckResult.OpenedInApp -> "opened_in_app"
    UpdateCheckResult.AlreadyInstalled -> "already_installed"
    is UpdateCheckResult.BuildExpired -> "build_expired"
    is UpdateCheckResult.ChannelEnded -> "channel_ended"
    is UpdateCheckResult.ReinstallRequired -> "reinstall_required"
    UpdateCheckResult.SignInRequired -> "sign_in_required"
    UpdateCheckResult.NoAccess -> "no_access"
    UpdateCheckResult.UnknownProduct -> "unknown_product"
    is UpdateCheckResult.Failed -> "failed"
  },
  "update" to update?.toGodot(),
  "build" to (this as? UpdateCheckResult.BuildExpired)?.build?.toGodot(),
  "message" to (this as? UpdateCheckResult.Failed)?.message,
)

/** The Update this result offers, if any. */
internal val UpdateCheckResult.update: Update?
  get() = when (this) {
    is UpdateCheckResult.Available -> update
    is UpdateCheckResult.OpenedInApp -> update
    is UpdateCheckResult.ChannelEnded -> update
    is UpdateCheckResult.ReinstallRequired -> update
    else -> null
  }

internal fun Update.toGodot(): Dictionary = dictionary(
  "build_id" to buildId,
  "channel" to channel,
  "label" to label,
  "version_name" to versionName,
  "version_code" to versionCode,
  "uploaded_at" to uploadedAt.toString(),
  "headline" to headline,
  "whats_new" to whatsNew,
  "commit_sha" to commitSha,
  "pull_request" to pullRequest?.toLong(),
  "build_url" to buildUrl,
  "file_size" to fileSize,
  "requires_reinstall" to when (requiresReinstall) {
    null -> null
    ReinstallReason.VersionCode -> "version_code"
    ReinstallReason.Signer -> "signer"
    ReinstallReason.Unknown -> "unknown"
  },
)

internal fun ExpiredBuild.toGodot(): Dictionary = dictionary(
  "build_id" to buildId,
  "channel" to channel,
  "label" to label,
  "version_name" to versionName,
  "version_code" to versionCode,
  "deleted_at" to deletedAt.toString(),
  "build_url" to buildUrl,
)

private fun dictionary(vararg entries: Pair<String, Any?>): Dictionary = Dictionary().apply {
  for ((key, value) in entries) if (value != null) put(key, value)
}
