const {test} = require('node:test');
const assert = require('node:assert');
const Variable = require('../../src/engine/variable');
const Cast = require('../../src/util/cast');
const jsexecute = require('../../src/compiler/jsexecute');
const {createEnvironment} = require('../../src/compiler/wasm/environment');
const Runtime = require('../../src/engine/runtime');
const {Store} = require('../../src/compiler/wasm/store');
const {WasmGenerator} = require('../../src/compiler/wasm/wasmgen');
const {functions} = require('../../src/compiler/wasm/functions');
const {helpers} = require('../../src/compiler/wasm/blocks');
const {Func, Module, I32, F64, op} = require('../../src/compiler/wasm/encoder');

/**
 * @fileoverview Compare functions written in WebAssembly with the JavaScript that they replace.
 */

const NUMBERS = [
    0, -0, 1, -1, 2, 3, 0.1, 0.5, -0.5, 1.5, 2.5, -1.5, -2.5, 0.49999999999999994, 1e-10, 5e-324, 7, 10, 360, 1e3,
    2 ** 31, (2 ** 31) - 1, -(2 ** 31), -(2 ** 31) - 1, 2 ** 32, (2 ** 32) - 1, (2 ** 32) + 1, 2 ** 52, (2 ** 52) + 1,
    2 ** 53, -(2 ** 53), 1e20, 1e21, 1e300, -1e300, 1.7976931348623157e308, Infinity, -Infinity, NaN,
    4503599627370495.5
];
const STRINGS = [
    '', ' ', '  ', '\t', '\n', '\u00a0', '0', '-0', '+0', '0.0', '00', '1', '1.0', '01', ' 1', '1 ', '1e3', '1E3', '.5', '5.',
    '-.5', '0x10', '0X1f', '0b11', '0o17', '-0x10', '1_000', '1,5', '1e400', '1e-400', '9007199254740993', '4294967296',
    'Infinity', '-Infinity', '+Infinity', 'infinity', 'INFINITY', 'NaN', 'nan', 'true', 'false', 'TRUE', 'False', 'null',
    'undefined', 'a', 'A', 'b', 'abc', 'ABC', 'last', 'all', 'random', 'any', 'é', 'É', 'ß', 'ẞ', 'SS', 'İ', 'i̇', 'ı', 'Σ', 'ς',
    'σ', '日本語', '\u{1f600}', '\ud83d', '\0', '-', '--', '.', 'e', 'x'.repeat(5000), '1'.repeat(400), 'ÿ', 'Ā', 'ǅ', 'ǆ'
];
const OTHERS = [true, false, null, undefined, [], [5], [1, 2], {}];
const VALUES = [...NUMBERS, ...STRINGS, ...OTHERS];

const store = new Store(new Runtime());
const environment = createEnvironment(store, []);

/**
 * @param {string} name Name in functions.js
 * @returns {(...args: any[]) => any} Takes and returns Scratch values, handles, and integers
 */
const getFunction = name => {
    const generator = Object.create(WasmGenerator.prototype);
    Object.assign(generator, {store, module: new Module(), used: new Map(), imported: new Map()});
    const {params, results} = functions[name];
    // Values can't be passed as numbers because their bits would get lost, so use memory.
    const wrapper = new Func('wrapper', [I32], []);
    wrapper.exported = true;
    const callee = generator.use(name);
    const load = params.map((type, i) => [op.get(0), type === F64 ? op.f64load((i + 1) * 8) : op.i32load((i + 1) * 8)]);
    if (results.length) {
        wrapper.code = [op.get(0), load, op.call(callee), results[0] === F64 ? op.f64store() : op.i32store()];
    } else {
        wrapper.code = [load, op.call(callee)];
    }
    generator.module.add(wrapper);
    const imports = {env: {memory: store.memory}, js: {}};
    for (const {callable} of generator.module.imports) {
        imports.js[callable.name] = helpers[callable.name].make(environment);
    }
    const instance = new WebAssembly.Instance(new WebAssembly.Module(generator.module.encode(true)), imports);
    const buffer = store.alloc(64);
    return (...args) => {
        params.forEach((type, i) => {
            const address = buffer + ((i + 1) * 8);
            if (type === F64) store.write(address, args[i]);
            else store.I32[address >>> 2] = args[i];
        });
        instance.exports.wrapper(buffer);
        if (!results.length) return;
        return results[0] === F64 ? store.read(buffer) : store.I32[buffer >>> 2];
    };
};

