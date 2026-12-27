extends SceneTree

const COMPILER := &"GodeTypeScriptCompiler"
var failed := false

func _initialize() -> void:
	call_deferred("run_tests")

func check(condition: bool, message: String) -> void:
	if not condition:
		failed = true
		push_error(message)

func write_file(path: String, content: String) -> void:
	DirAccess.make_dir_recursive_absolute(path.get_base_dir())
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_string(content)
	file.close()

func config(include: Array, exclude: Array = []) -> void:
	write_file("res://tsconfig.json", JSON.stringify({
		"compilerOptions": {"target": "ES2022", "strict": true, "skipLibCheck": true, "types": []},
		"include": include, "exclude": exclude,
	}))

func compile_project(force := false) -> Dictionary:
	return ClassDB.class_call_static(COMPILER, &"compile_project", force)

func has_error(result: Dictionary, code: int) -> bool:
	for diagnostic: Dictionary in result.get("diagnostics", []):
		if diagnostic.get("code", 0) == code:
			return true
	return false

func verify_root_scripts() -> void:
	# Use the default project config, like a new scene with scripts next to project.godot.
	for method in [&"get_compiled_path", &"get_exported_path"]:
		var output: String = ClassDB.class_call_static(COMPILER, method, "res://Node2d.ts")
		check(output == "res://.gode/build/typescript/Node2d.js", "Unexpected root output: " + output)
		for invalid in ["user://Node2d.ts", "res://../Node2d.ts", "res://Node2d.d.ts", "res://Node2d.tsx"]:
			var rejected: String = ClassDB.class_call_static(COMPILER, method, invalid)
			check(rejected.is_empty(), "Invalid script has an output: " + invalid)
	write_file("res://SpinSprite.ts", """import { Sprite2D } from "godot";
export const speed = 42;
export default class SpinSprite extends Sprite2D {
    spin() { this.rotation += 1; }
}""")
	write_file("res://Node2d.ts", """import { Node2D } from "godot";
import { speed } from "./SpinSprite.ts";
export default class Root extends Node2D {
    count = 0;
    step() { return speed + ++this.count; }
}""")
	var dependencies := ResourceLoader.get_dependencies("res://Node2d.ts")
	check(dependencies.has("res://SpinSprite.ts"), "Root dependency was not found before compilation")
	check(not FileAccess.file_exists("res://.gode/build/typescript/Node2d.js"), "Dependency scan compiled the project")
	var result := compile_project()
	check(result.get("ok", false), "Root scripts failed to compile with the default config")
	if not result.get("ok", false):
		print(result.get("diagnostics", []))
		return
	check(compile_project().get("cached", false), "Root scripts did not use the compilation cache")
	var script_result: Dictionary = ClassDB.class_call_static(COMPILER, &"compile_script", "res://Node2d.ts", false)
	check(script_result.get("ok", false) and script_result.get("path") == "res://.gode/build/typescript/Node2d.js",
		"Script lookup missed the emitted root file: %s" % [script_result.get("diagnostics", [])])
	check(FileAccess.file_exists("res://.gode/build/typescript/Node2d.js"), "Missing root script output")
	var script: Script = load("res://Node2d.ts")
	var loadable := ResourceLoader.get_recognized_extensions_for_type(script.get_class())
	var savable := ResourceSaver.get_recognized_extensions(script)
	check(loadable.has("ts") and not loadable.has("tsx"), "Unexpected TypeScript loader extensions")
	check(savable.has("ts") and not savable.has("tsx"), "Unexpected TypeScript saver extensions")
	check(script == load("res://Node2d.ts"), "Loading the same resource lost script identity")
	var node := Node2D.new()
	var sprite := Sprite2D.new()
	node.add_child(sprite)
	node.set_script(script)
	sprite.set_script(load("res://SpinSprite.ts"))
	check(node.has_method("step") and sprite.has_method("spin"), "Root scripts did not attach")
	if node.has_method("step") and sprite.has_method("spin"):
		sprite.call("spin")
		check(sprite.rotation == 1.0 and node.call("step") == 43, "Wrong root module or native binding")
		var code := FileAccess.get_file_as_string("res://SpinSprite.ts")
		write_file("res://SpinSprite.ts", code.replace("speed = 42", "speed = 50"))
		check(script.reload(true) == OK and node.call("step") == 52, "Root dependency reload lost live state")
	node.free()

