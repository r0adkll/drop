// The Godot plugin's Android half (docs/design.md#godot-plugin, ADR 0019): a GodotPlugin that hands
// drop-android and the Update sheet to GDScript. The addon in godot/addons/drop adds it to the
// export presets that enable Drop; Godot supplies its own library at run time.

plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.maven.publish)
}

android {
  namespace = "com.r0adkll.drop.godot"
  compileSdk = 37
  defaultConfig {
    minSdk = 26
    // Godot's build template compiles against 35 or 36 (docs/implementation-notes.md#godot).
    aarMetadata { minCompileSdk = 35 }
  }
  testOptions {
    unitTests.isIncludeAndroidResources = true
  }
}

dependencies {
  api(project(":drop-android"))
  api(project(":drop-ui"))
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.androidx.activity.compose)
  compileOnly(libs.godot)

  testImplementation(libs.junit)
  testImplementation(libs.godot)
}

mavenPublishing {
  configure(com.vanniktech.maven.publish.AndroidSingleVariantLibrary(variant = "release", sourcesJar = true, publishJavadocJar = true))
  publishToMavenCentral(automaticRelease = true)
  // Snapshots go unsigned; releases are signed with the key the release workflow provides.
  if (providers.gradleProperty("signingInMemoryKey").isPresent) signAllPublications()
  pom {
    name = "Drop for Godot"
    description = "The Drop SDK as a Godot Android plugin, for the Drop addon's export presets."
    inceptionYear = "2026"
  }
}
