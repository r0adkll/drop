package com.r0adkll.drop

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Clock
import kotlin.time.Instant
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest

class SignInClientTest {
  private val start = Instant.parse("2026-11-30T12:00:00Z")
  private val json = headersOf(HttpHeaders.ContentType, "application/json")

  private fun TestScope.client(handle: (HttpRequestData) -> Pair<HttpStatusCode, String>): SignInClient {
    val clock = object : Clock {
      override fun now(): Instant = Instant.fromEpochMilliseconds(start.toEpochMilliseconds() + testScheduler.currentTime)
    }
    return SignInClient(
      serverUrl = "https://drop.example.com/",
      httpClientEngine = MockEngine { request ->
        val (status, body) = handle(request)
        respond(body, status, json)
      },
      clock = clock,
    )
  }

  private val started = """{"signInId":"secret","userCode":"WDJB-MJHT","verificationUri":"https://github.com/login/device",
    "expiresAt":"2026-11-30T12:15:00Z","interval":5}"""

  @Test
  fun showsTheCodeThenSavesTheSessionBeforeSayingSignedIn() = runTest {
    val polls = ArrayDeque(listOf("""{"status":"pending","interval":10}""", """{"status":"signed_in","token":"session-1","login":"octocat"}"""))
    val pollTimes = mutableListOf<Long>()
    val client = client { request ->
      when (request.url.encodedPath) {
        "/api/v1/sign-in" -> HttpStatusCode.Created to started
        "/api/v1/sign-in/poll" -> {
          pollTimes += testScheduler.currentTime
          HttpStatusCode.OK to polls.removeFirst()
        }
        else -> HttpStatusCode.NotFound to "{}"
      }
    }
    var saved: Pair<String, String>? = null
    val states = client.signIn { token, login -> saved = token to login }.toList()
    assertEquals(
      listOf(
        SignInState.Starting,
        SignInState.EnterCode("WDJB-MJHT", "https://github.com/login/device", Instant.parse("2026-11-30T12:15:00Z")),
        SignInState.SignedIn("octocat"),
      ),
      states,
    )
    assertEquals("session-1" to "octocat", saved)
    // Five seconds, then the ten the server asked for.
    assertEquals(listOf(5_000L, 15_000L), pollTimes)
  }

  @Test
  fun endsWhenTheTesterCancelsOrTheCodeExpires() = runTest {
    val denied = client { request ->
      if (request.url.encodedPath == "/api/v1/sign-in") HttpStatusCode.Created to started else HttpStatusCode.OK to """{"status":"denied"}"""
    }
    assertEquals(SignInState.Denied, denied.signIn { _, _ -> }.toList().last())

    val pending = client { request ->
      if (request.url.encodedPath == "/api/v1/sign-in") HttpStatusCode.Created to started else HttpStatusCode.OK to """{"status":"pending"}"""
    }
    assertEquals(SignInState.Expired, pending.signIn { _, _ -> }.toList().last())
  }

  @Test
  fun saysWhenTheDeploymentCantSignAppsIn() = runTest {
    val client = client { HttpStatusCode.ServiceUnavailable to """{"code":"sign_in_unavailable","message":"x"}""" }
    assertEquals(listOf(SignInState.Starting, SignInState.Unavailable), client.signIn { _, _ -> }.toList())
  }

  @Test
  fun startsAgainWhileGitHubIsBusy() = runTest {
    val starts = ArrayDeque(
      listOf(
        HttpStatusCode.ServiceUnavailable to """{"code":"github_unavailable","message":"x"}""",
        HttpStatusCode.Created to started,
      ),
    )
    val client = client { request ->
      if (request.url.encodedPath == "/api/v1/sign-in") starts.removeFirst() else HttpStatusCode.OK to """{"status":"denied"}"""
    }
    val states = client.signIn { _, _ -> }.toList()
    assertEquals(SignInState.EnterCode("WDJB-MJHT", "https://github.com/login/device", Instant.parse("2026-11-30T12:15:00Z")), states[1])

    val busy = client { HttpStatusCode.ServiceUnavailable to """{"code":"github_unavailable","message":"x"}""" }
    val last = busy.signIn { _, _ -> }.toList().last()
    assertEquals("The server answered the sign-in with HTTP 503.", (last as SignInState.Failed).message)
  }

  @Test
  fun signsOutWithTheSession() = runTest {
    var request: HttpRequestData? = null
    client { request = it; HttpStatusCode.NoContent to "" }.signOut("session-1")
    assertEquals(HttpMethod.Delete, request!!.method)
    assertEquals("/api/v1/session", request!!.url.encodedPath)
    assertEquals("Bearer session-1", request!!.headers[HttpHeaders.Authorization])
  }
}
