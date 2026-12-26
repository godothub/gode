#ifndef GODE_SCRIPT_INSTANCE_H
#define GODE_SCRIPT_INSTANCE_H

#include <napi.h>
#include <godot_cpp/classes/object.hpp>
#include <godot_cpp/classes/ref.hpp>
#include <godot_cpp/core/defs.hpp>
#include <godot_cpp/templates/hash_map.hpp>
#include <godot_cpp/templates/hash_set.hpp>
#include <godot_cpp/variant/string.hpp>
#include <godot_cpp/variant/string_name.hpp>
#include <godot_cpp/variant/variant.hpp>
#include <string>
#include <vector>

namespace gode {

class TypeScriptScript;

class ScriptInstance {
	friend class TypeScriptScript;
	godot::Ref<TypeScriptScript> script;
	godot::Object *owner = nullptr;
	Napi::ObjectReference js_instance;
	bool placeholder = false;
	bool js_reference_strong = false;
	godot::HashMap<godot::StringName, godot::Variant> placeholder_properties;
	// Keep exported Godot-object values anchored while a script instance owns them.
	mutable godot::HashMap<godot::StringName, godot::Variant> property_storage;

	mutable std::vector<godot::PropertyInfo> prop_list_cache;
	mutable std::vector<GDExtensionPropertyInfo> prop_list_gde;
	mutable std::vector<godot::MethodInfo> method_list_cache;
	mutable std::vector<GDExtensionMethodInfo> method_list_gde;
	mutable std::vector<std::vector<godot::PropertyInfo>> method_arg_cache;
	mutable std::vector<std::vector<GDExtensionPropertyInfo>> method_arg_gde_cache;
	mutable std::vector<godot::PropertyInfo> method_return_cache;
	mutable std::vector<GDExtensionPropertyInfo> method_return_gde_cache;

private:
	void register_script_signals();
	void retain_js_instance(const Napi::Object &p_instance);
	bool bind_script_signals_to_instance(const Napi::Object &p_instance, const std::string &p_context, bool p_preserve = false);
	void notification_bind(Napi::Object instance, int32_t p_what, bool p_reversed);
	void store_property_value_for_lifetime(const godot::StringName &p_name, const godot::Variant &p_value) const;

public:
	ScriptInstance(const godot::Ref<TypeScriptScript> &p_script, godot::Object *p_owner, bool p_placeholder);
	~ScriptInstance();

	godot::Object *get_owner() const;
	bool is_placeholder() const;
	void update_js_reference();
	bool is_runtime_instance_valid() const;
	void release_runtime_state();

	bool set(const godot::StringName &p_name, const godot::Variant &p_value);
	bool get(const godot::StringName &p_name, godot::Variant &r_value) const;

	bool has_method(const godot::StringName &p_method) const;
	int32_t get_method_argument_count(const godot::StringName &p_method, bool &r_is_valid) const;
	godot::Variant call(const godot::StringName &p_method, const godot::Variant *p_args, int32_t p_argcount, GDExtensionCallError &r_error);
	void notification(int32_t p_what, bool p_reversed);
	godot::String to_string(bool &r_is_valid) const;

	bool property_can_revert(const godot::StringName &p_name) const;
	bool property_get_revert(const godot::StringName &p_name, godot::Variant &r_ret) const;
	void get_property_state(GDExtensionScriptInstancePropertyStateAdd p_add_func, void *p_userdata) const;

	bool reload(const godot::HashSet<godot::StringName> &p_keep, bool p_keep_state);

	void get_property_list(const GDExtensionPropertyInfo *&r_list, uint32_t &r_count) const;
	void free_property_list(const GDExtensionPropertyInfo *p_list) const;
	void get_method_list(const GDExtensionMethodInfo *&r_list, uint32_t &r_count) const;
	void free_method_list(const GDExtensionMethodInfo *p_list) const;

	godot::Ref<TypeScriptScript> get_script() const;
};
} // namespace gode

#endif // GODE_SCRIPT_INSTANCE_H
