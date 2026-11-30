package com.r0adkll.drop

import kotlin.time.Instant
import kotlinx.serialization.Serializable

/**
 * What Drop knows about the installed Build: its Product, the Channel it follows, the run ID from its
 * Stamp (null for a Build with no Stamp), its Signer, its version code and its Form factor.
 */
public data class InstalledBuild(
  val applicationId: String,
  val channel: String,
  val runId: Long?,
  /** SHA-256 of the installed app's signing certificate, in lowercase hex. */
  val signerSha256: String,
  val versionCode: Long,
  /** Only Builds of this Form factor are offered (ADR 0017). */
  val formFactor: FormFactor = FormFactor.Mobile,
)

/** The kind of device a Build installs on (ADR 0017). */
public enum class FormFactor {
  /** Phones and tablets. */
  Mobile,

  /** Wear OS watches. */
  Wear,
}

/** A Build offered to the installed Build: a newer one by an Update check, or the one opened with Open in App. */
@Serializable
public data class Update(
  val buildId: String,
  val channel: String,
  /** The app's name as Drop shows it. */
  val label: String,
  val versionName: String?,
  val versionCode: Long,
  val uploadedAt: Instant,
  /**
   * What changed: the first line of the Build's release notes, else the pull request title, else the
   * commit message's first line, else the app's name.
   */
  val headline: String,
  val commitSha: String,
  /** The pull request number, for a Build on a Pull request channel. */
  val pullRequest: Int?,
  val buildUrl: String,
  val fileSize: Long,
  /** The APK's SHA-256 in lowercase hex, verified before installing. */
  val fileSha256: String,
  val downloadUrl: String,
  /** When [downloadUrl] stops working; check again for a fresh one after this. */
  val downloadUrlExpiresAt: Instant,
  /** Why it can't install over the installed Build, which means uninstalling first; null when it can. */
  val requiresReinstall: ReinstallReason?,
  /** The rest of the Build's release notes after [headline], as plain text; null when there are none. */
  val whatsNew: String? = null,
)

@Serializable
public enum class ReinstallReason {
  /** Its version code is lower, and Android refuses a downgrade. */
  VersionCode,

  /** It is signed with a different certificate. */
  Signer,

  /** A reason this SDK doesn't know yet. */
  Unknown,
}

/** A Build opened with Open in App whose file Drop has deleted; its Build page links to a newer one. */
public data class ExpiredBuild(
  val buildId: String,
  val channel: String,
  /** The app's name as Drop shows it. */
  val label: String,
  val versionName: String?,
  val versionCode: Long,
  val deletedAt: Instant,
  val buildUrl: String,
)

/** The answer to an Update check, or to checking the Build opened with Open in App. */
public sealed interface UpdateCheckResult {
  /** No newer Build on the Channel. */
  public data object UpToDate : UpdateCheckResult

  /** A newer Build with the installed Signer. */
  public data class Available(val update: Update) : UpdateCheckResult

  /**
   * The Build opened with Open in App installs over the installed Build but isn't an Update on its
   * Channel: it is on another Channel, which the app follows once it is installed, or it is older.
   */
  public data class OpenedInApp(val update: Update) : UpdateCheckResult

  /** The Build opened with Open in App is the one installed. */
  public data object AlreadyInstalled : UpdateCheckResult

  /** The Build opened with Open in App has expired, so it can't be installed. */
  public data class BuildExpired(val build: ExpiredBuild) : UpdateCheckResult

  /**
   * The Channel's pull request has closed. [update] is the default Channel's newest Build to switch
   * to, or null when it has none; the app asks the Tester whether to switch.
   */
  public data class ChannelEnded(val update: Update?) : UpdateCheckResult

  /** Every newer Build is signed differently; [update] is the newest, installable only after uninstalling. */
  public data class ReinstallRequired(val update: Update) : UpdateCheckResult

  /**
   * The Product is private and the app isn't signed in, or its session has ended: sign the Tester in
   * with `signIn()` and check again (docs/design.md#sign-in).
   */
  public data object SignInRequired : UpdateCheckResult

  /** The signed-in Tester's GitHub account can't read the Private product's repository. */
  public data object NoAccess : UpdateCheckResult

  /** The server has no such Product: nothing has been uploaded for this application ID. */
  public data object UnknownProduct : UpdateCheckResult

  /** The check couldn't be answered: no network, a server error, or an answer this SDK is too old for. */
  public data class Failed(val message: String, val cause: Throwable? = null) : UpdateCheckResult
}
