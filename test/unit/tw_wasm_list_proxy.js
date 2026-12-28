const {test} = require('node:test');
const assert = require('node:assert');
const Variable = require('../../src/engine/variable');
const Runtime = require('../../src/engine/runtime');
const {Store} = require('../../src/compiler/wasm/store');
const L = require('../../src/compiler/wasm/layout');

/**
 * @param {Record<string, any[]>} lists
 * @returns {Record<string, any>} The store and one variable for each list
 */
const makeLists = lists => {
    const store = new Store(new Runtime());
    store.maximumBudget = 0;
    store.moveBudget = 0;
    const target = {variables: {}, isStage: true, moveProperties: () => {}};
    Object.setPrototypeOf(target, require('../../src/compiler/wasm/target').WasmRenderedTarget.prototype);
    for (const [id, items] of Object.entries(lists)) {
        target.variables[id] = Variable.create(id, id, Variable.LIST_TYPE, false);
        target.variables[id].value = items;
    }
    store.getTarget(target);
    for (const variable of Object.values(target.variables)) store.moveListToWasm(variable._address);
    return {store, ...target.variables};
};

test('looks like an array', () => {
    const {list} = makeLists({list: ['a', 2, true]});
    const {value} = list;
    assert.strictEqual(list._array, null);
    assert.strictEqual(list.value, value);
    assert.ok(Array.isArray(value));
    assert.ok(value instanceof Array);
    assert.strictEqual(value.length, 3);
    assert.strictEqual(value[3], undefined);
    assert.strictEqual(value['01'], undefined);
    assert.strictEqual(value[-1], undefined);
    assert.strictEqual(value[1.5], undefined);
    assert.deepStrictEqual([...value], ['a', 2, true]);
    assert.deepStrictEqual(Object.keys(value), ['0', '1', '2']);
    assert.deepStrictEqual(Object.entries(value), [['0', 'a'], ['1', 2], ['2', true]]);
    assert.strictEqual(JSON.stringify({value}), '{"value":["a",2,true]}');
    assert.deepStrictEqual([0].concat(value, 4), [0, 'a', 2, true, 4]);
    assert.strictEqual(`${value}`, 'a,2,true');
    assert.ok(2 in value);
    assert.ok(!(3 in value));
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(value, 'length'), {
        value: 3, writable: true, enumerable: false, configurable: false
    });
    value.custom = 5;
    assert.strictEqual(value.custom, 5);
    assert.throws(() => {
        value.length = -1;
    }, RangeError);
    assert.strictEqual(list._array, null);
});

test('writes to memory', () => {
    const {store, list} = makeLists({list: [1, 2]});
    const {value} = list;
    value[0] = 'text';
    value[4] = 'far away';
    assert.strictEqual(value.push(NaN, false), 7);
    // Lists have no holes and no values that Scratch doesn't know.
    assert.deepStrictEqual(store.readList(list._address), ['text', 2, '', '', 'far away', NaN, false]);
    value.length = 1;
    assert.strictEqual(store.I32[(list._address + L.LIST_LENGTH) >>> 2], 1);
    value.push(null, void 0);
    value.length = 5;
    delete value[0];
    assert.deepStrictEqual(store.readList(list._address), ['', '', '', '', '']);
});

test('something else is assigned', () => {
    const {list, other} = makeLists({list: [1, 2], other: ['a']});
    const old = list.value;
    list.value = old;
    assert.strictEqual(list.value, old);
    const mine = [5];
    list.value = mine;
    assert.strictEqual(list.value, mine);
    old.push(3);
    assert.deepStrictEqual([...old], [1, 2, 3]);
    assert.deepStrictEqual(list.value, [5]);

    // They must not use the same memory.
    list.value = other.value;
    other.value.push('b');
    assert.deepStrictEqual(other.peek(), ['a', 'b']);
    list._store.moveListToWasm(list._address);
    assert.deepStrictEqual(list.peek(), ['a']);
    assert.deepStrictEqual(other.peek(), ['a', 'b']);

    const [a, b] = [list.value, other.value];
    list.value = b;
    other.value = a;
    assert.deepStrictEqual(list.peek(), ['a', 'b']);
    assert.deepStrictEqual(other.peek(), ['a']);
});

