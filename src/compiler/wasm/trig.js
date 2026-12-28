// @ts-check

const {Func, Module, F64, I32, V128, VOID, op} = require('./encoder');
const L = require('./layout');

/**
 * @fileoverview Sine and cosine for WebAssembly, with the same results as tw-trig.js.
 *
 * Scratch rounds them to 10 decimals, so they only have to be exact enough to know which way to round. Angles are first
 * moved to -90 to 90 by adding a multiple of 180, which is exact, and one polynomial calculates the sine of the rest. If
 * the result is close to the middle between two decimals, or 0, JavaScript does it instead.
 *
 * Projects need the same angles again and again: the sine and the cosine of one angle, or the direction of the camera for
 * every point of a 3D model. So every place in a project has a slot in memory with the last angle and its results.
 */

/** For f64 r from -90 to 90, r * (POLYNOMIAL[0] + POLYNOMIAL[1] * r^2 + ...) is 1e10 * sin(r) with an error below 0.0004. */
const POLYNOMIAL = [
    174532925.19936746, -8860.961556710723, 0.13496016191276414, -9.7883824851171e-7, 4.14119553180897e-12,
    -1.145654135752097e-17, 2.142717200664409e-23
];
/** Adding this to a small number rounds it to an integer, whose lowest bit is the lowest bit of the result. */
const ROUND = 6755399441055744;

/** Used often enough that loading them from memory is faster than having them in the code. Every one is there twice. */
const NUMBERS = [
    ...POLYNOMIAL, 1 / 180, 180, ROUND, 1e10,
    // Results have to be closer than CLOSE - ERROR * angle to an integer. JavaScript calculates with PI * angle / 180, whose
    // error gets larger with the angle.
    0.4995, 5e-8
];
const CLOSE = 0.4995;
const ERROR = 5e-8;
/** Same position in both halves of the number, except for this one: 0 and 0.5 */
const HALF_TURN = NUMBERS.length;

/** Offsets in a slot */
const SLOT_ANGLE = 0;
const SLOT_SIN = 8;
const SLOT_COS = 16;
const SLOT_SIZE = 24;

/** @param {number} index */
const addressOf = index => L.TRIG_NUMBERS + (index * 16);

/** @param {Float64Array} F64Memory */
const writeTrigNumbers = F64Memory => {
    NUMBERS.forEach((number, i) => F64Memory.fill(number, addressOf(i) >>> 3, (addressOf(i) >>> 3) + 2));
    F64Memory[addressOf(HALF_TURN) >>> 3] = 0;
    F64Memory[(addressOf(HALF_TURN) >>> 3) + 1] = 0.5;
};

/** Instructions for one number, or for two at once */
const ONE = {
    type: F64,
    angle: op.get(0),
    load: op.f64load,
    add: op.f64add,
    sub: op.f64sub,
    mul: op.f64mul,
    abs: op.f64abs,
    nearest: op.f64nearest
};
const TWO = {
    type: V128,
    angle: [op.get(0), op.f64x2splat],
    load: op.v128load,
    add: op.f64x2add,
    sub: op.f64x2sub,
    mul: op.f64x2mul,
    abs: op.f64x2abs,
    nearest: op.f64x2nearest
};

/**
 * @param {import('./encoder').Func} f
 * @param {typeof ONE} kind
 * @param {any} half Code for what to add to the number of half turns: 0 for sine, 0.5 for cosine. null if it is 0.
 */
const polynomial = (f, kind, half) => {
    const {add, sub, mul} = kind;
    const [turns, rest, x2, x4, exact, rounded] = Array.from({length: 6}, () => f.local(kind.type));
    /** @param {number} number */
    const known = number => [op.i32(0), kind.load(addressOf(NUMBERS.indexOf(number)))];
    /** @param {number} i */
    const pair = i => [known(POLYNOMIAL[i]), op.get(x2), known(POLYNOMIAL[i + 1]), mul, add];
    return {
        turns,
        exact,
        rounded,
        known,
        code: [
            kind.angle, known(1 / 180), mul, half ? [half, add] : [], known(ROUND), add, op.set(turns),
            kind.angle, op.get(turns), known(ROUND), sub, half ? [half, sub] : [], known(180), mul, sub, op.tee(rest),
            op.get(rest), mul, op.tee(x2), op.get(x2), mul, op.set(x4),
            op.get(rest),
            pair(0), op.get(x4), pair(2), mul, add,
            op.get(x4), op.get(x4), mul, pair(4), op.get(x4), known(POLYNOMIAL[6]), mul, add, mul, add,
            mul, op.tee(exact), kind.nearest, op.set(rounded)
        ],
        // How far away the result is from an integer, plus the largest possible error
        distance: [
            op.get(exact), op.get(rounded), sub, kind.abs, kind.angle, kind.abs, known(ERROR), mul, add
        ]
    };
};

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: import('./encoder').Func) => any}>} */
const functions = {};

