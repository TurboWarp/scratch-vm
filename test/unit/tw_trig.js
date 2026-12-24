const {test} = require('node:test');
const assert = require('node:assert');
const Trig = require('../../src/util/tw-trig');

const scratchSin = angle => parseFloat(Math.sin((Math.PI * angle) / 180).toFixed(10));
const scratchCos = angle => parseFloat(Math.cos((Math.PI * angle) / 180).toFixed(10));
const scratchTan = angle => {
    angle = angle % 360;
    if (angle === 90 || angle === -270) return Infinity;
    if (angle === -90 || angle === 270) return -Infinity;
    return parseFloat(Math.tan((Math.PI * angle) / 180).toFixed(10));
};

const checkAngle = angle => {
    assert.strictEqual(Trig.sin(angle), scratchSin(angle), `sin(${angle})`);
    assert.strictEqual(Trig.cos(angle), scratchCos(angle), `cos(${angle})`);
    assert.strictEqual(Trig.tan(angle), scratchTan(angle), `tan(${angle})`);
};

test('known values', () => {
    assert.strictEqual(Trig.sin(0), 0);
    assert.strictEqual(Trig.sin(-0), 0);
    assert.strictEqual(Trig.sin(30), 0.5);
    assert.strictEqual(Trig.sin(-180), -0);
    assert.strictEqual(Trig.cos(0), 1);
    assert.strictEqual(Trig.cos(90), 0);
    assert.strictEqual(Trig.cos(270), -0);
    assert.strictEqual(Trig.tan(90), Infinity);
    assert.strictEqual(Trig.tan(-90), -Infinity);
    assert.strictEqual(Trig.tan(180), -0);
    assert.strictEqual(Trig.tan(33), 0.6494075932);
});

test('special angles', () => {
    for (const angle of [
        0, Number.MIN_VALUE, 1e-16, 1e-12, 2.864788975654116e-9, 89.9999, 89.999999, 90.0016964707803,
        359.99999999999994, 3599.9999999999995, 3600, 36000, 1048575.9999999999, 1048576, 1e9, 1e200, Infinity, NaN
    ]) {
        checkAngle(angle);
        checkAngle(-angle);
    }
    for (let angle = -3690; angle <= 3690; angle += 0.25) {
        checkAngle(angle);
    }
});

test('results near rounding boundaries', () => {
    // Odd multiples of 1 / 2048 are exactly halfway between two numbers with 10 decimals.
    for (let i = -2047; i <= 2047; i += 2) {
        for (const turns of [0, 1, -1, 9, -9, 300, -300, 2900, -2900]) {
            const asin = ((Math.asin(i / 2048) * 180) / Math.PI) + (turns * 360);
            const acos = ((Math.acos(i / 2048) * 180) / Math.PI) + (turns * 360);
            for (const offset of [0, 1e-14, -1e-14, 1e-12, -1e-12]) {
                checkAngle(asin + offset);
                checkAngle(acos + offset);
            }
        }
    }
    for (let i = 0; i < 10000; i++) {
        const boundary = (Math.floor(i * 999983.7) + 0.5) / 1e10;
        checkAngle((Math.asin(boundary) * 180) / Math.PI);
        checkAngle((Math.acos(boundary) * 180) / Math.PI);
        checkAngle((Math.atan(boundary) * 180) / Math.PI);
    }
});

test('evenly spread angles', () => {
    for (let i = 0; i < 20000; i++) {
        checkAngle(-3600 + (i * 0.35999123));
        checkAngle(89.99 + (i * 0.00000099));
        checkAngle(-1050000 + (i * 105.00123));
    }
});
