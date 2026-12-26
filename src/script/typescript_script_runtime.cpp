#include "runtime/node_runtime.h"
#include "runtime/napi_error_utils.h"
#include "runtime/value_convert.h"
#include "script/script_instance.h"
#include "script/script_instance_info.h"
#include "script/typescript_compile_service.h"
#include "script/typescript_language.h"
#include "script/typescript_script.h"
#include <v8-isolate.h>
#include <v8-locker.h>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/resource_loader.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/core/gdextension_interface_loader.hpp>
#include <godot_cpp/core/memory.hpp>
#include <godot_cpp/templates/hash_set.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/utility_functions.hpp>
#include <algorithm>
#include <functional>
#include <exception>
#include <vector>

using namespace godot;
using namespace gode;

namespace {

HashSet<TypeScriptScript *> live_scripts;

Dictionary method_info_to_dictionary(const MethodInfo &p_method) {
	Dictionary method = p_method;
	return method;
}

void set_call_error(GDExtensionCallError &r_error, GDExtensionCallErrorType p_error, int32_t p_argument = 0, int32_t p_expected = 0) {
	r_error.error = p_error;
	r_error.argument = p_argument;
	r_error.expected = p_expected;
}

} // namespace

void TypeScriptScript::_bind_methods() {
	ClassDB::bind_method(D_METHOD("has_static_method", "method"), &TypeScriptScript::has_static_method);
	ClassDB::bind_method(D_METHOD("get_static_method_argument_count", "method"), &TypeScriptScript::get_static_method_argument_count);
	ClassDB::bind_vararg_method(
			METHOD_FLAGS_DEFAULT,
			"call_static",
			&TypeScriptScript::call_static,
			MethodInfo(Variant::NIL, "call_static", PropertyInfo(Variant::STRING_NAME, "method")));
}

TypeScriptScript::TypeScriptScript() {
	live_scripts.insert(this);
}

TypeScriptScript::~TypeScriptScript() {
	live_scripts.erase(this);
	release_runtime_state();
}

void TypeScriptScript::release_all_runtime_state() {
	std::vector<TypeScriptScript *> scripts;
	scripts.reserve(live_scripts.size());
	for (TypeScriptScript *script : live_scripts) {
		scripts.push_back(script);
	}

	for (TypeScriptScript *script : scripts) {
		if (script) {
			script->release_runtime_state();
		}
	}
}

void TypeScriptScript::cache_constructed_class(const Napi::Function &p_class) {
	if (default_class.IsEmpty()) {
		default_class = Napi::Persistent(p_class);
	}
}

void TypeScriptScript::release_runtime_state() {
	std::vector<ScriptInstance *> active_instances;
	active_instances.reserve(instances.size());
	for (ScriptInstance *instance : instances) {
		active_instances.push_back(instance);
	}
	for (ScriptInstance *instance : active_instances) {
		if (instance) {
			instance->release_runtime_state();
		}
	}

	if (default_class.IsEmpty()) {
		return;
	}
	if (!NodeRuntime::is_running()) {
		default_class.SuppressDestruct();
		return;
	}

	v8::Locker locker(NodeRuntime::isolate);
	v8::Isolate::Scope isolate_scope(NodeRuntime::isolate);
	default_class.Reset();
}

bool TypeScriptScript::has_static_method(const StringName &p_method) const {
	return _has_static_method(p_method);
}

int32_t TypeScriptScript::get_static_method_argument_count(const StringName &p_method) const {
	compile();
	const MethodInfo *method = static_methods.getptr(p_method);
	return method ? method->arguments.size() : -1;
}

Variant TypeScriptScript::call_static(const Variant **p_args, GDExtensionInt p_argcount, GDExtensionCallError &r_error) {
	if (p_argcount < 1 || p_args == nullptr || p_args[0] == nullptr) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_TOO_FEW_ARGUMENTS, 0, 1);
		return Variant();
	}

	const Variant &method_arg = *p_args[0];
	if (method_arg.get_type() != Variant::STRING_NAME && method_arg.get_type() != Variant::STRING) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_ARGUMENT, 0, static_cast<int32_t>(Variant::STRING_NAME));
		return Variant();
	}

	const StringName method = method_arg.get_type() == Variant::STRING_NAME ? StringName(method_arg) : StringName(String(method_arg));
	return call_static_method(method, p_args + 1, static_cast<int32_t>(p_argcount - 1), r_error);
}

