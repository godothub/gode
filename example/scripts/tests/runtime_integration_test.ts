import { testVectorValues } from "./vector_values.js";
import RuntimeConstructedResource from "./runtime_constructed_resource.js";
import RuntimeAssignmentResource from "./runtime_assignment_resource.js";
import RuntimeExportClauseResource from "./runtime_export_clause_resource.js";
import RuntimeStaticResource from "./runtime_static_resource.js";
import nodeAssert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import * as GodotModule from "godot";
import { AudioStreamWAV, Button, Color, DisplayServer, Engine, GD, GDArray, GDDictionary, GDString, GodotObject, Image, ImageTexture, MultiMesh, Node, PackedByteArray, PackedFloat64Array, PackedInt64Array, PackedFloat32Array, PackedInt32Array, PackedScene, PackedStringArray, PackedVector3Array, PropertyHint, PropertyHint as PropertyHintAlias, QuadMesh, Resource, ResourceLoader, ResourceSaver, StyleBoxFlat, type VariantArgument, VariantType, Vector2, Vector2i, Vector3, VideoStreamPlayback, WeakRef as GodotWeakRef } from "godot";
import cjsFixture, { makeCommonPayload } from "./commonjs_fixture.cjs";
import type RuntimeArrayResource from "./runtime_array_resource.js";
import type RuntimeExternalResource from "./runtime_external_resource.js";
import type RuntimeResourceAlias from "./runtime_array_resource.js";
import * as RuntimeBaseModule from "./runtime_base_test.js";
import type { RuntimeImportedGenericArray, RuntimeImportedGenericDictionary, RuntimeImportedLevel, RuntimeImportedResourceMap as ImportedResourceMapAlias, RuntimeImportedSingleLevel } from "./runtime_export_types.js";
import type * as RuntimeExportTypes from "./runtime_export_types.js";
import { buildRuntimePayload, moduleMarker, waitForEventLoopTurn } from "./runtime_helpers.js";

v8.setFlagsFromString("--expose-gc");
const forceGarbageCollection = vm.runInNewContext("gc") as () => void;
const GODOT_OK = 0;
const VARIANT_TYPE_NIL = 0;
const VARIANT_TYPE_INT = 2;
const VARIANT_TYPE_FLOAT = 3;
const VARIANT_TYPE_STRING = 4;
const VARIANT_TYPE_DICTIONARY = 27;
const VARIANT_TYPE_ARRAY = 28;
const VARIANT_TYPE_OBJECT = 24;
const PROPERTY_HINT_NONE = 0;
const PROPERTY_HINT_RANGE = 1;
const PROPERTY_HINT_ENUM = 2;
const PROPERTY_HINT_TYPE_STRING = 23;
const PROPERTY_HINT_ARRAY_TYPE = 31;
const PROPERTY_HINT_RESOURCE_TYPE = 17;
const PROPERTY_HINT_NODE_TYPE = 34;
const RUNTIME_ARRAY_RESOURCE_SCRIPT_PATH = "res://scripts/tests/runtime_array_resource.ts";

interface RuntimeExportInterfaceArrayElement {
	label: string;
	amount: number;
	enabled: boolean;
	tags: string[];
	metadata: Record<string, number>;
}

function assert(condition: boolean, message: string): void {
	if (!condition) {
		throw new Error(message);
	}
}