func verify_root_dirs() -> void:
	write_file("res://tsconfig.json", JSON.stringify({
		"compilerOptions": {"types": [], "skipLibCheck": true, "rootDirs": ["src", "generated"], "paths": {"@offset": ["./offset"]}},
		"files": ["src/entry.ts"],
	}))
	write_file("res://src/entry.ts", """import { Node } from "godot";
import { value } from "./dep";
import { offset } from "@offset";
export default class Entry extends Node { read_value() { return value + offset; } }""")
	write_file("res://offset.d.ts", "export declare const offset: number;")
	write_file("res://generated/dep.ts", "export const value = 41;")
	# A directory named like a candidate source is still a failed file lookup.
	write_file("res://src/dep.d.ts/placeholder", "")
	check(not compile_project().get("ok", true), "A declaration without a JavaScript implementation compiled")
	write_file("res://offset.js", "export const offset = 1;")
	var dependencies := ResourceLoader.get_dependencies("res://src/entry.ts")
	check(dependencies.has("res://generated/dep.ts") and dependencies.has("res://offset.js"),
		"ResourceLoader missed a runtime dependency: %s" % [dependencies])
	write_file("res://src/types.ts", "import type { offset } from '@offset'; export type Offset = typeof offset;")
	check(not ResourceLoader.get_dependencies("res://src/types.ts").has("res://offset.js"),
		"A type-only import added a JavaScript dependency")
	var result := compile_project()
	check(result.get("ok", false) and not result.get("cached", true), "Adding the missing JavaScript did not restore compilation")
	if not result.get("ok", false):
		return
	var excluded: Dictionary = ClassDB.class_call_static(COMPILER, &"compile_script", "res://src/types.ts", false)
	check(not excluded.get("ok", true), "Script lookup accepted a file outside the project outputs")
	var node := Node.new()
	node.set_script(load("res://src/entry.ts"))
	check(node.has_method("read_value") and node.call("read_value") == 42, "Runtime import differed from type checking")
	node.free()
	check(compile_project().get("cached", false), "rootDirs broke the compilation cache")
	write_file("res://src/dep.ts", "export const value = 6;")
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", true), "A new local module did not invalidate rootDirs")
	var local := Node.new()
	local.set_script(load("res://src/entry.ts"))
	check(local.has_method("read_value") and local.call("read_value") == 7, "New local dependency did not take precedence")
	local.free()
	check(not FileAccess.file_exists("res://.gode/build/typescript/generated/dep.js"), "Obsolete rootDirs output remained")

func verify_module_reuse() -> void:
	var folder := "res://scripts/module_reuse/"
	write_file(folder + "value.ts", "export const value = 101;")
	write_file(folder + "root.ts", """import { Node } from 'godot';
import { value } from './value';
const state = globalThis as typeof globalThis & { __godeTestEvaluations?: number };
state.__godeTestEvaluations = (state.__godeTestEvaluations ?? 0) + 1;
export default class Root extends Node {
    static count = 0;
    instance = ++Root.count;
    snapshot(): string { return [state.__godeTestEvaluations, this.instance, value].join('/'); }
}""")
	config(["scripts/module_reuse/*.ts"])
	var script: Script = load(folder + "root.ts")
	var node := Node.new()
	node.set_script(script)
	check(node.call("snapshot") == "1/1/101", "Unexpected initial module state")
	check(script.reload(true) == OK and node.call("snapshot") == "1/1/101", "Soft reload recreated the module")
	check(script.reload(false) == OK and node.call("snapshot") == "1/2/101", "Hard reload recreated the module")
	write_file(folder + "value.ts", "export const value = 202;")
	check(compile_project(true).get("ok", false), "Could not rebuild the changed dependency")
	check(script.reload(true) == OK and node.call("snapshot") == "2/2/202", "Explicit reload did not refresh a changed dependency")
	node.free()

