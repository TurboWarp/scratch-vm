// @ts-check

const {I32, I64, F64, V128, VOID, Label, op} = require('./encoder');
const {highWord, lowWord, boxString, storeArg, stringEntry, noteListItem, forgetSearches, EMPTY} = require('./values');
const text = require('./text');
const trig = require('./trig');
const L = require('./layout');

/**
 * @fileoverview Functions written in WebAssembly that generated scripts use. Each module gets its own copy of the ones
 * that it needs.
 *
 * Every function is called with (m, f): m.use(name) gets another one of these, m.js(name) a function from blocks.js.
 */

/** It isn't worth it to remember where something is in shorter lists. */
const MIN_REMEMBERED_LENGTH = 9;

/**
 * Searching so many items for text or a number takes longer than calling JavaScript to use a ListIndex. Making one takes
 * about as long as MAX_SCANS / TEXT_SCANS searches for text, or MAX_SCANS searches for a number.
 */
const MIN_INDEXED_TEXT = 200;
const MIN_INDEXED_NUMBERS = 2000;
const TEXT_SCANS = 8;
const MAX_SCANS = 512;

/** @param {any} value code for f64 */
const isEmpty = value => [value, op.i64reinterpret, EMPTY, op.i64reinterpret, op.i64eq];

/**
 * Copy items within a list. For a few items a loop is faster than memory.copy.
 * @param {any} f
 * @param {number} to Local variable with address
 * @param {number} from Local variable with address
 * @param {number} count Local variable with number of items
 */
const moveItems = (f, to, from, count) => {
    const forwards = new Label();
    const backwards = new Label();
    const item = loop => [
        op.get(to), op.get(count), op.i32(3), op.i32shl, op.i32add,
        op.get(from), op.get(count), op.i32(3), op.i32shl, op.i32add,
        op.i64load(), op.i64store(), op.br(loop)
    ];
    const end = f.local(I32);
    return [
        op.get(count), op.i32(24), op.i32gtu,
        op.if(VOID, [
            op.get(to), op.get(from), op.get(count), op.i32(3), op.i32shl, op.memoryCopy
        ], [
            op.get(to), op.get(from), op.i32gtu,
            op.if(VOID, [
                // Last item first
                op.loop(backwards, VOID, op.get(count), op.if(VOID, [
                    op.get(count), op.i32(1), op.i32sub, op.set(count), item(backwards)
                ]))
            ], [
                op.get(from), op.get(count), op.i32(3), op.i32shl, op.i32add, op.set(end),
                op.loop(forwards, VOID, op.get(from), op.get(end), op.i32ltu, op.if(VOID, [
                    op.get(to), op.get(from), op.i64load(), op.i64store(),
                    op.get(to), op.i32(8), op.i32add, op.set(to),
                    op.get(from), op.i32(8), op.i32add, op.set(from),
                    op.br(forwards)
                ]))
            ])
        ])
    ];
};

/** @param {any} value code */
const isObject = value => [highWord(value), op.i32(L.TAG_OBJECT), op.i32eq];

/** @param {any} value code for f64 */
const isFiniteNumber = value => [value, op.f64abs, op.f64(Infinity), op.f64lt];

/**
 * @param {any} m
 * @param {import('./encoder').Func} f
 * @param {number} small Which argument has to be smaller
 * @param {number} big Which one has to be bigger
 * @param {any} compareNumbers instruction for f64
 * @param {any} compareOrder instruction for the result of compareText and 0
 * @param {string} slowName JavaScript function for values from extensions
 */
const makeInequality = (m, f, small, big, compareNumbers, compareOrder, slowName) => {
    const a = f.local(F64);
    const b = f.local(F64);
    return [
        op.get(0), op.call(m.use('toComparable')), op.tee(a),
        op.get(a), op.f64eq,
        op.get(1), op.call(m.use('toComparable')), op.tee(b),
        op.get(b), op.f64eq, op.i32and,
        op.if(VOID, [op.get(a), op.get(b), compareNumbers, op.return]),
        isObject(op.get(0)), isObject(op.get(1)), op.i32or,
        op.ifUnlikely(VOID, [
            storeArg(0, op.get(0)), storeArg(1, op.get(1)), op.call(m.js(slowName)), op.return
        ]),
        // Empty text is less than all other text
        isEmpty(op.get(small)), op.if(VOID, [isEmpty(op.get(big)), op.i32eqz, op.return]),
        isEmpty(op.get(big)), op.if(VOID, [op.i32(0), op.return]),
        // Digits and '-' are less than letters
        isFiniteNumber(op.get(small)), op.if(VOID, [
            lowWord(op.get(big)), op.call(m.use('startsWithLetter')), op.if(VOID, [op.i32(1), op.return])
        ]),
        isFiniteNumber(op.get(big)), op.if(VOID, [
            lowWord(op.get(small)), op.call(m.use('startsWithLetter')), op.if(VOID, [op.i32(0), op.return])
        ]),
        op.get(0), op.call(m.use('toString')), op.get(1), op.call(m.use('toString')), op.call(m.use('compareText')),
        op.i32(0), compareOrder
    ];
};

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: import('./encoder').Func) => any}>} */
/**
 * @param {(number: any) => any} isReplaced Makes code that turns the address of the text's entry into i32: 1 if the number
 *   does the same
 */
const makeItemToNumber = isReplaced => ({
    params: [I32, F64, F64],
    results: [F64],
    make: (m, f) => {
        const number = f.local(F64);
        return [
            op.get(2), op.call(m.use('toNumber')), op.set(number),
            // An index like "random" could be another item now.
            highWord(op.get(2)), op.i32(L.TAG_STRING), op.i32eq, op.get(1), op.get(1), op.f64eq, op.i32and,
            op.if(VOID, [
                stringEntry(lowWord(op.get(2))), isReplaced(op.get(number)),
                op.if(VOID, [op.get(0), op.get(1), op.get(number), op.call(m.use('listReplace'))])
            ]),
            op.get(number)
        ];
    }
});