test('a proxy still works after the list has moved', () => {
    const {store, list} = makeLists({list: [1, 2]});
    const {value} = list;
    for (let i = 0; i < 100; i++) assert.strictEqual(value[0], 1);
    // It was used so much that moving is better.
    const array = list.value;
    assert.notStrictEqual(array, value);
    assert.strictEqual(list._array, array);
    value.push(3);
    assert.deepStrictEqual(array, [1, 2, 3]);
    store.moveListToWasm(list._address);
    value.push(4);
    assert.deepStrictEqual(list.peek(), [1, 2, 3, 4]);
    store.runtime.currentMSecs++;
    store.moveListToWasm(list._address);
    list._usesByBlock.clear();
    list._use = null;
    assert.strictEqual(list.value, value);
});

test('a proxy still works after its list was assigned to itself', () => {
    const {store, list} = makeLists({list: [1, 2, 3]});
    const {value} = list;
    const assignToItself = () => {
        const current = list.value;
        list.value = current;
    };
    assignToItself();
    store.moveListToJS(list);
    assignToItself();
    store.moveListToWasm(list._address);
    value.push(4);
    assert.deepStrictEqual([...list.peek()], [1, 2, 3, 4]);
    assert.strictEqual(value.length, 4);
});

test('.value stays the same while nothing is used', () => {
    const {store, list} = makeLists({list: [1, 2]});
    for (let i = 0; i < 1000; i++) {
        assert.strictEqual(list.value, list.value);
        if (i % 3 === 0) assert.strictEqual(list.value[0], 1);
        if (i % 50 === 0 && list._array !== null) store.moveListToWasm(list._address);
    }
});

/**
 * Do something in a new call of a block.
 * @param {Store} store
 * @param {any} list
 * @param {Function} block
 * @returns {boolean} Whether .value was a proxy at first
 */
const run = (store, list, block) => {
    if (list._array !== null) store.moveListToWasm(list._address);
    store.block = block;
    store.blockCalls++;
    const isProxy = list.value !== list._array;
    block(list);
    store.block = null;
    return isProxy;
};

test('lists that are quick to move are normal arrays', () => {
    const {store, list, long} = makeLists({list: [1], long: Array.from({length: 1000}, (_, i) => i)});
    const {runtime} = store;
    const useOne = variable => variable.value[0];
    store.maximumBudget = 200;
    runtime.currentMSecs = 1000;
    const results = [];
    for (let i = 0; i < 6; i++) results.push(run(store, list, useOne));
    assert.deepStrictEqual(results, [false, false, false, true, true, true]);
    runtime.currentMSecs += 1000;
    assert.strictEqual(run(store, list, useOne), false);
    assert.strictEqual(run(store, long, useOne), true);
    runtime.currentMSecs += 1000;
    assert.strictEqual(run(store, long, useOne), true);
});

test('remembers which blocks need whole lists', () => {
    const {store, list} = makeLists({list: Array.from({length: 1000}, (_, i) => i)});
    let count = 1000;
    const useAll = variable => {
        for (let i = 0; i < count; i++) assert.strictEqual(variable.value[i], i);
    };
    const useOne = variable => variable.value[5];
    const proxies = [];
    for (let i = 0; i < 200; i++) {
        if (run(store, list, useAll)) proxies.push(i);
        assert.notStrictEqual(list._array, null);
        assert.ok(run(store, list, useOne));
        assert.strictEqual(list._array, null);
    }
    // It checks less often each time.
    assert.deepStrictEqual(proxies, [0, 16, 80]);
    // Blocks that only ask for .value once
    for (const useAllOnce of [
        variable => variable.value.map(i => i),
        variable => {
            const {value} = variable;
            for (let i = 0; i < value.length; i++) assert.strictEqual(value[i], i);
        },
        variable => {
            variable.value = variable.value.filter(() => true);
        }
    ]) {
        const results = [];
        for (let i = 0; i < 40; i++) if (run(store, list, useAllOnce)) results.push(i);
        assert.deepStrictEqual(results, [0, 16]);
    }
    count = 1;
    let calls = 0;
    while (!run(store, list, useAll)) calls++;
    assert.ok(calls < 256);
    for (let i = 0; i < 100; i++) assert.ok(run(store, list, useAll));
});

