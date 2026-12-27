"use strict";

(function() {
	const fs = require("fs");
	const { isBuiltin } = require("module");
	const path = require("path");
	const GODOT_TYPES = "/addons/gode/types/godot.d.ts";
	const GLOBAL_TYPES = "/addons/gode/types/globals.d.ts";
	const LIB_DIRECTORY = "/addons/gode/tsc/lib";

	let ts = null;

	function getTypescript() {
		if (!ts) {
			ts = require("res://addons/gode/tsc/lib/typescript.js");
		}
		return ts;
	}

	// TypeScript treats the first component of res:// as a URL authority. Its
	// filesystem instead has one logical root, shared by discovery and compilation.
	// Never pass a logical /path to Node's filesystem as a machine path.
	function projectPath(fileName, base = "/") {
		let name = fileName.replace(/\\/g, "/");
		if (name.startsWith("res://")) {
			name = "/" + name.slice("res://".length);
		}
		if (name.startsWith("//") || /^[a-z][\w+.-]*:/i.test(name)) return "";
		// Normalize without a leading slash so extra ".." segments remain visible.
		const relative = (name.startsWith("/") ? path.posix.normalize(name.slice(1)) :
			path.posix.join(base.slice(1), name)).replace(/\/$/, "");
		if (relative === ".." || relative.startsWith("../")) return "";
		return relative === "." ? "/" : "/" + relative;
	}

	function resourcePath(fileName) {
		return "res://" + fileName.slice(1);
	}

	// TypeScript probes JSX files even when the project has no JSX setting.
	// Keep discovery, references and module resolution on the same file set.
	function supportedInput(name) {
		return !/\.[jt]sx$/i.test(name);
	}

	function isProjectScript(file) {
		return !file.isDeclarationFile && file.fileName.startsWith("/") &&
			/\.ts$/i.test(file.fileName) && !file.fileName.includes("/node_modules/");
	}

	function emptyEntries() {
		return { files: [], directories: [] };
	}

	function indexSources(sources) {
		const files = new Map();
		const directories = new Map([["/", emptyEntries()]]);
		for (const source of sources) {
			const name = projectPath(source.path);
			if (!name) {
				throw new Error("Expected a project resource path: " + source.path);
			}
			if (!files.has(name)) {
				const parent = path.posix.dirname(name);
				let directory = parent;
				while (!directories.has(directory)) {
					directories.set(directory, emptyEntries());
					directory = path.posix.dirname(directory);
				}
				directories.get(parent).files.push(path.posix.basename(name));
			}
			files.set(name, String(source.source || ""));
		}
		for (const [directory, entries] of directories) {
			if (directory !== "/") {
				directories.get(path.posix.dirname(directory)).directories.push(path.posix.basename(directory));
			}
			entries.files.sort();
		}
		return { files, directories };
	}

	const skippedDirectories = ["/.godot", "/.gode", "/node_modules", "/addons/gode/tsc", "/addons/gode/types"];

	function projectDirectoryEntries(directory, readEntries) {
		// Only automatic discovery observes the markers. Imports can still load
		// files explicitly, including declarations outside the discovered roots.
		if (directory !== "/") {
			if (skippedDirectories.some(dir => directory === dir || directory.startsWith(dir + "/"))) {
				return emptyEntries();
			}
			for (const marker of [".gdignore", "project.godot"]) {
				const file = resourcePath(directory) + "/" + marker;
				if (fs.existsSync(file) && fs.statSync(file).isFile()) {
					return emptyEntries();
				}
			}
		}
		return readEntries(resourcePath(directory));
	}

	function createProjectFileSystem(tsApi, sources, projectRoot, readEntries) {
		const { files, directories } = indexSources(sources);
		const inputs = new Map();
		const installedLib = path.dirname(tsApi.getDefaultLibFilePath({})).replace(/\\/g, "/");

		// The compiler's standard library is bundled with the addon. A standalone
		// Node host may load that same library from its installation directory.
		function ioPath(name) {
			if (name.startsWith(LIB_DIRECTORY + "/lib.") && name.endsWith(".d.ts")) {
				return installedLib + name.slice(LIB_DIRECTORY.length);
			}
			return resourcePath(name);
		}

		function probe(name, directory = false) {
			const key = (directory ? "directory:" : "file:") + name;
			let input = inputs.get(key);
			if (!input) {
				const file = ioPath(name);
				const stat = fs.existsSync(file) && fs.statSync(file);
				const exists = !!stat && (directory ? stat.isDirectory() : stat.isFile());
				// The native cache also needs failed probes to notice new modules.
				input = { path: resourcePath(name), exists, directory };
				inputs.set(key, input);
			}
			return input;
		}

		function fileExists(fileName) {
			const name = projectPath(fileName);
			return !!name && supportedInput(name) && (files.has(name) || probe(name).exists);
		}

		function directoryExists(directoryName) {
			const directory = projectPath(directoryName);
			return !!directory && (directories.has(directory) || probe(directory, true).exists);
		}

		function readFile(fileName) {
			const name = projectPath(fileName);
			if (!name || !supportedInput(name)) return undefined;
			if (files.has(name)) return files.get(name);
			const input = probe(name);
			if (!Object.hasOwn(input, "source")) {
				input.source = input.exists ? fs.readFileSync(ioPath(name), "utf8") : null;
			}
			return input.source ?? undefined;
		}

		function getEntries(fileName) {
			const directory = projectPath(fileName);
			if (!directory) return emptyEntries();
			return readEntries
				? projectDirectoryEntries(directory, readEntries)
				: directories.get(directory) || emptyEntries();
		}

		function readDirectory(directoryName, extensions, excludes, includes, depth) {
			const directory = projectPath(directoryName);
			if (!directory) return [];
			const pattern = p => p.startsWith("res://") ? projectPath(p) : p;
			return tsApi.matchFiles(directory, extensions?.filter(supportedInput), excludes?.map(pattern), includes?.map(pattern),
				true, "/", depth, getEntries, fileName => {
					// Physical identity is needed only to stop recursive directory walks.
					if (!projectRoot) return fileName;
					return tsApi.sys.realpath(path.join(projectRoot, fileName.slice(1)));
				});
		}

		const host = {
			fileExists, directoryExists, readFile, readDirectory,
			getDirectories: directory => getEntries(directory).directories,
			getCurrentDirectory: () => "/",
			realpath: projectPath
		};
		return { host, files, inputs, directories };
	}

	function projectError(tsApi, file, messageText, range) {
		const start = range?.getStart?.(file) ?? range?.pos;
		return {
			category: tsApi.DiagnosticCategory.Error, code: 0, file, messageText,
			start, length: range && range.end - start
		};
	}

	function readTsConfig(tsApi, host) {
		const configPath = "/tsconfig.json";
		if (!host.fileExists(configPath)) {
			return { options: {}, diagnostics: [] };
		}
		const config = tsApi.readConfigFile(configPath, host.readFile);
		if (config.error) {
			return { options: {}, diagnostics: [config.error], fileNames: [] };
		}

		const extendedConfigs = new Map();
		const parsed = tsApi.parseJsonConfigFileContent({
			...config.config,
			compilerOptions: { ignoreDeprecations: "6.0", ...config.config?.compilerOptions }
		}, { ...host, useCaseSensitiveFileNames: true }, "/", {}, configPath, [], undefined, extendedConfigs);
		// TS normalizes "../x.ts" to "/x.ts" at a filesystem root. Check the
		// original entries (including rebased inherited lists) before using them.
		const errors = [];
		function checkPath(key, entry, base = "/", fileName = configPath) {
			if (typeof entry !== "string") return entry;
			const name = projectPath(entry, base);
			if (!name) {
				errors.push(projectError(tsApi, tsApi.readJsonConfigFile(fileName, host.readFile),
					"The '" + key + "' entry '" + entry + "' must be inside the Godot project (res://)."));
			} else if (key === "files" && !supportedInput(name)) {
				errors.push(projectError(tsApi, tsApi.readJsonConfigFile(fileName, host.readFile),
					"Unsupported script '" + entry + "'. Godot scripts must use .ts files."));
			}
			return entry.startsWith("res://") ? name : entry;
		}
		const directoryOptions = ["rootDir", "baseUrl", "rootDirs", "typeRoots"];
		function checkConfig(fileName, raw) {
			const base = path.posix.dirname(fileName);
			for (const key of ["extends", ...directoryOptions]) {
				const value = key === "extends" ? raw.extends : raw.compilerOptions?.[key];
				for (const entry of Array.isArray(value) ? value : [value]) checkPath(key, entry, base, fileName);
			}
		}
		checkConfig(configPath, parsed.raw);
		for (const [name, { extendedConfig }] of extendedConfigs) {
			if (extendedConfig?.raw) checkConfig(name, extendedConfig.raw);
		}
		for (const key of ["files", "include"]) {
			const entries = parsed.raw[key];
			if (Array.isArray(entries)) entries.forEach(entry => checkPath(key, entry));
		}
		const options = parsed.options;
		const normalizeResource = name => name.startsWith("res://") ? projectPath(name) : name;
		for (const key of directoryOptions) {
			const value = options[key];
			if (Array.isArray(value)) {
				options[key] = value.map(normalizeResource);
			} else if (typeof value === "string") {
				options[key] = normalizeResource(value);
			}
		}
		const base = options.baseUrl || options.pathsBasePath || "/";
		for (const [key, entries] of Object.entries(options.paths || {})) {
			if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string")) {
				errors.push(projectError(tsApi, tsApi.readJsonConfigFile(configPath, host.readFile),
					"The 'paths' mapping for '" + key + "' must be an array of strings."));
			} else {
				options.paths[key] = entries.map(entry => checkPath("paths", entry, base));
			}
		}
		if (errors.length) {
			return { options: {}, diagnostics: [...parsed.errors, ...errors], fileNames: [] };
		}
		return {
			options,
			diagnostics: parsed.errors,
			fileNames: Array.from(new Set(parsed.fileNames.map(name => projectPath(name)))).sort()
		};
	}

	function categoryName(tsApi, diagnostic) {
		switch (diagnostic.category) {
			case tsApi.DiagnosticCategory.Warning: return "warning";
			case tsApi.DiagnosticCategory.Message: return "message";
			case tsApi.DiagnosticCategory.Suggestion: return "suggestion";
			default: return "error";
		}
	}

	function diagnosticToObject(tsApi, diagnostic, project) {
		const file = diagnostic.file;
		const position = file && typeof diagnostic.start === "number"
			? file.getLineAndCharacterOfPosition(diagnostic.start)
			: null;
		// Only translate quoted paths actually known to this compilation.
		const message = tsApi.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
			.replace(/'(\/[^'\r\n]*)'/g, (quoted, name) => {
				if (project.files.has(name) || project.directories.has(name) ||
						project.inputs.has("file:" + name) || project.inputs.has("directory:" + name)) {
					return "'" + resourcePath(name) + "'";
				}
				return quoted;
			});
		return {
			category: categoryName(tsApi, diagnostic),
			code: diagnostic.code || 0,
			message,
			file: file ? resourcePath(file.fileName) : "",
			line: position ? position.line + 1 : 0,
			column: position ? position.character + 1 : 0
		};
	}

	function createResolver(tsApi, fileSystem, options) {
		const cache = tsApi.createModuleResolutionCache("/", projectPath, options);
		const patterns = options.paths && tsApi.tryParsePatterns(options.paths);
		const matchAlias = name => patterns && tsApi.matchPatternOrExact(patterns, name);

		function resolve(specifier, containingFile, mode, redirect, compilerOptions = options) {
			let name = specifier.replace(/\\/g, "/");
			if (name === "godot") {
				return { resolvedModule: {
					resolvedFileName: GODOT_TYPES, extension: tsApi.Extension.Dts, isExternalLibraryImport: false
				} };
			}
			if (name.startsWith("res://") || name.startsWith("/")) name = projectPath(name);
			if (!name || (tsApi.isExternalModuleNameRelative(name) &&
					!projectPath(name, path.posix.dirname(containingFile)))) {
				return { resolvedModule: undefined };
			}
			// An alias prefix can have a different depth than the directory it
			// maps to. Check the substituted paths before TS collapses excess "..".
			if (name.includes("..") && !tsApi.isExternalModuleNameRelative(name)) {
				const pattern = matchAlias(name);
				if (pattern && typeof pattern !== "string") {
					const key = tsApi.patternText(pattern);
					const value = tsApi.matchedText(pattern, name);
					const base = tsApi.getPathsBasePath(options, fileSystem);
					const paths = options.paths[key].filter(entry => projectPath(entry.replace("*", () => value), base));
					if (!paths.length) return { resolvedModule: undefined };
					if (paths.length !== options.paths[key].length) compilerOptions = { ...compilerOptions, paths: { [key]: paths } };
				} else if (!pattern && !projectPath(name, options.baseUrl || "/")) {
					return { resolvedModule: undefined };
				}
			}
			return tsApi.resolveModuleName(name, containingFile, compilerOptions, fileSystem, cache, redirect, mode);
		}
		return { cache, resolve, matchAlias };
	}

	function projectDependency(target) {
		return target && !target.isExternalLibraryImport && target.resolvedFileName !== GODOT_TYPES &&
			target.resolvedFileName.startsWith("/") && !target.resolvedFileName.includes("/node_modules/");
	}

	function createCompilerHost(tsApi, fileSystem, options, localImports, modules, diagnostics = []) {
		const { cache, resolve, matchAlias } = createResolver(tsApi, fileSystem, options);

		function resolveLiteral(literal, file, redirect, compilerOptions = options) {
			const mode = tsApi.getModeForUsageLocation(file, literal, compilerOptions);
			const result = resolve(literal.text, file.fileName, mode, redirect, compilerOptions);
			const target = result.resolvedModule;
			if (localImports && literal.pos >= 0 && projectDependency(target) && !file.fileName.includes("/node_modules/")) {
				// The native metadata parser reads the literal as written in the
				// source. Include type-only imports needed for property hints.
				const module = modules[resourcePath(file.fileName)] ??= {};
				const imports = module.imports ??= Object.create(null);
				imports[literal.getText(file).slice(1, -1)] = resourcePath(target.resolvedFileName);
				// Emission uses the exact checked occurrence, including resolution mode.
				if (!localImports.has(file.fileName)) localImports.set(file.fileName, new Map());
				localImports.get(file.fileName).set(literal.pos, target);
			}
			return result;
		}

		// TypeScript collects import("x") but treats import(("x" as const)) as
		// computed. Add only statically known dependencies to the file references.
		// Leave the expression intact so its assertions are still type checked.
		function collectWrappedImports(file) {
			const references = [];
			tsApi.forEachDynamicImportOrRequireCall(file, false, false, (_, argument) => {
				const literal = tsApi.skipOuterExpressions(argument);
				if (literal === argument || !tsApi.isStringLiteralLike(literal)) return;
				const target = resolveLiteral(literal, file).resolvedModule;
				if (!target && (literal.text.startsWith("res://") || tsApi.isExternalModuleNameRelative(literal.text) ||
						(!isBuiltin(literal.text) && matchAlias(literal.text)))) {
					diagnostics.push(projectError(tsApi, file, "Cannot find module '" + literal.text + "'.", literal));
				}
				if (projectDependency(target) && target.extension === tsApi.Extension.Ts && target.resolvedFileName !== file.fileName) {
					references.push({ fileName: target.resolvedFileName, pos: literal.pos, end: literal.end });
				}
			});
			if (references.length) file.referencedFiles = file.referencedFiles.concat(references);
		}

		return {
			...fileSystem,
			getModuleResolutionCache: () => cache,
			resolveModuleNameLiterals: (literals, containingFile, redirect, compilerOptions, file) =>
				literals.map(literal => resolveLiteral(literal, file, redirect, compilerOptions)),
			getDefaultLibLocation: () => LIB_DIRECTORY,
			getDefaultLibFileName: opts => LIB_DIRECTORY + "/" + tsApi.getDefaultLibFileName(opts),
			getCanonicalFileName: projectPath,
			useCaseSensitiveFileNames: () => true,
			getNewLine: () => "\n",
			writeFile: () => {},
			getSourceFile(fileName, languageVersion) {
				// Class scans only need project symbols, not the engine or npm typings.
				if (!localImports && (fileName.includes("/node_modules/") || /\.d\.[cm]?ts$/.test(fileName))) return undefined;
				const text = fileSystem.readFile(fileName);
				if (text === undefined) return undefined;
				const file = tsApi.createSourceFile(projectPath(fileName), text, languageVersion, true);
				// Triple-slash path directives bypass module resolution. Translate
				// their metadata only, preserving the text and all source offsets.
				if (file.referencedFiles.length) {
					file.referencedFiles = file.referencedFiles.flatMap(ref => {
						const target = projectPath(ref.fileName, path.posix.dirname(file.fileName));
						if (target) return [{ ...ref, fileName: target }];
						diagnostics.push(projectError(tsApi, file, "Reference outside the Godot project: " + ref.fileName, ref));
						return [];
					});
				}
				if (localImports && (file.flags & tsApi.NodeFlags.PossiblyContainsDynamicImport) && isProjectScript(file)) {
					collectWrappedImports(file);
				}
				return file;
			}
		};
	}

	function compilerOptions(tsApi, config) {
		return {
			target: tsApi.ScriptTarget.ES2022,
			strict: true,
			isolatedModules: true,
			forceConsistentCasingInFileNames: true,
			useDefineForClassFields: true,
			esModuleInterop: true,
			allowSyntheticDefaultImports: true,
			experimentalDecorators: true,
			skipLibCheck: true,
			types: [],
			allowImportingTsExtensions: true,
			...config.options,
			module: tsApi.ModuleKind.ESNext,
			moduleResolution: tsApi.ModuleResolutionKind.Bundler,
			noEmit: true,
			sourceMap: false,
			inlineSourceMap: true,
			inlineSources: true,
			declaration: false
		};
	}

	function sourceRootForSource(fileName) {
		return resourcePath(fileName.slice(0, fileName.lastIndexOf("/") + 1));
	}

	function relativeOutputSpecifier(fromSource, toSource) {
		const relative = path.posix.relative(path.posix.dirname(fromSource), toSource.replace(/\.ts$/i, ".js"));
		return relative.startsWith("../") ? relative : "./" + relative;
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

	// The editor scan skips the large engine declaration file. Follow each
	// import and re-export back to the name used at the engine boundary.
	function importedBaseName(tsApi, checker, expression) {
		const seen = new Set();
		let name = (expression.name ?? expression).text;
		let symbol = checker.getSymbolAtLocation(expression);
		while (symbol && (symbol.flags & tsApi.SymbolFlags.Alias) && !seen.has(symbol)) {
			seen.add(symbol);
			const specifier = symbol.declarations?.find(tsApi.isImportOrExportSpecifier);
			if (specifier) name = (specifier.propertyName ?? specifier.name).text;
			symbol = checker.getImmediateAliasedSymbol(symbol);
		}
		return name === "GodotObject" ? "Object" : name;
	}

	function isGlobalClass(tsApi, node) {
		return tsApi.getDecorators(node)?.some(decorator => {
			let expr = tsApi.skipParentheses(decorator.expression);
			if (tsApi.isCallExpression(expr) && !expr.arguments.length) expr = tsApi.skipParentheses(expr.expression);
			return tsApi.isIdentifier(expr) && expr.text === "GlobalClass";
		});
	}

	// Follow actual extends declarations through aliases, re-exports and local
	// base classes. A script resource represents the file's default class only.
	function scriptInheritance(tsApi, program, classNode, scan = false) {
		const checker = program.getTypeChecker();
		const visited = new Set();
		const info = {};
		for (let node = classNode; node && !visited.has(node);) {
			visited.add(node);
			const file = node.getSourceFile();
			if (file.fileName === GODOT_TYPES && node.name) {
				const name = node.name.text;
				if (name === "GodotObject" || name === "_GodotObject") {
					info.nativeBase ??= "Object";
					return info;
				}
				info.nativeBase ??= name;
			} else if (file !== classNode.getSourceFile() && isProjectScript(file) && node === findDefaultClass(tsApi, file)) {
				info.base ??= resourcePath(file.fileName);
				if (node.name && !info.globalBase && isGlobalClass(tsApi, node)) {
					info.globalBase = node.name.text;
					if (scan) return info;
				}
			}
			const base = node.heritageClauses?.find(clause => clause.token === tsApi.SyntaxKind.ExtendsKeyword)?.types[0];
			if (!base) break;
			node = checker.getTypeAtLocation(base.expression).getSymbol()?.declarations?.find(declaration =>
				tsApi.isClassDeclaration(declaration) || tsApi.isClassExpression(declaration));
			if (!node && scan) {
				info.nativeBase = importedBaseName(tsApi, checker, base.expression);
				return info;
			}
		}
		return undefined;
	}

	function scriptMethodArgumentCounts(tsApi, program, sourceFile) {
		const classNode = sourceFile && findDefaultClass(tsApi, sourceFile);
		if (!classNode) {
			return [];
		}
		const checker = program.getTypeChecker();
		return checker.getPropertiesOfType(checker.getTypeAtLocation(classNode)).flatMap(property => {
			// Native methods are handled by Godot, not by the script instance.
			if (!(property.declarations || []).some(declaration =>
					declaration.getSourceFile().fileName !== GODOT_TYPES)) {
				return [];
			}
			const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(property, classNode));
			const signatures = checker.getSignaturesOfType(type, tsApi.SignatureKind.Call);
			return signatures.length ? [[property.getName(), Math.max(...signatures.map(signature => signature.parameters.length))]] : [];
		}).sort(([left], [right]) => left.localeCompare(right));
	}

	// Use the checked program, not transpileModule's isolated syntax tree. A
	// type-only dependency can change the shape without changing this source.
	function reloadMetadata(ts, program, file, modules) {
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
			const source = declaration && resourcePath(declaration.getSourceFile().fileName);
			// A project class is recreated when its module is evaluated again.
			// Plain JS objects keep the old prototype, unlike attached Godot scripts.
			if (declaration && (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) &&
					!declaration.getSourceFile().isDeclarationFile && !scriptInheritance(ts, program, declaration)) {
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
		const defaultClass = findDefaultClass(ts, file);
		for (const node of file.statements) {
			if (!ts.isClassDeclaration(node)) continue;
			const inheritance = scriptInheritance(ts, program, node);
			if (!inheritance) continue;
			if (node === defaultClass) {
				Object.assign(modules[resourcePath(file.fileName)] ??= {}, inheritance);
			}
			const info = { owner: resourcePath(file.fileName) + ":" + (node.name?.text || "default"), private: false, fields: [] };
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

	function createScriptClassTransformer(tsApi, sourcePath, metadata, argumentCounts) {
		return (transformContext) => {
			const factory = transformContext.factory;
			let defaultClass;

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
						undefined, undefined, factory.createStringLiteral(resourcePath(sourcePath)));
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
				return node;
			}

			return (sourceFile) => {
				defaultClass = findDefaultClass(tsApi, sourceFile);
				return tsApi.visitEachChild(sourceFile, visit, transformContext);
			};
		};
	}

	// A project may use paths to supply declarations for an installed package.
	// Resolve without the project aliases before preserving its bare name.
	function isExternalPackage(tsApi, name, source, host) {
		if (name.startsWith("res://") || tsApi.isExternalModuleNameRelative(name)) return false;
		if (isBuiltin(name)) return true;
		const options = { moduleResolution: tsApi.ModuleResolutionKind.Bundler };
		return tsApi.resolveModuleName(name, source.fileName, options, host).resolvedModule?.isExternalLibraryImport;
	}

	// Run after TypeScript removes type-only imports. Only literals resolved by
	// the checked Program can be rewritten, including re-exports and import().
	function createProjectModuleSpecifierTransformer(tsApi, source, imports, host, diagnostics) {
		return context => {
			function visit(node) {
				if (!tsApi.isStringLiteralLike(node)) return tsApi.visitEachChild(node, visit, context);
				const target = imports.get(node.pos);
				if (!target) return node;
				const file = target.resolvedFileName;
				if (target.extension === tsApi.Extension.Mts || target.extension === tsApi.Extension.Cts) {
					diagnostics.push(projectError(tsApi, source, "Cannot emit " + resourcePath(file) +
						". Use a .ts file for a runtime import.", node));
					return node;
				}
				const runtime = file.replace(/\.d\.([cm]?)ts$/, ".$1js");
				if (runtime !== file && !host.fileExists(runtime)) {
					if (isExternalPackage(tsApi, node.text, source, host)) return node;
					diagnostics.push(projectError(tsApi, source, "No runtime module for " + resourcePath(file) +
						". Use a type-only import or provide " + resourcePath(runtime) + ".", node));
					return node;
				}
				const name = relativeOutputSpecifier(source.fileName, runtime);
				return name === node.text ? node : context.factory.createStringLiteral(name);
			}
			return file => tsApi.visitNode(file, visit);
		};
	}

	globalThis.__gode_collect_typescript_project_sources = function(projectRoot, directoryEntries) {
		try {
			const tsApi = getTypescript();
			const { host } = createProjectFileSystem(tsApi, [], projectRoot, directoryEntries);
			const config = readTsConfig(tsApi, host);
			// Let createProgram diagnose missing explicit files instead of reading them here.
			const files = (config.fileNames || []).filter(host.fileExists).map(resourcePath);
			return { ok: true, files, diagnostics: [] };
		} catch (error) {
			return { ok: false, files: [], diagnostics: [{ category: "error", code: 0,
				message: String(error.stack || error), file: "", line: 0, column: 0 }] };
		}
	};

	// Editor scans must work before compilation and while scripts have errors.
	globalThis.__gode_inspect_typescript_source = function({ source, specifiers }) {
		const tsApi = getTypescript();
		const { host } = createProjectFileSystem(tsApi, []);
		const config = readTsConfig(tsApi, host);
		const options = compilerOptions(tsApi, config);
		const fileName = projectPath(source);
		if (!specifiers) {
			// Bind only the global script's imports. No project check, emit, or
			// execution is needed to follow aliases and re-exports.
			const scanOptions = { ...options, noLib: true, lib: undefined, types: [] };
			const program = tsApi.createProgram([fileName], scanOptions, createCompilerHost(tsApi, host, scanOptions));
			const file = program.getSourceFile(fileName);
			return (file && scriptInheritance(tsApi, program, findDefaultClass(tsApi, file), true)) || {};
		}
		const { resolve } = createResolver(tsApi, host, options);
		const imports = Object.create(null);
		for (const specifier of specifiers) {
			const target = resolve(specifier, fileName, tsApi.ModuleKind.ESNext).resolvedModule;
			if (projectDependency(target)) imports[specifier] = resourcePath(target.resolvedFileName);
		}
		return { imports };
	};

	globalThis.__gode_compile_typescript_project = function(files) {
		try {
			const tsApi = getTypescript();
			const project = createProjectFileSystem(tsApi, Array.isArray(files) ? files : []);
			const config = readTsConfig(tsApi, project.host);
			const options = compilerOptions(tsApi, config);
			const modules = Object.create(null);
			const localImports = new Map();
			const diagnostics = [...config.diagnostics];
			const host = createCompilerHost(tsApi, project.host, options, localImports, modules, diagnostics);
			const roots = new Set(config.fileNames ?? project.files.keys());
			if (host.fileExists(GLOBAL_TYPES)) roots.add(GLOBAL_TYPES);

			const program = tsApi.createProgram([...roots], options, host);
			diagnostics.push(...tsApi.getPreEmitDiagnostics(program));
			const sources = program.getSourceFiles().filter(isProjectScript);
			const outputs = [];

			sources.sort((a, b) => tsApi.compareStringsCaseSensitive(a.fileName, b.fileName));
			for (const source of sources) {
				const fileName = source.fileName;
				const imports = localImports.get(fileName);
				const result = tsApi.transpileModule(source.text, {
					compilerOptions: {
						...options,
						noEmit: false,
						noEmitOnError: false,
						allowImportingTsExtensions: false,
						// The Program already checked rootDir. Each inline map is
						// relative to its own source directory, not the project root.
						rootDir: undefined,
						configFilePath: undefined,
						sourceRoot: sourceRootForSource(fileName)
					},
					fileName,
					reportDiagnostics: true,
					transformers: {
						before: [createScriptClassTransformer(tsApi, fileName, reloadMetadata(tsApi, program, source, modules),
							scriptMethodArgumentCounts(tsApi, program, source))],
						after: imports ? [createProjectModuleSpecifierTransformer(tsApi, source, imports, host, diagnostics)] : []
					}
				});
				outputs.push({
					source: resourcePath(fileName),
					code: result.outputText || "",
					sourceMap: result.sourceMapText || ""
				});
				if (result.diagnostics) diagnostics.push(...result.diagnostics);
			}

			return {
				ok: !diagnostics.some(diagnostic => diagnostic.category === tsApi.DiagnosticCategory.Error),
				outputs, modules,
				diagnostics: diagnostics.map(diagnostic => diagnosticToObject(tsApi, diagnostic, project)),
				inputs: Array.from(project.inputs.values()).sort((left, right) =>
					left.path.localeCompare(right.path) || Number(left.directory) - Number(right.directory))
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
