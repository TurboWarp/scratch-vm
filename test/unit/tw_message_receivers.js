const {test} = require('node:test');
const assert = require('node:assert');
const VM = require('../../src/virtual-machine');
const Blocks = require('../../src/engine/blocks');
const Sprite = require('../../src/sprites/sprite');

test('messages start the same scripts after any change', () => {
    let seed = 1;
    const int = n => {
        seed = seed * 48271 % 2147483647;
        return Math.floor(seed / 2147483647 * n);
    };
    const pick = list => list[int(list.length)];
    const MESSAGES = ['one', 'TWO', 'three', 'nobody'];

    const {runtime} = new VM();
    let nextId = 0;
    const addScript = blocks => {
        const id = `script ${nextId++}`;
        blocks.createBlock({
            id, opcode: 'event_whenbroadcastreceived', inputs: {}, next: null, topLevel: true, parent: null, shadow: false,
            fields: {BROADCAST_OPTION: {name: 'BROADCAST_OPTION', id: 'x', value: pick(MESSAGES.slice(0, 3)), variableType: ''}}
        });
    };
    const addSprite = isStage => {
        const sprite = new Sprite(new Blocks(runtime), runtime);
        const target = sprite.createClone();
        target.isStage = isStage;
        runtime.addTarget(target);
        for (let i = int(3); i > 0; i--) addScript(sprite.blocks);
    };
    addSprite(true);

    const counts = [0, 0, 0];
    for (let i = 0; i < 3000; i++) {
        const target = pick(runtime.targets);
        const {blocks} = target;
        const script = pick(blocks.getScripts());
        switch (int(8)) {
        case 0:
            if (runtime.targets.length < 12) addSprite(false);
            break;
        case 1:
            if (target.isOriginal && !target.isStage && int(3) === 0) {
                for (const clone of target.sprite.clones.slice()) runtime.disposeTarget(clone);
            }
            break;
        case 2:
            if (!target.isStage && target.sprite.clones.length < 4) runtime.addTarget(target.makeClone());
            break;
        case 3:
            if (!target.isOriginal) runtime.disposeTarget(target);
            break;
        case 4:
            if (blocks.getScripts().length < 4) addScript(blocks);
            break;
        case 5:
            if (script) blocks.deleteBlock(script);
            break;
        case 6:
            if (script) {
                blocks.getBlock(script).fields.BROADCAST_OPTION.value = pick(MESSAGES);
                blocks.resetCache();
            }
            break;
        default:
            if (!target.isStage) runtime.setExecutablePosition(target, pick([Infinity, -Infinity, 2]));
        }
        const message = pick(MESSAGES);
        const expected = [];
        for (const other of runtime.executableTargets.slice().reverse()) {
            for (const id of other.blocks.getScripts()) {
                const {value} = other.blocks.getBlock(id).fields.BROADCAST_OPTION;
                if (value.toUpperCase() === message.toUpperCase()) expected.push([other.id, id]);
            }
        }
        const threads = runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: message});
        assert.deepStrictEqual(threads.map(thread => [thread.target.id, thread.topBlock]), expected);
        counts[Math.min(expected.length, 2)]++;
    }
    assert.ok(Math.min(...counts) > 100, `${counts}`);
});