Variant TypeScriptScript::call_static_method(const StringName &p_method, const Variant **p_args, int32_t p_argcount, GDExtensionCallError &r_error) const {
	if (p_argcount < 0 || (p_argcount > 0 && p_args == nullptr)) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_ARGUMENT);
		return Variant();
	}

	if (!compile() || !static_methods.has(p_method)) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
		return Variant();
	}

	if (!ensure_default_class_loaded() || !NodeRuntime::is_running()) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INSTANCE_IS_NULL);
		return Variant();
	}

	v8::Locker locker(NodeRuntime::isolate);
	v8::Isolate::Scope isolate_scope(NodeRuntime::isolate);
	v8::HandleScope handle_scope(NodeRuntime::isolate);
	v8::Context::Scope context_scope(NodeRuntime::node_context.Get(NodeRuntime::isolate));

	Napi::Function default_class = get_cached_default_class();
	if (default_class.IsEmpty() || default_class.IsUndefined() || default_class.IsNull()) {
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INSTANCE_IS_NULL);
		return Variant();
	}

	Napi::Env env = default_class.Env();
	Napi::Object class_object = default_class.As<Napi::Object>();
	std::string method_name = String(p_method).utf8().get_data();
	std::string context = "JS static method " + method_name;

	try {
		if (!class_object.HasOwnProperty(method_name)) {
			set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
			return Variant();
		}

		Napi::Value method_value = class_object.Get(method_name);
		if (log_and_clear_pending_js_exception(env, context + " lookup")) {
			set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
			return Variant();
		}
		if (!method_value.IsFunction()) {
			set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
			return Variant();
		}

		Napi::Function method = method_value.As<Napi::Function>();
		std::vector<napi_value> args;
		args.reserve(p_argcount);
		for (int32_t i = 0; i < p_argcount; ++i) {
			if (p_args[i] == nullptr) {
				set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_ARGUMENT, i, 0);
				return Variant();
			}
			Napi::Value js_value = godot_to_napi(env, *p_args[i]);
			if (log_and_clear_pending_js_exception(env, context + " argument conversion")) {
				set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_ARGUMENT, i, 0);
				return Variant();
			}
			args.push_back(js_value);
		}

		Napi::Value result = method.Call(class_object, args);
		if (log_and_clear_pending_js_exception(env, context + " call")) {
			set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
			return Variant();
		}
		if (result.IsPromise()) {
			attach_promise_rejection_handler(result, context);
			set_call_error(r_error, GDEXTENSION_CALL_OK);
			return Variant();
		}

		Variant converted = napi_to_godot(result);
		if (log_and_clear_pending_js_exception(env, context + " return conversion")) {
			set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
			return Variant();
		}

		set_call_error(r_error, GDEXTENSION_CALL_OK);
		return converted;
	} catch (const Napi::Error &e) {
		log_js_error("JS exception in static method " + method_name, js_error_to_string(e));
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
		return Variant();
	} catch (const std::exception &e) {
		UtilityFunctions::printerr("Native exception in JS static method ", method_name.c_str(), ": ", e.what());
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
		return Variant();
	} catch (...) {
		UtilityFunctions::printerr("Unknown exception in JS static method ", method_name.c_str());
		set_call_error(r_error, GDEXTENSION_CALL_ERROR_INVALID_METHOD);
		return Variant();
	}
}

bool TypeScriptScript::_editor_can_reload_from_file() {
	return true;
}

void TypeScriptScript::_placeholder_erased(void *p_placeholder) {
	placeholder_instances.erase(static_cast<ScriptInstance *>(p_placeholder));
}

bool TypeScriptScript::_can_instantiate() const {
	return compile();
}

Ref<Script> TypeScriptScript::_get_base_script() const {
	compile();
	if (base_script_path.is_empty() || base_script_path == get_path()) {
		return Ref<Script>();
	}
	Ref<Resource> resource = ResourceLoader::get_singleton()->load(base_script_path);
	if (resource.is_null()) {
		return Ref<Script>();
	}
	return Ref<Script>(resource);
}

StringName TypeScriptScript::_get_global_name() const {
	compile();
	return global_class_name;
}

