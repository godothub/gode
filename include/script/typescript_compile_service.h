#ifndef GODE_TYPESCRIPT_COMPILE_SERVICE_H
#define GODE_TYPESCRIPT_COMPILE_SERVICE_H

#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/string.hpp>

namespace gode {

bool ensure_typescript_script_compiled(const godot::String &p_source_path, godot::String *r_compiled_path = nullptr,
		bool *r_retryable_failure = nullptr, godot::Dictionary *r_modules = nullptr);
godot::Dictionary typescript_source_imports(const godot::String &p_source_path, const godot::Array &p_specifiers);
godot::String typescript_global_base(const godot::String &p_source_path);
godot::String typescript_module_file(const godot::String &p_source_path);

} // namespace gode

#endif // GODE_TYPESCRIPT_COMPILE_SERVICE_H
