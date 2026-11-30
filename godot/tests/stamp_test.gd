extends SceneTree
## Checks the addon's Stamp against the cases CiStamp.kt's tests cover.
## Run: godot --headless --path godot --script res://tests/stamp_test.gd

const Stamp := preload("res://addons/drop/stamp.gd")

var _failures := 0


func _init() -> void:
	var payload := JSON.stringify({"repository": {"default_branch": "main"}})
	_expect("outside CI", Stamp.of({}), {})
	_expect("a push to the default branch", Stamp.of({
		"run_id": "1876", "event_name": "push", "ref": "refs/heads/main", "ref_name": "main", "event_payload": payload,
	}), {"channel": "main", "run_id": "1876"})
	_expect("a pull request", Stamp.of({
		"run_id": "1876", "event_name": "pull_request", "ref": "refs/pull/151/merge", "ref_name": "151/merge",
	}), {"channel": "pr/151", "run_id": "1876"})
	_expect("DROP_CHANNEL wins", Stamp.of({
		"run_id": "1876", "event_name": "pull_request", "ref": "refs/pull/151/merge", "drop_channel": "beta",
	}), {"channel": "beta", "run_id": "1876"})
	_expect("a schedule", Stamp.of({
		"run_id": "1876", "event_name": "schedule", "ref": "refs/heads/main", "ref_name": "main",
	}), {"channel": "main", "run_id": "1876"})
	_expect("a push to another branch", Stamp.of({
		"run_id": "1876", "event_name": "push", "ref": "refs/heads/feature", "ref_name": "feature", "event_payload": payload,
	}).has("error"), true)
	_expect("a tag", Stamp.of({
		"run_id": "1876", "event_name": "push", "ref": "refs/tags/v1.0", "ref_name": "v1.0", "event_payload": payload,
	}).has("error"), true)
	print("stamp_test: %s" % ("passed" if _failures == 0 else "%d failed" % _failures))
	quit(1 if _failures > 0 else 0)


func _expect(what: String, actual: Variant, expected: Variant) -> void:
	if actual != expected:
		_failures += 1
		printerr("%s: expected %s, got %s" % [what, expected, actual])
