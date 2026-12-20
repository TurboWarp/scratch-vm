const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');
const Sprite = require('../../src/sprites/sprite');
const Variable = require('../../src/engine/variable');
const adapter = require('../../src/engine/adapter');
const events = require('../fixtures/events.json');
const Renderer = require('../fixtures/fake-renderer');
const Runtime = require('../../src/engine/runtime');
const RenderedTarget = require('../../src/sprites/rendered-target');

test('deleteSound returns function after deleting or null if nothing was deleted', () => {
    const vm = new VirtualMachine();
    const rt = new Runtime();
    const sprite = new Sprite(null, rt);
    sprite.sounds = [{id: 1}, {id: 2}, {id: 3}];
    const target = new RenderedTarget(sprite, rt);
    vm.editingTarget = target;

    const addFun = vm.deleteSound(1);
    assert.strictEqual(sprite.sounds.length, 2);
    assert.strictEqual(sprite.sounds[0].id, 1);
    assert.strictEqual(sprite.sounds[1].id, 3);
    assert.strictEqual(typeof addFun, 'function');

    const noAddFun = vm.deleteSound(2);
    assert.strictEqual(sprite.sounds.length, 2);
    assert.strictEqual(sprite.sounds[0].id, 1);
    assert.strictEqual(sprite.sounds[1].id, 3);
    assert.strictEqual(noAddFun, null);
});

test('deleteCostume returns function after deleting or null if nothing was deleted', () => {
    const vm = new VirtualMachine();
    const rt = new Runtime();
    const sprite = new Sprite(null, rt);
    sprite.costumes = [{id: 1}, {id: 2}, {id: 3}];
    sprite.currentCostume = 0;
    const target = new RenderedTarget(sprite, rt);
    vm.editingTarget = target;

    const addFun = vm.deleteCostume(1);
    assert.strictEqual(sprite.costumes.length, 2);
    assert.strictEqual(sprite.costumes[0].id, 1);
    assert.strictEqual(sprite.costumes[1].id, 3);
    assert.strictEqual(typeof addFun, 'function');

    const noAddFun = vm.deleteCostume(2);
    assert.strictEqual(sprite.costumes.length, 2);
    assert.strictEqual(sprite.costumes[0].id, 1);
    assert.strictEqual(sprite.costumes[1].id, 3);
    assert.strictEqual(noAddFun, null);
});


test('addSprite throws on invalid string', (t, done) => {
    const vm = new VirtualMachine();
    vm.addSprite('this is not a sprite')
        .catch(e => {
            assert.strictEqual(e.startsWith('Sprite Upload Error:'), true);
            done();
        });
});

test('renameSprite throws when there is no sprite with that id', () => {
    const vm = new VirtualMachine();
    vm.runtime.getTargetById = () => null;
    assert.throws(
        (() => vm.renameSprite('id', 'name')),
        new Error('No target with the provided id.')
    );
});

test('renameSprite throws when used on a non-sprite target', () => {
    const vm = new VirtualMachine();
    const fakeTarget = {
        isSprite: () => false
    };
    vm.runtime.getTargetById = () => (fakeTarget);
    assert.throws(
        (() => vm.renameSprite('id', 'name')),
        new Error('Cannot rename non-sprite targets.')
    );
});

test('renameSprite throws when there is no sprite for given target', () => {
    const vm = new VirtualMachine();
    const fakeTarget = {
        sprite: null,
        isSprite: () => true
    };
    vm.runtime.getTargetById = () => (fakeTarget);
    assert.throws(
        (() => vm.renameSprite('id', 'name')),
        new Error('No sprite associated with this target.')
    );
});

test('renameSprite sets the sprite name', () => {
    const vm = new VirtualMachine();
    const fakeTarget = {
        sprite: {name: 'original'},
        isSprite: () => true
    };
    vm.runtime.getTargetById = () => (fakeTarget);
    vm.renameSprite('id', 'not-original');
    assert.strictEqual(fakeTarget.sprite.name, 'not-original');
});

test('renameSprite does not set sprite names to an empty string', () => {
    const vm = new VirtualMachine();
    const fakeTarget = {
        sprite: {name: 'original'},
        isSprite: () => true
    };
    vm.runtime.getTargetById = () => (fakeTarget);
    vm.renameSprite('id', '');
    assert.strictEqual(fakeTarget.sprite.name, 'original');
});

