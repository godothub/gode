'use strict';
const assert = require('node:assert/strict');
const source = require('node:fs').readFileSync(require('node:path').join(__dirname,
    '../src/runtime/node_bootstrap_scripts.cpp'), 'utf8');
const bootstrap = source.split('R"GODE(')[1].split(')GODE"')[0];
Function('require', bootstrap)(require);
const reload = global.__gode_reload;
for (const kind of ['Node', 'Resource']) {
    let allocations = 0;
    class Native { constructor() { allocations++; } }
    Native.prototype[Symbol.for('__gode.cpp_binding__')] = true;
    class Old extends Native {}
    class Intermediate extends Native { self = this; }
    class Updated extends Intermediate {
        constructor(nested) {
            super();
            if (!nested) this.child = new Updated(true);
        }
        method() { return kind; }
    }
    const original = new Old();
    const weak = new WeakRef(original);
    const map = new Map([[original, 1]]);
    const set = new Set([original]);
    const current = reload.reconstruct(Updated, original);
    global.gc?.();
    assert.equal(current, weak.deref());
    assert.equal(current.self, original);
    assert.ok(original instanceof Updated && original instanceof Intermediate);
    assert.equal(original.method(), kind);
    assert.ok(set.has(current) && map.get(current) === 1);
    assert.equal(allocations, 2);
    assert.notEqual(current.child, original);
    assert.equal(current.child.self, current.child);
    class Broken extends Intermediate { fail = (() => { throw Error('test'); })(); }
    assert.throws(() => reload.reconstruct(Broken, current), /test/);
    assert.equal(Object.getPrototypeOf(Intermediate), Native);
    assert.ok(current instanceof Updated);
}
const marker = Symbol.for('__gode.reload__');
class Native {}
Native.prototype[Symbol.for('__gode.cpp_binding__')] = true;
class Good extends Native { static [marker] = '{"fields":[]}'; }
class Base extends Native { static [marker] = '{"owner":"Base","private":true}'; }
class Bad extends Base { static [marker] = '{"fields":[]}'; }
assert.throws(() => reload.check(Good, Bad), /Base.*private/);
assert.throws(() => reload.check(Bad, Good), /Base.*private/);
assert.throws(() => reload.check(Good, class extends Native {}), /Missing reload metadata/);
const fs = require('node:fs'), path = require('node:path');
const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gode-test-'));
try {
    const file = name => path.join(folder, name + '.js').replaceAll('\\', '/');
    const sources = {base: 'export const x=2', helper: 'export {}', middle: "export * from './base.js'",
        leaf: "import './middle.js'; import './helper.js'; import './other.js'",
        other: "import './leaf.js'", separate: "import './helper.js'"};
    for (const [name, code] of Object.entries(sources)) fs.writeFileSync(file(name), code);
    global.__gode_esm_source_cache = new Map([[file('base'), 'export const x=1']]);
    global.__gode_esm_mod_cache = new Map();
    const entries = ['base', 'leaf', 'other', 'separate'].map(name =>
        ({file: file(name), root: true, dirty: name === 'separate'}));
    assert.deepEqual(reload.plan(entries), [[0,1,2],[3]]);
    reload.begin(0);
    assert.throws(() => reload.reset(), /during script reload/);
    global.__gode_esm_source_cache.set(file('base'), sources.base);
    reload.finish(false);
    assert.equal(reload.source(file('base'), () => 'new'), 'export const x=1');
    reload.plan(entries);
    assert.equal(reload.begin(0), false);
    assert.equal(reload.begin(1), true);
    const good = new Good();
    reload.snapshot(good, 1n);
    Object.defineProperty(good, 'locked', {value: 1});
    assert.equal(reload.restore(good, 1n), false);
    reload.finish(true);
    fs.writeFileSync(file('base'), 'export const x=3');
    reload.plan(entries);
    assert.equal(reload.begin(0), true);
    reload.finish(false);
    reload.reset();
    assert.equal(reload.source(file('base'), () => 'new'), 'new');
    reload.plan(entries);
    assert.equal(reload.begin(0), true);
    reload.finish(true);
} finally { fs.rmSync(folder, {recursive: true}); }

// Godot virtual paths retain their scheme even on Windows. A new relative
// import must link the matching script and dirty dependency in the same group.
const readFile = fs.readFileSync;
try {
    for (const scheme of ['res://', 'user://']) {
        const root = scheme + 'scripts/main.js', dep = scheme + 'common.js';
        fs.readFileSync = file => file === root ? "import '../common.js'" : 'export {}';
        const entries = [{file: root, root: true}, {file: dep, dirty: true}];
        assert.deepEqual(reload.plan(entries), [[0, 1]]);
        assert.equal(entries[0].file, root);
    }
} finally { fs.readFileSync = readFile; }
