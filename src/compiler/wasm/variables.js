// @ts-check

const Variable = require('../../engine/variable');
const listProxy = require('./list-proxy');
const L = require('./layout');

/**
 * @fileoverview Variables and lists whose value is in the memory that WebAssembly works on. Everything else in the VM and
 * extensions can use them like any other variable. Store.attachVariable() turns a normal Variable into one of these.
 */

/**
 * @param {any} variable
 * @returns {any} The properties that a normal variable has
 */
const variableToJSON = variable => {
    const {id, name, type, isCloud} = variable;
    return {id, name, type, isCloud, value: variable.peek()};
};

/**
 * Replaces Variable for scalars that WebAssembly uses. The value is in the store's memory while there is an address.
 */
class WasmScalar extends Variable {
    // @ts-ignore
    get value () {
        return this._address ? this._store.read(this._address) : this._value;
    }
    set value (value) {
        if (this._address) this._store.write(this._address, value);
        else this._value = value;
    }

    toJSON () {
        return variableToJSON(this);
    }
}

/**
 * Replaces Variable for lists that WebAssembly uses. The items are either in the store's memory or in an array.
 * Reading .value moves them to an array. The next WebAssembly that needs an item moves them back.
 */
class WasmList extends Variable {
    // _array is null while the items are in the store's memory. _view has the items for peek(), and _viewVersion is
    // what getListVersion() returned for it. _original has the text of items that are stored as numbers, or is null.

    // @ts-ignore
    get value () {
        return this._array === null ? listProxy.getValue(this) : this._array;
    }
    set value (value) {
        value = listProxy.beforeAssignment(this, value);
        if (value !== null && this._access && value === this._access.proxy) return;
        if (this._array === null) this._store.leaveMemory(this);
        this._array = value;
    }

    /**
     * The items without moving them. For reading only. Monitors ask for this in every frame and look at whether it is
     * the same array, so make it behave like a JavaScript list: it is always the same one, with the current items.
     * @returns {any[]}
     */
    peek () {
        if (this._array !== null) return this._array;
        if (!this._view) Object.defineProperty(this, '_view', {value: [], writable: true, configurable: true});
        // Most lists that are shown don't change in every frame, and some have hundreds of thousands of items.
        const version = this._store.getListVersion(this._address);
        const isSame = this._viewVersion === version;
        this._viewVersion = version;
        return this._store.readList(this._address, this._view, this._original, isSame ? this._view.length : 0);
    }

    /** @returns {boolean} Whether peek() would have nothing to do */
    isViewCurrent () {
        const {I32} = this._store;
        const header = this._address >>> 2;
        return !!this._view && I32[header + (L.LIST_SEARCHES >>> 2)] === this._viewVersion &&
            I32[header + (L.LIST_LENGTH >>> 2)] === this._view.length;
    }

    toJSON () {
        return variableToJSON(this);
    }
}

module.exports = {WasmScalar, WasmList};