func verify_live_identity() -> void:
	var path := "res://scripts/identity/house.ts"
	var source := """import { Node, type Signal, Transform3D } from "godot";
const saved = globalThis as any;
class Data {
    value = 42;
    label(): string { return "old"; }
}
export default class House extends Node {
    ping!: Signal<() => void>;
    @Export() height: number = 4;
    @Export() placement: Transform3D = new Transform3D();
    columns = new Map<string, number>();
    data = new Data();
    list = [new Data()];
    count = 0;
    flag = false;
    text = "";
    empty: number | null = null;
    changed: number = 3;
    callback = () => { this.count += this.version(); };
    constructor() { super(); this.height = 20; saved.receiver = this; }
    version(): number { return 1; }
    capture(): void {
        this.height = 50;
        this.columns.set("x", 7);
        saved.house = this;
        saved.data = this.data;
        saved.lookup = new Map([[this, this.columns]]);
        saved.keys = new Set([this]);
        saved.callback = this.callback;
        saved.signal = this.ping;
        this.ping.connect(this.callback);
    }
    same_data(): boolean { return this.data === saved.data; }
    updated_data(): boolean {
        return this.data instanceof Data && this.list[0] instanceof Data &&
            this.data.label() === "new" && typeof this.list[0].value === "string";
    }
    verify(): boolean {
        this.ping.emit();
        this.ping.disconnect(this.callback);
        this.ping.emit();
        return saved.receiver === this && saved.house === this && saved.house instanceof House &&
            this.constructor === House && saved.keys.has(this) && saved.lookup.get(this) === this.columns &&
            this.columns.get("x") === 7 && this.height === 50 && this.count === 2 &&
            !this.flag && !this.text && this.empty === null && String(this.changed) === "reset" &&
            saved.callback === this.callback && saved.signal === this.ping;
    }
    hard(): boolean { return saved.house === this && this.height === 20 && this.columns.size === 0 &&
        saved.callback !== this.callback && saved.lookup.get(this) !== this.columns; }
}"""
	config(["scripts/identity/*.ts"])
	write_file(path, source)
	var script: Script = load(path)
	var node := Node.new()
	node.set_script(script)
	node.call("capture")
	var properties := script.get_script_property_list().filter(func(row): return row.name == "placement")
	check(properties.size() == 1 and properties[0].type == TYPE_TRANSFORM3D, "Transform3D export type was lost")
	var placement := Transform3D(Basis.IDENTITY, Vector3(1, 2, 3))
	node.set("placement", placement)
	check(script.reload(true) == OK and node.call("same_data"), "Unchanged module reset a class instance")
	source = source.replace("value = 42;", 'value = "edited";').replace('return "old";', 'return "new";')
	source = source.replace("return 1;", "return 2;").replace("+= this.version()", "+= 100")
	source = source.replace("changed: number = 3", "changed: string = 'reset'").replace("flag = false", "flag = true").replace('text = ""', 'text = "new"').replace("null = null", "null = 9")
	write_file(path, source)
	check(script.reload(true) == OK and node.call("verify"), "Identity, retained values or signal dispatch changed")
	check(node.call("updated_data"), "A field or array kept the obsolete class prototype")
	check(node.get("placement") == placement, "Reload replaced a compatible Transform3D export")
	check(script.reload(false) == OK and node.call("hard"), "Hard reload must reset fields on the same wrapper")
	node.free()

