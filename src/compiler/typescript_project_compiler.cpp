#include "runtime/addon_paths.h"
#include "compiler/typescript_project_compiler.h"
#include "script/typescript_path.h"

#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/classes/dir_access.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/variant/packed_string_array.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

#include <algorithm>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

using namespace godot;

namespace gode {
namespace {

constexpr const char *TYPESCRIPT_COMPILER_BRIDGE_PATH = GODE_ADDON_RES_PATH "runtime/typescript_compiler.js";
constexpr const char *TYPESCRIPT_RUNTIME_PATH = GODE_ADDON_RES_PATH "tsc/lib/typescript.js";
constexpr const char *PROJECT_TYPESCRIPT_CONFIG_PATH = "res://tsconfig.json";
constexpr const char *DEFAULT_TYPESCRIPT_CONFIG_PATH = GODE_ADDON_RES_PATH "config/tsconfig.json";
constexpr const char *GODE_GLOBAL_TYPES_PATH = GODE_ADDON_RES_PATH "types/globals.d.ts";
constexpr const char *GODE_MODULE_TYPES_PATH = GODE_ADDON_RES_PATH "types/godot.d.ts";
constexpr const char *GODE_RUNTIME_BRIDGE_CLASS = "GodeRuntimeBridge";
constexpr uint64_t FNV1A_64_OFFSET_BASIS = 14695981039346656037ULL;
constexpr uint64_t FNV1A_64_PRIME = 1099511628211ULL;

struct TypeScriptProjectCompileCache {
	bool has_result = false;
	uint64_t input_hash = 0;
	int64_t source_count = 0;
	Array inputs;
	Dictionary result;
};

std::mutex &typescript_compile_mutex() {
	static std::mutex mutex;
	return mutex;
}

TypeScriptProjectCompileCache &project_compile_cache() {
	static TypeScriptProjectCompileCache cache;
	return cache;
}

void reset_project_compile_cache() {
	TypeScriptProjectCompileCache &cache = project_compile_cache();
	cache.has_result = false;
	cache.input_hash = 0;
	cache.source_count = 0;
	cache.inputs.clear();
	cache.result = Dictionary();
}

std::string to_utf8_string(const String &value) {
	CharString utf8 = value.utf8();
	return std::string(utf8.get_data(), utf8.length());
}

void update_hash_byte(uint64_t &hash, uint8_t value) {
	hash ^= value;
	hash *= FNV1A_64_PRIME;
}

void update_hash_integer(uint64_t &hash, uint64_t value) {
	for (int i = 0; i < 8; i++) {
		update_hash_byte(hash, static_cast<uint8_t>((value >> (i * 8)) & 0xff));
	}
}

void update_hash_string(uint64_t &hash, const String &value) {
	CharString utf8 = value.utf8();
	const int64_t length = utf8.length();
	update_hash_integer(hash, static_cast<uint64_t>(length));
	const char *data = utf8.get_data();
	for (int64_t i = 0; i < length; i++) {
		update_hash_byte(hash, static_cast<uint8_t>(data[i]));
	}
}

void update_hash_file(uint64_t &hash, const String &path) {
	update_hash_string(hash, path);
	if (!FileAccess::file_exists(path)) {
		update_hash_string(hash, "<missing>");
		return;
	}

	String content = FileAccess::get_file_as_string(path);
	if (FileAccess::get_open_error() != OK) {
		update_hash_string(hash, "<unreadable>");
		return;
	}
	update_hash_string(hash, content);
}

String cache_root() {
	return TYPESCRIPT_BUILD_ROOT;
}

Dictionary make_error_diagnostic(const String &message, const String &file_path = String()) {
	Dictionary diagnostic;
	diagnostic["category"] = "error";
	diagnostic["code"] = 0;
	diagnostic["message"] = message;
	diagnostic["file"] = file_path;
	diagnostic["line"] = 0;
	diagnostic["column"] = 0;
	return diagnostic;
}

bool read_source_file(const String &path, Dictionary &file, Array &diagnostics) {
	String source = FileAccess::get_file_as_string(path);
	if (FileAccess::get_open_error() != OK) {
		diagnostics.append(make_error_diagnostic("Failed to read TypeScript source: " + path, path));
		return false;
	}
	file["path"] = path;
	file["source"] = source;
	return true;
}

Array collect_project_sources(Array &diagnostics) {
	Array sources;
	const StringName bridge_class(GODE_RUNTIME_BRIDGE_CLASS);
	const StringName collect_method("collect_typescript_project_sources");
	ProjectSettings *settings = ProjectSettings::get_singleton();
	if (!settings || !ClassDB::class_has_method(bridge_class, collect_method)) {
		diagnostics.append(make_error_diagnostic("Gode runtime TypeScript source collector is not loaded."));
		return sources;
	}
	Variant value = ClassDB::class_call_static(bridge_class, collect_method, settings->globalize_path("res://"));
	if (value.get_type() != Variant::DICTIONARY) {
		diagnostics.append(make_error_diagnostic("Gode runtime TypeScript source collector returned an invalid result."));
		return sources;
	}
	Dictionary collected = value;
	if (!bool(collected.get("ok", false))) {
		diagnostics.append_array(collected.get("diagnostics", Array()));
		return sources;
	}
	Array paths = collected.get("files", Array());
	for (int64_t i = 0; i < paths.size(); i++) {
		Dictionary file;
		if (read_source_file(paths[i], file, diagnostics)) {
			sources.append(file);
		}
	}
	if (FileAccess::file_exists(GODE_GLOBAL_TYPES_PATH) && !paths.has(String(GODE_GLOBAL_TYPES_PATH))) {
		Dictionary file;
		if (read_source_file(GODE_GLOBAL_TYPES_PATH, file, diagnostics)) {
			sources.append(file);
		}
	}
	return sources;
}

Array sorted_sources_by_path(const Array &sources) {
	std::vector<Dictionary> sorted;
	sorted.reserve(sources.size());
	for (int64_t i = 0; i < sources.size(); i++) {
		Variant value = sources[i];
		if (value.get_type() == Variant::DICTIONARY) {
			sorted.push_back(Dictionary(value));
		}
	}

	std::sort(sorted.begin(), sorted.end(), [](const Dictionary &left, const Dictionary &right) {
		return to_utf8_string(String(left.get("path", String()))) < to_utf8_string(String(right.get("path", String())));
	});

	Array result;
	for (const Dictionary &source : sorted) {
		result.append(source);
	}
	return result;
}

Array read_compile_inputs(const Array &inputs) {
	// Recheck the exact dependencies and resolution probes from the previous compilation.
	Array current;
	for (int64_t i = 0; i < inputs.size(); i++) {
		Dictionary input = Dictionary(inputs[i]).duplicate();
		String path = input["path"];
		const bool directory = bool(input.get("directory", false));
		const bool exists = directory ? DirAccess::dir_exists_absolute(path) : FileAccess::file_exists(path);
		input["exists"] = exists;
		if (input.has("source")) {
			input["source"] = exists ? Variant(FileAccess::get_file_as_string(path)) : Variant();
			if (exists && FileAccess::get_open_error() != OK) {
				input["source"] = "<unreadable>";
			}
		}
		current.append(input);
	}
	return current;
}

uint64_t project_input_hash(const Array &sources, const Array &inputs) {
	uint64_t hash = FNV1A_64_OFFSET_BASIS;
	update_hash_string(hash, "gode-typescript-project-v1");
	update_hash_integer(hash, static_cast<uint64_t>(sources.size()));
	for (int64_t i = 0; i < sources.size(); i++) {
		Dictionary source = sources[i];
		update_hash_string(hash, String(source.get("path", String())));
		update_hash_string(hash, String(source.get("source", String())));
	}

	static const char *signature_file_paths[] = {
		PROJECT_TYPESCRIPT_CONFIG_PATH,
		GODE_MODULE_TYPES_PATH,
		TYPESCRIPT_COMPILER_BRIDGE_PATH,
		"res://package.json",
		"res://package-lock.json",
		"res://npm-shrinkwrap.json",
		"res://pnpm-lock.yaml",
		"res://yarn.lock",
		"res://bun.lock",
		"res://bun.lockb",
		"res://.npmrc",
	};
	for (const char *path : signature_file_paths) {
		update_hash_file(hash, path);
	}
	for (int64_t i = 0; i < inputs.size(); i++) {
		Dictionary input = inputs[i];
		update_hash_string(hash, String(input["path"]));
		update_hash_integer(hash, bool(input.get("directory", false)));
		update_hash_integer(hash, bool(input.get("exists", false)));
		update_hash_integer(hash, input.has("source"));
		if (input.has("source")) {
			Variant source = input["source"];
			update_hash_string(hash, source.get_type() == Variant::STRING ? String(source) : String("<missing>"));
		}
	}
	return hash;
}

Dictionary output_mapping_for_source(const String &source_path) {
	const String path = typescript_output_path(source_path);
	Dictionary output;
	output["source"] = source_path;
	output["path"] = path;
	output["exported_path"] = path;
	return output;
}

bool path_is_under_root(const String &path, const String &root_path) {
	if (typescript_path_has_parent(path) || typescript_path_has_parent(root_path)) {
		return false;
	}
	const String normalized = path.replace("\\", "/").simplify_path();
	const String root = root_path.replace("\\", "/").simplify_path().trim_suffix("/");
	return normalized == root || normalized.begins_with(root + String("/"));
}

bool compile_result_outputs_are_present(const Dictionary &result) {
	if (!bool(result.get("ok", false))) {
		return true;
	}
	// Only output_mapping_for_source populates the private cache. Callers
	// receive deep copies, so only the files on disk can go stale here.
	const Array outputs = result.get("outputs", Array());
	for (const Dictionary &output : outputs) {
		if (!FileAccess::file_exists(output["path"])) return false;
	}
	return true;
}

bool compile_failure_is_cacheable(const Dictionary &compile_result) {
	Array outputs = compile_result.has("outputs") ? Array(compile_result["outputs"]) : Array();
	if (!outputs.is_empty()) {
		return true;
	}

	Array diagnostics = compile_result.has("diagnostics") ? Array(compile_result["diagnostics"]) : Array();
	for (int64_t i = 0; i < diagnostics.size(); i++) {
		Variant diagnostic_value = diagnostics[i];
		if (diagnostic_value.get_type() != Variant::DICTIONARY) {
			continue;
		}
		Dictionary diagnostic = diagnostic_value;
		if (!String(diagnostic.get("file", String())).is_empty()) {
			return true;
		}
		if (int64_t(diagnostic.get("code", 0)) != 0) {
			return true;
		}
	}
	return false;
}

Dictionary duplicate_compile_result(const Dictionary &result) {
	return result.duplicate(true);
}

Dictionary make_result(bool ok, const String &message = String()) {
	Dictionary result;
	result["ok"] = ok;
	result["compiled"] = 0;
	result["outputs"] = Array();
	result["diagnostics"] = Array();
	result["cache_root"] = cache_root();
	result["output_root"] = cache_root();
	result["cached"] = false;
	result["retryable"] = !ok;
	if (!message.is_empty()) {
		Array diagnostics;
		diagnostics.append(make_error_diagnostic(message));
		result["diagnostics"] = diagnostics;
		result["message"] = message;
	}
	return result;
}

void append_error_diagnostic(Dictionary &result, const String &message) {
	Array diagnostics = result.has("diagnostics") ? Array(result["diagnostics"]) : Array();
	diagnostics.append(make_error_diagnostic(message));
	result["diagnostics"] = diagnostics;
	result["message"] = message;
	result["ok"] = false;
}

bool write_text_file(const String &path, const String &content) {
	Error dir_error = DirAccess::make_dir_recursive_absolute(path.get_base_dir());
	if (dir_error != OK) {
		return false;
	}
	Ref<FileAccess> file = FileAccess::open(path, FileAccess::WRITE);
	if (file.is_null()) {
		return false;
	}
	file->store_string(content);
	file->close();
	return true;
}

bool remove_generated_file_if_safe(const String &path) {
	if (path.is_empty()) {
		return true;
	}

	String normalized_path = path.replace("\\", "/");
	if (!path_is_under_root(normalized_path, cache_root())) {
		return false;
	}
	if (!FileAccess::file_exists(normalized_path)) {
		return true;
	}

	Error remove_error = DirAccess::remove_absolute(normalized_path);
	if (remove_error != OK) {
		UtilityFunctions::printerr("[Gode TypeScript] Failed to remove generated output: ", normalized_path);
		return false;
	}
	return true;
}

bool clear_generated_directory_contents(const String &directory_path) {
	if (!path_is_under_root(directory_path, cache_root())) {
		return false;
	}
	if (!DirAccess::dir_exists_absolute(directory_path)) {
		return true;
	}

	PackedStringArray files = DirAccess::get_files_at(directory_path);
	for (int64_t i = 0; i < files.size(); i++) {
		String file_path = directory_path.path_join(files[i]);
		if (!remove_generated_file_if_safe(file_path)) {
			return false;
		}
	}

	PackedStringArray directories = DirAccess::get_directories_at(directory_path);
	for (int64_t i = 0; i < directories.size(); i++) {
		String child_path = directory_path.path_join(directories[i]);
		if (!clear_generated_directory_contents(child_path)) {
			return false;
		}
		Error remove_error = DirAccess::remove_absolute(child_path);
		if (remove_error != OK) {
			UtilityFunctions::printerr("[Gode TypeScript] Failed to remove generated output directory: ", child_path);
			return false;
		}
	}
	return true;
}

bool clear_generated_output_root() {
	return clear_generated_directory_contents(cache_root());
}

bool ensure_project_typescript_config(String *r_error) {
	if (FileAccess::file_exists(PROJECT_TYPESCRIPT_CONFIG_PATH)) {
		return true;
	}

	if (!FileAccess::file_exists(DEFAULT_TYPESCRIPT_CONFIG_PATH)) {
		if (r_error) {
			*r_error = "The packaged default TypeScript config is missing: " + String(DEFAULT_TYPESCRIPT_CONFIG_PATH);
		}
		return false;
	}

	String content = FileAccess::get_file_as_string(DEFAULT_TYPESCRIPT_CONFIG_PATH);
	if (FileAccess::get_open_error() != OK) {
		if (r_error) {
			*r_error = "Failed to read the packaged default TypeScript config: " + String(DEFAULT_TYPESCRIPT_CONFIG_PATH);
		}
		return false;
	}

	Ref<FileAccess> file = FileAccess::open(PROJECT_TYPESCRIPT_CONFIG_PATH, FileAccess::WRITE);
	if (file.is_null()) {
		if (r_error) {
			*r_error = "Project tsconfig.json is missing and Gode could not create " + String(PROJECT_TYPESCRIPT_CONFIG_PATH) + " from " + String(DEFAULT_TYPESCRIPT_CONFIG_PATH);
		}
		return false;
	}

	file->store_string(content);
	file->close();
	UtilityFunctions::print("[Gode TypeScript] Created default project config: ", PROJECT_TYPESCRIPT_CONFIG_PATH);
	return true;
}

Dictionary compile_sources_with_runtime(const Array &sources) {
	const StringName bridge_class(GODE_RUNTIME_BRIDGE_CLASS);
	const StringName compile_method("compile_typescript_project");
	if (!ClassDB::class_exists(bridge_class) || !ClassDB::class_has_method(bridge_class, compile_method)) {
		return make_result(false, "Gode runtime TypeScript compiler bridge is not loaded.");
	}

	Variant result = ClassDB::class_call_static(bridge_class, compile_method, sources);
	if (result.get_type() != Variant::DICTIONARY) {
		return make_result(false, "Gode runtime TypeScript compiler bridge returned an invalid result.");
	}
	return result;
}

Dictionary compile_project_internal(bool force) {
	std::lock_guard<std::mutex> compile_lock(typescript_compile_mutex());

	if (!FileAccess::file_exists(TYPESCRIPT_RUNTIME_PATH)) {
		return make_result(false, "The packaged TypeScript compiler is missing: " + String(TYPESCRIPT_RUNTIME_PATH));
	}

	String config_error;
	if (!ensure_project_typescript_config(&config_error)) {
		return make_result(false, config_error);
	}

	Array source_diagnostics;
	Array sources = collect_project_sources(source_diagnostics);
	Dictionary result = make_result(true);
	if (!source_diagnostics.is_empty()) {
		result["ok"] = false;
		result["message"] = "Failed to read one or more TypeScript project sources.";
		result["diagnostics"] = source_diagnostics;
		return result;
	}
	sources = sorted_sources_by_path(sources);

	TypeScriptProjectCompileCache &cache = project_compile_cache();
	if (!force &&
			cache.has_result &&
			cache.source_count == sources.size() &&
			compile_result_outputs_are_present(cache.result) &&
			cache.input_hash == project_input_hash(sources, read_compile_inputs(cache.inputs))) {
		Dictionary cached_result = duplicate_compile_result(cache.result);
		cached_result["cached"] = true;
		cached_result["compiled"] = 0;
		return cached_result;
	}

	if (!clear_generated_output_root()) {
		return make_result(false, "Failed to clear generated TypeScript output: " + cache_root());
	}

	Dictionary compile_result = compile_sources_with_runtime(sources);
	Array inputs = compile_result.get("inputs", Array());
	const uint64_t compiled_input_hash = project_input_hash(sources, inputs);
	Array diagnostics = compile_result.has("diagnostics") ? Array(compile_result["diagnostics"]) : Array();
	result["diagnostics"] = diagnostics;
	if (!bool(compile_result.get("ok", false))) {
		const bool cacheable_failure = compile_failure_is_cacheable(compile_result);
		result["ok"] = false;
		result["message"] = "TypeScript compilation failed.";
		result["cached"] = false;
		result["retryable"] = !cacheable_failure;
		if (cacheable_failure) {
			cache.has_result = true;
			cache.input_hash = compiled_input_hash;
			cache.source_count = sources.size();
			cache.inputs = inputs;
			cache.result = duplicate_compile_result(result);
		}
		return result;
	}

	Array emitted_outputs = compile_result.has("outputs") ? Array(compile_result["outputs"]) : Array();
	Array actual_outputs;
	int64_t written_count = 0;
	for (int64_t i = 0; i < emitted_outputs.size(); i++) {
		Dictionary emitted = emitted_outputs[i];
		String source_path = emitted["source"];
		if (!is_canonical_resource_path(source_path) || !is_typescript_source_path(source_path)) {
			return make_result(false, "Invalid TypeScript output source: " + source_path);
		}
		Dictionary output = output_mapping_for_source(source_path);
		String output_path = output["path"];
		String code = emitted["code"];
		String source_map = emitted.has("sourceMap") ? String(emitted["sourceMap"]) : String();
		String source_map_path = output_path + ".map";
		if (!write_text_file(output_path, code)) {
			return make_result(false, "Failed to write compiled TypeScript output: " + output_path);
		}
		if (!source_map.is_empty() && !write_text_file(source_map_path, source_map)) {
			return make_result(false, "Failed to write TypeScript source map: " + source_map_path);
		}
		actual_outputs.append(output);
		written_count++;
	}

	result["outputs"] = actual_outputs;
	result["modules"] = compile_result.get("modules", Dictionary());
	result["compiled"] = written_count;
	result["cached"] = false;
	result["retryable"] = false;

	cache.has_result = true;
	cache.input_hash = compiled_input_hash;
	cache.source_count = sources.size();
	cache.inputs = inputs;
	cache.result = duplicate_compile_result(result);
	return result;
}

} // namespace

Dictionary compile_typescript_project(bool p_force) {
	return compile_project_internal(p_force);
}

Dictionary compile_typescript_source(const String &p_source_path, bool p_force) {
	String source_path;
	String path_error;
	if (!normalize_typescript_source_path(p_source_path, source_path, &path_error)) {
		Dictionary result = make_result(false, path_error);
		result["source"] = String();
		result["path"] = String();
		result["exported_path"] = String();
		return result;
	}

	Dictionary result = compile_project_internal(p_force);
	result["source"] = source_path;
	result["path"] = typescript_output_path(source_path);
	result["exported_path"] = result["path"];
	if (bool(result.get("ok", false))) {
		const Array outputs = result["outputs"];
		for (const Dictionary &output : outputs) {
			// C++20 can reverse a mixed Variant/String comparison and select
			// Godot's String vs Nil operator. Compare the two paths as strings.
			const String emitted_source = output["source"];
			if (emitted_source == source_path) return result;
		}
		append_error_diagnostic(result, String("Source was not emitted by the active TypeScript project: ") + source_path);
	}
	return result;
}

String get_typescript_compiled_path(const String &p_source_path) {
	String source_path;
	if (!normalize_typescript_source_path(p_source_path, source_path)) {
		return String();
	}
	return typescript_output_path(source_path);
}

String get_typescript_exported_path(const String &p_source_path) {
	return get_typescript_compiled_path(p_source_path);
}

String get_typescript_cache_root() {
	return cache_root();
}

void clear_typescript_project_compile_cache() {
	std::lock_guard<std::mutex> compile_lock(typescript_compile_mutex());
	reset_project_compile_cache();
}

} // namespace gode