test('renameSprite does not set sprite names to reserved names', () => {
    const vm = new VirtualMachine();
    const fakeTarget = {
        sprite: {name: 'original'},
        isSprite: () => true
    };
    vm.runtime.getTargetById = () => (fakeTarget);
    vm.renameSprite('id', '_mouse_');
    assert.strictEqual(fakeTarget.sprite.name, 'original');
});

test('renameSprite increments from existing sprite names', () => {
    const vm = new VirtualMachine();
    vm.emitTargetsUpdate = () => {};

    const spr1 = new Sprite(null, vm.runtime);
    const target1 = spr1.createClone();
    const spr2 = new Sprite(null, vm.runtime);
    const target2 = spr2.createClone();

    vm.runtime.targets = [target1, target2];
    vm.renameSprite(target1.id, 'foo');
    assert.strictEqual(vm.runtime.targets[0].sprite.name, 'foo');
    vm.renameSprite(target2.id, 'foo');
    assert.strictEqual(vm.runtime.targets[1].sprite.name, 'foo2');
});

test('renameSprite does not increment when renaming to the same name', () => {
    const vm = new VirtualMachine();
    vm.emitTargetsUpdate = () => {};

    const spr = new Sprite(null, vm.runtime);
    spr.name = 'foo';
    const target = spr.createClone();

    vm.runtime.targets = [target];

    assert.strictEqual(vm.runtime.targets[0].sprite.name, 'foo');
    vm.renameSprite(target.id, 'foo');
    assert.strictEqual(vm.runtime.targets[0].sprite.name, 'foo');
});

test('deleteSprite throws when used on a non-sprite target', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => false
    }];
    assert.throws(
        (() => vm.deleteSprite('id')),
        new Error('Cannot delete non-sprite targets.')
    );
});

test('deleteSprite throws when there is no sprite for the given target', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => true,
        sprite: null
    }];
    assert.throws(
        (() => vm.deleteSprite('id')),
        new Error('No sprite associated with this target.')
    );
});

test('deleteSprite throws when there is no target with given id', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => true,
        sprite: {
            name: 'this name'
        }
    }];
    assert.throws(
        (() => vm.deleteSprite('id1')),
        new Error('No target with the provided id.')
    );
});

test('deleteSprite deletes a sprite when given id is associated with a known sprite', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const currTarget = spr.createClone();

    vm.runtime.targets = [currTarget];

    assert.strictEqual(currTarget.sprite.clones.length, 1);
    vm.deleteSprite(currTarget.id);
    assert.strictEqual(currTarget.sprite.clones.length, 0);
});

test('deleteSprite sets editing target as null when given sprite is current editing target, and the only target in the runtime', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const currTarget = spr.createClone();

    vm.editingTarget = currTarget;
    vm.runtime.targets = [currTarget];

    vm.deleteSprite(currTarget.id);

    assert.strictEqual(vm.runtime.targets.length, 0);
    assert.strictEqual(vm.editingTarget, null);
});

test('deleteSprite updates editingTarget when sprite being deleted is current editing target, and there is another target in the runtime', () => {
    const vm = new VirtualMachine();
    const spr1 = new Sprite(null, vm.runtime);
    const spr2 = new Sprite(null, vm.runtime);
    const currTarget = spr1.createClone();
    const otherTarget = spr2.createClone();

    vm.emitWorkspaceUpdate = () => null;

    vm.runtime.targets = [currTarget, otherTarget];
    vm.editingTarget = currTarget;

    assert.strictEqual(vm.runtime.targets.length, 2);
    vm.deleteSprite(currTarget.id);
    assert.strictEqual(vm.runtime.targets.length, 1);
    assert.strictEqual(vm.editingTarget.id, otherTarget.id);

    // now let's try them in the other order in the runtime.targets list

    // can't reuse deleted targets
    const currTarget2 = spr1.createClone();
    const otherTarget2 = spr2.createClone();

    vm.runtime.targets = [otherTarget2, currTarget2];
    vm.editingTarget = currTarget2;

    assert.strictEqual(vm.runtime.targets.length, 2);
    vm.deleteSprite(currTarget2.id);
    assert.strictEqual(vm.editingTarget.id, otherTarget2.id);
    assert.strictEqual(vm.runtime.targets.length, 1);
});

test('duplicateSprite throws when there is no target with given id', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => true,
        sprite: {
            name: 'this name'
        }
    }];
    assert.throws(
        (() => vm.duplicateSprite('id1')),
        new Error('No target with the provided id.')
    );
});

