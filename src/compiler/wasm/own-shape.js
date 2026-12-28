// @ts-check

const {I32, F64, VOID, op} = require('./encoder');
const {drawnPosition} = require('./target-code');
const L = require('./layout');

/**
 * @fileoverview The pixels of the sprite that asks whether it is touching something. scratch-render remembers the shape of
 * drawables while they move around, see Shape in its TouchingQueries. This is a copy of one of them in memory, and
 * WebAssembly has to do exactly the same calculations with it.
 *
 * TOUCHING_SHAPE is the target that the copy is for, or 0 after anything visible changed in scratch-render. The target
 * can still be somewhere else if scratch-render wasn't told about that yet.
 */

/** Silhouettes with more pixels than this stay in JavaScript */
const MAX_SILHOUETTE = 64 * 1024;

/** How many bytes of silhouettes to keep in memory */
const MAX_ALL_SILHOUETTES = 1024 * 1024;

/** See TouchingQueries in scratch-render */
const FLOATING_POINT_ERROR_ALLOWANCE = 1e-6;

/**
 * Addresses of numbers that touching blocks use. The first ones are properties of the shape. The last ones are for touching
 * colors, see sensing.js.
 * @type {Record<string, number>}
 */
const NUMBERS = {};
[
    'offsetX', 'offsetY', 'minX', 'maxX', 'minY', 'maxY', 'scale', 'm0', 'm1', 'm4', 'm5', 'i0', 'i1', 'i4', 'i5',
    'left', 'right', 'bottom', 'top', 'x', 'y', 'size', 'red', 'green', 'blue',
    'firstColumn', 'lastColumn', 'firstRow', 'lastRow'
].forEach((name, i) => {
    NUMBERS[name] = L.TOUCHING_NUMBERS + (i * 8);
});

class OwnShape {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /**
         * Where silhouettes are in memory, one byte per pixel: 1 if there is something
         * @type {Map<any, {version: number, address: number, length: number}>}
         */
        this.silhouettes = new Map();
        this.silhouettesLength = 0;
        /**
         * What write() was last called for
         * @type {any}
         */
        this.last = {};
    }

    /**
     * @param {any} silhouette
     * @returns {number} Address of its pixels, one byte for each
     */
    getSilhouette (silhouette) {
        const old = this.silhouettes.get(silhouette);
        if (old && old.version === silhouette.version) return old.address;
        const {store} = this;
        const {_width: width, _height: height, _colorData: data} = silhouette;
        const length = width * height;
        if (old || this.silhouettesLength + length > MAX_ALL_SILHOUETTES) {
            // Animated costumes would fill the memory otherwise.
            for (const {address} of this.silhouettes.values()) store.free(address);
            this.silhouettes.clear();
            this.silhouettesLength = 0;
            this.last = {};
        }
        const address = store.alloc(length);
        for (let i = 0; i < length; i++) store.U8[address + i] = data[(i * 4) + 3] === 0 ? 0 : 1;
        this.silhouettes.set(silhouette, {version: silhouette.version, address, length});
        this.silhouettesLength += length;
        return address;
    }

    /**
     * Write everything that placeShape() and touchesPixel need. This can make the memory larger.
     * @param {number} address of the target
     * @param {any} target
     * @param {any} shape Its Shape in scratch-render, which is prepared
     * @param {any} renderer
     * @param {boolean} isClamped Whether bounds end at the edge of the stage
     * @returns {boolean} false if it is too large
     */
    prepare (address, target, shape, renderer, isClamped) {
        if (shape.width * shape.height > MAX_SILHOUETTE) return false;
        if (!this.isWritten(shape, renderer, isClamped)) this.write(target, shape, renderer, isClamped);
        const {I32: i32, F64: f64} = this.store;
        const position = target._drawable._position;
        f64[NUMBERS.x >>> 3] = position[0];
        f64[NUMBERS.y >>> 3] = position[1];
        i32[L.TOUCHING_SHAPE >>> 2] = address;
        // The other things for touching colors are for another target then.
        if (i32[L.TOUCHING_TARGET >>> 2] !== address) i32[L.TOUCHING_TARGET >>> 2] = 0;
        return true;
    }

    /**
     * @param {any} shape
     * @param {any} renderer
     * @param {boolean} isClamped
     * @returns {boolean} Whether write() was last called for the same state
     */
    isWritten (shape, renderer, isClamped) {
        const {last} = this;
        return (
            last.shape === shape && last.version === shape.version &&
            last.silhouetteVersion === shape.silhouetteVersion && last.isClamped === isClamped &&
            last.xLeft === renderer._xLeft && last.xRight === renderer._xRight &&
            last.yBottom === renderer._yBottom && last.yTop === renderer._yTop
        );
    }

    /**
     * Write everything that doesn't change when the target moves.
     * @param {any} target
     * @param {any} shape
     * @param {any} renderer
     * @param {boolean} isClamped
     */
    write (target, shape, renderer, isClamped) {
        // This can make the memory larger, so do that first.
        const silhouette = this.getSilhouette(target._drawable.skin._silhouette);
        const {I32: i32, F64: f64} = this.store;
        i32[L.TOUCHING_SILHOUETTE >>> 2] = silhouette;
        i32[L.TOUCHING_COLUMNS >>> 2] = shape.width;
        i32[L.TOUCHING_ROWS >>> 2] = shape.height;
        i32[L.TOUCHING_NEAREST >>> 2] = shape.isNearest ? 1 : 0;
        i32[L.TOUCHING_HULL >>> 2] = shape.hasHull ? 1 : 0;
        const values = [
            shape.offsetX, shape.offsetY,
            shape.minX, shape.maxX, shape.minY, shape.maxY,
            shape.scale, shape.m0, shape.m1, shape.m4, shape.m5, shape.i0, shape.i1, shape.i4, shape.i5,
            isClamped ? renderer._xLeft : -Infinity, isClamped ? renderer._xRight : Infinity,
            isClamped ? renderer._yBottom : -Infinity, isClamped ? renderer._yTop : Infinity
        ];
        for (let i = 0; i < values.length; i++) f64[(L.TOUCHING_NUMBERS >>> 3) + i] = values[i];
        this.last = {
            isClamped,
            shape,
            version: shape.version,
            silhouetteVersion: shape.silhouetteVersion,
            xLeft: renderer._xLeft,
            xRight: renderer._xRight,
            yBottom: renderer._yBottom,
            yTop: renderer._yTop
        };
    }
}

