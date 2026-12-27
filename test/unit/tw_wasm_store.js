const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');
const Variable = require('../../src/engine/variable');
const Runtime = require('../../src/engine/runtime');
const {Store} = require('../../src/compiler/wasm/store');
const L = require('../../src/compiler/wasm/layout');
const {getStore} = require('../../src/compiler/wasm');
const {
    block, variable, changeVariable, addToList, flag, project
} = require('../fixtures/wasm-compare');

/**
 * @param {any[]} targets See project()
 * @returns {Promise<{vm: any, runtime: any, store: any}>}
 */
const load = async targets => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    await vm.loadProject(project(targets));
    return {vm, runtime: vm.runtime, store: getStore(vm.runtime)};
};

const cloneMyself = () => block('control_create_clone_of', {
    CLONE_OPTION: {...block('control_create_clone_of_menu', {}, {CLONE_OPTION: '_myself_'}), shadow: true}
});
// Waiting requests a redraw, so that this runs once per step
const forever = blocks => block('control_forever', {SUBSTACK: [...blocks, block('control_wait', {DURATION: 0})]});

test('memory does not grow when a project is started again and again', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}}, {
        variables: {local: 'text'},
        lists: {list: [1, 2, 3]},
        scripts: [
            [flag(), cloneMyself(), cloneMyself(), forever([changeVariable('i', 1)])],
            [block('control_start_as_clone'), forever([addToList('list', variable('i')), changeVariable('local', 1)])]
        ]
    }]);
    const start = () => {
        vm.greenFlag();
        for (let i = 0; i < 3; i++) runtime._step();
    };
    for (let i = 0; i < 3; i++) start();
    assert.strictEqual(runtime.targets.length, 4);
    const {top, targets, lists} = store;
    const counts = [top, targets.length, lists.length];
    for (let i = 0; i < 20; i++) start();
    assert.deepStrictEqual([store.top, store.targets.length, store.lists.length], counts);
    assert.strictEqual(store.scripts.filter(i => i).length, runtime.threads.length);
    vm.stopAll();
    runtime._step();
    assert.strictEqual(store.scripts.filter(i => i).length, 0);
    assert.strictEqual(store.targets.filter(i => i).length, 2);
});

test('restarted scripts do not keep their memory', async () => {
    const {runtime, store} = await load([{variables: {i: 0}}, {
        scripts: [[
            block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: 'm'}), forever([changeVariable('i', 1)])
        ]]
    }]);
    for (let i = 0; i < 20; i++) {
        runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: 'm'});
        runtime._step();
    }
    assert.strictEqual(runtime.threads.length, 1);
    assert.ok(store.table.length <= 2);
    assert.ok(store.scripts.filter(i => i).length <= 2);
});

test('loading another project makes new memory', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}}, {scripts: [[flag(), changeVariable('i', 1)]]}]);
    const run = () => {
        vm.greenFlag();
        runtime._step();
        return runtime.getTargetForStage().variables.i.value;
    };
    assert.strictEqual(run(), 1);
    const old = runtime.getTargetForStage().variables.i;
    await vm.loadProject(project([{variables: {i: 5}}, {scripts: [[flag(), changeVariable('i', 1)]]}]));
    assert.strictEqual(run(), 6);
    assert.notStrictEqual(runtime.wasmStore, store);
    assert.strictEqual(old.value, 1);
});

test('project timer', async () => {
    const readTimer = () => block('data_setvariableto', {VALUE: block('sensing_timer')}, {VARIABLE: 'time'});
    const targets = [{variables: {time: 0}}, {
        scripts: [
            [flag(), readTimer()],
            [block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: 'reset'}), block('sensing_resettimer'), readTimer()]
        ]
    }];
    const {vm, runtime} = await load(targets);
    const {clock} = runtime.ioDevices;
    const run = (time, start = () => vm.greenFlag()) => {
        // Replaces runtime.updateCurrentMSecs()
        const {now} = Date;
        Date.now = () => time;
        try {
            runtime.updateCurrentMSecs();
            start();
            runtime._step();
            const {value} = runtime.getTargetForStage().variables.time;
            assert.strictEqual(value, clock.projectTimer());
            return value;
        } finally {
            Date.now = now;
        }
    };
    const readAgain = () => runtime.startHats('event_whenflagclicked');
    assert.strictEqual(run(5000), 0);
    assert.strictEqual(run(6234, readAgain), 1.234);
    clock.pause();
    assert.strictEqual(run(9000, readAgain), 1.234);
    clock._pausedTime += 100;
    assert.strictEqual(run(9500, readAgain), 1.334);
    clock.resume();
    assert.strictEqual(run(9600, readAgain), 1.434);
    assert.strictEqual(run(9700, () => runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: 'reset'})), 0);
    assert.strictEqual(clock._projectTimer.startTime, 9700);
    assert.strictEqual(run(9750, readAgain), 0.05);

    // Another project gets another store
    await vm.loadProject(project(targets));
    assert.strictEqual(run(20000), 0);
    assert.strictEqual(run(20500, readAgain), 0.5);
});