func verify_reload_failure() -> void:
	var folder := "res://scripts/recovery/"
	var path := folder + "root.ts"
	var source := """import { Node } from 'godot';
import { fail } from './dep';
const saved = globalThis as any;
saved.attempts ??= 0;
export default class Recovery extends Node {
    @Export() height = 10;
    constructor() {
        super();
        if (fail && ++saved.attempts % 2 === 0) throw Error("injected constructor failure");
    }
    attempts(): number { return saved.attempts; }
    version(): number { return 1; }
}"""
	config(["scripts/recovery/*.ts"])
	write_file(folder + "dep.ts", "export const fail = false;")
	write_file(path, source)
	var script: Script = load(path)
	var a := Node.new()
	var b := Node.new()
	for node in [a, b]:
		node.set_script(script)
		node.set("height", 71)
	var next := source.replace("return 1;", "return 2;").replace("height = 10", "height = 20; @Export() added = 30")
	write_file(path, next)
	write_file(folder + "dep.ts", "export const fail = true;")
	check(script.reload(false) != OK, "Throwing constructor reported success")
	for node in [a, b]:
		check(node.call("version") == 1 and node.get("height") == 71 and node.get("added") == null, "Incomplete rollback")
	check(script.reload(false) != OK and a.call("attempts") == 2, "Repeated the failed candidate")
	write_file(folder + "dep.ts", "export const fail = false;")
	check(script.reload(true) == OK and a.call("version") == 2 and b.get("added") == 30, "Dependency repair did not recover")
	write_file(path, next.replace("    constructor()", "    #secret = 0; constructor()").replace("return 2;", "return 3;"))
	check(script.reload(true) != OK and a.call("version") == 2, "Native private fields bypassed preflight")
	var late := Node.new()
	late.set_script(script)
	check(late.call("version") == 2, "Lazy load adopted rejected version")
	write_file(path, next.replace("return 2;", "return 4;"))
	check(script.reload(true) == OK and late.call("version") == 4, "Fixed script did not reload")
	late.free()
	a.free()
	b.free()

func verify_linked_preflight() -> void:
	var folder := "res://scripts/preflight/"
	config(["scripts/preflight/*.ts"])
	var base := """import { Node } from 'godot';
export default class Parent extends Node {
    version(): number { return 1; }
}"""
	var child := """import Parent from './parent';
export default class Child extends Parent {}"""
	var consumer := """import { Node } from 'godot';
import { Parent } from './barrel';
export default class Consumer extends Node {
    version(): number { return Parent.prototype.version(); }
}"""
	write_file(folder + "parent.ts", base)
	write_file(folder + "child.ts", child)
	write_file(folder + "barrel.ts", "export {default as Parent} from './parent';")
	write_file(folder + "consumer.ts", consumer)
	var parent_script: Script = load(folder + "parent.ts")
	var derived := Node.new()
	var other := Node.new()
	derived.set_script(load(folder + "child.ts"))
	other.set_script(load(folder + "consumer.ts"))
	write_file(folder + "parent.ts", base.replace("return 1", "return 2"))
	write_file(folder + "child.ts", child.replace("{}", "{ #blocked = 1; }"))
	check(parent_script.reload(true) != OK, "Private child did not pause its linked group")
	check(derived.call("version") == 1 and other.call("version") == 1, "Partial linked update after failed preflight")
	write_file(folder + "child.ts", child)
	check(parent_script.reload(true) == OK and derived.call("version") == 2 and other.call("version") == 2, "Linked recovery missed a re-export consumer")
	derived.free()
	other.free()

