const {test, beforeEach, afterEach} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');
const {
    block, variable, changeVariable, addToList, setVariable, call, define, flag, project
} = require('../fixtures/wasm-compare');

/** @type {Map<number, Function>} */
let requests;
let nextRequest;

beforeEach(() => {
    requests = new Map();
    nextRequest = 1;
    globalThis.requestIdleCallback = callback => {
        requests.set(nextRequest, callback);
        return nextRequest++;
    };
    globalThis.cancelIdleCallback = id => requests.delete(id);
});
afterEach(() => {
    delete globalThis.requestIdleCallback;
    delete globalThis.cancelIdleCallback;
});

/** @param {number} time How much is left each time that somebody asks */
const idle = time => {
    const callbacks = [...requests.values()];
    requests.clear();
    for (const callback of callbacks) callback({timeRemaining: () => time});
};

const PROJECT = [{variables: {i: 0}, lists: {log: []}}, {
    scripts: [
        [block('event_whenkeypressed', {}, {KEY_OPTION: 'space'}), changeVariable('i', 5)],
        [flag(), call('add %s', 1), addToList('log', variable('i'))],
        define('add %s', ['n'], [changeVariable('i', block('argument_reporter_string_number', {}, {VALUE: 'n'}))]),
        // Not a hat
        [changeVariable('i', 100)]
    ]
}];

/**
 * @param {any[]} targets
 * @param {any} [options]
 */
const load = async (targets, options = {wasm: true}) => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions(options);
    await vm.loadProject(project(targets));
    const {blocks} = vm.runtime.targets[1];
    const compiled = () => [...blocks._cache.compiledScripts.keys()].map(id => blocks.getBlock(id).opcode);
    return {vm, blocks, compiled};
};

test('scripts are compiled when there is time, those for the green flag first', async () => {
    const {vm, blocks, compiled} = await load(PROJECT);
    assert.deepStrictEqual(compiled(), []);
    idle(0);
    assert.deepStrictEqual(compiled(), ['event_whenflagclicked']);
    idle(0);
    assert.deepStrictEqual(compiled(), ['event_whenflagclicked', 'event_whenkeypressed']);
    idle(0);
    idle(0);
    assert.strictEqual(requests.size, 0);

    // Exactly these are used.
    const [script] = blocks._cache.compiledScripts.values();
    assert.ok(script.isWasm);
    vm.greenFlag();
    assert.strictEqual(vm.runtime.threads[0].wasmScript, script);
    vm.runtime._step();
    const {variables} = vm.runtime.targets[0];
    assert.deepStrictEqual(Object.values(variables).map(i => i.value), [1, [1]]);
});

test('everything at once if there is enough time', async () => {
    const {compiled} = await load(PROJECT);
    idle(50);
    assert.strictEqual(compiled().length, 2);
    assert.strictEqual(requests.size, 0);
});

test('lists of compiled scripts are moved to memory after that', async () => {
    const {vm, compiled} = await load([{lists: {one: [1, 2, 3], two: ['a', 'b'], empty: []}}, {scripts: [
        [flag(), addToList('one', 4), addToList('two', 'c'), addToList('empty', 'd')]
    ]}]);
    const list = name => Object.values(vm.runtime.targets[0].variables).find(i => i.name === name);
    const isInMemory = name => list(name)._array === null;
    idle(0);
    assert.strictEqual(compiled().length, 1);
    assert.deepStrictEqual(['one', 'two', 'empty'].map(isInMemory), [false, false, false]);
    idle(0);
    assert.strictEqual(Number(isInMemory('one')) + Number(isInMemory('two')), 1);
    idle(0);
    assert.deepStrictEqual(['one', 'two', 'empty'].map(isInMemory), [true, true, false]);
    idle(0);
    assert.strictEqual(requests.size, 0);
    vm.greenFlag();
    vm.runtime._step();
    assert.deepStrictEqual(['one', 'two', 'empty'].map(i => list(i).value), [[1, 2, 3, 4], ['a', 'b', 'c'], ['d']]);
});

