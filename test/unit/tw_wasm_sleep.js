const {test} = require('node:test');
const assert = require('node:assert');
const VM = require('../../src/virtual-machine');
const Blocks = require('../../src/engine/blocks');
const Sprite = require('../../src/sprites/sprite');
const Variable = require('../../src/engine/variable');

/**
 * @param {boolean} wasm
 * @param {number} beats How long a script waits. There are 60 beats per second.
 * @param {boolean} hasOther Whether there is another script that never stops
 * @param {boolean} [isWarp] Whether it waits in a custom block without screen refresh
 */
const makeProject = (wasm, beats, hasOther, isWarp = false) => {
    const vm = new VM();
    vm.setCompilerOptions({wasm});
    vm.extensionManager.loadExtensionIdSync('music');
    const {runtime} = vm;
    runtime.currentStepTime = 1000;
    const sprite = new Sprite(new Blocks(runtime), runtime);
    const target = sprite.createClone();
    target.isStage = true;
    target.tempo = 60;
    target.createVariable('done', 'done', Variable.SCALAR_TYPE);
    target.createVariable('count', 'count', Variable.SCALAR_TYPE);
    runtime.addTarget(target);

    const {blocks} = target;
    const add = (id, opcode, parent, next, inputs = {}, fields = {}) => {
        for (const [name, value] of Object.entries(inputs)) {
            if (typeof value === 'number') {
                const inputId = `${id}-${name}`;
                blocks.createBlock({
                    id: inputId, opcode: 'math_number', inputs: {}, fields: {NUM: {name: 'NUM', value}},
                    next: null, parent: id, topLevel: false, shadow: true
                });
                inputs[name] = {name, block: inputId, shadow: inputId};
            } else {
                inputs[name] = {name, block: value, shadow: null};
            }
        }
        blocks.createBlock({id, opcode, inputs, fields, next, parent, topLevel: !parent, shadow: false, x: 0, y: 0});
    };
    const variable = name => ({VARIABLE: {name: 'VARIABLE', id: name, value: name, variableType: ''}});
    if (isWarp) {
        const mutation = {tagName: 'mutation', children: [], proccode: 'block', argumentids: '[]', warp: 'true'};
        blocks.createBlock({
            id: 'prototype', opcode: 'procedures_prototype', inputs: {}, fields: {}, next: null, parent: 'definition',
            topLevel: false, shadow: true,
            mutation: Object.assign({argumentnames: '[]', argumentdefaults: '[]'}, mutation)
        });
        add('definition', 'procedures_definition', null, 'rest', {custom_block: 'prototype'});
        add('rest', 'music_restForBeats', 'definition', null, {BEATS: beats});
        add('hat1', 'event_whenflagclicked', null, 'call');
        blocks.createBlock({
            id: 'call', opcode: 'procedures_call', inputs: {}, fields: {}, next: 'set', parent: 'hat1',
            topLevel: false, shadow: false, mutation
        });
        add('set', 'data_setvariableto', 'call', 'stop', {VALUE: 1}, variable('done'));
    } else {
        add('hat1', 'event_whenflagclicked', null, 'rest');
        add('rest', 'music_restForBeats', 'hat1', 'set', {BEATS: beats});
        add('set', 'data_setvariableto', 'rest', 'stop', {VALUE: 1}, variable('done'));
    }
    add('stop', 'control_stop', 'set', null, {}, {STOP_OPTION: {name: 'STOP_OPTION', value: 'all'}});
    if (hasOther) {
        add('hat2', 'event_whenflagclicked', null, 'forever');
        add('forever', 'control_forever', 'hat2', null, {SUBSTACK: 'change'});
        add('change', 'data_changevariableby', 'forever', null, {VALUE: 1}, variable('count'));
    }
    runtime.greenFlag();
    return {
        runtime,
        read: name => +target.variables[name].value,
        step: () => {
            const start = Date.now();
            runtime._step();
            return Date.now() - start;
        }
    };
};

for (const wasm of [false, true]) {
    for (const hasOther of [false, true]) {
        const name = `${wasm ? 'WebAssembly' : 'JavaScript'}${hasOther ? ', another script is running' : ''}`;

        test(`music blocks end in the middle of a frame: ${name}`, () => {
            const {read, step} = makeProject(wasm, 0.06, hasOther);
            const time = step();
            assert.strictEqual(read('done'), 1);
            assert.ok(time >= 60, `${time} is not too early`);
            // A frame would be 750 ms
            assert.ok(time < 500, `${time} is not too late`);
            if (hasOther) assert.ok(read('count') > 100, 'the other script was running');
        });

        test(`music blocks that are longer than a frame: ${name}`, () => {
            const {runtime, read, step} = makeProject(wasm, 1.1, hasOther);
            const start = Date.now();
            const time = step();
            assert.strictEqual(read('done'), 0);
            assert.strictEqual(runtime.threads.length, hasOther ? 2 : 1);
            if (wasm && !hasOther) {
                assert.ok(time < 500, 'does not run all the time when nothing can happen');
                assert.ok(runtime.sequencer.passes < 5);
            }
            while (read('done') === 0) step();
            assert.ok(Date.now() - start >= 1100);
            assert.ok(Date.now() - start < 1700);
        });
    }
}

for (const wasm of [false, true]) {
    test(`music blocks without screen refresh: ${wasm ? 'WebAssembly' : 'JavaScript'}`, () => {
        const short = makeProject(wasm, 0.06, false, true);
        const time = short.step();
        assert.strictEqual(short.read('done'), 1);
        assert.ok(time >= 60 && time < 400, `${time}`);

        // Without screen refresh, everything else has to wait until this takes too long.
        const long = makeProject(wasm, 100, true, true);
        const longTime = long.step();
        assert.strictEqual(long.read('done'), 0);
        assert.ok(longTime >= 500 && longTime < 1400, `${longTime}`);
    });
}

test('addons can move the timer of a music block', () => {
    const {runtime, read, step} = makeProject(true, 100, false);
    step();
    assert.strictEqual(read('done'), 0);
    runtime.threads[0].compatibilityStackFrame.timer.startTime -= 100000;
    step();
    assert.strictEqual(read('done'), 1);
});
