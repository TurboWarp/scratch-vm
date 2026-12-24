const {test} = require('node:test');
const assert = require('node:assert');

const Runtime = require('../../src/engine/runtime');
const Target = require('../../src/engine/target');
const Scratch3PenBlocks = require('../../src/extensions/scratch3_pen/index');

test('_clampPenSize', () => {
    const rt = new Runtime();
    const pen = new Scratch3PenBlocks(rt);

    assert.strictEqual(pen._clampPenSize(-1), 1);
    assert.strictEqual(pen._clampPenSize(0), 1);
    assert.strictEqual(pen._clampPenSize(0.25), 1);
    assert.strictEqual(pen._clampPenSize(1), 1);
    assert.strictEqual(pen._clampPenSize(10), 10);
    assert.strictEqual(pen._clampPenSize(1000), 1000);
    assert.strictEqual(pen._clampPenSize(1200), 1200);
    assert.strictEqual(pen._clampPenSize(1201), 1200);

    rt.setRuntimeOptions({
        miscLimits: false
    });
    assert.strictEqual(pen._clampPenSize(-1), 0);
    assert.strictEqual(pen._clampPenSize(0), 0);
    assert.strictEqual(pen._clampPenSize(0.25), 0.25);
    assert.strictEqual(pen._clampPenSize(1), 1);
    assert.strictEqual(pen._clampPenSize(10), 10);
    assert.strictEqual(pen._clampPenSize(1000), 1000);
    assert.strictEqual(pen._clampPenSize(1200), 1200);
    assert.strictEqual(pen._clampPenSize(1201), 1201);
});

const getPenState = (pen, setUp) => {
    const target = new Target(pen.runtime);
    setUp(target);
    return pen._getPenState(target);
};

test('_setPenColorToColor', () => {
    const pen = new Scratch3PenBlocks(new Runtime());
    const setColor = color => getPenState(pen, target => pen._setPenColorToColor(color, target));

    const red = setColor('#ff0000');
    assert.strictEqual(red.color, 0);
    assert.strictEqual(red.saturation, 100);
    assert.strictEqual(red.brightness, 100);
    assert.strictEqual(red.transparency, 0);
    assert.strictEqual(red._shade, 50);
    assert.deepStrictEqual(red.penAttributes.color4f, [1, 0, 0, 1]);

    // Same color from the cache and in other formats
    assert.deepStrictEqual(setColor('#ff0000'), red);
    assert.deepStrictEqual(setColor('#f00'), red);
    assert.deepStrictEqual(setColor(0xff0000), red);
    assert.deepStrictEqual(setColor('16711680'), red);

    // Same RGB with a different alpha shares a cache entry
    const translucentRed = setColor(0x80ff0000);
    assert.strictEqual(translucentRed.transparency, 100 * (1 - (128 / 255)));
    assert.deepStrictEqual(translucentRed.penAttributes.color4f.slice(0, 3), [1, 0, 0]);
    assert.deepStrictEqual(setColor(0xff0000), red);

    // Invalid hex colors are black
    assert.deepStrictEqual(setColor('#zzzzzz'), setColor(0));
    assert.deepStrictEqual(setColor(0).penAttributes.color4f, [0, 0, 0, 1]);
});

test('_setPenColorToColor when colors replace each other in the cache', () => {
    const pen = new Scratch3PenBlocks(new Runtime());
    const setColor = color => getPenState(pen, target => pen._setPenColorToColor(color, target));

    const colors = [];
    for (let i = 0; i < 5000; i++) {
        colors.push(i * 3331);
    }
    const first = colors.map(setColor);
    assert.deepStrictEqual(colors.map(setColor), first);
});

test('setting transparency does not change the rest of the color', () => {
    const pen = new Scratch3PenBlocks(new Runtime());
    const before = getPenState(pen, target => pen._setPenColorToColor(0x123456, target));
    const after = getPenState(pen, target => {
        pen._setPenColorToColor(0x123456, target);
        pen._setOrChangeColorParam('transparency', 25, pen._getPenState(target), false);
    });
    assert.strictEqual(after.transparency, 25);
    assert.strictEqual(after.penAttributes.color4f[3], 0.75);
    assert.deepStrictEqual(after.penAttributes.color4f.slice(0, 3), before.penAttributes.color4f.slice(0, 3));
    assert.strictEqual(after.color, before.color);
});

test('_setPenColorToColor with the same color after something else changed the color', () => {
    const pen = new Scratch3PenBlocks(new Runtime());
    const target = new Target(pen.runtime);
    const otherTarget = new Target(pen.runtime);

    pen._setPenColorToColor(0x123456, target);
    const expected = structuredClone(pen._getPenState(target));

    const changes = [
        () => pen._setOrChangeColorParam('color', 10, pen._getPenState(target), true),
        () => pen._setOrChangeColorParam('saturation', 10, pen._getPenState(target), true),
        () => pen._setOrChangeColorParam('brightness', 10, pen._getPenState(target), true),
        () => pen._setOrChangeColorParam('transparency', 10, pen._getPenState(target), true),
        () => pen._setPenHueToNumber(10, target),
        () => pen._changePenHueBy(10, target),
        () => pen._setPenShadeToNumber(10, target),
        () => pen._changePenShadeBy(10, target),
        () => pen._setPenColorToColor(0x123456, otherTarget)
    ];
    for (const change of changes) {
        change();
        pen._setPenColorToColor(0x123456, target);
        assert.deepStrictEqual(pen._getPenState(target), expected);
    }
    assert.deepStrictEqual(pen._getPenState(otherTarget), expected);
});