test('only if scripts are compiled to WebAssembly', async () => {
    await load(PROJECT, {wasm: false});
    assert.strictEqual(requests.size, 0);
    await load(PROJECT, {wasm: true, enabled: false});
    assert.strictEqual(requests.size, 0);
});

test('options that change later', async () => {
    const {vm, compiled} = await load(PROJECT, {wasm: false});
    vm.setCompilerOptions({wasm: true});
    idle(50);
    assert.strictEqual(compiled().length, 2);
    vm.setCompilerOptions({wasm: false});
    assert.strictEqual(requests.size, 0);
    assert.strictEqual(compiled().length, 0);
});

test('things that are deleted, and other projects', async () => {
    const {vm, blocks, compiled} = await load(PROJECT);
    blocks.deleteBlock(blocks.getScripts().find(id => blocks.getBlock(id).opcode === 'event_whenflagclicked'));
    idle(50);
    assert.deepStrictEqual(compiled(), ['event_whenkeypressed']);

    const other = await load(PROJECT);
    other.vm.deleteSprite(other.vm.runtime.targets[1].id);
    idle(50);
    assert.deepStrictEqual(other.compiled(), []);

    vm.setCompilerOptions({});
    assert.strictEqual(requests.size, 1);
    vm.clear();
    assert.strictEqual(requests.size, 0);
});

test('the project is not changed', async () => {
    const {vm, compiled} = await load([{}, {scripts: [
        [flag(), setVariable('missing', 5)],
        [flag(), block('looks_show')]
    ]}]);
    const errors = [];
    vm.on('COMPILE_ERROR', (...args) => errors.push(args));
    const before = vm.toJSON();
    idle(50);
    assert.strictEqual(vm.toJSON(), before);
    assert.strictEqual(compiled().length, 1);
    assert.deepStrictEqual(errors, []);
    vm.greenFlag();
    vm.runtime._step();
    assert.notStrictEqual(vm.toJSON(), before);
});

test('costumes are drawn in advance until the project starts', async () => {
    for (const options of [{wasm: true}, {wasm: false}, {enabled: false}]) {
        let count = 0;
        const vm = new VirtualMachine();
        vm.setCompilerOptions(options);
        await vm.loadProject(project(PROJECT));
        const {runtime} = vm;
        runtime.renderer = {prepareSkins: () => ({continue: () => ++count < 5})};
        runtime.idleCompiler.start();
        for (let i = 0; i < 10; i++) idle(50);
        assert.strictEqual(count, 5);
        assert.strictEqual(requests.size, 0);

        count = 0;
        runtime.idleCompiler.start();
        idle(50);
        runtime.renderer = null;
        vm.greenFlag();
        for (let i = 0; i < 10; i++) idle(50);
        assert.strictEqual(count, 1);
        assert.strictEqual(requests.size, 0);
        runtime.dispose();
    }
});

test('browsers without requestIdleCallback', async t => {
    delete globalThis.requestIdleCallback;
    t.mock.timers.enable({apis: ['setTimeout']});
    const {compiled} = await load(PROJECT);
    t.mock.timers.tick(100);
    assert.deepStrictEqual(compiled(), []);

    globalThis.requestAnimationFrame = () => {};
    t.after(() => {
        delete globalThis.requestAnimationFrame;
    });
    const {vm, compiled: compiledLater} = await load(PROJECT);
    // It doesn't disturb projects that are already running.
    vm.runtime.threads.push({});
    t.mock.timers.tick(5000);
    assert.deepStrictEqual(compiledLater(), []);
    vm.runtime.threads.length = 0;
    for (let i = 0; i < 10; i++) t.mock.timers.tick(1000);
    assert.deepStrictEqual(compiledLater().sort(), ['event_whenflagclicked', 'event_whenkeypressed']);
    vm.runtime.idleCompiler.start();
    vm.runtime.idleCompiler.stop();
    assert.strictEqual(vm.runtime.idleCompiler.request, null);
});