function assertApprox(actual: number, expected: number, epsilon: number, message: string): void {
	assert(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, got ${actual}`);
}

type GodeLoadEsm = (filepath: string, source: string) => Promise<{ [key: string]: VariantArgument }>;
type GodeCompileEsm = (source: string, filepath: string) => Promise<{ [key: string]: VariantArgument }>;
type RuntimeEditorStringEnum = "idle" | 'running' | null | "done";

export abstract class RuntimeSameFileExportBase extends RuntimeBaseModule.RuntimeIntegrationBase {
	@Export()
	same_file_inherited_label: string = "same-file-base";

	@Export()
	same_file_inherited_count: number = 23;
}

class RuntimeIntegrationTest extends RuntimeSameFileExportBase {
	static signals = {
		test_finished: [
			{ name: "success", type: "bool" },
			{ name: "message", type: "String" },
		],
	} as const;

	static exports = {
		"label": { "type": "String", "hint": 20, "hint_string": "runtime label" },
		"enabled": { "type": "bool", "default": true as const },
		"count": { "type": "int", "default": 7 as const },
		"spawn_offset": { "type": "Vector3" },
		"static_resource_default_first": { "default": null, "type": "Resource" },
		"static_image": { "type": "Image", "default": null },
		"static_number_array": { "type": "Array<number>", "default": [3] as const },
		"static_custom_resource_array": { "type": "ReadonlyArray<RuntimeArrayResource>", "default": [] as const },
		"static_record_dictionary": { "type": "Record<string, number>", "default": { staticValue: 3 } as const },
		"static_resource_dictionary": { "type": "GDDictionary<string, RuntimeArrayResource>", "default": {} as const },
		"static_imported_resource_array": { "type": "RuntimeExportTypes.RuntimeImportedResourceArray", "default": [] as const },
		"static_imported_generic_dictionary": { "type": "RuntimeImportedGenericDictionary<RuntimeArrayResource>", "default": {} as const },
		"static_imported_generic_external_array": { "type": "RuntimeImportedGenericArray<RuntimeExternalResource>", "default": [] as const },
		"static_range_alias": { "type": "float", "hint": PropertyHintAlias.PROPERTY_HINT_RANGE, "hint_string": "0,8,0.5", "default": 2 as const },
		"static_range_namespace": { "type": "float", "hint": GodotModule.PropertyHint.PROPERTY_HINT_RANGE, "hint_string": "0,4,1", "default": 3 as const },
	} satisfies ExportMap;

	label = "runtime" as string;
	enabled = true as boolean;
	count = 7 as number;
	spawn_offset = new Vector3(4, 5, 6) as Vector3;
	static_resource_default_first = null as Resource | null;
	static_image = null as Image | null;
	static_number_array = [3] as Array<number>;
	static_custom_resource_array = [] as ReadonlyArray<RuntimeArrayResource>;
	static_record_dictionary = { staticValue: 3 } as Record<string, number>;
	static_resource_dictionary = {} as Record<string, RuntimeArrayResource>;
	static_imported_resource_array = [] as RuntimeExportTypes.RuntimeImportedResourceArray;
	static_imported_generic_dictionary = {} as Record<string, RuntimeArrayResource>;
	static_imported_generic_external_array = new GDArray() as RuntimeImportedGenericArray<RuntimeExternalResource>;
	static_range_alias = 2 as number;
	static_range_namespace = 3 as number;

	@Export()
	resource_slot: Resource | null = null;

	@Export()
	image_slot: Image | null = null;

	@Export()
	node_slot: Node | null = null;

	@Export()
	editor_array: VariantArgument[] = ["default"];

	@Export()
	editor_number_array: number[] = [];

	@Export()
	editor_custom_resource_array: RuntimeArrayResource[] = [];

	@Export()
	editor_generic_number_array: Array<number> = [];

	@Export()
	editor_map: Map<string, number> = new Map();

	@Export()
	editor_resource_map: Map<string, RuntimeArrayResource> = new Map();

	@Export()
	editor_int_key_map: Map<int, string> = new Map();

	@Export()
	editor_record_dictionary: Record<string, number> = {};

	@Export()
	editor_resource_dictionary: GDDictionary<string, RuntimeArrayResource> = new GDDictionary() as GDDictionary<string, RuntimeArrayResource>;

	@Export()
	editor_generic_resource_array: GDArray<RuntimeArrayResource> = new GDArray() as GDArray<RuntimeArrayResource>;

	@Export()
	editor_readonly_custom_resource_array: ReadonlyArray<RuntimeArrayResource> = [];

	@Export()
	editor_string_enum: RuntimeEditorStringEnum = "idle";

	@Export()
	editor_imported_string_enum: RuntimeImportedLevel = "alpha";

	@Export()
	editor_imported_single_string_enum: RuntimeImportedSingleLevel = "solo";

	@Export()
	editor_string_enum_array: Array<RuntimeEditorStringEnum> = ["idle"];

	@Export()
	editor_imported_default_alias_resource_array: Array<RuntimeResourceAlias> = [];

	@Export()
	editor_imported_resource_map: ImportedResourceMapAlias = new Map();

	@Export()
	editor_imported_generic_resource_array: RuntimeImportedGenericArray<RuntimeArrayResource> = new GDArray() as RuntimeImportedGenericArray<RuntimeArrayResource>;

	@Export()
	editor_imported_generic_external_resource_array: RuntimeImportedGenericArray<RuntimeExternalResource> = new GDArray() as RuntimeImportedGenericArray<RuntimeExternalResource>;

	@Export()
	editor_imported_generic_resource_dictionary: RuntimeImportedGenericDictionary<RuntimeArrayResource> = new GDDictionary() as RuntimeImportedGenericDictionary<RuntimeArrayResource>;

	@Export()
	editor_namespace_alias_resource_array: RuntimeExportTypes.RuntimeImportedResourceArray = [];

	@Export()
	editor_interface_array: RuntimeExportInterfaceArrayElement[] = [];

	@Export()
	editor_mixed_union: "automatic" | number = "automatic";

	@Export()
	editor_mixed_object_union!: Resource | Node;

	@Export({ hint: 20, hint_string: "manual enum hint" })
	editor_explicit_hint_enum: "first" | "second" = "first";

	@Export({ hint: PropertyHint.PROPERTY_HINT_RANGE, hint_string: "0.1,16,0.1,or_greater" })
	editor_range: number = 1;

	@Export({ hint: PropertyHintAlias.PROPERTY_HINT_RANGE, hint_string: "0,8,0.5" })
	editor_range_alias: number = 2;

	@Export(GodotModule.PropertyHint.PROPERTY_HINT_RANGE, "0,4,1")
	editor_range_namespace: number = 3;

	static staticBridgeAdd(left: number, right: number): number {
		return left + right;
	}

	run_test(): void {
		void this.run();
	}

	async run(): Promise<void> {
		try {
			nodeAssert.deepEqual(this.editor_array, [11, "inspector", true]);
			nodeAssert.deepEqual(this.editor_number_array, [0]);
			nodeAssert.equal(this.editor_custom_resource_array.length, 0);
			nodeAssert.deepEqual(this.editor_generic_number_array, [1, 2.5]);
			assert(this.editor_int_key_map instanceof Map, "int-key Dictionary export did not arrive as a Map");
			nodeAssert.equal(this.editor_int_key_map.get(7), "seven");
			nodeAssert.equal(this.editor_record_dictionary.from_gdscript, 8);
			nodeAssert.equal(this.editor_resource_dictionary.size(), 0);
			nodeAssert.equal(this.editor_generic_resource_array.size(), 0);
			nodeAssert.equal(this.editor_readonly_custom_resource_array.length, 0);
			nodeAssert.deepEqual(this.static_number_array, [4, 5.5]);
			nodeAssert.equal(this.static_custom_resource_array.length, 0);
			nodeAssert.equal(moduleMarker, "esm-runtime-helper");
			nodeAssert.equal(path.posix.basename("res://scripts/tests/runtime_integration_test.ts"), "runtime_integration_test.ts");
			nodeAssert.equal(ResourceLoader.exists(RUNTIME_ARRAY_RESOURCE_SCRIPT_PATH, "TypeScriptScript"), true);
			nodeAssert.equal(Number(PropertyHint.PROPERTY_HINT_RANGE), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(PropertyHint[PROPERTY_HINT_RANGE]), "PROPERTY_HINT_RANGE");
			nodeAssert.equal(Number(PropertyHintAlias.PROPERTY_HINT_RANGE), PROPERTY_HINT_RANGE);
			nodeAssert.equal(Number(GodotModule.PropertyHint.PROPERTY_HINT_RANGE), PROPERTY_HINT_RANGE);
			nodeAssert.equal(Number(VariantType.TYPE_FLOAT), VARIANT_TYPE_FLOAT);
			const cacheMode: ResourceLoader.CacheMode = ResourceLoader.CacheMode.CACHE_MODE_REUSE;
			nodeAssert.equal(Number(cacheMode), 1);
			nodeAssert.equal(String(ResourceLoader.CacheMode[1]), "CACHE_MODE_REUSE");

			const esmPayload = buildRuntimePayload("alpha");
			nodeAssert.deepEqual(esmPayload.values, [1, 2, 3]);
			nodeAssert.equal(esmPayload.nested.ok, true);

			const loadEsm = (globalThis as typeof globalThis & { __gode_load_esm?: GodeLoadEsm }).__gode_load_esm;
			if (typeof loadEsm !== "function") {
				throw new Error("__gode_load_esm was not installed");
			}
			const retryPath = "res://scripts/tests/runtime_pending_retry_fixture.js";
			await nodeAssert.rejects(() => loadEsm(retryPath, "export const broken = ;"));
			const retriedModule = await loadEsm(retryPath, "export const recovered = 42;");
			nodeAssert.equal(retriedModule.recovered, 42);
			const reloadedModule = await loadEsm(retryPath, "export const recovered = 84;");
			nodeAssert.equal(reloadedModule.recovered, 84);

			const compileEsm = (globalThis as typeof globalThis & { __gode_compile_esm?: GodeCompileEsm }).__gode_compile_esm;
			if (typeof compileEsm !== "function") {
				throw new Error("__gode_compile_esm was not installed");
			}

			const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), "gode-esm-retry-"));
			try {
				const dependencyPath = path.join(retryDir, "dependency.mjs");
				const rootPath = path.join(retryDir, "root.mjs");
				const rootSource = `export const recovered = (await import(${JSON.stringify(dependencyPath)})).recovered;`;
				fs.writeFileSync(dependencyPath, "throw new Error('dependency failed');\nexport const recovered = 0;\n", "utf8");
				const originalConsoleError = console.error;
				try {
					console.error = () => undefined;
					await nodeAssert.rejects(() => loadEsm(rootPath, rootSource));
				} finally {
					console.error = originalConsoleError;
				}
				fs.writeFileSync(dependencyPath, "export const recovered = 42;\n", "utf8");
				const retriedLinkedModule = await loadEsm(rootPath, rootSource);
				nodeAssert.equal(retriedLinkedModule.recovered, 42);

				const staticDependencyPath = path.join(retryDir, "static_dependency.mjs");
				const staticRootPath = path.join(retryDir, "static_root.mjs");
				const staticRootSource = `import { recovered } from ${JSON.stringify(staticDependencyPath)};\nexport { recovered };\n`;
				fs.writeFileSync(staticDependencyPath, "export const recovered = 101;\n", "utf8");
				const firstStaticModule = await compileEsm(staticRootSource, staticRootPath);
				nodeAssert.equal(firstStaticModule.recovered, 101);
				fs.writeFileSync(staticDependencyPath, "export const recovered = 202;\n", "utf8");
				nodeAssert.equal(fs.readFileSync(staticDependencyPath, "utf8"), "export const recovered = 202;\n");
				const recompiledStaticModule = await compileEsm(staticRootSource, staticRootPath);
				nodeAssert.equal(recompiledStaticModule.recovered, 202);

				const singletonPath = path.join(retryDir, "shared_singleton.mjs");
				const singletonConsumerPath = path.join(retryDir, "singleton_consumer.mjs");
				const singletonSource = "export default class SharedSingleton { static INSTANCE; }\n";
				const singletonConsumerSource = `import SharedSingleton from ${JSON.stringify(singletonPath)};\nexport { SharedSingleton };\n`;
				fs.writeFileSync(singletonPath, singletonSource, "utf8");
				const singletonConsumerModule = await compileEsm(singletonConsumerSource, singletonConsumerPath);
				const canonicalVariantPath = singletonPath.replace(/\\/g, "/");
				const directlyLoadedSingletonModule = await compileEsm(singletonSource, canonicalVariantPath);
				type SingletonClass = { new (): object; INSTANCE?: unknown };
				const importedSingleton = singletonConsumerModule.SharedSingleton as unknown as SingletonClass;
				const directlyLoadedSingleton = directlyLoadedSingletonModule.default as unknown as SingletonClass;
				nodeAssert.equal(importedSingleton, directlyLoadedSingleton);
				directlyLoadedSingleton.INSTANCE = "shared-instance";
				nodeAssert.equal(importedSingleton.INSTANCE, "shared-instance");

				// Loading the same script resource again must keep the class already
				// captured by static imports, including its prototype and static state.
				const repeated = await compileEsm(singletonSource, singletonPath);
				nodeAssert.equal(repeated.default, importedSingleton);
				const Singleton = repeated.default as unknown as SingletonClass;
				nodeAssert.ok(new Singleton() instanceof importedSingleton);

				const basePath = path.join(retryDir, "base.mjs");
				const middlePath = path.join(retryDir, "middle.mjs");
				const leafPath = path.join(retryDir, "leaf.mjs");
				const baseSource = "export default class Base { static value = 1; }";
				const leafSource = "import Middle from './middle.mjs'; export default class Leaf extends Middle {}";
				fs.writeFileSync(basePath, baseSource, "utf8");
				fs.writeFileSync(middlePath, "import Base from './base.mjs'; export default class Middle extends Base {}", "utf8");
				const base = await compileEsm(baseSource, basePath);
				const leaf = await compileEsm(leafSource, leafPath);
				nodeAssert.equal(Object.getPrototypeOf(Object.getPrototypeOf(leaf.default)), base.default);
				nodeAssert.equal((await compileEsm(leafSource, leafPath)).default, leaf.default);
				fs.writeFileSync(basePath, baseSource.replace("= 1", "= 2"), "utf8");
				const updated = await compileEsm(leafSource, leafPath);
				nodeAssert.equal((updated.default as unknown as { value: number }).value, 2);
				nodeAssert.notEqual(updated.default, leaf.default);
				// Reloading the base first also invalidates consumers of its old identity.
				const thirdSource = baseSource.replace("= 1", "= 3");
				fs.writeFileSync(basePath, thirdSource, "utf8");
				const third = await compileEsm(thirdSource, basePath);
				const latest = await compileEsm(leafSource, leafPath);
				nodeAssert.equal(Object.getPrototypeOf(Object.getPrototypeOf(latest.default)), third.default);
				nodeAssert.equal((await compileEsm(singletonSource, singletonPath)).default, importedSingleton);

				const cyclePath = path.join(retryDir, "cycle.mjs");
				const cycleSource = "export { read } from './reader.mjs'; export class Root {}";
				fs.writeFileSync(cyclePath, cycleSource, "utf8");
				fs.writeFileSync(path.join(retryDir, "reader.mjs"), "import { Root } from './cycle.mjs'; export function read() { return Root; }", "utf8");
				const [cycle, concurrent] = await Promise.all([
					compileEsm(cycleSource, cyclePath), compileEsm(cycleSource, cyclePath),
				]);
				nodeAssert.equal(cycle, concurrent);
				nodeAssert.equal((cycle.read as unknown as () => unknown)(), cycle.Root);
				nodeAssert.equal(await compileEsm(cycleSource, cyclePath), cycle);

				const metaPath = path.join(retryDir, "meta_url.mjs");
				const metaModule = await compileEsm("export const url = import.meta.url;\n", metaPath);
				nodeAssert.equal(fileURLToPath(String(metaModule.url)), metaPath);
			} finally {
				fs.rmSync(retryDir, { recursive: true, force: true });
			}

			const okColor = Color.from_ok_hsl(0.58, 0.5, 0.79, 0.8);
			assert(okColor instanceof Color, "Color.from_ok_hsl did not return a Color");
			assertApprox(okColor.a, 0.8, 0.0001, "Color.from_ok_hsl alpha was not preserved");
			assert(okColor.ok_hsl_h >= 0 && okColor.ok_hsl_h <= 1, "ok_hsl_h getter is out of range");
			assert(okColor.ok_hsl_s >= 0 && okColor.ok_hsl_s <= 1, "ok_hsl_s getter is out of range");
			assert(okColor.ok_hsl_l >= 0 && okColor.ok_hsl_l <= 1, "ok_hsl_l getter is out of range");
			okColor.ok_hsl_l = 0;
			assertApprox(okColor.r, 0, 0.0001, "ok_hsl_l setter did not produce black red channel");
			assertApprox(okColor.g, 0, 0.0001, "ok_hsl_l setter did not produce black green channel");
			assertApprox(okColor.b, 0, 0.0001, "ok_hsl_l setter did not produce black blue channel");
			nodeAssert.equal(Vector2.AXIS_X, Vector2.Axis.AXIS_X);
			nodeAssert.equal(Vector2.Axis.AXIS_Y, 1);
			const vector2PrototypeEnums = new Vector2() as Vector2 & { AXIS_X: number; Axis: { AXIS_Y: number } };
			nodeAssert.equal(vector2PrototypeEnums.AXIS_X, Vector2.AXIS_X);
			nodeAssert.equal(vector2PrototypeEnums.Axis.AXIS_Y, Vector2.Axis.AXIS_Y);
			const nodePrototypeEnums = this as unknown as Node & { NOTIFICATION_READY: number; PROCESS_MODE_ALWAYS: number; ProcessMode: typeof Node.ProcessMode };
			nodeAssert.equal(nodePrototypeEnums.NOTIFICATION_READY, Node.NOTIFICATION_READY);
			nodeAssert.equal(nodePrototypeEnums.PROCESS_MODE_ALWAYS, Node.PROCESS_MODE_ALWAYS);
			nodeAssert.equal(Node.ProcessMode[Node.PROCESS_MODE_ALWAYS], "PROCESS_MODE_ALWAYS");
			nodeAssert.equal(nodePrototypeEnums.ProcessMode[Node.PROCESS_MODE_ALWAYS], "PROCESS_MODE_ALWAYS");
			nodeAssert.notEqual(nodePrototypeEnums.ProcessMode, Node.ProcessMode);
			const arrayFormat = GodotModule.RenderingServer.ArrayFormat;
			nodeAssert.equal(arrayFormat.ARRAY_FLAG_FORMAT_VERSION_2, 34359738368);
			nodeAssert.equal(arrayFormat[34359738368], "ARRAY_FLAG_FORMAT_CURRENT_VERSION");
			nodeAssert.equal(arrayFormat.ARRAY_FLAG_FORMAT_CURRENT_VERSION, arrayFormat.ARRAY_FLAG_FORMAT_VERSION_2);
			nodeAssert.equal((GodotModule as unknown as Record<string, unknown>).EditorPlugin, undefined);

			nodeAssert.equal(cjsFixture.kind, "commonjs-runtime-fixture");
			nodeAssert.deepEqual(makeCommonPayload(3).values, [3, 4, 5]);
			nodeAssert.equal(makeCommonPayload(3).total, 12);

			const propertyList = this.get_property_list() as Array<{ name: VariantArgument; type?: VariantArgument; hint?: VariantArgument; hint_string?: VariantArgument; class_name?: VariantArgument }>;
			const propertyNames = propertyList.map(property => String(property.name));
			const getExportProperty = (name: string) => {
				const property = propertyList.find(item => String(item.name) === name);
				if (!property) {
					throw new Error(`${name} export metadata missing from property list`);
				}
				return property;
			};
			const assertObjectExportMetadata = (name: string, hint: number, hint_string: string) => {
				const property = getExportProperty(name);
				nodeAssert.equal(Number(property.type), VARIANT_TYPE_OBJECT);
				nodeAssert.equal(Number(property.hint), hint);
				nodeAssert.equal(String(property.hint_string), hint_string);
				nodeAssert.equal(String(property.class_name), hint_string);
			};
			const assertArrayExportMetadata = (name: string, hint_string: string) => {
				const property = getExportProperty(name);
				nodeAssert.equal(Number(property.type), VARIANT_TYPE_ARRAY);
				nodeAssert.equal(Number(property.hint), PROPERTY_HINT_ARRAY_TYPE);
				nodeAssert.equal(String(property.hint_string), hint_string);
			};
			const assertDictionaryExportMetadata = (name: string, hint_string: string) => {
				const property = getExportProperty(name);
				nodeAssert.equal(Number(property.type), VARIANT_TYPE_DICTIONARY);
				nodeAssert.equal(Number(property.hint), PROPERTY_HINT_TYPE_STRING);
				nodeAssert.equal(String(property.hint_string), hint_string);
			};
			const findPackedScenePropertyValue = (scene: PackedScene, propertyName: string): VariantArgument => {
				const state = scene.get_state();
				for (let nodeIndex = 0; nodeIndex < Number(state.get_node_count()); nodeIndex++) {
					for (let propertyIndex = 0; propertyIndex < Number(state.get_node_property_count(nodeIndex)); propertyIndex++) {
						if (String(state.get_node_property_name(nodeIndex, propertyIndex)) === propertyName) {
							return state.get_node_property_value(nodeIndex, propertyIndex);
						}
					}
				}
				throw new Error(`packed scene property was not saved: ${propertyName}`);
			};

			assert(this.property_can_revert("label"), "exported string property cannot revert");
			assert(this.property_can_revert("inherited_label"), `inherited exported string property cannot revert; properties: ${propertyNames.join(", ")}`);
			assert(this.property_can_revert("same_file_inherited_label"), `same-file inherited exported string property cannot revert; properties: ${propertyNames.join(", ")}`);
			assert(this.property_can_revert("spawn_offset"), "exported Vector3 property cannot revert");
			assert(this.property_can_revert("resource_slot"), "exported Resource property cannot revert");
			assert(this.property_can_revert("static_resource_default_first"), "static exported Resource property cannot revert");
			assert(this.property_can_revert("static_number_array"), "static exported Array property cannot revert");
			assert(this.property_can_revert("static_custom_resource_array"), "static exported custom Resource Array property cannot revert");
			assert(this.property_can_revert("static_record_dictionary"), "static exported Record Dictionary property cannot revert");
			assert(this.property_can_revert("static_resource_dictionary"), "static exported Resource Dictionary property cannot revert");
			assert(this.property_can_revert("static_imported_resource_array"), "static exported imported Resource Array property cannot revert");
			assert(this.property_can_revert("static_imported_generic_dictionary"), "static exported imported generic Dictionary property cannot revert");
			assert(this.property_can_revert("static_imported_generic_external_array"), "static exported imported generic external Resource Array property cannot revert");
			nodeAssert.equal(this.property_get_revert("label"), "runtime");
			nodeAssert.equal(this.property_get_revert("inherited_label"), "base-runtime");
			nodeAssert.equal(this.property_get_revert("inherited_count"), 11);
			nodeAssert.equal(this.property_get_revert("same_file_inherited_label"), "same-file-base");
			nodeAssert.equal(this.property_get_revert("same_file_inherited_count"), 23);
			nodeAssert.equal(this.property_get_revert("resource_slot"), null);
			nodeAssert.equal(this.property_get_revert("static_resource_default_first"), null);
			nodeAssert.deepEqual(this.property_get_revert("static_number_array"), [3]);
			nodeAssert.deepEqual(this.property_get_revert("static_custom_resource_array"), []);
			nodeAssert.deepEqual(this.property_get_revert("static_record_dictionary"), { staticValue: 3 });
			nodeAssert.deepEqual(this.property_get_revert("static_resource_dictionary"), {});
			nodeAssert.deepEqual(this.property_get_revert("static_imported_resource_array"), []);
			nodeAssert.deepEqual(this.property_get_revert("static_imported_generic_dictionary"), {});
			nodeAssert.deepEqual(this.property_get_revert("static_imported_generic_external_array"), []);
			const offset = this.property_get_revert("spawn_offset") as Vector3;
			assert(offset.x === 4 && offset.y === 5 && offset.z === 6, "Vector3 revert value was not preserved");

			this.label = "changed";
			this.enabled = false;
			this.count = 9;
			nodeAssert.equal(this.label, "changed");
			nodeAssert.equal(this.enabled, false);
			nodeAssert.equal(this.count, 9);

			const expectedExportProperties = [
				"label",
				"enabled",
				"count",
				"spawn_offset",
				"resource_slot",
				"image_slot",
				"node_slot",
				"editor_array",
				"editor_number_array",
				"editor_custom_resource_array",
				"editor_generic_number_array",
				"editor_map",
				"editor_resource_map",
				"editor_int_key_map",
				"editor_record_dictionary",
				"editor_resource_dictionary",
				"editor_generic_resource_array",
				"editor_readonly_custom_resource_array",
				"editor_string_enum",
				"editor_imported_string_enum",
				"editor_imported_single_string_enum",
				"editor_string_enum_array",
				"editor_imported_default_alias_resource_array",
				"editor_imported_resource_map",
				"editor_imported_generic_resource_array",
				"editor_imported_generic_external_resource_array",
				"editor_imported_generic_resource_dictionary",
				"editor_namespace_alias_resource_array",
				"editor_interface_array",
				"editor_mixed_union",
				"editor_mixed_object_union",
				"editor_explicit_hint_enum",
				"editor_range",
				"editor_range_alias",
				"editor_range_namespace",
				"static_resource_default_first",
				"static_image",
				"static_number_array",
				"static_custom_resource_array",
				"static_record_dictionary",
				"static_resource_dictionary",
				"static_imported_resource_array",
				"static_imported_generic_dictionary",
				"static_imported_generic_external_array",
				"static_range_alias",
				"static_range_namespace",
				"inherited_label",
				"inherited_count",
				"same_file_inherited_label",
				"same_file_inherited_count",
			];
			for (const name of expectedExportProperties) {
				assert(propertyNames.includes(name), `exported property missing from property list: ${name}`);
			}
			const labelProperty = getExportProperty("label");
			nodeAssert.equal(Number(labelProperty.hint), 20);
			nodeAssert.equal(String(labelProperty.hint_string), "runtime label");
			const inheritedLabelProperty = getExportProperty("inherited_label");
			nodeAssert.equal(Number(inheritedLabelProperty.hint), 20);
			nodeAssert.equal(String(inheritedLabelProperty.hint_string), "base label");
			assertObjectExportMetadata("resource_slot", PROPERTY_HINT_RESOURCE_TYPE, "Resource");
			assertObjectExportMetadata("image_slot", PROPERTY_HINT_RESOURCE_TYPE, "Image");
			assertObjectExportMetadata("static_resource_default_first", PROPERTY_HINT_RESOURCE_TYPE, "Resource");
			assertObjectExportMetadata("static_image", PROPERTY_HINT_RESOURCE_TYPE, "Image");
			assertObjectExportMetadata("node_slot", PROPERTY_HINT_NODE_TYPE, "Node");
			assertArrayExportMetadata("editor_number_array", `${VARIANT_TYPE_FLOAT}:`);
			assertArrayExportMetadata("editor_custom_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_generic_number_array", `${VARIANT_TYPE_FLOAT}:`);
			assertArrayExportMetadata("editor_generic_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertDictionaryExportMetadata("editor_map", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_FLOAT}:`);
			assertDictionaryExportMetadata("editor_resource_map", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertDictionaryExportMetadata("editor_int_key_map", `${VARIANT_TYPE_INT}:;${VARIANT_TYPE_STRING}:`);
			assertDictionaryExportMetadata("editor_record_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_FLOAT}:`);
			assertDictionaryExportMetadata("editor_resource_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_readonly_custom_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_imported_default_alias_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertDictionaryExportMetadata("editor_imported_resource_map", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_imported_generic_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_imported_generic_external_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeExternalResource`);
			assertDictionaryExportMetadata("editor_imported_generic_resource_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_namespace_alias_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("editor_interface_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:TypeScriptInterfaceResource`);
			assertArrayExportMetadata("static_number_array", `${VARIANT_TYPE_FLOAT}:`);
			assertArrayExportMetadata("static_custom_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertDictionaryExportMetadata("static_record_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_FLOAT}:`);
			assertDictionaryExportMetadata("static_resource_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("static_imported_resource_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertDictionaryExportMetadata("static_imported_generic_dictionary", `${VARIANT_TYPE_STRING}:;${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeArrayResource`);
			assertArrayExportMetadata("static_imported_generic_external_array", `${VARIANT_TYPE_OBJECT}/${PROPERTY_HINT_RESOURCE_TYPE}:RuntimeExternalResource`);
			const stringEnumProperty = getExportProperty("editor_string_enum");
			nodeAssert.equal(Number(stringEnumProperty.type), VARIANT_TYPE_STRING);
			nodeAssert.equal(Number(stringEnumProperty.hint), PROPERTY_HINT_ENUM);
			nodeAssert.equal(String(stringEnumProperty.hint_string), "idle,running,done");
			const importedStringEnumProperty = getExportProperty("editor_imported_string_enum");
			nodeAssert.equal(Number(importedStringEnumProperty.type), VARIANT_TYPE_STRING);
			nodeAssert.equal(Number(importedStringEnumProperty.hint), PROPERTY_HINT_ENUM);
			nodeAssert.equal(String(importedStringEnumProperty.hint_string), "alpha,beta");
			const importedSingleStringEnumProperty = getExportProperty("editor_imported_single_string_enum");
			nodeAssert.equal(Number(importedSingleStringEnumProperty.type), VARIANT_TYPE_STRING);
			nodeAssert.equal(Number(importedSingleStringEnumProperty.hint), PROPERTY_HINT_ENUM);
			nodeAssert.equal(String(importedSingleStringEnumProperty.hint_string), "solo");
			assertArrayExportMetadata("editor_string_enum_array", `${VARIANT_TYPE_STRING}/${PROPERTY_HINT_ENUM}:idle,running,done`);
			for (const name of ["editor_mixed_union", "editor_mixed_object_union"]) {
				const mixedUnionProperty = getExportProperty(name);
				nodeAssert.equal(Number(mixedUnionProperty.type), VARIANT_TYPE_NIL);
				nodeAssert.equal(Number(mixedUnionProperty.hint), PROPERTY_HINT_NONE);
			}
			const explicitHintEnumProperty = getExportProperty("editor_explicit_hint_enum");
			nodeAssert.equal(Number(explicitHintEnumProperty.type), VARIANT_TYPE_STRING);
			nodeAssert.equal(Number(explicitHintEnumProperty.hint), 20);
			nodeAssert.equal(String(explicitHintEnumProperty.hint_string), "manual enum hint");
			const rangeProperty = getExportProperty("editor_range");
			nodeAssert.equal(Number(rangeProperty.type), VARIANT_TYPE_FLOAT);
			nodeAssert.equal(Number(rangeProperty.hint), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(rangeProperty.hint_string), "0.1,16,0.1,or_greater");
			const rangeAliasProperty = getExportProperty("editor_range_alias");
			nodeAssert.equal(Number(rangeAliasProperty.type), VARIANT_TYPE_FLOAT);
			nodeAssert.equal(Number(rangeAliasProperty.hint), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(rangeAliasProperty.hint_string), "0,8,0.5");
			const rangeNamespaceProperty = getExportProperty("editor_range_namespace");
			nodeAssert.equal(Number(rangeNamespaceProperty.type), VARIANT_TYPE_FLOAT);
			nodeAssert.equal(Number(rangeNamespaceProperty.hint), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(rangeNamespaceProperty.hint_string), "0,4,1");
			const staticRangeAliasProperty = getExportProperty("static_range_alias");
			nodeAssert.equal(Number(staticRangeAliasProperty.type), VARIANT_TYPE_FLOAT);
			nodeAssert.equal(Number(staticRangeAliasProperty.hint), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(staticRangeAliasProperty.hint_string), "0,8,0.5");
			const staticRangeNamespaceProperty = getExportProperty("static_range_namespace");
			nodeAssert.equal(Number(staticRangeNamespaceProperty.type), VARIANT_TYPE_FLOAT);
			nodeAssert.equal(Number(staticRangeNamespaceProperty.hint), PROPERTY_HINT_RANGE);
			nodeAssert.equal(String(staticRangeNamespaceProperty.hint_string), "0,4,1");

			const beforeConstructions = RuntimeConstructedResource.constructions;
			const directResource = new RuntimeConstructedResource("direct");
			nodeAssert.equal(RuntimeConstructedResource.constructions, beforeConstructions + 1);
			assert(directResource.get_script() !== null, "new Resource subclass has no script");
			nodeAssert.equal(directResource.signal_ready_in_constructor, true, "typed signal was overwritten before the constructor body");
			let directSignalLabel = "";
			directResource.typed_completed.connect(label => { directSignalLabel = label; });
			directResource.typed_completed.emit("direct signal");
			nodeAssert.equal(directSignalLabel, "direct signal");
			nodeAssert.equal(directResource.get("label"), "direct");
			directResource.set("label", "from Godot");
			nodeAssert.equal(directResource.label, "from Godot");
			directResource.label = "saved direct";
			directResource.position = new Vector2(6.5, 12.5);
			directResource.children = [new RuntimeConstructedResource("nested child")];
			const directPath = "user://gode_constructed_resource.tres";
			nodeAssert.equal(ResourceSaver.save(directResource, directPath), GODOT_OK);
			const restoredDirect = ResourceLoader.load(directPath, "", ResourceLoader.CACHE_MODE_IGNORE) as RuntimeConstructedResource;
			assert(restoredDirect !== directResource, "round trip reused original Resource");
			nodeAssert.equal(restoredDirect.get("label"), "saved direct");
			const restoredPosition = restoredDirect.get("position") as Vector2;
			nodeAssert.equal(restoredPosition.x, 6.5);
			nodeAssert.equal(restoredPosition.y, 12.5);
			const restoredChildren = restoredDirect.get("children") as RuntimeConstructedResource[];
			nodeAssert.equal(restoredChildren.length, 1);
			nodeAssert.equal(restoredChildren[0].get("label"), "nested child");
			let restoredSignalLabel = "";
			restoredDirect.typed_completed.connect(label => { restoredSignalLabel = label; });
			restoredDirect.typed_completed.emit("restored signal");
			nodeAssert.equal(restoredSignalLabel, "restored signal");

			const constructedExports = [
				{ resource: new RuntimeAssignmentResource(), source: "runtime_assignment_resource.ts", label: "assignment export" },
				{ resource: new RuntimeExportClauseResource(), source: "runtime_export_clause_resource.ts", label: "export clause" },
				{ resource: RuntimeStaticResource.singleton, source: "runtime_static_resource.ts", label: "assignment export" },
				{ resource: RuntimeStaticResource.from_block, source: "runtime_static_resource.ts", label: "assignment export" },
			];
			for (const [index, fixture] of constructedExports.entries()) {
				const script = fixture.resource.get_script() as Resource;
				assert(script !== null, `constructed ${fixture.source} has no script`);
				nodeAssert.equal(script.resource_path, `res://scripts/tests/${fixture.source}`);
				nodeAssert.equal(fixture.resource.get("label"), fixture.label);
				fixture.resource.label = `saved export ${index}`;
				const fixturePath = `user://gode_constructed_export_${index}.tres`;
				nodeAssert.equal(ResourceSaver.save(fixture.resource, fixturePath), GODOT_OK);
				const restored = ResourceLoader.load(fixturePath, "", ResourceLoader.CACHE_MODE_IGNORE) as Resource;
				nodeAssert.equal(restored.get("label"), `saved export ${index}`);
				nodeAssert.equal((restored.get_script() as Resource).resource_path, script.resource_path);
				if (fixture.resource instanceof RuntimeStaticResource) {
					nodeAssert.equal(fixture.resource.get("static_label"), "static initialization");
					nodeAssert.equal(restored.get("static_label"), "static initialization");
				}
			}

			const nativeResourceOwner = new GDArray();
			const adoptedId = (() => {
				const child = new RuntimeConstructedResource("retained by Godot");
				nativeResourceOwner.append(child);
				return child.get_instance_id();
			})();
			await waitForEventLoopTurn();
			forceGarbageCollection();
			await waitForEventLoopTurn();
			nodeAssert.equal((nativeResourceOwner.get(0) as Resource).get("label"), "retained by Godot");
			nativeResourceOwner.clear();
			await waitForEventLoopTurn();
			for (let i = 0; i < 3; i++) {
				forceGarbageCollection();
				await waitForEventLoopTurn();
			}
			nodeAssert.equal(GD.instance_from_id(BigInt.asIntN(64, BigInt(adoptedId))), null, "constructed Resource retained a JS/native reference cycle");

			const exportedResource = new Resource();
			exportedResource.resource_name = "PersistentRuntimeResource";
			this.resource_slot = exportedResource;
			const packedScene = new PackedScene();
			nodeAssert.equal(packedScene.pack(this), GODOT_OK);
			const packedResource = findPackedScenePropertyValue(packedScene, "resource_slot") as unknown;
			assert(packedResource instanceof Resource, "packed scene did not save Resource export state");
			nodeAssert.equal((packedResource as Resource).resource_name, "PersistentRuntimeResource");
			const savePath = "user://gode_export_state_test.tscn";
			nodeAssert.equal(ResourceSaver.save(packedScene, savePath), GODOT_OK);
			const loadedScene = ResourceLoader.load(savePath) as PackedScene;
			assert(loadedScene instanceof PackedScene, "saved packed scene did not reload");
			const loadedResource = findPackedScenePropertyValue(loadedScene, "resource_slot") as unknown;
			assert(loadedResource instanceof Resource, "reloaded scene did not preserve Resource export state");
			nodeAssert.equal((loadedResource as Resource).resource_name, "PersistentRuntimeResource");

			assert(GD.is_instance_valid(this), "GD.is_instance_valid did not accept a live Godot object");
			assert(!GD.is_instance_valid(null), "GD.is_instance_valid should reject null");
			nodeAssert.equal(GD.instance_from_id(0), null);
			assert(GD.is_instance_valid(Engine), "Engine singleton was not wrapped as a Godot object");
			const multiplayer = this.get_multiplayer();
			assert(GD.is_instance_valid(multiplayer), "Node.get_multiplayer did not return a live Godot object");
			nodeAssert.equal(typeof multiplayer.get_unique_id(), "number");
			for (let i = 0; i < 5000; i++) {
				nodeAssert.equal(typeof this.get_multiplayer().get_unique_id(), "number");
				if (i % 100 === 0) {
					forceGarbageCollection();
					await waitForEventLoopTurn();
				}
			}
			const printErrors = Engine.is_printing_error_messages();
			Engine.set_print_error_messages(false);
			try {
				nodeAssert.throws(
					// @ts-expect-error Intentional invalid call to verify runtime vararg validation.
					() => this.emit_signal(),
					/Godot vararg MethodBind call failed: TOO_FEW_ARGUMENTS/,
					"invalid class vararg MethodBind calls should surface as runtime exceptions",
				);
			} finally {
				Engine.set_print_error_messages(printErrors);
			}
			assert(typeof GodotObject === "function", "GodotObject constructor was not exported");
			assert(this instanceof GodotObject, "Node script instance does not inherit from GodotObject");
			assert(!Object.prototype.hasOwnProperty.call(globalThis, "Engine"), "Engine should not be injected into globalThis");
			assert(!Object.prototype.hasOwnProperty.call(globalThis, "Vector3"), "Vector3 should not be injected into globalThis");
			const versionInfo = Engine.get_version_info() as { major: number };
			assert(versionInfo.major >= 4, "Engine singleton did not return version info");
			const threadedPath = "res://scenes/signal_test.tscn";
			ResourceLoader.load_threaded_request(threadedPath);
			const threadedProgress: number[] = [];
			const threadedStatus = ResourceLoader.load_threaded_get_status(threadedPath, threadedProgress);
			assert(
				threadedStatus === ResourceLoader.THREAD_LOAD_IN_PROGRESS || threadedStatus === ResourceLoader.THREAD_LOAD_LOADED,
				`unexpected threaded load status: ${threadedStatus}`,
			);
			nodeAssert.equal(typeof threadedProgress[0], "number");
			assert(!Number.isNaN(threadedProgress[0]), "threaded load progress out Array was not synchronized");
			assert(ResourceLoader.load_threaded_get(threadedPath) !== null, "threaded resource did not finish loading");
			const scriptDependencies = ResourceLoader.get_dependencies("res://scripts/tests/runtime_integration_test.ts");
			const dependencyPaths: string[] = [];
			for (let i = 0; i < Number(scriptDependencies.size()); i++) {
				dependencyPaths.push(String(scriptDependencies.get(i)));
			}
			assert(dependencyPaths.includes("res://scripts/tests/runtime_helpers.ts"), `TypeScript resource dependencies did not include TS import source: ${dependencyPaths.join(", ")}`);
			assert(dependencyPaths.includes("res://scripts/tests/runtime_base_test.ts"), `TypeScript resource dependencies did not include default-imported TS parent source: ${dependencyPaths.join(", ")}`);
			assert(dependencyPaths.includes("res://scripts/tests/commonjs_fixture.cjs"), `TypeScript resource dependencies did not include explicit CJS import: ${dependencyPaths.join(", ")}`);
			const scanDependencies = ResourceLoader.get_dependencies("res://scripts/tests/dependency_scan_test.ts");
			const scanDependencyPaths: string[] = [];
			for (let i = 0; i < Number(scanDependencies.size()); i++) {
				scanDependencyPaths.push(String(scanDependencies.get(i)));
			}
			assert(scanDependencyPaths.includes("res://scripts/tests/runtime_helpers.ts"), `Dynamic import first argument was not scanned: ${scanDependencyPaths.join(", ")}`);
			assert(!scanDependencyPaths.includes("res://scripts/tests/signal_test.ts"), `Dynamic import non-literal arguments or attributes were incorrectly scanned as dependencies: ${scanDependencyPaths.join(", ")}`);
			nodeAssert.equal(this.tr("gode_runtime_translation_probe"), "gode_runtime_translation_probe");
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => this.set_process(), /Godot API call expected exactly 1 argument, got 0/);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => this.set_process(true, false), /Godot API call expected exactly 1 argument, got 2/);
			const wasProcessing = this.is_processing();
			// @ts-expect-error Intentional invalid call to verify type validation.
			nodeAssert.throws(() => this.set_process("true"), TypeError);
			nodeAssert.equal(this.is_processing(), wasProcessing);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => this.tr(), /Godot API call expected at least 1 argument, got 0/);
			// @ts-expect-error Intentional invalid call to verify type validation.
			nodeAssert.throws(() => this.tr(1), TypeError);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => this.tr("message", "context", "extra"), /Godot API call expected at most 2 arguments, got 3/);
			// @ts-expect-error Intentional invalid call to verify type validation.
			nodeAssert.throws(() => this.has_node(1), TypeError);
			// @ts-expect-error Intentional invalid call to verify object validation.
			nodeAssert.throws(() => this.add_child({}), TypeError);

			const image = Image.create_empty(2, 2, false, Image.FORMAT_RGBA8);
			assert(image instanceof Image, "Image.create_empty did not return an Image");
			assert(image.get_reference_count() >= 1, "Returned Image wrapper did not hold a RefCounted reference");
			nodeAssert.equal(image.get_width(), 2);
			nodeAssert.equal(image.get_height(), 2);
			const directImage = new Image();
			assert(directImage instanceof Image, "Direct Image constructor did not return an Image");
			assert(directImage.get_reference_count() >= 1, "Direct Image constructor did not hold a RefCounted reference");
			nodeAssert.equal(directImage.get_width(), 0);
			const texture = ImageTexture.create_from_image(image);
			assert(texture instanceof ImageTexture, "ImageTexture.create_from_image did not return an ImageTexture");
			assert(texture.get_reference_count() >= 1, "Returned ImageTexture wrapper did not hold a RefCounted reference");
			nodeAssert.equal(texture.get_image().get_width(), 2);
			// @ts-expect-error Intentional invalid call to verify object validation.
			nodeAssert.throws(() => ImageTexture.create_from_image({}), TypeError);

			const themeButton = new Button();
			this.add_child(themeButton);
			const makeStyleReferences = (retain: boolean) => {
				const style = new StyleBoxFlat();
				style.bg_color = new Color(0.25, 0.5, 0.75, 1);
				nodeAssert.equal(style.get_reference_count(), 1);
				if (retain) {
					themeButton.add_theme_stylebox_override("normal", style);
					assert(style.get_reference_count() > 1, "Godot did not acquire its own StyleBox reference");
				}
				return { wrapper: new WeakRef(style), native: GD.weakref(style) as GodotWeakRef };
			};
			const retainedStyleRefs = makeStyleReferences(true);
			const unretainedStyleRefs = makeStyleReferences(false);
			for (let i = 0; i < 20; i++) {
				await waitForEventLoopTurn();
				forceGarbageCollection();
				await waitForEventLoopTurn();
			}
			nodeAssert.equal(retainedStyleRefs.wrapper.deref(), undefined, "Godot must not keep the JS wrapper alive");
			nodeAssert.equal(unretainedStyleRefs.wrapper.deref(), undefined, "Unretained JS wrapper was not collected");
			nodeAssert.equal(unretainedStyleRefs.native.get_ref(), null, "Unretained native resource was not released");
			const retainedStyle = retainedStyleRefs.native.get_ref() as StyleBoxFlat;
			assert(retainedStyle instanceof StyleBoxFlat, "Godot-owned resource was released with its JS wrapper");
			nodeAssert.equal(retainedStyle.bg_color.g, 0.5);
			nodeAssert.equal(themeButton.get_theme_stylebox("normal").get_instance_id(), retainedStyle.get_instance_id());
			themeButton.remove_theme_stylebox_override("normal");
			themeButton.queue_free();

			// @ts-expect-error Intentional invalid call to verify type validation.
			nodeAssert.throws(() => Color.from_ok_hsl("0.58", 0.5, 0.79), TypeError);
			nodeAssert.throws(() => Color.from_ok_hsl(NaN, 0.5, 0.79), TypeError);
			const infiniteVector = new Vector3(Infinity, 0, 0);
			nodeAssert.equal(infiniteVector.x, Infinity);

			nodeAssert.equal(GD.typeof(7), 2);
			nodeAssert.equal(GD.typeof(7.5), 3);
			nodeAssert.equal(GD.typeof(Number.MAX_SAFE_INTEGER), 2);
			nodeAssert.equal(GD.typeof(Number.MAX_SAFE_INTEGER + 1), 3);
			nodeAssert.equal(GD.typeof(7n), 2);
			nodeAssert.equal(GD.var_to_str(9223372036854775807n), "9223372036854775807");
			const restoredLargeInt = GD.str_to_var("9223372036854775807");
			nodeAssert.equal(typeof restoredLargeInt, "bigint");
			nodeAssert.equal(restoredLargeInt, 9223372036854775807n);
			nodeAssert.throws(() => GD.typeof(9223372036854775808n), RangeError);
			this.set_process_priority(5);
			nodeAssert.equal(this.get_process_priority(), 5);
			nodeAssert.throws(() => this.set_process_priority(9223372036854775808n), RangeError);
			nodeAssert.equal(this.get_process_priority(), 5);
			testVectorValues();
			const vector2i = new Vector2i(1, 2);
			const defaultVector2i = new Vector2i();
			nodeAssert.equal(defaultVector2i.x, 0);
			nodeAssert.equal(defaultVector2i.y, 0);
			// @ts-expect-error Intentional invalid constructor call to verify overload validation.
			nodeAssert.throws(() => new Vector2i(1), /No matching constructor overload for Vector2i/);
			// @ts-expect-error Intentional invalid constructor call to verify overload validation.
			nodeAssert.throws(() => new Vector2i("x", 2), /No matching constructor overload for Vector2i/);
			// @ts-expect-error Intentional invalid constructor call to verify overload validation.
			nodeAssert.throws(() => new Vector2i(1, 2, 3), /No matching constructor overload for Vector2i/);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => vector2i.add(new Vector2i(3, 4), new Vector2i(5, 6)), /Godot API call expected exactly 1 argument, got 2/);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => vector2i.negate(1), /Godot API call expected exactly 0 arguments, got 1/);
			const vector2iFromBigInt = new Vector2i(1n, 2n);
			nodeAssert.equal(vector2iFromBigInt.x, 1);
			nodeAssert.equal(vector2iFromBigInt.y, 2);
			const numberScaledVector2i: Vector2 = vector2i.multiply(2);
			nodeAssert.ok(numberScaledVector2i instanceof Vector2);
			nodeAssert.equal(numberScaledVector2i.x, 2);
			nodeAssert.equal(numberScaledVector2i.y, 4);
			const doubledVector2i: Vector2i = vector2i.multiply(2n);
			nodeAssert.ok(doubledVector2i instanceof Vector2i);
			nodeAssert.equal(doubledVector2i.x, 2);
			nodeAssert.equal(doubledVector2i.y, 4);
			nodeAssert.throws(() => vector2i.multiply(9223372036854775808n), RangeError);
			nodeAssert.throws(() => new Vector2i(Number.MAX_SAFE_INTEGER + 1, 2), TypeError);
			const vector3 = new Vector3(1, 2, 3);
			nodeAssert.throws(() => {
				// @ts-expect-error Intentional invalid assignment to verify type validation.
				vector3.x = "4";
			}, TypeError);
			nodeAssert.equal(vector3.x, 1);
			nodeAssert.throws(() => {
				vector2i.x = 9223372036854775808n;
			}, RangeError);
			nodeAssert.equal(vector2i.x, 1);

			const gdArray = new GDArray([1, "two", true]);
			nodeAssert.equal(gdArray.size(), 3);
			nodeAssert.equal(gdArray.get(1), "two");
			// @ts-expect-error Intentional invalid constructor call to verify overload validation.
			nodeAssert.throws(() => new GDArray(1), /No matching constructor overload for GDArray/);
			const packedInts = new PackedInt32Array([1, 2, 3]);
			const floatStorage = new Float32Array([99, 1.25, -2.5, 88]);
			const floatView = floatStorage.subarray(1, 3);
			const packedFloats = new PackedFloat32Array(floatView);
			nodeAssert.equal(packedFloats.size(), 2);
			nodeAssert.equal(packedFloats.get(0), 1.25);
			nodeAssert.equal(packedFloats.get(1), -2.5);
			floatView[0] = 7;
			nodeAssert.equal(packedFloats.get(0), 1.25, "typed input must be copied, not retained");
			packedFloats.append_array(new Float32Array([3.5]));
			nodeAssert.equal(packedFloats.get(2), 3.5);
			nodeAssert.equal(new PackedFloat32Array(new Float32Array(0)).size(), 0);
			// @ts-expect-error Wrong element type must fail instead of reinterpreting bytes.
			nodeAssert.throws(() => packedFloats.append_array(new Float64Array([1])), TypeError);
			const bytes = new Uint8Array([99, 0, 255, 88]).subarray(1, 3);
			const packedBytes = new PackedByteArray(bytes);
			nodeAssert.deepEqual([packedBytes.get(0), packedBytes.get(1)], [0, 255]);
			bytes[1] = 1;
			nodeAssert.equal(packedBytes.get(1), 255);
			packedBytes.append_array(new Uint8ClampedArray([-1, 300]));
			nodeAssert.deepEqual([packedBytes.get(2), packedBytes.get(3)], [0, 255]);
			nodeAssert.equal(new PackedByteArray(new Uint8Array(0)).size(), 0);
			nodeAssert.equal(new PackedByteArray(new Uint8ClampedArray(0)).size(), 0);
			const ints = new Int32Array([99, -2147483648, 2147483647, 88]).subarray(1, 3);
			const packedTypedInts = new PackedInt32Array(ints);
			nodeAssert.deepEqual([packedTypedInts.get(0), packedTypedInts.get(1)], [-2147483648, 2147483647]);
			ints[0] = 0;
			nodeAssert.equal(packedTypedInts.get(0), -2147483648);
			packedTypedInts.append_array(new Int32Array([-7]));
			nodeAssert.equal(packedTypedInts.get(2), -7);
			nodeAssert.equal(new PackedInt32Array(new Int32Array(0)).size(), 0);
			const bigInts = new BigInt64Array([99n, -9223372036854775808n, 9223372036854775807n, 88n]).subarray(1, 3);
			const packedTypedBigInts = new PackedInt64Array(bigInts);
			nodeAssert.deepEqual([packedTypedBigInts.get(0), packedTypedBigInts.get(1)], [-9223372036854775808n, 9223372036854775807n]);
			bigInts[0] = 0n;
			nodeAssert.equal(packedTypedBigInts.get(0), -9223372036854775808n);
			packedTypedBigInts.append_array(new BigInt64Array([9007199254740993n]));
			nodeAssert.equal(packedTypedBigInts.get(2), 9007199254740993n);
			nodeAssert.equal(new PackedInt64Array(new BigInt64Array(0)).size(), 0);
			const doubles = new Float64Array([99, Math.PI, -1e100, 88]).subarray(1, 3);
			const packedDoubles = new PackedFloat64Array(doubles);
			nodeAssert.deepEqual([packedDoubles.get(0), packedDoubles.get(1)], [Math.PI, -1e100]);
			doubles[0] = 0;
			nodeAssert.equal(packedDoubles.get(0), Math.PI);
			packedDoubles.append_array(new Float64Array([1e-100]));
			nodeAssert.equal(packedDoubles.get(2), 1e-100);
			nodeAssert.equal(new PackedFloat64Array(new Float64Array(0)).size(), 0);
			// @ts-expect-error Wrong layouts must fail without changing existing values.
			nodeAssert.throws(() => packedBytes.append_array(new Int8Array([-1])), TypeError);
			// @ts-expect-error A floating view is not an integer view.
			nodeAssert.throws(() => new PackedInt32Array(new Float32Array([1])), TypeError);
			// @ts-expect-error Unsigned int64 cannot be reinterpreted as signed int64.
			nodeAssert.throws(() => packedTypedBigInts.append_array(new BigUint64Array([1n])), TypeError);
			// @ts-expect-error Float32 and Float64 have different layouts.
			nodeAssert.throws(() => packedDoubles.append_array(new Float32Array([1])), TypeError);
			nodeAssert.equal(packedBytes.size(), 4);
			nodeAssert.equal(packedTypedBigInts.size(), 3);
			nodeAssert.equal(packedDoubles.size(), 3);
			const wav = new AudioStreamWAV();
			const wavInput = new Uint8Array([99, 10, 20, 88]).subarray(1, 3);
			wav.data = wavInput;
			wavInput[0] = 0;
			nodeAssert.deepEqual([wav.data.get(0), wav.data.get(1)], [10, 20]);
			nodeAssert.throws(() => {
				// @ts-expect-error Incorrect property input must leave the stored data intact.
				wav.data = new Float32Array([1]);
			}, TypeError);
			nodeAssert.deepEqual([wav.data.get(0), wav.data.get(1)], [10, 20]);
			const playback = new VideoStreamPlayback();
			// Zero frames exercises MethodBind conversion without an audio callback.
			nodeAssert.equal(playback.mix_audio(0, new Float32Array([99, 1, 2, 88]).subarray(1, 3)), 0);
			nodeAssert.equal(playback.mix_audio(0, new Float32Array(0)), 0);
			nodeAssert.equal(playback.mix_audio(0, new PackedFloat32Array([1, 2])), 0);
			nodeAssert.equal(playback.mix_audio(0, [1, 2]), 0);
			// Ordinary array inputs keep the MethodBind path's existing Variant conversion.
			nodeAssert.equal(playback.mix_audio(0, [NaN]), 0);
			nodeAssert.equal(playback.mix_audio(0), 0);
			// @ts-expect-error MethodBind inputs must enforce the same layout as ordinary methods.
			nodeAssert.throws(() => playback.mix_audio(0, new Float64Array([1])), /PackedFloat32Array requires a Float32Array/);
			// The headless dummy renderer does not store MultiMesh instance data.
			if (DisplayServer.get_name() !== "headless") {
				const mesh = new MultiMesh();
				mesh.transform_format = MultiMesh.TRANSFORM_2D;
				mesh.use_colors = true;
				mesh.mesh = new QuadMesh();
				mesh.instance_count = 1;
				const meshBuffer = new Float32Array([1, 0, 0, 12, 0, 1, 0, 34, 0.25, 0.5, 0.75, 1]);
				mesh.set_buffer(meshBuffer);
				meshBuffer[3] = 99;
				nodeAssert.equal(mesh.get_instance_transform_2d(0).origin.x, 12);
				nodeAssert.equal(mesh.get_instance_transform_2d(0).origin.y, 34);
				nodeAssert.equal(mesh.get_instance_color(0).g, 0.5);
			}
			nodeAssert.equal(packedInts.size(), 3);
			nodeAssert.equal(packedInts.get(1), 2);
			packedInts.append_array([4, 5]);
			nodeAssert.equal(packedInts.size(), 5);
			nodeAssert.equal(packedInts.get(4), 5);
			const packedTail = packedInts.slice(1);
			nodeAssert.equal(packedTail.size(), 4);
			nodeAssert.equal(packedTail.get(0), 2);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => packedInts.slice(), /Godot API call expected at least 1 argument, got 0/);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => packedInts.slice(1, 2, 3), /Godot API call expected at most 2 arguments, got 3/);
			// @ts-expect-error Intentional invalid call to verify argument-count validation.
			nodeAssert.throws(() => packedInts.size(1), /Godot API call expected exactly 0 arguments, got 1/);
			const packedBigInts = new PackedInt32Array([1n, 2n]);
			nodeAssert.equal(packedBigInts.size(), 2);
			nodeAssert.equal(packedBigInts.get(1), 2);
			// @ts-expect-error Intentional invalid constructor call to verify overload validation.
			nodeAssert.throws(() => new PackedInt32Array(1), /No matching constructor overload for PackedInt32Array/);
			nodeAssert.throws(() => new PackedInt32Array([9223372036854775808n]), RangeError);
			const packedStrings = new PackedStringArray(["alpha", new GDString("beta")]);
			nodeAssert.equal(packedStrings.size(), 2);
			nodeAssert.equal(packedStrings.get(1), "beta");
			const packedVectors = new PackedVector3Array([new Vector3(1, 2, 3), new Vector3(4, 5, 6)]);
			nodeAssert.equal(packedVectors.size(), 2);
			nodeAssert.equal(packedVectors.get(1).z, 6);

			const metadataKey = "gode_runtime_payload";
			this.set_meta(metadataKey, {
				payload: esmPayload,
				fromCommonJS: makeCommonPayload(2),
			});
			const restored = this.get_meta(metadataKey) as { payload: { label: string }; fromCommonJS: { total: number } };
			nodeAssert.equal(restored.payload.label, "alpha");
			nodeAssert.equal(restored.fromCommonJS.total, 9);
			assert(this.has_meta(metadataKey), "metadata key was not registered");
			this.remove_meta(metadataKey);
			assert(!this.has_meta(metadataKey), "metadata key was not removed");

			const keyedDictionary = new Map<any, any>([
				[7, "seven"],
				["nested", new Map([[2, "two"]])],
			]);
			nodeAssert.equal(GD.typeof(keyedDictionary), 27);
			const keyedRoundTrip = GD.str_to_var(GD.var_to_str(keyedDictionary)) as Map<any, any>;
			assert(keyedRoundTrip instanceof Map, "Dictionary with non-string keys did not round-trip as Map");
			nodeAssert.equal(keyedRoundTrip.get(7), "seven");
			const nestedRoundTrip = keyedRoundTrip.get("nested");
			assert(nestedRoundTrip instanceof Map, "Nested Dictionary with non-string keys did not round-trip as Map");
			nodeAssert.equal(nestedRoundTrip.get(2), "two");

			const objectRoundTrip = GD.str_to_var(GD.var_to_str({ name: "gode", count: 3 })) as { name: string; count: number };
			assert(!(objectRoundTrip instanceof Map), "String-key Dictionary should round-trip as a plain object");
			nodeAssert.equal(objectRoundTrip.name, "gode");
			nodeAssert.equal(objectRoundTrip.count, 3);

			// @ts-expect-error Intentional invalid constructor call to verify object validation.
			nodeAssert.throws(() => new Node({}), TypeError);
			// @ts-expect-error Intentional invalid constructor call to verify object validation.
			nodeAssert.throws(() => new Node(1), TypeError);
			const child = new Node();
			child.name = "RuntimeChild";
			const beforeCount = Number(this.get_child_count());
			this.add_child(child);
			nodeAssert.equal(Number(this.get_child_count()), beforeCount + 1);
			nodeAssert.equal(child.get_parent().get_instance_id(), this.get_instance_id());
			nodeAssert.equal(this.get_children().some(item => item.name === "RuntimeChild"), true);
			this.remove_child(child);
			child.queue_free();

			const events: string[] = [];
			process.nextTick(() => events.push("nextTick"));
			queueMicrotask(() => events.push("microtask"));
			await Promise.resolve();
			await waitForEventLoopTurn();
			assert(events.includes("nextTick"), "process.nextTick did not run");
			assert(events.includes("microtask"), "queueMicrotask did not run");

			this.emit_signal("test_finished", true, "");
		} catch (error) {
			const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
			console.error("[GodeTest] runtime_integration_test failed", message);
			this.emit_signal("test_finished", false, message);
		}
	}
}

export default RuntimeIntegrationTest;