// ---- Without a project ----

const makeTarget = (variables, sprite = {}) => {
    const target = {sprite, variables: {}};
    for (const [id, value] of Object.entries(variables)) {
        const type = Array.isArray(value) ? Variable.LIST_TYPE : Variable.SCALAR_TYPE;
        target.variables[id] = Variable.create(id, id, type, false);
        target.variables[id].value = value;
    }
    return target;
};
const makeStore = () => new Store(new Runtime());
const VALUES = [
    0, -0, 1.5, NaN, Infinity, -Infinity, 2 ** 53, 5e-324, '', 'a', '\xff', '\u0100', 'text', '0', true, false, null, void 0,
    ['array']
];

test('allocator', () => {
    const store = makeStore();
    const sizes = [0, 1, 8, 24, 25, 56, 57, 1000, 65536, 5000000];
    const blocks = [];
    for (let i = 0; i < 200; i++) {
        const size = sizes[i % sizes.length];
        const address = store.alloc(size);
        assert.strictEqual(address % 8, 0);
        assert.ok(store.sizeOf(address) >= size);
        assert.ok(address + store.sizeOf(address) <= store.U8.length);
        store.U8.fill(i, address, address + store.sizeOf(address));
        blocks.push({address, size: store.sizeOf(address), fill: i});
        // Free some of them, so that they get used again
        if (i % 3 === 2) store.free(blocks.splice((i * 7) % blocks.length, 1)[0].address);
    }
    for (const {address, size, fill} of blocks) {
        assert.ok(store.U8.subarray(address, address + size).every(i => i === fill));
    }
    assert.strictEqual(store.U8.buffer, store.memory.buffer);
});

test('memory is made smaller if the browser does not allow the maximum', t => {
    const real = WebAssembly.Memory;
    t.after(() => {
        WebAssembly.Memory = real;
    });
    const attempts = [];
    let limit = 16384;
    WebAssembly.Memory = function (options) {
        attempts.push(options.maximum);
        if (options.maximum > limit) throw new RangeError('could not allocate memory');
        return new real(options);
    };
    assert.ok(makeStore().memory instanceof real);
    assert.deepStrictEqual(attempts, [65536, 32768, 16384]);
    limit = 0;
    assert.throws(makeStore, /could not make memory/);
});

test('values', () => {
    const store = makeStore();
    const address = store.alloc(8);
    for (const value of VALUES) {
        store.write(address, value);
        assert.ok(Object.is(store.read(address), value), String(value));
    }
});

test('variables keep their value and stay the same objects', () => {
    const store = makeStore();
    const target = makeTarget({...Object.fromEntries(VALUES.map((value, i) => [`v${i}`, Array.isArray(value) ? 0 : value])),
        list: VALUES});
    const before = {...target.variables};
    const memory = store.getTarget(target);
    assert.strictEqual(store.getTarget(target), memory);
    VALUES.forEach((value, i) => {
        const variable = target.variables[`v${i}`];
        assert.strictEqual(variable, before[`v${i}`]);
        assert.ok(variable instanceof Variable);
        assert.strictEqual(variable.name, `v${i}`);
        if (!Array.isArray(value)) assert.ok(Object.is(variable.value, value));
        variable.value = i;
        assert.strictEqual(variable.value, i);
        assert.strictEqual(variable.peek(), i);
    });
    const {list} = target.variables;
    assert.deepStrictEqual(list.value, VALUES);
    store.moveListToWasm(list._address);
    assert.strictEqual(list._array, null);
    // null and undefined are the same as nothing in lists
    const expected = VALUES.map(i => i ?? '');
    assert.deepStrictEqual(list.peek(), expected);
    assert.strictEqual(list._array, null);
    list.value.push('new');
    assert.deepStrictEqual(list.value, [...expected, 'new']);
    store.moveListToWasm(list._address);
    list.value = ['other'];
    assert.deepStrictEqual(list.value, ['other']);
});

