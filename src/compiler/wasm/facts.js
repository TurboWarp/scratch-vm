// @ts-check

const {InputOpcode, InputType} = require('../enums');
const {IROptimizer} = require('../iroptimizer');
const {variableKey} = require('./analysis');

/**
 * @fileoverview What is known about values while a function is generated: their types, and for whole numbers their
 * smallest and largest possible value.
 */

/**
 * @typedef Fact
 * @property {number} type InputType: everything that the value can be
 * @property {number} low Smallest possible value if this is always a whole number and never -0. NaN if not.
 * @property {number} high Largest possible value, or NaN
 */

/** Whole numbers up to this can be calculated exactly */
const MAX_EXACT = 2 ** 53;

/**
 * A variable that a loop counts with is kept as a 32 bit integer. Its value is checked when the loop starts, and again
 * each time the loop calls check(). In between it can only change by up to MAX_STEP per iteration, so it never gets
 * larger than COUNTER_LIMIT. This is small enough to add and multiply two of them.
 */
const CHECKED_LIMIT = 2 ** 24;
const COUNTER_LIMIT = 2 ** 25;
const MAX_STEP = 2 ** 13;

/** @type {Fact} */
const ANYTHING = Object.freeze({type: InputType.ANY, low: NaN, high: NaN});
/** @type {Fact} */
const ANY_NUMBER = Object.freeze({type: InputType.NUMBER_OR_NAN, low: NaN, high: NaN});
/** @type {Fact} Number that isn't NaN */
const REAL_NUMBER = Object.freeze({type: InputType.NUMBER, low: NaN, high: NaN});

/**
 * @param {number} type
 * @returns {Fact}
 */
const typeFact = type => ({type, low: NaN, high: NaN});

/**
 * @param {number} low
 * @param {number} high
 * @returns {Fact}
 */
const wholeFact = (low, high) => {
    if (!(low >= -MAX_EXACT && high <= MAX_EXACT)) return typeFact(InputType.NUMBER_INT & ~InputType.NUMBER_NEG_ZERO);
    let type = 0;
    if (high > 0) type |= InputType.NUMBER_POS_INT;
    if (low <= 0 && high >= 0) type |= InputType.NUMBER_ZERO;
    if (low < 0) type |= InputType.NUMBER_NEG_INT;
    // Get rid of -0
    return {type, low: low + 0, high: high + 0};
};

/** Fact for variables that loops count with */
const COUNTER = Object.freeze(wholeFact(-COUNTER_LIMIT, COUNTER_LIMIT));
/** Same, but never negative. That makes remainders easier. */
const POSITIVE_COUNTER = Object.freeze(wholeFact(0, COUNTER_LIMIT));

/** @param {Fact} fact */
const isWhole = fact => fact.low === fact.low;

/**
 * @param {Fact} fact
 * @returns {boolean} true if a 32 bit integer can always hold the value
 */
const fitsI32 = fact => fact.low >= -(2 ** 31) && fact.high < 2 ** 31;

/**
 * @param {Fact} a
 * @param {Fact} b
 * @returns {Fact} What is true for both
 */
const either = (a, b) => (
    isWhole(a) && isWhole(b) ?
        wholeFact(Math.min(a.low, b.low), Math.max(a.high, b.high)) :
        typeFact(a.type | b.type)
);

/**
 * @param {Fact} fact
 * @param {Fact} expected
 * @param {number} [extra] How much larger it can be. This does not matter for 0.
 * @returns {boolean}
 */
const isInRange = (fact, expected, extra = 0) => (
    fact.low >= (expected.low < 0 ? expected.low - extra : expected.low) &&
    fact.high <= expected.high + extra
);

/**
 * @param {Fact} a
 * @param {Fact} b
 * @returns {boolean} true if b is true for everything that a is true for.
 */
const implies = (a, b) => (
    isWhole(b) ? isInRange(a, b) : (a.type & ~b.type) === 0
);

/**
 * @param {number} opcode
 * @param {number} type Type according to the IR
 * @param {Record<string, {type: number}>} inputs
 */
const calculateType = (opcode, type, inputs) => (
    // The state is only used for variables.
    IROptimizer.prototype.getInputType.call(null, /** @type {any} */ ({opcode, type, inputs}), /** @type {any} */ (null))
);

/**
 * @param {Fact} a
 * @param {Fact} b
 * @param {boolean} ignoresZeroSign
 * @returns {Fact|null}
 */
const multiplyWhole = (a, b, ignoresZeroSign) => {
    // Multiplying 0 with something negative is -0.
    const canBeNegativeZero = (
        (a.low <= 0 && a.high >= 0 && b.low < 0) ||
        (b.low <= 0 && b.high >= 0 && a.low < 0)
    );
    if (canBeNegativeZero && !ignoresZeroSign) return null;
    const ends = [a.low * b.low, a.low * b.high, a.high * b.low, a.high * b.high];
    return wholeFact(Math.min(...ends), Math.max(...ends));
};

/**
 * @typedef Environment
 * @property {{get: (key: string) => Fact|undefined}} variables
 * @property {Array<Fact|undefined>} arguments Facts about the arguments of the current custom block
 * @property {boolean} [ignoresZeroSign] true to treat -0 like 0, which is right for indexes and what is added to them
 * @property {Map<any, Fact>} [known] Facts about inputs that were already calculated. Modified in place.
 */

/**
 * Types from the IR leave out that positions are NaN after moving by Infinity, and so does everything that is calculated
 * from them. The JavaScript version relies on these types too, so isAlways() in wasmgen.js still uses them first. But
 * conversions that the IR asks for must stay, so facts always include it.
 * @param {number} type
 * @returns {number}
 */
const withNaN = type => ((type & InputType.NUMBER) === 0 ? type : type | InputType.NUMBER_NAN);

