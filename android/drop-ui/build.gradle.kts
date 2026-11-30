// The Update sheet (docs/design.md#update-sheet): a Compose bottom sheet that inherits the app's
// MaterialTheme, and a launcher for View-based apps.

plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.maven.publish)
}

android {
  namespace = "com.r0adkll.drop.ui"
  compileSdk = 37
  defaultConfig {
    minSdk = 26
    // AGP would require apps to compile against 37 too; the SDK needs only 35, as Godot's build
    // template does (docs/implementation-notes.md#godot).
    aarMetadata { minCompileSdk = 35 }
  }
  buildFeatures {
    compose = true
  }
}

dependencies {
  // The app supplies drop-android or drop-noop (the Gradle plugin picks per variant); both have
  // the same Drop API, so the sheet compiles against one and runs with either.
  compileOnly(project(":drop-android"))
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.material3)
}

mavenPublishing {
  configure(com.vanniktech.maven.publish.AndroidSingleVariantLibrary(variant = "release", sourcesJar = true, publishJavadocJar = true))
  publishToMavenCentral(automaticRelease = true)
  // Snapshots go unsigned; releases are signed with the key the release workflow provides.
  if (providers.gradleProperty("signingInMemoryKey").isPresent) signAllPublications()
  pom {
    name = "Drop Update sheet"
    description = "The Drop SDK's ready-made Update sheet for Compose and View-based apps."
    inceptionYear = "2026"
  }
}
