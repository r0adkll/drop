package com.r0adkll.drop.sample

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.r0adkll.drop.Drop
import com.r0adkll.drop.DropManifest
import com.r0adkll.drop.DropState
import com.r0adkll.drop.ReinstallReason
import com.r0adkll.drop.Update
import com.r0adkll.drop.UpdateCheckResult
import com.r0adkll.drop.ui.DropUpdateSheet
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
  /** The Build a Build page's Open in App asked for, until the screen has checked it. */
  private var openedBuildId by mutableStateOf<String?>(null)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val drop = SampleApplication.drop(this)
    if (savedInstanceState == null) openedBuildId = buildIdOf(intent)
    setContent {
      MaterialTheme(colorScheme = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
        Surface(Modifier.fillMaxSize()) { SampleScreen(drop, openedBuildId, onOpenedChecked = { openedBuildId = null }) }
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    buildIdOf(intent)?.let { openedBuildId = it }
  }

  /** The Build ID in drop-sample://drop/<id>, the link the sample's upload gives (docs/design.md#open-in-app). */
  private fun buildIdOf(intent: Intent): String? =
    intent.data?.takeIf { intent.action == Intent.ACTION_VIEW && it.scheme == "drop-sample" && it.host == "drop" }?.lastPathSegment
}

@Composable
private fun SampleScreen(drop: Drop, openedBuildId: String?, onOpenedChecked: () -> Unit) {
  val state by drop.state.collectAsState()
  val scope = rememberCoroutineScope()
  var lastCheck by remember { mutableStateOf<UpdateCheckResult?>(null) }
  var checking by remember { mutableStateOf(false) }
  var showSheet by remember { mutableStateOf(false) }

  // Open in App: offer the Build the Tester opened, whatever Channel this Build follows.
  LaunchedEffect(openedBuildId) {
    val buildId = openedBuildId ?: return@LaunchedEffect
    lastCheck = drop.check(buildId)
    onOpenedChecked()
    showSheet = true
  }

  Column(
    Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(16.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    val context = LocalContext.current
    val info = remember { context.packageManager.getPackageInfo(context.packageName, 0) }
    Text("Drop Sample", style = MaterialTheme.typography.headlineSmall)
    Card(Modifier.fillMaxWidth()) {
      Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("This Build", style = MaterialTheme.typography.titleMedium)
        // A store variant gets drop-noop and no Drop settings in its manifest.
        val config = remember { runCatching { DropManifest.read(context) }.getOrNull() }
        Text("Version ${info.versionName} (${info.longVersionCode})")
        if (config == null) {
          Text("Store variant: Drop does nothing here")
        } else {
          Text(config.stamp?.let { "Stamp: ${it.channel}, run ${it.runId}" } ?: "No Stamp: follows ${config.channel}")
          Text("Server: ${config.serverUrl}", style = MaterialTheme.typography.bodySmall)
        }
      }
    }

    Button(
      onClick = {
        checking = true
        scope.launch {
          lastCheck = drop.check()
          checking = false
        }
      },
      enabled = !checking,
    ) { Text(if (checking) "Checking…" else "Check for an Update") }
    lastCheck?.let { Text(describe(it), style = MaterialTheme.typography.bodyMedium) }

    // The ready-made sheet; the rest of this screen drives the SDK by hand.
    OutlinedButton(onClick = { showSheet = true }) { Text("Show the Update sheet") }
    if (showSheet) DropUpdateSheet(drop = drop, onDismiss = { showSheet = false })

    Card(Modifier.fillMaxWidth()) {
      Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("State", style = MaterialTheme.typography.titleMedium)
        when (val s = state) {
          DropState.Idle -> Text("Idle")
          is DropState.UpdateAvailable -> {
            UpdateSummary(s.update)
            Button(onClick = { drop.download(s.update) }) { Text("Download") }
          }
          is DropState.NotInstallable -> Text(describe(s.result))
          is DropState.Downloading -> {
            UpdateSummary(s.update)
            LinearProgressIndicator(progress = { s.progress }, modifier = Modifier.fillMaxWidth())
            Text("${s.downloadedBytes / 1024} of ${s.totalBytes / 1024} KB")
            OutlinedButton(onClick = drop::reset) { Text("Cancel") }
          }
          is DropState.ReadyToInstall -> {
            UpdateSummary(s.update)
            InstallButtons(drop)
          }
          is DropState.Installing -> {
            UpdateSummary(s.update)
            Text("Installing…")
          }
          is DropState.Failed -> {
            Text(s.message, color = MaterialTheme.colorScheme.error)
            s.update?.let { UpdateSummary(it) }
            InstallButtons(drop)
            OutlinedButton(onClick = drop::reset) { Text("Start over") }
          }
        }
      }
    }
  }
}

@Composable
private fun InstallButtons(drop: Drop) {
  val context = LocalContext.current
  // The Tester grants the permission in Settings, so read it again whenever the screen resumes.
  var canInstall by remember { mutableStateOf(drop.canInstall()) }
  LifecycleResumeEffect(drop) {
    canInstall = drop.canInstall()
    onPauseOrDispose {}
  }
  if (canInstall) {
    Button(onClick = { drop.install() }) { Text("Install") }
  } else {
    Button(onClick = { context.startActivity(drop.installPermissionIntent()) }) { Text("Allow installs from this app") }
  }
}

@Composable
private fun UpdateSummary(update: Update) {
  Text("${update.label} ${update.versionName ?: ""} (${update.versionCode}) on ${update.channel}", style = MaterialTheme.typography.bodyLarge)
  Text(update.headline, style = MaterialTheme.typography.bodyMedium)
  when (update.requiresReinstall) {
    ReinstallReason.VersionCode -> Text("Its version code is lower, so it needs an uninstall first.", color = MaterialTheme.colorScheme.error)
    ReinstallReason.Signer -> Text("It's signed differently, so it needs an uninstall first.", color = MaterialTheme.colorScheme.error)
    ReinstallReason.Unknown -> Text("It needs an uninstall first.", color = MaterialTheme.colorScheme.error)
    null -> {}
  }
}

private fun describe(result: UpdateCheckResult): String = when (result) {
  UpdateCheckResult.UpToDate -> "Up to date."
  is UpdateCheckResult.Available -> "An Update is available."
  is UpdateCheckResult.OpenedInApp -> "The opened Build is on ${result.update.channel}, or older; it can be installed."
  UpdateCheckResult.AlreadyInstalled -> "The opened Build is the one installed."
  is UpdateCheckResult.BuildExpired -> "The opened Build has expired."
  is UpdateCheckResult.ReinstallRequired -> "It's signed differently or has a lower version code, so it needs an uninstall first."
  is UpdateCheckResult.ChannelEnded -> if (result.update != null) "This Channel has ended; the default Channel's newest is offered." else "This Channel has ended, with nothing to switch to."
  UpdateCheckResult.SignInRequired -> "This Product is private: sign in to check for Updates."
  UpdateCheckResult.NoAccess -> "The signed-in GitHub account can't read this Product's repository."
  UpdateCheckResult.UnknownProduct -> "The server has no Builds of this app yet."
  is UpdateCheckResult.Failed -> "The check failed: ${result.message}"
}
