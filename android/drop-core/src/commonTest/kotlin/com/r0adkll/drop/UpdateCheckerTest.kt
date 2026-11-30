package com.r0adkll.drop

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlinx.coroutines.test.runTest

class UpdateCheckerTest {
  private val installed = InstalledBuild(
    applicationId = "com.example.trailhead",
    channel = "pr/142",
    runId = 38_829_996_658,
    signerSha256 = "3a".repeat(32),
    versionCode = 13_772,
  )

  private fun updateJson(requiresReinstall: String? = null) = """
    {"buildId":"Rt4wN8cZ","channel":"main","label":"Trailhead","versionName":"2.9.0","versionCode":718,
     "uploadedAt":"2026-10-16T01:20:29.786Z","headline":"Offline map tiles","commitSha":"9496dd5","pullRequest":null,
     "buildUrl":"https://drop.example.com/b/Rt4wN8cZ","fileSize":18497955,"fileSha256":"${"b".repeat(64)}",
     "downloadUrl":"https://drop.example.com/b/Rt4wN8cZ/download","downloadUrlExpiresAt":"2026-10-16T02:20:29.786Z"
     ${requiresReinstall?.let { ""","requiresReinstall":"$it"""" } ?: ""}}
  """.trimIndent()

  private fun checker(status: HttpStatusCode = HttpStatusCode.OK, body: String, onRequest: (String) -> Unit = {}) =
    UpdateChecker(
      serverUrl = "https://drop.example.com/",
      httpClientEngine = MockEngine { request ->
        onRequest(request.url.toString())
        respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
      },
    )

  @Test
  fun sendsTheInstalledBuildAndReadsAnUpdate() = runTest {
    var url = ""
    val result = checker(body = """{"status":"update","update":${updateJson()}}""") { url = it }.check(installed)
    assertEquals(
      "https://drop.example.com/api/v1/update?applicationId=com.example.trailhead&channel=pr%2F142&runId=38829996658&signer=${"3a".repeat(32)}&versionCode=13772",
      url,
    )
    val update = assertIs<UpdateCheckResult.Available>(result).update
    assertEquals("Rt4wN8cZ", update.buildId)
    assertEquals(18_497_955, update.fileSize)
    assertNull(update.requiresReinstall)
    assertNull(update.whatsNew)
  }

  @Test
  fun sendsAWearFormFactor() = runTest {
    var url = ""
    checker(body = """{"status":"up_to_date"}""") { url = it }.check(installed.copy(formFactor = FormFactor.Wear))
    assertEquals(
      "https://drop.example.com/api/v1/update?applicationId=com.example.trailhead&channel=pr%2F142&runId=38829996658&signer=${"3a".repeat(32)}&versionCode=13772&formFactor=wear",
      url,
    )
  }

  @Test
  fun readsWhatsNew() = runTest {
    val json = updateJson().replace("\"headline\":\"Offline map tiles\"", "\"headline\":\"Beta 2.9\",\"whatsNew\":\"• Filters\\n• Maps\"")
    val update = assertIs<UpdateCheckResult.Available>(checker(body = """{"status":"update","update":$json}""").check(installed)).update
    assertEquals("Beta 2.9", update.headline)
    assertEquals("• Filters\n• Maps", update.whatsNew)
  }

  @Test
  fun readsAnEndedChannelWithAReinstall() = runTest {
    val result = checker(body = """{"status":"channel_ended","update":${updateJson("signer")}}""").check(installed)
    assertEquals(ReinstallReason.Signer, assertIs<UpdateCheckResult.ChannelEnded>(result).update?.requiresReinstall)
    assertEquals(UpdateCheckResult.ChannelEnded(null), checker(body = """{"status":"channel_ended","update":null}""").check(installed))
  }

  @Test
  fun mapsUpToDateAndRefusals() = runTest {
    assertEquals(UpdateCheckResult.UpToDate, checker(body = """{"status":"up_to_date"}""").check(installed))
    assertEquals(UpdateCheckResult.UnknownProduct, checker(HttpStatusCode.NotFound, """{"code":"product_not_found","message":"x"}""").check(installed))
    assertEquals(UpdateCheckResult.SignInRequired, checker(HttpStatusCode.Forbidden, """{"code":"sign_in_required","message":"x"}""").check(installed))
    assertEquals(UpdateCheckResult.NoAccess, checker(HttpStatusCode.Forbidden, """{"code":"no_access","message":"x"}""").check(installed))
    assertIs<UpdateCheckResult.Failed>(checker(HttpStatusCode.InternalServerError, """{"code":"internal","message":"x"}""").check(installed))
  }