bool TypeScriptScript::_inherits_script(const Ref<Script> &p_script) const {
	compile();
	Ref<TypeScriptScript> base_script = Ref(p_script);
	if (base_script.is_valid() && base_script->class_name == base_class_name) {
		return true;
	}
	Ref<Script> direct_base = _get_base_script();
	if (direct_base.is_valid()) {
		if (direct_base == p_script) {
			return true;
		}
		Ref<TypeScriptScript> direct_base_ts = direct_base;
		if (direct_base_ts.is_valid() && direct_base_ts->_inherits_script(p_script)) {
			return true;
		}
	}
	return false;
}

StringName TypeScriptScript::_get_instance_base_type() const {
	compile();
	return base_class_name;
}

void *TypeScriptScript::_instance_create(Object *p_for_object) const {
	if (!p_for_object || !compile()) {
		return nullptr;
	}

	Ref<TypeScriptScript> self(const_cast<TypeScriptScript *>(this));
	ScriptInstance *instance = memnew(ScriptInstance(self, p_for_object, false));
	if (!instance->is_runtime_instance_valid()) {
		memdelete(instance);
		return nullptr;
	}

	void *gd_instance = gdextension_interface::script_instance_create3(&script_instance_info, instance);
	if (!gd_instance) {
		memdelete(instance);
		return nullptr;
	}

	instances.insert(instance);
	instance_objects.insert(p_for_object);
	return gd_instance;
}

void *TypeScriptScript::_placeholder_instance_create(Object *p_for_object) const {
	Ref<TypeScriptScript> self(const_cast<TypeScriptScript *>(this));
	ScriptInstance *instance = memnew(ScriptInstance(self, p_for_object, true));
	placeholder_instances.insert(instance);
	return gdextension_interface::script_instance_create3(&script_instance_info, instance);
}

bool TypeScriptScript::_instance_has(Object *p_object) const {
	return instance_objects.has(p_object);
}

bool TypeScriptScript::_has_source_code() const {
	return !source_code.is_empty();
}

String TypeScriptScript::_get_source_code() const {
	return source_code;
}

Error TypeScriptScript::reload_source_code(const String &p_code, bool p_keep_state, bool p_force_dirty) {
	const String previous_code = source_code;
	const bool initial_load = !source_code_loaded;
	const bool source_changed = !source_code_loaded || source_code != p_code;
	source_code_loaded = true;
	if (source_changed) {
		source_code = p_code;
	}
	if (source_changed || p_force_dirty) {
		is_dirty = true;
	}
	if (!source_changed && !p_force_dirty && !is_dirty) {
		return is_valid ? Error::OK : Error::ERR_INVALID_PARAMETER;
	}
	// A loader-created script does not have an owning Ref until _load returns.
	if (initial_load && instances.is_empty() && placeholder_instances.is_empty()) {
		return compile() ? Error::OK : Error::ERR_INVALID_PARAMETER;
	}
	const Error result = _reload(p_keep_state);
	if (result != OK) {
		source_code = previous_code;
		is_dirty = false;
	}
	return result;
}

void TypeScriptScript::_set_source_code(const String &p_code) {
	reload_source_code(p_code, true);
}

// Capture the entire batch before a constructor or inspector callback can
// create a derived instance, free an owner or request another script's metadata.
struct TypeScriptScript::ReloadState {
	Vector<PropertyInfo> properties;
	HashMap<StringName, StringName> schemas;
	std::vector<ObjectID> owners;
	bool notify = false;
	HashMap<ObjectID, ScriptInstance *> original;
	HashMap<ObjectID, HashMap<StringName, Variant>> storage;

	ScriptInstance *resolve(ObjectID id) const {
		Object *owner = ObjectDB::get_instance(id);
		if (!owner) return nullptr;
		auto *instance = static_cast<ScriptInstance *>(gdextension_interface::object_get_script_instance(
				owner->_owner, TypeScriptLanguage::get_singleton()->_owner));
		return instance == original[id] ? instance : nullptr;
	}