test('duplicateSprite throws when used on a non-sprite target', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => false
    }];
    assert.throws(
        (() => vm.duplicateSprite('id')),
        new Error('Cannot duplicate non-sprite targets.')
    );
});

test('duplicateSprite throws when there is no sprite for the given target', () => {
    const vm = new VirtualMachine();
    vm.runtime.targets = [{
        id: 'id',
        isSprite: () => true,
        sprite: null
    }];
    assert.throws(
        (() => vm.duplicateSprite('id')),
        new Error('No sprite associated with this target.')
    );
});

test('duplicateSprite duplicates a sprite when given id is associated with known sprite', async () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const currTarget = spr.createClone();
    vm.editingTarget = currTarget;

    vm.emitWorkspaceUpdate = () => null;

    vm.runtime.targets = [currTarget];
    assert.strictEqual(vm.runtime.targets.length, 1);
    await vm.duplicateSprite(currTarget.id);
    assert.strictEqual(vm.runtime.targets.length, 2);

});

test('duplicateSprite assigns duplicated sprite a fresh name', async () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    spr.name = 'sprite1';
    const currTarget = spr.createClone();
    vm.editingTarget = currTarget;

    vm.emitWorkspaceUpdate = () => null;

    vm.runtime.targets = [currTarget];
    assert.strictEqual(vm.runtime.targets.length, 1);
    await vm.duplicateSprite(currTarget.id);
    assert.strictEqual(vm.runtime.targets.length, 2);
    assert.strictEqual(vm.runtime.targets[0].sprite.name, 'sprite1');
    assert.strictEqual(vm.runtime.targets[1].sprite.name, 'sprite2');

});

test('reorderCostume', () => {
    const vm = new VirtualMachine();
    vm.emitTargetsUpdate = () => {};

    const spr = new Sprite(null, vm.runtime);
    spr.name = 'foo';
    const target = spr.createClone();

    // Stub out reorder on target, tested in rendered-target tests.
    // Just want to know if it is called with the right params.
    let costumeIndex = null;
    let newIndex = null;
    target.reorderCostume = (_costumeIndex, _newIndex) => {
        costumeIndex = _costumeIndex;
        newIndex = _newIndex;
        return true; // Do not need all the logic about if a reorder occurred.
    };

    vm.runtime.targets = [target];

    assert.strictEqual(vm.reorderCostume('not-a-target', 0, 3), false);
    assert.strictEqual(costumeIndex, null);
    assert.strictEqual(newIndex, null);

    assert.strictEqual(vm.reorderCostume(target.id, 0, 3), true);
    assert.strictEqual(costumeIndex, 0);
    assert.strictEqual(newIndex, 3);
});

test('reorderSound', () => {
    const vm = new VirtualMachine();
    vm.emitTargetsUpdate = () => {};

    const spr = new Sprite(null, vm.runtime);
    spr.name = 'foo';
    const target = spr.createClone();

    // Stub out reorder on target, tested in rendered-target tests.
    // Just want to know if it is called with the right params.
    let soundIndex = null;
    let newIndex = null;
    target.reorderSound = (_soundIndex, _newIndex) => {
        soundIndex = _soundIndex;
        newIndex = _newIndex;
        return true; // Do not need all the logic about if a reorder occurred.
    };

    vm.runtime.targets = [target];

    assert.strictEqual(vm.reorderSound('not-a-target', 0, 3), false);
    assert.strictEqual(soundIndex, null); // Make sure reorder function was not called somehow.
    assert.strictEqual(newIndex, null);

    assert.strictEqual(vm.reorderSound(target.id, 0, 3), true);
    assert.strictEqual(soundIndex, 0); // Make sure reorder function was called correctly.
    assert.strictEqual(newIndex, 3);
});

test('shareCostumeToTarget', async () => {
    const vm = new VirtualMachine();
    const spr1 = new Sprite(null, vm.runtime);
    spr1.name = 'foo';
    const target1 = spr1.createClone();
    const costume1 = {name: 'costume1'};
    target1.addCostume(costume1);

    const spr2 = new Sprite(null, vm.runtime);
    spr2.name = 'foo';
    const target2 = spr2.createClone();
    const costume2 = {name: 'another costume'};
    target2.addCostume(costume2);

    vm.runtime.targets = [target1, target2];
    vm.editingTarget = vm.runtime.targets[0];
    vm.emitWorkspaceUpdate = () => null;

    await vm.shareCostumeToTarget(0, target2.id);
    assert.strictEqual(target2.currentCostume, 1);
    assert.strictEqual(target2.getCostumes()[1].name, 'costume1');
});