/** @param {boolean} isCos */
const makeOne = isCos => (m, f) => {
    const {code, turns, rounded, known, distance} = polynomial(f, ONE, isCos ? op.f64(0.5) : null);
    const size = [op.get(0), op.f64abs];
    return [
        code, distance, known(CLOSE), op.f64lt, op.get(rounded), op.f64(0), op.f64ne, op.i32and,
        op.ifLikely(F64, [
            // The result is negative after an odd number of half turns.
            op.get(rounded), op.i64reinterpret, op.get(turns), op.i64reinterpret, op.i64(63n), op.i64shl, op.i64xor,
            op.f64reinterpret, known(1e10), op.f64div
        ], [
            op.get(0), op.get(0), op.f64ne, op.if(VOID, [op.f64(NaN), op.return]),
            // Common angles whose result is 0. Its sign depends on how the angle was rounded when it was converted to radians.
            isCos ? [
                size, op.f64(90), op.f64eq, op.if(VOID, [op.f64(0), op.return]),
                size, op.f64(270), op.f64eq, op.if(VOID, [op.f64(-0), op.return])
            ] : [
                op.get(0), op.f64(0), op.f64eq, op.if(VOID, [op.f64(0), op.return]),
                size, op.f64(180), op.f64eq, op.if(VOID, [op.f64(0), op.get(0), op.f64copysign, op.return]),
                size, op.f64(360), op.f64eq, op.if(VOID, [op.f64(0), op.get(0), op.f64neg, op.f64copysign, op.return])
            ],
            op.get(0), op.call(m.js(isCos ? 'cos' : 'sin'))
        ])
    ];
};
functions.sin = {params: [F64], results: [F64], make: makeOne(false)};
functions.cos = {params: [F64], results: [F64], make: makeOne(true)};

// (angle, slot) -> result, which is also written to the slot
functions.sinToSlot = {
    params: [F64, I32], results: [F64],
    make: m => [
        op.get(1), op.get(0), op.f64store(SLOT_ANGLE),
        op.get(1), op.get(0), op.call(m.use('sin')), op.f64store(SLOT_SIN), op.get(1), op.f64load(SLOT_SIN)
    ]
};
functions.cosToSlot = {
    params: [F64, I32], results: [F64],
    make: m => [
        op.get(1), op.get(0), op.f64store(SLOT_ANGLE),
        op.get(1), op.get(0), op.call(m.use('cos')), op.f64store(SLOT_COS), op.get(1), op.f64load(SLOT_COS)
    ]
};

// (angle, slot): writes both results to the slot
functions.sinAndCosToSlot = {
    params: [F64, I32], results: [],
    make: (m, f) => {
        const {code, turns, rounded, known, distance} = polynomial(
            f, TWO, [op.i32(0), op.v128load(addressOf(HALF_TURN))]
        );
        return [
            op.get(1), op.get(0), op.f64store(SLOT_ANGLE),
            code, distance, known(CLOSE), op.f64x2lt,
            op.get(rounded), op.f64(0), op.f64x2splat, op.f64x2ne, op.v128and, op.i64x2allTrue,
            op.ifLikely(VOID, [
                op.get(1), op.get(rounded), op.get(turns), op.i32(63), op.i64x2shl, op.v128xor,
                known(1e10), op.f64x2div, op.v128store(SLOT_SIN)
            ], [
                op.get(1), op.get(0), op.call(m.use('sin')), op.f64store(SLOT_SIN),
                op.get(1), op.get(0), op.call(m.use('cos')), op.f64store(SLOT_COS)
            ])
        ];
    }
};

/** @returns {boolean} true if the browser can calculate with two numbers at once, which is about as fast as one. */
const supportsSimd = () => {
    const module = new Module();
    const func = module.add(new Func('test', [], [I32]));
    func.code = [op.f64(1), op.f64x2splat, op.i64x2allTrue];
    return WebAssembly.validate(module.encode());
};

/** After this many, places share slots. */
const MAX_SLOTS = 4096;

/**
 * Finds the slot for a place in a project. Two places can always share a slot, that is only slower if the angles are
 * different.
 */
class TrigSlots {
    /** @param {any} store */
    constructor (store) {
        this.store = store;
        this.hasSimd = supportsSimd();
        /** @type {Map<string, number>} */
        this.slots = new Map();
        /** @type {number[]} */
        this.addresses = [];
    }

    /**
     * @param {string} key Description of the angle
     * @returns {number} Address
     */
    get (key) {
        let address = this.slots.get(key);
        if (typeof address === 'undefined') {
            if (this.addresses.length < MAX_SLOTS) {
                address = this.store.alloc(SLOT_SIZE);
                this.store.F64[address >>> 3] = NaN;
                this.addresses.push(address);
            } else {
                address = this.addresses[this.slots.size % MAX_SLOTS];
            }
            this.slots.set(key, address);
        }
        return address;
    }

    /**
     * @param {any} m The generator
     * @param {string} key Description of the angle
     * @param {boolean} isCos
     * @param {boolean} needsBoth Whether both sine and cosine of this angle are used
     * @param {number} angle Local variable
     * @returns {any} code that turns the angle into its sine or cosine
     */
    code (m, key, isCos, needsBoth, angle) {
        const isTogether = needsBoth && this.hasSimd;
        // A slot only is for both if both are always written.
        const slot = op.i32(this.get(isTogether ? key : `${key} ${isCos ? 'cos' : 'sin'}`));
        const load = [slot, op.f64load(isCos ? SLOT_COS : SLOT_SIN)];
        const calculate = isTogether ?
            [op.get(angle), slot, op.call(m.use('sinAndCosToSlot')), load] :
            [op.get(angle), slot, op.call(m.use(isCos ? 'cosToSlot' : 'sinToSlot'))];
        return [
            op.tee(angle), slot, op.f64load(SLOT_ANGLE), op.f64eq,
            op.if(F64, load, calculate)
        ];
    }
}

module.exports = {
    functions,
    writeTrigNumbers,
    TrigSlots
};
