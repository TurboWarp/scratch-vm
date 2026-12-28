/**
 * @param {any} original
 * @returns {object|null} A copy, or null if converting it to JSON and back could do something else.
 */
const copyPlain = original => {
    if (Object.getPrototypeOf(original) !== Object.prototype) return null;
    // Browsers can do this for all properties at once.
    const copy = {...original};
    for (const key in copy) {
        if (key === 'toJSON' || key === '__proto__') return null;
        const value = copy[key];
        if (typeof value === 'object') {
            if (value === null || (copy[key] = copyPlain(value)) === null) return null;
        } else if (typeof value === 'number') {
            if (!Number.isFinite(value) || Object.is(value, -0)) return null;
        } else if (typeof value !== 'string' && typeof value !== 'boolean') {
            return null;
        }
    }
    return copy;
};

/**
 * Methods for cloning JavaScript objects.
 * @type {object}
 */
class Clone {
    /**
     * Deep-clone a "simple" object: one which can be fully expressed with JSON.
     * Non-JSON values, such as functions, will be stripped from the clone.
     * @param {object} original - the object to be cloned.
     * @returns {object} a deep clone of the original object.
     */
    static simple (original) {
        // This runs a few times for each clone. Most objects are small, and then JSON isn't necessary.
        const copy = original !== null && typeof original === 'object' ? copyPlain(original) : null;
        return copy === null ? JSON.parse(JSON.stringify(original)) : copy;
    }
}

module.exports = Clone;