test('shareSoundToTarget', async () => {
    const vm = new VirtualMachine();
    const spr1 = new Sprite(null, vm.runtime);
    spr1.name = 'foo';
    const target1 = spr1.createClone();
    const sound1 = {name: 'sound1'};
    target1.addSound(sound1);

    const spr2 = new Sprite(null, vm.runtime);
    spr2.name = 'foo';
    const target2 = spr2.createClone();
    const sound2 = {name: 'another sound'};
    target2.addSound(sound2);

    vm.runtime.targets = [target1, target2];
    vm.editingTarget = vm.runtime.targets[0];
    vm.emitWorkspaceUpdate = () => null;

    await vm.shareSoundToTarget(0, target2.id);
    assert.strictEqual(target2.getSounds()[1].name, 'sound1');
});

test('reorderTarget', () => {
    const vm = new VirtualMachine();
    vm.emitTargetsUpdate = () => {};

    vm.runtime.targets = ['a', 'b', 'c', 'd'];

    assert.strictEqual(vm.reorderTarget(2, 2), false);
    assert.deepEqual(vm.runtime.targets, ['a', 'b', 'c', 'd']);

    // Make sure clamping works
    assert.strictEqual(vm.reorderTarget(-100, -5), false);
    assert.deepEqual(vm.runtime.targets, ['a', 'b', 'c', 'd']);

    // Reorder upwards
    assert.strictEqual(vm.reorderTarget(0, 2), true);
    assert.deepEqual(vm.runtime.targets, ['b', 'c', 'a', 'd']);

    // Reorder downwards
    assert.strictEqual(vm.reorderTarget(3, 1), true);
    assert.deepEqual(vm.runtime.targets, ['b', 'd', 'c', 'a']);
});

test('emitWorkspaceUpdate', () => {
    const vm = new VirtualMachine();
    const blocksToXML = comments => {
        let blockString = 'blocks\n';
        if (comments) {
            for (const commentId in comments) {
                const comment = comments[commentId];
                blockString += `A Block Comment: ${comment.toXML()}`;
            }

        }
        return blockString;
    };
    vm.runtime.targets = [
        {
            isStage: true,
            variables: {
                global: {
                    toXML: () => 'global'
                }
            },
            blocks: {
                toXML: blocksToXML
            },
            comments: {
                aStageComment: {
                    toXML: () => 'aStageComment',
                    blockId: null
                }
            }
        }, {
            variables: {
                unused: {
                    toXML: () => 'unused'
                }
            },
            blocks: {
                toXML: blocksToXML
            },
            comments: {
                someBlockComment: {
                    toXML: () => 'someBlockComment',
                    blockId: 'someBlockId'
                }
            }
        }, {
            variables: {
                local: {
                    toXML: () => 'local'
                }
            },
            blocks: {
                toXML: blocksToXML
            },
            comments: {
                someOtherComment: {
                    toXML: () => 'someOtherComment',
                    blockId: null
                },
                aBlockComment: {
                    toXML: () => 'aBlockComment',
                    blockId: 'a block'
                }
            }
        }
    ];
    vm.editingTarget = vm.runtime.targets[2];

    // no event listeners should not error
    vm.emitWorkspaceUpdate();

    let xml = null;
    vm.on('workspaceUpdate', data => {
        xml = data.xml;
    });
    vm.emitWorkspaceUpdate();
    assert.notStrictEqual(xml.indexOf('global'), -1);
    assert.notStrictEqual(xml.indexOf('local'), -1);
    assert.strictEqual(xml.indexOf('unused'), -1);
    assert.notStrictEqual(xml.indexOf('blocks'), -1);
    assert.strictEqual(xml.indexOf('aStageComment'), -1);
    assert.strictEqual(xml.indexOf('someBlockComment'), -1);
    assert.notStrictEqual(xml.indexOf('someOtherComment'), -1);
    assert.notStrictEqual(xml.indexOf('A Block Comment: aBlockComment'), -1);
});

