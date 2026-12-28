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
        // This runs a few times for each clone. Most objects are small and flat, and then JSON isn't necessary.
        if (original !== null && typeof original === 'object' && Object.getPrototypeOf(original) === Object.prototype) {
            const copy = {};
            for (const key of Object.keys(original)) {
                const value = original[key];
                const isSimple = typeof value === 'number' ?
                    Number.isFinite(value) && !Object.is(value, -0) :
                    typeof value === 'string' || typeof value === 'boolean';
                if (!isSimple || key === 'toJSON' || key === '__proto__') return JSON.parse(JSON.stringify(original));
                copy[key] = value;
            }
            return copy;
        }
        return JSON.parse(JSON.stringify(original));
    }
}

module.exports = Clone;
