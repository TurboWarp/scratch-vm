// @ts-check

const {F64, op} = require('./encoder');
const L = require('./layout');

/**
 * @fileoverview Pieces of code for functions whose first parameter is the address of a target.
 */

const self = op.get(0);

/** @param {number} bits PENDING_* */
const addPending = bits => [
    op.i32(0), op.i32(0), op.i32load(L.PENDING), op.i32(bits), op.i32or, op.i32store(L.PENDING)
];

const requestRedraw = [op.i32(0), op.i32(1), op.i32store(L.REDRAW)];

/**
 * @param {any} m
 * @param {number} property TARGET_X or TARGET_Y
 * @returns {any} Code for where flush() moves the Drawable, as f64. Drawables store that as a 32 bit float.
 */
const drawnPosition = (m, property) => [
    op.i32(0), op.i32load(L.HIGH_QUALITY),
    op.if(F64, [self, op.f64load(property)], [self, op.f64load(property), op.call(m.use('round'))])
];

module.exports = {self, addPending, requestRedraw, drawnPosition};
