package com.r0adkll.drop

import com.r0adkll.drop.api.apis.DefaultApi
import com.r0adkll.drop.api.infrastructure.HttpResponse as ApiResponse
import com.r0adkll.drop.api.models.ErrorCode
import com.r0adkll.drop.api.models.SignIn
import com.r0adkll.drop.api.models.SignInPoll
import com.r0adkll.drop.api.models.SignInPollResult
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.plugins.DefaultRequest
import io.ktor.client.request.header
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import kotlin.coroutines.cancellation.CancellationException
import kotlin.time.Clock
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Where signing an app in with GitHub's device flow is (docs/design.md#sign-in). */
public sealed interface SignInState {
  /** Asking Drop for a code. */
  public data object Starting : SignInState

  /**
   * The Tester enters [userCode] at [verificationUri] and approves; this stays until they do, or
   * the code expires at [expiresAt].
   */
  public data class EnterCode(val userCode: String, val verificationUri: String, val expiresAt: Instant) : SignInState

  /** Signed in as [login]; check again for Updates. */
  public data class SignedIn(val login: String) : SignInState

  /** The Tester cancelled on GitHub. */
  public data object Denied : SignInState

  /** The code expired before the Tester approved it. */
  public data object Expired : SignInState

  /** This deployment can't sign apps in: its sign-in isn't set up, or its GitHub App's device flow is off. */
  public data object Unavailable : SignInState

  /** Drop couldn't be reached, or answered something this SDK doesn't understand. */
  public data class Failed(val message: String, val cause: Throwable? = null) : SignInState
}

/** Signs apps in to a Drop server through the device flow it runs for them (ADR 0014, ADR 0020). */
public class SignInClient(
  serverUrl: String,
  private val httpClientEngine: HttpClientEngine? = null,
  private val clock: Clock = Clock.System,
) {
  private val baseUrl = serverUrl.trimEnd('/')
  private val api = DefaultApi(baseUrl = baseUrl, httpClientEngine = httpClientEngine, jsonSerializer = JSON)

  /**
   * Signs the Tester in: shows a code, then polls Drop as often as it allows until they approve,
   * cancel or let the code expire. [onSignedIn] receives the app session's token before
   * [SignInState.SignedIn] is emitted, so it can be saved first.
   */
  public fun signIn(onSignedIn: suspend (token: String, login: String) -> Unit): Flow<SignInState> = flow {
    emit(SignInState.Starting)
    // GitHub limits its device flow by IP, which a Worker shares, so Drop can answer
    // github_unavailable now and then: try again a few seconds later before giving up.
    var start: ApiResponse<SignIn>? = null
    var failure: SignInState.Failed? = null
    for (attempt in 0..START_RETRIES) {
      if (attempt > 0) delay(START_RETRY_DELAY)
      val response = try {
        api.startSignIn()
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        failure = SignInState.Failed("Signing in couldn't reach the server.", e)
        continue
      }
      if (response.success) {
        start = response
        break
      }
      if (response.status == 503 && errorCode(response.response) == ErrorCode.sign_in_unavailable) return@flow emit(SignInState.Unavailable)
      failure = SignInState.Failed("The server answered the sign-in with HTTP ${response.status}.")
      // Only a busy GitHub or server is worth another try.
      if (response.status < 500 && response.status != 429) break
    }
    if (start == null) return@flow emit(failure ?: SignInState.Failed("Signing in didn't start."))
    val signIn = try {
      start.body()
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      return@flow emit(SignInState.Failed("The server's answer is newer than this SDK understands.", e))
    }
    emit(SignInState.EnterCode(signIn.userCode, signIn.verificationUri, signIn.expiresAt))
    var interval = signIn.interval
    while (true) {
      delay(interval.seconds)
      if (clock.now() >= signIn.expiresAt) return@flow emit(SignInState.Expired)
      val answer = try {
        api.pollSignIn(SignInPoll(signIn.signInId)).takeIf { it.success }?.body()
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        // A dropped connection: try again at the next interval, until the code expires.
        null
      } ?: continue
      when (answer.status) {
        SignInPollResult.Status.pending -> interval = answer.interval ?: interval
        SignInPollResult.Status.signed_in -> {
          val token = answer.token
          val login = answer.login
          if (token == null || login == null) return@flow emit(SignInState.Failed("The server's answer has no session."))
          onSignedIn(token, login)
          return@flow emit(SignInState.SignedIn(login))
        }
        SignInPollResult.Status.denied -> return@flow emit(SignInState.Denied)
        SignInPollResult.Status.expired -> return@flow emit(SignInState.Expired)
        SignInPollResult.Status.unknown_default_open_api -> return@flow emit(SignInState.Failed("The server's answer is newer than this SDK understands."))
      }
    }
  }

  /** Ends the app session [token] on the server, which deletes the GitHub tokens Drop kept for it. */
  public suspend fun signOut(token: String) {
    val client = DefaultApi(baseUrl = baseUrl, httpClientEngine = httpClientEngine, httpClientConfig = { it.withSession { token } }, jsonSerializer = JSON)
    try {
      client.signOut()
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      // Signed out on the device whatever the server says; its session expires on its own.
    }
  }

  private companion object {
    const val START_RETRIES = 2
    val START_RETRY_DELAY = 3.seconds

    val JSON = Json {
      ignoreUnknownKeys = true
      coerceInputValues = true
    }
  }
}

/** Sends the app's session, when it has one, with every request. */
internal fun HttpClientConfig<*>.withSession(sessionToken: () -> String?) {
  install(DefaultRequest) {
    sessionToken()?.let { header(HttpHeaders.Authorization, "Bearer $it") }
  }
}

/** The `code` of an error answer, or null when the body isn't Drop's error. */
internal suspend fun errorCode(response: HttpResponse): ErrorCode? = try {
  val code = Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content
  ErrorCode.entries.firstOrNull { it.value == code }
} catch (e: CancellationException) {
  throw e
} catch (e: Exception) {
  null
}