test('variables of clones', () => {
    const store = makeStore();
    const sprite = {};
    const original = makeTarget({a: 1, list: [1]}, sprite);
    const clone = makeTarget({a: 2, list: [2]}, sprite);
    const one = store.getTarget(original);
    const two = store.getTarget(clone);
    const check = id => {
        // The same code is used for all of them, so everything has to be in the same place.
        const slot = store.addVariable(one, id);
        assert.strictEqual(store.addVariable(two, id), slot);
        assert.strictEqual(original.variables[id]._address, store.addressOf(one, slot));
        assert.strictEqual(clone.variables[id]._address, store.addressOf(two, slot));
    };
    check('a');
    check('list');
    // Variables that are created later. Enough to use a lot of additional memory.
    for (let i = 0; i < 3000; i++) {
        const id = `new${i}`;
        const value = i % 5 === 0 ? [i] : i;
        Object.assign(original.variables, makeTarget({[id]: value}).variables);
        Object.assign(clone.variables, makeTarget({[id]: value}).variables);
        check(id);
    }
    for (const target of [original, clone]) {
        for (let i = 0; i < 3000; i++) {
            assert.deepStrictEqual(target.variables[`new${i}`].value, i % 5 === 0 ? [i] : i);
        }
    }
    const third = store.getTarget(makeTarget({a: 3, list: [3], new7: 'x'}, sprite));
    assert.strictEqual(store.read(store.addressOf(third, store.addVariable(third, 'new7'))), 'x');

    store.removeTarget(clone);
    store.cleanUp();
    assert.strictEqual(clone.variables.a.value, 2);
    clone.variables.a.value = 'free';
    assert.strictEqual(clone.variables.a.value, 'free');
    assert.strictEqual(original.variables.a.value, 1);
});

test('copies of variables', () => {
    const store = makeStore();
    const target = makeTarget({a: 'text', list: [1, 'b']});
    store.getTarget(target);
    store.moveListToWasm(target.variables.list._address);
    for (const [id, value] of [['a', 'text'], ['list', [1, 'b']]]) {
        const original = target.variables[id];
        const copy = Variable.createSibling(original, id, id, original.type, false);
        assert.deepStrictEqual(copy.value, id === 'a' ? 0 : []);
        copy.value = 'something else';
        assert.strictEqual(copy.value, 'something else');
        assert.deepStrictEqual(original.value, value);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(original)), {
            id, name: id, type: original.type, isCloud: false, value
        });
    }
});

test('variables that are replaced', () => {
    const store = makeStore();
    const sprite = {};
    const original = makeTarget({a: 1}, sprite);
    const clone = makeTarget({a: 2}, sprite);
    const one = store.getTarget(original);
    const two = store.getTarget(clone);
    const oldSlot = store.addVariable(one, 'a');
    const read = (memory, slot) => store.read(store.addressOf(memory, slot));

    // Only the original's variable is replaced
    original.variables.a = Variable.create('a', 'a', '', false);
    original.variables.a.value = 'new';
    const slot = store.addVariable(one, 'a');
    assert.notStrictEqual(slot, oldSlot);
    assert.strictEqual(read(one, slot), 'new');
    assert.strictEqual(store.addVariable(two, 'a'), slot);
    assert.strictEqual(read(two, slot), 2);
    clone.variables.a.value = 'changed';
    assert.strictEqual(read(two, slot), 'changed');

    // Deleted, and then there is another one with the same ID but another type
    delete original.variables.a;
    delete clone.variables.a;
    assert.throws(() => store.addVariable(one, 'a'), /does not exist/);
    for (const target of [original, clone]) Object.assign(target.variables, makeTarget({a: ['list']}).variables);
    store.addVariable(one, 'a');
    store.addVariable(two, 'a');
    for (const target of [original, clone]) {
        store.moveListToWasm(target.variables.a._address);
        assert.deepStrictEqual(target.variables.a.value, ['list']);
    }
});

