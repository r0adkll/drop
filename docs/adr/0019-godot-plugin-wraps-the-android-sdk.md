# Godot games get Drop through a plugin that wraps the Android SDK

A Godot game exported for Android is an Android app, and it gets Drop through a Godot addon in this
repository (`godot/addons/drop`) rather than through a second SDK. The addon's export plugin adds
`com.r0adkll.drop:drop-godot` to the Android export presets that enable Drop and writes the same
manifest meta-data and Stamp the Gradle plugin writes. `drop-godot` is a Godot Android plugin that
hands `drop-android` and the Update sheet to GDScript through a `Drop` autoload. Godot games
therefore check, download, verify and install exactly as Android apps do, and pick up SDK changes,
private Products' sign-in among them, in the same release.

## Considered Options

- **A GDScript SDK:** GDScript can make the Update check over HTTP, but it can't reach
  `DownloadManager`, `PackageInstaller` or *Install unknown apps*, so the install half would need
  Android code anyway, and the Update check and its states would exist twice.
- **A Godot-drawn Update sheet:** would match a game's look, but has to repeat every state of the
  agreed sheet (permission, download, Play Protect, reinstall, ended Channel, Open in App) and keep up
  with it. The plugin shows the Android sheet over the game; a themable Godot scene can follow if a
  game needs one.
- **A separate repository:** nothing in the addon is specific to a game, and building it against the
  SDK in the same repository catches the SDK changes that would break it.

## Consequences

- The plugin needs Godot 4.5 or later with *Use Gradle Build* on, since a v2 Android plugin's Maven
  dependencies only reach the APK through Godot's Gradle build. Godot 4.5 to 4.7's build template uses
  AGP 8.6 and compiles against API 35 or 36, so the SDK's AndroidX dependencies and AAR metadata must
  stay within that for as long as those versions are supported; apps on newer AndroidX still resolve
  their own, newer versions.
- Only presets that enable Drop get the SDK, which stands in for the Gradle plugin's no-op: store
  presets carry no `REQUEST_INSTALL_PACKAGES`, and the autoload does nothing where the SDK is absent.
- The Channel a Stamp names is now chosen in three places (the upload Action, the Gradle plugin and
  the addon), which must keep agreeing.
- The addon ships as a zip on each GitHub Release, at the release's version, and `drop-godot` is
  published to Maven Central with the other SDK modules.
