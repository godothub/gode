---
title: Configuration
description: Understand the default tsconfig.json, when Gode creates it, and how to tune project compiler policy.
---

Gode includes TypeScript compilation tooling and automatically reads `res://tsconfig.json` from the Godot project root. If the project does not have this file yet, Gode creates it from the bundled template.

## Default configuration

The default template is relatively strict and targets ESM:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "strict": true,
    "isolatedModules": true,
    "forceConsistentCasingInFileNames": true,
    "useDefineForClassFields": true,
    "experimentalDecorators": true,
    "esModuleInterop": true,
    "allowSyntheticDefaultImports": true,
    "skipLibCheck": true,
    "types": []
  },
  "include": ["**/*.ts"],
  "exclude": ["node_modules", ".godot", ".gode", "addons/gode/tsc"]
}
```

## When to adjust

Most projects can use the default configuration directly. These cases are good candidates for customization:

| Need | Common change |
| --- | --- |
| Node global types | Install `@types/node` and add `"node"` to `compilerOptions.types`. |
| Generated declaration files | Place project `.d.ts` files in directories covered by `include`. |
| Stricter project conventions | Enable extra checks such as `noImplicitOverride` or `noUncheckedIndexedAccess`. |
| Monorepo editor experience | Adjust `include` and `exclude` so unrelated packages are not included in Godot script checks. |

## Script locations and imports

Scripts can live next to `project.godot` or in a project subdirectory. Keep `files` and `include` entries inside the project. The default configuration accepts imports with or without an extension, including `import { speed } from "./SpinSprite.ts"`.

When you use `paths` or `rootDirs`, Gode generates imports for the project scripts that TypeScript resolved during type checking. This works for static imports, re-exports, and dynamic imports with a string literal. npm package names stay unchanged.

When you import a base class through an alias or a re-export, Godot tracks the directly imported file and the Inspector shows exported properties from the base script. Make each attachable script class the default export of its file.

The default `**/*.ts` pattern also includes `.d.ts` declarations. These files supply types and cannot be attached to nodes. Use `import type` when you only need a type.

If a local module uses `api.d.ts` for its type declarations, keep the implementation file `api.js` in the same directory and include `api.js` in your Godot export preset.

## Generated output

By default, `tsc` only checks types. Gode compiles `.ts` scripts into ESM JavaScript under `res://.gode/build/typescript/...` during editing, execution, and export.

Treat this location as an implementation detail. Scenes should keep referencing the original TypeScript scripts.