test('changes through a proxy end the results of searches', () => {
    const {store, list} = makeLists({list: ['a', 'b', 'c', 'd', 'e', 'f']});
    const {value} = list;
    const changesVersion = func => {
        const before = store.getListVersion(list._address);
        func();
        const isCurrent = list._viewVersion === store.getListVersion(list._address);
        assert.deepStrictEqual(list.peek(), store.readList(list._address));
        assert.ok(!isCurrent || before === store.getListVersion(list._address));
        return before !== store.getListVersion(list._address);
    };
    assert.ok(!changesVersion(() => value[0]));
    assert.ok(!changesVersion(() => value.push('g')));
    assert.ok(!changesVersion(() => value.push('h', 'i')));
    assert.ok(!changesVersion(() => value.splice(value.length, 0, 'j')));
    assert.ok(!changesVersion(() => {
        value[value.length] = 'k';
    }));
    assert.ok(changesVersion(() => {
        value[0] = 'A';
    }));
    assert.ok(changesVersion(() => value.pop()));
    assert.ok(changesVersion(() => value.shift()));
    assert.ok(changesVersion(() => value.unshift('first')));
    assert.ok(changesVersion(() => value.splice(1, 1, 'new')));
    assert.ok(changesVersion(() => {
        value.length = 2;
    }));
    assert.ok(changesVersion(() => {
        delete value[1];
    }));
    assert.ok(changesVersion(() => {
        list.value = ['A'];
        store.moveListToWasm(list._address);
    }));
});

test('strings written by a proxy are not garbage', () => {
    const {store, list} = makeLists({list: Array.from({length: 2000}, (_, i) => i)});
    // Now it counts as a list that never changes.
    for (let i = 0; i < 5; i++) store.collect();
    list.value[7] = 'new text';
    list.value.push('more text');
    list.value.splice(3, 1, 'even more text');
    for (let i = 0; i < 5; i++) store.collect();
    for (let i = 0; i < 5000; i++) store.string(`garbage ${i}`);
    assert.strictEqual(list.value[7], 'new text');
    assert.strictEqual(list.value[2000], 'more text');
    assert.strictEqual(list.value[3], 'even more text');
});

test('random operations do the same as with an array', () => {
    let seed = 1;
    const random = n => {
        seed = (seed * 16807) % 2147483647;
        return seed % n;
    };
    // Text that looks like a number can be a number in memory.
    const VALUES = [
        0, -0, 1.5, 'a', '', 'long text', '5', true, false, NaN, Infinity, 5, '1.50', '1.5', '007', '7', '0.0', '-0', ' 5'
    ];
    const {store, list} = makeLists({list: ['1.50', '007', '5']});
    const array = ['1.50', '007', '5'];
    const operations = [
        a => a.push(VALUES[random(VALUES.length)]),
        a => a.push('x', random(100), 'z'),
        a => a.pop(),
        a => a.shift(),
        a => a.unshift(VALUES[random(VALUES.length)], random(5)),
        a => a.splice(random(a.length + 3) - 2, random(5)),
        a => a.splice(random(a.length + 1), random(3), 'new'),
        a => a.splice(random(a.length + 1), random(3), 'new', 'newer', 6),
        a => a.splice(random(a.length + 1) + 5),
        a => a.splice(),
        a => a.splice(void 0, 1),
        a => a.reverse().length,
        a => a.sort().length,
        a => a.fill('f', random(20), random(20)).length,
        a => a.copyWithin(random(5), random(10), random(20)).length,
        a => a.slice(random(9) - 4, random(30)),
        a => a.slice(random(40), -random(3)),
        a => a.slice(random(40)),
        a => a.slice(),
        a => [...a],
        a => Array.from(a.values(), String),
        a => a.indexOf('new'),
        a => a.lastIndexOf('x', random(20) - 5),
        a => a.includes(NaN),
        a => a.findLast(i => typeof i === 'number'),
        a => a.map((i, n) => [i, n]),
        a => a.filter(i => i),
        a => a.flatMap(i => [i, i]),
        a => a.at(random(9) - 4),
        a => a.join('-'),
        a => a.toString(),
        a => Array.from(a.entries()),
        a => a.every(i => i !== 'a'),
        a => Reflect.ownKeys(a),
        a => (a.length ? (a[random(a.length)] = VALUES[random(VALUES.length)]) : null),
        a => (a.length = Math.min(a.length, 40))
    ];
    for (let i = 0; i < 30000; i++) {
        const operation = operations[random(operations.length)];
        const before = seed;
        const expected = operation(array);
        seed = before;
        // Sometimes it is an array
        assert.deepStrictEqual(operation(list.value), expected, `${operation}`);
        if (list._array !== null && random(4) === 0) store.moveListToWasm(list._address);
        assert.deepStrictEqual(list.peek().slice(), array, `${operation}`);
    }
});