  @Test
  fun sendsTheAppSessionOnlyWhenThereIsOne() = runTest {
    val seen = mutableListOf<String?>()
    var token: String? = null
    val checker = UpdateChecker(
      serverUrl = "https://drop.example.com",
      httpClientEngine = MockEngine { request ->
        seen += request.headers[HttpHeaders.Authorization]
        respond("""{"status":"up_to_date"}""", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
      },
      sessionToken = { token },
    )
    checker.check(installed)
    token = "session-1"
    checker.check(installed, "Rt4wN8cZ")
    assertEquals(listOf(null, "Bearer session-1"), seen)
  }

  @Test
  fun checksTheBuildOpenedInTheApp() = runTest {
    var url = ""
    val result = checker(body = """{"status":"install","update":${updateJson()}}""") { url = it }.check(installed, "Rt4wN8cZ")
    assertEquals(
      "https://drop.example.com/api/v1/builds/Rt4wN8cZ/update?applicationId=com.example.trailhead&channel=pr%2F142&runId=38829996658&signer=${"3a".repeat(32)}&versionCode=13772",
      url,
    )
    assertEquals("main", assertIs<UpdateCheckResult.OpenedInApp>(result).update.channel)
    assertIs<UpdateCheckResult.Available>(checker(body = """{"status":"update","update":${updateJson()}}""").check(installed, "Rt4wN8cZ"))
    val reinstall = checker(body = """{"status":"reinstall_required","update":${updateJson("version_code")}}""").check(installed, "Rt4wN8cZ")
    assertEquals(ReinstallReason.VersionCode, assertIs<UpdateCheckResult.ReinstallRequired>(reinstall).update.requiresReinstall)
  }

  @Test
  fun readsAnInstalledOrExpiredOpenedBuild() = runTest {
    assertEquals(UpdateCheckResult.AlreadyInstalled, checker(body = """{"status":"installed"}""").check(installed, "Rt4wN8cZ"))
    val expired = checker(
      body = """
        {"status":"expired","expired":{"buildId":"Hc2pQ7ve","channel":"pr/151","label":"Trailhead","versionName":"2.7.0",
         "versionCode":4098,"deletedAt":"2026-10-24T09:00:00Z","buildUrl":"https://drop.example.com/b/Hc2pQ7ve"}}
      """.trimIndent(),
    ).check(installed, "Hc2pQ7ve")
    val build = assertIs<UpdateCheckResult.BuildExpired>(expired).build
    assertEquals("pr/151", build.channel)
    assertEquals(4098, build.versionCode)
    assertEquals("https://drop.example.com/b/Hc2pQ7ve", build.buildUrl)
  }

  @Test
  fun refusesAMalformedOrUnknownOpenedBuild() = runTest {
    var asked = false
    assertIs<UpdateCheckResult.Failed>(checker(body = "{}") { asked = true }.check(installed, "drop/../x"))
    assertEquals(false, asked)
    assertIs<UpdateCheckResult.Failed>(checker(HttpStatusCode.NotFound, """{"code":"build_not_found","message":"x"}""").check(installed, "Rt4wN8cZ"))
    assertEquals(UpdateCheckResult.SignInRequired, checker(HttpStatusCode.Forbidden, """{"code":"sign_in_required","message":"x"}""").check(installed, "Rt4wN8cZ"))
  }

  @Test
  fun survivesWhatANewerServerMightSay() = runTest {
    // An unknown reinstall reason drops to null rather than failing the whole answer.
    val result = checker(body = """{"status":"update","update":${updateJson("new_reason")},"extra":true}""").check(installed)
    assertNull(assertIs<UpdateCheckResult.Available>(result).update.requiresReinstall)
    assertIs<UpdateCheckResult.Failed>(checker(body = """{"status":"brand_new"}""").check(installed))
  }
}
