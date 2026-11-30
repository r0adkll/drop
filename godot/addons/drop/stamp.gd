@tool
extends RefCounted
## The Stamp written into an export: the Channel it is uploaded to and the GitHub Actions run (ADR
## 0013). It chooses the Channel exactly as the upload Action (action/src/run-context.ts) and the
## Gradle plugin (CiStamp.kt) do, so the APK and its upload agree.


## Reads the Stamp from the GitHub Actions environment. Answers [code]{"channel", "run_id"}[/code],
## or [code]{}[/code] outside CI (a local export, which follows the preset's Channel), or
## [code]{"error"}[/code] for a CI run whose Channel can't be told, which the upload Action would
## refuse too.
static func from_environment() -> Dictionary:
	var payload := ""
	var event_path := OS.get_environment("GITHUB_EVENT_PATH")
	if not event_path.is_empty() and FileAccess.file_exists(event_path):
		payload = FileAccess.get_file_as_string(event_path)
	return of({
		"run_id": OS.get_environment("GITHUB_RUN_ID"),
		"event_name": OS.get_environment("GITHUB_EVENT_NAME"),
		"ref": OS.get_environment("GITHUB_REF"),
		"ref_name": OS.get_environment("GITHUB_REF_NAME"),
		"event_payload": payload,
		"drop_channel": OS.get_environment("DROP_CHANNEL"),
	})


## The Stamp for [param env], whose keys are [code]run_id[/code], [code]event_name[/code],
## [code]ref[/code], [code]ref_name[/code], [code]event_payload[/code] and
## [code]drop_channel[/code], each a String, empty when unset.
static func of(env: Dictionary) -> Dictionary:
	var run_id: String = env.get("run_id", "")
	if run_id.is_empty() or not run_id.is_valid_int():
		return {}
	var drop_channel: String = env.get("drop_channel", "").strip_edges()
	if not drop_channel.is_empty():
		return {"channel": drop_channel, "run_id": run_id}
	var event_name: String = env.get("event_name", "")
	var ref: String = env.get("ref", "")
	if event_name == "pull_request":
		var pull := RegEx.create_from_string("^refs/pull/(\\d+)/merge$").search(ref)
		if pull:
			return {"channel": "pr/" + pull.get_string(1), "run_id": run_id}
	if ref.begins_with("refs/heads/"):
		# Scheduled workflows always run on the default branch, and their payload doesn't name it.
		var on_default: bool = event_name == "schedule" or (
			event_name in ["push", "workflow_dispatch"]
			and _default_branch(env.get("event_payload", "")) == env.get("ref_name", "")
		)
		if on_default:
			return {"channel": "main", "run_id": run_id}
	return {"error": "A %s run on %s has no default Channel; set DROP_CHANNEL for the job." % [event_name, ref]}


static func _default_branch(payload: String) -> String:
	if payload.is_empty():
		return ""
	var root = JSON.parse_string(payload)
	if root is Dictionary and root.get("repository") is Dictionary:
		var branch = root["repository"].get("default_branch")
		if branch is String:
			return branch
	return ""
