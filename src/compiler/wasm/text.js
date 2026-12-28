// @ts-check

const {I32, I64, F64, VOID, Label, op} = require('./encoder');
const {highWord, lowWord, boxString, stringEntry, storeArg, EMPTY} = require('./values');
const L = require('./layout');

/** @typedef {import('./encoder').Func} Func */

/**
 * @fileoverview Functions for text that are written in WebAssembly. See functions.js for how they are used.
 *
 * They do the same as JavaScript for everything they return a result for. What is rare and complicated, like changing
 * the case of characters that are not ASCII, is left to JavaScript.
 *
 * Anything that makes a string can move the string table, so addresses of entries are only valid until then.
 * Characters only move during garbage collection.
 */

/** Longest result of a join that is copied. Longer strings use the methods JavaScript engines have for long strings. */
const MAX_COPIED = 2000;
/** From this length on, text gets space to grow in when something is added to its end. */
const MIN_GROWABLE = 256;
/** Characters that the text of any number fits in */
const NUMBER_SPACE = 26;
/** Used as length of things that joins have to convert or get from JavaScript. Eight times this is still an i32. */
const NOT_IN_MEMORY = 2 ** 27;
/** How many strings one call can join */
const MAX_JOIN = 8;

const TEN_TO_8 = 100000000;

const CODE_0 = 48;
const CODE_PLUS = 43;
const CODE_MINUS = 45;
const CODE_DOT = 46;

/**
 * @param {any} condition code that leaves i32
 * @param {any[]} body
 */
const whileLoop = (condition, ...body) => {
    const start = new Label();
    const end = new Label();
    return op.block(end, VOID, op.loop(start, VOID, condition, op.i32eqz, op.brIf(end), body, op.br(start)));
};

/** @param {number} local */
const entryOf = local => stringEntry(op.get(local));

/**
 * @param {number} local
 * @param {number} amount
 */
const increase = (local, amount) => [op.get(local), op.i32(amount), op.i32add, op.set(local)];

/**
 * Change ASCII letters to lower case.
 * @param {number} from local variable with a character
 * @param {number} to local variable for the result
 */
const toLowerCase = (from, to) => [
    op.get(from), op.get(from), op.i32(65), op.i32sub, op.i32(26), op.i32ltu, op.i32(5), op.i32shl, op.i32or, op.set(to)
];

/**
 * @param {number} integer local variable with an integer below SMALL_INTEGERS
 * @returns {any} code that leaves the handle of its text
 */
const smallInteger = integer => [
    op.get(integer), op.i32(CODE_0), op.i32(L.HANDLE_INTEGERS),
    op.get(integer), op.i32(10), op.i32ltu, op.select, op.i32add
];

/** @param {any} exponent code for i32 */
const powerOf10 = exponent => [exponent, op.i32(3), op.i32shl, op.f64load(L.POWER_TABLE + (L.POWERS * 8))];

/**
 * Exact product of two numbers as sum of two numbers (Dekker). None of the numbers here are big enough to overflow.
 * @param {Func} f
 * @param {number} a local variable
 * @param {number} b local variable
 * @param {number} high local variable for the rounded product
 * @param {number} low local variable for what is missing
 */
const exactProduct = (f, a, b, high, low) => {
    const SPLIT = 134217729; // 2^27 + 1
    const aHigh = f.local(F64);
    const aLow = f.local(F64);
    const bHigh = f.local(F64);
    const bLow = f.local(F64);
    const split = (x, xHigh, xLow) => [
        op.get(x), op.f64(SPLIT), op.f64mul, op.tee(xHigh),
        op.get(xHigh), op.get(x), op.f64sub, op.f64sub, op.set(xHigh),
        op.get(x), op.get(xHigh), op.f64sub, op.set(xLow)
    ];
    return [
        split(a, aHigh, aLow), split(b, bHigh, bLow),
        op.get(a), op.get(b), op.f64mul, op.set(high),
        op.get(aHigh), op.get(bHigh), op.f64mul, op.get(high), op.f64sub,
        op.get(aHigh), op.get(bLow), op.f64mul, op.f64add,
        op.get(aLow), op.get(bHigh), op.f64mul, op.f64add,
        op.get(aLow), op.get(bLow), op.f64mul, op.f64add, op.set(low)
    ];
};

/** @param {number} x local variable */
const exponentOf = x => [
    highWord(op.get(x)), op.i32(20), op.i32shru, op.i32(0x7ff), op.i32and, op.i32(1023), op.i32sub
];

/**
 * @param {number} x local variable
 * @returns {any} code that leaves half of the distance to the next bigger 64 bit float
 */
const halfOfLastBit = x => [
    exponentOf(x), op.i32(1023 - 53), op.i32add, op.i64extendu, op.i64(52n), op.i64shl, op.f64reinterpret
];

/** @param {number} x local variable */
const isPowerOf2 = x => [op.get(x), op.i64reinterpret, op.i64(0xfffffffffffffn), op.i64and, op.i64eqz];

// Parts of appendText and appendCode. Their first parameter is a value, their last one the handle of a string that only
// that value uses, if it is the same.
const isOwned = [
    highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq, lowWord(op.get(0)), op.get(2), op.i32eq, op.i32and
];

/**
 * @param {number} entry local variable for the entry of the string
 * @param {number} end local variable for the end of its characters
 * @param {number} limit local variable for the end of the space after it
 * @param {Label} fail Goes there if there is no space after it or if something else remembers the string.
 */
const findEnd = (entry, end, limit, fail) => [
    entryOf(2), op.tee(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IN_JS | L.STRING_IS_REMEMBERED), op.i32and,
    op.brIf(fail),
    op.get(entry), op.i32load(L.STRING_CHARS),
    op.get(entry), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.set(end),
    // Another string might have used the space
    op.get(entry), op.i32load(L.STRING_BUFFER), op.tee(limit),
    op.if(VOID, [
        op.get(limit), op.i32load(L.BUFFER_USED), op.get(end), op.i32ne, op.brIf(fail),
        op.get(limit), op.i32load(L.BUFFER_LIMIT), op.set(limit)
    ], [
        op.i32(0), op.i32load(L.TEXT_TOP), op.get(end), op.i32ne, op.brIf(fail),
        op.i32(0), op.i32load(L.TEXT_END), op.set(limit)
    ])
];

/**
 * @param {number} entry local variable from findEnd
 * @param {number} newEnd local variable
 * @param {any} added code that leaves how many characters were added
 */