	explicit ReloadState(const TypeScriptScript &p_script) :
			properties(p_script.property_list), schemas(p_script.interface_array_schemas) {
		owners.reserve(p_script.instances.size() + p_script.placeholder_instances.size());
		for (ScriptInstance *instance : p_script.instances) {
			ObjectID id(instance->get_owner()->get_instance_id());
			owners.push_back(id);
			original[id] = instance;
			storage[id] = instance->placeholder ? instance->placeholder_properties : instance->property_storage;
		}
		for (ScriptInstance *instance : p_script.placeholder_instances) {
			ObjectID id(instance->get_owner()->get_instance_id());
			owners.push_back(id);
			original[id] = instance;
			storage[id] = instance->placeholder ? instance->placeholder_properties : instance->property_storage;
		}
	}
};

namespace {

// Never hold the V8 lock across calls to the project compiler.
template <typename F>
bool with_reload_runtime(F callback) {
	if (!NodeRuntime::is_running() || !NodeRuntime::napi_environment) return false;
	v8::Locker locker(NodeRuntime::isolate);
	v8::Isolate::Scope isolate_scope(NodeRuntime::isolate);
	Napi::Env env(NodeRuntime::napi_environment);
	Napi::HandleScope scope(env);
	v8::Context::Scope context_scope(NodeRuntime::node_context.Get(NodeRuntime::isolate));
	try {
		callback(env, env.Global().Get("__gode_reload").As<Napi::Object>());
		return !log_and_clear_pending_js_exception(env, "JS reload");
	} catch (const Napi::Error &error) {
		log_js_error("JS reload", js_error_to_string(error));
		return false;
	}
}

} // namespace

Error TypeScriptScript::_reload(bool p_keep_state) {
	return reload_batch(Array::make(this), p_keep_state, !is_dirty);
}