/** Code for an i32 or f64 that is always at the same address */
const global = address => [op.i32(0), op.i32load(address)];
const number = name => [op.i32(0), op.f64load(NUMBERS[name])];
const fround = [op.f32demote, op.f64promote];

/**
 * Code that finds out where the target of TOUCHING_SHAPE is now, which has to be the first argument of the function.
 * @param {any} m
 * @param {any} f
 * @param {any} useJS Label to go to if that isn't possible
 */
const placeShape = (m, f, useJS) => {
    const x = f.local(F64);
    const y = f.local(F64);
    const m12 = f.local(F64);
    const m13 = f.local(F64);
    const left = f.local(F64);
    const right = f.local(F64);
    const bottom = f.local(F64);
    const top = f.local(F64);
    const i12 = f.local(F64);
    const i13 = f.local(F64);

    // The position that flush() will give to the Drawable
    const position = (property, result) => [
        drawnPosition(m, property), fround, op.set(result)
    ];
    // See Shape#getBounds
    const bound = (name, offset, result) => [
        number(name), op.get(offset), op.f64add, op.set(result),
        global(L.TOUCHING_HULL), op.if(VOID, [op.get(result), fround, op.set(result)])
    ];
    // See Rectangle#clamp
    const clamp = (low, high, lowEdge, highEdge) => [
        op.get(low), number(lowEdge), op.f64max, number(highEdge), op.f64min, op.f64floor, op.set(low),
        op.get(high), number(highEdge), op.f64min, number(lowEdge), op.f64max, op.f64ceil, op.set(high)
    ];

    return {
        // Integers. The last column and row are included.
        left,
        right,
        bottom,
        top,
        // Numbers that touchesPixel needs
        i12,
        i13,
        /** Find the bounds, or return 0 if there are no pixels. */
        findBounds: [
            // Nothing about another sprite, or about this one except for its position, is waiting.
            op.get(0), op.i32load(L.TARGET_DIRTY),
            op.if(VOID, [
                op.get(0), op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_POSITION), op.i32ne,
                global(L.DIRTY_TARGETS), op.get(0), op.i32ne, op.i32or,
                op.get(0), op.i32load(L.TARGET_NEXT_DIRTY), op.i32or, op.brIf(useJS),
                position(L.TARGET_X, x),
                position(L.TARGET_Y, y)
            ], [
                global(L.DIRTY_TARGETS), op.brIf(useJS),
                number('x'), op.set(x),
                number('y'), op.set(y)
            ]),
            // Also true for NaN
            op.get(x), op.f64abs, op.f64(1e9), op.f64lt, op.get(y), op.f64abs, op.f64(1e9), op.f64lt, op.i32and,
            op.i32eqz, op.brIf(useJS),

            number('offsetX'), op.get(x), op.f64add, fround, op.set(m12),
            number('offsetY'), op.get(y), op.f64add, fround, op.set(m13),
            bound('minX', m12, left),
            bound('maxX', m12, right),
            bound('minY', m13, bottom),
            bound('maxY', m13, top),
            clamp(left, right, 'left', 'right'),
            clamp(bottom, top, 'bottom', 'top'),
            op.get(left), op.get(right), op.f64eq, op.get(bottom), op.get(top), op.f64eq, op.i32or,
            op.if(VOID, [op.i32(0), op.return])
        ],
        /** Find i12 and i13 after that. See Shape#prepare */
        findInverse: [
            number('scale'),
            number('m4'), op.get(m13), op.f64mul, op.get(m12), number('m5'), op.f64mul, op.f64sub,
            op.f64mul, fround, op.set(i12),
            number('scale'),
            op.get(m12), number('m1'), op.f64mul, number('m0'), op.get(m13), op.f64mul, op.f64sub,
            op.f64mul, fround, op.set(i13)
        ]
    };
};

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
    // Shape#isTouching. (x, y, two numbers of the inverse matrix) -> i32: 0 or 1
    touchesPixel: {
        params: [F64, F64, F64, F64], results: [I32],
        make: (m, f) => {
            const local = f.local(F64);
            const column = f.local(I32);
            const row = f.local(I32);
            const at = f.local(I32);
            // Leaves an integer. Everything outside of the silhouette is -2 or less, or the size or more.
            const place = (code, size) => [
                code, fround, op.tee(local), op.f64(0),
                op.get(local), op.f64abs, op.f64(FLOATING_POINT_ERROR_ALLOWANCE), op.f64ge, op.select,
                global(size), op.i32(1), op.i32sub, op.f64converts, op.f64mul, op.f64floor, op.i32truncs
            ];
            const isInside = (local2, size) => [op.get(local2), global(size), op.i32ltu];
            const pixel = offset => [op.get(at), op.i32load8u(offset)];
            const hasColumn = isInside(column, L.TOUCHING_COLUMNS);
            const hasRow = isInside(row, L.TOUCHING_ROWS);
            const increase = local2 => [op.get(local2), op.i32(1), op.i32add, op.set(local2)];
            const look = [
                op.get(row), global(L.TOUCHING_COLUMNS), op.i32mul, op.get(column), op.i32add,
                global(L.TOUCHING_SILHOUETTE), op.i32add, op.set(at), pixel(0), op.if(VOID, [op.i32(1), op.return])
            ];
            const lookIfInside = [hasColumn, hasRow, op.i32and, op.if(VOID, look)];
            return [
                place([
                    op.f64(0.5),
                    op.get(0), number('i0'), op.f64mul, op.get(1), number('i4'), op.f64mul, op.f64add,
                    op.get(2), op.f64add, op.f64sub
                ], L.TOUCHING_COLUMNS), op.set(column),
                place([
                    op.get(0), number('i1'), op.f64mul, op.get(1), number('i5'), op.f64mul, op.f64add,
                    op.get(3), op.f64add, op.f64(0.5), op.f64add
                ], L.TOUCHING_ROWS), op.set(row),
                lookIfInside,
                global(L.TOUCHING_NEAREST), op.if(VOID, [op.i32(0), op.return]),
                // The next column, the next row, and both
                increase(column), lookIfInside,
                increase(row), lookIfInside,
                op.get(column), op.i32(1), op.i32sub, op.set(column), lookIfInside,
                op.i32(0)
            ];
        }
    }
};

module.exports = {OwnShape, NUMBERS, FLOATING_POINT_ERROR_ALLOWANCE, functions, global, number, fround, placeShape};
