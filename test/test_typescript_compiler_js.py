import shutil
import subprocess
import textwrap
import unittest

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
COMPILER_SCRIPT = ROOT / "example/addons/gode/runtime/typescript_compiler.js"
TYPESCRIPT_RUNTIME = ROOT / "example/addons/gode/tsc/lib/typescript.js"


@unittest.skipUnless(shutil.which("node"), "node is required for TypeScript compiler integration tests")
class TypeScriptCompilerScriptTests(unittest.TestCase):
	def run_compiler_fixture(self, test_body: str):
		self.assertTrue(COMPILER_SCRIPT.exists())
		self.assertTrue(TYPESCRIPT_RUNTIME.exists())

		node_script = textwrap.dedent(
			r"""
			const fs = require("fs");
			const Module = require("module");
			const projectRoot = process.argv[1].replace(/\\/g, "/");
			const compilerPath = `${projectRoot}/example/addons/gode/runtime/typescript_compiler.js`;
			const typescriptPath = `${projectRoot}/example/addons/gode/tsc/lib/typescript.js`;

			function normalize(filePath) {
				return String(filePath || "").replace(/\\/g, "/");
			}

			function runCompiler(virtualFiles, sourcePaths = null, directoryEntries = null) {
				const realExistsSync = fs.existsSync.bind(fs);
				const realReadFileSync = fs.readFileSync.bind(fs);
				const realStatSync = fs.statSync.bind(fs);
				const realRequire = Module.prototype.require;
				fs.existsSync = (filePath) => {
					const normalized = normalize(filePath);
					if (virtualFiles.has(normalized)) {
						return true;
					}
					if (normalized.startsWith("res://")) {
						return false;
					}
					return realExistsSync(filePath);
				};
				fs.readFileSync = (filePath, encoding) => {
					const normalized = normalize(filePath);
					if (virtualFiles.has(normalized)) {
						return virtualFiles.get(normalized);
					}
					return realReadFileSync(filePath, encoding);
				};
				fs.statSync = (filePath, ...args) => virtualFiles.has(normalize(filePath))
					? { isFile: () => true, isDirectory: () => false } : realStatSync(filePath, ...args);
				Module.prototype.require = function(request) {
					if (request === "res://addons/gode/tsc/lib/typescript.js") {
						return realRequire.call(this, typescriptPath);
					}
					return realRequire.apply(this, arguments);
				};

				try {
					const compilerSource = realReadFileSync(compilerPath, "utf8");
					new Function("require", compilerSource)(require);
					if (directoryEntries) {
						return globalThis.__gode_collect_typescript_project_sources("/__gode_project__", directoryEntries);
					}
					const sources = Array.from(virtualFiles.entries())
						.filter(([path]) => path.endsWith(".ts") || path.endsWith(".tsx") || path.endsWith(".d.ts"))
						.filter(([path]) => !sourcePaths || sourcePaths.has(path))
						.map(([path, source]) => ({ path, source }));
					return globalThis.__gode_compile_typescript_project(sources);
				} finally {
					fs.existsSync = realExistsSync;
					fs.readFileSync = realReadFileSync;
					fs.statSync = realStatSync;
					Module.prototype.require = realRequire;
				}
			}

			function assertOk(result) {
				if (!result.ok) {
					throw new Error(JSON.stringify(result.diagnostics, null, 2));
				}
			}

			const godotSignalTypes = `declare module 'godot' {
				export class GodotObject {}
				export class Resource extends GodotObject {}
				export interface Signal<T> { emit: T; }
			}`;
			const godotResourceUrl = "data:text/javascript;base64," + Buffer.from("export class Resource {}").toString("base64");
			function withGodotResourceMock(code) {
				return code.replace(/from (["'])godot\1/g, "from " + JSON.stringify(godotResourceUrl));
			}

			__TEST_BODY__
			"""
		).replace("__TEST_BODY__", textwrap.dedent(test_body))

		completed = subprocess.run(
			["node", "-e", node_script, str(ROOT)],
			text=True,
			stdout=subprocess.PIPE,
			stderr=subprocess.PIPE,
			check=False,
		)
		if completed.returncode != 0:
			self.fail(
				"TypeScript compiler script failed\n"
				f"stdout:\n{completed.stdout}\n"
				f"stderr:\n{completed.stderr}"
			)

	def test_math_bundle_typechecks_against_generated_bindings(self):
		self.run_compiler_fixture(
			r"""
			const source = require(`${projectRoot}/generator/compile_vectors.cjs`);
			const declarations = fs.readFileSync(`${projectRoot}/example/addons/gode/types/godot.d.ts`, "utf8");
			const inputs = `
				declare const __MATH_SPEC__: any;
				declare const __MATH_IDS__: Record<string, number>;
				declare const __PALETTE__: Record<string, number>;`;
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { types: [], strict: false, target: "ES2022" } })],
				["res://addons/gode/types/godot.d.ts", declarations],
				["res://src/math.ts", inputs + "\n" + source],
			]);
			assertOk(runCompiler(files));
			"""
		)

	def test_explicit_imports_are_emitted_when_not_discovered_as_roots(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { types: [] }, include: ["src/main.ts"] })],
				["res://src/main.ts", "import { value } from '../ignored/dep'; export const result = value;"],
				["res://ignored/.gdignore", ""],
				["res://ignored/dep.ts", "export const value = 42;"]
			]);
			const result = runCompiler(files, new Set(["res://src/main.ts"]));
			assertOk(result);
			if (JSON.stringify(result.outputs.map(output => output.source)) !==
					JSON.stringify(["res://ignored/dep.ts", "res://src/main.ts"])) {
				throw new Error("Explicit dependency was not emitted: " + JSON.stringify(result.outputs));
			}
			const dependency = result.inputs.find(input => input.path === "res://ignored/dep.ts");
			if (!dependency || dependency.source !== files.get(dependency.path)) {
				throw new Error("Explicit dependency is missing from compile inputs");
			}
			"""
		)

	def test_imported_declarations_and_missing_dependencies_are_tracked(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { types: [] }, include: ["src/main.ts"] })],
				["res://src/main.ts", "import type { Value } from '../ignored/types'; export const value: Value = 42;"],
				["res://ignored/types.d.ts", "export type Value = number;"]
			]);
			const roots = new Set(["res://src/main.ts"]);
			let result = runCompiler(files, roots);
			assertOk(result);
			const declaration = result.inputs.find(input => input.path === "res://ignored/types.d.ts");
			if (!declaration || declaration.source !== "export type Value = number;") {
				throw new Error("Imported declaration snapshot was not tracked");
			}
			if (!result.inputs.some(input => input.path === "res://ignored/types.ts" && !input.exists)) {
				throw new Error("Missing module candidate was not tracked");
			}
			files.set("res://ignored/types.d.ts", "export type Value = string;");
			result = runCompiler(files, roots);
			if (result.ok || !result.diagnostics.some(diagnostic => diagnostic.code === 2322)) {
				throw new Error("Changed declaration was not checked");
			}
			"""
		)

	def test_project_discovery_respects_config_and_godot_directory_markers(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ extends: "./config/base.json" })],
				["res://config/base.json", JSON.stringify({ include: ["../src/**/*.ts", "../missing/**/*.ts"], exclude: ["../src/excluded/**"] })],
				["res://src/main.ts", "export const value = 1;"],
				["res://src/ignored/.gdignore", ""],
				["res://src/ignored/broken.ts", "invalid typescript"],
				["res://src/nested/project.godot", "config_version=5"],
				["res://.gdignore", ""]
			]);
			const entries = new Map([
				["res://", { files: ["tsconfig.json"], directories: ["config", "src"] }],
				["res://config", { files: ["base.json"], directories: [] }],
				["res://src", { files: ["main.ts"], directories: ["excluded", "ignored", "nested"] }],
				["res://src/ignored", { files: ["broken.ts"], directories: [] }]
			]);
			const directoryEntries = directory => {
				if (["res://src/excluded", "res://src/nested"].includes(directory) ||
						(directory === "res://src/ignored" && files.has("res://src/ignored/.gdignore"))) {
					throw new Error("Excluded directory was enumerated: " + directory);
				}
				return entries.get(directory) || { files: [], directories: [] };
			};
			let result = runCompiler(files, null, directoryEntries);
			assertOk(result);
			if (JSON.stringify(result.files) !== JSON.stringify(["res://src/main.ts"])) {
				throw new Error("Unexpected discovered roots: " + JSON.stringify(result));
			}
			files.set("res://src/added.ts", "export {};");
			entries.get("res://src").files.push("added.ts");
			result = runCompiler(files, null, directoryEntries);
			assertOk(result);
			if (!result.files.includes("res://src/added.ts")) throw new Error("Added source was not discovered");
			files.delete("res://src/ignored/.gdignore");
			result = runCompiler(files, null, directoryEntries);
			assertOk(result);
			if (!result.files.includes("res://src/ignored/broken.ts")) throw new Error("Removed ignore marker was not noticed");
			"""
		)

	def test_missing_explicit_files_produce_typescript_diagnostics(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { types: [] }, files: ["src/main.ts", "src/pending.ts"] })],
				["res://src/main.ts", "export {};"]
			]);
			const roots = runCompiler(files, null, () => ({ files: [], directories: [] }));
			assertOk(roots);
			if (JSON.stringify(roots.files) !== JSON.stringify(["res://src/main.ts"])) {
				throw new Error("Missing file was selected for a native read");
			}
			const result = runCompiler(files, new Set(roots.files));
			if (result.ok || !result.diagnostics.some(diagnostic => diagnostic.code === 6053)) {
				throw new Error("Missing explicit file did not produce TypeScript's diagnostic");
			}
			"""
		)

	def test_inherited_config_paths_are_rewritten_for_runtime_imports(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ extends: "./config/base.json" })],
				["res://config/base.json", JSON.stringify({ compilerOptions: {
					target: "ES2022", types: [], baseUrl: "..", paths: { "@app/*": ["src/*"] }
				}, include: ["../src/main.ts"] })],
				["res://src/main.ts", "import { value } from '@app/dep'; export const result = value;"],
				["res://src/dep.ts", "export const value = 42;"]
			]);
			const result = runCompiler(files);
			assertOk(result);
			const main = result.outputs.find(output => output.source === "res://src/main.ts");
			if (!main || main.code.includes("@app/dep") || !main.code.includes("./dep.js")) {
				throw new Error("Inherited paths alias was not rewritten: " + (main && main.code));
			}
			"""
		)

	def test_argument_counts_use_resolved_typescript_signatures(self):
		self.run_compiler_fixture(
			r"""
			const marker = Symbol.for("__gode.method_argument_counts__");
			for (const target of ["ES2015", "ES2022"]) {
				for (const useDefineForClassFields of [false, true]) {
					const files = new Map([
						["res://tsconfig.json", JSON.stringify({ compilerOptions: { target, useDefineForClassFields, types: [] } })],
						["res://addons/gode/types/godot.d.ts", godotSignalTypes.replace(
							"class Resource extends GodotObject {}", "class Resource extends GodotObject { nativeMethod(value: number): void; }")],
						["res://scripts/callbacks.ts", `
							export type Handler = (left: number, right?: number) => number;
							export type Identity<T> = T;
							export interface Callback { (left: number, right?: number): number; }
						`],
						["res://scripts/subject.ts", `
							import { Resource } from 'godot';
							import type { Handler, Identity, Callback } from './callbacks';
							class Base extends Resource {
								inherited(left: number = 1, right: number = 2): number { return left + right; }
								overridden(left: number, right: number = 2): number { return left + right; }
							}
							export default class extends Base {
								assigned: Identity<Handler>;
								nullable: Handler | null;
								constructor() {
									super();
									this.assigned = (left: number, right: number = 2) => left + right;
									this.nullable = this.assigned;
								}
								get callback(): Callback { return (left: number, right: number = 2) => left + right; }
								overridden(left: number): number { return left; }
								arrow = (left: number = 1, right: number = 2) => left + right;
								explicitThis = function(this: Resource, left: number, right: number = 2) { return left + right; };
								static staticMethod(left: number, right: number = 2) { return left + right; }
							}
						`]
					]);
					const result = runCompiler(files);
					assertOk(result);
					const output = result.outputs.find(item => item.source === "res://scripts/subject.ts");
					const code = withGodotResourceMock(output.code);
					const url = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
					import(url).then(({ default: Script }) => {
						if (!Object.hasOwn(Script, marker)) throw new Error("Default class did not own its argument metadata");
						const counts = Script[marker];
						for (const name of ["inherited", "assigned", "nullable", "callback", "arrow", "explicitThis"]) {
							if (counts[name] !== 2) throw new Error(`${target}/${useDefineForClassFields}: ${name} expected 2, got ${counts[name]}`);
						}
						if (counts.overridden !== 1) throw new Error("Derived declaration did not override base metadata");
						if (Object.hasOwn(counts, "nativeMethod") || Object.hasOwn(counts, "staticMethod")) {
							throw new Error("Native or static methods leaked into instance metadata");
						}
					}).catch(error => { console.error(error); process.exitCode = 1; });
				}
			}
			"""
		)

	def test_default_class_records_source_for_native_resource_construction(self):
		self.run_compiler_fixture(
			r"""
			const forms = new Map([
				["named", "export default class Named extends Base { value = 7; }"],
				["anonymous", "export default class extends Base { value = 7; }"],
				["assignment", "class Named extends Base { value = 7; } export default Named;"],
				["exported_assignment", "export class Named extends Base { value = 7; } export default Named;"],
				["specifier", "class Named extends Base { value = 7; } export { Named as default };"],
				["forward_specifier", "export { Named as default }; export class Named extends Base { value = 7; }"]
			]);
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", types: [] } })],
				...Array.from(forms, ([name, declaration]) => [`res://scripts/${name}.ts`, `
					class Base {}
					${declaration}
					export class Helper extends Base {}
					export function shadowClass() { class Named extends Base {} return Named; }
				`])
			]);
			const result = runCompiler(files);
			assertOk(result);
			(async () => {
				for (const output of result.outputs) {
					const module = await import("data:text/javascript;base64," + Buffer.from(output.code).toString("base64"));
					const cls = module.default;
					const marker = Symbol.for("__gode.script_path__");
					if (!Object.hasOwn(cls, marker) || cls[marker] !== output.source) {
						throw new Error("Default class has no own source metadata: " + output.source);
					}
					if (new cls().value !== 7) {
						throw new Error("Source metadata changed instance initialization");
					}
					if (Object.hasOwn(module.Helper, marker) || Object.hasOwn(module.shadowClass(), marker)) {
						throw new Error("Source metadata was added to a different class: " + output.source);
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_default_class_source_is_available_during_static_initialization(self):
		self.run_compiler_fixture(
			r"""
			const forms = new Map([
				["named", "export default class Named extends Base { static singleton = new Named();"],
				["anonymous", "export default class extends Base { static singleton: Base = new this();"],
				["assignment", "class Named extends Base { static singleton = new Named();"],
				["specifier", "class Named extends Base { static singleton = new Named();"]
			]);
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", types: [] } })],
				...Array.from(forms, ([name, declaration]) => [`res://scripts/${name}.ts`, `
					class Base {
						constructionPath: string | undefined;
						constructor() {
							const ctor = new.target as any;
							const marker = Symbol.for("__gode.script_path__");
							this.constructionPath = Object.prototype.hasOwnProperty.call(ctor, marker) ? ctor[marker] : undefined;
						}
					}
					${declaration}
						static blockInstance: Base;
						static { this.blockInstance = new this(); }
						value = 7;
					}
					${name === "assignment" ? "export default Named;" : name === "specifier" ? "export { Named as default };" : ""}
				`])
			]);
			const result = runCompiler(files);
			assertOk(result);
			(async () => {
				for (const output of result.outputs) {
					const { default: cls } = await import("data:text/javascript;base64," + Buffer.from(output.code).toString("base64"));
					for (const instance of [cls.singleton, cls.blockInstance, new cls()]) {
						if (instance.constructionPath !== output.source || instance.value !== 7) {
							throw new Error("Construction ran before source metadata or changed field initialization: " + output.source);
						}
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_default_subclass_installs_own_source_before_static_construction(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", types: [] } })],
				["res://scripts/base.ts", `
					class NativeResource {
						constructionPath: string;
						constructor() { this.constructionPath = (new.target as any)[Symbol.for("__gode.script_path__")]; }
					}
					export default class Parent extends NativeResource {}
				`],
				["res://scripts/child.ts", `
					import Parent from './base';
					class Child extends Parent {
						static singleton = new Child();
						static blockInstance: Child;
						static { this.blockInstance = new this(); }
					}
					export { Child as default };
				`]
			]);
			const result = runCompiler(files);
			assertOk(result);
			const baseOutput = result.outputs.find(output => output.source.endsWith("base.ts"));
			const childOutput = result.outputs.find(output => output.source.endsWith("child.ts"));
			const baseUrl = "data:text/javascript;base64," + Buffer.from(baseOutput.code).toString("base64");
			const childCode = childOutput.code.replace('"./base.js"', JSON.stringify(baseUrl)).replace("'./base.js'", JSON.stringify(baseUrl));
			(async () => {
				const { default: Parent } = await import(baseUrl);
				const { default: Child } = await import("data:text/javascript;base64," + Buffer.from(childCode).toString("base64"));
				const marker = Symbol.for("__gode.script_path__");
				if (!Object.hasOwn(Child, marker) || Child[marker] !== childOutput.source || Parent[marker] !== baseOutput.source) {
					throw new Error("Subclass source metadata was inherited or overwrote its parent");
				}
				for (const instance of [Child.singleton, Child.blockInstance, new Child()]) {
					if (instance.constructionPath !== childOutput.source) {
						throw new Error("Subclass construction used the parent script path");
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_runtime_preserves_wrapper_identity_and_isolates_failed_groups(self):
		subprocess.run(["node", "--experimental-vm-modules", "--expose-gc", str(ROOT / "test/hot_reload.cjs")],
			cwd=ROOT, check=True, capture_output=True, text=True)

	def test_reload_fields_follow_nested_type_only_dependencies(self):
		self.run_compiler_fixture(r"""
			const assert = require('node:assert/strict');
			function compile(type) {
				const result = runCompiler(new Map([
					["res://addons/gode/types/godot.d.ts", godotSignalTypes],
					["res://scripts/types.ts", "export interface Column { height: " + type + " }"],
					["res://scripts/root.ts", `import type {Column} from './types';
						import {Resource, type Signal} from 'godot';
						class Middle extends Resource { #hidden = 1; private x = 2; }
						class Other { field = 1; }
						export default class Root extends Middle {
							items = new Map<string, Column>();
							flag = false;
							sig!: Signal<() => void>;
							unknown!: unknown;
						}`]
				]));
				assertOk(result);
				const code = result.outputs.find(o => o.source === 'res://scripts/root.ts').code;
				assert.match(code, /__gode_reload/);
				const classes = Array.from(code.matchAll(/Symbol\.for\("__gode.reload__"\)\]\s*=\s*(".*");/g),
					m => JSON.parse(JSON.parse(m[1])));
				assert.equal(classes.length, 2);
				assert.equal(classes[0].private, true);
				const fields = Object.fromEntries(classes[1].fields);
				assert.equal(fields.unknown, null);
				assert.ok(!('sig' in fields) && fields.flag && fields.items);
				return fields.items;
			}
			assert.notEqual(compile("string"), compile("number"));
		""")

	def test_native_signal_declarations_preserve_binding_without_changing_other_fields(self):
		self.run_compiler_fixture(
			r"""
			const results = [];
			for (const target of ["ES2022", "ES2015"]) {
				for (const useDefineForClassFields of [true, false]) {
					const path = `res://scripts/signal_${target}_${useDefineForClassFields}.ts`;
					const files = new Map([
						["res://tsconfig.json", JSON.stringify({ compilerOptions: { target, useDefineForClassFields, types: [] } })],
						["res://addons/gode/types/godot.d.ts", godotSignalTypes],
						[path, `
							import { Resource, type Signal } from 'godot';
							export const bound: Signal<() => void> = { emit() {} };
							export const explicit: Signal<() => void> = { emit() {} };
							export const decorated: string[] = [];
							function observe(_target: any, name: string) { decorated.push(name); }
							class Base extends Resource {
								constructor() {
									super();
									Object.assign(this, { completed: bound, optional: bound, declared: bound, ordinary: 42, initialized: bound });
								}
							}
							class Script extends Base {
								@observe completed!: Signal<() => void>;
								optional?: Signal<() => void>;
								declare declared: Signal<() => void>;
								initialized: Signal<() => void> = explicit;
								ordinary!: number;
								value = 7;
								static completed: Signal<() => void>;
								static initialized: Signal<() => void> = explicit;
								seenInConstructor: Signal<() => void>;
								constructor() { super(); this.seenInConstructor = this.completed; }
							}
							export { Script as default };
							export class Helper extends Base { completed!: Signal<() => void>; }
						`]
					]);
					const result = runCompiler(files);
					assertOk(result);
					results.push({ output: result.outputs[0], target, useDefineForClassFields });
				}
			}
			(async () => {
				for (const { output, target, useDefineForClassFields } of results) {
					const module = await import("data:text/javascript;base64," + Buffer.from(withGodotResourceMock(output.code)).toString("base64"));
					const cls = module.default;
					const instance = new cls();
					if ([instance.completed, instance.optional, instance.declared, instance.seenInConstructor].some(signal => signal !== module.bound)) {
						throw new Error("A Signal declaration replaced the native binding: " + output.source);
					}
					if (instance.initialized !== module.explicit || cls.initialized !== module.explicit || instance.value !== 7) {
						throw new Error("Signal handling changed explicit field initializers");
					}
					if (instance.ordinary !== (useDefineForClassFields ? undefined : 42) ||
							new module.Helper().completed !== (useDefineForClassFields ? undefined : module.bound) ||
							Object.hasOwn(cls, "completed") !== (target === "ES2022" && useDefineForClassFields)) {
						throw new Error("Signal handling changed ordinary, helper, or static field semantics");
					}
					if (JSON.stringify(module.decorated) !== JSON.stringify(["completed"])) {
						throw new Error("Signal declaration lost its decorator");
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_ordinary_signal_fields_keep_typescript_initialization_semantics(self):
		self.run_compiler_fixture(
			r"""
			const forms = new Map([
				["local_signal", `
					interface Signal<T> { emit: T; }
					class Base { constructor() { Object.assign(this, { completed: bound }); } }
				`],
				["native_type_only", `
					import type { Signal } from 'godot';
					class Base { constructor() { Object.assign(this, { completed: bound }); } }
				`],
				["native_implements_only", `
					import type { GodotObject, Signal } from 'godot';
					class Base implements GodotObject { constructor() { Object.assign(this, { completed: bound }); } }
				`],
				["native_merged_interface", `
					import type { Resource, Signal } from 'godot';
					interface Pretend extends Resource {}
					class Pretend { constructor() { Object.assign(this, { completed: bound }); } }
					class Base extends Pretend {}
				`],
				["native_merged_interface_with_base", `
					import type { Resource, Signal } from 'godot';
					interface Pretend extends Resource {}
					class OrdinaryBase { constructor() { Object.assign(this, { completed: bound }); } }
					class Pretend extends OrdinaryBase {}
					class Base extends Pretend {}
				`],
				["native_class_names", `
					interface Signal<T> { emit: T; }
					class GodotObject { constructor() { Object.assign(this, { completed: bound }); } }
					class Resource extends GodotObject {}
					class Base extends Resource {}
				`]
			]);
			const results = [];
			for (const target of ["ES2022", "ES2015"]) {
				for (const useDefineForClassFields of [true, false]) {
					const files = new Map([
						["res://tsconfig.json", JSON.stringify({ compilerOptions: { target, useDefineForClassFields, types: [] } })],
						["res://addons/gode/types/godot.d.ts", godotSignalTypes],
						...Array.from(forms, ([name, base]) => [`res://scripts/${name}_${target}_${useDefineForClassFields}.ts`, `
							${base}
							export const bound: Signal<() => void> = { emit() {} };
							export default class Ordinary extends Base { completed!: Signal<() => void>; }
						`])
					]);
					const result = runCompiler(files);
					assertOk(result);
					for (const output of result.outputs) results.push({ output, useDefineForClassFields });
				}
			}
			(async () => {
				for (const { output, useDefineForClassFields } of results) {
					const module = await import("data:text/javascript;base64," + Buffer.from(output.code).toString("base64"));
					const expected = useDefineForClassFields ? undefined : module.bound;
					if (new module.default().completed !== expected) {
						throw new Error("Godot signal handling changed an ordinary class field: " + output.source);
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_native_signal_declarations_follow_resolved_godot_inheritance(self):
		self.run_compiler_fixture(
			r"""
			const forms = [
				["alias", "import { Resource as NativeResource, type Signal } from 'godot';", "NativeResource"],
				["namespace", "import * as godot from 'godot'; import type { Signal } from 'godot';", "godot.Resource"],
				["script_base", "import NativeResource from './base'; import type { Signal } from 'godot';", "NativeResource"],
				["generic_script_base", "import { GenericBase } from './base'; import type { Signal } from 'godot';", "GenericBase<number>"],
				["anonymous", "import { Resource, type Signal } from 'godot';", "Resource"]
			];
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: true, types: [] } })],
				["res://addons/gode/types/godot.d.ts", godotSignalTypes],
				["res://scripts/base.ts", "import { Resource } from 'godot'; export default class ScriptBase extends Resource {} export class GenericBase<T> extends Resource { value?: T; }"],
				...Array.from(forms, ([name, imports, base]) => [`res://scripts/${name}.ts`, `
					${imports}
					export const bound: Signal<() => void> = { emit() {} };
					class Base extends ${base} { constructor() { super(); Object.assign(this, { completed: bound }); } }
					export default class ${name === "anonymous" ? "" : "Script"} extends Base { completed!: Signal<() => void>; }
				`])
			]);
			const result = runCompiler(files);
			assertOk(result);
			const baseOutput = result.outputs.find(output => output.source.endsWith("/base.ts"));
			const baseUrl = "data:text/javascript;base64," + Buffer.from(withGodotResourceMock(baseOutput.code)).toString("base64");
			(async () => {
				for (const output of result.outputs.filter(output => !output.source.endsWith("/base.ts"))) {
					const code = withGodotResourceMock(output.code).replace(/from (["'])\.\/base\.js\1/g, "from " + JSON.stringify(baseUrl));
					const module = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
					if (new module.default().completed !== module.bound) {
						throw new Error("Resolved Godot ancestry lost its signal binding: " + output.source);
					}
				}
			})().catch(error => { console.error(error); process.exitCode = 1; });
			"""
		)

	def test_tsconfig_include_exclude_controls_project_roots_and_imported_outputs(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: [
					"src/main.ts",
					"types/**/*.d.ts"
				],
				exclude: ["ignored/**"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://src/main.ts", "import nodeAssert from 'node:assert';\nimport { value } from './included';\nnodeAssert.ok(Buffer);\nexport const doubled = value * 2;\n"],
				["res://src/included.ts", "export const value = 21;\n"],
				["res://types/node-shims.d.ts", "declare module 'node:assert' { const nodeAssert: any; export default nodeAssert; }\ndeclare const Buffer: any;\n"],
				["res://ignored/broken.ts", "const broken: number = 'not a number';\n"]
			]);

			const result = runCompiler(virtualFiles);
			assertOk(result);

			const emitted = result.outputs.map((output) => output.source).sort();
			const expected = ["res://src/included.ts", "res://src/main.ts"];
			if (JSON.stringify(emitted) !== JSON.stringify(expected)) {
				throw new Error(`Unexpected outputs: ${JSON.stringify(emitted)}`);
			}
			if (result.outputs.some((output) => output.source.includes("ignored"))) {
				throw new Error("Excluded TypeScript source was emitted");
			}
			"""
		)

	def test_tsx_sources_are_project_roots_and_jsx_specifiers_rewrite_to_js(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: ["ui/**/*.tsx"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://ui/main.tsx", "import { value } from './component.jsx';\nexport const doubled = value * 2;\n"],
				["res://ui/component.tsx", "export const value = 21;\n"]
			]);

			const result = runCompiler(virtualFiles);
			assertOk(result);

			const emitted = result.outputs.map((output) => output.source).sort();
			const expected = ["res://ui/component.tsx", "res://ui/main.tsx"];
			if (JSON.stringify(emitted) !== JSON.stringify(expected)) {
				throw new Error(`Unexpected TSX outputs: ${JSON.stringify(emitted)}`);
			}
			const main = result.outputs.find((output) => output.source === "res://ui/main.tsx");
			if (!main || !main.code.match(/from ['"]\.\/component\.js['"]/)) {
				throw new Error(`Expected JSX specifier rewritten to JS:\n${main && main.code}`);
			}
			if (main.code.includes("./component.jsx")) {
				throw new Error(`JSX specifier was not rewritten:\n${main.code}`);
			}
			"""
		)

	def test_tsconfig_paths_aliases_are_typechecked_and_rewritten_to_runtime_js(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: [],
					baseUrl: ".",
					paths: {
						"@app/*": ["src/*"]
					}
				},
				include: ["src/**/*.ts"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://src/main.ts", "import { value } from '@app/included';\nexport { value as exportedValue } from '@app/included';\nexport async function load() { return (await import('@app/included')).value; }\nexport const doubled = value * 2;\n"],
				["res://src/included.ts", "export const value = 21;\n"]
			]);

			const result = runCompiler(virtualFiles);
			assertOk(result);

			const main = result.outputs.find((output) => output.source === "res://src/main.ts");
			if (!main) {
				throw new Error("main.ts was not emitted");
			}
			if (main.code.includes("@app/included")) {
				throw new Error(`Path alias was not rewritten:\n${main.code}`);
			}
			const rewrittenStaticImports = [...main.code.matchAll(/from ['"]\.\/included\.js['"]/g)];
			if (rewrittenStaticImports.length < 2 || !main.code.match(/import\(['"]\.\/included\.js['"]\)/)) {
				throw new Error(`Expected rewritten relative JS imports:\n${main.code}`);
			}
			const deprecatedBaseUrl = result.diagnostics.find((diagnostic) => diagnostic.code === 5101);
			if (deprecatedBaseUrl) {
				throw new Error(`baseUrl deprecation was not suppressed: ${deprecatedBaseUrl.message}`);
			}
			"""
		)

	def test_bare_npm_package_types_are_resolved_without_rewriting_runtime_imports(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: ["scripts/**/*.ts"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://addons/gode/types/godot.d.ts", "declare module 'godot' { export class Node {} }\n"],
				["res://scripts/main.ts", "import { Node } from 'godot';\nimport { answer } from 'demo-package';\nimport { legacyAnswer } from 'legacy-package';\nexport default class Demo extends Node { async _ready(): Promise<void> { const mod = await import('demo-package'); console.log(answer, legacyAnswer, mod.answer); } }\n"],
				["res://node_modules/demo-package/package.json", JSON.stringify({
					name: "demo-package",
					type: "module",
					exports: {
						".": {
							types: "./dist/index.d.ts",
							import: "./dist/index.js"
						}
					},
					types: "./dist/index.d.ts"
				})],
				["res://node_modules/demo-package/dist/index.d.ts", "export declare const answer: number;\n"],
				["res://node_modules/legacy-package/package.json", JSON.stringify({
					name: "legacy-package",
					type: "module",
					types: "dist/index.d.ts",
					module: "dist/index.js"
				})],
				["res://node_modules/legacy-package/dist/index.d.ts", "export declare const legacyAnswer: number;\n"]
			]);

			const result = runCompiler(virtualFiles);
			assertOk(result);

			const main = result.outputs.find((output) => output.source === "res://scripts/main.ts");
			if (!main) {
				throw new Error("main.ts was not emitted");
			}
			if (!main.code.includes("from 'demo-package'") && !main.code.includes('from "demo-package"')) {
				throw new Error(`Bare static package specifier was rewritten:\n${main.code}`);
			}
			if (!main.code.includes("import('demo-package')") && !main.code.includes('import("demo-package")')) {
				throw new Error(`Bare dynamic package specifier was rewritten:\n${main.code}`);
			}
			"""
		)

	def test_bare_npm_package_subpath_export_patterns_are_resolved(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: ["scripts/**/*.ts"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://addons/gode/types/godot.d.ts", "declare module 'godot' { export class Node {} }\n"],
				["res://scripts/main.ts", "import { Node } from 'godot';\nimport { tool } from 'pattern-package/tools/format';\nexport default class Demo extends Node { _ready(): void { console.log(tool); } }\n"],
				["res://node_modules/pattern-package/package.json", JSON.stringify({
					name: "pattern-package",
					type: "module",
					exports: {
						"./tools/*": {
							types: "./dist/tools/*.d.ts",
							import: "./dist/tools/*.js"
						}
					}
				})],
				["res://node_modules/pattern-package/dist/tools/format.d.ts", "export declare const tool: string;\n"]
			]);

			const result = runCompiler(virtualFiles);
			assertOk(result);

			const main = result.outputs.find((output) => output.source === "res://scripts/main.ts");
			if (!main) {
				throw new Error("main.ts was not emitted");
			}
			if (!main.code.includes("from 'pattern-package/tools/format'") && !main.code.includes('from "pattern-package/tools/format"')) {
				throw new Error(`Bare package subpath specifier was rewritten:\n${main.code}`);
			}
			"""
		)

	def test_bare_npm_package_exports_do_not_fall_back_to_hidden_subpaths(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: ["scripts/**/*.ts"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://addons/gode/types/godot.d.ts", "declare module 'godot' { export class Node {} }\n"],
				["res://scripts/main.ts", "import { Node } from 'godot';\nimport { hidden } from 'sealed-package/hidden';\nexport default class Demo extends Node { _ready(): void { console.log(hidden); } }\n"],
				["res://node_modules/sealed-package/package.json", JSON.stringify({
					name: "sealed-package",
					type: "module",
					exports: {
						"./allowed": {
							types: "./dist/allowed.d.ts",
							import: "./dist/allowed.js"
						}
					}
				})],
				["res://node_modules/sealed-package/hidden.d.ts", "export declare const hidden: string;\n"],
				["res://node_modules/sealed-package/dist/allowed.d.ts", "export declare const allowed: string;\n"]
			]);

			const result = runCompiler(virtualFiles);
			if (result.ok) {
				throw new Error("Expected sealed package subpath import to fail");
			}
			if (!result.diagnostics.some((diagnostic) => diagnostic.code === 2307)) {
				throw new Error(`Expected TS2307 for hidden package subpath:\n${JSON.stringify(result.diagnostics, null, 2)}`);
			}
			"""
		)

	def test_relative_specifiers_cannot_escape_resource_root(self):
		self.run_compiler_fixture(
			r"""
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					types: []
				},
				include: ["src/**/*.ts"]
			};

			const virtualFiles = new Map([
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", "export {};\n"],
				["res://src/main.ts", "import { value } from '../../included';\nexport const doubled = value * 2;\n"],
				["res://included.ts", "export const value = 21;\n"]
			]);

			const result = runCompiler(virtualFiles);
			if (result.ok) {
				throw new Error("Import escaping res:// root should not compile");
			}
			const missingModule = result.diagnostics.find((diagnostic) => {
				return diagnostic.code === 2307 && diagnostic.message.includes("../../included");
			});
			if (!missingModule) {
				throw new Error(`Expected missing module diagnostic:\n${JSON.stringify(result.diagnostics, null, 2)}`);
			}
			const main = result.outputs.find((output) => output.source === "res://src/main.ts");
			if (main && main.code.includes("../included.js")) {
				throw new Error(`Escaping import was rewritten:\n${main.code}`);
			}
			"""
		)

	def test_global_class_and_tool_decorator_typings_match_class_usage(self):
		self.run_compiler_fixture(
			r"""
			const globalsDts = fs.readFileSync(`${projectRoot}/example/addons/gode/types/globals.d.ts`, "utf8");
			const tsconfig = {
				compilerOptions: {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					strict: true,
					isolatedModules: true,
					experimentalDecorators: true,
					types: []
				},
				include: ["addons/gode/types/**/*.d.ts", "scripts/**/*.ts"]
			};

			const baseFiles = [
				["res://tsconfig.json", JSON.stringify(tsconfig)],
				["res://addons/gode/types/globals.d.ts", globalsDts],
				["res://addons/gode/types/godot.d.ts", "declare module 'godot' { export class Node3D {} export type VariantArgument = unknown; }\n"]
			];

			const ok = runCompiler(new Map([
				...baseFiles,
				["res://scripts/ok.ts", "import { Node3D } from 'godot';\n@GlobalClass\nexport default class EnemySpawner extends Node3D {}\n@GlobalClass()\nexport class NamedSpawner extends Node3D {}\n@Tool\nexport class ToolScript extends Node3D {}\n@Tool()\nexport class ToolScriptFactory extends Node3D {}\n"]
			]));
			assertOk(ok);

			const methodMisuse = runCompiler(new Map([
				...baseFiles,
				["res://scripts/bad_method.ts", "class Bad { @GlobalClass method(): void {} }\n"]
			]));
			if (methodMisuse.ok) {
				throw new Error("@GlobalClass should not type-check on methods");
			}

			const argsMisuse = runCompiler(new Map([
				...baseFiles,
				["res://scripts/bad_args.ts", "import { Node3D } from 'godot';\n@Tool('unsupported')\nexport class BadTool extends Node3D {}\n"]
			]));
			if (argsMisuse.ok) {
				throw new Error("@Tool should not type-check with arguments");
			}
			"""
		)


if __name__ == "__main__":
	unittest.main()