Error TypeScriptScript::reload_batch(const Array &p_scripts, bool p_keep_state, bool p_from_disk) {
	HashSet<TypeScriptScript *> roots;
	for (int64_t i = 0; i < p_scripts.size(); ++i) {
		Ref<TypeScriptScript> script = p_scripts[i];
		if (script.is_null() || roots.has(script.ptr())) continue;
		roots.insert(script.ptr());
	}
	if (roots.is_empty()) return OK;

	// Refresh the compiler output before comparing linked and candidate graphs.
	bool compiled = false;
	for (TypeScriptScript *root : roots) {
		if (ensure_typescript_script_compiled(root->get_path())) {
			compiled = true;
			break;
		}
	}
	if (!compiled) return Error::ERR_INVALID_PARAMETER;
	if (!NodeRuntime::is_running()) NodeRuntime::init_once();

	// Validate both the currently loaded chain and the one produced by preflight.
	auto inheritance_depth = [](TypeScriptScript *script) {
		HashSet<TypeScriptScript *> seen;
		for (auto *base = script; base; base = base->imported_base.ptr()) {
			if (seen.has(base)) return 0;
			seen.insert(base);
		}
		return static_cast<int>(seen.size());
	};
	struct Pending {
		Ref<TypeScriptScript> script;
		int depth;
		ReloadState previous;
		String candidate;
		bool requested;
	};
	std::vector<Pending> batch;
	for (TypeScriptScript *script : live_scripts) {
		if (script->get_path().is_empty() || !script->source_code_loaded) continue;
		const int depth = inheritance_depth(script);
		if (!depth) return Error::ERR_CYCLIC_LINK;
		String code = script->source_code;
		if (p_from_disk || !roots.has(script)) {
			String disk = FileAccess::get_file_as_string(script->get_path());
			if (FileAccess::get_open_error() == OK) code = disk;
		}
		batch.push_back({ Ref<TypeScriptScript>(script), depth, ReloadState(*script), code, roots.has(script) });
	}
	std::stable_sort(batch.begin(), batch.end(), [](const Pending &a, const Pending &b) {
		return a.depth < b.depth;
	});

	std::vector<std::vector<uint32_t>> groups;
	if (!with_reload_runtime([&](Napi::Env env, Napi::Object runtime) {
		Napi::Array entries = Napi::Array::New(env, batch.size());
		for (uint32_t i = 0; i < batch.size(); ++i) {
			auto &p = batch[i];
			auto entry = Napi::Object::New(env);
			entry.Set("file", typescript_module_file(p.script->get_path()).utf8().get_data());
			entry.Set("root", p.requested);
			entry.Set("dirty", p.script->is_dirty || p.candidate != p.script->source_code);
			if (p.script->imported_base.is_valid()) {
				entry.Set("base", typescript_module_file(p.script->imported_base->get_path()).utf8().get_data());
			}
			entries.Set(i, entry);
		}
		auto planned = runtime.Get("plan").As<Napi::Function>().Call({ entries }).As<Napi::Array>();
		for (uint32_t i = 0; i < planned.Length(); ++i) {
			auto indices = planned.Get(i).As<Napi::Array>();
			groups.emplace_back();
			for (uint32_t j = 0; j < indices.Length(); ++j)
				groups.back().push_back(indices.Get(j).As<Napi::Number>().Uint32Value());
			std::sort(groups.back().begin(), groups.back().end());
		}
	})) return FAILED;

	Error result = OK;
	for (uint32_t g = 0; g < groups.size(); ++g) {
		auto &members = groups[g];
		bool started = false;
		if (!with_reload_runtime([&](Napi::Env env, Napi::Object runtime) {
			started = runtime.Get("begin").As<Napi::Function>().Call({ Napi::Number::New(env, g) }).ToBoolean();
		})) return FAILED;
		if (!started) {
			result = FAILED;
			continue;
		}

		std::vector<std::function<void()>> restore;
		auto save = [&](auto &field) {
			restore.emplace_back([&field, previous = field]() { field = previous; });
		};
		std::vector<Napi::FunctionReference> previous_classes(batch.size());
		for (auto i : members) {
			auto &s = *batch[i].script.ptr();
			previous_classes[i] = std::move(s.default_class);
			save(s.source_code);
			save(s.is_valid);
			save(s.is_tool_script);
			save(s.global_class_name);
			save(s.class_name);
			save(s.base_class_name);
			save(s.base_script_path);
			save(s.imported_base);
			save(s.methods);
			save(s.static_methods);
			save(s.rpc_configs);
			save(s.signals);
			save(s.properties);
			save(s.property_list);
			save(s.interface_array_schemas);
			save(s.property_defaults);
			save(s.constants);
			save(s.member_lines);
			s.source_code = batch[i].candidate;
			s.is_dirty = true;
		}
		bool ok = true;
		for (auto i : members) {
			auto &s = *batch[i].script.ptr();
			if (!s.compile() || ((!s.instances.is_empty() || !previous_classes[i].IsEmpty()) && !s.ensure_default_class_loaded())) {
				ok = false;
				break;
			}
			if (!s.instances.is_empty() && !previous_classes[i].IsEmpty() &&
					!with_reload_runtime([&](Napi::Env, Napi::Object runtime) {
						runtime.Get("check").As<Napi::Function>().Call({ previous_classes[i].Value(), s.get_cached_default_class() });
					})) {
				ok = false;
				break;
			}
		}
		// The candidate may have changed its base since the initial snapshot.
		if (ok) {
			for (auto i : members) {
				batch[i].depth = inheritance_depth(batch[i].script.ptr());
				if (!batch[i].depth) {
					ok = false;
					break;
				}
			}
			std::stable_sort(members.begin(), members.end(), [&](uint32_t a, uint32_t b) {
				return batch[a].depth < batch[b].depth;
			});
		}
		bool captured = false;
		if (ok) {
			// A constructor can modify another instance before its turn.
			ok = captured = with_reload_runtime([&](Napi::Env env, Napi::Object runtime) {
				auto snapshot = runtime.Get("snapshot").As<Napi::Function>();
				for (auto i : members) {
					auto &state = batch[i].previous;
					for (ObjectID id : state.owners) {
						auto *instance = state.resolve(id);
						if (instance && !instance->placeholder) {
							snapshot.Call({ instance->js_instance.Value(), Napi::BigInt::New(env, uint64_t(id)) });
						}
					}
				}
			});
		}
		if (ok) {
			for (auto i : members) {
				auto &pending = batch[i];
				if (pending.script->reload_instances(pending.previous, p_keep_state) != OK) {
					ok = false;
					break;
				}
			}
		}
		if (!ok) {
			bool complete = true;
			if (captured) {
				bool restored = with_reload_runtime([&](Napi::Env env, Napi::Object runtime) {
					auto rollback = runtime.Get("restore").As<Napi::Function>();
					for (auto it = members.rbegin(); it != members.rend(); ++it) {
						auto &state = batch[*it].previous;
						for (auto owner = state.owners.rbegin(); owner != state.owners.rend(); ++owner) {
							auto *instance = state.resolve(*owner);
							if (!instance) {
								complete = false;
							} else if (instance->placeholder) {
								instance->placeholder_properties = state.storage[*owner];
							} else {
								instance->property_storage = state.storage[*owner];
								if (!rollback.Call({ instance->js_instance.Value(), Napi::BigInt::New(env, uint64_t(*owner)) }).ToBoolean()) complete = false;
							}
						}
					}
				});
				complete &= restored;
			}
			UtilityFunctions::printerr("[Gode reload] ", batch[members.front()].script->get_path(),
					captured ? " constructor failed" : " preflight failed",
					complete ? ", previous version retained" : ", recovery incomplete, restart required");
			for (auto &undo : restore) undo();
			result = FAILED;
		}
		if (!with_reload_runtime([&](Napi::Env env, Napi::Object runtime) {
			for (auto i : members) {
				auto &s = *batch[i].script.ptr();
				if (!ok) {
					s.default_class = std::move(previous_classes[i]);
					s.is_dirty = false;
				}
				previous_classes[i].Reset();
			}
			runtime.Get("finish").As<Napi::Function>().Call({ Napi::Boolean::New(env, ok) });
		})) return FAILED;
		if (!ok) {
			for (auto i : members) batch[i].previous.notify = false;
		}
	}
	// Inspector callbacks can request a new batch. Publish after the last group.
	for (auto &pending : batch) {
		auto &state = pending.previous;
		if (!state.notify) continue;
		for (ObjectID id : state.owners) {
			if (state.resolve(id)) {
				Object *current = ObjectDB::get_instance(id);
				current->notify_property_list_changed();
			}
		}
	}
	return result;
}