test('moving back only writes what changed', () => {
    const items = Array.from({length: 3000}, (_, i) => (i % 3 === 1 ? i - 4 : `item ${i}`));
    const {store, list} = makeLists({list: items});
    const header = list._address >>> 2;
    const words = () => {
        const start = store.U32[header + (L.LIST_DATA >>> 2)] >>> 2;
        return store.U32.slice(start, start + (list.peek().length * 2));
    };
    const move = change => {
        store.moveListToJS(list);
        assert.strictEqual(store.I32[header + (L.LIST_LENGTH >>> 2)], 0);
        const array = list.value;
        change(array);
        const expected = array.slice();
        store.moveListToWasm(list._address);
        assert.deepStrictEqual(store.readList(list._address), expected);
    };
    // Now it counts as a list that never changes.
    for (let i = 0; i < 5; i++) store.collect();
    assert.ok(store.marker.stableLists.has(list));
    const version = store.getListVersion(list._address);
    const before = words();
    move(() => {});
    assert.deepStrictEqual(words(), before);
    move(array => array.push('at the end', 5));
    assert.deepStrictEqual(words().subarray(0, before.length), before);
    // Results of searches are still right.
    assert.strictEqual(store.getListVersion(list._address), version);
    assert.strictEqual(store.I32[header + (L.LIST_CHANGED >>> 2)], 1);

    const changes = [
        array => {
            array[1] = 'new text';
        },
        array => {
            assert.ok(Object.is(array[4], 0));
            array[4] = -0;
        },
        array => {
            array[2] = NaN;
        },
        array => {
            array[3] = true;
        },
        array => array.pop(),
        array => array.shift(),
        array => array.splice(5, 1000),
        array => array.splice(0)
    ];
    for (const change of changes) {
        const last = store.getListVersion(list._address);
        move(change);
        assert.notStrictEqual(store.getListVersion(list._address), last);
    }
});

test('what is left in memory after moving a list is only used while it is valid', () => {
    let seed = 5;
    const random = n => {
        seed = (seed * 16807) % 2147483647;
        return seed % n;
    };
    const {store, list, other} = makeLists({list: [], other: ['o']});
    let expected = [];
    let otherExpected = ['o'];
    const makeItem = () => [random(5) - 2, `text ${random(40)}`, '', 'x', true, NaN, -0][random(7)];
    for (let i = 0; i < 5000; i++) {
        if (list._array === null) store.moveListToJS(list);
        if (random(4) === 0) store.collect();
        // Uses the handles of garbage again
        for (let j = random(30); j > 0; j--) store.string(`garbage ${random(1000)}`);
        if (random(8) === 0) {
            // Two lists can have the same array.
            if (other._array === null) store.moveListToJS(other);
            other.value = list.value;
            otherExpected = expected.slice();
            store.moveListToWasm(other._address);
        }
        if (random(8) === 0) list.value = Array.from({length: random(300)}, makeItem);
        for (let j = random(6); j > 0; j--) list.value.splice(random(list.value.length + 1), random(4), makeItem());
        if (random(6) === 0) list.value.push(...Array.from({length: random(100)}, makeItem));
        expected = list.value.slice();
        store.moveListToWasm(list._address);
        if (random(3) === 0) store.collect();
        assert.deepStrictEqual(list.peek().slice(), expected);
        assert.deepStrictEqual(other.peek().slice(), otherExpected);
    }
});

test('nothing stays in memory for lists that stay in JavaScript', () => {
    const {store, list} = makeLists({list: Array.from({length: 100000}, (_, i) => i)});
    store.moveListToJS(list);
    assert.ok(list._copy);
    const {base} = list._copy;
    const freed = [];
    const {free} = store;
    store.free = address => {
        freed.push(address);
        free.call(store, address);
    };
    store.collect();
    assert.ok(!freed.includes(base));
    store.collect();
    assert.ok(freed.includes(base));
    assert.strictEqual(list._copy, null);
    store.moveListToWasm(list._address);
    assert.strictEqual(list.peek().length, 100000);
});

test('moving back many new strings while the memory grows', () => {
    const {store, list} = makeLists({list: []});
    const size = store.memory.buffer.byteLength;
    const items = Array.from({length: 200000}, (_, i) => `${i} is a new string`);
    list.value = items.slice();
    store.moveListToWasm(list._address);
    assert.ok(store.memory.buffer.byteLength > size);
    assert.deepStrictEqual(list.peek().slice(), items);
});

test('moving back text that looks like another value in memory', () => {
    const {store, list} = makeLists({list: [true, NaN, 'a']});
    store.moveListToJS(list);
    const items = [String.fromCharCode(1), String.fromCharCode(0), 97];
    items.forEach((item, i) => {
        list.value[i] = item;
    });
    store.moveListToWasm(list._address);
    assert.deepStrictEqual(list.peek().slice(), items);
});

