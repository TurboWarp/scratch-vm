/**
 * @fileoverview Fast trigonometry equivalent to Scratch's slow trigonometry.
 * 
 * The key observation is that Scratch only requires us to provide 10 digits of precision.
 * That lets us do some tricks that the browser's trig functions cannot do.
 * 
 * First, we compute a LUT of angles around a circle. We only need 1024 evenly spaced angles
 * for this.
 * 
 * For a given angle a, we find the nearest LUT entry and calculate the error x between them.
 * We then want to solve for sin(a + x) which is equivalent to sin(a) * cos(x) + cos(a) * sin(x)
 * (or similar formulas for the other trig functions). We have enough entries in the LUT that x
 * is small. Two Taylor series terms are enough to compute the value and error terms.
 * 
 * We use the error term to check whether this value is near a rounding boundary. In such cases,
 * we fall back to using the real Math.sin and Math.cos matching Scratch because the expansion
 * alone couldn't figure it out with enough precision. For sin/cos, this happens for less than
 * 0.1% of random floats from 0 to 360. Error increases for larger angles due to Scratch doing
 * radian conversion as (Math.PI * x) / 180 where the numerical error from Math.PI * x / 180
 * becomes significant.
 */

const TABLE_SIZE = 1024;
const TABLE_MASK = TABLE_SIZE - 1;
const QUARTER_TURN = TABLE_SIZE / 4;
const STEPS_PER_DEGREE = TABLE_SIZE / 360;
const DEGREES_PER_STEP = 360 / TABLE_SIZE;

const RADIANS = Math.PI / 180;
const SIN_1 = RADIANS;
const SIN_3 = (RADIANS ** 3) / 6;
const COS_2 = (RADIANS ** 2) / 2;
const COS_4 = (RADIANS ** 4) / 24;

// Magic floating point variable for rounding a number by adding then subtracting.
const ROUND = 6755399441055744;

// Sin uses [0, TABLE_SIZE]; cos uses [QUARTER_TURN, QUARTER_TURN + TABLE_SIZE]
const sinTable = new Float64Array(TABLE_SIZE + QUARTER_TURN);
for (let i = 0; i < sinTable.length; i++) {
    sinTable[i] = Math.sin((i * Math.PI * 2) / TABLE_SIZE) * 1e10;
}
const cosTable = sinTable.subarray(QUARTER_TURN);

/**
 * Equivalent to parseFloat(n.toFixed(10))
 * @param {number} n
 * @returns {number}
 */
const roundTo10Decimals = n => {
    if (Math.abs(n) < 1000) {
        const scaled = n * 1e10;
        const rounded = (scaled + ROUND) - ROUND;
        if (Math.abs(scaled - rounded) < 0.499) {
            return rounded / 1e10 || (n < 0 ? -0 : 0);
        }
    }
    return parseFloat(n.toFixed(10));
};

// You can't precompute Math.PI / 180 here to avoid a division; that breaks numerical precision.
const sinSlow = angle => roundTo10Decimals(Math.sin((Math.PI * angle) / 180));
const cosSlow = angle => roundTo10Decimals(Math.cos((Math.PI * angle) / 180));
const tanSlow = angle => {
    angle = angle % 360;
    switch (angle) {
    case -270:
    case 90:
        return Infinity;
    case -90:
    case 270:
        return -Infinity;
    }
    return roundTo10Decimals(Math.tan((Math.PI * angle) / 180));
};

/**
 * @param {number} angle Degrees.
 * @returns {number} Scratch sine.
 */
const sin = angle => {
    const size = Math.abs(angle);
    if (size < 2 ** 20) {
        const step = ((angle * STEPS_PER_DEGREE) + ROUND) - ROUND;
        const index = step & TABLE_MASK;
        const x = angle - (step * DEGREES_PER_STEP);
        const x2 = x * x;
        const scaled = (sinTable[index] * (1 - (x2 * (COS_2 - (x2 * COS_4))))) +
            (cosTable[index] * x * (SIN_1 - (x2 * SIN_3)));
        const rounded = (scaled + ROUND) - ROUND;
        if (Math.abs(scaled - rounded) < 0.4998 - (size * 5e-8) && rounded !== 0) return rounded / 1e10;
    }
    if (angle === 0) return 0;
    return sinSlow(angle);
};

/**
 * @param {number} angle Degrees.
 * @returns {number} Scratch cosine.
 */
const cos = angle => {
    const size = Math.abs(angle);
    if (size < 2 ** 20) {
        const step = ((angle * STEPS_PER_DEGREE) + ROUND) - ROUND;
        const index = step & TABLE_MASK;
        const x = angle - (step * DEGREES_PER_STEP);
        const x2 = x * x;
        const scaled = (cosTable[index] * (1 - (x2 * (COS_2 - (x2 * COS_4))))) -
            (sinTable[index] * x * (SIN_1 - (x2 * SIN_3)));
        const rounded = (scaled + ROUND) - ROUND;
        if (Math.abs(scaled - rounded) < 0.4998 - (size * 5e-8) && rounded !== 0) return rounded / 1e10;
    }
    return cosSlow(angle);
};

/**
 * @param {number} angle Degrees.
 * @returns {number} Scratch tangent.
 */
const tan = angle => {
    if (Math.abs(angle) < 360) {
        const step = ((angle * STEPS_PER_DEGREE) + ROUND) - ROUND;
        const index = step & TABLE_MASK;
        const x = angle - (step * DEGREES_PER_STEP);
        const x2 = x * x;
        const sinX = x * (SIN_1 - (x2 * SIN_3));
        const cosX = 1 - (x2 * (COS_2 - (x2 * COS_4)));
        const scaledCos = (cosTable[index] * cosX) - (sinTable[index] * sinX);
        if (Math.abs(scaledCos) > 1e9) {
            const scaledSin = (sinTable[index] * cosX) + (cosTable[index] * sinX);
            const scaled = (scaledSin / scaledCos) * 1e10;
            const rounded = (scaled + ROUND) - ROUND;
            if (Math.abs(scaled - rounded) < 0.48 && rounded !== 0) return rounded / 1e10;
        }
    }
    if (angle === 0) return 0;
    return tanSlow(angle);
};

module.exports = {
    sin,
    cos,
    tan,
    // For the WebAssembly version of these functions
    sinTable
};
