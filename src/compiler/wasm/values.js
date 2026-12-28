// @ts-check

const {VOID, op} = require('./encoder');
const L = require('./layout');

/**
 * @fileoverview Pieces of code for working with values. See layout.js for how values look.
 */

const highWord = value => [value, op.i64reinterpret, op.i64(32n), op.i64shru, op.i32wrap];
const lowWord = value => [value, op.i64reinterpret, op.i32wrap];

/** @param {any} handle code for i32 */
const boxString = handle => [
    handle, op.i64extendu, op.i64(BigInt(L.TAG_STRING) << 32n), op.i64or, op.f64reinterpret
];

/** @param {any} value code for i32 that is 0 or 1 */
const boxBoolean = value => [
    value, op.i64extendu, op.i64(BigInt(L.TAG_BOOLEAN) << 32n), op.i64or, op.f64reinterpret
];

/** @param {any} handle code for i32 */
const stringEntry = handle => [
    handle, op.i32(L.STRING_SHIFT), op.i32shl, op.i32(0), op.i32load(L.STRING_TABLE), op.i32add
];

/** @param {any} value code */
const isString = value => [highWord(value), op.i32(L.TAG_STRING), op.i32eq];

/** @param {any} value code. For values from extensions that Scratch doesn't know. */
const isObject = value => [highWord(value), op.i32(L.TAG_OBJECT), op.i32eq];

/** @param {any} value code for f64 */
const isFiniteNumber = value => [value, op.f64abs, op.f64(Infinity), op.f64lt];

/**
 * Split a number into two halves with 26 bits, whose products are exact.
 * @param {number} number local variable for f64
 * @param {number} high local variable for the result
 * @param {number} low local variable for the result
 */
const splitNumber = (number, high, low) => [
    op.get(number), op.f64((2 ** 27) + 1), op.f64mul, op.tee(high),
    op.get(high), op.get(number), op.f64sub, op.f64sub, op.set(high),
    op.get(number), op.get(high), op.f64sub, op.set(low)
];

/** Multiplying by this spreads small differences over all bits of an i32. The upper bits are the best ones. */
const hashBits = [op.i32(0x9e3779b1 | 0), op.i32mul];

/**
 * @param {any} value code for i32, or [] if it is already on the stack
 * @param {number} count Power of 2
 * @returns {any} code for i32: a place in a table with this many places
 */
const hashToIndex = (value, count) => [value, hashBits, op.i32(32 - Math.log2(count)), op.i32shru];

/**
 * Write an argument for a JavaScript function that takes any value.
 * @param {number} index
 * @param {any} value code for f64
 */
const storeArg = (index, value) => [op.i32(0), value, op.f64store(L.ARGS + (index * 8))];

const EMPTY = op.f64bits(L.HANDLE_EMPTY, L.TAG_STRING);

/**
 * Has to be used whenever something is written to a list and it isn't certain that it is a number.
 * @param {any} base code for the list's address
 * @param {any} value code without side effects
 * @param {number} [offset] added to the address
 * @returns {any}
 */
const noteListItem = (base, value, offset = 0) => [
    value, value, op.f64ne, op.if(VOID, [base, op.i32(1), op.i32store(offset + L.LIST_CHANGED)])
];

/**
 * Has to be used whenever items change, except for adding some at the end.
 * @param {any} base code for the list's address
 * @param {number} [offset] added to the address
 */
const forgetSearches = (base, offset = 0) => [base, op.i32(0), op.i32store(offset + L.LIST_SEARCHES)];

module.exports = {
    forgetSearches,
    noteListItem,
    highWord,
    lowWord,
    boxString,
    boxBoolean,
    stringEntry,
    isString,
    isObject,
    isFiniteNumber,
    splitNumber,
    hashBits,
    hashToIndex,
    storeArg,
    EMPTY
};