test('there is the right amount of space after deleting items from the start and moving', () => {
    const {store, list} = makeLists({list: Array.from({length: 500}, (_, i) => i)});
    const header = list._address >>> 2;
    list.value.splice(0, 100);
    store.moveListToJS(list);
    list.value.pop();
    store.moveListToWasm(list._address);
    const end = store.U32[header + (L.LIST_BASE >>> 2)] + store.sizeOf(store.U32[header + (L.LIST_BASE >>> 2)]);
    const capacity = store.I32[header + (L.LIST_CAPACITY >>> 2)];
    assert.ok(capacity >= 399);
    assert.ok(store.U32[header + (L.LIST_DATA >>> 2)] + (capacity * 8) <= end);
});

test('text of numbers', () => {
    const {store, list, other} = makeLists({list: ['0.500', '1.0', 'a', '0.500'], other: []});
    const header = list._address >>> 2;
    const isNumber = index => !Number.isNaN(store.F64[(store.U32[header + (L.LIST_DATA >>> 2)] >>> 3) + index]);
    assert.ok(isNumber(0));
    // Like in clones
    other._original = list._original;
    other._ownsOriginal = list._ownsOriginal = false;
    const old = list.value;
    assert.strictEqual(old[0], '0.500');
    assert.deepStrictEqual([...old], ['0.500', '1.0', 'a', '0.500']);
    old[1] = 1;
    old[3] = 7;
    old.push('1.0', 1);
    assert.deepStrictEqual([...old], ['0.500', 1, 'a', 7, '1.0', 1]);
    old.splice(1, 0, 'b');
    old[3] = '0.50';
    assert.deepStrictEqual([...old], ['0.500', 'b', 1, '0.50', 7, '1.0', 1]);
    assert.deepStrictEqual(old.splice(0, 2), ['0.500', 'b']);
    assert.deepStrictEqual(other._original, ['0.500', '1.0', 'a', '0.500']);
    // The memory is the same, but the text isn't.
    list.value = ['0.5', 7];
    store.moveListToWasm(list._address);
    assert.deepStrictEqual(list.peek().slice(), ['0.5', 7]);
    store.moveListToJS(list);
    list.value[0] = 0.5;
    list.value[1] = '7';
    store.moveListToWasm(list._address);
    assert.deepStrictEqual(list.peek().slice(), [0.5, '7']);
    assert.strictEqual(old[0], 1);
    // Numbers that are added after deleting some
    list.value.length = 1;
    list.value.push(7);
    assert.deepStrictEqual([...list.value], [0.5, 7]);
});

test('moving back after deleting items does not make new strings', () => {
    const items = Array.from({length: 5000}, (_, i) => (i % 5 === 0 ? i : `item ${i}`));
    const {store, list} = makeLists({list: items});
    const move = change => {
        store.moveListToJS(list);
        change();
        const expected = list.value.slice();
        const made = store.handlesInJS.length;
        store.moveListToWasm(list._address);
        assert.deepStrictEqual(store.readList(list._address), expected);
        return store.handlesInJS.length - made;
    };
    assert.strictEqual(move(() => list.value.splice(100, 3)), 0);
    assert.strictEqual(move(() => list.value.shift()), 0);
    // After the last deleted item, there might not be enough items to be sure.
    assert.ok(move(() => {
        list.value = list.value.filter((_, i) => i % 7 !== 3);
    }) <= 1);
    assert.strictEqual(move(() => {
        list.value[50] = 'new';
        list.value.splice(60, 1, 'newer');
    }), 2);
    // Everything is in another place.
    assert.ok(move(() => list.value.unshift('first')) > 1000);
    assert.ok(move(() => list.value.reverse()) > 1000);
});

test('garbage collection does not make moving lists slow', () => {
    const {store, list} = makeLists({list: Array.from({length: 50000}, (_, i) => `item ${i}`)});
    const items = list.peek().slice();
    let made = 0;
    for (let i = 0; i < 20; i++) {
        store.moveListToJS(list);
        for (let j = 0; j < 3000; j++) store.string(`garbage ${i} ${j}`);
        store.collect();
        for (let j = 0; j < 3000; j++) store.string(`more garbage ${i} ${j}`);
        const before = store.handlesInJS.length;
        store.moveListToWasm(list._address);
        made += store.handlesInJS.length - before;
    }
    assert.strictEqual(made, 0);
    assert.deepStrictEqual(list.peek().slice(), items);
});
