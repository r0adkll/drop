@tool
extends EditorPlugin
## Adds Drop to the project: the [code]Drop[/code] autoload games call, and the export plugin that
## gives Android presets with Drop enabled the SDK and their Stamp.

const AUTOLOAD := "Drop"

var _export_plugin: EditorExportPlugin


func _enter_tree() -> void:
	_export_plugin = preload("drop_export_plugin.gd").new()
	add_export_plugin(_export_plugin)


func _exit_tree() -> void:
	remove_export_plugin(_export_plugin)
	_export_plugin = null


func _enable_plugin() -> void:
	add_autoload_singleton(AUTOLOAD, "res://addons/drop/drop.gd")


func _disable_plugin() -> void:
	remove_autoload_singleton(AUTOLOAD)