func verify_inherited_reload(tool: bool) -> void:
	var folder := "res://scripts/reload_%s/" % str(tool)
	var annotation := "@Tool\n" if tool else ""
	var common := "import { Node } from 'godot';\n" + annotation + "export default class ReloadBase extends Node {\n    @Export() kept: number = 1;\n"
	var flat := common + "    @Export() left_hand: string = 'old';\n    @Export() changed: number = 2;\n}"
	var grouped := """interface Options { hand: string; nested: Details }
interface Details { enabled: boolean }
""" + common + """    @Export() left: Options = {hand: 'new', nested: {enabled: true}};
    @Export() changed: string = 'default';
}"""
	var leaf_path := folder + "leaf.ts"
	write_file(folder + "base.ts", flat)
	if tool:
		# Godot needs the actual parent for properties and reload, but the
		# dependency list should keep the module imported by the source.
		var relative := folder.trim_prefix("res://")
		write_file("res://tsconfig.json", JSON.stringify({
			"compilerOptions": {"paths": {"@base": ["./" + relative + "barrel.ts"]},
				"rootDirs": [relative + "src", relative + "generated"]},
			"files": [relative + "src/leaf.ts"],
		}))
		write_file(folder + "barrel.ts", "export {default} from '" + folder + "base';")
		write_file(folder + "generated/middle.ts", "import Base from '@base';\n@Tool\nexport default class Middle extends Base {}")
		leaf_path = folder + "src/leaf.ts"
		check(ResourceLoader.get_dependencies(folder + "generated/middle.ts").has(folder + "barrel.ts"),
			"Alias dependency did not point to the re-export")
	else:
		config([folder.trim_prefix("res://") + "*.ts"])
		write_file(folder + "middle.ts", "import Base from './base';\nexport default class Middle extends Base {}")
	write_file(leaf_path, "import Middle from './middle';\n" + annotation + "export default class Leaf extends Middle { @Export() own: number = 7; @Export() Options: string = 'member'; }")
	var leaf: Script = load(leaf_path)
	var base: Script = load(folder + "base.ts")
	var middle := leaf.get_base_script()
	check(leaf.get_instance_base_type() == &"Node", "Wrong native base type for inherited script")
	check(middle != null and middle.get_base_script() == base, "Wrong parent through imported module")
	var node := Node.new()
	node.set_script(leaf)
	check(is_instance_of(node, base), "Instance did not inherit its grandparent script")
	node.set("Options", "retained")
	node.set("kept", 13)
	node.set("changed", 42)
	node.set("left_hand", "edited")
	var notifications := [0]
	node.property_list_changed.connect(func(): notifications[0] += 1)
	write_file(folder + "base.ts", grouped)
	base.source_code = grouped
	var names: Array = []
	var groups: Array = []
	var instance_rows := node.get_property_list()
	for row in leaf.get_script_property_list():
		names.append(str(row.name))
		var found := false
		for actual in instance_rows:
			if actual.name == row.name and actual.usage == row.usage and actual.hint_string == row.hint_string:
				found = true
				break
		check(found, "Instance is missing script row " + str(row.name))
		if row.usage & (PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP):
			groups.append(str(row.name))
		if row.name == &"Options" and row.usage & PROPERTY_USAGE_GROUP:
			check(row.usage == PROPERTY_USAGE_GROUP and row.hint_string == "left::", "Missing inherited group prefix")
		if row.name == &"Details":
			check(row.usage == PROPERTY_USAGE_SUBGROUP and row.hint_string == "left::nested::", "Missing inherited subgroup prefix")
	check(groups == ["Options", "Details"], "Group markers are missing or duplicated")
	check(names == ["own", "Options", "kept", "Options", "left::hand", "Details", "left::nested::enabled", "changed"], "Wrong inherited order: " + str(names))
	check(notifications[0] == 1, "Expected one property list notification on group insertion")
	check(is_same(node.get("Options"), "retained"), "Group shadowed an exported member")
	check(node.get("kept") == 13, "Compatible property lost its value")
	check(is_same(node.get("changed"), "default"), "Incompatible property did not use the new default")
	check(is_same(node.get("left::hand"), "new"), "Renamed property did not use the new default")
	write_file(folder + "base.ts", flat)
	base.source_code = flat
	check(notifications[0] == 2, "Missing notification on group removal")
	check(is_same(node.get("left_hand"), "old") and typeof(node.get("changed")) in [TYPE_INT, TYPE_FLOAT] and node.get("changed") == 2, "Removed group left stale values")
	node.free()