Error TypeScriptScript::reload_instances(ReloadState &p_previous, bool p_keep_state) {
	const auto &old_list = p_previous.properties;
	const auto &old_schemas = p_previous.schemas;
	if (!compile()) {
		return Error::ERR_INVALID_PARAMETER;
	}

	// Compare the declarations, not coerced JS values. A hint such as a slider
	// range may change without changing the type of a stored value.
	HashSet<StringName> keep;
	bool changed = old_list.size() != property_list.size();
	for (int64_t i = 0; i < old_list.size(); ++i) {
		const PropertyInfo &old = old_list[i];
		if (!changed) {
			const PropertyInfo &now = property_list[i];
			changed = old.name != now.name || old.type != now.type || old.usage != now.usage ||
					old.class_name != now.class_name || old.hint != now.hint || old.hint_string != now.hint_string;
		}
		if (!p_keep_state || (old.usage & (PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP))) {
			continue;
		}
		const PropertyInfo *now = properties.getptr(old.name);
		if (!now || old.type != now->type || old.class_name != now->class_name) {
			continue;
		}
		if ((old.type == Variant::ARRAY || old.type == Variant::DICTIONARY) &&
				(old.hint != now->hint || old.hint_string != now->hint_string ||
						old_schemas.has(old.name) != interface_array_schemas.has(old.name) ||
						(old_schemas.has(old.name) && old_schemas[old.name] != interface_array_schemas[old.name]))) {
			continue;
		}
		keep.insert(old.name);
	}

	p_previous.notify = changed;
	for (ObjectID owner_id : p_previous.owners) {
		ScriptInstance *instance = p_previous.resolve(owner_id);
		if (!instance || (!instances.has(instance) && !placeholder_instances.has(instance))) continue;
		if (!instance->reload(keep, p_keep_state)) {
			UtilityFunctions::printerr("[Gode reload] ", get_path(), " instance ", uint64_t(owner_id), " failed during construction");
			return FAILED;
		}
	}

	return Error::OK;
}

StringName TypeScriptScript::_get_doc_class_name() const {
	return StringName();
}

TypedArray<Dictionary> TypeScriptScript::_get_documentation() const {
	TypedArray<Dictionary> docs;
	return docs;
}

String TypeScriptScript::_get_class_icon_path() const {
	return String();
}

bool TypeScriptScript::_has_method(const StringName &p_method) const {
	compile();
	return methods.has(p_method);
}

bool TypeScriptScript::_has_static_method(const StringName &p_method) const {
	compile();
	return static_methods.has(p_method);
}

