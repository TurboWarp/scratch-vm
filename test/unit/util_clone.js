const {test} = require('node:test');
const assert = require('node:assert');
const Clone = require('../../src/util/clone');

test('cloning does the same as JSON', () => {
    const withoutPrototype = Object.create(null);
    withoutPrototype.a = 1;
    const values = [
        {}, {a: 1, b: 'x', c: true}, {effects: {pitch: 0, pan: -20}}, {a: {b: {c: {}}}}, {a: -0}, {a: {b: -0, c: NaN}},
        {a: Infinity, b: 1}, {a: null}, {a: undefined, b: 2}, {a: {b: undefined}}, {a: [1, {b: 2}]}, [1, 2, {a: 3}], [],
        {a: () => {}, b: 1}, {a: new Date(0)}, {a: {toJSON: () => 5}}, {toJSON: () => ({b: 1})}, withoutPrototype,
        JSON.parse('{"__proto__": {"a": 1}, "b": {"__proto__": 5}}'), new Map([[1, 2]]), 5, 'text', null, true
    ];
    for (const value of values) {
        const copy = Clone.simple(value);
        assert.strictEqual(JSON.stringify(copy), JSON.stringify(JSON.parse(JSON.stringify(value))));
        assert.deepStrictEqual(copy, JSON.parse(JSON.stringify(value)));
    }
});

test('nothing is shared with the original', () => {
    const original = {a: {b: 1}, c: 2};
    const copy = Clone.simple(original);
    copy.a.b = 5;
    copy.c = 6;
    assert.deepStrictEqual(original, {a: {b: 1}, c: 2});
});