func run_tests() -> void:
	var classes := {}
	for entry in ProjectSettings.get_global_class_list():
		classes[entry["class"]] = entry
	check(not FileAccess.file_exists("res://.gode/build/typescript/child.js"), "Global class scan compiled the project")
	var parent: Dictionary = classes.get(&"GlobalBase", {})
	check(parent.get("base") == &"Node2D" and not parent.get("is_tool", true), "Wrong native base or tool annotation")
	var child: Dictionary = classes.get(&"GlobalChild", {})
	check(child.get("base") == &"GlobalBase" and child.get("is_tool", false), "Editor lost the global parent or tool annotation")
	write_file("res://.gdignore", "")
	verify_root_scripts()
	write_file("res://scripts/main.ts", "export const value = 1;")
	write_file("res://ignored/.gdignore", "")
	write_file("res://ignored/broken.ts", "invalid typescript")
	write_file("res://nested/project.godot", "config_version=5")
	write_file("res://nested/broken.ts", "invalid typescript")
	write_file("res://excluded/broken.ts", "invalid typescript")
	config(["**/*.ts"], ["excluded", "addons"])
	check(compile_project().get("ok", false), "Ignored directories broke project compilation")
	check(compile_project().get("cached", false), "Unchanged project did not use the compilation cache")
	check(not compile_project(true).get("cached", true), "Forced compilation reused the cache")
	check(compile_project().get("cached", false), "Forced compilation did not refresh the cache")

	write_file("res://ignored/dep.ts", "export const value = 42;")
	write_file("res://scripts/entry.ts", "import { Node } from 'godot'; import { value } from '../ignored/dep'; export default class Probe extends Node { get_value() { return value; } }")
	config(["scripts/entry.ts"])
	var result := compile_project()
	check(result.get("ok", false), "Explicit import from an ignored directory failed")
	check(FileAccess.file_exists("res://.gode/build/typescript/ignored/dep.js"), "Explicit dependency JavaScript was not emitted")
	if result.get("ok", false):
		var instance := Node.new()
		instance.set_script(load("res://scripts/entry.ts"))
		check(instance.has_method("get_value"), "Compiled script could not load its dependency")
		if instance.has_method("get_value"):
			check(instance.call("get_value") == 42, "Imported module returned the wrong value")
			# The compiler shares V8 with live scripts. Releasing its temporary
			# objects must preserve both the script instance and its module.
			var rebuilt := compile_project(true)
			check(rebuilt.get("ok", false) and not rebuilt.get("cached", true), "Full rebuild failed")
			check(compile_project().get("cached", false), "Rebuild did not preserve the compiler cache")
			check(instance.call("get_value") == 42, "Rebuild invalidated a live script or its import")
		instance.free()
	write_file("res://ignored/dep.ts", "export const value = 43;")
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", false), "Imported source changes did not invalidate the cache")
	check(FileAccess.get_file_as_string("res://.gode/build/typescript/ignored/dep.js").contains("43"), "Imported dependency output was stale")

	write_file("res://ignored/types.d.ts", "export type Value = number;")
	write_file("res://scripts/types.ts", "import type { Value } from '../ignored/types'; export const value: Value = 42;")
	config(["scripts/types.ts"])
	check(compile_project().get("ok", false), "Imported declaration could not be read")
	write_file("res://ignored/types.d.ts", "export type Value = string;")
	result = compile_project()
	check(not result.get("cached", false) and has_error(result, 2322), "Changed declaration did not invalidate cached type checking")

	write_file("res://scripts/missing.ts", "import { value } from '../ignored/added'; export const result = value;")
	config(["scripts/missing.ts"])
	check(has_error(compile_project(), 2307), "Missing dependency did not produce a diagnostic")
	check(compile_project().get("cached", false), "Stable diagnostics were not cached")
	write_file("res://ignored/added.ts", "export const value = 7;")
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", false), "Creating a previously missing dependency did not invalidate the cache")

	write_file("res://scripts/loose.ts", "export const echo = (value) => value;")
	write_file("res://tsconfig.base.json", JSON.stringify({"compilerOptions": {"strict": false}}))
	write_file("res://tsconfig.json", JSON.stringify({"extends": "./tsconfig.base.json", "compilerOptions": {"target": "ES2022", "types": [], "skipLibCheck": true}, "include": ["scripts/loose.ts"]}))
	check(compile_project().get("ok", false), "Inherited compiler options were not applied")
	write_file("res://tsconfig.base.json", JSON.stringify({"compilerOptions": {"strict": true}}))
	result = compile_project()
	check(not result.get("cached", false) and has_error(result, 7006), "Inherited configuration changes did not invalidate the cache")
	write_file("res://tsconfig.base.json", JSON.stringify({"include": ["scripts/main.ts"]}))
	write_file("res://tsconfig.json", JSON.stringify({"extends": "./tsconfig.base.json", "compilerOptions": {"target": "ES2022", "types": [], "skipLibCheck": true}}))
	check(compile_project().get("ok", false), "Inherited include paths were not normalized")
	write_file("res://ignored/alias_dep.ts", "export const value = 55;")
	write_file("res://scripts/alias.ts", "import { Node } from 'godot'; import { value } from '@deps/alias_dep'; export default class Alias extends Node { get_value() { return value; } }")
	write_file("res://config/base.json", JSON.stringify({"compilerOptions": {"baseUrl": "..", "paths": {"@deps/*": ["ignored/*"]}}, "include": ["../scripts/alias.ts"]}))
	write_file("res://tsconfig.json", JSON.stringify({"extends": "./config/base.json", "compilerOptions": {"target": "ES2022", "types": [], "skipLibCheck": true}}))
	result = compile_project()
	check(result.get("ok", false), "Inherited paths alias did not compile")
	if result.get("ok", false):
		var instance := Node.new()
		instance.set_script(load("res://scripts/alias.ts"))
		check(instance.has_method("get_value"), "Inherited paths alias could not load at runtime")
		if instance.has_method("get_value"):
			check(instance.call("get_value") == 55, "Inherited paths alias resolved to the wrong module")
		instance.free()

	config(["scripts/main.ts", "toggle/**/*.ts"])
	write_file("res://toggle/broken.ts", "export const value: number = 'wrong';")
	check(has_error(compile_project(), 2322), "New source was not discovered")
	write_file("res://toggle/.gdignore", "")
	check(compile_project().get("ok", false), "Adding an ignore marker did not update source discovery")
	DirAccess.remove_absolute("res://toggle/.gdignore")
	check(has_error(compile_project(), 2322), "Removing an ignore marker did not update source discovery")
	DirAccess.remove_absolute("res://toggle/broken.ts")
	check(compile_project().get("ok", false), "Removing a source did not invalidate the cache")
	check(not FileAccess.file_exists("res://.gode/build/typescript/toggle/broken.js"), "Removed source left stale JavaScript")

	write_file("res://tsconfig.json", JSON.stringify({"compilerOptions": {"types": [], "skipLibCheck": true}, "files": ["scripts/main.ts", "scripts/pending.ts"]}))
	check(has_error(compile_project(), 6053), "Missing explicit file did not produce a TypeScript diagnostic")
	check(compile_project().get("cached", false), "Missing explicit file diagnostics were not cached")
	write_file("res://scripts/pending.ts", "export const value = 2;")
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", false), "Creating an explicit source did not recover from the cached diagnostic")

	write_file("res://scripts/package.ts", "import type { Value } from '@gode/cache-test'; export const value: Value = 42;")
	config(["scripts/package.ts"])
	check(has_error(compile_project(), 2307), "Missing npm declarations did not produce a diagnostic")
	check(compile_project().get("cached", false), "Missing npm declaration diagnostics were not cached")
	write_file("res://node_modules/@gode/cache-test/package.json", JSON.stringify({"types": "index.d.ts"}))
	write_file("res://node_modules/@gode/cache-test/index.d.ts", "export type Value = number;")
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", false), "Installing npm declarations did not invalidate the cache")
	write_file("res://node_modules/@gode/cache-test/index.d.ts", "export type Value = string;")
	check(has_error(compile_project(), 2322), "Changed npm declarations were not checked")
	write_file("res://node_modules/@gode/cache-test/alternate.d.ts", "export type Value = number;")
	write_file("res://node_modules/@gode/cache-test/package.json", JSON.stringify({"types": "alternate.d.ts"}))
	result = compile_project()
	check(result.get("ok", false) and not result.get("cached", false), "Changed package declarations did not invalidate the cache")

	verify_root_dirs()
	verify_module_reuse()
	verify_live_identity()
	verify_reload_failure()
	verify_linked_preflight()
	verify_inherited_reload(true)
	verify_inherited_reload(false)
	if not failed:
		print("[GodeProjectCompilerTest] passed")
	quit(1 if failed else 0)