test('drag IO redirect', () => {
    const vm = new VirtualMachine();
    const sprite1Info = [];
    const sprite2Info = [];
    vm.runtime.targets = [
        {
            id: 'sprite1',
            postSpriteInfo: data => sprite1Info.push(data)
        }, {
            id: 'sprite2',
            postSpriteInfo: data => sprite2Info.push(data),
            startDrag: () => {},
            stopDrag: () => {}
        }
    ];
    vm.editingTarget = vm.runtime.targets[0];
    // Stub emitWorkspace/TargetsUpdate, it needs data we don't care about here
    vm.emitWorkspaceUpdate = () => null;
    vm.emitTargetsUpdate = () => null;

    // postSpriteInfo should go to the editing target by default``
    vm.postSpriteInfo('sprite1 info');
    assert.strictEqual(sprite1Info[0], 'sprite1 info');

    // postSprite info goes to the drag target if it exists
    vm.startDrag('sprite2');
    vm.postSpriteInfo('sprite2 info');
    assert.strictEqual(sprite2Info[0], 'sprite2 info');

    // stop drag should set the editing target
    vm.stopDrag('sprite2');
    assert.strictEqual(vm.editingTarget.id, 'sprite2');

    // Then postSpriteInfo should continue posting to the new editing target
    vm.postSpriteInfo('sprite2 info 2');
    assert.strictEqual(sprite2Info[1], 'sprite2 info 2');
});

test('select original after dragging clone', () => {
    const vm = new VirtualMachine();
    let newEditingTargetId = null;
    vm.setEditingTarget = id => {
        newEditingTargetId = id;
    };
    vm.runtime.targets = [
        {
            id: 'sprite1_clone',
            sprite: {clones: [{id: 'sprite1_original'}]},
            stopDrag: () => {}
        }, {
            id: 'sprite2',
            stopDrag: () => {}
        }
    ];

    // Stop drag on a bare target selects that target
    vm.stopDrag('sprite2');
    assert.strictEqual(newEditingTargetId, 'sprite2');

    // Stop drag on target with parent sprite selects the 0th clone of that sprite
    vm.stopDrag('sprite1_clone');
    assert.strictEqual(newEditingTargetId, 'sprite1_original');
});

test('setVariableValue', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const target = spr.createClone();
    target.createVariable('a-variable', 'a-name', Variable.SCALAR_TYPE);

    vm.runtime.targets = [target];

    // Returns false if there is no variable to set
    assert.strictEqual(vm.setVariableValue(target.id, 'not-a-variable', 100), false);

    // Returns false if there is no target with that id
    assert.strictEqual(vm.setVariableValue('not-a-target', 'a-variable', 100), false);

    // Returns true and updates the value if variable is present
    assert.strictEqual(vm.setVariableValue(target.id, 'a-variable', 100), true);
    assert.strictEqual(target.lookupVariableById('a-variable').value, 100);
});

test('setVariableValue updates lists in place', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const target = spr.createClone();
    target.createVariable('a-list', 'a-name', Variable.LIST_TYPE);
    vm.runtime.targets = [target];

    const list = target.lookupVariableById('a-list');
    const array = list.value;
    array.push('old');

    assert.strictEqual(vm.setVariableValue(target.id, 'a-list', ['a', 'b', 3]), true);
    assert.strictEqual(list.value, array);
    assert.deepStrictEqual(array, ['a', 'b', 3]);

    // Setting the list to its own array does not clear it
    assert.strictEqual(vm.setVariableValue(target.id, 'a-list', array), true);
    assert.deepStrictEqual(array, ['a', 'b', 3]);
});

test('setVariableValue requests update for cloud variable', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const target = spr.createClone();
    target.isStage = true;
    target.createVariable('a-variable', 'a-name', Variable.SCALAR_TYPE, true /* isCloud */);

    vm.runtime.targets = [target];

    // Mock cloud io device requestUpdateVariable function
    let requestUpdateVarWasCalled = false;
    let varName;
    let varValue;
    vm.runtime.ioDevices.cloud.requestUpdateVariable = (name, value) => {
        requestUpdateVarWasCalled = true;
        varName = name;
        varValue = value;
    };

    vm.setVariableValue(target.id, 'not-a-variable', 100);
    assert.strictEqual(requestUpdateVarWasCalled, false);

    vm.setVariableValue(target.id, 'a-variable', 100);
    assert.strictEqual(requestUpdateVarWasCalled, true);
    assert.strictEqual(varName, 'a-name');
    assert.strictEqual(varValue, 100);
});

