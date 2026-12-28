const {test} = require('node:test');
const assert = require('node:assert');
const v8 = require('node:v8');
const vm = require('node:vm');
const VirtualMachine = require('../../src/virtual-machine');
const {block, setVariable, addToList, flag, project} = require('../fixtures/wasm-compare');

v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');

const usesSprite2 = project([{variables: {i: 0}, lists: {list: ['1.50']}}, {
    scripts: [
        // Touching remembers the sprite, and the other block runs in the compatibility layer.
        [flag(), setVariable('i', block('sensing_touchingobject', {
            TOUCHINGOBJECTMENU: {...block('sensing_touchingobjectmenu', {}, {TOUCHINGOBJECTMENU: 'Sprite2'}), shadow: true}
        })), addToList('list', 1), block('sensing_setdragmode', {}, {DRAG_MODE: 'draggable'}),
        block('looks_changestretchby', {CHANGE: 1})]
    ]
}, {}]);

test('memory of the last project can be garbage collected', async () => {
    const scratch = new VirtualMachine();
    scratch.setCompilerOptions({wasm: true});
    const alive = new Set();
    const registry = new FinalizationRegistry(name => alive.delete(name));
    const run = async () => {
        await scratch.loadProject(usesSprite2);
        scratch.greenFlag();
        scratch.runtime._step();
        const {wasmStore} = scratch.runtime;
        assert.strictEqual(scratch.runtime.getTargetForStage().variables.list.value.length, 2);
        assert.ok(wasmStore.lastSprite);
        for (const [name, object] of Object.entries({store: wasmStore, memory: wasmStore.memory})) {
            alive.add(name);
            registry.register(object, name);
        }
    };
    await run();
    // This one has no scripts, so nothing replaces what remembers the last thread or sprite.
    await scratch.loadProject(project([{}]));
    scratch.runtime._step();
    for (let i = 0; i < 20 && alive.size > 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        collectGarbage();
    }
    assert.deepStrictEqual([...alive], []);
});