test('garbage collection', () => {
    const store = makeStore();
    const target = makeTarget({text: 'a scalar', list: ['in memory', 5, true], js: ['in an array']});
    store.getTarget(target);
    const {text, list, js} = target.variables;
    store.moveListToWasm(list._address);
    const constant = store.constant('a constant');
    // Paused scripts
    const buffer = store.alloc(64);
    store.U8.fill(0, buffer, buffer + 64);
    store.write(buffer + L.SCRIPT_HEADER + 16, 'paused');
    store.I32[(buffer + L.SCRIPT_USED) >>> 2] = L.SCRIPT_HEADER + 24;
    store.addScript({address: buffer});
    store.write(L.RESULT, 'returned');
    // Variables that were added later
    target.variables.later = Variable.create('later', 'later', '', false);
    for (let i = 0; i < 100; i++) {
        target.variables[`later${i}`] = Variable.create(`later${i}`, `later${i}`, '', false);
        target.variables[`later${i}`].value = `late text ${i}`;
        store.addVariable(store.getTarget(target), `later${i}`);
    }

    for (let round = 0; round < 3; round++) {
        const garbage = [];
        for (let i = 0; i < 1000; i++) garbage.push(store.string(`garbage ${i}`));
        store.flatten(garbage[5]);
        store.parse(garbage[7]);
        const {top} = store;
        const count = store.strings.length;
        store.collect();
        assert.ok(garbage.every(i => store.strings[i] === null));
        assert.strictEqual(store.strings.length, count);
        assert.strictEqual(store.top, top);
        // Handles are used again and don't remember anything about the previous string
        const again = store.string('12');
        assert.ok(again < count);
        const entry = (store.stringTable + (again << L.STRING_SHIFT)) >>> 2;
        assert.strictEqual(store.I32[entry + (L.STRING_LENGTH >>> 2)], 2);
        assert.strictEqual(store.I32[entry + (L.STRING_CHARS >>> 2)], 0);
        assert.strictEqual(store.I32[entry + (L.STRING_BUFFER >>> 2)], 0);
        assert.strictEqual(store.I32[entry + (L.STRING_FLAGS >>> 2)], 0);

        assert.strictEqual(text.value, 'a scalar');
        assert.deepStrictEqual(list.peek(), ['in memory', 5, true]);
        assert.strictEqual(list._array, null);
        assert.deepStrictEqual(js.value, ['in an array']);
        assert.strictEqual(store.getString(constant), 'a constant');
        assert.strictEqual(store.constant('a constant'), constant);
        assert.strictEqual(store.read(buffer + L.SCRIPT_HEADER + 16), 'paused');
        assert.strictEqual(store.read(L.RESULT), 'returned');
        for (let i = 0; i < 100; i++) assert.strictEqual(target.variables[`later${i}`].value, `late text ${i}`);
        for (let i = 10; i < L.SMALL_INTEGERS; i++) {
            assert.strictEqual(store.getString(i + L.HANDLE_INTEGERS), String(i));
        }
    }
});

test('characters are moved and their memory is used again', () => {
    const store = makeStore();
    const COUNT = 10000;
    const target = makeTarget({list: Array.from({length: COUNT}, (_, i) => `this is item ${i}`)});
    store.getTarget(target);
    const {list} = target.variables;
    store.moveListToWasm(list._address);
    const data = store.U32[(list._address + L.LIST_DATA) >>> 2];
    // Strings that are only in memory
    const onlyInMemory = () => {
        for (let i = 0; i < list.peek().length; i++) {
            const handle = store.U32[(data + (i * 8)) >>> 2];
            const entry = (store.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
            if (store.U32[entry + (L.STRING_CHARS >>> 2)] === 0) store.flatten(handle);
            store.strings[handle] = null;
        }
    };
    onlyInMemory();
    const used = store.text.bytesUsed;
    for (let i = 0; i < COUNT; i++) if (i % 20 !== 0) store.write(data + (i * 8), i);
    store.collect();
    assert.ok(store.text.bytesUsed < used / 4, `${store.text.bytesUsed} of ${used}`);
    onlyInMemory();
    list.peek().forEach((value, i) => assert.strictEqual(value, i % 20 === 0 ? `this is item ${i}` : i));

    const {top} = store;
    for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 5000; i++) store.flatten(store.string(`something else ${i}`));
        store.collect();
    }
    assert.ok(store.top - top < 1000000);
});

test('fixed addresses are only used for one thing', () => {
    const names = [
        'FREE_RANGE', 'BUDGET', 'SP', 'SP_LIMIT', 'STRING_TABLE', 'FREE_HANDLE', 'TEXT_TOP', 'RESULT', 'NOW', 'WAKE_AT',
        'TEXT_END', 'FREE_HANDLES_END', 'ARGS', 'MOUSE_X', 'MOUSE_Y', 'MOUSE_DOWN', 'RANDOM_LEFT', 'BRANCH_IS_LOOP',
        'CURRENT', 'EVENT', 'REDRAW', 'PASSES', 'PASS_INDEX', 'PASS_STATUS', 'PENDING', 'DIRTY_TARGETS', 'PEN_NEXT',
        'PEN_LIMIT', 'INTERPOLATION', 'PEN_QUALITY', 'PEN_SIZE_MIN', 'PEN_SIZE_MAX', 'STAGE_RIGHT', 'STAGE_TOP',
        'HIGH_QUALITY', 'HSV', 'TIMER_START', 'TIMER_PAUSED', 'TOUCHING_TARGET', 'TOUCHING_NUMBERS', 'RANDOM_NUMBERS', 'SIN_TABLE', 'POWER_TABLE'
    ];
    const addresses = names.map(name => L[name]);
    assert.ok(addresses.every(i => Number.isInteger(i) && i > 0 && i < L.HEAP));
    assert.strictEqual(new Set(addresses).size, names.length);
});
