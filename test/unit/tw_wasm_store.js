const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');
const Variable = require('../../src/engine/variable');
const Runtime = require('../../src/engine/runtime');
const {Store} = require('../../src/compiler/wasm/store');
const L = require('../../src/compiler/wasm/layout');
const {createMarker} = require('../../src/compiler/wasm/mark');
const {getStore} = require('../../src/compiler/wasm');
const {
    block, variable, changeVariable, addToList, define, call, flag, project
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
    const {targets, lists} = store;
    const {top} = store.allocator;
    const counts = [top, targets.length, lists.length];
    for (let i = 0; i < 20; i++) start();
    assert.deepStrictEqual([store.allocator.top, store.targets.length, store.lists.length], counts);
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

/** Checks that every part of the memory belongs to exactly one thing. */
const checkAllocator = (store, blocks) => {
    const {allocator} = store;
    const ranges = [];
    for (const address of blocks) ranges.push([address - 8, address + store.sizeOf(address), 'block']);
    for (let i = 0; i < allocator.regions.length; i += 2) {
        ranges.push([allocator.regions[i], allocator.regions[i + 1], 'free region']);
    }
    for (const list of allocator.freeBlocks) {
        for (const address of list) ranges.push([address - 8, address + store.sizeOf(address), 'free block']);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    ranges.push([allocator.top, allocator.top, 'free region']);
    for (let i = 1; i < ranges.length; i++) {
        assert.ok(ranges[i - 1][0] < ranges[i - 1][1]);
        assert.ok(ranges[i - 1][1] <= ranges[i][0], `${ranges[i - 1]} overlaps ${ranges[i]}`);
        if (ranges[i - 1][2] === 'free region' && ranges[i][2] === 'free region') {
            assert.ok(ranges[i - 1][1] < ranges[i][0], 'free regions next to each other');
        }
    }
    assert.ok(allocator.top <= store.memory.buffer.byteLength);
};

test('allocator with random sizes', () => {
    const store = makeStore();
    let seed = 1;
    const random = max => {
        seed = Math.imul(seed, 1103515245) + 12345;
        return (seed >>> 8) % max;
    };
    // The blocks that the store itself uses
    const own = [store.stringTable];
    const blocks = [];
    const fill = block => store.U8.fill(block.fill, block.address, block.address + block.size);
    const check = ({address, size, fill: expected}) => {
        for (let i = address; i < address + size; i += i < address + size - 5000 ? 997 : 1) {
            assert.strictEqual(store.U8[i], expected);
        }
    };
    for (let i = 0; i < 20000; i++) {
        const action = random(10);
        if (action < 5 || blocks.length === 0) {
            const size = random(10) === 0 ? random(300000) : random(random(5) === 0 ? 20000 : 300);
            const address = store.alloc(size);
            assert.strictEqual(address % 8, 0);
            assert.ok(store.sizeOf(address) >= size);
            const block = {address, size: store.sizeOf(address), fill: i % 251};
            fill(block);
            blocks.push(block);
        } else {
            const index = random(blocks.length);
            const block = blocks[index];
            check(block);
            if (action < 8) {
                store.free(block.address);
                blocks.splice(index, 1);
            } else if (action === 8) {
                const wanted = block.size + random(50000);
                if (store.allocator.extend(block.address, wanted)) {
                    assert.ok(store.sizeOf(block.address) >= wanted);
                    block.size = store.sizeOf(block.address);
                    fill(block);
                } else {
                    assert.strictEqual(store.sizeOf(block.address), block.size);
                }
            } else if (block.size > 5000) {
                const wanted = random(block.size);
                store.allocator.shrink(block.address, wanted);
                block.size = store.sizeOf(block.address);
                assert.ok(block.size >= wanted);
            }
        }
        if (i % 1000 === 0) checkAllocator(store, own.concat(blocks.map(block => block.address)));
    }
    blocks.forEach(check);
    for (const {address} of blocks) store.free(address);
    checkAllocator(store, own);
    const size = store.memory.buffer.byteLength;
    store.free(store.alloc(size - store.allocator.top - 8));
    assert.strictEqual(store.memory.buffer.byteLength, size);
});

test('allocator uses memory of freed blocks again', () => {
    const store = makeStore();
    const sizes = [];
    for (let i = 0; i < 100; i++) {
        const blocks = [];
        // Sizes that are different every time
        for (let j = 0; j < 20; j++) blocks.push(store.alloc((100000 * (j + 1)) + (i * 5000)));
        sizes.push(store.memory.buffer.byteLength);
        blocks.forEach(address => store.free(address));
    }
    // 31 MB are used at the end
    assert.ok(sizes[99] < 40000000, `${sizes[99]}`);
});

test('large lists', () => {
    const store = makeStore();
    const address = store.alloc(L.LIST_SIZE * 3);
    const lists = [0, 1, 2].map(i => {
        const variable = new Variable(`id${i}`, `list ${i}`, Variable.LIST_TYPE, false);
        store.attachVariable(variable, address + (i * L.LIST_SIZE));
        return variable;
    });
    const push = (list, value) => {
        const header = list._address >>> 2;
        const length = store.I32[header + (L.LIST_LENGTH >>> 2)];
        if (length === store.I32[header + (L.LIST_CAPACITY >>> 2)]) store.growList(list._address);
        store.F64[(store.U32[header + (L.LIST_DATA >>> 2)] >>> 3) + length] = value;
        store.I32[header + (L.LIST_LENGTH >>> 2)]++;
    };

    // Two lists that grow at the same time are in each other's way.
    const LENGTH = 1500000;
    for (let i = 0; i < LENGTH; i++) {
        push(lists[0], i);
        push(lists[1], -i);
    }
    let size = store.memory.buffer.byteLength;
    assert.ok(size < LENGTH * 8 * 2 * 1.8, `${size}`);

    // "delete all" keeps the space until something else needs it.
    store.I32[(lists[1]._address + L.LIST_LENGTH) >>> 2] = 0;
    for (let i = 0; i < LENGTH; i++) push(lists[2], i / 2);
    assert.ok(store.memory.buffer.byteLength <= size * 1.25, `${store.memory.buffer.byteLength}`);
    push(lists[1], 5);

    assert.ok(lists[0].peek().every((value, i) => value === i));
    assert.ok(lists[2].peek().every((value, i) => value === i / 2));
    assert.deepStrictEqual(lists[1].peek(), [5]);
    assert.strictEqual(lists[0].value.length, LENGTH);
    store.moveListToJS(lists[0]);

    // Moving it back needs no additional memory.
    size = store.memory.buffer.byteLength;
    store.moveListToWasm(lists[0]._address);
    assert.strictEqual(store.memory.buffer.byteLength, size);
    assert.strictEqual(lists[0].peek()[LENGTH - 1], LENGTH - 1);
});

test('the same strings in a list share their memory', () => {
    const store = makeStore();
    const variable = new Variable('id', 'list', Variable.LIST_TYPE, false);
    const address = store.alloc(L.LIST_SIZE);
    store.attachVariable(variable, address);
    const items = [];
    for (let i = 0; i < 100000; i++) items.push(`text ${i % 10}`, i, i % 2 === 0, '', void 0);
    variable.value = items;
    const strings = store.strings.length;
    store.moveListToWasm(address);
    // Handles are made in groups
    assert.ok(store.strings.length <= strings + 4096);
    assert.deepStrictEqual(variable.peek(), items.map(i => i ?? ''));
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

test('variables of clones are copied in memory', async () => {
    const {runtime, store} = await load([{}, {
        name: 'Sprite', variables: {a: 'text', b: 1.5, 10: 'number as ID'}, lists: {list: [1, 'b', 3], empty: []},
        scripts: [[flag(), changeVariable('b', 1), addToList('list', variable('a'))]]
    }]);
    const target = runtime.targets.find(i => !i.isStage);
    const values = i => Object.fromEntries(Object.keys(i.variables).map(id => [id, i.variables[id].value]));
    const {address} = store.getTarget(target);
    const lists = Object.values(target.variables).filter(i => i.type === Variable.LIST_TYPE);
    assert.strictEqual(lists.length, 2);
    for (const inWasm of [false, true]) {
        for (const list of lists) if (inWasm && list._array !== null) store.moveListToWasm(list._address);
        const clone = target.makeClone();
        assert.notStrictEqual(clone._copiedVariables, null);
        assert.notStrictEqual(store.getTarget(clone).address, address);
        const cloneOfClone = clone.makeClone();
        assert.notStrictEqual(cloneOfClone._copiedVariables, null);
        // Garbage collection has to find what is only in there
        const [text] = Object.values(target.variables).filter(i => i.value === 'text');
        text.value = 'something else';
        store.collect();
        text.value = 'text';
        assert.deepStrictEqual(values(clone), values(target));
        assert.deepStrictEqual(Object.keys(clone.variables), Object.keys(target.variables));
        assert.strictEqual(clone._copiedVariables, null);
        for (const id of Object.keys(target.variables)) {
            assert.notStrictEqual(clone.variables[id], target.variables[id]);
            assert.strictEqual(clone.variables[id], clone.variables[id]);
            assert.strictEqual(clone.variables[id].id, id);
            assert.strictEqual(clone.variables[id].name, target.variables[id].name);
        }
        clone.variables[lists[0].id].value.push('new');
        assert.deepStrictEqual(values(cloneOfClone), values(target));

        // A new variable
        target.createVariable(`new ${inWasm}`, `new ${inWasm}`, Variable.SCALAR_TYPE);
        assert.strictEqual(Object.keys(target.makeClone().variables).length, Object.keys(target.variables).length);
        const later = clone.makeClone();
        assert.deepStrictEqual(Object.keys(later.variables), Object.keys(clone.variables));
        store.addVariable(store.getTarget(target), `new ${inWasm}`);

        const removed = target.makeClone();
        removed.dispose();
        store.removeTarget(removed);
        store.cleanUp();
        assert.strictEqual(Object.keys(removed.variables).length, Object.keys(target.variables).length);
    }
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

test('looking at lists again and again', async () => {
    const {vm, runtime} = await load([{variables: {i: 0}, lists: {l: ['a', 1, 'b']}}, {scripts: [[
        flag(),
        addToList('l', 'at the end'),
        block('control_wait', {DURATION: 0}),
        block('data_replaceitemoflist', {INDEX: 2, ITEM: 'new'}, {LIST: 'l'}),
        block('control_wait', {DURATION: 0}),
        block('data_deleteoflist', {INDEX: 1}, {LIST: 'l'}),
        addToList('l', 'x'),
        block('control_wait', {DURATION: 0}),
        block('data_deletealloflist', {}, {LIST: 'l'}),
        addToList('l', 5)
    ]]}]);
    const list = runtime.getTargetForStage().variables.l;
    vm.greenFlag();
    const seen = [];
    let view = null;
    for (let i = 0; i < 12; i++) {
        runtime.currentMSecs += 100;
        runtime._step();
        if (list._array !== null) continue;
        const items = list.peek();
        assert.ok(view === null || view === items);
        view = items;
        assert.strictEqual(list.peek(), items);
        const text = JSON.stringify(items);
        if (seen[seen.length - 1] !== text) seen.push(text);
    }
    assert.deepStrictEqual(seen, [
        '["a",1,"b","at the end"]', '["a","new","b","at the end"]', '["new","b","at the end","x"]', '[5]'
    ]);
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

    // Only the original's variable is replaced. The clone's variable has to stay where paused scripts expect it.
    const old = original.variables.a;
    original.variables.a = Variable.create('a', 'a', '', false);
    original.variables.a.value = 'new';
    const slot = store.addVariable(one, 'a');
    assert.strictEqual(slot, oldSlot);
    assert.strictEqual(read(one, slot), 'new');
    assert.strictEqual(old.value, 1);
    old.value = 'old';
    assert.strictEqual(original.variables.a.value, 'new');
    assert.strictEqual(store.addVariable(two, 'a'), slot);
    assert.strictEqual(read(two, slot), 2);
    clone.variables.a.value = 'changed';
    assert.strictEqual(read(two, slot), 'changed');

    // Running scripts could be using it
    original.variables.a = Variable.create('a', 'a', '', false);
    store.depth = 1;
    assert.throws(() => store.addVariable(one, 'a'), /was replaced for only/);
    store.depth = 0;
    assert.strictEqual(store.addVariable(one, 'a'), slot);

    // Now everybody has a new one
    for (const target of [original, clone]) target.variables.a = Variable.create('a', 'a', '', false);
    const newSlot = store.addVariable(one, 'a');
    assert.notStrictEqual(newSlot, slot);
    assert.strictEqual(store.addVariable(two, 'a'), newSlot);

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
        const {top} = store.allocator;
        const count = store.strings.length;
        store.collect();
        assert.ok(garbage.every(i => store.strings[i] === null));
        assert.strictEqual(store.strings.length, count);
        assert.strictEqual(store.allocator.top, top);
        // Handles are used again and don't remember anything about the previous string
        const again = store.string('12');
        assert.ok(again < count);
        const entry = (store.stringTable + (again << L.STRING_SHIFT)) >>> 2;
        assert.strictEqual(store.I32[entry + (L.STRING_LENGTH >>> 2)], 2);
        assert.strictEqual(store.I32[entry + (L.STRING_CHARS >>> 2)], 0);
        assert.strictEqual(store.I32[entry + (L.STRING_BUFFER >>> 2)], 0);
        assert.strictEqual(store.I32[entry + (L.STRING_FLAGS >>> 2)], L.STRING_IN_JS);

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

test('finding strings in memory', () => {
    const store = makeStore();
    const mark = createMarker(store.memory);
    const COUNT = 1000;
    const marks = store.alloc(COUNT);
    const values = store.alloc(100 * 8);
    let seed = 5;
    const random = max => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % max;
    };
    for (let round = 0; round < 3000; round++) {
        const length = random(50);
        const chance = [0, 1, 5, 100][round % 4];
        const expected = new Set();
        for (let i = 0; i < 100; i++) {
            const address = values + (i * 8);
            store.F64[address >>> 3] = [0, 1.5, Infinity, -Infinity, NaN, -1e300][random(round % 3 === 0 ? 2 : 6)];
            if (random(100) < chance || i >= length) {
                const tag = [L.TAG_STRING, L.TAG_OBJECT, L.TAG_BOOLEAN][random(3)];
                const handle = random(COUNT + 10);
                store.U32[address >>> 2] = handle;
                store.U32[(address + 4) >>> 2] = tag;
                if (tag !== L.TAG_BOOLEAN && handle < COUNT && i < length) expected.add(handle);
            }
        }
        store.U8.fill(0, marks, marks + COUNT);
        mark(values, values + (length * 8), marks, COUNT);
        const found = [];
        for (let i = 0; i < COUNT; i++) if (store.U8[marks + i] === 1) found.push(i);
        assert.deepStrictEqual(found, [...expected].sort((a, b) => a - b));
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
        for (let i = 0; i < store.readList(list._address).length; i++) {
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
    store.readList(list._address).forEach((value, i) => assert.strictEqual(value, i % 20 === 0 ? `this is item ${i}` : i));

    const {top} = store.allocator;
    for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 5000; i++) store.flatten(store.string(`something else ${i}`));
        store.collect();
    }
    assert.ok(store.allocator.top - top < 1000000);
});

test('fixed addresses are only used for one thing', () => {
    const names = [
        'FREE_RANGE', 'SP', 'SP_LIMIT', 'STRING_TABLE', 'FREE_HANDLE', 'TEXT_TOP', 'RESULT', 'NOW', 'WAKE_AT',
        'TEXT_END', 'FREE_HANDLES_END', 'ARGS', 'MOUSE_X', 'MOUSE_Y', 'MOUSE_DOWN', 'RANDOM_LEFT', 'BRANCH_IS_LOOP',
        'CURRENT', 'EVENT', 'REDRAW', 'PASSES', 'PASS_INDEX', 'PASS_STATUS', 'PENDING', 'DIRTY_TARGETS', 'PEN_NEXT',
        'PEN_LIMIT', 'INTERPOLATION', 'PEN_QUALITY', 'PEN_SIZE_MIN', 'PEN_SIZE_MAX', 'STAGE_RIGHT', 'STAGE_TOP',
        'HIGH_QUALITY', 'HSV', 'TIMER_START', 'TIMER_PAUSED', 'TOUCHING_TARGET', 'TOUCHING_NUMBERS',
        'TOUCHING_LAYERS', 'TOUCHING_LAYERS_END', 'TOUCHING_BACKGROUND', 'RANDOM_NUMBERS', 'TRIG_NUMBERS', 'POWER_TABLE',
        'KNOWN_NUMBERS'
    ];
    const addresses = names.map(name => L[name]);
    assert.ok(addresses.every(i => Number.isInteger(i) && i > 0 && i < L.HEAP));
    assert.strictEqual(new Set(addresses).size, names.length);
});

test('garbage collection remembers what is in long lists that do not change', () => {
    const store = makeStore();
    const words = prefix => Array.from({length: 3000}, (_, i) => `${prefix} ${i}`);
    const target = makeTarget({one: words('one'), two: words('two'), short: ['short']});
    store.getTarget(target);
    const {one, two, short} = target.variables;
    const header = list => list._address >>> 2;
    const check = () => {
        for (let i = 0; i < 500; i++) store.string(`garbage ${Math.random()}`);
        store.collect();
        for (const list of [one, two, short]) assert.deepStrictEqual(store.readList(list._address), list.expected);
    };
    for (const list of [one, two, short]) {
        list.expected = list.value.slice();
        store.moveListToWasm(list._address);
    }
    check();
    assert.strictEqual(store.marker.stableLists.size, 0);
    check();
    assert.strictEqual(store.marker.stableLists.size, 2);
    check();

    // Same as code from noteListItem()
    const change = (list, index, value) => {
        store.write(store.U32[header(list) + (L.LIST_DATA >>> 2)] + (index * 8), value);
        store.I32[header(list) + (L.LIST_CHANGED >>> 2)] = 1;
        list.expected[index] = value;
    };
    const oldHandle = store.U32[(store.U32[header(one) + (L.LIST_DATA >>> 2)] + 40) >>> 2];
    change(one, 5, 'new text');
    check();
    assert.strictEqual(store.marker.stableLists.size, 1);
    assert.strictEqual(store.strings[oldHandle], null);
    check();
    // It has to stay the same for longer this time
    assert.strictEqual(store.marker.stableLists.size, 1);
    check();
    assert.strictEqual(store.marker.stableLists.size, 2);
    // The list is replaced, and there are more handles than before
    two.value = two.expected = words('something else').concat(words('more'));
    store.moveListToWasm(two._address);
    two.expected = two.expected.slice();
    for (let i = 0; i < 4; i++) check();
    assert.strictEqual(store.marker.stableLists.size, 2);
});

test('memory of deleted sprites is used again', async () => {
    const list = Array.from({length: 1000}, (_, i) => i);
    const {vm, runtime, store} = await load([{variables: {result: 0}}, {
        name: 'A',
        variables: {local: 'text'},
        lists: {list},
        scripts: [[flag(), addToList('list', variable('local'))]]
    }, {
        name: 'B',
        scripts: [[flag(), block('data_setvariableto', {
            VALUE: block('sensing_of', {
                OBJECT: {...block('sensing_of_object_menu', {}, {OBJECT: 'A'}), shadow: true}
            }, {PROPERTY: 'local'})
        }, {VARIABLE: 'result'})]]
    }]);
    const run = () => {
        vm.greenFlag();
        runtime._step();
    };
    run();
    const {result} = runtime.getTargetForStage().variables;
    assert.strictEqual(result.value, 'text');
    const lists = store.lists.filter(i => i).length;
    const spriteA = runtime.getSpriteTargetByName('A');
    const listVariable = spriteA.variables.list;
    vm.deleteSprite(spriteA.id);
    runtime._step();
    store.collect();
    assert.strictEqual(store.lists.filter(i => i).length, lists - 1);
    assert.strictEqual(listVariable._address, 0);
    // The next time the script starts, the sprite doesn't exist.
    run();
    assert.strictEqual(result.value, 0);

    // Nobody needs this one
    const count = store.targets.filter(i => i).length;
    vm.deleteSprite(runtime.getSpriteTargetByName('B').id);
    runtime._step();
    assert.strictEqual(store.targets.filter(i => i).length, count - 1);
});

test('collecting garbage when the memory is full', async () => {
    const {store, runtime} = await load([{variables: {i: 0}, lists: {list: []}}, {}]);
    const stage = runtime.getTargetForStage();
    const {list} = stage.variables;
    store.addVariable(store.getTarget(stage), 'list');
    list.value = ['first text', 'second text'];
    store.moveListToWasm(list._address);
    store.string('garbage');
    const {alloc} = store;
    store.alloc = () => {
        throw new RangeError('full');
    };
    store.collect();
    store.alloc = alloc;
    assert.deepStrictEqual([...list.value], ['first text', 'second text']);
    assert.ok(!store.strings.includes('garbage'));
});

test('scripts stop in time if they start to do more', async () => {
    const {vm, runtime} = await load([{variables: {phase: 0, i: 0, work: 0}}, {
        scripts: [[flag(), block('control_forever', {SUBSTACK: [
            changeVariable('i', 1),
            block('control_if', {
                CONDITION: block('operator_equals', {OPERAND1: variable('phase'), OPERAND2: 1}),
                SUBSTACK: [changeVariable('work', 1)]
            })
        ]})]]
    }]);
    const {scheduler} = runtime.wasmStore;
    vm.greenFlag();
    runtime._step();
    let time = 0;
    let checks = 0;
    const {now} = performance;
    performance.now = () => {
        checks++;
        // Each pass takes 1 ms
        return time++;
    };
    try {
        const passes = runtime.wasmStore.scheduler.run(runtime.threads, Infinity, true) && scheduler.passes;
        assert.ok(passes <= 4, `${passes}`);
        assert.ok(checks >= 2);
    } finally {
        performance.now = now;
    }
});

test('lists that are replaced', () => {
    const store = makeStore();
    const sprite = {};
    const original = makeTarget({list: [1, 'a']}, sprite);
    const clone = makeTarget({list: [2, 'b']}, sprite);
    const one = store.getTarget(original);
    const two = store.getTarget(clone);
    const slot = store.addVariable(one, 'list');
    for (const memory of [one, two]) store.moveListToWasm(store.addressOf(memory, slot));

    const old = original.variables.list;
    original.variables.list = Variable.create('list', 'list', 'list', false);
    original.variables.list.value = ['new'];
    assert.strictEqual(store.addVariable(one, 'list'), slot);
    assert.deepStrictEqual(old.value, [1, 'a']);
    // What a paused script of the clone does
    const address = store.addressOf(two, slot);
    if (store.I32[(address + L.LIST_IN_JS) >>> 2] !== 0) store.moveListToWasm(address);
    assert.strictEqual(store.lists[store.I32[(address + L.LIST_OWNER) >>> 2]], clone.variables.list);
    assert.deepStrictEqual(clone.variables.list.value, [2, 'b']);
    store.moveListToWasm(store.addressOf(one, slot));
    assert.deepStrictEqual(original.variables.list.peek(), ['new']);
});

/**
 * @param {any[]} items
 * @returns {{store: Store, list: any, set: (index: number, value: number) => void, isNumber: (index: number) => boolean}}
 */
const makeTextList = items => {
    const store = makeStore();
    const list = new Variable('id', 'list', Variable.LIST_TYPE, false);
    store.attachVariable(list, store.alloc(L.LIST_SIZE));
    list.value = items;
    store.moveListToWasm(list._address);
    const start = () => store.U32[(list._address + L.LIST_DATA) >>> 2] >>> 3;
    return {
        store,
        list,
        // What scripts do
        set: (index, value) => {
            store.F64[start() + index] = value;
            store.I32[(list._address + L.LIST_SEARCHES) >>> 2] = 0;
        },
        isNumber: index => !Number.isNaN(store.F64[start() + index])
    };
};

test('text of numbers in lists', () => {
    const items = ['0.500', '007', 'a', '0.500', '0.5', 7, '0.0', ' 5', '-0', '1e400', ''];
    const {store, list, set, isNumber} = makeTextList(items.slice());
    assert.deepStrictEqual(items.map((_, i) => isNumber(i)), [
        true, true, false, true, true, true, true, true, false, false, false
    ]);
    assert.deepStrictEqual(list.peek(), items);
    set(0, 7);
    set(6, -0);
    store.growList(list._address);
    store.I32[(list._address + L.LIST_LENGTH) >>> 2]++;
    set(items.length, 0.5);
    const expected = [7, '007', 'a', '0.500', '0.5', 7, -0, ' 5', '-0', '1e400', '', 0.5];
    assert.deepStrictEqual(list.peek(), expected);
    assert.deepStrictEqual(list.value, expected);
    store.moveListToWasm(list._address);
    assert.deepStrictEqual(list.peek(), expected);
});

test('calculated numbers do not get text that was not stored as a number', () => {
    const items = ['', ' ', 'last', 'Infinity', '-0', '0', '1.0'];
    const {list, set} = makeTextList(items);
    const numbers = [0, 0, NaN, Infinity, -0, 5, 1.5];
    numbers.forEach((number, i) => set(i, number));
    assert.deepStrictEqual(list.peek(), numbers);
});

test('only lists with text of numbers keep the original', () => {
    for (const items of [[1, 2, 3], ['a', 1, '', true, '-0']]) assert.strictEqual(makeTextList(items).list._original, null);
    const array = [1, '2', 'a', 4, 'b'];
    const {store, list} = makeTextList(array);
    assert.deepStrictEqual(list._original, [1, '2']);
    // An extension still has this array
    array[1] = '2.0';
    assert.deepStrictEqual(list.peek(), [1, '2', 'a', 4, 'b']);
    store.moveListToJS(list);
    assert.strictEqual(list._original, null);
});

test('monitors see the text of items that were added', () => {
    const {store, list} = makeTextList(['1.0', '2.0', '3.0']);
    const header = list._address >>> 2;
    // "delete last"
    store.I32[header + (L.LIST_LENGTH >>> 2)] = 2;
    store.I32[header + (L.LIST_SEARCHES >>> 2)] = 0;
    const view = list.peek();
    assert.deepStrictEqual(view, ['1.0', '2.0']);
    store.F64[(store.U32[header + (L.LIST_DATA >>> 2)] >>> 3) + 2] = 8;
    store.I32[header + (L.LIST_LENGTH >>> 2)] = 3;
    assert.strictEqual(list.peek(), view);
    assert.deepStrictEqual(view, ['1.0', '2.0', 8]);
});

test('saved lists have the right text', async () => {
    const {vm, runtime} = await load([{lists: {scores: ['007', '1.0', '2.50', 'x']}}, {
        lists: {own: ['0.500', '007', 'a']},
        scripts: [
            [
                flag(),
                addToList('scores', block('operator_add', {NUM1: 3, NUM2: 4})),
                addToList('scores', block('operator_multiply', {NUM1: 1, NUM2: 2.5})),
                block('data_replaceitemoflist', {INDEX: 1, ITEM: block('operator_add', {NUM1: 1, NUM2: 1.5})}, {LIST: 'scores'}),
                block('data_replaceitemoflist', {INDEX: 3, ITEM: 'b'}, {LIST: 'own'}),
                cloneMyself()
            ],
            [block('control_start_as_clone'), addToList('own', 7)]
        ]
    }]);
    vm.greenFlag();
    for (let i = 0; i < 3; i++) runtime._step();
    const [stage, sprite] = JSON.parse(vm.toJSON()).targets;
    assert.deepStrictEqual(stage.lists.scores[1], [2.5, '1.0', '2.50', 'x', 7, 2.5]);
    assert.deepStrictEqual(sprite.lists.own[1], ['0.500', '007', 'b']);
    const clone = runtime.targets.find(target => !target.isOriginal);
    assert.deepStrictEqual(clone.variables.own.value, ['0.500', '007', 'b', 7]);
});

test('clones keep the names of variables that are renamed later', async () => {
    const {vm, runtime} = await load([{variables: {i: 0}}, {
        variables: {local: 0}, lists: {list: []}, scripts: [[flag(), cloneMyself()]]
    }]);
    const sprite = runtime.targets[1];
    const names = target => Object.values(target.variables).map(({name}) => name);
    const start = () => {
        vm.greenFlag();
        for (let i = 0; i < 2; i++) runtime._step();
    };
    start();
    sprite.renameVariable('local', 'new');
    sprite.renameVariable('list', 'new list');
    assert.deepStrictEqual(runtime.targets.slice(1).map(names), [['new', 'new list'], ['local', 'list']]);
    start();
    sprite.renameVariable('local', 'newer');
    assert.deepStrictEqual(runtime.targets.slice(1).map(names), [['newer', 'new list'], ['new', 'new list']]);
});

test('garbage of extension blocks is collected in loops without screen refresh', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}, lists: {list: []}}, {
        scripts: [define('loop', [], [block('control_repeat', {TIMES: 300, SUBSTACK: [
            changeVariable('i', 1),
            call('replace all'),
            block('data_replaceitemoflist', {INDEX: 1, ITEM: variable('i')}, {LIST: 'list'})
        ]})], {warp: true}), [flag(), call('loop')]]
    }]);
    let calls = 0;
    vm.addAddonBlock({procedureCode: 'replace all', arguments: [], callback: () => {
        calls++;
        const {list} = runtime.getTargetForStage().variables;
        if (calls > 1) assert.deepStrictEqual(list.value.slice(0, 2), [calls - 1, `${calls - 1} 1`]);
        list.value = Array.from({length: 2000}, (_, i) => `${calls} ${i}`);
    }});
    vm.greenFlag();
    runtime._step();
    assert.strictEqual(calls, 300);
    assert.strictEqual(runtime.getTargetForStage().variables.list.value[1999], '300 1999');
    // Without collecting, there would be 600000
    assert.ok(store.strings.length < 100000, `${store.strings.length}`);
});

test('projects that need too much memory run as JavaScript', async t => {
    const targets = [{variables: {i: 0}, lists: {numbers: Array.from({length: 1000}, (_, i) => i), text: ['a', 'b']}}, {
        scripts: [[flag(), changeVariable('i', block('data_itemoflist', {INDEX: 7}, {LIST: 'numbers'})), addToList('text', 'c')]]
    }];
    const {vm, runtime, store} = await load(targets);
    store.maximumSize = 10000;
    assert.ok(!store.hasSpaceFor(runtime.targets));
    store.maximumSize = 11000;
    assert.ok(store.hasSpaceFor(runtime.targets));

    // The browser only allows small memories.
    t.mock.method(Store.prototype, 'hasSpaceFor', () => false);
    const run = () => {
        vm.greenFlag();
        runtime._step();
        const {i, text} = runtime.getTargetForStage().variables;
        return [i.value, text.value.length, runtime.wasmStore !== null];
    };
    await vm.loadProject(project(targets));
    assert.deepStrictEqual(run(), [6, 3, false]);
    assert.deepStrictEqual(run(), [12, 4, false]);
    // This is only about that project.
    t.mock.restoreAll();
    await vm.loadProject(project(targets));
    assert.deepStrictEqual(run(), [6, 3, true]);
});

test('a project is JavaScript after it needed too much memory', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0, ticks: 0}, lists: {list: ['1.0']}}, {
        scripts: [define('grow', [], [block('control_repeat', {TIMES: 600000, SUBSTACK: [addToList('list', variable('i'))]})], {
            warp: true
        }), [flag(), changeVariable('i', 1), call('grow')], [flag(), forever([changeVariable('ticks', 1)])]]
    }]);
    vm.greenFlag();
    store.allocator.reserve = () => false;
    // Only the script that needs the memory stops. Before the fix, it started again in every frame.
    for (let k = 0; k < 4; k++) runtime._step();
    const {i, ticks, list} = runtime.getTargetForStage().variables;
    assert.ok(ticks.value >= 3);
    assert.strictEqual(i.value, 1);
    assert.strictEqual(runtime.threads.length, 1);
    const length = list.peek().length;
    assert.ok(length > 1 && length < 600001);
    vm.greenFlag();
    runtime._step();
    assert.strictEqual(i.value, 2);
    assert.strictEqual(list.value.length, length + 600000);
    assert.strictEqual(list.value[0], '1.0');
    const scripts = [...runtime.targets[1].blocks._cache.compiledScripts.values()];
    assert.ok(scripts.length === 2 && scripts.every(script => !script.isWasm));
});