/**
 * @param {string} name Name of a function in jsexecute
 * @returns {Function}
 */
const getOriginal = name => {
    const used = new Map();
    return jsexecute.scopedEval(jsexecute.addRuntimeFunction(used, name), used);
};

const show = value => {
    if (Object.is(value, -0)) return '-0';
    if (typeof value === 'string') return JSON.stringify(value.length > 30 ? `${value.slice(0, 30)}...` : value);
    return Array.isArray(value) ? `[${value}]` : String(value);
};

const checkOne = (name, original) => test(name, () => {
    const func = getFunction(name);
    for (const value of VALUES) {
        // Twice because strings remember what they are
        for (let i = 0; i < 2; i++) assert.strictEqual(func(value), original(value), show(value));
    }
});

const checkTwo = (name, original, values = VALUES) => test(name, () => {
    const func = getFunction(name);
    for (const a of values) {
        for (const b of values) assert.strictEqual(func(a, b), original(a, b), `${show(a)}, ${show(b)}`);
    }
});

checkOne('toNumber', Cast.toNumber);
checkOne('toNumberOrNaN', value => +value);
checkOne('toBoolean', value => (Cast.toBoolean(value) ? 1 : 0));

test('toString', () => {
    const func = getFunction('toString');
    for (const value of VALUES) assert.strictEqual(store.getString(func(value)), '' + value, show(value));
});

const compareEqual = getOriginal('compareEqual');
const compareLessThan = getOriginal('compareLessThan');
const compareGreaterThan = getOriginal('compareGreaterThan');
checkTwo('equal', (a, b) => (compareEqual(a, b) ? 1 : 0));
// Arrays can be equal to empty text, which is not expected there
const COMPARABLE = VALUES.filter(i => !(Array.isArray(i) && i.length === 0));
checkTwo('less', (a, b) => (compareLessThan(a, b) ? 1 : 0), COMPARABLE);
checkTwo('greater', (a, b) => (compareGreaterThan(a, b) ? 1 : 0), COMPARABLE);

checkTwo('mod', getOriginal('mod'), NUMBERS.filter(i => i === i));

test('mod with random numbers', () => {
    const func = getFunction('mod');
    const original = getOriginal('mod');
    for (let i = 0; i < 100000; i++) {
        const random = () => Math.trunc((Math.random() - 0.5) * (10 ** (Math.random() * 18))) / (i % 3 === 0 ? 8 : 1);
        const a = i % 5 === 0 ? random() * random() : random();
        const b = random();
        assert.strictEqual(func(a, b), original(a, b), `${a}, ${b}`);
    }
});

test('round', () => {
    const func = getFunction('round');
    for (const value of NUMBERS) {
        assert.strictEqual(func(value), Math.round(value), show(value));
        assert.strictEqual(func(-value), Math.round(-value), show(-value));
    }
});

test('letter', () => {
    const func = getFunction('letter');
    for (const string of ['', 'a', 'é', '日', 'hello', '日本語 text', '\u{1f600}x', 'x'.repeat(300)]) {
        const handle = store.string(string);
        // Often enough to have the characters copied to memory
        for (let i = 0; i < 10; i++) {
            for (const index of [0, 1, 2, 4, 5, 299, 300, -1, -(2 ** 31), (2 ** 31) - 1]) {
                assert.strictEqual(store.getString(func(handle, index)), string.charAt(index), `${show(string)} ${index}`);
            }
        }
    }
});

// ---- Lists ----

const header = store.alloc(32);
const list = Variable.create('list', 'list', 'list', false);
store.attachVariable(list, header);

