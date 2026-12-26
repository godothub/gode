"use strict";

(function() {
	const fs = require("fs");
	const path = require("path");

	let ts = null;

	function getTypescript() {
		if (ts) {
			return ts;
		}
		ts = require("res://addons/gode/tsc/lib/typescript.js");
		return ts;
	}

	function normalizePath(filePath) {
		const normalized = String(filePath || "").replace(/\\/g, "/");
		return normalized.startsWith("res://") ? normalizeResourcePath(normalized) : normalized;
	}

	function isRelativeModuleName(moduleName) {
		return moduleName.startsWith("./") || moduleName.startsWith("../");
	}

	function isBarePackageModuleName(moduleName) {
		return typeof moduleName === "string" &&
			moduleName.length > 0 &&
			!isRelativeModuleName(moduleName) &&
			!moduleName.startsWith("/") &&
			!moduleName.startsWith("#") &&
			!moduleName.startsWith("res://") &&
			!moduleName.startsWith("user://") &&
			!moduleName.includes("://");
	}

	function resourceDirname(filePath) {
		const normalized = normalizePath(filePath);
		for (const prefix of ["res://", "user://"]) {
			if (normalized === prefix) {
				return "";
			}
			if (normalized.startsWith(prefix)) {
				const body = normalized.slice(prefix.length).replace(/\/+$/g, "");
				const slash = body.lastIndexOf("/");
				return slash >= 0 ? `${prefix}${body.slice(0, slash)}` : prefix;
			}
		}
		const slash = normalized.lastIndexOf("/");
		return slash >= 0 ? normalized.slice(0, slash) : "";
	}

	function normalizeResourcePath(filePath) {
		const normalized = String(filePath || "").replace(/\\/g, "/");
		const hasResourcePrefix = normalized.startsWith("res://");
		if (normalized.includes("://") && !hasResourcePrefix) {
			return "";
		}
		const prefix = hasResourcePrefix ? "res://" : "";
		const body = hasResourcePrefix ? normalized.slice("res://".length) : normalized;
		const segments = [];
		for (const part of body.split("/")) {
			if (!part || part === ".") {
				continue;
			}
			if (part === "..") {
				if (segments.length === 0) {
					return "";
				}
				segments.pop();
				continue;
			}
			segments.push(part);
		}
		return prefix + segments.join("/");
	}

	function sourceModuleBasePath(moduleName, containingFile) {
		if (moduleName.startsWith("res://")) {
			return normalizeResourcePath(moduleName);
		}
		if (!isRelativeModuleName(moduleName)) {
			return "";
		}
		return normalizeResourcePath(`${resourceDirname(containingFile)}/${moduleName}`);
	}

	function pushUnique(array, value) {
		if (!array.includes(value)) {
			array.push(value);
		}
	}

	function sourceModuleCandidates(moduleName, containingFile) {
		const base = sourceModuleBasePath(moduleName, containingFile);
		if (!base) {
			return [];
		}
		return sourcePathCandidatesForBase(base);
	}

	function sourcePathCandidatesForBase(base) {
		if (!base) {
			return [];
		}
		const candidates = [];
		const lower = base.toLowerCase();
		const runtimeExtensions = [".js", ".jsx", ".mjs", ".cjs"];
		for (const extension of runtimeExtensions) {
			if (lower.endsWith(extension)) {
				const stem = base.slice(0, -extension.length);
				if (extension === ".jsx") {
					pushUnique(candidates, `${stem}.tsx`);
					pushUnique(candidates, `${stem}.ts`);
				} else {
					pushUnique(candidates, `${stem}.ts`);
					pushUnique(candidates, `${stem}.tsx`);
				}
				pushUnique(candidates, `${stem}.d.ts`);
				pushUnique(candidates, base);
				return candidates;
			}
		}

		if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".d.ts")) {
			pushUnique(candidates, base);
			return candidates;
		}

		pushUnique(candidates, `${base}.ts`);
		pushUnique(candidates, `${base}.tsx`);
		pushUnique(candidates, `${base}.d.ts`);
		pushUnique(candidates, `${base}/index.ts`);
		pushUnique(candidates, `${base}/index.tsx`);
		pushUnique(candidates, `${base}/index.d.ts`);
		return candidates;
	}

	function configPathBase(pathValue) {
		const normalized = normalizePath(pathValue);
		if (!normalized || normalized === ".") {
			return "res://";
		}
		if (normalized.startsWith("res://")) {
			return normalizeResourcePath(normalized);
		}
		return normalizeResourcePath(`res://${normalized}`);
	}

	function patternPrefixLength(pattern) {
		const star = pattern.indexOf("*");
		return star === -1 ? pattern.length : star;
	}

	function matchPathPattern(pattern, moduleName) {
		const star = pattern.indexOf("*");
		if (star === -1) {
			return pattern === moduleName ? "" : null;
		}
		const prefix = pattern.slice(0, star);
		const suffix = pattern.slice(star + 1);
		if (!moduleName.startsWith(prefix) || !moduleName.endsWith(suffix)) {
			return null;
		}
		return moduleName.slice(prefix.length, moduleName.length - suffix.length);
	}

	function configuredModuleCandidates(moduleName, config) {
		const rawOptions = config.options || config.rawCompilerOptions || {};
		const candidates = [];
		const baseUrl = typeof rawOptions.baseUrl === "string" && rawOptions.baseUrl
			? configPathBase(rawOptions.baseUrl)
			: configPathBase(rawOptions.pathsBasePath || "res://");
		if (!baseUrl) {
			return candidates;
		}
		const paths = rawOptions.paths && typeof rawOptions.paths === "object" ? rawOptions.paths : {};
		const patterns = Object.keys(paths).sort((left, right) => patternPrefixLength(right) - patternPrefixLength(left));

		for (const pattern of patterns) {
			const matched = matchPathPattern(pattern, moduleName);
			if (matched === null) {
				continue;
			}
			const targets = Array.isArray(paths[pattern]) ? paths[pattern] : [];
			for (const target of targets) {
				const targetText = String(target);
				const mapped = targetText.includes("*") ? targetText.replace("*", matched) : targetText;
				const mappedBase = normalizeResourcePath(`${baseUrl}/${mapped}`);
				for (const candidate of sourcePathCandidatesForBase(mappedBase)) {
					pushUnique(candidates, candidate);
				}
			}
		}

		if (typeof rawOptions.baseUrl === "string" && rawOptions.baseUrl) {
			for (const candidate of sourcePathCandidatesForBase(normalizeResourcePath(`${baseUrl}/${moduleName}`))) {
				pushUnique(candidates, candidate);
			}
		}
		return candidates;
	}

	function resolveProjectModule(tsApi, baseHost, moduleName, containingFile, config) {
		const sourceCandidates = isRelativeModuleName(moduleName) || moduleName.startsWith("res://")
			? sourceModuleCandidates(moduleName, containingFile)
			: configuredModuleCandidates(moduleName, config);
		for (const candidate of sourceCandidates) {
			if (!baseHost.fileExists(candidate)) {
				continue;
			}
			return {
				resolvedFileName: candidate,
				extension: sourceFileExtension(tsApi, candidate),
				isExternalLibraryImport: candidate.includes("/node_modules/")
			};
		}
		return undefined;
	}

	function packageSpecifierParts(moduleName) {
		const parts = String(moduleName || "").split("/");
		if (parts[0] && parts[0].startsWith("@")) {
			if (parts.length < 2 || !parts[1]) {
				return null;
			}
			const packageName = `${parts[0]}/${parts[1]}`;
			const subpathParts = parts.slice(2);
			return {
				packageName,
				subpath: subpathParts.length > 0 ? `./${subpathParts.join("/")}` : "."
			};
		}
		if (!parts[0]) {
			return null;
		}
		const subpathParts = parts.slice(1);
		return {
			packageName: parts[0],
			subpath: subpathParts.length > 0 ? `./${subpathParts.join("/")}` : "."
		};
	}

	function nodeModuleSearchDirectories(containingFile) {
		const directories = [];
		let dir = resourceDirname(containingFile);
		while (dir && !directories.includes(dir)) {
			directories.push(`${dir}${dir.endsWith("/") ? "" : "/"}node_modules`);
			if (dir === "res://" || dir === "user://") {
				break;
			}
			const parent = resourceDirname(dir);
			if (!parent || parent === dir) {
				break;
			}
			dir = parent;
		}
		if (!directories.includes("res://node_modules")) {
			directories.push("res://node_modules");
		}
		return directories;
	}

	function readPackageJson(baseHost, packageDir) {
		const packageJsonPath = `${packageDir}/package.json`;
		if (!baseHost.fileExists(packageJsonPath)) {
			return null;
		}
		try {
			return JSON.parse(baseHost.readFile(packageJsonPath) || "{}");
		} catch (_) {
			return null;
		}
	}

	function packageExportTarget(exportsValue, subpath) {
		if (exportsValue === undefined || exportsValue === null) {
			return "";
		}
		if (typeof exportsValue === "string") {
			return subpath === "." ? exportsValue : "";
		}
		if (Array.isArray(exportsValue)) {
			for (const entry of exportsValue) {
				const target = packageExportTarget(entry, subpath);
				if (target) {
					return target;
				}
			}
			return "";
		}
		if (typeof exportsValue !== "object") {
			return "";
		}
		const keys = Object.keys(exportsValue);
		const hasSubpathKeys = keys.some((key) => key === "." || key.startsWith("./"));
		if (hasSubpathKeys) {
			if (Object.prototype.hasOwnProperty.call(exportsValue, subpath)) {
				return packageExportTarget(exportsValue[subpath], ".");
			}
			for (const key of keys) {
				const starIndex = key.indexOf("*");
				if (starIndex < 0) {
					continue;
				}
				const prefix = key.slice(0, starIndex);
				const suffix = key.slice(starIndex + 1);
				if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) {
					continue;
				}
				const replacement = subpath.slice(prefix.length, subpath.length - suffix.length);
				const target = packageExportTarget(exportsValue[key], ".");
				if (target) {
					return target.includes("*") ? target.split("*").join(replacement) : target;
				}
			}
			return "";
		}
		for (const condition of ["types", "import", "node", "default"]) {
			if (Object.prototype.hasOwnProperty.call(exportsValue, condition)) {
				const target = packageExportTarget(exportsValue[condition], ".");
				if (target) {
					return target;
				}
			}
		}
		return "";
	}

	function packageTargetCandidates(packageDir, target, requireDotSlash = true) {
		if (typeof target !== "string" || !target) {
			return [];
		}
		let relativeTarget = "";
		if (target.startsWith("./")) {
			relativeTarget = target.slice(2);
		} else if (!requireDotSlash && !target.startsWith("../") && !target.startsWith("/") && !target.includes("://")) {
			relativeTarget = target;
		} else {
			return [];
		}
		const normalizedTarget = normalizeResourcePath(`${packageDir}/${relativeTarget}`);
		if (!normalizedTarget) {
			return [];
		}
		if (normalizedTarget !== packageDir && !normalizedTarget.startsWith(`${packageDir}/`)) {
			return [];
		}
		const candidates = [];
		const lower = normalizedTarget.toLowerCase();
		if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
			pushUnique(candidates, normalizedTarget);
			return candidates;
		}
		for (const extension of [".js", ".mjs", ".cjs", ".jsx"]) {
			if (lower.endsWith(extension)) {
				const stem = normalizedTarget.slice(0, -extension.length);
				if (extension === ".mjs") {
					pushUnique(candidates, `${stem}.d.mts`);
				} else if (extension === ".cjs") {
					pushUnique(candidates, `${stem}.d.cts`);
				}
				pushUnique(candidates, `${stem}.d.ts`);
				pushUnique(candidates, normalizedTarget);
				return candidates;
			}
		}
		return sourcePathCandidatesForBase(normalizedTarget);
	}

	function packageFallbackCandidates(packageDir, pkg, subpath) {
		if (subpath === ".") {
			const candidates = [];
			for (const field of ["types", "typings", "module", "main"]) {
				for (const candidate of packageTargetCandidates(packageDir, pkg && pkg[field], false)) {
					pushUnique(candidates, candidate);
				}
			}
			for (const candidate of sourcePathCandidatesForBase(`${packageDir}/index`)) {
				pushUnique(candidates, candidate);
			}
			return candidates;
		}
		return sourcePathCandidatesForBase(normalizeResourcePath(`${packageDir}/${subpath.slice(2)}`));
	}

	function resolvePackageModule(tsApi, baseHost, moduleName, containingFile) {
		if (!isBarePackageModuleName(moduleName)) {
			return undefined;
		}
		const parts = packageSpecifierParts(moduleName);
		if (!parts) {
			return undefined;
		}
		for (const nodeModulesDir of nodeModuleSearchDirectories(containingFile)) {
			const packageDir = normalizeResourcePath(`${nodeModulesDir}/${parts.packageName}`);
			if (!packageDir || !baseHost.directoryExists(packageDir)) {
				continue;
			}
			const pkg = readPackageJson(baseHost, packageDir) || {};
			const candidates = [];
			if (pkg.exports !== undefined) {
				for (const candidate of packageTargetCandidates(packageDir, packageExportTarget(pkg.exports, parts.subpath))) {
					pushUnique(candidates, candidate);
				}
				if (parts.subpath === ".") {
					for (const field of ["types", "typings"]) {
						for (const candidate of packageTargetCandidates(packageDir, pkg && pkg[field], false)) {
							pushUnique(candidates, candidate);
						}
					}
				}
			} else {
				for (const candidate of packageFallbackCandidates(packageDir, pkg, parts.subpath)) {
					pushUnique(candidates, candidate);
				}
			}
			for (const candidate of candidates) {
				if (!baseHost.fileExists(candidate)) {
					continue;
				}
				return {
					resolvedFileName: candidate,
					extension: sourceFileExtension(tsApi, candidate),
					isExternalLibraryImport: true
				};
			}
		}
		return undefined;
	}

	function sourceFileExtension(tsApi, filePath) {
		const lower = normalizePath(filePath).toLowerCase();
		if (lower.endsWith(".d.ts")) {
			return tsApi.Extension.Dts;
		}
		if (lower.endsWith(".d.mts")) {
			return tsApi.Extension.Dmts || tsApi.Extension.Dts;
		}
		if (lower.endsWith(".d.cts")) {
			return tsApi.Extension.Dcts || tsApi.Extension.Dts;
		}
		if (lower.endsWith(".tsx")) {
			return tsApi.Extension.Tsx;
		}
		if (lower.endsWith(".ts")) {
			return tsApi.Extension.Ts;
		}
		if (lower.endsWith(".jsx")) {
			return tsApi.Extension.Jsx;
		}
		return tsApi.Extension.Js;
	}

	function parentDirs(filePath) {
		const dirs = [];
		let dir = resourceDirname(filePath);
		while (dir && !dirs.includes(dir)) {
			dirs.push(dir);
			if (dir === "res://" || dir === "user://") {
				break;
			}
			const parent = resourceDirname(dir);
			if (parent === dir) {
				break;
			}
			dir = parent;
		}
		return dirs;
	}

	function createSourceContext(sources, projectRoot = "", directoryEntries = null) {
		const sourceMap = new Map();
		const directories = new Set(["res://"]);

		for (const source of sources) {
			const filePath = normalizePath(source.path);
			sourceMap.set(filePath, String(source.source || ""));
			for (const dir of parentDirs(filePath)) {
				directories.add(dir);
			}
		}

		return {
			sourceMap,
			sourceFiles: Array.from(sourceMap.keys()).sort(),
			directories,
			projectRoot,
			directoryEntries,
			inputs: new Map()
		};
	}

	function normalizeDirectoryPath(directoryName) {
		let normalized = normalizePath(directoryName);
		while (normalized.length > "res://".length && normalized.endsWith("/")) {
			normalized = normalized.slice(0, -1);
		}
		return normalized;
	}

	function toTypescriptVirtualPath(filePath) {
		const normalized = normalizePath(filePath);
		if (normalized === "res://") {
			return "/__gode_res__";
		}
		if (normalized.startsWith("res://")) {
			return `/__gode_res__/${normalized.slice("res://".length)}`;
		}
		return normalized;
	}

	function projectDirectoryEntries(context, virtualDirectory) {
		// Prune automatic discovery; explicit imports still go through the compiler host.
		const directory = fromTypescriptVirtualPath(virtualDirectory);
		if (!directory.startsWith("res://")) {
			return { files: [], directories: [] };
		}
		const relative = directory.slice("res://".length);
		const skipped = [".godot", ".gode", "node_modules", "addons/gode/tsc", "addons/gode/types"];
		const hasMarker = name => {
			const marker = `${directory}${directory.endsWith("/") ? "" : "/"}${name}`;
			return fs.existsSync(marker) && fs.statSync(marker).isFile();
		};
		if (relative && (skipped.some(prefix => relative === prefix || relative.startsWith(`${prefix}/`)) ||
				hasMarker(".gdignore") || hasMarker("project.godot"))) {
			return { files: [], directories: [] };
		}
		return context.directoryEntries(directory);
	}

	function fromTypescriptVirtualPath(filePath) {
		const normalized = normalizePath(filePath);
		if (normalized === "/__gode_res__") {
			return "res://";
		}
		if (normalized.startsWith("/__gode_res__/")) {
			return `res://${normalized.slice("/__gode_res__/".length)}`;
		}
		return normalized;
	}

	function isUnderDirectory(filePath, directoryName) {
		const normalizedDirectory = normalizeDirectoryPath(directoryName);
		if (normalizedDirectory === "res://") {
			return filePath.startsWith("res://");
		}
		return filePath === normalizedDirectory || filePath.startsWith(`${normalizedDirectory}/`);
	}

	function matchesExtension(filePath, extensions) {
		if (!Array.isArray(extensions) || extensions.length === 0) {
			return true;
		}
		const lower = filePath.toLowerCase();
		return extensions.some((extension) => lower.endsWith(String(extension).toLowerCase()));
	}

	function normalizeTypescriptVirtualDirectoryPath(directoryName) {
		let normalized = normalizePath(directoryName);
		while (normalized.length > 1 && normalized.endsWith("/")) {
			normalized = normalized.slice(0, -1);
		}
		return normalized;
	}

	function fileSystemEntriesForVirtualDirectory(virtualSourceFiles, directoryName) {
		const directory = normalizeTypescriptVirtualDirectoryPath(directoryName);
		const prefix = directory === "/__gode_res__" ? "/__gode_res__/" : `${directory}/`;
		const files = [];
		const directories = new Set();

		for (const filePath of virtualSourceFiles) {
			if (!filePath.startsWith(prefix)) {
				continue;
			}
			const relative = filePath.slice(prefix.length);
			if (!relative) {
				continue;
			}
			const slash = relative.indexOf("/");
			if (slash === -1) {
				files.push(relative);
			} else {
				directories.add(relative.slice(0, slash));
			}
		}

		return {
			files,
			directories: Array.from(directories)
		};
	}

	function readDirectoryWithTypescript(tsApi, context, directoryName, extensions, excludes, includes, depth) {
		if (tsApi && typeof tsApi.matchFiles === "function") {
			const virtualSourceFiles = context.sourceFiles.map((filePath) => toTypescriptVirtualPath(filePath)).sort();
			const virtualDirectory = toTypescriptVirtualPath(normalizeDirectoryPath(directoryName));
			return tsApi.matchFiles(
				virtualDirectory,
				extensions,
				excludes && excludes.map(toTypescriptVirtualPath),
				includes && includes.map(toTypescriptVirtualPath),
				true,
				toTypescriptVirtualPath("res://"),
				depth,
				(directory) => context.projectRoot ? projectDirectoryEntries(context, directory)
					: fileSystemEntriesForVirtualDirectory(virtualSourceFiles, directory),
				(filePath) => context.projectRoot
					? normalizePath(tsApi.sys.realpath(path.join(context.projectRoot,
						fromTypescriptVirtualPath(filePath).slice("res://".length))))
					: normalizePath(filePath)
			).map((filePath) => fromTypescriptVirtualPath(filePath));
		}

		return context.sourceFiles.filter((filePath) => {
			return isUnderDirectory(filePath, directoryName) && matchesExtension(filePath, extensions);
		});
	}

	function categoryName(tsApi, category) {
		switch (category) {
			case tsApi.DiagnosticCategory.Warning:
				return "warning";
			case tsApi.DiagnosticCategory.Message:
				return "message";
			case tsApi.DiagnosticCategory.Suggestion:
				return "suggestion";
			default:
				return "error";
		}
	}

	function diagnosticToObject(tsApi, diagnostic) {
		const file = diagnostic.file;
		const position = file && typeof diagnostic.start === "number"
			? file.getLineAndCharacterOfPosition(diagnostic.start)
			: null;
		return {
			category: categoryName(tsApi, diagnostic.category),
			code: diagnostic.code || 0,
			message: tsApi.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
			file: file ? normalizePath(file.fileName) : "",
			line: position ? position.line + 1 : 0,
			column: position ? position.character + 1 : 0
		};
	}

	function readTsConfig(tsApi, host) {
		const configPath = "res://tsconfig.json";
		if (!host.fileExists(configPath)) {
			return { options: {}, rawCompilerOptions: {}, diagnostics: [], fileNames: [], hasConfig: false };
		}

		const config = tsApi.readConfigFile(configPath, host.readFile);
		if (config.error) {
			return { options: {}, rawCompilerOptions: {}, diagnostics: [config.error], fileNames: [], hasConfig: true };
		}

		const rawCompilerOptions = {
			ignoreDeprecations: "6.0",
			...((config.config && config.config.compilerOptions) || {})
		};
		const configObject = {
			...(config.config || {}),
			compilerOptions: rawCompilerOptions
		};
		const parsed = tsApi.parseJsonConfigFileContent(
			configObject,
			{
					useCaseSensitiveFileNames: true,
					fileExists: host.fileExists,
					readFile: host.readFile,
					readDirectory: host.readDirectory,
					getCurrentDirectory: () => "res://",
					onUnRecoverableConfigFileDiagnostic: () => {}
				},
			"res://"
		);

		return {
			options: parsed.options || {},
			rawCompilerOptions,
			diagnostics: parsed.errors || [],
			fileNames: (parsed.fileNames || []).map((fileName) => normalizePath(fileName)).sort(),
			hasConfig: true
		};
	}

	function createBaseHost(context, tsApi) {
		const recordInput = (fileName, exists, extra = {}) => {
			// Failed probes matter too: adding a missing module must invalidate the cache.
			const key = `${extra.directory ? "directory" : "file"}:${fileName}`;
			context.inputs.set(key, { ...context.inputs.get(key), path: fileName, exists, ...extra });
		};
		const readFile = (fileName) => {
			const normalized = normalizePath(fileName);
			if (context.sourceMap.has(normalized)) {
				return context.sourceMap.get(normalized);
			}
			if (!fs.existsSync(normalized)) {
				recordInput(normalized, false, { source: null });
				return undefined;
			}
			const source = fs.readFileSync(normalized, "utf8");
			recordInput(normalized, true, { source });
			return source;
		};

		const fileExists = (fileName) => {
			const normalized = normalizePath(fileName);
			if (context.sourceMap.has(normalized)) {
				return true;
			}
			const exists = fs.existsSync(normalized);
			recordInput(normalized, exists);
			return exists;
		};

		const directoryExists = (directoryName) => {
			const normalized = normalizeDirectoryPath(directoryName);
			if (context.directories.has(normalized)) {
				return true;
			}
			const exists = fs.existsSync(normalized) && fs.statSync(normalized).isDirectory();
			recordInput(normalized, exists, { directory: true });
			return exists;
		};

		const readDirectory = (directoryName, extensions, excludes, includes, depth) => {
			return readDirectoryWithTypescript(tsApi, context, directoryName, extensions, excludes, includes, depth);
		};

		return {
			fileExists,
			readFile,
			directoryExists,
			readDirectory
		};
	}

	function createHost(tsApi, context, options, config) {
		const baseHost = createBaseHost(context, tsApi);
		const host = tsApi.createCompilerHost(options, true);
		host.useCaseSensitiveFileNames = () => true;
		host.getCurrentDirectory = () => "res://";
		host.getCanonicalFileName = (fileName) => normalizePath(fileName);
		host.getNewLine = () => "\n";
		host.fileExists = baseHost.fileExists;
		host.readFile = baseHost.readFile;
		host.directoryExists = baseHost.directoryExists;
		host.readDirectory = baseHost.readDirectory;
		host.getDirectories = () => [];
		host.writeFile = () => {};
		host.getSourceFile = (fileName, languageVersion) => {
			const source = baseHost.readFile(fileName);
			if (source === undefined) {
				return undefined;
			}
			return tsApi.createSourceFile(normalizePath(fileName), source, languageVersion, true);
		};
		host.resolveModuleNames = (moduleNames, containingFile) => moduleNames.map((moduleName) => {
			if (moduleName === "godot") {
				return {
					resolvedFileName: "res://addons/gode/types/godot.d.ts",
					extension: tsApi.Extension.Dts,
					isExternalLibraryImport: false
				};
			}
			const sourceResolved = resolveProjectModule(tsApi, baseHost, moduleName, normalizePath(containingFile), config);
			if (sourceResolved) {
				return sourceResolved;
			}
			const packageResolved = resolvePackageModule(tsApi, baseHost, moduleName, normalizePath(containingFile));
			if (packageResolved) {
				return packageResolved;
			}
			const resolved = tsApi.resolveModuleName(
				moduleName,
				normalizePath(containingFile),
				options,
				host
			).resolvedModule;
			return resolved || undefined;
		});

		return host;
	}

	function defaultCompilerOptions(tsApi) {
		return {
			target: tsApi.ScriptTarget.ES2022,
			module: tsApi.ModuleKind.ESNext,
			moduleResolution: tsApi.ModuleResolutionKind.Bundler || tsApi.ModuleResolutionKind.Node10,
			jsx: tsApi.JsxEmit.React,
			strict: true,
			isolatedModules: true,
			forceConsistentCasingInFileNames: true,
			useDefineForClassFields: true,
			esModuleInterop: true,
			allowSyntheticDefaultImports: true,
			experimentalDecorators: true,
			skipLibCheck: true,
			types: [],
			ignoreDeprecations: "6.0",
			inlineSourceMap: true,
			inlineSources: true,
			declaration: false,
			noEmit: true
		};
	}

	function sourceRootForSource(filePath) {
		const normalized = normalizePath(filePath);
		const slash = normalized.lastIndexOf("/");
		if (slash < 0) {
			return "";
		}
		for (const prefix of ["res://", "user://"]) {
			if (normalized.startsWith(prefix) && slash < prefix.length) {
				return prefix;
			}
		}
		return normalized.slice(0, slash + 1);
	}

	function isEmittableSource(filePath) {
		const normalized = normalizePath(filePath).toLowerCase();
		return (normalized.endsWith(".ts") || normalized.endsWith(".tsx")) && !normalized.endsWith(".d.ts");
	}

	function sourceToOutputPath(filePath) {
		const normalized = normalizeResourcePath(filePath);
		return normalized.replace(/\.tsx?$/i, ".js");
	}

	function resourcePathBody(filePath) {
		const normalized = normalizeResourcePath(filePath);
		return normalized.startsWith("res://") ? normalized.slice("res://".length) : normalized;
	}

	function relativeOutputSpecifier(fromSourcePath, toSourcePath) {
		const fromDir = path.posix.dirname(resourcePathBody(fromSourcePath));
		const targetPath = resourcePathBody(sourceToOutputPath(toSourcePath));
		let relative = path.posix.relative(fromDir === "." ? "" : fromDir, targetPath).replace(/\\/g, "/");
		if (!relative.startsWith(".")) {
			relative = `./${relative}`;
		}
		return relative;
	}

	function isStringLiteralNode(tsApi, node) {
		return node && (node.kind === tsApi.SyntaxKind.StringLiteral || node.kind === tsApi.SyntaxKind.NoSubstitutionTemplateLiteral);
	}

	function rewrittenProjectModuleSpecifier(tsApi, baseHost, specifierText, sourcePath, config) {
		const resolved = resolveProjectModule(tsApi, baseHost, specifierText, sourcePath, config);
		if (!resolved || !isEmittableSource(resolved.resolvedFileName)) {
			return "";
		}
		const replacement = relativeOutputSpecifier(sourcePath, resolved.resolvedFileName);
		return replacement === specifierText ? "" : replacement;
	}

	function findDefaultClass(tsApi, sourceFile) {
		let exportedName;
		for (const statement of sourceFile.statements) {
			if (tsApi.isClassDeclaration(statement) && statement.modifiers &&
					statement.modifiers.some(modifier => modifier.kind === tsApi.SyntaxKind.DefaultKeyword)) {
				return statement;
			}
			if (tsApi.isExportAssignment(statement) && !statement.isExportEquals &&
					tsApi.isIdentifier(statement.expression)) {
				exportedName = statement.expression.text;
			} else if (tsApi.isExportDeclaration(statement) && !statement.moduleSpecifier &&
					!statement.isTypeOnly && statement.exportClause && tsApi.isNamedExports(statement.exportClause)) {
				for (const specifier of statement.exportClause.elements) {
					if (!specifier.isTypeOnly && specifier.name.text === "default") {
						exportedName = (specifier.propertyName || specifier.name).text;
					}
				}
			}
		}
		return sourceFile.statements.find(statement => tsApi.isClassDeclaration(statement) &&
			statement.name && statement.name.text === exportedName);
	}

	function isGodotScriptClass(tsApi, program, classNode) {
		if (!classNode) {
			return false;
		}
		const checker = program.getTypeChecker();
		const visited = new Set();
		function inheritsGodotObject(type) {
			const symbol = type.getSymbol();
			if (!symbol || visited.has(symbol)) {
				return false;
			}
			visited.add(symbol);
			return (symbol.declarations || []).some(declaration => {
				if (!tsApi.isClassDeclaration(declaration) && !tsApi.isClassExpression(declaration)) {
					return false;
				}
				if (declaration.name && (declaration.name.text === "GodotObject" || declaration.name.text === "_GodotObject") &&
						normalizePath(declaration.getSourceFile().fileName) === "res://addons/gode/types/godot.d.ts") {
					return true;
				}
				// Follow runtime extends clauses, not implemented or merged interfaces.
				return (declaration.heritageClauses || []).some(clause =>
					clause.token === tsApi.SyntaxKind.ExtendsKeyword && clause.types.some(base =>
						inheritsGodotObject(checker.getTypeAtLocation(base.expression))));
			});
		}
		return inheritsGodotObject(checker.getTypeAtLocation(classNode));
	}

	function scriptMethodArgumentCounts(tsApi, program, sourcePath) {
		const sourceFile = program.getSourceFile(sourcePath);
		const classNode = sourceFile && findDefaultClass(tsApi, sourceFile);
		if (!classNode) {
			return [];
		}
		const checker = program.getTypeChecker();
		return checker.getPropertiesOfType(checker.getTypeAtLocation(classNode)).flatMap(property => {
			// Native methods are handled by Godot, not by the script instance.
			if (!(property.declarations || []).some(declaration =>
					normalizePath(declaration.getSourceFile().fileName) !== "res://addons/gode/types/godot.d.ts")) {
				return [];
			}
			const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(property, classNode));
			const signatures = checker.getSignaturesOfType(type, tsApi.SignatureKind.Call);
			return signatures.length ? [[property.getName(), Math.max(...signatures.map(signature => signature.parameters.length))]] : [];
		}).sort(([left], [right]) => left.localeCompare(right));
	}

	// Use the checked program, not transpileModule's isolated syntax tree. A
	// type-only dependency can change the shape without changing this source.
	function reloadMetadata(ts, program, path) {
		const checker = program.getTypeChecker();
		const result = new Map();
		const unknown = Symbol();
		// Bound expansion even for large branching or recursive project types.
		let remaining, dependsOnClass;
		function signature(type, stack = []) {
			if (type?.isThisType) type = type.getConstraint();
			if (--remaining < 0 || !type || stack.length > 16 || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown |
					ts.TypeFlags.TypeParameter | ts.TypeFlags.Conditional | ts.TypeFlags.IndexedAccess)) throw unknown;
			if (stack.includes(type)) return ["ref", stack.indexOf(type)];
			const child = t => signature(t, [...stack, type]);
			if (type.isUnionOrIntersection()) return [type.flags, type.types.map(child)];
			const label = checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
			if (!(type.flags & ts.TypeFlags.Object)) return label;
			const declaration = type.symbol?.declarations?.[0];
			const source = declaration && normalizePath(declaration.getSourceFile().fileName);
			// A project class is recreated when its module is evaluated again.
			// Plain JS objects keep the old prototype, unlike attached Godot scripts.
			if (declaration && (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) &&
					!declaration.getSourceFile().isDeclarationFile && !isGodotScriptClass(ts, program, declaration)) {
				dependsOnClass = true;
			}
			if (declaration && (ts.isClassDeclaration(declaration) || source.includes("/addons/gode/types/") ||
					program.isSourceFileDefaultLibrary(declaration.getSourceFile()) || source.includes("/tsc/lib/lib."))) {
				return [source, label, checker.getTypeArguments(type).map(child)];
			}
			const calls = type.getCallSignatures().map(sig => [
				sig.parameters.map(p => child(checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration))),
				child(sig.getReturnType())
			]);
			const fields = checker.getPropertiesOfType(type).map(p => [p.name, !!(p.flags & ts.SymbolFlags.Optional),
				child(checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration || declaration))]);
			return [label, calls, fields, checker.getIndexInfosOfType(type).map(i => [child(i.keyType), child(i.type)])];
		}
		const file = program.getSourceFile(path);
		for (const node of file.statements) {
			if (!ts.isClassDeclaration(node) || !isGodotScriptClass(ts, program, node)) continue;
			const info = { owner: path + ":" + (node.name?.text || "default"), private: false, fields: [] };
			const members = node.members.flatMap(m => ts.isConstructorDeclaration(m) ?
				m.parameters.filter(p => ts.isParameterPropertyDeclaration(p, m)) : [m]);
			for (const m of members) {
				if (m.modifiers?.some(x => x.kind === ts.SyntaxKind.StaticKeyword || x.kind === ts.SyntaxKind.DeclareKeyword)) continue;
				if (m.name && ts.isPrivateIdentifier(m.name)) info.private = true;
				if ((!ts.isPropertyDeclaration(m) && !ts.isParameter(m)) ||
						!(ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) continue;
				if (m.type && ts.isTypeReferenceNode(m.type) && m.type.typeName.text === "Signal" && !m.initializer) continue;
				let shape = null;
				remaining = 512;
				dependsOnClass = false;
				try {
					shape = JSON.stringify(signature(checker.getTypeAtLocation(m)));
				} catch (error) {
					if (error !== unknown) throw error;
				}
				info.fields.push(dependsOnClass ? [m.name.text, shape, true] : [m.name.text, shape]);
			}
			result.set(node.pos, info);
		}
		return result;
	}

	function createProjectModuleSpecifierTransformer(tsApi, sourcePath, context, config, metadata, argumentCounts) {
		const baseHost = createBaseHost(context, tsApi);

		return (transformContext) => {
			const factory = transformContext.factory || tsApi.factory;
			let defaultClass;

			function rewriteModuleSpecifier(specifierNode) {
				if (!isStringLiteralNode(tsApi, specifierNode)) {
					return specifierNode;
				}
				const replacement = rewrittenProjectModuleSpecifier(tsApi, baseHost, specifierNode.text, sourcePath, config);
				return replacement ? factory.createStringLiteral(replacement) : specifierNode;
			}

			function preserveNativeSignal(member) {
				if (!tsApi.isPropertyDeclaration(member) || member.initializer || !tsApi.isIdentifier(member.name) ||
						(member.modifiers && member.modifiers.some(modifier => modifier.kind === tsApi.SyntaxKind.StaticKeyword)) ||
						!member.type || !tsApi.isTypeReferenceNode(member.type) || !tsApi.isIdentifier(member.type.typeName) ||
						member.type.typeName.text !== "Signal" || !member.type.typeArguments || !member.type.typeArguments.length) {
					return member;
				}
				// Signal<T> declares an engine-owned signal. Its object is bound during
				// super(), so an emitted class field would replace it with undefined.
				const modifiers = member.modifiers || [];
				if (modifiers.some(modifier => modifier.kind === tsApi.SyntaxKind.DeclareKeyword)) {
					return member;
				}
				const declaration = factory.updatePropertyDeclaration(member,
					[...modifiers, factory.createModifier(tsApi.SyntaxKind.DeclareKeyword)], member.name,
					member.questionToken || member.exclamationToken, member.type, member.initializer);
				declaration.flags |= tsApi.NodeFlags.Ambient;
				return declaration;
			}

			function reloadMember(member, info) {
				if (!tsApi.isPropertyDeclaration(member) ||
						(!member.initializer && !transformContext.getCompilerOptions().useDefineForClassFields) ||
						member.modifiers?.some(x => x.kind === tsApi.SyntaxKind.StaticKeyword ||
							x.kind === tsApi.SyntaxKind.AbstractKeyword || x.kind === tsApi.SyntaxKind.DeclareKeyword) ||
						!info.fields.some(([name]) => name === member.name.text)) return member;
				const key = factory.createStringLiteral(member.name.text);
				const runtime = factory.createPropertyAccessExpression(factory.createIdentifier("globalThis"), "__gode_reload");
				const lookup = method => factory.createCallExpression(factory.createPropertyAccessExpression(runtime, method),
					undefined, [factory.createThis(), key]);
				const init = factory.createConditionalExpression(factory.createLogicalAnd(runtime, lookup("has")),
					undefined, lookup("get"), undefined, member.initializer || factory.createVoidZero());
				return factory.updatePropertyDeclaration(member, member.modifiers, member.name,
					member.questionToken || member.exclamationToken, member.type, init);
			}

			function visit(node) {
				// Record metadata on the actual default class, including local exports
				// and anonymous classes, before any user static initializer can construct it.
				// The native Resource constructor uses this to attach the script to
				// the existing JS object instead of invoking its constructor again.
				const isDefault = node === defaultClass;
				const info = tsApi.isClassDeclaration(node) && metadata.get(node.pos);
				if (info) {
					const descriptor = factory.createPropertyDeclaration(
						[factory.createModifier(tsApi.SyntaxKind.StaticKeyword)],
						factory.createComputedPropertyName(factory.createCallExpression(
							factory.createPropertyAccessExpression(factory.createIdentifier("Symbol"), "for"),
							undefined, [factory.createStringLiteral("__gode.reload__")])),
						undefined, undefined, factory.createStringLiteral(JSON.stringify(info)));
					node = factory.updateClassDeclaration(node, node.modifiers, node.name, node.typeParameters,
						node.heritageClauses, [descriptor, ...node.members.map(m => reloadMember(m, info))]);
				}
				if (isDefault) {
					const hasBase = node.heritageClauses &&
						node.heritageClauses.some(clause => clause.token === tsApi.SyntaxKind.ExtendsKeyword);
					const marker = factory.createPropertyDeclaration(
						[factory.createModifier(tsApi.SyntaxKind.StaticKeyword)],
						factory.createComputedPropertyName(factory.createCallExpression(
							factory.createPropertyAccessExpression(factory.createIdentifier("Symbol"), "for"),
							undefined, [factory.createStringLiteral("__gode.script_path__")])),
						undefined, undefined, factory.createStringLiteral(sourcePath));
					// Signal annotations are native declarations only on actual Godot
					// subclasses. Ordinary TypeScript classes keep their field semantics.
					const members = info ? node.members.map(preserveNativeSignal) : node.members;
					const counts = factory.createPropertyDeclaration(
						[factory.createModifier(tsApi.SyntaxKind.StaticKeyword)],
						factory.createComputedPropertyName(factory.createCallExpression(
							factory.createPropertyAccessExpression(factory.createIdentifier("Symbol"), "for"),
							undefined, [factory.createStringLiteral("__gode.method_argument_counts__")])),
						undefined, undefined, factory.createObjectLiteralExpression(argumentCounts.map(([name, count]) =>
							factory.createPropertyAssignment(factory.createComputedPropertyName(factory.createStringLiteral(name)),
								factory.createNumericLiteral(count)))));
					node = factory.updateClassDeclaration(node, node.modifiers, node.name,
						node.typeParameters, node.heritageClauses, [...(hasBase ? [marker] : []), counts, ...members]);
				}
				if (tsApi.isImportDeclaration(node) && node.moduleSpecifier) {
					const moduleSpecifier = rewriteModuleSpecifier(node.moduleSpecifier);
					if (moduleSpecifier !== node.moduleSpecifier) {
						return factory.updateImportDeclaration(
								node,
								node.modifiers,
								node.importClause,
								moduleSpecifier,
								node.attributes || node.assertClause);
					}
				}

				if (tsApi.isExportDeclaration(node) && node.moduleSpecifier) {
					const moduleSpecifier = rewriteModuleSpecifier(node.moduleSpecifier);
					if (moduleSpecifier !== node.moduleSpecifier) {
						return factory.updateExportDeclaration(
								node,
								node.modifiers,
								node.isTypeOnly,
								node.exportClause,
								moduleSpecifier,
								node.attributes || node.assertClause);
					}
				}

				if (tsApi.isCallExpression(node) &&
						node.expression.kind === tsApi.SyntaxKind.ImportKeyword &&
						node.arguments.length > 0) {
					const moduleSpecifier = rewriteModuleSpecifier(node.arguments[0]);
					if (moduleSpecifier !== node.arguments[0]) {
						const args = [moduleSpecifier, ...Array.prototype.slice.call(node.arguments, 1)];
						return factory.updateCallExpression(node, node.expression, node.typeArguments, args);
					}
				}
				return tsApi.visitEachChild(node, visit, transformContext);
			}

			return (sourceFile) => {
				defaultClass = findDefaultClass(tsApi, sourceFile);
				return tsApi.visitNode(sourceFile, visit);
			};
		};
	}

	function projectRootNames(config, sources) {
		if (config.hasConfig) {
			return config.fileNames.slice();
		}
		return sources.map((source) => normalizePath(source.path));
	}

	function emittableProgramSources(program) {
		const outputs = [];
		for (const sourceFile of program.getSourceFiles()) {
			const sourcePath = normalizePath(sourceFile.fileName);
			if (!sourcePath.startsWith("res://") || sourcePath.includes("/node_modules/") || !isEmittableSource(sourcePath)) {
				continue;
			}
			outputs.push({
				path: sourcePath,
				source: sourceFile.text
			});
		}
		outputs.sort((left, right) => left.path.localeCompare(right.path));
		return outputs;
	}

	globalThis.__gode_collect_typescript_project_sources = function(projectRoot, directoryEntries) {
		try {
			const tsApi = getTypescript();
			const context = createSourceContext([], projectRoot, directoryEntries);
			const host = createBaseHost(context, tsApi);
			const config = readTsConfig(tsApi, host);
			// Missing explicit files are diagnosed by createProgram, rather than by native reads.
			return { ok: true, files: config.fileNames.filter(host.fileExists), diagnostics: [] };
		} catch (error) {
			return { ok: false, files: [], diagnostics: [{ category: "error", code: 0,
				message: String(error.stack || error), file: "", line: 0, column: 0 }] };
		}
	};

	globalThis.__gode_compile_typescript_project = function(files) {
		try {
			const tsApi = getTypescript();
			const sources = Array.isArray(files) ? files : [];
			const context = createSourceContext(sources);
			const baseHost = createBaseHost(context, tsApi);
			const config = readTsConfig(tsApi, baseHost);
			const compilerOptions = {
				...defaultCompilerOptions(tsApi),
				...config.options,
				module: tsApi.ModuleKind.ESNext,
				moduleResolution: tsApi.ModuleResolutionKind.Bundler || tsApi.ModuleResolutionKind.Node10,
				noEmit: true,
				sourceMap: false,
				inlineSourceMap: true,
				inlineSources: true,
				declaration: false,
				allowImportingTsExtensions: false
			};
			const host = createHost(tsApi, context, compilerOptions, config);
			const rootNames = projectRootNames(config, sources);
			for (const internalType of ["res://addons/gode/types/globals.d.ts"]) {
				if (fs.existsSync(internalType) && !rootNames.includes(internalType)) {
					rootNames.push(internalType);
				}
			}

			const program = tsApi.createProgram(rootNames, compilerOptions, host);
			const diagnostics = [...config.diagnostics, ...tsApi.getPreEmitDiagnostics(program)];
			const emitOptions = {
				...compilerOptions,
				noEmit: false,
				noEmitOnError: false
			};
			const outputs = [];

			for (const source of emittableProgramSources(program)) {
				const sourcePath = source.path;
				const sourceEmitOptions = {
					...emitOptions,
					sourceRoot: sourceRootForSource(sourcePath)
				};
				const result = tsApi.transpileModule(String(source.source || ""), {
					compilerOptions: sourceEmitOptions,
					fileName: sourcePath,
					reportDiagnostics: true,
					transformers: {
						before: [createProjectModuleSpecifierTransformer(tsApi, sourcePath, context, config,
							reloadMetadata(tsApi, program, sourcePath), scriptMethodArgumentCounts(tsApi, program, sourcePath))]
					}
				});
				outputs.push({
					source: sourcePath,
					code: result.outputText || "",
					sourceMap: result.sourceMapText || ""
				});
				if (result.diagnostics) {
					diagnostics.push(...result.diagnostics);
				}
			}

			const diagnosticsOut = diagnostics.map((diagnostic) => diagnosticToObject(tsApi, diagnostic));
			const hasErrors = diagnostics.some((diagnostic) => diagnostic.category === tsApi.DiagnosticCategory.Error);
			return {
				ok: !hasErrors,
				outputs,
				diagnostics: diagnosticsOut,
				inputs: Array.from(context.inputs.values()).sort((left, right) =>
					left.path.localeCompare(right.path) || Number(!!left.directory) - Number(!!right.directory))
			};
		} catch (error) {
			return {
				ok: false,
				outputs: [],
				diagnostics: [{
					category: "error",
					code: 0,
					message: error && (error.stack || error.message) || String(error),
					file: "",
					line: 0,
					column: 0
				}]
			};
		}
};
})();