/**
 * @param {any} input IntermediateInput without custom blocks in it
 * @param {Environment} environment
 * @returns {Fact}
 */
const factOf = (input, environment) => {
    const {known} = environment;
    if (typeof known === 'undefined') return calculateFact(input, environment);
    let fact = known.get(input);
    if (typeof fact === 'undefined') {
        fact = calculateFact(input, environment);
        known.set(input, fact);
    }
    return fact;
};

/**
 * @param {any} input
 * @param {Environment} environment
 * @returns {Fact}
 */
const calculateFact = (input, environment) => {
    const {opcode, inputs, type} = input;
    /** @param {number} other */
    const refine = other => {
        const both = type & other;
        return typeFact((both === 0 ? type : both) | (other & InputType.NUMBER_NAN));
    };
    /** @param {Fact[]} operands */
    const calculated = (...operands) => {
        const canBeNaN = operands.some(i => (i.type & InputType.NUMBER_NAN) !== 0);
        return typeFact(canBeNaN ? withNaN(type) : type);
    };

    switch (opcode) {
    case InputOpcode.CONSTANT: {
        const {value} = inputs;
        if (Number.isInteger(value) && Math.abs(value) <= MAX_EXACT && !Object.is(value, -0)) {
            return wholeFact(value, value);
        }
        return typeFact(type);
    }

    case InputOpcode.VAR_GET: {
        const fact = environment.variables.get(variableKey(inputs.variable));
        if (!fact) return typeFact(withNaN(type));
        return isWhole(fact) ? fact : refine(fact.type);
    }
    case InputOpcode.PROCEDURE_ARGUMENT: {
        const fact = environment.arguments[inputs.index];
        if (!fact) return typeFact(withNaN(type));
        return isWhole(fact) ? fact : refine(fact.type);
    }

    case InputOpcode.CAST_NUMBER:
    case InputOpcode.CAST_NUMBER_OR_NAN:
    case InputOpcode.CAST_NUMBER_INDEX: {
        // See letterAsInteger() in wasmgen.js
        if (opcode === InputOpcode.CAST_NUMBER && inputs.target.opcode === InputOpcode.OP_LETTER_OF) return wholeFact(0, 9);
        const target = factOf(inputs.target, environment);
        if (isWhole(target)) return target;
        if ((target.type & ~InputType.BOOLEAN) === 0) return wholeFact(0, 1);
        return refine(calculateType(opcode, type, {target}));
    }

    case InputOpcode.OP_ADD:
    case InputOpcode.OP_SUBTRACT:
    case InputOpcode.OP_MULTIPLY:
    case InputOpcode.OP_DIVIDE: {
        const left = factOf(inputs.left, environment);
        const right = factOf(inputs.right, environment);
        if (isWhole(left) && isWhole(right)) {
            /** @type {Fact|null} */
            let result = null;
            if (opcode === InputOpcode.OP_ADD) result = wholeFact(left.low + right.low, left.high + right.high);
            if (opcode === InputOpcode.OP_SUBTRACT) result = wholeFact(left.low - right.high, left.high - right.low);
            if (opcode === InputOpcode.OP_MULTIPLY) result = multiplyWhole(left, right, !!environment.ignoresZeroSign);
            if (result && isWhole(result)) return result;
        }
        return refine(
            calculateType(opcode, type, {left, right}) | ((left.type | right.type) & InputType.NUMBER_NAN)
        );
    }

    case InputOpcode.OP_MOD: {
        const left = factOf(inputs.left, environment);
        const right = factOf(inputs.right, environment);
        // The result for negative numbers could be -0.
        if (left.low >= 0 && right.low > 0) return wholeFact(0, Math.min(left.high, right.high - 1));
        if (environment.ignoresZeroSign && isWhole(left) && right.low > 0) return wholeFact(0, right.high - 1);
        return calculated(left, right);
    }

    case InputOpcode.OP_ABS: {
        const fact = factOf(inputs.value, environment);
        const {low, high} = fact;
        if (isWhole(fact)) return wholeFact(low > 0 ? low : 0, Math.max(Math.abs(low), Math.abs(high)));
        return calculated(fact);
    }
    case InputOpcode.OP_FLOOR:
    case InputOpcode.OP_CEILING:
    case InputOpcode.OP_ROUND: {
        const {value} = inputs;
        const fact = factOf(value, environment);
        if (isWhole(fact)) return fact;
        const division = value.opcode === InputOpcode.CAST_NUMBER ? value.inputs.target : value;
        if (division.opcode === InputOpcode.OP_DIVIDE) {
            const left = factOf(division.inputs.left, environment);
            const right = factOf(division.inputs.right, environment);
            // Rounding small negative numbers up is -0. Rounding the quotient of two whole numbers never makes it whole.
            if (right.low > 0 && isWhole(left) && (left.low >= 0 || opcode === InputOpcode.OP_FLOOR)) {
                return wholeFact(Math.min(0, left.low), Math.max(0, left.high));
            }
        }
        return calculated(fact);
    }

    case InputOpcode.LIST_LENGTH:
    case InputOpcode.LIST_INDEX_OF:
        // All memory has space for fewer than 2 ** 29 values
        return wholeFact(0, 2 ** 29);
    case InputOpcode.OP_LENGTH:
        return wholeFact(0, 2 ** 30);
    }
    return typeFact(withNaN(type));
};

module.exports = {
    ANYTHING,
    ANY_NUMBER,
    REAL_NUMBER,
    COUNTER,
    POSITIVE_COUNTER,
    CHECKED_LIMIT,
    COUNTER_LIMIT,
    MAX_STEP,
    typeFact,
    wholeFact,
    isWhole,
    fitsI32,
    either,
    isInRange,
    implies,
    factOf
};
