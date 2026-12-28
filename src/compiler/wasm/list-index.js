// @ts-check

const Cast = require('../../util/cast');
const L = require('./layout');

/** This would need too much memory for longer lists. */
const MAX_LENGTH = 300000;

/**
 * @param {string} text
 * @returns {number|string|null} The same for all text and numbers that Scratch considers equal. null for infinity: "1e999"
 *   and "infinity" are both equal to Infinity, but not to each other.
 */
const getKey = text => {
    const number = Number(text);
    // Text without any visible characters is not equal to 0.
    if (number !== number || (number === 0 && Cast.compare(text, 0) !== 0)) {
        const key = text.toLowerCase();
        return key === 'infinity' || key === '-infinity' ? null : key;
    }
    return Math.abs(number) === Infinity ? null : number;
};

/**
 * Finds items of a list without looking at all of them. Some projects have dictionaries with thousands of items.
 */
class ListIndex {
    /**
     * @param {import('./store').Store} store
     * @param {number} address of the list's header
     * @param {number} version See Store.getListVersion()
     */
    constructor (store, address, version) {
        this.store = store;
        this.address = address;
        this.version = version;
        /**
         * Where each value is for the first time, starting at 1
         * @type {Map<number|string, number>}
         */
        this.places = new Map();
        /** How many items are in there */
        this.length = 0;
    }

    /** @returns {boolean} Whether items have changed */
    isOutdated () {
        return this.store.I32[(this.address + L.LIST_SEARCHES) >>> 2] !== this.version;
    }

    /** @returns {boolean} false if the list has something that can be equal to different values, or is too long */
    addNewItems () {
        const {store, address, places} = this;
        const {F64, U32} = store;
        const length = U32[(address + L.LIST_LENGTH) >>> 2];
        const data = U32[(address + L.LIST_DATA) >>> 2];
        if (length > MAX_LENGTH) return false;
        for (let i = this.length; i < length; i++) {
            /** @type {number|string|null} */
            let key = F64[(data >>> 3) + i];
            if (!Number.isFinite(key)) {
                const item = (data >>> 2) + (i * 2);
                if (U32[item + 1] !== L.TAG_STRING) return false;
                key = getKey(store.peekString(U32[item]));
                if (key === null) return false;
            }
            if (!places.has(key)) places.set(key, i + 1);
        }
        this.length = length;
        return true;
    }

    /**
     * @param {any} value
     * @returns {number} The index of the first item that is equal to this, starting at 1. 0 if there is none, and -1 if all
     *   items have to be searched.
     */
    find (value) {
        if (typeof value === 'string') value = getKey(value);
        else if (!Number.isFinite(value)) return -1;
        if (value === null) return -1;
        const {store, address} = this;
        if (this.length !== store.U32[(address + L.LIST_LENGTH) >>> 2] && !this.addNewItems()) {
            // Don't try that again until items change.
            store.I32[(address + L.LIST_SCANS) >>> 2] = -(2 ** 31);
            this.places.clear();
            this.length = 0;
            return -1;
        }
        return this.places.get(value) || 0;
    }
}

module.exports = ListIndex;
