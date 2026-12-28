// @ts-check

const L = require('./layout');

/**
 * @fileoverview Lets extensions use single items of a list without moving the whole list out of memory.
 *
 * Reading .value of a list gives extensions a normal array and moves all items there. The next WebAssembly that needs an
 * item moves them back. That is best for blocks that use most of the items, and doesn't matter for short lists. But many
 * blocks use one item of a long list. For those, .value is an array-like Proxy that works on the list's memory. It behaves
 * like an array, and Array.isArray() is true for it, but structuredClone() and postMessage() refuse it.
 *
 * What a block does with a list is only known afterwards, so remember what it did the last time.
 */

/**
 * Lists of extensions can move while this isn't used up. That way they are normal arrays unless that is slow. The unit is
 * one item, and it takes about 30 nanoseconds to move that to JavaScript and back.
 */
const MAX_BUDGET = 5000;
const BUDGET_PER_MS = 100;
/** Moving takes some time even if there are no items. */
const FIXED_COST = 50;

/** A block that needs whole lists gets a proxy sometimes, to find out whether that is still true. */
const FIRST_CHECK = 16;
const MAX_CALLS_UNTIL_CHECK = 4096;

/** What one block does with one list */
class BlockUse {
    /** @param {Function|null} block */
    constructor (block) {
        this.block = block;
        /** Which call of the block this is about */
        this.call = -1;
        /** How often it used the proxy */
        this.count = 0;
        /** The value of count when it asked for .value the last time */
        this.lastCount = 0;
        /** Whether .value is a normal array during this call */
        this.moves = false;
        /** Whether the block used so many items the last time that moving all of them is better */
        this.needsAll = false;
        this.checkAfter = FIRST_CHECK;
        this.callsUntilCheck = FIRST_CHECK;
    }
}

/** @type {WeakMap<any, ListAccess>} */
const accessOf = new WeakMap();

/**
 * @param {string|symbol} key
 * @returns {number} -1 if this isn't an index
 */
const toIndex = key => {
    if (typeof key !== 'string') return -1;
    const length = key.length;
    if (length === 0 || length > 10 || (length > 1 && key.charCodeAt(0) === 48)) return -1;
    let index = 0;
    for (let i = 0; i < length; i++) {
        const digit = key.charCodeAt(i) - 48;
        if (digit < 0 || digit > 9) return -1;
        index = (index * 10) + digit;
    }
    return index < 0xffffffff ? index : -1;
};

/** What a proxy does. This is its handler, so the names of most methods are given. */
class ListAccess {
    /** @param {any} list WasmList */
    constructor (list) {
        this.list = list;
        this.store = list._store;
        /**
         * What the proxy stands for after something else was assigned to .value
         * @type {any[]|null}
         */
        this.detached = null;
        // Array.isArray() looks at the target. It also has properties that aren't items.
        this.proxy = new Proxy(/** @type {any[]} */ ([]), this);
        accessOf.set(this.proxy, this);
    }

    /** @returns {any[]|null} The array that has the items, or null if they are in memory */
    getArray () {
        return this.detached === null ? this.list._array : this.detached;
    }

    /** @returns {number} */
    getLength () {
        const array = this.getArray();
        return array === null ? this.store.I32[(this.list._address + L.LIST_LENGTH) >>> 2] : array.length;
    }

    /** @returns {any[]} For reading only. */
    read () {
        const array = this.getArray();
        if (array !== null) return array;
        const {list} = this;
        // This only takes time if something changed. It is quicker than moving the list, but not if a block does it often.
        if (!list.isViewCurrent()) this.countUses(this.getLength() >>> 3);
        return list.peek();
    }

    /** @param {number} uses */
    countUses (uses) {
        this.list._use.count += uses;
    }

    /** Has to be called whenever items change, except for adding some at the end. */
    forgetSearches () {
        this.store.I32[(this.list._address + L.LIST_SEARCHES) >>> 2] = 0;
    }