test('scripts of clones that need too much memory stop one by one', async () => {
    const {vm, runtime, store} = await load([{variables: {ticks: 0}, lists: {list: []}}, {
        scripts: [
            [flag(), block('control_repeat', {TIMES: 5, SUBSTACK: [cloneMyself()]}), forever([changeVariable('ticks', 1)])],
            define('grow', [], [block('control_repeat', {TIMES: 20000, SUBSTACK: [addToList('list', 1)]})], {warp: true}),
            [block('control_start_as_clone'), forever([call('grow')])]
        ]
    }]);
    vm.greenFlag();
    for (let k = 0; k < 3; k++) runtime._step();
    store.allocator.reserve = () => false;
    for (let k = 0; k < 400 && runtime.threads.length > 1; k++) runtime._step();
    assert.strictEqual(runtime.threads.length, 1);
    assert.strictEqual(runtime.targets.length, 7);
    assert.ok(store.isFull);
    const {ticks} = runtime.getTargetForStage().variables;
    const before = ticks.value;
    for (let k = 0; k < 5; k++) runtime._step();
    assert.strictEqual(ticks.value, before + 5);
});

test('other errors are not hidden when the memory is full', async () => {
    const {vm, runtime, store} = await load([{variables: {i: 0}}, {scripts: [[flag(), changeVariable('i', 1)]]}]);
    vm.greenFlag();
    store.isFull = true;
    runtime.sequencer.stepThreads = () => {
        throw new RangeError('something else');
    };
    assert.throws(() => runtime._step(), /something else/);
});
