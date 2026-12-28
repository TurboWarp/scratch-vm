const {test} = require('node:test');
const assert = require('node:assert');

const Runtime = require('../../src/engine/runtime');
const Target = require('../../src/engine/target');
const Sprite = require('../../src/sprites/sprite');
const Scratch3SoundBlocks = require('../../src/blocks/scratch3_sound');

test('effect clamping runtime option', () => {
    const rt = new Runtime();
    const target = new Target(rt);
    const sprite = new Sprite();
    target.sprite = sprite;
    const sound = new Scratch3SoundBlocks(rt);

    sound.setEffect({
        EFFECT: 'pitch',
        VALUE: 720
    }, {
        target
    });
    assert.strictEqual(sound._getSoundState(target).effects.pitch, 360);

    rt.setRuntimeOptions({
        miscLimits: false
    });
    sound.setEffect({
        EFFECT: 'pitch',
        VALUE: 720
    }, {
        target
    });
    assert.strictEqual(sound._getSoundState(target).effects.pitch, 720);
});

test('the audio engine only gets values that changed', () => {
    const rt = new Runtime();
    rt.setRuntimeOptions({miscLimits: false});
    const sound = new Scratch3SoundBlocks(rt);
    const calls = [];
    const makeBank = name => ({
        setEffects: target => calls.push([name, target.volume, target.soundEffects.pitch, target.soundEffects.pan])
    });
    const makeTarget = () => {
        const target = new Target(rt);
        target.sprite = new Sprite();
        target.sprite.soundBank = makeBank('first');
        target.volume = 100;
        return target;
    };
    const expectCalls = expected => {
        assert.deepStrictEqual(calls, expected);
        calls.length = 0;
    };
    const target = makeTarget();
    const util = {target};

    sound.setVolume({VOLUME: 100}, util);
    expectCalls([['first', 100, 0, 0]]);
    sound.setVolume({VOLUME: 100}, util);
    sound.setVolume({VOLUME: '250'}, util);
    sound.setEffect({EFFECT: 'pitch', VALUE: 0}, util);
    expectCalls([]);

    sound.setVolume({VOLUME: 40}, util);
    sound.setEffect({EFFECT: 'PITCH', VALUE: 10}, util);
    sound.setEffect({EFFECT: 'pitch', VALUE: 10}, util);
    sound.changeEffect({EFFECT: 'pan', VALUE: 5}, util);
    sound.changeEffect({EFFECT: 'pan', VALUE: 5}, util);
    expectCalls([['first', 40, 0, 0], ['first', 40, 10, 0], ['first', 40, 10, 5], ['first', 40, 10, 10]]);

    // Something else can change these.
    target.volume = 70;
    sound.setEffect({EFFECT: 'pitch', VALUE: 10}, util);
    target.soundEffects.pan = 20;
    sound.setVolume({VOLUME: 70}, util);
    sound.setVolume({VOLUME: 70}, util);
    expectCalls([['first', 70, 10, 10], ['first', 70, 10, 20]]);

    // Loading a project again or adding sounds can replace it.
    target.sprite.soundBank = makeBank('second');
    sound.setVolume({VOLUME: 70}, util);
    sound.setVolume({VOLUME: 70}, util);
    expectCalls([['second', 70, 10, 20]]);

    sound.clearEffects({}, util);
    sound.clearEffects({}, util);
    expectCalls([['second', 70, 0, 0]]);

    const clone = makeTarget();
    sound._onTargetCreated(clone, target);
    sound.setVolume({VOLUME: 100}, {target: clone});
    expectCalls([['first', 100, 0, 0]]);
    assert.notStrictEqual(clone.soundEffects, target.soundEffects);
});