    /** Something else is about to be assigned to .value */
    detach () {
        this.detached = this.getArray() || this.store.readList(this.list._address, [], this.list._original);
    }

    /**
     * @param {number} index Has to be in the list
     * @param {any} value
     */
    write (index, value) {
        const {list, store} = this;
        // Like in moveListToWasm()
        store.write(store.U32[(list._address + L.LIST_DATA) >>> 2] + (index * 8), value ?? '');
        // If this is a number, it must not get the text of the one that was here.
        if (list._original && store.readItem(list, index) !== value) store.getOwnOriginal(list)[index] = null;
        if (typeof value !== 'number') store.I32[(list._address + L.LIST_CHANGED) >>> 2] = 1;
    }

    /** @param {any} value */
    push (value) {
        const {list, store} = this;
        const length = this.getLength();
        store.growList(list._address);
        store.I32[(list._address + L.LIST_LENGTH) >>> 2] = length + 1;
        this.write(length, value);
    }

    /** @param {any} value */
    setLength (value) {
        const length = value >>> 0;
        if (length !== Number(value)) throw new RangeError('Invalid array length');
        if (length < this.getLength()) this.forgetSearches();
        const {_original: original} = this.list;
        if (original && length < original.length) this.store.getOwnOriginal(this.list).length = length;
        while (this.getLength() < length) this.push('');
        this.store.I32[(this.list._address + L.LIST_LENGTH) >>> 2] = length;
    }

    /**
     * Array.prototype.splice for at most one item more than before
     * @param {number} start
     * @param {number} deleteCount
     * @param {any[]} items
     * @returns {any[]}
     */
    splice (start, deleteCount, items) {
        const {list, store} = this;
        const length = this.getLength();
        const removed = [];
        const header = list._address >>> 2;
        for (let i = 0; i < deleteCount; i++) removed.push(this.getItem(start + i));
        if (start < length) this.forgetSearches();
        if (list._original && start < list._original.length) {
            store.getOwnOriginal(list).splice(start, deleteCount, ...items.map(() => null));
        }
        if (items.length > deleteCount) store.growList(list._address);
        const data = store.U32[header + (L.LIST_DATA >>> 2)];
        const difference = items.length - deleteCount;
        if (start === 0 && difference < 0) {
            // Same as moving all others, but quicker.
            store.U32[header + (L.LIST_DATA >>> 2)] = data - (difference * 8);
            store.I32[header + (L.LIST_CAPACITY >>> 2)] += difference;
        } else if (difference !== 0) {
            const end = data + ((start + deleteCount) * 8);
            store.U8.copyWithin(end + (difference * 8), end, data + (length * 8));
        }
        store.I32[header + (L.LIST_LENGTH >>> 2)] = length + difference;
        items.forEach((item, i) => this.write(start + i, item));
        return removed;
    }

    /**
     * @param {number} index
     * @returns {any}
     */
    getItem (index) {
        const array = this.getArray();
        if (array !== null) return array[index];
        if (index >= this.store.I32[(this.list._address + L.LIST_LENGTH) >>> 2]) return;
        return this.store.readItem(this.list, index);
    }

    // --- Traps ---

    get (target, key) {
        const index = toIndex(key);
        if (index !== -1) {
            this.countUses(1);
            return this.getItem(index);
        }
        if (key === 'length') {
            this.countUses(1);
            return this.getLength();
        }
        if (methods.has(key) && !Object.prototype.hasOwnProperty.call(target, key)) return methods.get(key);
        return Reflect.get(target, key);
    }

    set (target, key, value) {
        const index = toIndex(key);
        if (index === -1 && key !== 'length') return Reflect.set(target, key, value);
        this.countUses(1);
        const array = this.getArray();
        if (array !== null) return Reflect.set(array, key, value);
        if (index === -1) {
            this.setLength(value);
        } else if (index < this.getLength()) {
            this.forgetSearches();
            this.write(index, value);
        } else {
            this.setLength(index);
            this.push(value);
        }
        return true;
    }

