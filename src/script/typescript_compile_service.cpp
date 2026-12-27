#include "script/typescript_compile_service.h"
#include "script/typescript_path.h"

#if GODE_EDITOR_BINDINGS
#include "runtime/node_runtime.h"
#endif

#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/json.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/packed_string_array.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

using namespace godot;

namespace gode {
namespace {

constexpr const char *GODE_TYPESCRIPT_COMPILER_CLASS = "GodeTypeScriptCompiler";

struct ExportManifest {
	bool valid = false;
	Dictionary paths;
	Dictionary modules;
};

String exported_manifest_path() {
	return String(TYPESCRIPT_BUILD_ROOT).path_join("manifest.json");
}

bool output_string_field_is_valid(const Dictionary &output, const String &field) {
	Variant value = output.get(field, Variant());
	return value.get_type() == Variant::STRING && !String(value).is_empty();
}

bool manifest_resource_path(const Variant &value) {
	return value.get_type() == Variant::STRING && is_canonical_resource_path(value);
}

ExportManifest read_exported_manifest() {
	const String content = FileAccess::get_file_as_string(exported_manifest_path());
	if (FileAccess::get_open_error() != OK) return {};
	const Variant parsed = JSON::parse_string(content);
	if (parsed.get_type() != Variant::DICTIONARY) return {};

	const Dictionary manifest = parsed;
	const Variant outputs_value = manifest.get("outputs", Variant());
	const Variant modules_value = manifest.get("modules", Variant());
	if (outputs_value.get_type() != Variant::ARRAY || modules_value.get_type() != Variant::DICTIONARY) return {};

	Dictionary paths;
	const Array outputs = outputs_value;
	for (const Variant &value : outputs) {
		if (value.get_type() != Variant::DICTIONARY) return {};
		const Dictionary output = value;
		if (!output_string_field_is_valid(output, "source") || !output_string_field_is_valid(output, "exported_path")) return {};
		const String source = output["source"];
		const String target = output["exported_path"];
		if (!is_canonical_resource_path(source) || !is_typescript_source_path(source) ||
				paths.has(source) || target != typescript_output_path(source)) return {};
		paths[source] = target;
	}

	// Imports may point at declarations. Script parents must have executable output.
	const Dictionary modules = modules_value;
	for (const Variant &source : modules.keys()) {
		if (!manifest_resource_path(source) || modules[source].get_type() != Variant::DICTIONARY) return {};
		const Dictionary module = modules[source];
		if (module.has("nativeBase") && !output_string_field_is_valid(module, "nativeBase")) return {};
		if (module.has("globalBase") && !output_string_field_is_valid(module, "globalBase")) return {};
		if (module.has("base") && (!paths.has(module["base"]) || module["base"] == source)) return {};
		if (!module.has("imports")) continue;
		if (module["imports"].get_type() != Variant::DICTIONARY) return {};
		const Dictionary imports = module["imports"];
		for (const Variant &target : imports.values()) {
			if (!manifest_resource_path(target)) return {};
		}
	}
	return { true, paths, modules };
}

const ExportManifest &exported_manifest() {
	// A running export has one immutable set of scripts, shared by all loaders.
	static const ExportManifest manifest = read_exported_manifest();
	return manifest;
}

void print_diagnostics(const Array &diagnostics) {
	for (int64_t i = 0; i < diagnostics.size(); i++) {
		Variant diagnostic_value = diagnostics[i];
		if (diagnostic_value.get_type() != Variant::DICTIONARY) {
			continue;
		}
		Dictionary diagnostic = diagnostic_value;
		String message = diagnostic.has("message") ? String(diagnostic["message"]) : String();
		String file = diagnostic.has("file") ? String(diagnostic["file"]) : String();
		int64_t line = diagnostic.has("line") ? int64_t(diagnostic["line"]) : 0;
		int64_t column = diagnostic.has("column") ? int64_t(diagnostic["column"]) : 0;
		if (!file.is_empty()) {
			UtilityFunctions::printerr("[Gode TypeScript] ", file, ":", line, ":", column, " ", message);
		} else if (!message.is_empty()) {
			UtilityFunctions::printerr("[Gode TypeScript] ", message);
		}
	}
}

Dictionary make_error_result(const String &message) {
	Dictionary diagnostic;
	diagnostic["category"] = "error";
	diagnostic["code"] = 0;
	diagnostic["message"] = message;
	diagnostic["file"] = String();
	diagnostic["line"] = 0;
	diagnostic["column"] = 0;

	Array diagnostics;
	diagnostics.append(diagnostic);

	Dictionary result;
	result["ok"] = false;
	result["compiled"] = 0;
	result["outputs"] = Array();
	result["diagnostics"] = diagnostics;
	result["cached"] = false;
	result["retryable"] = true;
	result["message"] = message;
	return result;
}

Dictionary compile_with_editor_service(const String &source_path) {
	const StringName compiler_class(GODE_TYPESCRIPT_COMPILER_CLASS);
	const StringName compile_method("compile_script");
	if (!ClassDB::class_exists(compiler_class) || !ClassDB::class_has_method(compiler_class, compile_method)) {
		return make_error_result("Gode editor TypeScript compiler service is not loaded.");
	}

	Variant result = ClassDB::class_call_static(compiler_class, compile_method, source_path, false);
	if (result.get_type() != Variant::DICTIONARY) {
		return make_error_result("Gode editor TypeScript compiler service returned an invalid result.");
	}
	return result;
}

bool ensure_from_export_manifest(const String &source_path, String *r_compiled_path, bool *r_retryable_failure, Dictionary *r_modules) {
	const ExportManifest &manifest = exported_manifest();
	if (!manifest.valid) {
		UtilityFunctions::printerr("[Gode TypeScript] Exported TypeScript manifest is missing or invalid: ", exported_manifest_path());
		if (r_retryable_failure) {
			*r_retryable_failure = false;
		}
		return false;
	}

	if (!manifest.paths.has(source_path)) {
		UtilityFunctions::printerr("[Gode TypeScript] Source was not included in the exported TypeScript manifest: ", source_path);
		if (r_retryable_failure) {
			*r_retryable_failure = false;
		}
		return false;
	}

	const String exported_path = manifest.paths[source_path];
	if (!FileAccess::file_exists(exported_path)) {
		UtilityFunctions::printerr("[Gode TypeScript] Exported TypeScript output is missing: ", exported_path);
		if (r_retryable_failure) {
			*r_retryable_failure = false;
		}
		return false;
	}

	if (r_compiled_path) {
		*r_compiled_path = exported_path;
	}
	if (r_modules) *r_modules = manifest.modules;
	if (r_retryable_failure) {
		*r_retryable_failure = false;
	}
	return true;
}

bool ensure_from_editor_compiler(const String &source_path, String *r_compiled_path, bool *r_retryable_failure, Dictionary *r_modules) {
	Dictionary result = compile_with_editor_service(source_path);
	if (!bool(result.get("ok", false))) {
		if (!bool(result.get("cached", false))) {
			Array diagnostics = result.has("diagnostics") ? Array(result["diagnostics"]) : Array();
			print_diagnostics(diagnostics);
		}
		if (r_retryable_failure) {
			*r_retryable_failure = bool(result.get("retryable", true));
		}
		return false;
	}

	// compile_script already checked that this source was emitted.
	const String compiled_source = result.get("source", String());
	const String compiled_path = result.get("path", String());
	if (compiled_source != source_path || compiled_path != typescript_output_path(source_path)) {
		UtilityFunctions::printerr("[Gode TypeScript] Invalid compiler output for ", source_path);
		if (r_retryable_failure) *r_retryable_failure = false;
		return false;
	}
	if (!FileAccess::file_exists(compiled_path)) {
		UtilityFunctions::printerr("[Gode TypeScript] Compiled output was not generated: ", compiled_path);
		if (r_retryable_failure) {
			*r_retryable_failure = true;
		}
		return false;
	}

	if (r_compiled_path) {
		*r_compiled_path = compiled_path;
	}
	if (r_modules) *r_modules = result.get("modules", Dictionary());
	if (r_retryable_failure) {
		*r_retryable_failure = false;
	}
	return true;
}

bool is_export_runtime_process() {
	Engine *engine = Engine::get_singleton();
	if (engine && engine->is_editor_hint()) {
		return false;
	}

	OS *os = OS::get_singleton();
	return !os || !os->has_feature("editor");
}

Dictionary inspect_source(const String &path, const Array *specifiers) {
#if GODE_EDITOR_BINDINGS
	if (!is_export_runtime_process()) {
		// Godot scans dependencies and global class names before compiling scripts.
		Dictionary request;
		request["source"] = path;
		if (specifiers) request["specifiers"] = *specifiers;
		return NodeRuntime::inspect_typescript_source(request);
	}
#endif
	const ExportManifest &manifest = exported_manifest();
	if (!manifest.valid) return Dictionary();
	return manifest.modules.get(path, Dictionary());
}

} // namespace

String typescript_module_file(const String &p_source_path) {
	return ProjectSettings::get_singleton()->globalize_path(typescript_output_path(normalize_project_path(p_source_path)));
}

Dictionary typescript_source_imports(const String &p_source_path, const Array &p_specifiers) {
	if (p_specifiers.is_empty()) return Dictionary();
	const Dictionary info = inspect_source(p_source_path, &p_specifiers);
	return info.get("imports", Dictionary());
}

String typescript_global_base(const String &p_source_path) {
	const Dictionary info = inspect_source(p_source_path, nullptr);
	return info.get("globalBase", info.get("nativeBase", String()));
}

bool ensure_typescript_script_compiled(const String &p_source_path, String *r_compiled_path, bool *r_retryable_failure, Dictionary *r_modules) {
	if (r_retryable_failure) {
		*r_retryable_failure = true;
	}

	String source_path;
	String path_error;
	if (!normalize_typescript_source_path(p_source_path, source_path, &path_error)) {
		UtilityFunctions::printerr("[Gode TypeScript] ", path_error);
		if (r_retryable_failure) {
			*r_retryable_failure = false;
		}
		return false;
	}

	if (is_export_runtime_process()) {
		return ensure_from_export_manifest(source_path, r_compiled_path, r_retryable_failure, r_modules);
	}

	return ensure_from_editor_compiler(source_path, r_compiled_path, r_retryable_failure, r_modules);
}

} // namespace gode