Variant TypeScriptScript::_get_script_method_argument_count(const StringName &p_method) const {
	compile();
	if (methods.has(p_method)) {
		return methods[p_method].arguments.size();
	}
	if (static_methods.has(p_method)) {
		return static_methods[p_method].arguments.size();
	}
	return Variant();
}

Dictionary TypeScriptScript::_get_method_info(const StringName &p_method) const {
	compile();
	if (methods.has(p_method)) {
		return method_info_to_dictionary(methods[p_method]);
	}
	if (static_methods.has(p_method)) {
		return method_info_to_dictionary(static_methods[p_method]);
	}
	return Dictionary();
}

bool TypeScriptScript::_is_tool() const {
	compile();
	return is_tool_script;
}

bool TypeScriptScript::_is_valid() const {
	return compile();
}

bool TypeScriptScript::_is_abstract() const {
	compile();
	return false;
}

ScriptLanguage *TypeScriptScript::get_script_language() const {
	return TypeScriptLanguage::get_singleton();
}

StringName TypeScriptScript::get_global_name() const {
	compile();
	return global_class_name;
}

bool TypeScriptScript::_has_script_signal(const StringName &p_signal) const {
	compile();
	return signals.has(p_signal);
}

TypedArray<Dictionary> TypeScriptScript::_get_script_signal_list() const {
	compile();
	TypedArray<Dictionary> list;
	for (const KeyValue<StringName, MethodInfo> &E : signals) {
		Dictionary d;
		d["name"] = String(E.key);
		Array args;
		for (const PropertyInfo &arg : E.value.arguments) {
			Dictionary ad;
			ad["name"] = String(arg.name);
			ad["type"] = (int)arg.type;
			ad["class_name"] = String(arg.class_name);
			ad["hint"] = (int)arg.hint;
			ad["hint_string"] = arg.hint_string;
			ad["usage"] = (int)arg.usage;
			args.push_back(ad);
		}
		d["args"] = args;
		list.push_back(d);
	}
	return list;
}

bool TypeScriptScript::_has_property_default_value(const StringName &p_property) const {
	compile();
	return property_defaults.has(p_property);
}

Variant TypeScriptScript::_get_property_default_value(const StringName &p_property) const {
	compile();
	if (property_defaults.has(p_property)) {
		return property_defaults[p_property];
	}
	return Variant();
}

void TypeScriptScript::_update_exports() {
	compile();
}

TypedArray<Dictionary> TypeScriptScript::_get_script_method_list() const {
	compile();
	TypedArray<Dictionary> list;
	for (const KeyValue<StringName, MethodInfo> &E : methods) {
		list.push_back(method_info_to_dictionary(E.value));
	}
	for (const KeyValue<StringName, MethodInfo> &E : static_methods) {
		list.push_back(method_info_to_dictionary(E.value));
	}
	return list;
}

TypedArray<Dictionary> TypeScriptScript::_get_script_property_list() const {
	compile();
	TypedArray<Dictionary> list;
	// Group and subgroup markers exist only in the ordered list.
	for (const PropertyInfo &pi : property_list) {
		Dictionary d;
		d["name"] = String(pi.name);
		d["class_name"] = String(pi.class_name);
		d["type"] = (int)pi.type;
		d["hint"] = (int)pi.hint;
		d["hint_string"] = pi.hint_string;
		d["usage"] = (int)pi.usage;
		list.push_back(d);
	}
	return list;
}

int32_t TypeScriptScript::_get_member_line(const StringName &p_member) const {
	compile();
	const int32_t *line = member_lines.getptr(p_member);
	return line ? *line : -1;
}

Dictionary TypeScriptScript::_get_constants() const {
	Dictionary constants;
	compile();
	for (const KeyValue<StringName, Variant> &E : this->constants) {
		constants[E.key] = E.value;
	}
	return constants;
}

TypedArray<StringName> TypeScriptScript::_get_members() const {
	TypedArray<StringName> members;
	return members;
}

bool TypeScriptScript::_is_placeholder_fallback_enabled() const {
	return true;
}

Variant TypeScriptScript::_get_rpc_config() const {
	compile();
	Dictionary config;
	for (const KeyValue<StringName, Dictionary> &E : rpc_configs) {
		config[E.key] = E.value;
	}
	return config;
}