    has (target, key) {
        const index = toIndex(key);
        if (index === -1) return Reflect.has(target, key);
        const array = this.getArray();
        return array === null ? index < this.getLength() : index in array;
    }

    deleteProperty (target, key) {
        const index = toIndex(key);
        if (index === -1) return Reflect.deleteProperty(target, key);
        const array = this.getArray();
        if (array !== null) return Reflect.deleteProperty(array, key);
        // Lists have no holes.
        if (index < this.getLength()) {
            this.forgetSearches();
            this.write(index, '');
        }
        return true;
    }

    ownKeys (target) {
        const array = this.getArray();
        const items = array === null ? Array.from({length: this.getLength()}, (_, i) => String(i)) :
            Object.keys(array).filter(i => toIndex(i) !== -1);
        return [...items, ...Reflect.ownKeys(target)];
    }

    getOwnPropertyDescriptor (target, key) {
        if (key === 'length') {
            return {value: this.getLength(), writable: true, enumerable: false, configurable: false};
        }
        const index = toIndex(key);
        if (index === -1) return Reflect.getOwnPropertyDescriptor(target, key);
        if (!this.has(target, key)) return;
        return {value: this.get(target, key), writable: true, enumerable: true, configurable: true};
    }

    defineProperty (target, key, descriptor) {
        if (toIndex(key) === -1 && key !== 'length') return Reflect.defineProperty(target, key, descriptor);
        if (!('value' in descriptor)) return false;
        return this.set(target, key, descriptor.value);
    }
}

/**
 * Methods of arrays that would work without this, but much slower because they use many items.
 * @type {Map<any, Function>}
 */
const methods = new Map();

// None of these calls a function that could change the list in the meantime.
for (const name of ['indexOf', 'lastIndexOf', 'includes', 'join', 'toString', 'concat']) {
    const original = Array.prototype[name];
    methods.set(name, function (...args) {
        const access = accessOf.get(this);
        return original.apply(access ? access.read() : this, args.map(i => (accessOf.has(i) ? accessOf.get(i).read() : i)));
    });
}
// JSON.stringify() asks for it.
methods.set('toJSON', function () {
    const access = accessOf.get(this);
    return access ? access.read() : this;
});

const toInteger = value => Math.trunc(Number(value)) || 0;

/**
 * @param {any} value Argument that can be negative to count from the end
 * @param {number} length
 * @returns {number}
 */
const toPosition = (value, length) => {
    const position = toInteger(value);
    return position < 0 ? Math.max(length + position, 0) : Math.min(position, length);
};

methods.set('slice', function (first, last) {
    const access = accessOf.get(this);
    if (!access || access.getArray() !== null) {
        return Array.prototype.slice.call(access ? access.getArray() : this, first, last);
    }
    const length = access.getLength();
    const start = toPosition(first, length);
    const end = typeof last === 'undefined' ? length : toPosition(last, length);
    // Often this is a small part of a long list.
    if (end - start > length / 2) return access.read().slice(start, end);
    const result = [];
    for (let i = start; i < end; i++) result.push(access.getItem(i));
    access.countUses(result.length >>> 3);
    return result;
});

methods.set('splice', function (...args) {
    const access = accessOf.get(this);
    if (!access || access.getArray() !== null) return Array.prototype.splice.apply(access ? access.getArray() : this, args);
    const length = access.getLength();
    const start = toPosition(args[0], length);
    let deleteCount = 0;
    if (args.length === 1) deleteCount = length - start;
    else if (args.length > 1) deleteCount = Math.min(Math.max(toInteger(args[1]), 0), length - start);
    if (args.length - 2 - deleteCount > 1) return Array.prototype.splice.apply(this, args);
    access.countUses(1);
    return access.splice(start, deleteCount, args.slice(2));
});
methods.set('shift', function () {
    return this.splice(0, 1)[0];
});
methods.set('unshift', function (...args) {
    for (let i = args.length - 1; i >= 0; i--) this.splice(0, 0, args[i]);
    return this.length;
});

