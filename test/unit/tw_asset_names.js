const {test} = require('node:test');
const assert = require('node:assert');
const getSpecialNames = require('../../src/compiler/asset-names');

test('names that could be numbers or booleans', () => {
    const sprite = {
        costumes: ['a', '5', '-1.5', 'true', 'costume1', '1e+21', 'Infinity'].map(name => ({name})),
        sounds: [{name: 'pop'}, {name: 'false'}]
    };
    const runtime = {targets: [{isOriginal: true, sprite}, {isOriginal: false, sprite: null}]};
    const names = getSpecialNames(runtime);
    assert.deepStrictEqual([...names], ['5', '-1.5', 'true', '1e+21', 'Infinity', 'false']);
    assert.strictEqual(getSpecialNames(runtime), names);
    assert.strictEqual(getSpecialNames({targets: []}).size, 0);

    // Anything can change at any time
    sprite.costumes[0].name = '7';
    assert.ok(getSpecialNames(runtime).has('7'));
    sprite.sounds.pop();
    assert.ok(!getSpecialNames(runtime).has('false'));
    sprite.sounds.push({name: '8'});
    assert.ok(getSpecialNames(runtime).has('8'));
    runtime.targets.push({isOriginal: true, sprite: {costumes: [{name: '9'}], sounds: []}});
    assert.ok(getSpecialNames(runtime).has('9'));
    sprite.costumes.reverse();
    assert.notStrictEqual(getSpecialNames(runtime), names);
    const last = getSpecialNames(runtime);
    assert.strictEqual(getSpecialNames(runtime), last);
});