test('listIndex', () => {
    const func = getFunction('listIndex');
    const original = getOriginal('listIndex');
    for (const length of [0, 1, 5]) {
        list.value = new Array(length).fill(0);
        for (const extra of [0, 1]) {
            for (const value of VALUES) {
                // Numbers that don't fit in 32 bits don't wrap around.
                if (typeof value === 'number' && Math.abs(value) >= 2 ** 31) continue;
                const {random} = Math;
                Math.random = () => 0.7;
                const actual = func(header, value, extra);
                const expected = original(value, length + extra);
                Math.random = random;
                assert.strictEqual(actual, expected, `${show(value)} ${length}+${extra}`);
            }
        }
    }
});

test('listFind', () => {
    const func = getFunction('listFind');
    const original = getOriginal('listFind');
    const find = (items, value) => {
        list.value = items;
        const actual = func(header, value);
        // Lists contain only things that scripts can put in there
        assert.strictEqual(actual, original(items, value) + 1, `${show(value)} in ${items.length}`);
    };
    const items = [...NUMBERS, ...STRINGS, true, false];
    for (const value of items) {
        find(items, value);
        find(items.slice().reverse(), value);
        for (const item of items) find([item], value);
    }
    find([], 1);
    find([], 'a');
    for (let length = 1; length < 24; length++) {
        const numbers = Array.from({length}, (_, i) => i - 5);
        for (let i = 0; i < length; i++) {
            find(numbers, numbers[i]);
            find(numbers.map((value, j) => (i === j ? `${value}.0` : value)), numbers[i]);
            find(numbers.map((value, j) => (i === j ? 'x' : value)), numbers[length - 1]);
        }
        find(numbers, 100);
        find([...numbers, '1e2', 100], 100);
    }
});

test('itemToNumber', t => {
    t.mock.method(store, 'canReplaceText', () => false);
    const itemToNumber = getFunction('itemToNumber');
    const listLength = getFunction('listLength');
    const items = [
        '5', '-1.5', '05', '1.0', '', ' 1', '-0', '1e21', '1E+21', '1e-7', '0.000001', '0.1234567', 'Infinity', '0x10', 'a', 7,
        true, '0', '123456789012', '9007199254740993'
    ];
    const expected = items.map(item => (
        typeof item === 'string' && /^-?\d+(\.\d{1,14})?$/.test(item) && `${+item}` === item ? +item : item
    ));
    list.value = items.slice();
    listLength(header);
    for (let round = 0; round < 2; round++) {
        items.forEach((item, i) => {
            assert.strictEqual(itemToNumber(header, i + 1, list.value[i]), Cast.toNumber(item), `${item}`);
        });
        assert.deepStrictEqual(list.value, expected);
    }
    // This could be another item
    list.value = ['5', '6'];
    listLength(header);
    assert.strictEqual(itemToNumber(header, 'random', '5'), 5);
    assert.strictEqual(itemToNumber(header, 'last', '5'), 5);
    assert.deepStrictEqual(list.value, ['5', '6']);

    // Same without caring about how numbers are written
    const spelledItemToNumber = getFunction('spelledItemToNumber');
    list.value = items.slice();
    listLength(header);
    items.forEach((item, i) => {
        assert.strictEqual(spelledItemToNumber(header, i + 1, list.value[i]), Cast.toNumber(item), `${item}`);
    });
    assert.deepStrictEqual(list.value, items.map(item => (
        typeof item === 'string' && item !== '' && item !== '-0' && Number.isFinite(+item) ? +item : item
    )));
});