// Array.prototype.values() would work too, but this doesn't need the traps.
const ArrayIterator = Object.getPrototypeOf([][Symbol.iterator]());
const values = function () {
    const access = accessOf.get(this);
    if (!access) return Array.prototype.values.call(this);
    const iterator = Object.create(ArrayIterator);
    let index = 0;
    let done = false;
    iterator.next = () => {
        if (!done && index < access.getLength()) {
            access.countUses(1);
            return {value: access.getItem(index++), done};
        }
        done = true;
        return {value: void 0, done};
    };
    return iterator;
};
methods.set('values', values);
methods.set(Symbol.iterator, values);

/**
 * @param {any} list
 * @param {Function|null} block
 * @returns {BlockUse}
 */
const getUse = (list, block) => {
    if (list._use && list._use.block === block) return list._use;
    if (!list._usesByBlock) list._usesByBlock = new Map();
    let use = list._usesByBlock.get(block);
    if (!use) {
        use = new BlockUse(block);
        list._usesByBlock.set(block, use);
    }
    list._use = use;
    return use;
};

/**
 * Decide what .value is during this call of a block.
 * @param {BlockUse} use
 * @param {any} store
 * @param {number} length
 * @returns {boolean} true for a normal array
 */
const shouldMove = (use, store, length) => {
    if (use.needsAll) {
        if (--use.callsUntilCheck > 0) return true;
        use.checkAfter = Math.min(use.checkAfter * 4, MAX_CALLS_UNTIL_CHECK);
        use.callsUntilCheck = use.checkAfter;
        // getValue() sets this again if the block still needs all.
        use.needsAll = false;
        return false;
    }
    const now = store.runtime.currentMSecs;
    if (now !== store.budgetTime) {
        const added = Math.max(0, now - store.budgetTime) * BUDGET_PER_MS;
        store.moveBudget = Math.min(store.maximumBudget, store.moveBudget + added);
        store.budgetTime = now;
    }
    const cost = length + FIXED_COST;
    if (cost > store.moveBudget) return false;
    store.moveBudget -= cost;
    return true;
};

/**
 * @param {any} list WasmList whose items are in memory
 * @returns {any} what list.value is
 */
const getValue = list => {
    const store = list._store;
    const {block} = store;
    const use = getUse(list, block);
    const length = store.I32[(list._address + L.LIST_LENGTH) >>> 2];
    // Things that aren't blocks don't say when they start.
    const call = block === null ? store.runtime.currentMSecs : store.blockCalls;
    // Using an item through a proxy takes a few times as long as moving one.
    const limit = (length >>> 2) + 64;
    if (use.call !== call) {
        // Many blocks only ask for .value once, so this is the first time to notice.
        if (!use.moves && use.count > limit) use.needsAll = true;
        use.call = call;
        use.count = 0;
        use.lastCount = 0;
        use.moves = shouldMove(use, store, length);
    }
    // Only change what .value is after something was used, so that list.value === list.value is always true.
    if (!use.moves && use.count > limit && use.count !== use.lastCount) {
        use.needsAll = true;
        use.moves = true;
    }
    if (use.moves) {
        store.moveListToJS(list);
        return list._array;
    }
    use.lastCount = ++use.count;
    if (!list._access) list._access = new ListAccess(list);
    return list._access.proxy;
};

/**
 * @param {any} list WasmList
 * @param {any} value What is about to be assigned to .value
 * @returns {any} The value to use instead
 */
const beforeAssignment = (list, value) => {
    const source = accessOf.get(value);
    if (source) {
        if (source === list._access) return value;
        // Two lists can't use the same memory, so this is a copy.
        value = source.getArray() || source.read().slice();
    }
    // list.value = list.value
    if (list._access && (value === null || value !== list._array)) {
        list._access.detach();
        list._access = null;
    }
    return value;
};

module.exports = {getValue, beforeAssignment, MAX_BUDGET};