/** @param {any} missing Code that leaves what is returned if there is no such item */
const makeListGet = missing => ({
    params: [I32, F64],
    results: [F64],
    make: (m, f) => {
        const index = f.local(I32);
        return [
            op.get(0), op.get(1), op.i32(0), op.call(m.use('listIndex')), op.tee(index), op.i32(-1), op.i32eq,
            op.if(F64, missing, [
                op.get(0), op.i32load(L.LIST_DATA), op.get(index), op.i32(3), op.i32shl, op.i32add, op.f64load()
            ])
        ];
    }
});

const functions = {
    ...text.functions,
    ...trig.functions,

    // Scratch's conversion to number. Never returns NaN.
    toNumber: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const tag = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64eq, op.if(VOID, [op.get(0), op.return]),
                highWord(op.get(0)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    lowWord(op.get(0)), op.call(m.use('parsedEntry')), op.f64load(L.STRING_NUMBER), op.return
                ]),
                op.get(tag), op.i32(L.TAG_BOOLEAN), op.i32eq,
                op.if(VOID, [lowWord(op.get(0)), op.f64convertu, op.return]),
                op.get(tag), op.i32(L.TAG_OBJECT), op.i32eq,
                op.if(VOID, [
                    storeArg(0, op.get(0)),
                    op.call(m.js('otherToNumber')), op.call(m.use('nanToZero')), op.return
                ]),
                op.f64(0)
            ];
        }
    },

    nanToZero: {
        params: [F64], results: [F64],
        make: () => [op.get(0), op.f64(0), op.get(0), op.get(0), op.f64eq, op.select]
    },

    // JavaScript's conversion to number
    toNumberOrNaN: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64eq, op.if(VOID, [op.get(0), op.return]),
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    lowWord(op.get(0)), op.call(m.use('parsedEntry')), op.tee(entry),
                    op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IS_NAN), op.i32and,
                    op.if(F64, op.f64(NaN), [op.get(entry), op.f64load(L.STRING_NUMBER)]), op.return
                ]),
                storeArg(0, op.get(0)), op.call(m.js('otherToNumber'))
            ];
        }
    },

    toBoolean: {
        params: [F64], results: [I32],
        make: (m, f) => {
            const tag = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64eq, op.if(VOID, [op.get(0), op.f64(0), op.f64ne, op.return]),
                highWord(op.get(0)), op.tee(tag), op.i32(L.TAG_BOOLEAN), op.i32eq,
                op.if(VOID, [lowWord(op.get(0)), op.return]),
                op.get(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [lowWord(op.get(0)), op.call(m.use('textToBoolean')), op.return]),
                storeArg(0, op.get(0)), op.call(m.js('otherToBoolean'))
            ];
        }
    },

    // The number that a value has in a comparison. NaN if it has to be compared as text.
    toComparable: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const tag = f.local(I32);
            return [
                op.get(0), op.get(0), op.f64eq, op.if(VOID, [op.get(0), op.return]),
                highWord(op.get(0)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    lowWord(op.get(0)), op.call(m.use('parsedEntry')), op.f64load(L.STRING_COMPARE), op.return
                ]),
                op.get(tag), op.i32(L.TAG_BOOLEAN), op.i32eq,
                op.if(VOID, [lowWord(op.get(0)), op.f64convertu, op.return]),
                op.f64(NaN)
            ];
        }
    },

    equal: {
        params: [F64, F64], results: [I32],
        make: (m, f) => {
            const a = f.local(F64);
            const b = f.local(F64);
            return [
                op.get(0), op.get(1), op.f64eq,
                op.get(0), op.i64reinterpret, op.get(1), op.i64reinterpret, op.i64eq, op.i32or,
                op.if(VOID, [op.i32(1), op.return]),
                op.get(0), op.get(0), op.f64eq, op.get(1), op.get(1), op.f64eq, op.i32and,
                op.if(VOID, [op.i32(0), op.return]),

                isObject(op.get(0)), isObject(op.get(1)), op.i32or,
                op.ifUnlikely(VOID, [
                    storeArg(0, op.get(0)), storeArg(1, op.get(1)), op.call(m.js('equalSlow')), op.return
                ]),

                op.get(0), op.call(m.use('toComparable')), op.set(a),
                op.get(1), op.call(m.use('toComparable')), op.set(b),
                op.get(a), op.get(a), op.f64eq, op.get(b), op.get(b), op.f64eq, op.i32and,
                op.if(VOID, [op.get(a), op.get(b), op.f64eq, op.return]),
                // Text that isn't a number is not the same as the text of a finite number
                op.get(0), op.f64abs, op.f64(Infinity), op.f64lt, op.get(1), op.f64abs, op.f64(Infinity), op.f64lt,
                op.i32or, op.if(VOID, [op.i32(0), op.return]),
                op.get(0), op.call(m.use('toString')), op.get(1), op.call(m.use('toString')),
                op.call(m.use('equalText'))
            ];
        }
    },

    // (value, handle of ASCII text that isn't a number, length of that text, bits that turn its first 4 characters into
    // lower case, those characters in lower case but moved to the end of 64 bits)
    equalToASCII: {
        params: [F64, I32, I32, I64, I64], results: [I32],
        make: (m, f) => {
            const string = f.local(I32);
            const start = f.local(I64);
            return [
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32ne,
                op.if(VOID, [op.get(0), op.get(1), op.call(m.use('equalToText')), op.return]),
                // Changing the case of other letters never makes ASCII text with a different length.
                stringEntry([lowWord(op.get(0)), op.tee(string)]), op.i32load(L.STRING_LENGTH), op.get(2), op.i32ne,
                op.if(VOID, [op.i32(0), op.return]),
                // There is always something readable after the last character.
                op.get(string), op.call(m.use('chars')), op.i64load(), op.set(start),
                op.get(2), op.i32(4), op.i32ltu,
                op.if(I32, [
                    op.get(start), op.get(3), op.i64or, op.i32(4), op.get(2), op.i32sub, op.i32(4), op.i32shl, op.i64extendu,
                    op.i64shl, op.get(4), op.i64eq
                ], [
                    op.get(start), op.get(3), op.i64or, op.get(4), op.i64eq,
                    op.if(I32, [
                        op.get(2), op.i32(4), op.i32eq,
                        op.if(I32, op.i32(1), [op.get(string), op.get(1), op.call(m.use('equalText'))])
                    ], op.i32(0))
                ])
            ];
        }
    },

    // (value that is equal to the constant with this number, number) -> 1
    rememberConstant: {
        params: [F64, I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    stringEntry(lowWord(op.get(0))), op.tee(entry), op.get(entry), op.i32load(L.STRING_FLAGS),
                    op.get(1), op.i32(L.STRING_CONSTANT_SHIFT), op.i32shl, op.i32or, op.i32store(L.STRING_FLAGS)
                ]),
                op.i32(1)
            ];
        }
    },

    // (value, handle of text that isn't a number)
    equalToText: {
        params: [F64, I32], results: [I32],
        make: m => [
            highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
            op.if(I32,
                [lowWord(op.get(0)), op.get(1), op.call(m.use('equalText'))],
                [
                    op.get(0), op.f64abs, op.f64(Infinity), op.f64lt,
                    op.if(I32, op.i32(0), [op.get(0), boxString(op.get(1)), op.call(m.use('equal'))])
                ]
            )
        ]
    },

    // (handle of a string that isn't empty)
    startsWithLetter: {
        params: [I32], results: [I32],
        make: m => [
            op.get(0), op.call(m.use('chars')), op.i32load16u(), op.i32(32), op.i32or, op.i32(97), op.i32sub,
            op.i32(26), op.i32ltu
        ]
    },

    less: {
        params: [F64, F64], results: [I32],
        make: (m, f) => makeInequality(m, f, 0, 1, op.f64lt, op.i32lts, 'lessSlow')
    },

    greater: {
        params: [F64, F64], results: [I32],
        make: (m, f) => makeInequality(m, f, 1, 0, op.f64gt, op.i32gts, 'greaterSlow')
    },

    // Remainder with the sign of the divisor
    mod: {
        params: [F64, F64], results: [F64],
        make: (m, f) => {
            const result = f.local(F64);
            const quotient = f.local(F64);
            const size = f.local(F64);
            const divisor = f.local(F64);
            const high = f.local(F64);
            const isSmall = value => [value, op.f64abs, op.f64(2 ** 26), op.f64lt];
            return [
                // Often there is nothing to do.
                op.get(0), op.f64(0), op.f64ge, op.get(0), op.get(1), op.f64lt, op.i32and,
                op.if(VOID, [op.get(0), op.return]),
                // If the divisor is a whole number and both it and the quotient have at most 26 bits, their product is
                // exact, and only the difference to it is rounded.
                op.get(1), op.f64trunc, op.get(1), op.f64eq, op.get(1), op.f64(0), op.f64gt, op.i32and,
                isSmall(op.get(1)), op.i32and,
                op.if(VOID, [
                    op.get(0),
                    op.get(0), op.get(1), op.f64div, op.f64floor, op.tee(quotient), op.get(1), op.f64mul,
                    op.f64sub, op.set(result),
                    isSmall(op.get(quotient)),
                    op.if(VOID, [
                        op.get(result), op.f64(0), op.f64gt, op.if(VOID, [op.get(result), op.return]),
                        // The division can round up to the next whole number. That can only be 0 for very small numbers,
                        // which stay the same.
                        op.get(result), op.f64(0), op.f64lt,
                        op.if(VOID, [
                            op.get(quotient), op.f64(0), op.f64eq, op.if(VOID, [op.get(result), op.return]),
                            op.get(result), op.get(1), op.f64add, op.return
                        ]),
                        // -6 mod 3 is -0
                        op.f64(0), op.get(0), op.f64copysign, op.return
                    ])
                ]),
                // Fractions: the products of the quotient and each half of the divisor are exact.
                op.get(0), op.f64abs, op.tee(size), op.get(1), op.f64abs, op.tee(divisor), op.f64div, op.f64trunc,
                op.tee(quotient), op.f64(2 ** 26), op.f64lt,
                // JavaScript looks at the sign of result / divisor, which is 0 for very small results.
                op.get(size), op.f64(1e-200), op.f64gt, op.i32and,
                op.get(divisor), op.f64(1e-60), op.f64gt, op.i32and,
                op.get(divisor), op.f64(1e60), op.f64lt, op.i32and,
                op.if(VOID, [
                    op.get(divisor), op.f64((2 ** 27) + 1), op.f64mul, op.tee(high),
                    op.get(high), op.get(divisor), op.f64sub, op.f64sub, op.set(high),
                    op.get(size), op.get(quotient), op.get(high), op.f64mul, op.f64sub,
                    op.get(quotient), op.get(divisor), op.get(high), op.f64sub, op.f64mul, op.f64sub, op.tee(result),
                    op.f64(0), op.f64lt, op.if(VOID, [op.get(result), op.get(divisor), op.f64add, op.set(result)]),
                    op.get(result), op.get(0), op.f64copysign, op.tee(result), op.f64(0), op.f64lt,
                    op.get(1), op.f64(0), op.f64lt, op.i32ne, op.get(result), op.f64(0), op.f64ne, op.i32and,
                    op.if(VOID, [op.get(result), op.get(1), op.f64add, op.return]),
                    op.get(result), op.return
                ]),
                // Often this is something that has to be converted to a number first.
                op.get(quotient), op.get(quotient), op.f64ne, op.if(VOID, [op.f64(NaN), op.return]),
                // Larger whole numbers: a double can hold everything exactly as long as the quotient isn't too big.
                op.get(0), op.f64trunc, op.get(0), op.f64eq,
                op.get(1), op.f64trunc, op.get(1), op.f64eq, op.i32and,
                op.get(0), op.f64abs, op.f64(2 ** 52), op.f64lt, op.i32and,
                op.get(1), op.f64abs, op.f64(2 ** 52), op.f64lt, op.i32and,
                op.get(1), op.f64(0), op.f64ne, op.i32and,
                op.if(VOID, [
                    op.get(0), op.get(0), op.get(1), op.f64div, op.f64floor, op.get(1), op.f64mul, op.f64sub,
                    op.tee(result), op.f64(0), op.f64eq,
                    // -6 mod 3 is -0
                    op.if(VOID, [op.f64(0), op.get(0), op.f64copysign, op.return]),
                    // The division can round up to the next whole number
                    op.get(result), op.get(1), op.f64div, op.f64(0), op.f64lt,
                    op.if(VOID, [op.get(result), op.get(1), op.f64add, op.return]),
                    op.get(result), op.return
                ]),
                op.get(0), op.get(1), op.call(m.use('remainder')), op.tee(result),
                op.get(1), op.f64div, op.f64(0), op.f64lt,
                op.if(F64, [op.get(result), op.get(1), op.f64add], [op.get(result)])
            ];
        }
    },

    // JavaScript's %
    remainder: {
        params: [F64, F64], results: [F64],
        make: (m, f) => {
            const size = f.local(F64);
            const divisor = f.local(F64);
            const quotient = f.local(F64);
            const product = f.local(F64);
            const high = f.local(F64);
            const low = f.local(F64);
            const divisorHigh = f.local(F64);
            const divisorLow = f.local(F64);
            const result = f.local(F64);
            // Split a number into two halves with 26 bits, whose products are exact.
            const split = (from, toHigh, toLow) => [
                op.get(from), op.f64((2 ** 27) + 1), op.f64mul, op.tee(toHigh),
                op.get(toHigh), op.get(from), op.f64sub, op.f64sub, op.set(toHigh),
                op.get(from), op.get(toHigh), op.f64sub, op.set(toLow)
            ];
            return [
                op.get(0), op.f64abs, op.tee(size), op.get(1), op.f64abs, op.tee(divisor), op.f64div, op.f64trunc,
                op.tee(quotient), op.f64(2 ** 52), op.f64lt,
                // Very big and small numbers would not be exact
                op.get(size), op.f64(1e200), op.f64lt, op.i32and,
                op.get(divisor), op.f64(1e-200), op.f64gt, op.i32and,
                op.get(divisor), op.f64(1e200), op.f64lt, op.i32and,
                op.ifLikely(VOID, [
                    op.get(quotient), op.get(divisor), op.f64mul, op.set(product),
                    split(quotient, high, low),
                    split(divisor, divisorHigh, divisorLow),
                    // The difference to the product is exact, and so is the rounding error of the product.
                    op.get(size), op.get(product), op.f64sub,
                    op.get(high), op.get(divisorHigh), op.f64mul, op.get(product), op.f64sub,
                    op.get(high), op.get(divisorLow), op.f64mul, op.f64add,
                    op.get(low), op.get(divisorHigh), op.f64mul, op.f64add,
                    op.get(low), op.get(divisorLow), op.f64mul, op.f64add,
                    op.f64sub, op.tee(result),
                    // The division could have rounded up to the next whole number.
                    op.f64(0), op.f64lt,
                    op.if(VOID, [op.get(result), op.get(divisor), op.f64add, op.set(result)]),
                    op.get(result), op.get(0), op.f64copysign, op.return
                ]),
                // NaN, x % 0 and Infinity % x
                op.get(quotient), op.get(quotient), op.f64ne, op.get(divisor), op.f64(0), op.f64eq, op.i32or,
                op.get(size), op.f64(Infinity), op.f64eq, op.i32or,
                op.if(VOID, [op.f64(NaN), op.return]),
                op.get(divisor), op.f64(Infinity), op.f64eq, op.if(VOID, [op.get(0), op.return]),
                op.get(0), op.get(1), op.call(m.js('fmod'))
            ];
        }
    },

    // 10 ** x
    pow10: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const index = f.local(I32);
            return [
                op.get(0), op.f64floor, op.get(0), op.f64eq,
                op.get(0), op.f64abs, op.f64(L.POWERS), op.f64le, op.i32and,
                op.ifLikely(VOID, [
                    op.get(0), op.i32truncs, op.i32(L.POWERS), op.i32add, op.tee(index), op.i32(3), op.i32shl,
                    op.f64load(L.POWER_TABLE), op.return
                ]),
                // So close to 0 that the result is 1
                op.get(0), op.f64abs, op.f64(2e-17), op.f64lt, op.if(VOID, [op.f64(1), op.return]),
                op.f64(10), op.get(0), op.call(m.js('pow'))
            ];
        }
    },

    random: {
        params: [], results: [F64],
        make: (m, f) => {
            const left = f.local(I32);
            return [
                op.i32(0), op.i32load(L.RANDOM_LEFT), op.tee(left), op.i32eqz,
                op.if(VOID, [op.call(m.js('refillRandom')), op.return]),
                op.i32(0), op.get(left), op.i32(1), op.i32sub, op.tee(left), op.i32store(L.RANDOM_LEFT),
                op.get(left), op.i32(3), op.i32shl, op.f64load(L.RANDOM_NUMBERS)
            ];
        }
    },

    // Cast.isInt
    isInt: {
        params: [F64], results: [I32],
        make: m => [
            op.get(0), op.get(0), op.f64eq,
            op.if(VOID, [
                op.get(0), op.f64trunc, op.get(0), op.f64eq, op.get(0), op.f64abs, op.f64(1e21), op.f64lt, op.i32and,
                op.return
            ]),
            highWord(op.get(0)), op.i32(L.TAG_STRING), op.i32eq,
            op.if(VOID, [
                op.get(0), op.i64reinterpret, op.i32wrap, op.i32(46 /* . */), op.call(m.use('containsExactly')), op.i32eqz,
                op.return
            ]),
            highWord(op.get(0)), op.i32(L.TAG_OBJECT), op.i32eq,
            op.if(VOID, [storeArg(0, op.get(0)), op.call(m.js('isInt')), op.return]),
            op.i32(1)
        ]
    },

    // Pick random when at least one input certainly isn't a whole number
    pickRandomFloat: {
        params: [F64, F64], results: [F64],
        make: (m, f) => {
            const low = f.local(F64);
            const high = f.local(F64);
            return [
                op.get(0), op.get(1), op.f64eq, op.if(VOID, [op.get(0), op.return]),
                op.get(0), op.get(1), op.f64min, op.set(low),
                op.get(0), op.get(1), op.f64max, op.set(high),
                op.call(m.use('random')), op.get(high), op.get(low), op.f64sub, op.f64mul, op.get(low), op.f64add
            ];
        }
    },

    // Pick random when it is not known if the inputs are whole numbers
    pickRandom: {
        params: [F64, F64], results: [F64],
        make: (m, f) => {
            const low = f.local(F64);
            const high = f.local(F64);
            const swap = f.local(F64);
            return [
                op.get(0), op.call(m.use('toNumber')), op.set(low),
                op.get(1), op.call(m.use('toNumber')), op.set(high),
                op.get(low), op.get(high), op.f64eq, op.if(VOID, [op.get(low), op.return]),
                op.get(low), op.get(high), op.f64gt,
                op.if(VOID, [op.get(low), op.set(swap), op.get(high), op.set(low), op.get(swap), op.set(high)]),
                op.get(0), op.call(m.use('isInt')),
                op.if(VOID, [
                    op.get(1), op.call(m.use('isInt')),
                    op.if(VOID, [
                        op.get(low),
                        op.call(m.use('random')), op.get(high), op.f64(1), op.f64add, op.get(low), op.f64sub,
                        op.f64mul, op.f64floor, op.f64add, op.return
                    ])
                ]),
                op.call(m.use('random')), op.get(high), op.get(low), op.f64sub, op.f64mul, op.get(low), op.f64add
            ];
        }
    },

    // Math.round
    round: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const floor = f.local(F64);
            return [
                op.get(0), op.f64floor, op.tee(floor),
                op.f64(1), op.f64(0), op.get(0), op.get(floor), op.f64sub, op.f64(0.5), op.f64ge, op.select,
                op.f64add, op.get(0), op.f64copysign
            ];
        }
    },

    // (list) -> number of items
    listLength: {
        params: [I32], results: [I32],
        make: m => [
            op.get(0), op.i32load(L.LIST_IN_JS), op.if(VOID, [op.get(0), op.call(m.js('listLoad'))]),
            op.get(0), op.i32load(L.LIST_LENGTH)
        ]
    },

    // (list, index in any form, number of items that are allowed after the end) -> index starting at 0, -1 if invalid
    listIndex: {
        params: [I32, F64, I32], results: [I32],
        make: (m, f) => {
            const length = f.local(I32);
            const index = f.local(I32);
            return [
                op.get(0), op.call(m.use('listLength')), op.get(2), op.i32add, op.set(length),
                op.get(1), op.get(1), op.f64eq,
                op.if(VOID, [
                    op.get(1), op.i32truncu, op.i32(1), op.i32sub, op.tee(index),
                    op.get(length), op.i32ltu,
                    op.if(I32, [op.get(index)], [op.i32(-1)]),
                    op.return
                ]),
                // Text that is a number
                highWord(op.get(1)), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    lowWord(op.get(1)), op.call(m.use('parsedEntry')),
                    op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IS_NAN), op.i32and, op.i32eqz,
                    op.if(VOID, [
                        op.get(0), op.get(1), op.call(m.use('toNumber')), op.get(2), op.call(m.use('listIndex')),
                        op.return
                    ])
                ]),
                storeArg(0, op.get(1)), op.get(length), op.call(m.js('listIndex'))
            ];
        }
    },

    // (list, index in any form)
    listGet: makeListGet(EMPTY),
    // Same, but 0 if there is no such item, for places that convert it to a number anyway
    listGetOrZero: makeListGet(op.f64(0)),

    // (list, index in any form, item with this index) -> the item as a number. If the item is the text of a number, it is
    // replaced with that number, so that this is only slow once. Not for lists that have to keep text, see text-uses.js.
    itemToNumber: makeItemToNumber(() => [op.i32load(L.STRING_FLAGS), op.i32(L.STRING_IS_NUMBER), op.i32and]),
    // Same, but this also replaces text like 1.50, which JavaScript would write in another way
    spelledItemToNumber: makeItemToNumber(number => [
        isFiniteNumber(op.f64load(L.STRING_COMPARE)),
        // -0 can't be saved in a project.
        number, op.i64reinterpret, op.i64(-(2n ** 63n)), op.i64ne, op.i32and
    ]),

    // (list, index in any form, value)
    listReplace: {
        params: [I32, F64, F64], results: [],
        make: (m, f) => {
            const index = f.local(I32);
            return [
                op.get(0), op.get(1), op.i32(0), op.call(m.use('listIndex')), op.tee(index), op.i32(-1), op.i32ne,
                op.if(VOID, [
                    noteListItem(op.get(0), op.get(2)),
                    forgetSearches(op.get(0)),
                    op.get(0), op.i32load(L.LIST_DATA), op.get(index), op.i32(3), op.i32shl, op.i32add,
                    op.get(2), op.f64store()
                ])
            ];
        }
    },

    listPush: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const length = f.local(I32);
            return [
                op.get(0), op.i32load(L.LIST_LENGTH), op.tee(length),
                op.get(0), op.i32load(L.LIST_CAPACITY), op.i32eq,
                op.if(VOID, [
                    op.get(0), op.call(m.js('listGrow')),
                    op.get(0), op.i32load(L.LIST_LENGTH), op.set(length)
                ]),
                noteListItem(op.get(0), op.get(1)),
                op.get(0), op.i32load(L.LIST_DATA), op.get(length), op.i32(3), op.i32shl, op.i32add,
                op.get(1), op.f64store(),
                op.get(0), op.get(length), op.i32(1), op.i32add, op.i32store(L.LIST_LENGTH)
            ];
        }
    },

    // (list, index starting at 0 or -1, value)
    listInsert: {
        params: [I32, I32, F64], results: [],
        make: (m, f) => {
            const data = f.local(I32);
            const length = f.local(I32);
            const to = f.local(I32);
            const from = f.local(I32);
            const count = f.local(I32);
            return [
                op.get(1), op.i32(-1), op.i32eq, op.if(VOID, [op.return]),
                op.get(0), op.i32load(L.LIST_LENGTH), op.set(length),
                noteListItem(op.get(0), op.get(2)),
                forgetSearches(op.get(0)),

                // Move what is in front of the new item if that is less
                op.get(1), op.i32(1), op.i32shl, op.get(length), op.i32ltu,
                op.if(VOID, [
                    op.get(0), op.i32load(L.LIST_DATA), op.get(0), op.i32load(L.LIST_BASE), op.i32eq,
                    op.get(length), op.i32(64), op.i32gtu, op.i32and,
                    op.if(VOID, [op.get(0), op.call(m.js('listGrowFront'))]),
                    op.get(0), op.i32load(L.LIST_DATA), op.tee(from),
                    op.get(0), op.i32load(L.LIST_BASE), op.i32gtu,
                    op.if(VOID, [
                        op.get(from), op.i32(8), op.i32sub, op.tee(to), op.set(data),
                        op.get(1), op.set(count),
                        moveItems(f, to, from, count),
                        op.get(data), op.get(1), op.i32(3), op.i32shl, op.i32add, op.get(2), op.f64store(),
                        op.get(0), op.get(data), op.i32store(L.LIST_DATA),
                        op.get(0), op.get(length), op.i32(1), op.i32add, op.i32store(L.LIST_LENGTH),
                        op.get(0), op.get(0), op.i32load(L.LIST_CAPACITY), op.i32(1), op.i32add,
                        op.i32store(L.LIST_CAPACITY),
                        op.return
                    ])
                ]),

                op.get(length), op.get(0), op.i32load(L.LIST_CAPACITY), op.i32eq,
                op.if(VOID, [op.get(0), op.call(m.js('listGrow'))]),
                op.get(0), op.i32load(L.LIST_DATA), op.get(1), op.i32(3), op.i32shl, op.i32add, op.tee(from),
                op.set(data),
                op.get(from), op.i32(8), op.i32add, op.set(to),
                op.get(length), op.get(1), op.i32sub, op.set(count),
                moveItems(f, to, from, count),
                op.get(data), op.get(2), op.f64store(),
                op.get(0), op.get(length), op.i32(1), op.i32add, op.i32store(L.LIST_LENGTH)
            ];
        }
    },

    // (list, index starting at 0 or -1, how many items). That many items have to exist.
    listDelete: {
        params: [I32, I32, I32], results: [],
        make: (m, f) => {
            const length = f.local(I32);
            const to = f.local(I32);
            const from = f.local(I32);
            const count = f.local(I32);
            const size = f.local(I32);
            return [
                op.get(1), op.i32(-1), op.i32eq, op.if(VOID, [op.return]),
                op.get(0), op.get(0), op.i32load(L.LIST_LENGTH), op.get(2), op.i32sub, op.tee(length),
                op.i32store(L.LIST_LENGTH),
                op.get(2), op.i32(3), op.i32shl, op.set(size),
                forgetSearches(op.get(0)),

                // Move what is in front of the items if that is less
                op.get(1), op.i32(1), op.i32shl, op.get(length), op.i32ltu,
                op.if(VOID, [
                    op.get(0), op.i32load(L.LIST_DATA), op.tee(from), op.get(size), op.i32add, op.set(to),
                    op.get(0), op.get(to), op.i32store(L.LIST_DATA),
                    op.get(0), op.get(0), op.i32load(L.LIST_CAPACITY), op.get(2), op.i32sub,
                    op.i32store(L.LIST_CAPACITY),
                    op.get(1), op.set(count),
                    moveItems(f, to, from, count),
                    op.return
                ]),

                op.get(0), op.i32load(L.LIST_DATA), op.get(1), op.i32(3), op.i32shl, op.i32add, op.tee(to),
                op.get(size), op.i32add, op.set(from),
                op.get(length), op.get(1), op.i32sub, op.set(count),
                moveItems(f, to, from, count)
            ];
        }
    },

    // (list, index in any form, how many times): the same as deleting that item so many times
    listDeleteRun: {
        params: [I32, F64, I32], results: [],
        make: (m, f) => {
            const index = f.local(I32);
            const rest = f.local(I32);
            const done = new Label();
            const loop = new Label();
            const findIndex = [op.get(0), op.get(1), op.i32(0), op.call(m.use('listIndex')), op.tee(index)];
            return [
                // Also makes sure that the list is in memory
                op.get(0), op.call(m.use('listLength')), op.drop,
                op.get(2), op.i32(0), op.i32les, op.if(VOID, [op.return]),
                op.get(1), op.get(1), op.f64ne,
                op.if(VOID, [
                    storeArg(0, op.get(1)), op.call(m.js('isAll')),
                    op.if(VOID, [op.get(0), op.call(m.use('listClear')), op.return]),
                    // Could be 'last' or 'random'
                    op.loop(loop, VOID,
                        findIndex, op.i32(-1), op.i32eq, op.if(VOID, [op.return]),
                        op.get(0), op.get(index), op.i32(1), op.call(m.use('listDelete')),
                        op.get(2), op.i32(1), op.i32sub, op.tee(2), op.brIf(loop)
                    ),
                    op.return
                ]),
                op.block(done, VOID,
                    findIndex, op.i32(-1), op.i32eq, op.brIf(done),
                    op.get(0), op.i32load(L.LIST_LENGTH), op.get(index), op.i32sub, op.set(rest),
                    op.get(0), op.get(index),
                    op.get(2), op.get(rest), op.get(2), op.get(rest), op.i32lts, op.select,
                    op.call(m.use('listDelete'))
                )
            ];
        }
    },

    // (list, index for inserting, value, index for deleting after that): both start at 0, -1 if invalid
    listInsertDelete: {
        params: [I32, I32, F64, I32], results: [],
        make: (m, f) => {
            const to = f.local(I32);
            const from = f.local(I32);
            const count = f.local(I32);
            const at = index => [op.get(0), op.i32load(L.LIST_DATA), op.get(index), op.i32(3), op.i32shl, op.i32add];
            return [
                op.get(1), op.i32(-1), op.i32eq, op.get(3), op.i32(-1), op.i32eq, op.i32or,
                op.if(VOID, [
                    op.get(0), op.get(1), op.get(2), op.call(m.use('listInsert')),
                    op.get(0), op.get(3), op.i32(1), op.call(m.use('listDelete')),
                    op.return
                ]),
                noteListItem(op.get(0), op.get(2)),
                forgetSearches(op.get(0)),
                // The number of items stays the same, so only those between the two have to be moved.
                op.get(3), op.get(1), op.i32gts,
                op.if(VOID, [
                    at(1), op.tee(from), op.i32(8), op.i32add, op.set(to),
                    op.get(3), op.get(1), op.i32sub, op.i32(1), op.i32sub, op.set(count),
                    moveItems(f, to, from, count),
                    at(1), op.get(2), op.f64store(),
                    op.return
                ]),
                op.get(3), op.get(1), op.i32lts,
                op.if(VOID, [
                    at(3), op.tee(to), op.i32(8), op.i32add, op.set(from),
                    op.get(1), op.get(3), op.i32sub, op.i32(1), op.i32sub, op.set(count),
                    moveItems(f, to, from, count),
                    at(1), op.i32(8), op.i32sub, op.get(2), op.f64store()
                ])
            ];
        }
    },

    listClear: {
        params: [I32], results: [],
        make: m => [
            op.get(0), op.call(m.use('listLength')), op.drop,
            op.get(0), op.i32(0), op.i32store(L.LIST_LENGTH),
            op.get(0), op.i32(1), op.i32store(L.LIST_CHANGED),
            forgetSearches(op.get(0))
        ]
    },

    // (list, value) -> index starting at 1 or 0
    listFind: {
        params: [I32, F64], results: [I32],
        make: (m, f) => {
            const length = f.local(I32);
            const searches = f.local(I32);
            const known = f.local(I32);
            const result = f.local(I32);
            const tag = f.local(I32);
            const entry = f.local(I32);
            return [
                op.get(0), op.i32load(L.LIST_IN_JS), op.if(VOID, [op.get(0), op.call(m.js('listLoad'))]),
                op.get(0), op.i32load(L.LIST_LENGTH), op.tee(length), op.i32(MIN_REMEMBERED_LENGTH), op.i32ltu,
                highWord(op.get(1)), op.tee(tag), op.i32(L.TAG_OBJECT), op.i32eq, op.i32or,
                op.if(VOID, [op.get(0), op.get(1), op.i32(0), op.call(m.use('listSearch')), op.return]),

                op.get(0), op.i32load(L.LIST_SEARCHES), op.tee(searches), op.i32eqz,
                op.if(VOID, [
                    op.i32(0), op.i32(0), op.i32load(L.LAST_SEARCHES), op.i32(1), op.i32add, op.tee(searches),
                    op.i32store(L.LAST_SEARCHES),
                    op.get(0), op.get(searches), op.i32store(L.LIST_SEARCHES),
                    op.get(0), op.i32(0), op.i32store(L.LIST_SCANS)
                ]),
                // Projects often make the same text again and again, so different handles have to find the same result.
                op.get(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.if(I32,
                    [lowWord(op.get(1)), op.call(m.use('hashText'))],
                    [lowWord(op.get(1)), op.get(tag), op.i32(31), op.i32mul, op.i32add]
                ),
                op.i32(0x9e3779b1 | 0), op.i32mul, op.get(searches), op.i32xor, op.i32(0x9e3779b1 | 0), op.i32mul,
                op.i32(32 - Math.log2(L.SEARCHES_COUNT)), op.i32shru, op.i32(4), op.i32shl, op.set(known),
                op.get(known), op.i32load(L.SEARCHES + 8), op.get(searches), op.i32eq,
                op.if(I32, [
                    op.get(known), op.i64load(L.SEARCHES), op.get(1), op.i64reinterpret, op.i64eq,
                    op.if(I32, op.i32(1), [
                        op.get(tag), op.i32(L.TAG_STRING), op.i32eq,
                        op.get(known), op.i32load(L.SEARCHES + 4), op.i32(L.TAG_STRING), op.i32eq, op.i32and,
                        op.if(I32, [
                            op.get(known), op.i32load(L.SEARCHES), lowWord(op.get(1)), op.call(m.use('isSameName'))
                        ], op.i32(0))
                    ])
                ], op.i32(0)),
                op.if(VOID, [
                    op.get(known), op.i32load(L.SEARCHES + 12), op.tee(result), op.i32(0), op.i32gts,
                    op.if(VOID, [op.get(result), op.return]),
                    // Only look at what was added since the last time.
                    op.i32(0), op.get(result), op.i32sub, op.tee(result), op.get(length), op.i32eq,
                    op.if(VOID, [op.i32(0), op.return])
                ]),
                op.i32(-1), op.set(entry),
                op.get(length), op.get(result), op.i32sub,
                op.i32(MIN_INDEXED_TEXT), op.i32(MIN_INDEXED_NUMBERS), op.get(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.select, op.i32geu,
                op.if(VOID, [
                    op.get(0), op.i32load(L.LIST_SCANS), op.i32(MAX_SCANS), op.i32gts,
                    op.if(VOID, [
                        storeArg(0, op.get(1)), op.get(0), op.call(m.js('listIndexOf')), op.set(entry)
                    ], [
                        op.get(0), op.get(0), op.i32load(L.LIST_SCANS),
                        op.i32(TEXT_SCANS), op.i32(1), op.get(tag), op.i32(L.TAG_STRING), op.i32eq, op.select, op.i32add,
                        op.i32store(L.LIST_SCANS)
                    ])
                ]),
                op.get(entry), op.i32(-1), op.i32eq,
                op.if(I32,
                    [op.get(0), op.get(1), op.get(result), op.call(m.use('listSearch'))],
                    op.get(entry)
                ),
                op.set(result),
                op.get(known), op.get(1), op.i64reinterpret, op.i64store(L.SEARCHES),
                op.get(known), op.get(searches), op.i32store(L.SEARCHES + 8),
                op.get(known), op.get(result), op.i32(0), op.get(length), op.i32sub, op.get(result), op.select,
                op.i32store(L.SEARCHES + 12),
                op.get(tag), op.i32(L.TAG_STRING), op.i32eq,
                op.if(VOID, [
                    stringEntry(lowWord(op.get(1))), op.tee(entry), op.get(entry), op.i32load(L.STRING_FLAGS),
                    op.i32(L.STRING_IS_REMEMBERED), op.i32or, op.i32store(L.STRING_FLAGS)
                ]),
                op.get(result)
            ];
        }
    },

    // (list, value, index of the item to start at, starting at 0) -> index starting at 1 or 0
    listSearch: {
        params: [I32, F64, I32], results: [I32],
        make: (m, f) => {
            const at = f.local(I32);
            const start = f.local(I32);
            const end = f.local(I32);
            const item = f.local(F64);
            const loop = new Label();
            const number = new Label();
            const done = new Label();
            const found = new Label();
            const next = [op.get(at), op.i32(8), op.i32add, op.set(at)];
            const comparable = f.local(F64);
            const isFinite = f.local(I32);
            // Bits of an item that isn't a number and isn't equal
            const last = f.local(I64);
            const four = new Label();
            const rest = new Label();
            const again = new Label();
            const {hasSimd} = m.store.trigSlots;
            const two = hasSimd ? f.local(V128) : -1;
            const same = hasSimd ? f.local(V128) : -1;
            return [
                op.get(0), op.i32load(L.LIST_DATA), op.tee(start),
                op.get(2), op.i32(3), op.i32shl, op.i32add, op.set(at),
                op.get(start), op.get(0), op.i32load(L.LIST_LENGTH), op.i32(3), op.i32shl, op.i32add, op.set(end),
                op.block(done, VOID,
                    op.block(found, VOID,
                        highWord(op.get(1)), op.i32(L.TAG_STRING), op.i32eq,
                        op.if(VOID, [
                            op.get(1), op.call(m.use('toComparable')), op.tee(comparable),
                            op.get(comparable), op.f64ne,
                            op.if(VOID, [
                                op.get(at), op.get(end), op.get(1), op.call(m.use('findText')), op.tee(at),
                                op.get(end), op.i32eq, op.brIf(done), op.br(found)
                            ]),
                            // Finite numbers find the same things as their text. (Infinity can be equal to "infinity")
                            op.get(comparable), op.f64abs, op.f64(Infinity), op.f64lt,
                            op.if(VOID, [op.get(comparable), op.set(1)])
                        ]),
                        op.get(1), op.f64abs, op.f64(Infinity), op.f64lt, op.set(isFinite),
                        op.get(1), op.get(1), op.f64eq,
                        op.if(VOID, op.loop(again, VOID,
                            // Skip four items at once as long as all are other numbers. Comparisons with NaN are false.
                            hasSimd ? op.block(rest, VOID, op.loop(four, VOID,
                                op.get(end), op.get(at), op.i32sub, op.i32(32), op.i32ltu, op.brIf(rest),
                                op.get(1), op.f64x2splat, op.set(same),
                                op.get(at), op.v128load(), op.tee(two), op.get(same), op.f64x2lt,
                                op.get(same), op.get(two), op.f64x2lt, op.v128xor,
                                op.get(at), op.v128load(16), op.tee(two), op.get(same), op.f64x2lt,
                                op.get(same), op.get(two), op.f64x2lt, op.v128xor,
                                op.v128and, op.i64x2allTrue, op.i32eqz, op.brIf(rest),
                                op.get(at), op.i32(32), op.i32add, op.set(at), op.br(four)
                            )) : [],
                            op.loop(number, VOID,
                                op.get(at), op.get(end), op.i32eq, op.brIf(done),
                                op.get(at), op.f64load(), op.tee(item), op.get(1), op.f64eq, op.brIf(found),
                                op.get(item), op.get(item), op.f64ne,
                                op.if(VOID, [
                                    // Lists are often filled with many of the same item, for example empty text.
                                    op.get(item), op.i64reinterpret, op.get(last), op.i64ne,
                                    op.if(VOID, [
                                        // Finite numbers are only equal to text that is the same number.
                                        highWord(op.get(item)), op.i32(L.TAG_STRING), op.i32eq,
                                        op.get(isFinite), op.i32and,
                                        op.if(I32, [
                                            lowWord(op.get(item)), op.call(m.use('parsedEntry')),
                                            op.f64load(L.STRING_COMPARE), op.get(1), op.f64eq
                                        ], [op.get(item), op.get(1), op.call(m.use('equal'))]),
                                        op.brIf(found),
                                        op.get(item), op.i64reinterpret, op.set(last)
                                    ])
                                ]),
                                next,
                                // Not after each item, because there could be a lot of text.
                                hasSimd ? [
                                    op.get(end), op.get(at), op.i32sub, op.i32(31), op.i32and, op.i32eqz, op.brIf(again)
                                ] : [],
                                op.br(number)
                            )
                        )),
                        op.loop(loop, VOID,
                            op.get(at), op.get(end), op.i32eq, op.brIf(done),
                            op.get(at), op.f64load(), op.get(1), op.call(m.use('equal')), op.brIf(found),
                            next, op.br(loop)
                        )
                    ),
                    op.get(at), op.get(start), op.i32sub, op.i32(3), op.i32shru, op.i32(1), op.i32add, op.return
                ),
                op.i32(0)
            ];
        }
    }
};

module.exports = {functions};
