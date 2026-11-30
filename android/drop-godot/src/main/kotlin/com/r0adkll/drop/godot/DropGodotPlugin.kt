package com.r0adkll.drop.godot

import android.content.Context
import android.util.Log
import androidx.activity.ComponentActivity
import com.r0adkll.drop.Drop
import com.r0adkll.drop.Update
import com.r0adkll.drop.ui.showDropUpdateSheet
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.godotengine.godot.Dictionary
import org.godotengine.godot.Godot
import org.godotengine.godot.plugin.GodotPlugin
import org.godotengine.godot.plugin.SignalInfo
import org.godotengine.godot.plugin.UsedByGodot

/**
 * The Drop SDK as a Godot Android plugin (docs/design.md#godot-plugin). GDScript reaches it as the
 * `DropAndroid` singleton through the addon's `Drop` autoload, which is the API games use; this
 * class only forwards to [Drop] and turns its types into Dictionaries.
 *
 * Godot calls these methods on its render thread. They return at once: a check answers with the
 * `check_finished` signal, and every change of [Drop.state] is sent as `state_changed`.
 */
public class DropGodotPlugin(godot: Godot) : GodotPlugin(godot) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  /** Updates GDScript has been given, by Build ID, so it can name one to [download]. */
  private val offered = ConcurrentHashMap<String, Update>()

  private val drop: Drop? by lazy {
    try {
      dropFor(context)
    } catch (e: IllegalStateException) {
      // The export plugin writes the server URL into every preset that gets this plugin, so this
      // means the manifest was changed by hand.
      Log.e(TAG, "Drop couldn't start", e)
      null
    }
  }

  override fun getPluginName(): String = NAME

  override fun getPluginSignals(): Set<SignalInfo> = setOf(
    SignalInfo(CHECK_FINISHED, String::class.java, Dictionary::class.java),
    SignalInfo(STATE_CHANGED, Dictionary::class.java),
    SignalInfo(SIGN_IN_CHANGED, String::class.java),
  )

  override fun onGodotMainLoopStarted() {
    val drop = drop ?: return
    scope.launch {
      drop.state.collect { state ->
        state.update?.let { offered[it.buildId] = it }
        emitSignal(STATE_CHANGED, state.toGodot())
      }
    }
    scope.launch {
      // The login, or "" once signed out (docs/design.md#sign-in).
      drop.signedInAs.collect { login -> emitSignal(SIGN_IN_CHANGED, login.orEmpty()) }
    }
  }

  override fun onMainDestroy() {
    scope.cancel()
  }

  /** Whether the SDK started; false only when the manifest lacks Drop's settings. */
  @UsedByGodot
  public fun isReady(): Boolean = drop != null

  @UsedByGodot
  public fun getState(): Dictionary = drop?.state?.value?.toGodot() ?: notReady()

  /**
   * Checks for an Update, or about the Build [buildId] when it isn't empty (Open in App), and
   * answers with `check_finished(requestId, result)`.
   */
  @UsedByGodot
  public fun check(requestId: String, buildId: String) {
    val drop = drop ?: return emitSignal(CHECK_FINISHED, requestId, notReady())
    scope.launch {
      val result = if (buildId.isEmpty()) drop.check() else drop.check(buildId)
      result.update?.let { offered[it.buildId] = it }
      emitSignal(CHECK_FINISHED, requestId, result.toGodot())
    }
  }

  /** Downloads the Update with [buildId], which a check or the state offered. */
  @UsedByGodot
  public fun download(buildId: String): Boolean {
    val drop = drop ?: return false
    val update = offered[buildId] ?: return false
    drop.download(update)
    return true
  }

  @UsedByGodot
  public fun canInstall(): Boolean = drop?.canInstall() ?: false

  @UsedByGodot
  public fun asksToConfirmInstall(): Boolean = drop?.asksToConfirmInstall() ?: true

  /** Opens *Install unknown apps* for the game. */
  @UsedByGodot
  public fun openInstallPermission() {
    val drop = drop ?: return
    val activity = activity ?: return
    runOnUiThread { activity.startActivity(drop.installPermissionIntent()) }
  }

  @UsedByGodot
  public fun install(): Boolean = drop?.install() ?: false

  @UsedByGodot
  public fun reset() {
    drop?.reset()
  }

  /** The GitHub login the game is signed in to Drop as, for a Private product, or "". */
  @UsedByGodot
  public fun signedInAs(): String = drop?.signedInAs?.value.orEmpty()

  /** Signs out of Drop, ending the session on the server too; `sign_in_changed` follows. */
  @UsedByGodot
  public fun signOut() {
    val drop = drop ?: return
    scope.launch { drop.signOut() }
  }

  /** Shows the Update sheet over the game; false when there is no activity to show it in. */
  @UsedByGodot
  public fun showUpdateSheet(): Boolean {
    val drop = drop ?: return false
    val activity = activity as? ComponentActivity ?: return false
    runOnUiThread { activity.showDropUpdateSheet(drop) }
    return true
  }

  private fun notReady() = Dictionary().apply {
    put("status", "failed")
    put("message", "Drop couldn't start: the app's manifest has no Drop settings.")
  }

  private companion object {
    const val TAG = "Drop"
    const val NAME = "DropAndroid"
    const val CHECK_FINISHED = "check_finished"
    const val STATE_CHANGED = "state_changed"
    const val SIGN_IN_CHANGED = "sign_in_changed"

    /** One Drop per process, as the SDK asks, though Godot makes a plugin per activity. */
    @Volatile private var instance: Drop? = null

    fun dropFor(context: Context): Drop = instance ?: synchronized(this) {
      instance ?: Drop(context.applicationContext).also { instance = it }
    }
  }
}
