const {test} = require('node:test');
const assert = require('node:assert');
const Runtime = require('../../src/engine/runtime');

/** What Scratch does. This is the definition of what is right. */
const moveSlowly = (targets, target, delta) => {
    const oldIndex = targets.indexOf(target);
    targets.splice(oldIndex, 1);
    let newIndex = oldIndex + delta;
    if (newIndex > targets.length) newIndex = targets.length;
    if (newIndex <= 0) newIndex = targets.length > 0 && targets[0].isStage ? 1 : 0;
    targets.splice(newIndex, 0, target);
    return newIndex;
};

const POSITIONS = [Infinity, -Infinity, 0, 1, 2, 5, -1, -3, 1.5, -0.5, 100];

test('changing the order of sprites', () => {
    for (const hasStage of [true, false]) {
        for (let size = 1; size < 8; size++) {
            const runtime = new Runtime();
            const targets = Array.from({length: size}, (_, id) => ({id, isStage: hasStage && id === 0}));
            runtime.executableTargets = targets.slice();
            const expected = targets.slice();
            for (let i = 0; i < 500; i++) {
                const target = targets[(i * 7919) % size];
                if (target.isStage) continue;
                const position = POSITIONS[(i * 31 + (i >> 3)) % POSITIONS.length];
                if (i % 2 === 0) {
                    assert.strictEqual(
                        runtime.moveExecutable(target, position), moveSlowly(expected, target, position)
                    );
                } else {
                    assert.strictEqual(
                        runtime.setExecutablePosition(target, position),
                        moveSlowly(expected, target, position - expected.indexOf(target))
                    );
                }
                assert.deepStrictEqual(runtime.executableTargets.map(i => i.id), expected.map(i => i.id));
            }
        }
    }
});
