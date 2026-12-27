---
title: TypeScript 配置
description: 理解默认 tsconfig.json、Gode 创建配置的时机，以及如何调整项目编译策略。
---

Gode 内置 TypeScript 编译工具，会自动读取 Godot 项目根目录的 `res://tsconfig.json`。如果项目内还没有该文件，会从内置模板自动创建。

## 默认配置

默认模板偏严格，并以 ESM 为目标：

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

## 何时调整

多数项目可以直接使用默认配置。以下场景适合自定义：

| 需求 | 常见改动 |
| --- | --- |
| 使用 Node 全局类型 | 安装 `@types/node`，并在 `compilerOptions.types` 中加入 `"node"`。 |
| 使用生成声明文件 | 将项目 `.d.ts` 文件放入被 `include` 覆盖的目录。 |
| 更严格的项目规范 | 启用 `noImplicitOverride`、`noUncheckedIndexedAccess` 等额外检查。 |
| Monorepo 编辑器体验 | 调整 `include` 和 `exclude`，避免把无关包纳入 Godot 脚本检查。 |

## 脚本位置与导入

可以将脚本放在 `project.godot` 旁边或项目子目录中。`files` 和 `include` 应指向项目内的文件。默认配置允许省略扩展名，也可以写成 `import { speed } from "./SpinSprite.ts"`。

使用 `paths` 或 `rootDirs` 时，Gode 会按类型检查找到的项目脚本生成导入路径。这适用于静态导入、再导出和路径为字符串字面量的动态导入。npm 包名保持原样。

通过别名或再导出导入基类时，Godot 会跟踪直接导入的文件，检查器会显示基类脚本的导出属性。请将要挂载的脚本类设为所在文件的默认导出。

默认的 `**/*.ts` 也会匹配 `.d.ts` 声明文件。这些文件仅提供类型，不能挂载到节点上。仅需要类型时请使用 `import type`。

如果导入的本地模块由 `api.d.ts` 提供类型声明，请将实现文件 `api.js` 放在同一目录下，并在 Godot 导出预设中包含 `api.js`。

## 生成输出

默认配置下，`tsc` 只做类型检查。编辑、运行和导出时，Gode 会把 `.ts` 脚本编译成 ESM JavaScript，并写入 `res://.gode/build/typescript/...`。

这个位置属于实现细节。场景应继续引用原始 TypeScript 脚本。
