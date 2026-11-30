package com.r0adkll.drop.godot

import com.r0adkll.drop.DropState
import com.r0adkll.drop.ReinstallReason
import com.r0adkll.drop.Update
import com.r0adkll.drop.UpdateCheckResult
import kotlin.time.Instant
import org.godotengine.godot.Dictionary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class GodotValuesTest {
  private val update = Update(
    buildId = "a1B2c3D4",
    channel = "pr/151",
    label = "Trailhead",
    versionName = "1.4.0",
    versionCode = 1876,
    uploadedAt = Instant.parse("2026-11-30T12:00:00Z"),
    headline = "Faster map loading",
    commitSha = "0123abc",
    pullRequest = 151,
    buildUrl = "https://drop.example.com/b/a1B2c3D4",
    fileSize = 52_000_000,
    fileSha256 = "00",
    downloadUrl = "https://drop.example.com/b/a1B2c3D4/download",
    downloadUrlExpiresAt = Instant.parse("2026-11-30T13:00:00Z"),
    requiresReinstall = ReinstallReason.VersionCode,
  )

  @Test
  fun `an Update leaves out what it doesn't have`() {
    val values = update.toGodot()
    assertEquals("a1B2c3D4", values["build_id"])
    assertEquals(1876L, values["version_code"])
    assertEquals(151L, values["pull_request"])
    assertEquals("2026-11-30T12:00:00Z", values["uploaded_at"])
    assertEquals("version_code", values["requires_reinstall"])
    // Godot can't hold null in a Dictionary.
    assertFalse(values.containsKey("whats_new"))
    assertFalse(values.containsKey("download_url"))
  }

  @Test
  fun `a download in progress carries its progress`() {
    val values = DropState.Downloading(update, 13_000_000, 52_000_000).toGodot()
    assertEquals("downloading", values["status"])
    assertEquals(0.25, values["progress"] as Double, 0.0001)
    assertEquals(13_000_000L, values["downloaded_bytes"])
    assertEquals("a1B2c3D4", (values["update"] as Dictionary)["build_id"])
  }

  @Test
  fun `an available Update carries the result that offered it`() {
    val values = DropState.UpdateAvailable(update, UpdateCheckResult.ChannelEnded(update)).toGodot()
    assertEquals("update_available", values["status"])
    assertEquals("channel_ended", (values["result"] as Dictionary)["status"])
  }

  @Test
  fun `results name their status`() {
    assertEquals("up_to_date", UpdateCheckResult.UpToDate.toGodot()["status"])
    assertEquals(setOf("status"), UpdateCheckResult.ChannelEnded(null).toGodot().keys)
    val failed = UpdateCheckResult.Failed("No network").toGodot()
    assertEquals("failed", failed["status"])
    assertEquals("No network", failed["message"])
  }
}
