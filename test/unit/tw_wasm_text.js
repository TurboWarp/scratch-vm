const {test} = require('node:test');
const assert = require('node:assert');
const Runtime = require('../../src/engine/runtime');
const {Store} = require('../../src/compiler/wasm/store');
const {Module, Func, I32, I64, F64} = require('../../src/compiler/wasm/encoder');
const {quickText} = require('../../src/compiler/wasm/wasmgen');
const {functions} = require('../../src/compiler/wasm/functions');
const blocks = require('../../src/compiler/wasm/blocks');
const L = require('../../src/compiler/wasm/layout');
const Cast = require('../../src/util/cast');
const Color = require('../../src/util/color');

// How many random inputs to try. Use a big number after changing something.
const ROUNDS = +(process.env.ROUNDS || 20000);

let seed = +(process.env.SEED || 1);
const random = () => {
    // mulberry32
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = n => Math.floor(random() * n);
const pick = list => list[int(list.length)];

const store = new Store(new Runtime());
/** For passing a string that already has a handle */
class Existing {
    constructor (handle) {
        this.handle = handle;
    }
}
/** How often JavaScript functions were called */
const calls = {};

const uleb = n => {
    const out = [];
    while (n > 127) {
        out.push((n & 127) | 128);
        n >>>= 7;
    }
    return [...out, n];
};

const makeExports = names => {
    const module = new Module();
    const used = new Map();
    const imported = new Map();
    const m = {
        store,
        use: name => {
            if (!used.has(name)) {
                const definition = functions[name];
                const func = new Func(name, definition.params, definition.results);
                used.set(name, func);
                module.add(func);
                func.code = definition.make(m, func);
            }
            return used.get(name);
        },
        js: name => {
            if (!imported.has(name)) {
                const type = i => (i === 'i' ? I32 : F64);
                const {params, result} = blocks.helpers[name];
                imported.set(name, module.import('js', name, [...params].map(type), [...result].map(type)));
            }
            return imported.get(name);
        }
    };
    for (const name of names) m.use(name).exported = true;
    const arg = index => store.read(L.ARGS + (index * 8));
    const js = {};
    for (const name of imported.keys()) {
        const func = blocks.helpers[name].make({store, arg});
        js[name] = (...args) => {
            calls[name] = (calls[name] || 0) + 1;
            return func(...args);
        };
    }
    // Values can't be passed by JavaScript, so they go through memory.
    const wrappers = {};
    for (const name of names) {
        const {params, results} = functions[name];
        const wrapper = new Func(`${name}_wrapper`, [], results);
        wrapper.code = [
            params.map((type, i) => [
                0x41, 0, type === F64 ? 0x2b : (type === I64 ? 0x29 : 0x28), type === I32 ? 2 : 3,
                ...uleb(L.ARGS + (i * 8) + 512)
            ]),
            {t: 3, callable: m.use(name)}
        ];
        wrapper.exported = true;
        module.add(wrapper);
        wrappers[name] = wrapper.name;
    }
    const instance = new WebAssembly.Instance(
        new WebAssembly.Module(module.encode(true)),
        {env: {memory: store.memory}, js}
    );
    const result = {};
    for (const name of names) {
        const {params} = functions[name];
        result[name] = (...args) => {
            args.forEach((value, i) => {
                const address = L.ARGS + (i * 8) + 512;
                if (value instanceof Existing) {
                    store.U32[address >>> 2] = value.handle;
                    store.U32[(address + 4) >>> 2] = L.TAG_STRING;
                } else if (params[i] === F64) store.write(address, value);
                else if (params[i] === I64) new BigInt64Array(store.memory.buffer)[address >>> 3] = value;
                else store.I32[address >>> 2] = typeof value === 'string' ? makeHandle(value) : value;
            });
            return instance.exports[wrappers[name]]();
        };
    }
    return result;
};
/** Randomly makes a string that is only in JavaScript, only in memory, or both */
const makeHandle = string => {
    const handle = store.string(string);
    if (handle < L.FIRST_FREE_HANDLE) return handle;
    if (int(3) > 0) {
        store.flatten(handle);
        if (int(2)) store.strings[handle] = null;
    }
    return handle;
};

const wasm = makeExports([
    'numberToString', 'parse', 'withoutText', 'withoutWholeText', 'toString', 'toNumber', 'toNumberOrNaN', 'toBoolean', 'toComparable',
    'equal', 'less', 'greater', 'equalText', 'equalToText', 'equalToASCII', 'compareText', 'containsText', 'canHaveCase',
    'letter', 'letterCode', 'listFind', 'colorToNumber', 'toColor', 'character', 'join2', 'join3', 'join4', 'join5', 'join6', 'join7', 'join8'
]);
const text = handle => {
    // Look at the characters in memory, not at a copy.
    const entry = (store.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
    const chars = store.U32[entry + (L.STRING_CHARS >>> 2)];
    const length = store.U32[entry + (L.STRING_LENGTH >>> 2)];
    const result = store.getString(handle);
    if (chars !== 0 && store.text.read(chars, length) !== result) throw new Error('memory is not up to date');
    if (result.length !== length) throw new Error('length is wrong');
    if (length === 0 && handle !== L.HANDLE_EMPTY) throw new Error('empty string has the wrong handle');
    if (length === 1 && result.charCodeAt(0) < 256 && handle !== result.charCodeAt(0)) {
        throw new Error('letter has the wrong handle');
    }
    return result;
};

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const randomNumber = () => {
    const sign = int(3) ? 1 : -1;
    switch (int(12)) {
    case 0: return sign * int(2000);
    case 1: return sign * int(2 ** 32);
    case 2: return sign * Math.floor(random() * (2 ** int(70)));
    case 3: return sign * int(100000) / (10 ** int(8));
    case 4: return sign * Math.floor(random() * 1e15) / (10 ** int(22));
    case 5: return sign * random() * (10 ** (int(24) - 8));
    case 6: {
        u32[0] = int(2 ** 32);
        u32[1] = int(2 ** 32);
        return f64[0] === f64[0] ? f64[0] : NaN;
    }
    case 7: {
        // Next to powers of 2 and 10
        f64[0] = pick([2 ** (int(80) - 25), 10 ** (int(24) - 7)]);
        u32[0] += int(5) - 2;
        return sign * f64[0];
    }
    case 8: return pick([0, -0, Infinity, -Infinity, NaN, 1e21, 1e-7, 1e-6, 5e-324, 2 ** 53, (2 ** 53) - 1]);
    case 9: return sign * (int(2000) + (int(1000) / 1000));
    case 10: return sign * random();
    default: return sign * random() * 480;
    }
};
const CHARACTERS = [
    'a', 'A', 'b', 'k', 'K', 'z', 'Z', ' ', '\t', '\0', '0', '1', '.', '-', '@', '[', '`', '{', '\x7f', '\x80', 'é', 'É',
    'ß', 'İ', 'ı', '\u212a', 'Σ', 'σ', 'ς', '\ud83d', '\ude00', '\ufeff', '\xa0', '\u2028', 'Ω', '\uffff', '日', 'ラ', '↪', 'ע', '한', '\ue000'
];
const randomText = () => {
    let result = '';
    if (int(3) === 0) {
        for (let n = int(12); n > 0; n--) result += pick(CHARACTERS);
    } else {
        for (let n = pick([1, 2, 3, 5, 9, 30]) * int(4); n > 0; n--) result += pick(['a', 'A', 'b', 'B', 'z', '1', ' ']);
    }
    return result;
};
const randomNumericText = () => {
    const digits = n => {
        let result = '';
        for (; n > 0; n--) result += int(10);
        return result;
    };
    switch (int(10)) {
    case 9: {
        // Other bases
        let result = pick(['0x', '0X', '0b', '0B', '0o', '-0x', '0x0', '0b0']);
        const characters = pick(['01', '01', '0123456789abcdefABCDEF', '0123456789abcdefg-. ']);
        for (let n = pick([1, 2, 4, 8, 13, 14, 16, 51, 52, 53, 54, int(60)]); n > 0; n--) result += pick([...characters]);
        return result;
    }
    case 0: return `${pick(['', '-', '+', '--'])}${digits(int(25))}${pick(['', '.'])}${digits(int(25))}`;
    case 1: return `${pick(['', '-'])}${digits(int(6))}.${digits(int(12))}${pick(['e', 'E', ''])}${
        pick(['', '-', '+'])}${digits(int(3))}`;
    case 2: return pick([
        'Infinity', '-Infinity', '+Infinity', 'infinity', 'INFINITY', 'NaN', 'nan', '0x1F', '0X1f', '0b101', '0o17',
        '-0x10', '', ' ', '\t', '\n', ' \t', '-', '.', '+', 'e', '1e', '1e+', '1e-', '.e1', '0', '-0', '+0', '00', '0.0',
        '-0.0', ' 5', '5 ', '\u20005', '1_000', '1,5', '1n', '5\0', '1e1000', '-1e1000', '1e-1000', '1e99999999999999999',
        '0e99999999999999999', '5.', '.5', '5.e1', '1 2', 'true', 'false', 'True', 'FALSE', 'I', '0I', '\ufeff1',
        '9007199254740993', '9007199254740992.5', '0.000001', '1.7976931348623157e308', '0x', '0b2', '１', '½'
    ]);
    case 3: {
        const string = String(randomNumber());
        const at = int(string.length);
        return string.slice(0, at) + pick(['', '0', ' ', '.', 'e', '-', 'x', 'é']) + string.slice(at);
    }
    case 4: return `0.${'0'.repeat(int(20))}${digits(int(20))}`;
    case 5: {
        // Exactly between two numbers
        const n = (2 ** 53) + (2 * int(2 ** 30));
        return `${(BigInt(n) + 1n) * 10n}`.replace(/.$/, pick(['', '.0', '.1']));
    }
    default: return String(randomNumber());
    }
};
const randomString = () => (int(2) ? randomText() : randomNumericText());
const randomValue = () => pick([randomNumber, randomNumber, randomString, randomString, () => int(2) === 0])();
/** Sometimes something similar to the value */
const similar = value => {
    switch (int(6)) {
    case 0: return String(value);
    case 1: return String(value).toUpperCase();
    case 2: return String(value).toLowerCase();
    case 3: return String(value) + pick(CHARACTERS);
    case 4: return String(value).slice(0, -1) + pick(CHARACTERS);
    default: return randomValue();
    }
};
const same = (actual, expected, message, inputs) => {
    if (Object.is(actual, expected)) return;
    const shown = inputs.map(i => (typeof i === 'number' ? `number ${i}` : i));
    assert.strictEqual(actual, expected, `${message} ${JSON.stringify(shown)}: ${actual} instead of ${expected}`);
};
const collectSometimes = () => {
    if (store.shouldCollect()) store.collect();
};

test('powers of 10 are exact', () => {
    for (let i = 0; i <= 22; i++) same(store.F64[(L.POWER_TABLE >>> 3) + L.POWERS + i], Number(`1e${i}`), 'power', [i]);
});

test('numbers to text', () => {
    for (let i = 0; i < ROUNDS * 5; i++) {
        const number = randomNumber();
        const handle = wasm.numberToString(number);
        same(text(handle), `${number}`, 'number', [number]);
        // The other direction is known as well.
        same(wasm.toNumber(store.getString(handle)), number === number ? number + 0 : 0, 'and back', [number]);
        collectSometimes();
    }
});

// Text that was used as a number becomes one if that makes no difference
const checkWithoutText = string => {
    const handle = new Existing(store.string(string));
    wasm.toNumber(handle);
    const result = wasm.withoutText(handle);
    const whole = wasm.withoutWholeText(handle);
    assert.ok(Number.isInteger(result) ? whole === result : whole !== whole, string);
    // Text looks like NaN here.
    if (result === result) assert.strictEqual(String(result), string);
    else {
        assert.ok(
            String(+string) !== string || string.replace(/[-.]/g, '').length > 15 || !/^-?[0-9.]+$/.test(string),
            string
        );
    }
};

test('text of numbers', () => {
    for (const string of [
        '0', '-0', '1', '9', '10', '007', '12', '999', '1023', '1024', '12.', '.5', '0.5', '-0.5', '-.5', '-', '1.50', '1.5',
        '100', '0.0000001', '0.000001', '1e3', ' 1', '1 ', '123456789012345', '1234567890123456', '-123456789.012345',
        '--1', '1.2.3', '', 'Infinity', 'NaN', '0x10', '00', '0.0', '-00.1', '4278190080'
    ]) checkWithoutText(string);
    for (let i = 0; i < ROUNDS; i++) {
        const number = (random() - 0.5) * (10 ** (int(18) - 6));
        checkWithoutText(String(number));
        checkWithoutText(number.toFixed(int(8)));
        checkWithoutText(String(Math.round(number)));
        // Not only random digits
        checkWithoutText(Array.from({length: int(8)}, () => pick(['0', '0', '1', '9', '.', '-', '5'])).join(''));
    }
});

test('text of the same numbers again', () => {
    const numbers = [1234, 1024, -0, NaN, 0.5, -1, 1e21, 123456789, 100000001, 2 ** 53, -Infinity];
    for (let i = 0; i < 2000; i++) numbers.push(i * 1000, i / 7);
    for (let round = 0; round < 3; round++) {
        for (const number of numbers) {
            const first = wasm.numberToString(number);
            const second = wasm.numberToString(number);
            assert.strictEqual(first, second);
            assert.strictEqual(store.getString(first), String(number));
        }
        // All handles can be used for something else now
        store.collect();
        for (let i = 0; i < 5000; i++) store.string(`something else ${i}`);
    }
});

test('text to numbers', () => {
    for (let i = 0; i < ROUNDS * 5; i++) {
        const string = randomNumericText();
        same(wasm.toNumberOrNaN(string), +string, 'toNumberOrNaN', [string]);
        same(wasm.toNumber(string), Cast.toNumber(string), 'toNumber', [string]);
        checkWithoutText(string);
        const comparable = Cast.compare(string, 0) === 0 ? 0 : (+string || NaN);
        same(wasm.toComparable(string) + 0, comparable, 'toComparable', [string]);
        collectSometimes();
    }
});

test('casts', () => {
    for (let i = 0; i < ROUNDS; i++) {
        const value = randomValue();
        same(text(wasm.toString(value)), `${value}`, 'toString', [value]);
        same(wasm.toBoolean(value), +Cast.toBoolean(value), 'toBoolean', [value]);
        same(wasm.toNumber(value), Cast.toNumber(value), 'toNumber', [value]);
        collectSometimes();
    }
    for (const value of [null, void 0, {}, [], [5], {toString: () => 'x'}]) {
        same(text(wasm.toString(value)), `${value}`, 'toString', [value]);
        same(wasm.toBoolean(value), +Cast.toBoolean(value), 'toBoolean', [value]);
        same(wasm.toNumber(value), Cast.toNumber(value), 'toNumber', [value]);
        same(text(wasm.join2(value, 'a')), `${value}a`, 'join2', [value]);
        same(wasm.equal(value, `${value}`), +(Cast.compare(value, `${value}`) === 0), 'equal', [value]);
    }
});

test('characters that never change their case', () => {
    const changes = new Set();
    for (let i = 0; i < 65536; i++) {
        const lower = String.fromCharCode(i).toLowerCase();
        if (lower === String.fromCharCode(i)) continue;
        changes.add(i);
        for (let j = 0; j < lower.length; j++) changes.add(lower.charCodeAt(j));
    }
    for (let i = 128; i < 65536; i++) {
        if (wasm.canHaveCase(i) === 0) assert.ok(!changes.has(i) && !(i >= 0xd800 && i < 0xe000), i.toString(16));
    }
    assert.strictEqual(wasm.canHaveCase('日'.charCodeAt(0)), 0);
    assert.strictEqual(wasm.canHaveCase('é'.charCodeAt(0)), 1);
});

test('comparisons', () => {
    for (let i = 0; i < ROUNDS * 5; i++) {
        const a = randomValue();
        const b = similar(a);
        const lowerA = `${a}`.toLowerCase();
        const lowerB = `${b}`.toLowerCase();
        same(wasm.equal(a, b), +(Cast.compare(a, b) === 0), 'equal', [a, b]);
        same(wasm.less(a, b), +(Cast.compare(a, b) < 0), 'less', [a, b]);
        same(wasm.greater(a, b), +(Cast.compare(a, b) > 0), 'greater', [a, b]);
        same(wasm.equalText(`${a}`, `${b}`), +(lowerA === lowerB), 'equalText', [a, b]);
        const order = lowerA === lowerB ? 0 : (lowerA < lowerB ? -1 : 1);
        same(Math.sign(wasm.compareText(`${a}`, `${b}`)), order, 'compareText', [a, b]);
        if (typeof b === 'string' && Number.isNaN(wasm.toComparable(b))) {
            same(wasm.equalToText(a, b), +(Cast.compare(a, b) === 0), 'equalToText', [a, b]);
            for (const [value, constant] of [[a, b], [a, b.substring(0, 1 + int(6))], [b.toUpperCase(), b]]) {
                const quick = quickText(constant);
                if (!quick || !Number.isNaN(wasm.toComparable(constant))) continue;
                same(
                    wasm.equalToASCII(value, constant, constant.length, quick.mask, quick.start),
                    +(Cast.compare(value, constant) === 0), 'equalToASCII', [value, constant]
                );
            }
        }
        collectSometimes();
    }
});

test('colors', () => {
    for (let i = 0; i < ROUNDS; i++) {
        let string = '#';
        for (let n = pick([6, 6, 6, 3, 3, int(10)]); n > 0; n--) string += pick([...'0123456789abcdefABCDEF']);
        if (int(4) === 0) string += pick(CHARACTERS);
        if (int(4) === 0) string = string.slice(0, -2) + pick(CHARACTERS) + pick(CHARACTERS);
        const value = int(4) ? string : randomValue();
        let expected = Cast.toNumber(value);
        if (typeof value === 'string' && value.startsWith('#')) {
            const rgb = Color.hexToRgb(value);
            expected = rgb ? Color.rgbToDecimal(rgb) : 0;
        }
        same(wasm.colorToNumber(value), expected, 'colorToNumber', [value]);
        const [r, g, b] = Cast.toRgbColorList(value);
        same(wasm.toColor(value), (r << 16) | (g << 8) | b, 'toColor', [value]);
        collectSometimes();
    }
});

test('finding items', () => {
    const header = store.alloc(L.LIST_SIZE);
    store.U32.fill(0, header >>> 2, (header + L.LIST_SIZE) >>> 2);
    for (let i = 0; i < ROUNDS / 10; i++) {
        const item = randomValue();
        const array = [];
        for (let n = int(24); n > 0; n--) array.push(pick([similar, randomValue])(item));
        const items = store.alloc(24 * 8);
        array.forEach((value, j) => store.write(items + (j * 8), value));
        store.U32[(header + L.LIST_DATA) >>> 2] = items;
        // Everything that changes items has to do this
        store.U32[(header + L.LIST_SEARCHES) >>> 2] = 0;
        // The first search only sees some of the items. Items that are added later don't need the line above.
        for (const length of [int(array.length + 1), array.length, array.length]) {
            store.U32[(header + L.LIST_LENGTH) >>> 2] = length;
            const expected = array.slice(0, length).findIndex(value => Cast.compare(value, item) === 0) + 1;
            same(wasm.listFind(header, item), expected, 'listFind', [item, length, ...array]);
            // Something else that can be in the same place of the table
            const other = pick([similar, randomValue])(item);
            const expectedOther = array.slice(0, length).findIndex(value => Cast.compare(value, other) === 0) + 1;
            same(wasm.listFind(header, other), expectedOther, 'listFind', [other, length, ...array]);
        }
        store.free(items);
        collectSometimes();
    }
});

test('contains', () => {
    for (let i = 0; i < ROUNDS * 2; i++) {
        const a = randomString();
        const start = int(a.length);
        let b = pick([a.slice(start, start + int(6)), randomText()]);
        if (int(3) === 0) b = pick([b.toLowerCase(), b.toUpperCase(), b + pick(CHARACTERS)]);
        const expected = +a.toLowerCase().includes(b.toLowerCase());
        same(wasm.containsText(a, b), expected, 'containsText', [a, b]);
        collectSometimes();
    }
});

test('letters', () => {
    for (let code = 0; code < 65536; code++) {
        same(text(wasm.character(code)), String.fromCharCode(code), 'character', [code]);
    }
    for (let i = 0; i < ROUNDS * 2; i++) {
        const string = randomString();
        const index = pick([int(string.length), string.length, -1, 2 ** 30, -(2 ** 31), 0]);
        same(text(wasm.letter(string, index)), string.charAt(index), 'letter', [string, index]);
        const expected = index >= 0 && index < string.length ? string.charCodeAt(index) : -1;
        same(wasm.letterCode(string, index), expected, 'letterCode', [string, index]);
        collectSometimes();
    }
});

test('joins', () => {
    // Keep strings in a list so that garbage collection has something to do
    const COUNT = 1000;
    const items = store.alloc(COUNT * 8);
    const header = store.alloc(L.LIST_SIZE);
    store.F64.fill(0, items >>> 3, (items >>> 3) + COUNT);
    store.U32[(header + L.LIST_DATA) >>> 2] = items;
    store.U32[(header + L.LIST_LENGTH) >>> 2] = COUNT;
    store.lists.push({_array: null, _address: header});
    /** @type {Array<string|null>} */
    const expected = new Array(COUNT).fill(null);
    const read = i => (expected[i] === null ? null : text(store.U32[(items + (i * 8)) >>> 2]));
    const existing = i => (expected[i] === null ? 0 : new Existing(store.U32[(items + (i * 8)) >>> 2]));

    const rounds = ROUNDS * 5;
    for (let i = 0; i < rounds; i++) {
        // A few of them get used all the time, so these get long
        const index = int(int(4) ? 10 : COUNT);
        const inputs = [];
        const strings = [];
        const count = int(3) ? 2 : 2 + int(7);
        for (let j = 0; j < count; j++) {
            const which = int(50) ? index : int(COUNT);
            if (which !== index || j === (int(20) ? 0 : 1)) {
                inputs.push(existing(which));
                strings.push(expected[which] === null ? '0' : expected[which]);
            } else {
                const value = randomValue();
                inputs.push(value);
                strings.push(`${value}`);
            }
        }
        const result = wasm[`join${count}`](...inputs);
        const string = strings.join('');
        same(text(result), string, 'join', strings);
        // Most strings start again before they get too long.
        const keep = string.length < pick([100, 1000, 10000, 100000, 100000, 100000]);
        expected[index] = keep ? string : null;
        store.U32[(items + (index * 8)) >>> 2] = keep ? result : 0;
        store.U32[(items + (index * 8) + 4) >>> 2] = keep ? L.TAG_STRING : 0;
        const chars = store.U32[(store.stringTable + (result << L.STRING_SHIFT) + L.STRING_CHARS) >>> 2];
        if (int(4) && result >= L.FIRST_FREE_HANDLE && chars !== 0) store.strings[result] = null;
        if (store.shouldCollect() || int(3000) === 0) {
            store.collect();
            for (let j = 0; j < COUNT; j++) same(read(j), expected[j], 'after collection', [j]);
        }
    }

    // One text that grows, without anything that remembers the old ones
    let handle = L.HANDLE_EMPTY;
    let string = '';
    for (let i = 0; i < ROUNDS; i++) {
        handle = wasm.join3(new Existing(handle), i, ',');
        string += `${i},`;
    }
    same(text(handle), string, 'growing', []);

    // Everything can be reused
    store.lists.pop();
    store.collect();
    const {top} = store.allocator;
    for (let i = 0; i < 10; i++) {
        for (let j = 0; j < 100; j++) {
            handle = L.HANDLE_EMPTY;
            for (let k = 0; k < 100; k++) handle = wasm.join3(new Existing(handle), randomText(), ',');
        }
        store.collect();
    }
    assert.ok(store.allocator.top - top < 2 ** 21, `memory grew by ${store.allocator.top - top}`);
});

test('usage of JavaScript', () => {
    if (process.env.SHOW) process.stdout.write(`${JSON.stringify(calls)}\n`);
});
