#ifndef GODE_TYPESCRIPT_PATH_H
#define GODE_TYPESCRIPT_PATH_H

#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/variant/packed_string_array.hpp>
#include <godot_cpp/variant/string.hpp>

namespace gode {

inline constexpr const char *TYPESCRIPT_BUILD_ROOT = "res://.gode/build/typescript";

// Declaration files supply types, but cannot be attached to a Godot object.
inline bool is_typescript_source_path(const godot::String &path, bool include_declarations = false) {
	const godot::String lower = path.to_lower();
	return lower.ends_with(".ts") && (include_declarations || !lower.ends_with(".d.ts"));
}

inline godot::PackedStringArray typescript_script_extensions() {
	godot::PackedStringArray extensions;
	extensions.push_back("ts");
	return extensions;
}

inline bool typescript_path_has_parent(const godot::String &path) {
	return path.replace("\\", "/").split("/", false).has("..");
}

inline godot::String normalize_project_path(const godot::String &path) {
	godot::String normalized = path.replace("\\", "/").simplify_path();
	if (!normalized.begins_with("res://")) {
		if (auto *settings = godot::ProjectSettings::get_singleton()) {
			const godot::String localized = settings->localize_path(normalized).replace("\\", "/").simplify_path();
			if (localized.begins_with("res://")) return localized;
		}
	}
	return normalized;
}

inline bool is_canonical_resource_path(const godot::String &path) {
	return path.begins_with("res://") && path.length() > 6 && !typescript_path_has_parent(path) &&
			path == path.replace("\\", "/").simplify_path();
}

inline bool normalize_typescript_source_path(const godot::String &path, godot::String &r_source_path, godot::String *r_error = nullptr) {
	// Check the original path before simplify_path() can discard "..".
	if (typescript_path_has_parent(path)) {
		if (r_error) *r_error = "TypeScript source path cannot contain parent-directory segments: " + path;
		return false;
	}
	const godot::String normalized = normalize_project_path(path);
	if (!normalized.begins_with("res://") || !is_typescript_source_path(normalized)) {
		if (r_error) *r_error = "Invalid TypeScript source path, expected a .ts script under res://: " + path;
		return false;
	}
	r_source_path = normalized;
	return true;
}

// Editor and exported games use the same layout, relative to res://.
inline godot::String typescript_output_path(const godot::String &source_path) {
	return godot::String(TYPESCRIPT_BUILD_ROOT).path_join(source_path.trim_prefix("res://").get_basename() + ".js");
}

} // namespace gode

#endif // GODE_TYPESCRIPT_PATH_H
