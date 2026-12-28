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
    storeArg,
    EMPTY
};