const moveEnd = (entry, newEnd, added) => [
    op.get(entry), op.get(entry), op.i32load(L.STRING_LENGTH), added, op.i32add, op.i32store(L.STRING_LENGTH),
    // It might have been converted to a number.
    op.get(entry), op.i32(0), op.i32store(L.STRING_FLAGS),
    op.get(entry), op.i32load(L.STRING_BUFFER),
    op.if(VOID, [
        op.get(entry), op.i32load(L.STRING_BUFFER), op.get(newEnd), op.i32store(L.BUFFER_USED)
    ], [op.i32(0), op.get(newEnd), op.i32store(L.TEXT_TOP)])
];

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: Func) => any}>} */
const functions = {
    // --- Making strings ---

    // (handle) -> address of characters
    chars: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const chars = f.local(I32);
            return [
                entryOf(0), op.i32load(L.STRING_CHARS), op.tee(chars), op.i32eqz,
                op.ifUnlikely(VOID, [op.get(0), op.call(m.js('flatten')), op.return]),
                op.get(chars)
            ];
        }
    },

    // (address of characters, length) -> handle
    newString: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const handle = f.local(I32);
            const entry = f.local(I32);
            return [
                op.i32(0), op.i32load(L.FREE_HANDLE), op.tee(handle), op.i32(0), op.i32load(L.FREE_HANDLES_END), op.i32eq,
                op.ifUnlikely(VOID, [
                    op.i32(0), op.i32load(L.FREE_RANGE), op.tee(handle), op.i32eqz,
                    op.if(VOID, [op.call(m.js('refillHandles')), op.set(handle)]),
                    op.i32(0), entryOf(handle), op.tee(entry), op.i32load(L.RANGE_END), op.i32store(L.FREE_HANDLES_END),
                    op.i32(0), op.get(entry), op.i32load(L.RANGE_NEXT), op.i32store(L.FREE_RANGE)
                ]),
                op.i32(0), op.get(handle), op.i32(1), op.i32add, op.i32store(L.FREE_HANDLE),
                entryOf(handle), op.tee(entry), op.get(1), op.i32store(L.STRING_LENGTH),
                op.get(entry), op.get(0), op.i32store(L.STRING_CHARS),
                op.get(entry), op.i32(0), op.i32store(L.STRING_BUFFER),
                op.get(entry), op.i32(0), op.i32store(L.STRING_FLAGS),
                op.get(handle)
            ];
        }
    },

    // (bytes) -> address to write new characters to
    startText: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const start = f.local(I32);
            return [
                op.i32(0), op.i32load(L.TEXT_TOP), op.i32(7), op.i32add, op.i32(-8), op.i32and, op.tee(start),
                op.get(0), op.i32add, op.i32(0), op.i32load(L.TEXT_END), op.i32gtu,
                op.ifUnlikely(VOID, [op.call(m.js('nextTextBlock')), op.return]),
                op.get(start)
            ];
        }
    },

    // (address from startText, address after the last character) -> handle
    finishText: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const length = f.local(I32);
            const code = f.local(I32);
            return [
                op.get(1), op.get(0), op.i32sub, op.i32(1), op.i32shru, op.tee(length), op.i32(2), op.i32ltu,
                op.ifUnlikely(VOID, [
                    op.get(length), op.i32eqz, op.if(VOID, [op.i32(L.HANDLE_EMPTY), op.return]),
                    op.get(0), op.i32load16u(), op.tee(code), op.i32(256), op.i32ltu,
                    op.if(VOID, [op.get(code), op.return])
                ]),
                op.i32(0), op.get(1), op.i32store(L.TEXT_TOP),
                op.get(0), op.get(length), op.call(m.use('newString'))
            ];
        }
    },

    // (to, from, length) -> address after the copy
    copyText: {
        params: [I32, I32, I32], results: [I32],
        make: (m, f) => {
            const end = f.local(I32);
            const loop = new Label();
            return [
                op.get(0), op.get(2), op.i32(1), op.i32shl, op.i32add, op.set(end),
                op.loop(loop, VOID,
                    op.get(0), op.get(1), op.i64load(), op.i64store(),
                    increase(1, 8),
                    op.get(0), op.i32(8), op.i32add, op.tee(0), op.get(end), op.i32ltu, op.brIf(loop)
                ),
                op.get(end)
            ];
        }
    },

    // --- Numbers to text ---

    // (address, number below 10^count, count of digits) -> address after them
    writeDigits: {
        params: [I32, I32, I32], results: [I32],
        make: (m, f) => {
            const end = f.local(I32);
            const at = f.local(I32);
            const rest = f.local(I32);
            const two = f.local(I32);
            const tens = f.local(I32);
            return [
                op.get(0), op.get(2), op.i32(1), op.i32shl, op.i32add, op.tee(end), op.set(at),
                whileLoop(
                    [op.get(2), op.i32(2), op.i32geu],
                    op.get(1), op.get(1), op.i32(100), op.i32divu, op.tee(rest), op.i32(100), op.i32mul, op.i32sub,
                    op.tee(two), op.i32(205), op.i32mul, op.i32(11), op.i32shru, op.set(tens),
                    op.get(rest), op.set(1),
                    increase(at, -4),
                    op.get(at),
                    op.get(two), op.get(tens), op.i32(10), op.i32mul, op.i32sub, op.i32(16), op.i32shl,
                    op.get(tens), op.i32or, op.i32((CODE_0 << 16) | CODE_0), op.i32or, op.i32store(),
                    increase(2, -2)
                ),
                op.get(2), op.if(VOID, [
                    op.get(0), op.get(1), op.i32(CODE_0), op.i32or, op.i32store16()
                ]),
                op.get(end)
            ];
        }
    },

    // (address, integer below 10^17) -> address after its digits
    writeInteger: {
        params: [I32, I64], results: [I32],
        make: (m, f) => {
            const n = f.local(I32);
            const count = f.local(I32);
            const limit = f.local(I32);
            const high = f.local(I64);
            const writeStart = [
                op.i32(1), op.set(count), op.i32(10), op.set(limit),
                // n is below 10^9
                whileLoop(
                    [op.get(n), op.get(limit), op.i32geu],
                    increase(count, 1),
                    op.get(limit), op.i32(10), op.i32mul, op.set(limit)
                ),
                op.get(0), op.get(n), op.get(count), op.call(m.use('writeDigits'))
            ];
            return [
                op.get(1), op.i64(BigInt(TEN_TO_8)), op.i64ltu,
                op.ifLikely(VOID, [op.get(1), op.i32wrap, op.set(n), writeStart, op.return]),
                op.get(1), op.i64(BigInt(TEN_TO_8)), op.i64divu, op.tee(high), op.i32wrap, op.set(n),
                writeStart,
                op.get(1), op.get(high), op.i64(BigInt(TEN_TO_8)), op.i64mul, op.i64sub, op.i32wrap,
                op.i32(8), op.call(m.use('writeDigits'))
            ];
        }
    },

    // (address, a, n, k): write n / 10^k, where k is not 0. a is nearly the same number and has the same integer part.
    writeDecimal: {
        params: [I32, F64, I64, I32], results: [I32],
        make: (m, f) => {
            const integer = f.local(I64);
            const high = f.local(I64);
            return [
                op.get(1), op.i64truncs, op.tee(integer), op.i64eqz,
                op.if(VOID, [
                    op.get(0), op.i32(CODE_0), op.i32store16(),
                    increase(0, 2)
                ], [
                    // Because a is at least 1, k is at most 16
                    op.get(2), op.get(integer), powerOf10(op.get(3)), op.i64truncs, op.i64mul, op.i64sub, op.set(2),
                    op.get(0), op.get(integer), op.call(m.use('writeInteger')), op.set(0)
                ]),
                op.get(0), op.i32(CODE_DOT), op.i32store16(),
                increase(0, 2),
                op.get(3), op.i32(8), op.i32gtu,
                op.if(VOID, [
                    op.get(0),
                    op.get(2), op.i64(BigInt(TEN_TO_8)), op.i64divu, op.tee(high), op.i32wrap,
                    op.get(3), op.i32(8), op.i32sub, op.call(m.use('writeDigits')), op.set(0),
                    op.get(2), op.get(high), op.i64(BigInt(TEN_TO_8)), op.i64mul, op.i64sub, op.set(2),
                    op.i32(8), op.set(3)
                ]),
                op.get(0), op.get(2), op.i32wrap, op.get(3), op.call(m.use('writeDigits'))
            ];
        }
    },

    // (address, number) -> address after its text. The same text that JavaScript makes: the shortest that is
    // converted back to the same number, and of those the closest one.
    writeNumber: {
        params: [I32, F64], results: [I32],
        make: (m, f) => {
            const start = f.local(I32);
            const a = f.local(F64);
            const power = f.local(F64);
            const scaled = f.local(F64);
            const rounded = f.local(F64);
            const low = f.local(F64);
            const k = f.local(I32);
            const n = f.local(I64);
            const short = f.local(I64);
            const last = f.local(I32);
            const fraction = f.local(F64);
            const distance = f.local(F64);
            const half = f.local(F64);
            const useJS = [op.get(start), op.get(1), op.call(m.js('writeNumber')), op.return];
            const setK = value => [value, op.set(k), powerOf10(op.get(k)), op.set(power)];
            /** @param {number} zeros */
            const removeZeros = zeros => [
                op.get(n), op.i64(BigInt(10 ** zeros)), op.i64remu, op.i64eqz,
                op.if(VOID, [
                    op.get(n), op.i64(BigInt(10 ** zeros)), op.i64divu, op.set(n),
                    increase(k, -zeros)
                ])
            ];
            return [
                op.get(0), op.set(start),
                op.get(1), op.f64abs, op.tee(a), op.f64(2 ** 53), op.f64lt, op.i32eqz,
                op.ifUnlikely(VOID, useJS),
                op.get(1), op.f64(0), op.f64lt,
                op.if(VOID, [op.get(0), op.i32(CODE_MINUS), op.i32store16(), increase(0, 2)]),
                op.get(a), op.f64trunc, op.get(a), op.f64eq,
                op.if(VOID, [
                    op.get(0), op.get(a), op.i64truncs, op.call(m.use('writeInteger')), op.return
                ]),
                // JavaScript uses exponents for those
                op.get(a), op.f64(1e-6), op.f64lt, op.ifUnlikely(VOID, useJS),

                op.get(a), op.f64(1e15), op.f64lt,
                op.ifLikely(VOID, [
                    // Different numbers with up to 15 digits are different 64 bit floats. So if this is one of them,
                    // multiplying it to get 15 digits before the point and rounding finds it.
                    // 1233 / 4096 is about log10(2), so k is either right or too big by 1.
                    setK([op.i32(14), exponentOf(a), op.i32(1233), op.i32mul, op.i32(12), op.i32shrs, op.i32sub]),
                    op.get(a), op.get(power), op.f64mul, op.tee(scaled), op.f64(1e15), op.f64ge,
                    op.if(VOID, [
                        setK([op.get(k), op.i32(1), op.i32sub]),
                        op.get(a), op.get(power), op.f64mul, op.set(scaled)
                    ]),
                    op.get(scaled), op.f64nearest, op.tee(rounded), op.get(power), op.f64div, op.get(a), op.f64eq,
                    op.if(VOID, [
                        op.get(rounded), op.i64truncs, op.set(n),
                        removeZeros(8), removeZeros(4), removeZeros(2), removeZeros(1),
                        op.get(0), op.get(a), op.get(n), op.get(k), op.call(m.use('writeDecimal')), op.return
                    ])
                ], [op.i32(-1), op.set(k)]),

                // It has 16 or 17 digits. Get 17 before the point, exactly. This is at least 2^53, so all digits after
                // the point are in low.
                setK([op.get(k), op.i32(2), op.i32add]),
                exactProduct(f, a, power, scaled, low),
                op.get(low), op.f64nearest, op.tee(rounded), op.i64truncs,
                op.get(scaled), op.i64truncs, op.i64add, op.set(n),
                op.get(low), op.get(rounded), op.f64sub, op.set(fraction),

                // The closest number with 16 digits, and how far away it is
                op.get(n), op.get(n), op.i64(10n), op.i64divu, op.tee(short), op.i64(10n), op.i64mul, op.i64sub,
                op.i32wrap, op.set(last),
                op.get(last), op.f64converts, op.get(fraction), op.f64add, op.tee(distance), op.f64(5), op.f64gt,
                op.if(VOID, [
                    op.get(short), op.i64(1n), op.i64add, op.set(short),
                    op.f64(10), op.get(distance), op.f64sub, op.set(distance)
                ]),
                // Everything closer than this is converted back to the same number. Leave the cases where it is hard
                // to say to JavaScript.
                halfOfLastBit(a), op.get(power), op.f64mul, op.set(half),
                op.get(distance), op.get(half), op.f64sub, op.f64abs, op.f64(1e-6), op.f64lt,
                op.get(distance), op.f64(5), op.f64eq, op.i32or,
                op.get(fraction), op.f64abs, op.f64(0.5), op.f64eq, op.i32or,
                isPowerOf2(a), op.i32or,
                op.ifUnlikely(VOID, useJS),
                op.get(distance), op.get(half), op.f64lt,
                op.if(VOID, [
                    op.get(short), op.set(n),
                    increase(k, -1)
                ]),
                op.get(0), op.get(a), op.get(n), op.get(k), op.call(m.use('writeDecimal'))
            ];
        }
    },

    // (number) -> handle
    numberToString: {
        params: [F64], results: [I32],
        make: (m, f) => {
            const start = f.local(I32);
            const handle = f.local(I32);
            const entry = f.local(I32);
            const integer = f.local(I32);
            const bits = f.local(I64);
            const known = f.local(I32);
            return [
                op.get(0), op.f64(0), op.f64ge, op.get(0), op.f64(L.SMALL_INTEGERS), op.f64lt, op.i32and,
                op.if(VOID, [
                    op.get(0), op.i32truncs, op.tee(integer), op.f64converts, op.get(0), op.f64eq,
                    op.if(VOID, [
                        smallInteger(integer), op.return
                    ])
                ]),
                // Projects often need the text of the same number again, for example to get each of its digits.
                op.get(0), op.i64reinterpret, op.tee(bits),
                op.get(bits), op.i64(32n), op.i64shru, op.i64xor, op.i32wrap,
                op.i32(0x9e3779b1), op.i32mul, op.i32(32 - Math.log2(L.KNOWN_NUMBERS_COUNT)), op.i32shru,
                op.i32(4), op.i32shl, op.tee(known),
                op.i64load(L.KNOWN_NUMBERS), op.get(bits), op.i64eq,
                op.if(VOID, [op.get(known), op.i32load(L.KNOWN_NUMBERS + 8), op.return]),

                op.i32((NUMBER_SPACE * 2) + 8), op.call(m.use('startText')), op.tee(start),
                op.get(start), op.get(0), op.call(m.use('writeNumber')),
                op.call(m.use('finishText')), op.set(handle),
                op.get(known), op.get(bits), op.i64store(L.KNOWN_NUMBERS),
                op.get(known), op.get(handle), op.i32store(L.KNOWN_NUMBERS + 8),
                op.get(0), op.get(0), op.f64eq,
                op.if(VOID, [
                    // The way back is already known
                    entryOf(handle), op.tee(entry), op.get(0), op.f64store(L.STRING_NUMBER),
                    op.get(entry), op.get(0), op.f64store(L.STRING_COMPARE),
                    op.get(entry), op.i32(L.STRING_PARSED), op.i32store(L.STRING_FLAGS)
                ]),
                op.get(handle)
            ];
        }
    },

    // (value) -> handle
    toString: {
        params: [F64], results: [I32],
        make: (m, f) => {
            const tag = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64ne,
                op.if(VOID, [
                    highWord(op.get(0)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
                    op.ifLikely(VOID, [lowWord(op.get(0)), op.return]),
                    op.get(tag), op.i32(L.TAG_BOOLEAN), op.i32eq,
                    op.if(VOID, [op.i32(L.HANDLE_FALSE), lowWord(op.get(0)), op.i32sub, op.return]),
                    op.get(tag), op.i32(L.TAG_OBJECT), op.i32eq,
                    op.if(VOID, [storeArg(0, op.get(0)), op.call(m.js('otherToString')), op.return])
                ]),
                op.get(0), op.call(m.use('numberToString'))
            ];
        }
    },

    // --- Text to numbers ---

    // (handle): fill in the numbers of a string
    parse: {
        params: [I32], results: [],
        make: (m, f) => {
            const entry = f.local(I32);
            const start = f.local(I32);
            const at = f.local(I32);
            const end = f.local(I32);
            const code = f.local(I32);
            const isNegative = f.local(I32);
            const digits = f.local(I32);
            const mark = f.local(I32);
            const k = f.local(I32);
            const exponent = f.local(I32);
            const isExponentNegative = f.local(I32);
            const n = f.local(I64);
            const result = f.local(F64);
            const power = f.local(F64);
            const high = f.local(F64);
            const low = f.local(F64);
            const correction = f.local(F64);
            const quotient = f.local(F64);
            const error = f.local(F64);
            const useJS = [op.get(0), op.call(m.js('parse')), op.return];

            const isNotAtEnd = [op.get(at), op.get(end), op.i32ltu];
            const loadCode = [op.get(at), op.i32load16u()];
            const isDigit = [loadCode, op.i32(CODE_0), op.i32sub, op.tee(code), op.i32(10), op.i32ltu];
            // There is always something readable after the last character, so this can look at it before checking.
            const readDigits = whileLoop(
                [isNotAtEnd, isDigit, op.i32and],
                op.get(n), op.i64(10n), op.i64mul, op.get(code), op.i64extendu, op.i64add, op.set(n),
                // Zeros at the start don't count
                op.get(digits), op.get(n), op.i64eqz, op.i32eqz, op.i32add, op.set(digits),
                increase(at, 2)
            );
            const done = value => [
                op.get(entry), value, op.f64store(L.STRING_NUMBER),
                op.get(entry), op.get(entry), op.f64load(L.STRING_NUMBER), op.f64store(L.STRING_COMPARE),
                op.get(entry), op.get(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_PARSED), op.i32or,
                op.i32store(L.STRING_FLAGS),
                op.return
            ];
            const withSign = value => [
                value, op.f64(-1), op.f64(1), op.get(isNegative), op.select, op.f64copysign
            ];
            const invalid = new Label();
            return [
                entryOf(0), op.tee(entry), op.i32load(L.STRING_LENGTH), op.tee(code),
                // Including empty text
                op.i32(1), op.i32sub, op.i32(400), op.i32geu,
                op.ifUnlikely(VOID, useJS),
                op.get(0), op.call(m.use('chars')), op.tee(start), op.tee(at),
                op.get(code), op.i32(1), op.i32shl, op.i32add, op.set(end),

                op.block(invalid, VOID,
                    loadCode, op.tee(code), op.i32(CODE_MINUS), op.i32eq, op.tee(isNegative),
                    op.get(code), op.i32(CODE_PLUS), op.i32eq, op.i32or,
                    op.if(VOID, increase(at, 2)),

                    op.get(at), op.set(mark),
                    readDigits,
                    op.get(at), op.get(mark), op.i32sub, op.set(mark),
                    isNotAtEnd, op.if(VOID, [
                        loadCode, op.i32(CODE_DOT), op.i32eq,
                        op.if(VOID, [
                            increase(at, 2),
                            op.get(mark), op.get(at), op.i32sub, op.set(mark),
                            op.get(at), op.set(k),
                            readDigits,
                            op.get(k), op.get(at), op.i32sub, op.i32(1), op.i32shrs, op.set(k),
                            op.get(mark), op.get(at), op.i32add, op.set(mark)
                        ])
                    ]),
                    // At least one digit is needed
                    op.get(mark), op.i32eqz, op.brIf(invalid),
                    isNotAtEnd, op.if(VOID, [
                        loadCode, op.i32(32), op.i32or, op.i32(101 /* e */), op.i32ne, op.brIf(invalid),
                        increase(at, 2),
                        // Numbers with nothing after the e are not valid
                        isNotAtEnd, op.i32eqz, op.brIf(invalid),
                        loadCode, op.tee(code), op.i32(CODE_MINUS), op.i32eq, op.tee(isExponentNegative),
                        op.get(code), op.i32(CODE_PLUS), op.i32eq, op.i32or,
                        op.if(VOID, [increase(at, 2), isNotAtEnd, op.i32eqz, op.brIf(invalid)]),
                        op.get(at), op.set(mark),
                        whileLoop(
                            [isNotAtEnd, isDigit, op.i32and],
                            op.get(exponent), op.i32(10), op.i32mul, op.get(code), op.i32add, op.set(exponent),
                            increase(at, 2)
                        ),
                        isNotAtEnd, op.brIf(invalid),
                        // More digits could overflow
                        op.get(at), op.get(mark), op.i32sub, op.i32(16), op.i32gtu, op.ifUnlikely(VOID, useJS),
                        op.get(k),
                        op.i32(0), op.get(exponent), op.i32sub, op.get(exponent), op.get(isExponentNegative),
                        op.select, op.i32add, op.set(k)
                    ]),

                    // The number is n * 10^k
                    op.get(digits), op.i32(18), op.i32gtu, op.ifUnlikely(VOID, useJS),
                    op.get(k), op.i32eqz, op.get(n), op.i64eqz, op.i32or,
                    op.if(VOID, done(withSign([op.get(n), op.f64convertsi64]))),
                    op.get(k), op.i32(22), op.i32add, op.i32(44), op.i32gtu, op.ifUnlikely(VOID, useJS),
                    op.get(n), op.i64(2n ** 53n), op.i64ltu,
                    op.ifLikely(VOID, [
                        // Both numbers are exact, so there is only one rounding.
                        op.get(k), op.i32(0), op.i32gts,
                        op.if(VOID, done(withSign(
                            [op.get(n), op.f64convertsi64, powerOf10(op.get(k)), op.f64mul]
                        ))),
                        done(withSign(
                            [op.get(n), op.f64convertsi64, powerOf10([op.i32(0), op.get(k), op.i32sub]), op.f64div]
                        ))
                    ]),
                    op.get(k), op.i32(0), op.i32gts, op.ifUnlikely(VOID, useJS),
                    // Divide, and calculate exactly how much is missing.
                    powerOf10([op.i32(0), op.get(k), op.i32sub]), op.set(power),
                    op.get(n), op.f64convertsi64, op.tee(result), op.get(power), op.f64div, op.set(quotient),
                    exactProduct(f, quotient, power, high, low),
                    op.get(result), op.get(high), op.f64sub, op.get(low), op.f64sub,
                    op.get(n), op.get(result), op.i64truncs, op.i64sub, op.f64convertsi64, op.f64add,
                    op.get(power), op.f64div, op.set(correction),
                    op.get(quotient), op.get(correction), op.f64add, op.set(result),
                    // What the last addition lost. If it is about half of the last bit, the rounding could be wrong.
                    op.get(quotient), op.get(result), op.f64sub, op.get(correction), op.f64add, op.f64abs, op.set(error),
                    halfOfLastBit(result), op.set(high),
                    op.get(error), op.get(high), op.f64sub, op.f64abs,
                    op.get(high), op.f64(1e-6), op.f64mul, op.f64lt,
                    isPowerOf2(result), op.i32or,
                    op.ifUnlikely(VOID, useJS),
                    done(withSign(op.get(result)))
                ),

                // There is something at this position that isn't part of a decimal number.
                isNotAtEnd,
                op.if(VOID, [
                    // Projects use 0x10 or 0b10 to convert numbers.
                    op.get(at), op.get(start), op.i32sub, op.i32(2), op.i32eq,
                    op.get(start), op.i32load16u(), op.i32(CODE_0), op.i32eq, op.i32and,
                    loadCode, op.i32(32), op.i32or, op.tee(code), op.i32(120 /* x */), op.i32eq,
                    op.get(code), op.i32(98 /* b */), op.i32eq, op.i32or,
                    op.get(code), op.i32(111 /* o */), op.i32eq, op.i32or, op.i32and,
                    op.if(VOID, [
                        op.get(0), op.get(at), op.get(end), op.call(m.use('parsePrefixed')),
                        op.if(VOID, op.return, useJS)
                    ]),
                    // Spaces, or things like \u2000
                    loadCode, op.tee(code), op.i32(33), op.i32sub, op.i32(127 - 33), op.i32geu,
                    // Infinity
                    op.get(code), op.i32(73), op.i32eq, op.i32or,
                    op.ifUnlikely(VOID, useJS)
                ]),
                op.get(entry), op.f64(0), op.f64store(L.STRING_NUMBER),
                op.get(entry), op.f64(NaN), op.f64store(L.STRING_COMPARE),
                op.get(entry), op.get(entry), op.i32load(L.STRING_FLAGS),
                op.i32(L.STRING_PARSED | L.STRING_IS_NAN), op.i32or, op.i32store(L.STRING_FLAGS)
            ];
        }
    },

    // (handle, address of its second character, end): fills in the numbers of a string like 0x10 or 0b10. Returns 0 and
    // does nothing if it is something else.
    parsePrefixed: {
        params: [I32, I32, I32], results: [I32],
        make: (m, f) => {
            const code = f.local(I32);
            const bits = f.local(I32);
            const n = f.local(I64);
            const entry = f.local(I32);
            const prefix = (letter, count) => [
                op.get(code), op.i32(letter.charCodeAt(0)), op.i32eq, op.if(VOID, [op.i32(count), op.set(bits)])
            ];
            const fail = [op.i32(0), op.return];
            return [
                op.get(1), op.i32load16u(), op.i32(32), op.i32or, op.set(code),
                prefix('x', 4), prefix('b', 1),
                op.get(bits), op.i32eqz, op.if(VOID, fail),
                increase(1, 2),
                // There has to be at least one digit, and the number has to be below 2^52.
                op.get(2), op.get(1), op.i32sub, op.i32(2), op.i32sub,
                op.i32((52 / 4) * 2), op.i32(52 * 2), op.get(bits), op.i32(4), op.i32eq, op.select, op.i32geu,
                op.if(VOID, fail),
                whileLoop(
                    [op.get(1), op.get(2), op.i32ltu],
                    op.get(1), op.i32load16u(), op.i32(CODE_0), op.i32sub, op.tee(code), op.i32(10), op.i32geu,
                    op.if(VOID, [
                        // a to f become 10 to 15
                        op.get(code), op.i32(CODE_0), op.i32add, op.i32(32), op.i32or, op.i32(97), op.i32sub,
                        op.tee(code), op.i32(6), op.i32geu, op.if(VOID, fail),
                        increase(code, 10)
                    ]),
                    op.get(code), op.get(bits), op.i32shru, op.if(VOID, fail),
                    op.get(n), op.get(bits), op.i64extendu, op.i64shl, op.get(code), op.i64extendu, op.i64or, op.set(n),
                    increase(1, 2)
                ),
                entryOf(0), op.tee(entry), op.get(n), op.f64convertsi64, op.f64store(L.STRING_NUMBER),
                op.get(entry), op.get(n), op.f64convertsi64, op.f64store(L.STRING_COMPARE),
                op.get(entry), op.get(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_PARSED), op.i32or,
                op.i32store(L.STRING_FLAGS),
                op.i32(1)
            ];
        }
    },

    // (handle) -> address of its entry, whose numbers are filled in
    parsedEntry: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                entryOf(0), op.tee(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_PARSED), op.i32and, op.i32eqz,
                op.if(VOID, [op.get(0), op.call(m.use('parse')), op.get(0), op.call(m.use('checkNumeric'))]),
                op.get(entry)
            ];
        }
    },

    // (handle of parsed text): sets STRING_IS_NUMBER if it is right. Numbers with up to 15 digits are written in only
    // one way by JavaScript if there are no zeros at the start or end that aren't needed.
    checkNumeric: {
        params: [I32], results: [],
        make: (m, f) => {
            const entry = f.local(I32);
            const at = f.local(I32);
            const end = f.local(I32);
            const code = f.local(I32);
            const point = f.local(I32);
            const digits = f.local(I32);
            const value = f.local(F64);
            const loadCode = [op.get(at), op.i32load16u()];
            const fail = op.return;
            return [
                entryOf(0), op.tee(entry), op.f64load(L.STRING_COMPARE), op.tee(value), op.get(value), op.f64ne,
                op.get(entry), op.i32load(L.STRING_LENGTH), op.i32(17), op.i32gtu, op.i32or,
                op.if(VOID, fail),
                op.get(0), op.call(m.use('chars')), op.tee(at),
                op.get(entry), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.set(end),
                loadCode, op.i32(CODE_MINUS), op.i32eq,
                op.if(VOID, [
                    increase(at, 2),
                    // -0 is written as 0.
                    op.get(value), op.f64(0), op.f64eq, op.if(VOID, fail)
                ]),
                // Not something like .5 or 007
                op.get(at), op.get(end), op.i32geu, op.if(VOID, fail),
                loadCode, op.i32(CODE_DOT), op.i32eq, op.if(VOID, fail),
                loadCode, op.i32(CODE_0), op.i32eq, op.get(at), op.i32(2), op.i32add, op.get(end), op.i32ltu, op.i32and,
                op.if(VOID, [
                    op.get(at), op.i32load16u(2), op.i32(CODE_DOT), op.i32ne, op.if(VOID, fail),
                    // Those are written like 1e-7.
                    op.get(value), op.f64abs, op.f64(1e-6), op.f64lt, op.if(VOID, fail)
                ]),
                whileLoop(
                    [op.get(at), op.get(end), op.i32ltu],
                    loadCode, op.tee(code), op.i32(CODE_DOT), op.i32eq,
                    op.if(VOID, [
                        op.get(point), op.if(VOID, fail),
                        op.i32(1), op.set(point)
                    ], [
                        op.get(code), op.i32(CODE_0), op.i32sub, op.i32(10), op.i32geu, op.if(VOID, fail),
                        increase(digits, 1)
                    ]),
                    increase(at, 2)
                ),
                op.get(digits), op.i32(15), op.i32gtu, op.if(VOID, fail),
                // Not something like 1. or 1.50
                op.get(point),
                op.get(code), op.i32(CODE_DOT), op.i32eq, op.get(code), op.i32(CODE_0), op.i32eq, op.i32or, op.i32and,
                op.if(VOID, fail),
                op.get(entry), op.get(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IS_NUMBER), op.i32or,
                op.i32store(L.STRING_FLAGS)
            ];
        }
    },

    // (address of a value) -> withoutText(value), which is also written to that address
    takeWithoutText: {
        params: [I32], results: [F64],
        make: (m, f) => {
            const value = f.local(F64);
            return [
                op.get(0), op.f64load(), op.call(m.use('withoutText')), op.tee(value), op.get(value), op.f64eq,
                op.if(VOID, [op.get(0), op.get(value), op.f64store(), op.get(value), op.return]),
                op.get(0), op.f64load()
            ];
        }
    },

    // (value) -> the same value, but text that was used as a number and makes no difference becomes a number.
    withoutText: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    stringEntry(lowWord(op.get(0))), op.tee(entry), op.i32load(L.STRING_FLAGS),
                    op.i32(L.STRING_IS_NUMBER), op.i32and,
                    op.if(VOID, [op.get(entry), op.f64load(L.STRING_NUMBER), op.return])
                ]),
                op.get(0)
            ];
        }
    },

    // Same as withoutText, but also for text like 1.50, which JavaScript would write in another way
    withoutSpelling: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    stringEntry(lowWord(op.get(0))), op.tee(entry), op.i32load(L.STRING_FLAGS),
                    op.i32(L.STRING_PARSED), op.i32and,
                    op.get(entry), op.f64load(L.STRING_COMPARE), op.f64abs, op.f64(Infinity), op.f64lt, op.i32and,
                    // -0 can't be saved in a project.
                    op.get(entry), op.i64load(L.STRING_NUMBER), op.i64(-(2n ** 63n)), op.i64ne, op.i32and,
                    op.if(VOID, [op.get(entry), op.f64load(L.STRING_NUMBER), op.return])
                ]),
                op.get(0)
            ];
        }
    },

    // Same as withoutText, but only for whole numbers
    withoutWholeText: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const value = f.local(F64);
            return [
                op.get(0), op.call(m.use('withoutText')), op.tee(value), op.f64trunc, op.get(value), op.f64eq,
                op.if(F64, op.get(value), op.get(0))
            ];
        }
    },

    // (value) -> number that stands for the color. Text can be like #123456 or #123.
    colorToNumber: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const at = f.local(I32);
            const left = f.local(I32);
            const isShort = f.local(I32);
            const digit = f.local(I32);
            const result = f.local(I32);
            const useJS = [storeArg(0, op.get(0)), op.call(m.js('colorToNumber')), op.return];
            return [
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32ne,
                op.if(VOID, [op.get(0), op.call(m.use('toNumber')), op.return]),
                lowWord(op.get(0)), op.call(m.use('chars')), op.tee(at), op.i32load16u(), op.i32(35 /* # */), op.i32ne,
                op.if(VOID, [op.get(0), op.call(m.use('toNumber')), op.return]),
                stringEntry(lowWord(op.get(0))), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32sub, op.tee(left),
                op.i32(3), op.i32eq, op.tee(isShort), op.get(left), op.i32(6), op.i32eq, op.i32or, op.i32eqz,
                op.ifUnlikely(VOID, useJS),
                whileLoop(
                    op.get(left),
                    increase(at, 2),
                    op.get(at), op.i32load16u(), op.tee(digit), op.i32(CODE_0), op.i32sub, op.i32(10), op.i32ltu,
                    op.if(VOID, [
                        increase(digit, -CODE_0)
                    ], [
                        // Subtracting the code of a leaves 0 to 5
                        op.get(digit), op.i32(32), op.i32or, op.i32(97), op.i32sub, op.tee(digit), op.i32(6),
                        op.i32geu, op.ifUnlikely(VOID, useJS),
                        increase(digit, 10)
                    ]),
                    op.get(result), op.i32(4), op.i32shl, op.get(digit), op.i32or, op.set(result),
                    op.get(isShort), op.if(VOID, [
                        op.get(result), op.i32(4), op.i32shl, op.get(digit), op.i32or, op.set(result)
                    ]),
                    increase(left, -1)
                ),
                op.get(result), op.f64convertu
            ];
        }
    },

    // (value) -> 0xRRGGBB, same as Cast.toRgbColorList
    toColor: {
        params: [F64], results: [I32],
        make: (m, f) => {
            const number = f.local(F64);
            return [
                op.get(0), op.call(m.use('colorToNumber')), op.tee(number), op.f64abs, op.f64(2 ** 53), op.f64lt,
                op.ifLikely(
                    I32, [op.get(number), op.i64truncs, op.i32wrap],
                    [storeArg(0, op.get(number)), op.call(m.js('toColor'))]
                ),
                op.i32(0xffffff), op.i32and
            ];
        }
    },

    // --- Joining ---

    // (value) -> how many characters it has at most, or NOT_IN_MEMORY
    textSize: {
        params: [F64], results: [I32],
        make: (m, f) => {
            const tag = f.local(I32);
            const entry = f.local(I32);
            const length = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64ne,
                op.if(VOID, [
                    highWord(op.get(0)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
                    op.ifLikely(VOID, [
                        stringEntry(lowWord(op.get(0))), op.tee(entry), op.i32load(L.STRING_LENGTH), op.set(length),
                        op.get(entry), op.i32load(L.STRING_CHARS), op.i32eqz,
                        op.ifUnlikely(VOID, [
                            op.get(length), op.i32(MAX_COPIED), op.i32gtu,
                            op.if(VOID, [op.i32(NOT_IN_MEMORY), op.return]),
                            lowWord(op.get(0)), op.call(m.js('flatten')), op.drop
                        ]),
                        op.get(length), op.i32(NOT_IN_MEMORY),
                        op.get(length), op.i32(NOT_IN_MEMORY), op.i32ltu, op.select, op.return
                    ]),
                    op.get(tag), op.i32(L.TAG_OBJECT), op.i32eq,
                    op.if(VOID, [op.i32(NOT_IN_MEMORY), op.return])
                ]),
                op.i32(NUMBER_SPACE)
            ];
        }
    },

    // (address, value for which textSize didn't return NOT_IN_MEMORY) -> address after its text
    writeText: {
        params: [I32, F64], results: [I32],
        make: (m, f) => {
            const tag = f.local(I32);
            const entry = f.local(I32);
            const copy = [
                op.get(0), op.get(entry), op.i32load(L.STRING_CHARS), op.get(entry), op.i32load(L.STRING_LENGTH),
                op.call(m.use('copyText')), op.return
            ];
            return [
                op.get(1), op.get(1), op.f64ne,
                op.if(VOID, [
                    highWord(op.get(1)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
                    op.ifLikely(VOID, [stringEntry(lowWord(op.get(1))), op.set(entry), copy]),
                    op.get(tag), op.i32(L.TAG_BOOLEAN), op.i32eq,
                    op.if(VOID, [
                        stringEntry([op.i32(L.HANDLE_FALSE), lowWord(op.get(1)), op.i32sub]), op.set(entry), copy
                    ])
                ]),
                op.get(0), op.get(1), op.call(m.use('writeNumber'))
            ];
        }
    },

    // (handle, how many characters will be added) -> address of its end if they can be written there, otherwise 0
    growText: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const buffer = f.local(I32);
            const end = f.local(I32);
            return [
                entryOf(0), op.tee(entry), op.i32load(L.STRING_BUFFER), op.tee(buffer),
                op.if(VOID, [
                    // Another string might have used the space after this one
                    op.get(entry), op.i32load(L.STRING_CHARS),
                    op.get(entry), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.tee(end),
                    op.get(buffer), op.i32load(L.BUFFER_USED), op.i32ne,
                    op.if(VOID, [op.i32(0), op.return]),
                    op.get(end), op.get(1), op.i32(1), op.i32shl, op.i32add, op.i32(8), op.i32add,
                    op.get(buffer), op.i32load(L.BUFFER_LIMIT), op.i32leu,
                    op.ifLikely(VOID, [op.get(end), op.return])
                ], [
                    // If it doesn't look like it is growing slowly, a normal copy is better.
                    op.get(1), op.i32(1), op.i32shl, op.get(entry), op.i32load(L.STRING_LENGTH), op.i32gtu,
                    op.if(VOID, [op.i32(0), op.return])
                ]),
                op.get(0), op.get(1), op.call(m.js('makeGrowable'))
            ];
        }
    },

    // (handle of a string that growText returned an address for, address after what was added) -> handle
    finishGrowing: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const start = f.local(I32);
            const buffer = f.local(I32);
            const result = f.local(I32);
            return [
                entryOf(0), op.tee(entry), op.i32load(L.STRING_BUFFER), op.tee(buffer),
                op.get(1), op.i32store(L.BUFFER_USED),
                op.get(entry), op.i32load(L.STRING_CHARS), op.tee(start),
                op.get(1), op.get(start), op.i32sub, op.i32(1), op.i32shru, op.call(m.use('newString')), op.set(result),
                entryOf(result), op.get(buffer), op.i32store(L.STRING_BUFFER),
                op.get(result)
            ];
        }
    },

    // appendText and appendCode are for blocks like "set x to (join x letter)". The result is always a string that nothing
    // else uses yet. If the last parameter is the handle that the last call returned, nothing else uses that one either.
    // Then it gets longer instead of making another string. See FunctionGenerator.append in wasmgen.js.

    // (value, value, handle) -> handle
    appendText: {
        params: [F64, F64, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const other = f.local(I32);
            const length = f.local(I32);
            const end = f.local(I32);
            const newEnd = f.local(I32);
            const limit = f.local(I32);
            const join = new Label();
            return [
                op.block(join, VOID,
                    isOwned, op.i32eqz, op.brIf(join),
                    highWord(op.get(1)), op.i32(L.TAG_STRING), op.i32ne, op.brIf(join),
                    stringEntry(lowWord(op.get(1))), op.tee(other), op.i32load(L.STRING_CHARS), op.i32eqz, op.brIf(join),
                    op.get(other), op.i32load(L.STRING_LENGTH), op.tee(length), op.i32(MAX_COPIED), op.i32gtu, op.brIf(join),
                    findEnd(entry, end, limit, join),
                    op.get(end), op.get(length), op.i32(1), op.i32shl, op.i32add, op.tee(newEnd),
                    op.i32(8), op.i32add, op.get(limit), op.i32gtu, op.brIf(join),
                    op.get(end), op.get(other), op.i32load(L.STRING_CHARS), op.get(length), op.call(m.use('copyText')), op.drop,
                    moveEnd(entry, newEnd, op.get(length)),
                    op.get(2), op.return
                ),
                op.get(0), op.get(1), op.call(m.use('join2'))
            ];
        }
    },

    // (value, character code or -1, handle) -> handle
    appendCode: {
        params: [F64, I32, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const end = f.local(I32);
            const newEnd = f.local(I32);
            const limit = f.local(I32);
            const join = new Label();
            return [
                op.block(join, VOID,
                    isOwned, op.i32eqz, op.brIf(join),
                    op.get(1), op.i32(-1), op.i32eq, op.brIfUnlikely(join),
                    findEnd(entry, end, limit, join),
                    op.get(end), op.i32(2), op.i32add, op.tee(newEnd),
                    op.i32(8), op.i32add, op.get(limit), op.i32gtu, op.brIf(join),
                    op.get(end), op.get(1), op.i32store16(),
                    moveEnd(entry, newEnd, op.i32(1)),
                    op.get(2), op.return
                ),
                op.get(0),
                op.get(1), op.i32(-1), op.i32eq,
                op.if(F64, EMPTY, boxString([op.get(1), op.call(m.use('character'))])),
                op.call(m.use('join2'))
            ];
        }
    },

    // --- Letters ---

    // (code) -> handle
    character: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const start = f.local(I32);
            return [
                op.get(0), op.i32(256), op.i32ltu,
                op.ifLikely(VOID, [op.get(0), op.return]),
                op.i32(8), op.call(m.use('startText')), op.tee(start), op.get(0), op.i32store16(),
                op.get(start), op.get(start), op.i32(2), op.i32add, op.call(m.use('finishText'))
            ];
        }
    },

    // (code or -1) -> handle
    characterOrNothing: {
        params: [I32], results: [I32],
        make: m => [
            op.get(0), op.i32(-1), op.i32eq,
            op.if(I32, op.i32(L.HANDLE_EMPTY), [op.get(0), op.call(m.use('character'))])
        ]
    },

    // (handle, index starting at 0) -> code, -1 if there is no such character
    letterCode: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const chars = f.local(I32);
            return [
                op.get(1), entryOf(0), op.tee(entry), op.i32load(L.STRING_LENGTH), op.i32geu,
                op.ifUnlikely(VOID, [op.i32(-1), op.return]),
                op.get(entry), op.i32load(L.STRING_CHARS), op.tee(chars), op.i32eqz,
                op.ifUnlikely(VOID, [op.get(0), op.get(1), op.call(m.js('letterCode')), op.return]),
                op.get(chars), op.get(1), op.i32(1), op.i32shl, op.i32add, op.i32load16u()
            ];
        }
    },

    // (handle, index starting at 0) -> handle
    letter: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const code = f.local(I32);
            return [
                op.get(0), op.get(1), op.call(m.use('letterCode')), op.tee(code), op.i32(256), op.i32ltu,
                op.ifLikely(VOID, [op.get(code), op.return]),
                op.get(code), op.i32(-1), op.i32eq,
                op.if(I32, op.i32(L.HANDLE_EMPTY), [op.get(code), op.call(m.use('character'))])
            ];
        }
    },

    // --- Comparing ---

    // Two handles
    equalText: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const a = f.local(I32);
            const b = f.local(I32);
            const lengthA = f.local(I32);
            const lengthB = f.local(I32);
            const end = f.local(I32);
            const codeA = f.local(I32);
            const codeB = f.local(I32);
            const seen = f.local(I32);
            const isDifferent = f.local(I32);
            return [
                op.get(0), op.get(1), op.i32eq, op.if(VOID, [op.i32(1), op.return]),
                op.get(0), op.call(m.use('chars')), op.set(a),
                op.get(1), op.call(m.use('chars')), op.set(b),
                entryOf(0), op.i32load(L.STRING_LENGTH), op.set(lengthA),
                entryOf(1), op.i32load(L.STRING_LENGTH), op.set(lengthB),
                op.get(a),
                op.get(lengthA), op.get(lengthB), op.get(lengthA), op.get(lengthB), op.i32ltu, op.select,
                op.i32(1), op.i32shl, op.i32add, op.set(end),
                whileLoop(
                    [op.get(a), op.get(end), op.i32ltu],
                    op.get(a), op.i32load16u(), op.set(codeA),
                    op.get(b), op.i32load16u(), op.set(codeB),
                    op.get(codeA), op.get(codeB), op.i32or, op.i32(128), op.i32geu,
                    op.ifUnlikely(VOID, [
                        op.get(codeA), op.call(m.use('canHaveCase')), op.get(codeB), op.call(m.use('canHaveCase')),
                        op.i32or, op.get(seen), op.i32or, op.set(seen)
                    ]),
                    op.get(codeA), op.get(codeB), op.i32ne,
                    op.if(VOID, [
                        op.i32(1), op.set(isDifferent),
                        toLowerCase(codeA, codeA), toLowerCase(codeB, codeB),
                        op.get(codeA), op.get(codeB), op.i32ne,
                        op.if(VOID, [
                            // Until here everything was simple, or JavaScript has to decide.
                            op.get(seen), op.i32eqz,
                            op.ifLikely(VOID, [op.i32(0), op.return]),
                            op.get(0), op.get(1), op.call(m.js('equalText')), op.return
                        ])
                    ]),
                    increase(a, 2), increase(b, 2)
                ),
                op.get(seen),
                op.get(lengthA), op.get(lengthB), op.i32ne, op.get(isDifferent), op.i32or, op.i32and,
                op.ifUnlikely(VOID, [op.get(0), op.get(1), op.call(m.js('equalText')), op.return]),
                op.get(lengthA), op.get(lengthB), op.i32eq
            ];
        }
    },

    // (UTF-16 code unit) -> 0 if it can't change when converting to lower case and nothing else becomes it, or if it is
    // ASCII, for which toLowerCase() exists
    canHaveCase: {
        params: [I32], results: [I32],
        make: () => {
            // Most languages without upper case, and symbols
            const ranges = [
                [0, 0x7f], [0x588, 0x109f], [0x13fe, 0x1c7f], [0x2185, 0x24b5], [0x24ea, 0x2bff], [0x2d2e, 0xa63f],
                [0xabc0, 0xd7ff], [0xe000, 0xfaff]
            ];
            return [
                ranges.map(([from, to]) => [
                    op.get(0), op.i32(from), op.i32sub, op.i32(to - from), op.i32leu,
                    op.if(VOID, [op.i32(0), op.return])
                ]),
                op.i32(1)
            ];
        }
    },

    // Two handles -> negative if the first one comes first, 0 if they are equal, positive otherwise
    compareText: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const a = f.local(I32);
            const b = f.local(I32);
            const lengthA = f.local(I32);
            const lengthB = f.local(I32);
            const end = f.local(I32);
            const codeA = f.local(I32);
            const codeB = f.local(I32);
            return [
                op.get(0), op.call(m.use('chars')), op.set(a),
                op.get(1), op.call(m.use('chars')), op.set(b),
                entryOf(0), op.i32load(L.STRING_LENGTH), op.set(lengthA),
                entryOf(1), op.i32load(L.STRING_LENGTH), op.set(lengthB),
                op.get(a),
                op.get(lengthA), op.get(lengthB), op.get(lengthA), op.get(lengthB), op.i32ltu, op.select,
                op.i32(1), op.i32shl, op.i32add, op.set(end),
                whileLoop(
                    [op.get(a), op.get(end), op.i32ltu],
                    op.get(a), op.i32load16u(), op.set(codeA),
                    op.get(b), op.i32load16u(), op.set(codeB),
                    op.get(codeA), op.get(codeB), op.i32or, op.i32(128), op.i32geu,
                    op.ifUnlikely(VOID, [
                        op.get(codeA), op.call(m.use('canHaveCase')), op.get(codeB), op.call(m.use('canHaveCase')),
                        op.i32or,
                        op.if(VOID, [op.get(0), op.get(1), op.call(m.js('compareText')), op.return])
                    ]),
                    toLowerCase(codeA, codeA), toLowerCase(codeB, codeB),
                    op.get(codeA), op.get(codeB), op.i32ne,
                    op.if(VOID, [op.get(codeA), op.get(codeB), op.i32sub, op.return]),
                    increase(a, 2), increase(b, 2)
                ),
                op.get(lengthA), op.get(lengthB), op.i32sub
            ];
        }
    },

    // (handle, handle) -> whether the first one contains the second one
    containsText: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const at = f.local(I32);
            const end = f.local(I32);
            const text = f.local(I32);
            const length = f.local(I32);
            const first = f.local(I32);
            const other = f.local(I32);
            const offset = f.local(I32);
            const code = f.local(I32);
            const caseBit = f.local(I32);
            const pattern = f.local(I64);
            const caseBits = f.local(I64);
            const four = f.local(I64);
            const search = new Label();
            const next = new Label();
            const EACH = 0x0001000100010001n;
            const useJS = [op.get(0), op.get(1), op.call(m.js('containsText')), op.return];
            const checkCase = local => [
                op.get(local), op.i32(128), op.i32geu,
                op.ifUnlikely(VOID, [op.get(local), op.call(m.use('canHaveCase')), op.if(VOID, useJS)])
            ];
            return [
                op.get(1), op.i32(L.HANDLE_EMPTY), op.i32eq, op.if(VOID, [op.i32(1), op.return]),
                // JavaScript is faster with long strings if it has them already.
                entryOf(0), op.i32load(L.STRING_LENGTH), op.i32(MAX_COPIED), op.i32gtu,
                entryOf(0), op.i32load(L.STRING_CHARS), op.i32eqz, op.i32and,
                op.ifUnlikely(VOID, useJS),
                op.get(1), op.call(m.use('chars')), op.set(text),
                entryOf(1), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.set(length),
                op.get(0), op.call(m.use('chars')), op.tee(at),
                entryOf(0), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.set(end),
                op.get(text), op.i32load16u(), op.set(first), checkCase(first), toLowerCase(first, first),
                // ASCII letters are the same in both cases except for this bit.
                op.get(first), op.i32(97), op.i32sub, op.i32(26), op.i32ltu, op.i32(5), op.i32shl, op.tee(caseBit),
                op.i64extendu, op.i64(EACH), op.i64mul, op.set(caseBits),
                op.get(first), op.i64extendu, op.i64(EACH), op.i64mul, op.set(pattern),
                op.loop(search, VOID, op.block(next, VOID,
                    // Skip ASCII characters that are different from the first one, if possible four at once.
                    op.get(first), op.i32(128), op.i32ltu, op.if(VOID, [
                        whileLoop(
                            [
                                op.get(at), op.i32(8), op.i32add, op.get(end), op.i32leu,
                                op.if(I32, [
                                    op.get(at), op.i64load(), op.tee(four), op.i64(0xff80n * EACH), op.i64and,
                                    // This has the highest bit of a character if it is 0 and all others are ASCII.
                                    op.get(four), op.get(caseBits), op.i64or, op.get(pattern), op.i64xor, op.set(four),
                                    op.i64(0x8000n * EACH), op.get(four), op.i64sub, op.i64(0x8000n * EACH), op.i64and,
                                    op.i64or, op.i64eqz
                                ], [op.i32(0)])
                            ],
                            increase(at, 8)
                        ),
                        whileLoop(
                            [
                                op.get(at), op.get(end), op.i32ltu,
                                op.if(I32, [
                                    op.get(at), op.i32load16u(), op.tee(code), op.i32(128), op.i32ltu,
                                    op.get(code), op.get(caseBit), op.i32or, op.get(first), op.i32ne, op.i32and
                                ], [op.i32(0)])
                            ],
                            increase(at, 2)
                        )
                    ]),
                    op.get(at), op.get(end), op.i32geu, op.if(VOID, [op.i32(0), op.return]),
                    op.get(at), op.i32load16u(), op.set(code), checkCase(code), toLowerCase(code, code),
                    op.get(code), op.get(first), op.i32ne, op.brIf(next),
                    op.i32(2), op.set(offset),
                    whileLoop(
                        [op.get(offset), op.get(length), op.i32ltu],
                        // Even if the rest is too short, something with an unusual case could change that.
                        op.get(text), op.get(offset), op.i32add, op.i32load16u(), op.set(other),
                        checkCase(other), toLowerCase(other, other),
                        op.get(at), op.get(offset), op.i32add, op.get(end), op.i32geu, op.brIf(next),
                        op.get(at), op.get(offset), op.i32add, op.i32load16u(), op.set(code),
                        checkCase(code), toLowerCase(code, code),
                        op.get(code), op.get(other), op.i32ne, op.brIf(next),
                        increase(offset, 2)
                    ),
                    op.i32(1), op.return
                ), increase(at, 2), op.br(search)),
                op.unreachable
            ];
        }
    },

    // (handle, character code or -1) -> whether the text contains this character. -1 stands for empty text. If the text is
    // short, this fills in LETTER_SETS.
    containsCode: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            const at = f.local(I32);
            const end = f.local(I32);
            const code = f.local(I32);
            const set = f.local(I32);
            const bits = [f.local(I64), f.local(I64)];
            const other = new Label();
            const bit = local => [op.i64(1n), op.get(local), op.i64extendu, op.i64shl];
            return [
                op.block(other, VOID,
                    // This also is -1.
                    op.get(1), op.i32(128), op.i32geu, op.brIf(other),
                    entryOf(0), op.tee(entry), op.i32load(L.STRING_CHARS), op.tee(at), op.i32eqz, op.brIf(other),
                    op.get(entry), op.i32load(L.STRING_LENGTH), op.tee(end), op.i32(64), op.i32gtu, op.brIf(other),
                    op.get(at), op.get(end), op.i32(1), op.i32shl, op.i32add, op.set(end),
                    whileLoop(
                        [op.get(at), op.get(end), op.i32ltu],
                        op.get(at), op.i32load16u(), op.tee(code), op.i32(128), op.i32geu, op.brIf(other),
                        toLowerCase(code, code),
                        // Shifting uses the lower 6 bits.
                        op.get(code), op.i32(64), op.i32ltu,
                        op.if(VOID, [
                            op.get(bits[0]), bit(code), op.i64or, op.set(bits[0])
                        ], [
                            op.get(bits[1]), bit(code), op.i64or, op.set(bits[1]),
                            // Upper case letters are 32 below lower case ones.
                            op.get(code), op.i32(97), op.i32sub, op.i32(26), op.i32ltu,
                            op.if(VOID, [
                                increase(code, -32),
                                op.get(bits[1]), bit(code), op.i64or, op.set(bits[1])
                            ])
                        ]),
                        increase(at, 2)
                    ),
                    op.get(0), op.i32(L.LETTER_SETS_COUNT - 1), op.i32and, op.i32(5), op.i32shl, op.tee(set),
                    op.get(0), op.i32store(L.LETTER_SETS),
                    op.get(set), op.get(bits[0]), op.i64store(L.LETTER_SETS + 8),
                    op.get(set), op.get(bits[1]), op.i64store(L.LETTER_SETS + 16),
                    op.get(entry), op.get(entry), op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IS_REMEMBERED), op.i32or,
                    op.i32store(L.STRING_FLAGS),
                    op.get(bits[0]), op.get(bits[1]), op.get(1), op.i32(64), op.i32ltu, op.select,
                    op.get(1), op.i64extendu, op.i64shru, op.i32wrap, op.i32(1), op.i32and, op.return
                ),
                op.get(1), op.i32(-1), op.i32eq, op.if(VOID, [op.i32(1), op.return]),
                op.get(0), op.get(1), op.call(m.use('character')), op.call(m.use('containsText'))
            ];
        }
    },

    // (handle, character code) -> whether the text contains this ASCII character, which can't be a letter. No other character
    // has it as its lower case.
    containsExactly: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const at = f.local(I32);
            const end = f.local(I32);
            const pattern = f.local(I64);
            const four = f.local(I64);
            const EACH = 0x0001000100010001n;
            return [
                entryOf(0), op.i32load(L.STRING_CHARS), op.tee(at), op.i32eqz,
                op.if(VOID, [
                    op.get(0), op.get(1), op.call(m.use('character')), op.call(m.use('containsText')), op.return
                ]),
                op.get(at), entryOf(0), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.set(end),
                op.get(1), op.i64extendu, op.i64(EACH), op.i64mul, op.set(pattern),
                whileLoop(
                    [op.get(at), op.i32(8), op.i32add, op.get(end), op.i32leu],
                    op.get(at), op.i64load(), op.get(pattern), op.i64xor, op.tee(four), op.i64(EACH), op.i64sub,
                    // This has the highest bit of the first character that became 0.
                    op.get(four), op.i64(-1n), op.i64xor, op.i64and, op.i64(0x8000n * EACH), op.i64and, op.i64eqz,
                    op.i32eqz, op.if(VOID, [op.i32(1), op.return]),
                    increase(at, 8)
                ),
                whileLoop(
                    [op.get(at), op.get(end), op.i32ltu],
                    op.get(at), op.i32load16u(), op.get(1), op.i32eq, op.if(VOID, [op.i32(1), op.return]),
                    increase(at, 2)
                ),
                op.i32(0)
            ];
        }
    },

    // (handle, handle) -> are they identical? Unlike equalText, this cares about upper case.
    isSameName: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const a = f.local(I32);
            const b = f.local(I32);
            const end = f.local(I32);
            const next = new Label();
            const length = handle => [stringEntry(op.get(handle)), op.i32load(L.STRING_LENGTH)];
            return [
                op.get(0), op.get(1), op.i32eq, op.if(VOID, [op.i32(1), op.return]),
                length(0), length(1), op.i32ne, op.if(VOID, [op.i32(0), op.return]),
                length(0), op.i32eqz, op.if(VOID, [op.i32(1), op.return]),
                op.get(1), op.call(m.use('chars')), op.set(b),
                op.get(0), op.call(m.use('chars')), op.tee(a),
                length(0), op.i32(1), op.i32shl, op.i32add, op.set(end),
                op.loop(next, VOID,
                    op.get(a), op.i32load16u(), op.get(b), op.i32load16u(), op.i32ne,
                    op.if(VOID, [op.i32(0), op.return]),
                    op.get(b), op.i32(2), op.i32add, op.set(b),
                    op.get(a), op.i32(2), op.i32add, op.tee(a), op.get(end), op.i32ltu, op.brIf(next)
                ),
                op.i32(1)
            ];
        }
    },

    // (handle) -> number that is the same for identical text. Only looks at the last characters of long text.
    hashText: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const chars = f.local(I32);
            const at = f.local(I32);
            const hash = f.local(I32);
            return [
                entryOf(0), op.i32load(L.STRING_LENGTH), op.tee(hash), op.i32eqz, op.if(VOID, [op.i32(0), op.return]),
                op.get(0), op.call(m.use('chars')), op.tee(chars), op.get(hash), op.i32(1), op.i32shl, op.i32add, op.set(at),
                op.get(hash), op.i32(32), op.i32gtu,
                op.if(VOID, [op.get(at), op.i32(64), op.i32sub, op.set(chars)]),
                whileLoop(
                    [op.get(at), op.get(chars), op.i32gtu],
                    increase(at, -2),
                    op.get(hash), op.i32(0x01000193), op.i32mul, op.get(at), op.i32load16u(), op.i32xor, op.set(hash)
                ),
                op.get(hash)
            ];
        }
    },

    // (address of first item, end of items, text that isn't a number) -> address of the first item that is equal to it,
    // or the end
    findText: {
        params: [I32, I32, F64], results: [I32],
        make: (m, f) => {
            const length = f.local(I32);
            const chars = f.local(I32);
            const i = f.local(I32);
            const isSimple = f.local(I32);
            const item = f.local(F64);
            const entry = f.local(I32);
            const itemChars = f.local(I32);
            const code = f.local(I32);
            const last = f.local(I32);
            const compare = [
                op.get(item), op.get(2), op.call(m.use('equal')), op.if(VOID, [op.get(0), op.return])
            ];
            return [
                stringEntry(lowWord(op.get(2))), op.i32load(L.STRING_LENGTH), op.set(length),
                // If nothing in this text can have upper case except for ASCII letters, text that is equal has the same length
                // and the same last character.
                lowWord(op.get(2)), op.call(m.use('chars')), op.set(chars),
                op.i32(1), op.set(isSimple),
                whileLoop(
                    [op.get(i), op.get(length), op.i32ltu, op.get(isSimple), op.i32and],
                    op.get(chars), op.i32load16u(), op.tee(last), op.call(m.use('canHaveCase')), op.i32eqz, op.set(isSimple),
                    increase(chars, 2), increase(i, 1)
                ),
                whileLoop(
                    [op.get(0), op.get(1), op.i32ne],
                    op.get(0), op.f64load(), op.tee(item), op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz,
                    op.if(VOID, [
                        op.get(item), op.i64reinterpret, op.get(2), op.i64reinterpret, op.i64eq,
                        op.if(VOID, [op.get(0), op.return]),
                        highWord(op.get(item)), op.i32(L.TAG_STRING), op.i32eq, op.get(isSimple), op.i32and,
                        op.if(VOID, [
                            stringEntry(lowWord(op.get(item))), op.tee(entry), op.i32load(L.STRING_LENGTH),
                            op.get(length), op.i32eq,
                            // Often items only differ in their last character.
                            op.get(entry), op.i32load(L.STRING_CHARS), op.tee(itemChars),
                            op.if(I32, [
                                op.get(itemChars), op.get(length), op.i32(1), op.i32shl, op.i32add, op.i32(2),
                                op.i32sub, op.i32load16u(), op.tee(code), op.get(last), op.i32xor,
                                op.i32(~32), op.i32and, op.i32eqz,
                                // Lower case of the sign of the unit kelvin is k.
                                op.get(code), op.i32(0x212a), op.i32eq, op.i32or
                            ], op.i32(1)), op.i32and,
                            op.if(VOID, [
                                lowWord(op.get(item)), lowWord(op.get(2)), op.call(m.use('equalText')),
                                op.if(VOID, [op.get(0), op.return])
                            ])
                        ], compare)
                    ]),
                    increase(0, 8)
                ),
                op.get(1)
            ];
        }
    },

    // (handle) -> Scratch's conversion to boolean
    textToBoolean: {
        params: [I32], results: [I32],
        make: m => [
            op.get(0), op.i32(L.HANDLE_EMPTY), op.i32eq, op.get(0), op.i32(CODE_0), op.i32eq, op.i32or,
            op.if(VOID, [op.i32(0), op.return]),
            entryOf(0), op.i32load(L.STRING_LENGTH), op.i32(5), op.i32ne,
            op.if(VOID, [op.i32(1), op.return]),
            op.get(0), op.i32(L.HANDLE_FALSE), op.call(m.use('equalText')), op.i32eqz
        ]
    }
};

