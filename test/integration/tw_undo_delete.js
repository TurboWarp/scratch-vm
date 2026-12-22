const fs = require('fs');
const path = require('path');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const VirtualMachine = require('../../src/index');
const makeTestStorage = require('../fixtures/make-test-storage');

test('scripts can use a sprite or variable after its deletion is undone', async () => {
    const vm = new VirtualMachine();
    vm.attachStorage(makeTestStorage());
    vm.on('COMPILE_ERROR', (target, error) => assert.fail(error));

    // Sprite1 says a variable from Sprite2, then a global variable.
    await vm.loadProject(fs.readFileSync(path.join(__dirname, '../fixtures/tw-undo-delete.sb3')));
    let said;
    vm.runtime.on('SAY', (target, type, text) => said.push(text));
    const run = () => {
        said = [];
        vm.greenFlag();
        vm.runtime._step();
        return said;
    };
    assert.deepEqual(run(), ['old local', 'old global']);

    const stage = vm.runtime.getTargetForStage();
    const getSprite2 = () => vm.runtime.getSpriteTargetByName('Sprite2');
    const [local] = Object.keys(getSprite2().variables);
    const [global] = Object.keys(stage.variables);

    const restoreSprite = vm.deleteSprite(getSprite2().id);
    assert.deepEqual(run(), [0, 'old global']);
    await restoreSprite();
    vm.setVariableValue(getSprite2().id, local, 'new local');
    assert.deepEqual(run(), ['new local', 'old global']);

    vm.variableListener({type: 'var_delete', varId: global});
    vm.variableListener({type: 'var_create', varId: global, varName: 'my variable', varType: ''});
    vm.setVariableValue(stage.id, global, 'new global');
    assert.deepEqual(run(), ['new local', 'new global']);
});
