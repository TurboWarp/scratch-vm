const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');
const {getStore} = require('../../src/compiler/wasm');
const {
    block, variable, changeVariable, addToList, flag, project
} = require('../fixtures/wasm-compare');

/**
 * @param {any[]} targets See project()
 * @returns {Promise<{vm: any, runtime: any, store: any}>}
 */
const load = async targets => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    await vm.loadProject(project(targets));
    return {vm, runtime: vm.runtime, store: getStore(vm.runtime)};
};

const cloneMyself = () => block('control_create_clone_of', {
    CLONE_OPTION: {...block('control_create_clone_of_menu', {}, {CLONE_OPTION: '_myself_'}), shadow: true}
});
// Waiting requests a redraw, so that this runs once per step
const forever = blocks => block('control_forever', {SUBSTACK: [...blocks, block('control_wait', {DURATION: 0})]});

test('memory does not grow when a project is started again and again', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}}, {
        variables: {local: 'text'},
        lists: {list: [1, 2, 3]},
        scripts: [
            [flag(), cloneMyself(), cloneMyself(), forever([changeVariable('i', 1)])],
            [block('control_start_as_clone'), forever([addToList('list', variable('i')), changeVariable('local', 1)])]
        ]
    }]);
    const start = () => {
        vm.greenFlag();
        for (let i = 0; i < 3; i++) runtime._step();
    };
    for (let i = 0; i < 3; i++) start();
    assert.strictEqual(runtime.targets.length, 4);
    const {top, targets, lists} = store;
    const counts = [top, targets.length, lists.length];
    for (let i = 0; i < 20; i++) start();
    assert.deepStrictEqual([store.top, store.targets.length, store.lists.length], counts);
    assert.strictEqual(store.scripts.filter(i => i).length, runtime.threads.length);
    vm.stopAll();
    runtime._step();
    assert.strictEqual(store.scripts.filter(i => i).length, 0);
    assert.strictEqual(store.targets.filter(i => i).length, 2);
});

test('restarted scripts do not keep their memory', async () => {
    const {runtime, store} = await load([{variables: {i: 0}}, {
        scripts: [[
            block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: 'm'}), forever([changeVariable('i', 1)])
        ]]
    }]);
    for (let i = 0; i < 20; i++) {
        runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: 'm'});
        runtime._step();
    }
    assert.strictEqual(runtime.threads.length, 1);
    assert.ok(store.scripts.filter(i => i).length <= 2);
});

test('loading another project makes new memory', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}}, {scripts: [[flag(), changeVariable('i', 1)]]}]);
    const run = () => {
        vm.greenFlag();
        runtime._step();
        return runtime.getTargetForStage().variables.i.value;
    };
    assert.strictEqual(run(), 1);
    const old = runtime.getTargetForStage().variables.i;
    await vm.loadProject(project([{variables: {i: 5}}, {scripts: [[flag(), changeVariable('i', 1)]]}]));
    assert.strictEqual(run(), 6);
    assert.notStrictEqual(runtime.wasmStore, store);
    assert.strictEqual(old.value, 1);
});
