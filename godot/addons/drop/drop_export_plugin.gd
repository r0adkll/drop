@tool
extends EditorExportPlugin
## Gives the Android export presets that enable Drop the SDK, its settings and their Stamp, as the
## Gradle plugin does for Android apps (docs/design.md#godot-plugin). Presets that don't enable it
## get nothing: no SDK, no permission to install packages, and a [code]Drop[/code] autoload that
## does nothing.

const Stamp := preload("stamp.gd")

const ENABLED := "drop/enabled"
const SERVER_URL := "drop/server_url"
const CHANNEL := "drop/channel"

const MIN_SDK := 26
## For developing Drop: the SDK version to use instead of the addon's, published to Maven Local
## with `./gradlew publishToMavenLocal -PVERSION_NAME=<version>`.
const SDK_VERSION_VARIABLE := "DROP_SDK_VERSION"


func _get_name() -> String:
	return "Drop"


func _supports_platform(platform: EditorExportPlatform) -> bool:
	return platform is EditorExportPlatformAndroid


func _get_export_options(platform: EditorExportPlatform) -> Array[Dictionary]:
	return [
		{
			"option": {"name": ENABLED, "type": TYPE_BOOL},
			"default_value": false,
			"update_visibility": true,
		},
		{
			"option": {
				"name": SERVER_URL,
				"type": TYPE_STRING,
				"hint": PROPERTY_HINT_PLACEHOLDER_TEXT,
				"hint_string": "https://drop.example.com",
			},
			"default_value": "",
		},
		{
			# The Channel an export without a Stamp follows: a local export, not one from CI.
			"option": {"name": CHANNEL, "type": TYPE_STRING},
			"default_value": "main",
		},
	]


func _get_export_option_visibility(platform: EditorExportPlatform, option: String) -> bool:
	if option == SERVER_URL or option == CHANNEL:
		return get_option(ENABLED) == true
	return true


func _get_export_option_warning(platform: EditorExportPlatform, option: String) -> String:
	if not _enabled():
		return ""
	match option:
		ENABLED:
			return " ".join(_problems())
		SERVER_URL:
			if _server_url().is_empty():
				return "Set the URL of the Drop deployment this game updates from."
	return ""


func _export_begin(features: PackedStringArray, is_debug: bool, path: String, flags: int) -> void:
	if not _enabled():
		return
	for problem in _problems():
		push_error("Drop: " + problem)
	var stamp := Stamp.from_environment()
	if stamp.has("error"):
		push_warning("Drop: %s This export won't carry a Stamp." % stamp["error"])


func _get_android_dependencies(platform: EditorExportPlatform, debug: bool) -> PackedStringArray:
	if not _enabled():
		return PackedStringArray()
	return PackedStringArray(["com.r0adkll.drop:drop-godot:" + _version()])


func _get_android_dependencies_maven_repos(platform: EditorExportPlatform, debug: bool) -> PackedStringArray:
	# Godot's build template already lists Maven Central and its snapshots, which come first, so a
	# local SDK needs a version no remote repository has.
	var home := OS.get_environment("HOME")
	if not _enabled() or OS.get_environment(SDK_VERSION_VARIABLE).is_empty() or home.is_empty():
		return PackedStringArray()
	return PackedStringArray(["file://" + home.path_join(".m2/repository")])


func _get_android_manifest_application_element_contents(platform: EditorExportPlatform, debug: bool) -> String:
	if not _enabled():
		return ""
	# The names drop-core's DropManifest reads, as the Gradle plugin writes them.
	var entries := {
		"com.r0adkll.drop.SERVER_URL": _server_url(),
		"com.r0adkll.drop.CHANNEL": _channel(),
	}
	var stamp := Stamp.from_environment()
	if stamp.has("channel"):
		entries["com.r0adkll.drop.STAMP_CHANNEL"] = stamp["channel"]
		entries["com.r0adkll.drop.STAMP_RUN_ID"] = stamp["run_id"]
	var lines := PackedStringArray()
	for name in entries:
		lines.append('<meta-data android:name="%s" android:value="%s" />' % [name, entries[name].xml_escape(true)])
	return "\n".join(lines) + "\n"


func _enabled() -> bool:
	return get_option(ENABLED) == true


func _server_url() -> String:
	return str(get_option(SERVER_URL)).strip_edges()


func _channel() -> String:
	var channel := str(get_option(CHANNEL)).strip_edges()
	return channel if not channel.is_empty() else "main"


## What stops this preset from getting a working SDK.
func _problems() -> PackedStringArray:
	var problems := PackedStringArray()
	if get_option("gradle_build/use_gradle_build") != true:
		problems.append("Drop needs Use Gradle Build, under Gradle Build.")
	var min_sdk := str(get_option("gradle_build/min_sdk"))
	if min_sdk.is_empty() or int(min_sdk) < MIN_SDK:
		problems.append("Drop needs Min SDK %d or later, under Gradle Build." % MIN_SDK)
	if _server_url().is_empty():
		problems.append("Set Drop's Server URL.")
	return problems


func _version() -> String:
	var override := OS.get_environment(SDK_VERSION_VARIABLE)
	if not override.is_empty():
		return override
	var config := ConfigFile.new()
	config.load(get_script().resource_path.get_base_dir().path_join("plugin.cfg"))
	return str(config.get_value("plugin", "version", ""))