test('getVariableValue', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const target = spr.createClone();
    target.createVariable('a-variable', 'a-name', Variable.SCALAR_TYPE);

    vm.runtime.targets = [target];

    // Returns null if there is no variable with that id
    assert.strictEqual(vm.getVariableValue(target.id, 'not-a-variable'), null);

    // Returns null if there is no target with that id
    assert.strictEqual(vm.getVariableValue('not-a-target', 'a-variable'), null);

    // Returns true and updates the value if variable is present
    assert.strictEqual(vm.getVariableValue(target.id, 'a-variable'), 0);
    vm.setVariableValue(target.id, 'a-variable', 'string');
    assert.strictEqual(vm.getVariableValue(target.id, 'a-variable'), 'string');
});

// Block Listener tests for comment
test('comment_create event updates comment with null position', () => {
    const vm = new VirtualMachine();
    const spr = new Sprite(null, vm.runtime);
    const target = spr.createClone();

    target.createComment('a comment', null, 'some text',
        null, null, 200, 300, false);
    vm.runtime.targets = [target];
    vm.editingTarget = target;
    vm.runtime.setEditingTarget(target);

    const comment = target.comments['a comment'];
    assert.strictEqual(comment.x, null);
    assert.strictEqual(comment.y, null);

    vm.blockListener(events.createcommentUpdatePosition);

    assert.strictEqual(comment.x, 10);
    assert.strictEqual(comment.y, 20);
});

test('shareBlocksToTarget shares global variables without any name changes', async () => {
    const vm = new VirtualMachine();
    const runtime = vm.runtime;
    const spr1 = new Sprite(null, runtime);
    const stage = spr1.createClone();
    stage.isStage = true;

    const spr2 = new Sprite(null, runtime);
    const target = spr2.createClone();

    runtime.targets = [stage, target];
    vm.editingTarget = target;
    vm.runtime.setEditingTarget(target);

    stage.createVariable('mock var id', 'a mock variable', Variable.SCALAR_TYPE);
    assert.strictEqual(Object.keys(target.variables).length, 0);
    assert.strictEqual(Object.keys(stage.variables).length, 1);
    assert.strictEqual(stage.variables['mock var id'].name, 'a mock variable');


    vm.setVariableValue(stage.id, 'mock var id', 10);
    assert.strictEqual(vm.getVariableValue(stage.id, 'mock var id'), 10);

    target.blocks.createBlock(adapter(events.mockVariableBlock)[0]);

    // Verify the block exists on the target, and that it references the global variable
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    // Verify that the block does not exist on the stage
    assert.strictEqual(typeof stage.blocks.getBlock('a block'), 'undefined');

    // Share the block to the stage
    await vm.shareBlocksToTarget([target.blocks.getBlock('a block')], stage.id, target.id);

    // Verify that the block now exists on the target as well as the stage
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    const newBlockId = Object.keys(stage.blocks._blocks)[0];
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId), 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields, 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields.VARIABLE, 'object');
    assert.strictEqual(stage.blocks.getBlock(newBlockId).fields.VARIABLE.id, 'mock var id');

    // Verify the shared block id is different
    assert.notStrictEqual(newBlockId, 'a block');

    // Verify that the variables haven't changed, the variable still exists on the
    // stage, it should still have the same name and value, and there should be
    // no variables on the target.
    assert.strictEqual(Object.keys(target.variables).length, 0);
    assert.strictEqual(Object.keys(stage.variables).length, 1);
    assert.strictEqual(stage.variables['mock var id'].name, 'a mock variable');
    assert.strictEqual(vm.getVariableValue(stage.id, 'mock var id'), 10);
});

