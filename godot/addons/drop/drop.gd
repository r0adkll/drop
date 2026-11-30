extends Node
## Drop's in-app updates, as the [code]Drop[/code] autoload.
##
## The game decides when to check and how to hint at an Update (a badge, a menu row), then shows
## the Update sheet when the player acts on it. The sheet carries the Update through the
## [i]Install unknown apps[/i] permission, the download and the install:
## [codeblock]
## var result := await Drop.check()
## if result.status in ["available", "channel_ended", "reinstall_required"]:
##     update_badge.show()
## # Later, when the player taps the badge:
## Drop.show_update_sheet()
## [/codeblock]
##
## Only Android exports whose preset enables Drop get the SDK. Everywhere else (the editor, other
## platforms, store presets) [method is_available] is false and every call does nothing:
## [method check] answers [code]{"status": "unavailable"}[/code].
##
## [b]Dictionaries.[/b] An Update has [code]build_id[/code], [code]channel[/code],
## [code]label[/code] (the app's name), [code]version_code[/code], [code]uploaded_at[/code] (ISO
## 8601), [code]headline[/code], [code]commit_sha[/code], [code]build_url[/code] and
## [code]file_size[/code], and when they apply [code]version_name[/code], [code]whats_new[/code],
## [code]pull_request[/code] and [code]requires_reinstall[/code] ([code]"version_code"[/code] or
## [code]"signer"[/code]: the player must uninstall first). A key without a value is left out.
##
## [b]Private games.[/b] When the game's repository is private, a check answers
## [code]"sign_in_required"[/code] until the player signs in with a GitHub account that can read it,
## and [code]"no_access"[/code] for one that can't. [method show_update_sheet] signs them in: it shows
## a code to enter on GitHub, then checks again by itself.

## Emitted whenever [member state] changes.
signal state_changed(state: Dictionary)

## Emitted when the player signs in to Drop or out of it, with the GitHub login, or
## [code]""[/code] once signed out.
signal sign_in_changed(login: String)

## Where Drop is with an Update. Its [code]status[/code] is one of [code]"idle"[/code],
## [code]"update_available"[/code] (with [code]update[/code] and the check's [code]result[/code]),
## [code]"not_installable"[/code] (with [code]result[/code]), [code]"downloading"[/code] (with
## [code]update[/code], [code]downloaded_bytes[/code], [code]total_bytes[/code] and
## [code]progress[/code] from 0 to 1), [code]"ready_to_install"[/code], [code]"installing"[/code]
## (both with [code]update[/code]) or [code]"failed"[/code] (with [code]message[/code], and
## [code]update[/code] when it was for one). A download that finished while the game was closed is
## [code]"ready_to_install"[/code] on the next launch.
var state: Dictionary = {"status": "idle"}

signal _check_finished(request_id: String, result: Dictionary)

var _android: Object
var _requests := 0


func _ready() -> void:
	if not Engine.has_singleton("DropAndroid"):
		return
	_android = Engine.get_singleton("DropAndroid")
	_android.connect("state_changed", _on_state_changed)
	_android.connect("check_finished", func(id: String, result: Dictionary) -> void: _check_finished.emit(id, result))
	_android.connect("sign_in_changed", func(login: String) -> void: sign_in_changed.emit(login))
	state = _android.getState()


## Whether this export has the Drop SDK.
func is_available() -> bool:
	return _android != null and _android.isReady()


## Asks the Drop deployment whether there is an Update; use it with [code]await[/code]. The result's
## [code]status[/code] is [code]"up_to_date"[/code]; [code]"available"[/code] (with
## [code]update[/code]); [code]"channel_ended"[/code] (the pull request closed: [code]update[/code],
## when present, is the default Channel's newest to switch to); [code]"reinstall_required"[/code]
## (with [code]update[/code], which installs only after uninstalling); [code]"sign_in_required"[/code]
## or [code]"no_access"[/code] (a private game: see above);
## [code]"unknown_product"[/code] (nothing uploaded for this app yet); [code]"failed"[/code] (with
## [code]message[/code]); or [code]"unavailable"[/code] without the SDK.
func check() -> Dictionary:
	return await _check("")


## Shows the Update sheet over the game, offering the Update in [member state]. Returns false
## without the SDK.
func show_update_sheet() -> bool:
	return is_available() and _android.showUpdateSheet()


## Downloads [param update], from a check or [member state], for a game that draws its own update
## flow instead of the Update sheet. Follow it through [signal state_changed].
func download(update: Dictionary) -> bool:
	return is_available() and _android.download(str(update.get("build_id", "")))


## Whether Android lets the game install packages; if not, call [method open_install_permission].
func can_install() -> bool:
	return is_available() and _android.canInstall()


## Opens [i]Install unknown apps[/i] for the game in Android's Settings.
func open_install_permission() -> void:
	if is_available():
		_android.openInstallPermission()


## Whether Android asks the player to confirm [method install]: on a phone it does.
func asks_to_confirm_install() -> bool:
	return not is_available() or _android.asksToConfirmInstall()


## Installs the downloaded Update; Android closes the game once it goes in. Call it while the game
## is in the foreground. Returns false when nothing is ready to install or the game may not install
## packages yet.
func install() -> bool:
	return is_available() and _android.install()


## The GitHub login the player is signed in to Drop as, for a private game, or [code]""[/code].
func signed_in_as() -> String:
	return _android.signedInAs() if is_available() else ""


## Signs the player out of Drop, ending the session on the server too; [signal sign_in_changed]
## follows.
func sign_out() -> void:
	if is_available():
		_android.signOut()


## Cancels any download, deletes the downloaded file and goes back to idle.
func reset() -> void:
	if is_available():
		_android.reset()


func _check(build_id: String) -> Dictionary:
	if not is_available():
		return {"status": "unavailable"}
	_requests += 1
	var id := str(_requests)
	_android.check(id, build_id)
	while true:
		var answer: Array = await _check_finished
		if answer[0] == id:
			return answer[1]
	return {}


func _on_state_changed(new_state: Dictionary) -> void:
	state = new_state
	state_changed.emit(state)
