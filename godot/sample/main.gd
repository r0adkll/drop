extends Control
## The sample game: checks for an Update when it starts and from a button, and shows the Update
## sheet when the player taps Update. A real game would hint more quietly, with a badge or a menu row.

var _status := Label.new()
var _update_button := Button.new()


func _ready() -> void:
	var center := CenterContainer.new()
	center.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	add_child(center)
	var column := VBoxContainer.new()
	column.add_theme_constant_override("separation", 24)
	center.add_child(column)

	var title := Label.new()
	title.text = "Drop sample"
	title.add_theme_font_size_override("font_size", 48)
	title.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	column.add_child(title)

	_status.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_status.add_theme_font_size_override("font_size", 28)
	column.add_child(_status)

	var check_button := Button.new()
	check_button.text = "Check for updates"
	check_button.add_theme_font_size_override("font_size", 32)
	check_button.pressed.connect(_check)
	column.add_child(check_button)

	_update_button.text = "Update"
	_update_button.add_theme_font_size_override("font_size", 32)
	_update_button.pressed.connect(func() -> void: Drop.show_update_sheet())
	column.add_child(_update_button)

	Drop.state_changed.connect(_show)
	_show(Drop.state)
	_check()


func _check() -> void:
	_status.text = "Checking for updates…"
	var result := await Drop.check()
	match result.status:
		"up_to_date":
			_status.text = "Up to date"
		"unavailable":
			_status.text = "This export doesn't have Drop."
		"unknown_product":
			_status.text = "Nothing uploaded for this game yet."
		"failed":
			_status.text = result.message
		_:
			_show(Drop.state)


func _show(state: Dictionary) -> void:
	var update: Dictionary = state.get("update", {})
	_update_button.visible = state.status in ["update_available", "downloading", "ready_to_install", "failed"] and not update.is_empty()
	match state.status:
		"update_available":
			_status.text = "Update available: " + update.headline
		"downloading":
			_status.text = "Downloading… %d%%" % int(state.progress * 100)
		"ready_to_install":
			_status.text = "Ready to install"