test('lists do the same as arrays', () => {
    const names = [
        'listLength', 'listInsert', 'listDelete', 'listClear', 'listFind', 'listInsertDelete',
        'listDeleteRun'
    ];
    const f = Object.fromEntries(names.map(name => [name, getFunction(name)]));
    let seed = 1;
    const random = n => {
        seed = (seed * 16807) % 2147483647;
        return seed % n;
    };
    list.value = [];
    let model = [];
    let nextValue = 0;
    const push = value => {
        // Like the block, this gets the index from listIndex, which moves the list to memory.
        f.listLength(header);
        f.listInsert(header, model.length, value);
    };
    for (let i = 0; i < 60000; i++) {
        const value = random(4) === 0 ? `text ${nextValue++}` : nextValue++;
        const index = model.length ? random(model.length) : -1;
        // Phases in which the list gets longer or shorter
        const isGrowing = (i >> 9) % 3 !== 0;
        switch (random(14)) {
        case 0: case 1: case 2:
            if (isGrowing) {
                push(value);
                model.push(value);
            }
            break;
        case 3:
            // Queues
            if (isGrowing) {
                push(value);
                model.push(value);
            } else {
                f.listDelete(header, model.length ? 0 : -1, 1);
                model.shift();
            }
            break;
        case 4: {
            // Like the block, this gets the index from listIndex, which moves the list to memory.
            f.listLength(header);
            const at = random(model.length + 1);
            f.listInsert(header, at, value);
            model.splice(at, 0, value);
            break;
        }
        case 5:
            f.listLength(header);
            f.listInsert(header, 0, value);
            model.unshift(value);
            break;
        case 6: case 7:
            f.listLength(header);
            f.listDelete(header, index, 1);
            if (index !== -1) model.splice(index, 1);
            break;
        case 8:
            f.listLength(header);
            f.listDelete(header, model.length - 1, 1);
            model.pop();
            break;
        case 9:
            if (random(300) === 0) {
                f.listClear(header);
                model = [];
            }
            break;
        case 10:
            if (index !== -1) assert.strictEqual(f.listFind(header, model[index]), index + 1);
            break;
        case 12: {
            f.listLength(header);
            // -1 is no item
            const at = random(model.length + 2) - 1;
            const deleted = random(model.length + (at === -1 ? 1 : 2)) - 1;
            f.listInsertDelete(header, at, value, deleted);
            if (at !== -1) model.splice(at, 0, value);
            if (deleted !== -1) model.splice(deleted, 1);
            break;
        }
        case 13: {
            const at = random(5) === 0 ? 'last' : random(model.length + 3);
            const count = random(4) - 1;
            f.listDeleteRun(header, random(2) === 0 ? at : `${at}`, count);
            for (let j = 0; j < count; j++) {
                if (at === 'last') model.pop();
                else if (at !== 0) model.splice(at - 1, 1);
            }
            break;
        }
        case 11:
            // Moves the list to JavaScript
            switch (random(20)) {
            case 0:
                list.value.push(value);
                model.push(value);
                break;
            case 1:
                list.value = list.value.slice().reverse();
                model.reverse();
                break;
            }
            break;
        }
        assert.strictEqual(f.listLength(header), model.length);
        if (i % 50 === 0) assert.deepStrictEqual(list.peek(), model);
    }
    assert.deepStrictEqual(list.value, model);
});

test('sin and cos', () => {
    const {sin, cos} = require('../../src/util/tw-trig');
    const wasmSin = getFunction('sin');
    const wasmCos = getFunction('cos');
    const slot = store.trigSlots.get('test') >>> 3;
    const both = getFunction('sinAndCosToSlot');
    const sinToSlot = getFunction('sinToSlot');
    const cosToSlot = getFunction('cosToSlot');
    const check = angle => {
        const expected = [angle, sin(angle), cos(angle)];
        assert.strictEqual(wasmSin(angle), expected[1], `sin ${angle}`);
        assert.strictEqual(wasmCos(angle), expected[2], `cos ${angle}`);
        both(angle, slot * 8);
        assert.deepStrictEqual(Array.from(store.F64.subarray(slot, slot + 3)), expected);
        store.F64.fill(5, slot, slot + 3);
        assert.strictEqual(sinToSlot(angle, slot * 8), expected[1]);
        assert.strictEqual(cosToSlot(angle, slot * 8), expected[2]);
        assert.deepStrictEqual(Array.from(store.F64.subarray(slot, slot + 3)), expected);
    };
    for (const number of NUMBERS) check(number);
    for (let i = -1000; i < 1000; i++) {
        check(i);
        check(i / 8);
        check(i * 360);
    }
    for (let i = 0; i < 100000; i++) check((Math.random() - 0.5) * (10 ** (Math.random() * 8)));
});

test('pow10', () => {
    const func = getFunction('pow10');
    for (const number of [...NUMBERS, 31, 32, 33, -31, -32, -33, 308, 309]) {
        assert.strictEqual(func(number), 10 ** number, show(number));
    }
});
