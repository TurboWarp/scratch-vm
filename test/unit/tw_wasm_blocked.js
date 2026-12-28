const {test} = require('node:test');
const assert = require('node:assert');

// This has to happen before the VM checks what is supported, so these tests have their own file.
const RealModule = WebAssembly.Module;
let compiled = 0;
WebAssembly.Module = function () {
    compiled++;
    throw new WebAssembly.CompileError('blocked by the Content-Security-Policy');
};

const VirtualMachine = require('../../src/virtual-machine');
const {getStore} = require('../../src/compiler/wasm');
const {variable, changeVariable, addToList, flag, project} = require('../fixtures/wasm-compare');

test('projects run as JavaScript if the page does not allow WebAssembly', async () => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    assert.strictEqual(vm.runtime.compilerOptions.wasm, false);
    await vm.loadProject(project([{variables: {i: 0}, lists: {list: ['1.50']}}, {
        scripts: Array.from({length: 5}, () => [flag(), changeVariable('i', 1), addToList('list', variable('i'))])
    }]));
    vm.greenFlag();
    vm.runtime._step();
    const {i, list} = vm.runtime.getTargetForStage().variables;
    assert.strictEqual(i.value, 5);
    assert.deepStrictEqual(list.value, ['1.50', 1, 2, 3, 4, 5]);
    assert.strictEqual(vm.runtime.wasmStore, null);
    const scripts = [...vm.runtime.targets[1].blocks._cache.compiledScripts.values()];
    assert.ok(scripts.length === 5 && scripts.every(script => !script.isWasm));
    // It only tries once.
    assert.strictEqual(compiled, 1);
});

test('a store that could not be made completely is not used', () => {
    const {runtime} = new VirtualMachine();
    assert.throws(() => getStore(runtime), WebAssembly.CompileError);
    assert.strictEqual(runtime.wasmStore, null);
    WebAssembly.Module = RealModule;
    assert.ok(getStore(runtime).scheduler);
});
