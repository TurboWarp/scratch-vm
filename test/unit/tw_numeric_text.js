const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');

const ITEMS = ['5', '-1.5', '05', '1.0', '', ' 1', '-0', '1e21', '1e+21', 'Infinity', '-Infinity', 'NaN', '0x10', 'a', 7, true];

const load = async (wasm, costume = 'a') => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm});
    await vm.loadProject({
        targets: [{
            isStage: true, name: 'Stage', variables: {v: ['v', '5']}, lists: {l: ['l', ITEMS.slice()]}, broadcasts: {},
            blocks: {}, comments: {}, currentCostume: 0, costumes: [{
                name: costume, dataFormat: 'svg', assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
                md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', rotationCenterX: 0, rotationCenterY: 0
            }], sounds: [], volume: 100
        }],
        meta: {semver: '3.0.0'}
    });
    return vm.runtime.getTargetForStage().variables;
};

test('values that are exactly a number are converted for WebAssembly', async () => {
    const {v, l} = await load(true);
    assert.strictEqual(v.value, 5);
    assert.deepStrictEqual(l.value, [
        5, -1.5, '05', '1.0', '', ' 1', '-0', '1e21', 1e21, 'Infinity', '-Infinity', 'NaN', '0x10', 'a', 7, true
    ]);
});

test('names of costumes are not converted', async () => {
    // "switch costume to" does something else with the number.
    const {v, l} = await load(true, '5');
    assert.strictEqual(v.value, '5');
    assert.deepStrictEqual(l.value.slice(0, 2), ['5', -1.5]);
});

test('values stay the same without WebAssembly', async () => {
    const {v, l} = await load(false);
    assert.strictEqual(v.value, '5');
    assert.deepStrictEqual(l.value, ITEMS);
});