test('shareBlocksToTarget shares a local variable to the stage, creating a global variable with a new name', async () => {
    const vm = new VirtualMachine();
    const runtime = vm.runtime;
    const spr1 = new Sprite(null, runtime);
    const stage = spr1.createClone();
    stage.isStage = true;

    const spr2 = new Sprite(null, runtime);
    const target = spr2.createClone();

    runtime.targets = [stage, target];
    vm.editingTarget = target;
    vm.runtime.setEditingTarget(target);

    target.createVariable('mock var id', 'a mock variable', Variable.SCALAR_TYPE);
    assert.strictEqual(Object.keys(stage.variables).length, 0);
    assert.strictEqual(Object.keys(target.variables).length, 1);
    assert.strictEqual(target.variables['mock var id'].name, 'a mock variable');


    vm.setVariableValue(target.id, 'mock var id', 10);
    assert.strictEqual(vm.getVariableValue(target.id, 'mock var id'), 10);

    target.blocks.createBlock(adapter(events.mockVariableBlock)[0]);

    // Verify the block exists on the target, and that it references the global variable
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    // Verify that the block does not exist on the stage
    assert.strictEqual(typeof stage.blocks.getBlock('a block'), 'undefined');

    // Share the block to the stage
    await vm.shareBlocksToTarget([target.blocks.getBlock('a block')], stage.id, target.id);
    // Verify that the block still exists on the target and remains unchanged
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    const newBlockId = Object.keys(stage.blocks._blocks)[0];
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId), 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields, 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields.VARIABLE, 'object');
    assert.strictEqual(stage.blocks.getBlock(newBlockId).fields.VARIABLE.id, 'StageVarFromLocal_mock var id');

    // Verify that a new global variable was created, the old one still exists on
    // the target and still has the same name and value, and the new one has
    // a new name and value 0.
    assert.strictEqual(Object.keys(target.variables).length, 1);
    assert.strictEqual(target.variables['mock var id'].name, 'a mock variable');
    assert.strictEqual(vm.getVariableValue(target.id, 'mock var id'), 10);

    // Verify that a new variable was created on the stage, with a new name and new id
    assert.strictEqual(Object.keys(stage.variables).length, 1);
    assert.strictEqual(typeof stage.variables['mock var id'], 'undefined');
    const newGlobalVar = Object.values(stage.variables)[0];
    assert.strictEqual(newGlobalVar.name, 'Stage: a mock variable');
    const newId = newGlobalVar.id;
    assert.notStrictEqual(newId, 'mock var id');
    assert.strictEqual(vm.getVariableValue(stage.id, newId), 0);
});

test('shareBlocksToTarget chooses a fresh name for a new global variable checking for conflicts on all sprites', async () => {
    const vm = new VirtualMachine();
    const runtime = vm.runtime;
    const spr1 = new Sprite(null, runtime);
    const stage = spr1.createClone();
    stage.isStage = true;

    const spr2 = new Sprite(null, runtime);
    const target = spr2.createClone();

    const spr3 = new Sprite(null, runtime);
    const otherTarget = spr3.createClone();

    runtime.targets = [stage, target, otherTarget];
    vm.editingTarget = target;
    vm.runtime.setEditingTarget(target);

    target.createVariable('mock var id', 'a mock variable', Variable.SCALAR_TYPE);
    assert.strictEqual(Object.keys(stage.variables).length, 0);
    assert.strictEqual(Object.keys(target.variables).length, 1);
    assert.strictEqual(target.variables['mock var id'].name, 'a mock variable');


    vm.setVariableValue(target.id, 'mock var id', 10);
    assert.strictEqual(vm.getVariableValue(target.id, 'mock var id'), 10);

    target.blocks.createBlock(adapter(events.mockVariableBlock)[0]);

    // Verify the block exists on the target, and that it references the global variable
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    // Verify that the block does not exist on the stage
    assert.strictEqual(typeof stage.blocks.getBlock('a block'), 'undefined');

    // Create a variable that conflicts with what will be the new name for the
    // new global variable to ensure a fresh name is chosen
    otherTarget.createVariable('a different var', 'Stage: a mock variable', Variable.SCALAR_TYPE);

    // Share the block to the stage
    await vm.shareBlocksToTarget([target.blocks.getBlock('a block')], stage.id, target.id);
    // Verify that the block still exists on the target and remains unchanged
    assert.strictEqual(typeof target.blocks.getBlock('a block'), 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields, 'object');
    assert.strictEqual(typeof target.blocks.getBlock('a block').fields.VARIABLE, 'object');
    assert.strictEqual(target.blocks.getBlock('a block').fields.VARIABLE.id, 'mock var id');

    const newBlockId = Object.keys(stage.blocks._blocks)[0];
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId), 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields, 'object');
    assert.strictEqual(typeof stage.blocks.getBlock(newBlockId).fields.VARIABLE, 'object');
    assert.strictEqual(stage.blocks.getBlock(newBlockId).fields.VARIABLE.id, 'StageVarFromLocal_mock var id');

    // Verify that a new global variable was created, the old one still exists on
    // the target and still has the same name and value, and the new one has
    // a new name and value 0.
    assert.strictEqual(Object.keys(target.variables).length, 1);
    assert.strictEqual(target.variables['mock var id'].name, 'a mock variable');
    assert.strictEqual(vm.getVariableValue(target.id, 'mock var id'), 10);

    // Verify that a new variable was created on the stage, with a new name and new id
    assert.strictEqual(Object.keys(stage.variables).length, 1);
    assert.strictEqual(typeof stage.variables['mock var id'], 'undefined');
    const newGlobalVar = Object.values(stage.variables)[0];
    assert.strictEqual(newGlobalVar.name, 'Stage: a mock variable2');
    const newId = newGlobalVar.id;
    assert.notStrictEqual(newId, 'mock var id');
    assert.strictEqual(vm.getVariableValue(stage.id, newId), 0);
});

