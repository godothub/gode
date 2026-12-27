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
				// An excluded dependency still has parent directories on disk.
				const directories = new Set(["res://"]);
				for (const file of virtualFiles.keys()) {
					let end = file.lastIndexOf("/");
					while (end > "res://".length) {
						directories.add(file.slice(0, end));
						end = file.lastIndexOf("/", end - 1);
					}
				}
				fs.existsSync = (filePath) => {
					const normalized = normalize(filePath);
					if (virtualFiles.has(normalized) || directories.has(normalized)) {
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
				fs.statSync = (filePath, ...args) => {
					const name = normalize(filePath);
					if (name.startsWith("res://")) {
						return { isFile: () => virtualFiles.has(name), isDirectory: () => directories.has(name) };
					}
					return realStatSync(filePath, ...args);
				};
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
						.filter(([path]) => path.endsWith(".ts"))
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

	def test_root_scripts_use_the_same_identity_for_discovery_type_check_and_emit(self):
		self.run_compiler_fixture(
			r"""
			const defaults = JSON.parse(fs.readFileSync(projectRoot + "/example/addons/gode/config/tsconfig.json", "utf8"));
			const files = new Map([
				["res://tsconfig.json", JSON.stringify(defaults)],
				["res://Node2d.ts", "import { spin } from './scripts/child'; export const result = spin;"],
				["res://SpinSprite.ts", "export const speed: Speed = 42;"],
				["res://types.d.ts", "type Speed = number;"],
				["res://scripts/child.ts", "export { speed as spin } from '../SpinSprite';"],
				["res://scripts/SpinSprite.ts", "export const speed = 0;"]
			]);
			const listing = new Map([
				["res://", { files: ["Node2d.ts", "SpinSprite.ts", "types.d.ts", "tsconfig.json"], directories: ["scripts"] }],
				["res://scripts", { files: ["child.ts", "SpinSprite.ts"], directories: [] }]
			]);
			const discovered = runCompiler(files, null, name => listing.get(name));
			assertOk(discovered);
			const paths = [...files.keys()].filter(name => name.endsWith(".ts")).sort();
			if (JSON.stringify(discovered.files) !== JSON.stringify(paths)) {
				throw new Error("Wrong project roots: " + JSON.stringify(discovered));
			}
			for (const config of [defaults, {
				compilerOptions: { ...defaults.compilerOptions, rootDir: ".", outDir: "dist" },
				files: paths.map(name => name.slice(6))
			}]) {
				files.set("res://tsconfig.json", JSON.stringify(config));
				const result = runCompiler(files, new Set(discovered.files));
				assertOk(result);
				const emitted = new Map(result.outputs.map(o => [o.source, o.code]));
				if (emitted.size !== 4 || result.outputs.length !== 4 ||
						!emitted.get("res://Node2d.ts").includes("./scripts/child.js") ||
						!emitted.get("res://scripts/child.ts").includes("../SpinSprite.js")) {
					throw new Error("Root imports were lost or duplicated: " + [...emitted.keys()]);
				}
				for (const [source, code] of emitted) {
					const map = JSON.parse(Buffer.from(code.split("base64,").at(-1), "base64"));
					if (map.sources.length !== 1 || map.sourceRoot + map.sources[0] !== source ||
							map.file !== source.split("/").at(-1).replace(/\.ts$/, ".js") ||
							map.sourcesContent[0] !== files.get(source)) {
						throw new Error("Invalid inline map for " + source + ": " + JSON.stringify(map));
					}
				}
				if (result.inputs.some(input => !input.path.startsWith("res://") || input.path.endsWith(".ts.ts"))) {
					throw new Error("A compiler path leaked into the Godot cache");
				}
			}
			"""
		)

	def test_root_diagnostics_and_declaration_references_use_resource_names(self):
		self.run_compiler_fixture(
			r"""
			const name = "入口 文件.ts";
			const resource = "res://" + name;
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({
					compilerOptions: { types: [], skipLibCheck: true },
					files: ["scripts/uses.ts", name, "missing.ts"]
				})],
				["res://env.d.ts", "declare const current: number;"],
				["res://scripts/uses.ts", '/// <reference path="../env.d.ts" />\nexport const value = current;'],
				[resource, 'export const tag: "expected" = "/env.d.ts";']
			]);
			const roots = runCompiler(files, null, () => ({ files: [], directories: [] }));
			assertOk(roots);
			if (roots.files.includes("res://missing.ts")) throw new Error("Missing file selected for a native read");
			const result = runCompiler(files, new Set(roots.files));
			const missing = result.diagnostics.find(d => d.code === 6053);
			const type = result.diagnostics.find(d => d.code === 2322);
			if (result.ok || result.diagnostics.length !== 2 || !missing?.message.includes("res://missing.ts") ||
					type?.file !== resource || type.line !== 1 || !type.message.includes('"/env.d.ts"')) {
				throw new Error("Wrong resource diagnostics: " + JSON.stringify(result.diagnostics));
			}
			if (!result.inputs.some(i => i.path === "res://env.d.ts" && i.source === files.get(i.path)) ||
					!result.inputs.some(i => i.path === "res://missing.ts" && !i.exists)) {
				throw new Error("Root declaration or failed lookup was not tracked");
			}
			files.set("res://missing.ts", "export {};");
			const reference = '/// <reference path="res://env.d.ts" />\nexport const value = current;';
			files.set("res://scripts/uses.ts", reference);
			files.set(resource, "export const tag: number = current;");
			const fixed = runCompiler(files, new Set(["res://scripts/uses.ts", resource, "res://missing.ts"]));
			assertOk(fixed);
			if (!fixed.outputs.some(o => o.source === resource)) throw new Error("Missing root script output");
			const script = fixed.outputs.find(o => o.source === "res://scripts/uses.ts");
			const map = JSON.parse(Buffer.from(script.code.split("base64,").at(-1), "base64"));
			if (map.sourcesContent[0] !== reference) throw new Error("Reference metadata changed the source text");
			"""
		)

	def test_local_paths_do_not_silently_fall_back_to_files_in_the_project_root(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://shared.ts", "export const value = 1;"],
				["res://src/main.ts", "export { value } from '../shared.ts';"]
			]);
			for (const name of ["../shared.ts", "C:\\outside\\shared.ts", "user://shared.ts"]) {
				files.set("res://tsconfig.json", JSON.stringify({ files: [name] }));
				const result = runCompiler(files);
				if (result.ok || result.outputs.length || !result.diagnostics.some(d =>
						d.file === "res://tsconfig.json" && d.message.includes(name))) {
					throw new Error("Invalid project file fell back to a local script: " + JSON.stringify(result.diagnostics));
				}
			}
			files.set("res://index.ts", "export const value = 1;");
			files.set("res://shared.ts", "export { value } from '..';");
			files.set("res://tsconfig.json", JSON.stringify({files: ["shared.ts"]}));
			if (!runCompiler(files).diagnostics.some(d => d.code === 2307 && d.file === "res://shared.ts")) {
				throw new Error("A parent-directory import resolved to the root index");
			}
			files.set("res://shared.ts", "export const value = 1;");
			files.set("res://tsconfig.json", JSON.stringify({ extends: "./config/base.json" }));
			files.set("res://config/base.json", JSON.stringify({ compilerOptions: { baseUrl: "../.." } }));
			if (!runCompiler(files).diagnostics.some(d => d.file === "res://config/base.json" && d.message.includes("baseUrl"))) {
				throw new Error("An inherited path escaped its project");
			}
			files.set("res://config/base.json", JSON.stringify({
				compilerOptions: {
					allowImportingTsExtensions: true, noEmit: true,
					paths: { "alias/sub/*": ["./*"], "@/*": ["./*", "./sub/*"] }
				},
				files: ["../src\\main.ts"]
			}));
			const valid = runCompiler(files);
			assertOk(valid);
			if (!valid.outputs.find(o => o.source === "res://src/main.ts")?.code.includes("../shared.js")) {
				throw new Error("Valid parent import was not emitted");
			}
			files.set("res://src/main.ts", "export { value } from '@/../../shared';");
			assertOk(runCompiler(files));
			for (const specifier of ["res://../shared", "../../shared", "alias/sub/../../shared", "@/../../../shared"]) {
				files.set("res://src/main.ts", "export { value } from '" + specifier + "';");
				const invalid = runCompiler(files);
				if (invalid.ok || !invalid.diagnostics.some(d => d.code === 2307 && d.message.includes(specifier)) ||
						invalid.outputs.some(o => o.code.includes("../shared.js"))) {
					throw new Error("Import escaped the project: " + JSON.stringify(invalid.diagnostics));
				}
			}
			files.set("res://src/main.ts", '/// <reference path="../../shared.ts" />\nexport {};');
			const reference = runCompiler(files);
			if (reference.ok || !reference.diagnostics.some(d => d.file === "res://src/main.ts" && d.line === 1)) {
				throw new Error("A reference escaped the project: " + JSON.stringify(reference.diagnostics));
			}
			"""
		)

	def test_checked_resolutions_drive_imports_reexports_and_dynamic_imports(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({
					compilerOptions: { types: [], rootDirs: ["src", "generated"], paths: {"@root": ["./shared.ts"], "@lazy": ["./lazy"]} },
					files: ["src/main.ts", "generated/dep.ts", "shared.ts", "src/local.ts"]
				})],
				["res://generated/dep.ts", "export const n = 42;"],
				["res://shared.ts", "export const shared = 7;"],
				["res://lazy.ts", "export const lazy = 3;"],
				["res://src/local.ts", "export const local = 1;"],
				["res://src/main.ts", [
					"import { n } from './dep';",
					"export { n } from './dep';",
					"export const load = () => import('./dep');",
					"export const lazy = () => import(('@lazy' as const));",
					"export { shared } from '@root';",
					"export { local } from 'res://src/local';",
					"export const str = './dep';",
					"export const read = (path: string) => import(path);",
					"export const answer = n;"
				].join("\n")]
			]);
			const result = runCompiler(files, new Set(["res://src/main.ts"]));
			assertOk(result);
			const code = result.outputs.find(o => o.source === "res://src/main.ts").code;
			if (!code.includes("../lazy.js") || !result.outputs.some(o => o.source === "res://lazy.ts") ||
					result.modules["res://src/main.ts"].imports["@lazy"] !== "res://lazy.ts") {
				throw new Error("A wrapped literal import was not included in the project:\n" + code);
			}
			if (code.split("../generated/dep.js").length !== 4 || !code.includes("../shared.js") ||
					!code.includes("./local.js") || !code.includes("'./dep'") || !code.includes("import(path)")) {
				throw new Error("Emitted imports disagree with the checked program:\n" + code);
			}
			const config = JSON.parse(files.get("res://tsconfig.json"));
			config.compilerOptions.baseUrl = "res://";
			config.compilerOptions.rootDirs = ["res://src", "res://generated"];
			config.compilerOptions.paths["@root"] = ["res://shared.ts"];
			files.set("res://tsconfig.json", JSON.stringify(config));
			const resources = runCompiler(files);
			assertOk(resources);
			if (JSON.stringify(resources.outputs) !== JSON.stringify(result.outputs)) {
				throw new Error("Equivalent resource paths changed the generated code");
			}
			files.set("res://src/dep.ts", "export const n = 2;");
			const next = runCompiler(files);
			assertOk(next);
			const updated = next.outputs.find(o => o.source === "res://src/main.ts").code;
			if (updated.includes("../generated/dep.js") || updated.split("./dep.js").length !== 4) {
				throw new Error("Resolution was reused across compiles:\n" + updated);
			}
			files.delete("res://lazy.ts");
			const missing = runCompiler(files);
			if (missing.ok || !missing.diagnostics.some(d => d.file === "res://src/main.ts" && d.message.includes("@lazy"))) {
				throw new Error("A missing wrapped import was left for runtime");
			}
			"""
		)

	def test_runtime_imports_require_executable_modules(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ files: ["main.ts"] })],
				["res://main.ts", "import type { Value } from './dep.mjs'; export const result: Value = 42;"],
				["res://dep.mts", "export type Value = number; export const value = 42;"]
			]);
			const types = runCompiler(files);
			assertOk(types);
			if (types.outputs.length !== 1 || types.outputs[0].code.includes("dep.mjs")) {
				throw new Error("A type-only import was retained at runtime");
			}
			files.set("res://main.ts", "export { value } from './dep.mjs';");
			const runtime = runCompiler(files);
			if (runtime.ok || !runtime.diagnostics.some(d => d.file === "res://main.ts" && d.message.includes("res://dep.mts"))) {
				throw new Error("Unsupported runtime dependency passed: " + JSON.stringify(runtime.diagnostics));
			}
			files.set("res://main.ts", "export { value } from './api';");
			files.set("res://api.d.ts", "export declare const value: number;");
			const missing = runCompiler(files);
			if (missing.ok || !missing.diagnostics.some(d => d.file === "res://main.ts" && d.message.includes("api.js"))) {
				throw new Error("A local declaration was accepted as executable code");
			}
			files.set("res://tsconfig.json", JSON.stringify({
				files: ["main.ts"], compilerOptions: { paths: { "@api": ["./api"] } }
			}));
			files.set("res://main.ts", "export { value } from '@api';");
			const aliased = runCompiler(files);
			if (aliased.ok || !aliased.diagnostics.some(d => d.file === "res://main.ts" && d.message.includes("api.js"))) {
				throw new Error("A local declaration alias was accepted as executable code");
			}
			files.set("res://api.js", "export const value = 42;");
			const paired = runCompiler(files);
			assertOk(paired);
			if (!paired.outputs[0].code.includes("./api.js")) throw new Error("Missing JS implementation");
			files.set("res://tsconfig.json", JSON.stringify({
				files: ["main.ts"], compilerOptions: { paths: { "external-api": ["./shim"] } }
			}));
			files.set("res://shim.d.ts", "export declare const value: number;");
			files.set("res://node_modules/external-api/index.js", "export const value = 42;");
			files.set("res://main.ts", "export { value } from 'external-api';");
			const external = runCompiler(files);
			assertOk(external);
			if (!external.outputs[0].code.includes("external-api")) throw new Error("A package type shim replaced the package");
			"""
		)

	def test_explicit_imports_are_emitted_when_not_discovered_as_roots(self):
		self.run_compiler_fixture(
			r"""
			const files = new Map([
				["res://tsconfig.json", JSON.stringify({ extends: "./config/base.json" })],
				["res://config/base.json", JSON.stringify({
					compilerOptions: { baseUrl: "..", paths: { "@deps/*": ["ignored/*"] } },
					include: ["../src/main.ts"]
				})],
				["res://src/main.ts", [
					"import { value } from '@deps/dep';",
					"export { value as other } from '../ignored/dep';",
					"export const load = () => import('@deps/dep');",
					"export const result = value;"
				].join("\n")],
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
			const main = result.outputs.find(o => o.source === "res://src/main.ts");
			if (main.code.split("../ignored/dep.js").length !== 4 || result.diagnostics.some(d => d.code === 5101)) {
				throw new Error("Aliases and relative imports must point at the same emitted dependency");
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
				["res://config/base.json", JSON.stringify({ include: ["../src/**/*", "../missing/**/*.ts"], exclude: ["../src/excluded/**"] })],
				["res://src/main.ts", "export const value = 1;"],
				["res://src/ignored.tsx", "invalid typescript"],
				["res://src/ignored/.gdignore", ""],
				["res://src/ignored/broken.ts", "invalid typescript"],
				["res://src/nested/project.godot", "config_version=5"],
				["res://.gdignore", ""]
			]);
			const entries = new Map([
				["res://", { files: ["tsconfig.json"], directories: ["config", "src"] }],
				["res://config", { files: ["base.json"], directories: [] }],
				["res://src", { files: ["main.ts", "ignored.tsx"], directories: ["excluded", "ignored", "nested"] }],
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