/**
 * join2 to join8 take values and return a handle. They make only one string.
 * @param {number} count
 */
const makeJoin = count => ({
    params: new Array(count).fill(F64),
    results: [I32],
    make: (m, f) => {
        const first = f.local(I32);
        const rest = f.local(I32);
        const at = f.local(I32);
        const start = f.local(I32);
        const others = [];
        for (let i = 1; i < count; i++) others.push(i);
        const write = i => [op.get(at), op.get(i), op.call(m.use('writeText')), op.set(at)];

        // The usual case, short strings that are in memory, without any calls
        const general = new Label();
        const all = [0, ...others];
        const entries = all.map(() => f.local(I32));
        const from = f.local(I32);
        const end = f.local(I32);
        const isAtEnd = f.local(I32);
        const copy = i => {
            const loop = new Label();
            return [
                op.get(entries[i]), op.i32load(L.STRING_CHARS), op.set(from),
                op.get(at), op.get(entries[i]), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.set(end),
                op.loop(loop, VOID,
                    op.get(at), op.get(from), op.i64load(), op.i64store(),
                    increase(from, 8),
                    op.get(at), op.i32(8), op.i32add, op.tee(at), op.get(end), op.i32ltu, op.brIf(loop)
                ),
                op.get(end), op.set(at)
            ];
        };
        const quick = op.block(general, VOID,
            // Get handles before the entries, so that everything that can fail comes first
            all.map(i => [
                op.get(i), op.get(i), op.f64eq,
                op.if(I32, [
                    op.get(i), op.i32truncs, op.tee(first), op.i32(L.SMALL_INTEGERS), op.i32ltu,
                    op.get(first), op.f64converts, op.get(i), op.f64eq, op.i32and, op.i32eqz, op.brIf(general),
                    smallInteger(first)
                ], [
                    highWord(op.get(i)), op.i32(L.TAG_STRING), op.i32ne, op.brIf(general),
                    lowWord(op.get(i))
                ]),
                op.set(entries[i])
            ]),
            all.map(i => [
                entryOf(entries[i]), op.tee(entries[i]), op.i32load(L.STRING_CHARS), op.i32eqz,
                op.brIf(general)
            ]),
            // Strings with less than two characters have fixed handles.
            all.map((i, j) => [op.get(entries[i]), op.i32load(L.STRING_LENGTH), j === 0 ? [] : op.i32add]), op.tee(first),
            op.i32(2), op.i32sub, op.i32(MIN_GROWABLE - 2), op.i32geu, op.brIf(general),
            // Projects often make text by adding letters one after another. If nothing was written since the first
            // string, the others can simply go after it.
            op.get(entries[0]), op.i32load(L.STRING_CHARS), op.tee(start),
            op.get(entries[0]), op.i32load(L.STRING_LENGTH), op.i32(1), op.i32shl, op.i32add, op.tee(at),
            op.i32(0), op.i32load(L.TEXT_TOP), op.i32eq, op.tee(isAtEnd), op.i32eqz,
            op.if(VOID, [
                op.i32(0), op.i32load(L.TEXT_TOP), op.i32(7), op.i32add, op.i32(-8), op.i32and, op.tee(start), op.set(at)
            ]),
            op.get(start), op.get(first), op.i32(1), op.i32shl, op.i32add, op.i32(8), op.i32add,
            op.i32(0), op.i32load(L.TEXT_END), op.i32gtu, op.brIf(general),
            op.get(isAtEnd), op.i32eqz, op.if(VOID, copy(0)),
            others.map(copy),
            op.i32(0), op.get(at), op.i32store(L.TEXT_TOP),
            op.get(start), op.get(first), op.call(m.use('newString')), op.return
        );
        return [
            quick,
            op.get(0), op.call(m.use('textSize')), op.set(first),
            others.map((i, j) => [op.get(i), op.call(m.use('textSize')), j === 0 ? [] : op.i32add]), op.set(rest),

            op.get(first), op.i32(MIN_GROWABLE), op.i32sub, op.i32(NOT_IN_MEMORY - MIN_GROWABLE), op.i32ltu,
            op.get(rest), op.i32(NOT_IN_MEMORY), op.i32ltu, op.i32and,
            op.ifUnlikely(VOID, [
                lowWord(op.get(0)), op.get(rest), op.call(m.use('growText')), op.tee(at),
                op.if(VOID, [
                    others.map(write),
                    lowWord(op.get(0)), op.get(at), op.call(m.use('finishGrowing')), op.return
                ])
            ]),

            op.get(first), op.get(rest), op.i32add, op.i32(MAX_COPIED), op.i32leu,
            op.ifLikely(VOID, [
                op.get(first), op.get(rest), op.i32add, op.i32(1), op.i32shl, op.i32(8), op.i32add,
                op.call(m.use('startText')), op.tee(start), op.set(at),
                write(0), others.map(write),
                op.get(start), op.get(at), op.call(m.use('finishText')), op.return
            ]),

            op.get(0), op.call(m.use('toString')),
            others.map(i => [op.get(i), op.call(m.use('toString')), op.call(m.js('join'))])
        ];
    }
});
for (let i = 2; i <= MAX_JOIN; i++) functions[`join${i}`] = makeJoin(i);

module.exports = {
    functions,
    MAX_JOIN
};