test('shareBlocksToTarget loads extensions that have not yet been loaded', async () => {
    const vm = new VirtualMachine();
    const runtime = vm.runtime;
    const spr1 = new Sprite(null, runtime);
    const stage = spr1.createClone();
    runtime.targets = [stage];

    const fakeBlocks = [
        {opcode: 'pen_something'},
        {opcode: 'translate_something'}
    ];

    // Stub the extension manager
    const loadedIds = [];
    vm.extensionManager = {
        allAsyncExtensionsLoaded: () => Promise.resolve(),
        isBuiltinExtension: () => true,
        isExtensionLoaded: id => id === 'pen',
        loadExtensionIdSync: id => new Promise(resolve => {
            loadedIds.push(id);
            resolve();
        })
    };

    await vm.shareBlocksToTarget(fakeBlocks, stage.id);
    // Verify that only the not-loaded extension gets loaded
    assert.deepEqual(loadedIds, ['translate']);
});

test('Setting turbo mode emits events', () => {
    let turboMode = null;

    const vm = new VirtualMachine();

    vm.addListener('TURBO_MODE_ON', () => {
        turboMode = true;
    });
    vm.addListener('TURBO_MODE_OFF', () => {
        turboMode = false;
    });

    vm.setTurboMode(true);
    assert.strictEqual(turboMode, true);

    vm.setTurboMode(false);
    assert.strictEqual(turboMode, false);
});

test('Getting the renderer returns the renderer', () => {
    const renderer = new Renderer();
    const vm = new VirtualMachine();
    vm.attachRenderer(renderer);
    assert.strictEqual(vm.renderer, renderer);
});

test('Starting the VM emits an event', () => {
    let started = false;
    const vm = new VirtualMachine();
    vm.addListener('RUNTIME_STARTED', () => {
        started = true;
    });
    vm.start();
    assert.strictEqual(started, true);
    vm.quit();
});

test('vm.greenFlag() emits a PROJECT_START event', () => {
    let greenFlagged = false;
    const vm = new VirtualMachine();
    vm.addListener('PROJECT_START', () => {
        greenFlagged = true;
    });
    vm.greenFlag();
    assert.strictEqual(greenFlagged, true);
});

test('toJSON encodes Infinity/NaN as 0, not null', () => {
    const vm = new VirtualMachine();
    const runtime = vm.runtime;
    const spr1 = new Sprite(null, runtime);
    const stage = spr1.createClone();
    stage.isStage = true;
    stage.volume = Infinity;
    stage.tempo = NaN;
    stage.createVariable('id1', 'name1', '');
    stage.variables.id1.value = Infinity;
    stage.createVariable('id2', 'name2', '');
    stage.variables.id1.value = -Infinity;
    stage.createVariable('id3', 'name3', '');
    stage.variables.id1.value = NaN;

    runtime.targets = [stage];

    const json = JSON.parse(vm.toJSON());
    assert.strictEqual(json.targets[0].volume, 0);
    assert.strictEqual(json.targets[0].tempo, 0);
    assert.strictEqual(json.targets[0].variables.id1[1], 0);
    assert.strictEqual(json.targets[0].variables.id2[1], 0);
    assert.strictEqual(json.targets[0].variables.id3[1], 0);
});

test('clearFlyoutBlocks removes all of the flyout blocks', () => {
    const vm = new VirtualMachine();
    const flyoutBlocks = vm.runtime.flyoutBlocks;

    flyoutBlocks.createBlock(adapter(events.mockVariableBlock)[0]);
    assert.strictEqual(Object.keys(flyoutBlocks._blocks).length, 1);

    vm.clearFlyoutBlocks();
    assert.strictEqual(Object.keys(flyoutBlocks._blocks).length, 0);
});
