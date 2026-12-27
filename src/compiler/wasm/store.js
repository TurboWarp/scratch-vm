// @ts-check

const Variable = require('../../engine/variable');
const Trig = require('../../util/tw-trig');
const Cast = require('../../util/cast');
const log = require('../../util/log');
const L = require('./layout');
const Allocator = require('./allocator');
const {globalState} = require('../jsexecute');

/**
 * @fileoverview Owner of the memory that generated WebAssembly works on: strings, variables, and lists.
 */

const PINNED_NUMBERS = 1024;
/** Lists with less space than this always keep it. */
const MIN_TRIMMED_CAPACITY = 8192;
/** How many strings moveListToWasm() remembers */
const MAX_KNOWN_STRINGS = 50000;

/**
 * @param {number} length
 * @returns {number} How much space to make for something of this length that will probably grow. Unused space hurts
 * more when there is a lot of it, and Allocator.extend() usually means that nothing has to be copied.
 */
const grow = length => {
    if (length < 2 ** 16) return Math.max(7, (length * 2) - 1);
    return Math.ceil(length * (length < 2 ** 20 ? 1.5 : 1.25));
};

/**
 * See isNotActuallyZero in jsexecute.
 * @param {string} val
 * @returns {boolean}
 */
const isNotActuallyZero = val => {
    for (let i = 0; i < val.length; i++) {
        const code = val.charCodeAt(i);
        if ((code >= 48 && code <= 57) || code === 9) {
            return false;
        }
    }
    return true;
};

/**
 * @returns {WebAssembly.Memory}
 */
const createMemory = () => {
    // Browsers can reserve address space for the maximum. 32 bit browsers and some phones don't have that much.
    for (let maximum = 65536; maximum >= 4096; maximum /= 2) {
        try {
            return new WebAssembly.Memory({initial: 64, maximum});
        } catch (e) {
            // Try a smaller one
        }
    }
    throw new Error('wasm: could not make memory');
};

/**
 * @param {number} index
 * @returns {number} Size of a target's additional memory. Doubles each time so that there is no limit in practice.
 */
const chunkSize = index => L.CHUNK_SIZE * (2 ** index);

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
    // _array is null while the items are in the store's memory.

    // @ts-ignore
    get value () {
        if (this._array === null) this._store.moveListToJS(this);
        return this._array;
    }
    set value (value) {
        if (this._array === null) this._store.freeListItems(this._address);
        this._array = value;
    }

    /**
     * The items without moving them. For reading only.
     * @returns {any[]}
     */
    peek () {
        return this._array === null ? this._store.readList(this._address) : this._array;
    }

    toJSON () {
        return variableToJSON(this);
    }
}

/**
 * Where a sprite's variables are, relative to each of its targets.
 */
class SpriteLayout {
    constructor (capacity) {
        /** @type {Map<string, {id: string, type: string, chunk: number, offset: number}>} */
        this.slots = new Map();
        this.capacity = capacity;
        this.used = 0;
        /** @type {number[]} */
        this.chunkUsed = [];
    }

    /**
     * @param {string} id
     * @param {string} type
     */
    add (id, type) {
        const size = type === Variable.LIST_TYPE ? L.LIST_SIZE : 8;
        let slot;
        if (this.used + size <= this.capacity) {
            slot = {id, type, chunk: -1, offset: L.TARGET_VARIABLES + this.used};
            this.used += size;
        } else {
            let chunk = this.chunkUsed.length - 1;
            if (chunk === -1 || this.chunkUsed[chunk] + size > chunkSize(chunk)) {
                chunk++;
                if (chunk === L.TARGET_CHUNKS) throw new Error('wasm: too many variables were added to this sprite');
                this.chunkUsed.push(0);
            }
            slot = {id, type, chunk, offset: this.chunkUsed[chunk]};
            this.chunkUsed[chunk] += size;
        }
        this.slots.set(id, slot);
        return slot;
    }
}

class TargetMemory {
    constructor (target, address, layout) {
        this.target = target;
        this.address = address;
        /** @type {SpriteLayout} */
        this.layout = layout;
        /** @type {number[]} */
        this.chunks = [];
        /** @type {Map<string, any>} Attached variables by ID */
        this.variables = new Map();
    }
}

class Store {
    constructor (runtime) {
        this.runtime = runtime;
        this.memory = createMemory();
        this.refreshViews();

        this.F64.set(Trig.sinTable, L.SIN_TABLE >>> 3);
        for (let i = -L.POWERS; i <= L.POWERS; i++) {
            this.F64[(L.POWER_TABLE >>> 3) + L.POWERS + i] = 10 ** i;
        }
        this.allocator = new Allocator(this);
        /** @type {any[]} Every list that is attached, by the number in LIST_OWNER */
        this.lists = [];

        /** @type {any[]} */
        this.strings = [];
        /** @type {number[]} */
        this.freeHandles = [];
        this.stringCapacity = 0;
        this.stringTable = 0;
        this.growStrings(4096);
        /** @type {Map<string, number>} */
        this.constants = new Map();
        /** @type {Map<string, number>} */
        this.folds = new Map();
        this.nextFold = 1;
        /** About how many strings were made since the last garbage collection */
        this.stringsMade = 0;
        this.stringsUntilCollection = 100000;
        this.addFixedStrings();

        /** @type {TargetMemory[]} */
        this.targets = [];
        /** @type {number[]} */
        this.freeTargets = [];
        /** @type {number[]} */
        this.freeLists = [];
        /** @type {TargetMemory[]} Freed when no script is running */
        this.targetsToFree = [];
        /** @type {any[]} Scripts that saved something to memory. Can contain null. */
        this.scripts = [];
        /** @type {number[]} */
        this.freeScripts = [];
        /** @type {any} The script that is running unless the scheduler runs it. Use getCurrentScript(). */
        this.currentScript = null;
        /** Functions of scripts that can pause */
        this.table = new WebAssembly.Table({initial: 0, element: 'anyfunc'});
        /** @type {number[]} */
        this.freeTableIndexes = [];
        /** @type {any} */
        this.scheduler = null;
        /** Whether any script reads the mouse from memory */
        this.usesMouse = false;
        /** @type {Map<any, number>} */
        this.watchedKeys = new Map();
        this.setTime(runtime.currentMSecs);
        /** How many scripts are currently on the stack */
        this.depth = 0;

        // Tests change these to make rare things happen all the time.
        /** Iterations of loops until the next call of check() in index.js */
        this.loopBudget = 1000;
        /** Iterations of loops until they check whether they are stuck. JavaScript uses the same number. */
        this.stuckBudget = 100;
        /** Leave and enter functions again whenever check() is called */
        this.restartAlways = false;
        /** Don't collect garbage before this many strings were made */
        this.minimumGarbage = 100000;
    }

    refreshViews () {
        const buffer = this.memory.buffer;
        this.F64 = new Float64Array(buffer);
        this.I32 = new Int32Array(buffer);
        this.U32 = new Uint32Array(buffer);
        this.U16 = new Uint16Array(buffer);
        this.U8 = new Uint8Array(buffer);
    }

    // --- Things that scripts read a lot ---

    /** @param {number} currentMSecs */
    setTime (currentMSecs) {
        this.F64[L.NOW >>> 3] = currentMSecs;
    }

    /**
     * @param {*} key Input of the key pressed block
     * @returns {number} Address of an i32 that is 1 while the key is pressed
     */
    watchKey (key) {
        let address = this.watchedKeys.get(key);
        if (typeof address === 'undefined') {
            address = this.alloc(8);
            this.watchedKeys.set(key, address);
            this.I32[address >>> 2] = this.runtime.ioDevices.keyboard.getKeyIsDown(key) ? 1 : 0;
        }
        return address;
    }

    /** Get the current state of keyboard and mouse. Call this whenever it could have changed. */
    updateInput () {
        const {mouse, keyboard} = this.runtime.ioDevices;
        for (const [key, address] of this.watchedKeys) {
            this.I32[address >>> 2] = keyboard.getKeyIsDown(key) ? 1 : 0;
        }
        if (!this.usesMouse) return;
        this.F64[L.MOUSE_X >>> 3] = mouse.getScratchX();
        this.F64[L.MOUSE_Y >>> 3] = mouse.getScratchY();
        this.I32[L.MOUSE_DOWN >>> 2] = mouse.getIsDown() ? 1 : 0;
    }

    // --- Memory. See Allocator. Tests replace these three to find mistakes. ---

    /**
     * @param {number} bytes
     * @returns {number} Address, divisible by 8. The memory is not cleared.
     */
    alloc (bytes) {
        return this.allocator.alloc(bytes);
    }

    /** @param {number} address */
    free (address) {
        this.allocator.free(address);
    }

    /**
     * @param {number} address
     * @returns {number} Bytes that fit there
     */
    sizeOf (address) {
        return this.allocator.sizeOf(address);
    }

    /**
     * Free the unused ends of large lists. This never moves items, so it is possible at any time.
     */
    trimLists () {
        const {I32, U32} = this;
        for (const list of this.lists) {
            if (!list || list._array !== null) continue;
            const header = list._address >>> 2;
            const base = U32[header + (L.LIST_BASE >>> 2)];
            const capacity = I32[header + (L.LIST_CAPACITY >>> 2)];
            const length = I32[header + (L.LIST_LENGTH >>> 2)];
            if (base === 0 || capacity < MIN_TRIMMED_CAPACITY || length > capacity / 2) continue;
            const before = U32[header + (L.LIST_DATA >>> 2)] - base;
            this.allocator.shrink(base, before + (grow(length) * 8));
            I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor((this.sizeOf(base) - before) / 8);
        }
    }

    // --- Values ---

    /**
     * @param {number} address
     * @returns {*}
     */
    read (address) {
        const value = this.F64[address >>> 3];
        if (value === value) return value;
        const tag = this.U32[(address + 4) >>> 2];
        if (tag === L.TAG_STRING || tag === L.TAG_OBJECT) return this.strings[this.U32[address >>> 2]];
        if (tag === L.TAG_BOOLEAN) return this.U32[address >>> 2] !== 0;
        return NaN;
    }

    /**
     * @param {number} address
     * @param {*} value
     */
    write (address, value) {
        if (typeof value === 'number') {
            if (value === value) {
                this.F64[address >>> 3] = value;
            } else {
                this.U32[address >>> 2] = 0;
                this.U32[(address + 4) >>> 2] = 0x7ff80000;
            }
        } else if (typeof value === 'string') {
            const handle = this.string(value);
            this.U32[address >>> 2] = handle;
            this.U32[(address + 4) >>> 2] = L.TAG_STRING;
        } else if (typeof value === 'boolean') {
            this.U32[address >>> 2] = value ? 1 : 0;
            this.U32[(address + 4) >>> 2] = L.TAG_BOOLEAN;
        } else {
            const handle = this.newHandle(value, 0);
            this.U32[address >>> 2] = handle;
            this.U32[(address + 4) >>> 2] = L.TAG_OBJECT;
        }
    }

    // --- Strings ---

    /** @param {number} capacity */
    growStrings (capacity) {
        const bytes = capacity * (1 << L.STRING_SHIFT);
        let address = this.stringTable;
        if (address === 0 || !this.allocator.extend(address, bytes)) {
            address = this.alloc(bytes);
            if (this.stringTable !== 0) {
                const used = this.stringTable + (this.stringCapacity * (1 << L.STRING_SHIFT));
                this.U8.copyWithin(address, this.stringTable, used);
                this.free(this.stringTable);
            }
        }
        this.stringTable = address;
        this.stringCapacity = Math.floor(this.sizeOf(address) / (1 << L.STRING_SHIFT));
        this.U32[L.STRING_TABLE >>> 2] = address;
    }

    addFixedStrings () {
        for (let i = 0; i < 256; i++) this.newHandle(String.fromCharCode(i), 1);
        this.newHandle('', 0);
        this.newHandle('true', 4);
        this.newHandle('false', 5);
        this.newHandle('', 0);
        for (let i = 0; i < L.FIRST_FREE_HANDLE; i++) {
            this.parse(i);
            this.fold(i);
            this.I32[this.flagsOf(i)] |= L.STRING_PINNED;
        }
        /** @type {number[]} Handles of the text of small integers */
        this.integers = [];
        for (let i = 0; i < PINNED_NUMBERS; i++) this.integers.push(this.constant(String(i)));
    }

    /**
     * @param {number} handle
     * @returns {number} Index in I32
     */
    flagsOf (handle) {
        return (this.stringTable + (handle << L.STRING_SHIFT) + L.STRING_FLAGS) >>> 2;
    }

    /**
     * @param {*} value
     * @param {number} length
     * @returns {number}
     */
    newHandle (value, length) {
        let handle;
        if (this.freeHandles.length > 0) {
            handle = /** @type {number} */ (this.freeHandles.pop());
            this.strings[handle] = value;
        } else {
            handle = this.strings.length;
            if (handle === this.stringCapacity) this.growStrings(grow(handle));
            this.strings.push(value);
        }
        // Very long strings count more because they use more memory
        this.stringsMade += 1 + (length >>> 10);
        const entry = (this.stringTable + (handle << L.STRING_SHIFT) + L.STRING_LENGTH) >>> 2;
        const I32 = this.I32;
        I32[entry] = length;
        I32[entry + 1] = 0;
        I32[entry + 2] = 0;
        I32[entry + 3] = 0;
        return handle;
    }

    /**
     * @param {string} string
     * @returns {number} handle
     */
    string (string) {
        const length = string.length;
        if (length < 2) {
            if (length === 0) return L.HANDLE_EMPTY;
            const code = string.charCodeAt(0);
            if (code < 256) return code;
        }
        return this.newHandle(string, length);
    }

    /**
     * @param {string} string
     * @returns {number} A handle that stays valid forever
     */
    constant (string) {
        const existing = this.constants.get(string);
        if (typeof existing === 'number') return existing;
        const handle = this.string(string);
        this.constants.set(string, handle);
        this.I32[this.flagsOf(handle)] |= L.STRING_PINNED;
        return handle;
    }

    /**
     * Fill in the numbers of a string.
     * @param {number} handle
     */
    parse (handle) {
        const string = this.strings[handle];
        const number = +string;
        const entry = this.stringTable + (handle << L.STRING_SHIFT);
        const isNaN = number !== number;
        this.F64[(entry + L.STRING_NUMBER) >>> 3] = isNaN ? 0 : number;
        this.F64[(entry + L.STRING_COMPARE) >>> 3] = (
            isNaN || (number === 0 && typeof string === 'string' && isNotActuallyZero(string)) ? NaN : number
        );
        let flags = L.STRING_PARSED;
        if (isNaN) flags |= L.STRING_IS_NAN;
        if (!Cast.toBoolean(string)) flags |= L.STRING_IS_FALSE;
        this.I32[(entry + L.STRING_FLAGS) >>> 2] |= flags;
    }

    /**
     * Fill in the number shared with all strings that are equal to this one if case does not matter.
     * @param {number} handle
     * @returns {number}
     */
    fold (handle) {
        const lowercase = this.strings[handle].toLowerCase();
        let fold = this.folds.get(lowercase);
        if (typeof fold === 'undefined') {
            fold = this.nextFold++;
            this.folds.set(lowercase, fold);
        }
        this.I32[(this.stringTable + (handle << L.STRING_SHIFT) + L.STRING_FOLD) >>> 2] = fold;
        return fold;
    }

    /**
     * Copy a string's characters to memory.
     * @param {number} handle
     */
    flatten (handle) {
        const string = this.strings[handle];
        const length = string.length;
        const address = this.alloc(length * 2);
        this.I32[(this.stringTable + (handle << L.STRING_SHIFT) + L.STRING_CHARS) >>> 2] = address;
        const start = address >>> 1;
        const U16 = this.U16;
        for (let i = 0; i < length; i++) U16[start + i] = string.charCodeAt(i);
    }

    // --- Lists ---

    /**
     * @param {number} list Address of header
     * @returns {any[]}
     */
    readList (list) {
        const data = this.U32[(list + L.LIST_DATA) >>> 2];
        const length = this.I32[(list + L.LIST_LENGTH) >>> 2];
        const result = [];
        const F64 = this.F64;
        const start = data >>> 3;
        for (let i = 0; i < length; i++) {
            const value = F64[start + i];
            result.push(value === value ? value : this.read(data + (i * 8)));
        }
        return result;
    }

    /** @param {number} list Address of header */
    freeListItems (list) {
        const header = list >>> 2;
        const base = this.U32[header + (L.LIST_BASE >>> 2)];
        if (base !== 0) this.free(base);
        this.I32[header + (L.LIST_DATA >>> 2)] = 0;
        this.I32[header + (L.LIST_LENGTH >>> 2)] = 0;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = 0;
        this.I32[header + (L.LIST_BASE >>> 2)] = 0;
        this.I32[header + (L.LIST_IN_JS >>> 2)] = 1;
    }

    moveListToJS (variable) {
        variable._array = this.readList(variable._address);
        this.freeListItems(variable._address);
    }

    /** @param {number} list Address of header */
    moveListToWasm (list) {
        const variable = this.lists[this.I32[(list + L.LIST_OWNER) >>> 2]];
        const array = Array.isArray(variable._array) ? variable._array : [];
        const length = array.length;
        const base = this.alloc(Math.max(length, 3) * 8);
        // Lists from project files often have the same strings many times. Each handle needs memory, so share them.
        /** @type {Map<string, number>} */
        const known = new Map();
        for (let i = 0; i < length; i++) {
            const value = array[i];
            const address = base + (i * 8);
            if (typeof value === 'number' && value === value) {
                this.F64[address >>> 3] = value;
            } else if (typeof value === 'string') {
                let handle = known.get(value);
                if (typeof handle === 'undefined') {
                    handle = this.string(value);
                    if (known.size === MAX_KNOWN_STRINGS) known.clear();
                    known.set(value, handle);
                }
                this.U32[address >>> 2] = handle;
                this.U32[(address + 4) >>> 2] = L.TAG_STRING;
            } else {
                // Extensions can make lists with holes. Reading those items returns an empty string.
                this.write(address, value ?? '');
            }
        }
        const header = list >>> 2;
        this.U32[header + (L.LIST_DATA >>> 2)] = base;
        this.U32[header + (L.LIST_BASE >>> 2)] = base;
        this.I32[header + (L.LIST_LENGTH >>> 2)] = length;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor(this.sizeOf(base) / 8);
        this.I32[header + (L.LIST_IN_JS >>> 2)] = 0;
        // At the end, so that nothing is lost if there isn't enough memory
        variable._array = null;
    }

    /**
     * Make sure that a list is in memory and has space for one more item at its end.
     * @param {number} list Address of header
     */
    growList (list) {
        const header = list >>> 2;
        if (this.I32[header + (L.LIST_IN_JS >>> 2)] !== 0) this.moveListToWasm(list);
        const length = this.I32[header + (L.LIST_LENGTH >>> 2)];
        if (length < this.I32[header + (L.LIST_CAPACITY >>> 2)]) return;
        const data = this.U32[header + (L.LIST_DATA >>> 2)];
        const base = this.U32[header + (L.LIST_BASE >>> 2)];
        // If items were removed from the start there might be enough space there.
        if (base !== 0 && data - base > length * 8 / 2 && data - base >= 64) {
            this.U8.copyWithin(base, data, data + (length * 8));
            this.U32[header + (L.LIST_DATA >>> 2)] = base;
            this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor(this.sizeOf(base) / 8);
            return;
        }
        /**
         * @param {number} capacity
         * @returns {boolean}
         */
        const extend = capacity => {
            if (base === 0 || !this.allocator.extend(base, (data - base) + (capacity * 8))) return false;
            this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor((this.sizeOf(base) - (data - base)) / 8);
            return true;
        };
        if (extend(grow(length))) return;
        let newBase;
        try {
            newBase = this.alloc(grow(length) * 8);
        } catch (e) {
            // There is nearly no memory left. Try again with much less.
            const minimum = length + (length >>> 6) + 1;
            if (extend(minimum)) return;
            newBase = this.alloc(minimum * 8);
        }
        this.U8.copyWithin(newBase, data, data + (length * 8));
        if (base !== 0) this.free(base);
        this.U32[header + (L.LIST_DATA >>> 2)] = newBase;
        this.U32[header + (L.LIST_BASE >>> 2)] = newBase;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor(this.sizeOf(newBase) / 8);
    }

    /**
     * Make space before the first item of a list so that inserting something there doesn't have to move all others.
     * @param {number} list Address of header
     */
    growListFront (list) {
        const header = list >>> 2;
        const length = this.I32[header + (L.LIST_LENGTH >>> 2)];
        const data = this.U32[header + (L.LIST_DATA >>> 2)];
        const base = this.U32[header + (L.LIST_BASE >>> 2)];
        const before = ((grow(length) - length) >>> 1) + 8;
        const newBase = this.alloc((before + length + 8) * 8);
        const newData = newBase + (before * 8);
        this.U8.copyWithin(newData, data, data + (length * 8));
        if (base !== 0) this.free(base);
        this.U32[header + (L.LIST_DATA >>> 2)] = newData;
        this.U32[header + (L.LIST_BASE >>> 2)] = newBase;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor(this.sizeOf(newBase) / 8) - before;
    }

    // --- Variables ---

    /**
     * @param {any} variable
     * @param {number} address
     */
    attachVariable (variable, address) {
        const value = variable.value;
        const isList = variable.type === Variable.LIST_TYPE;
        const newClass = isList ? WasmList : WasmScalar;
        if (!(variable instanceof newClass)) {
            // Variables of clones already are, because they use the class of the variable that they are a copy of. That
            // matters because this is slow.
            // Take away its own .value so that the one from the class gets used.
            delete variable.value;
            Object.setPrototypeOf(variable, newClass.prototype);
        }
        variable._store = this;
        variable._address = address;
        if (isList) {
            const owner = this.freeLists.length > 0 ? /** @type {number} */ (this.freeLists.pop()) : this.lists.length;
            this.lists[owner] = variable;
            const header = address >>> 2;
            this.I32.fill(0, header, header + (L.LIST_SIZE >>> 2));
            this.I32[header + (L.LIST_OWNER >>> 2)] = owner;
            this.I32[header + (L.LIST_IN_JS >>> 2)] = 1;
            variable._array = value;
        } else {
            this.write(address, value);
        }
    }

    /** @param {any} variable */
    detachVariable (variable) {
        if (variable.type === Variable.LIST_TYPE) {
            const list = variable._address;
            const owner = this.I32[(list + L.LIST_OWNER) >>> 2];
            if (variable._array === null) {
                this.freeListItems(list);
                variable._array = [];
            }
            // @ts-ignore
            this.lists[owner] = null;
            this.freeLists.push(owner);
        } else {
            variable._value = variable.value;
        }
        variable._address = 0;
    }

    // --- Targets ---

    /**
     * @param {any} target
     * @returns {TargetMemory}
     */
    getTarget (target) {
        if (target._wasmMemory) return target._wasmMemory;

        const sprite = target.sprite || target;
        /** @type {SpriteLayout} */
        let layout = sprite._wasmLayout;
        if (!layout) {
            let size = 0;
            for (const id of Object.keys(target.variables)) {
                size += target.variables[id].type === Variable.LIST_TYPE ? L.LIST_SIZE : 8;
            }
            // Leave some space for new ones
            layout = new SpriteLayout(size + 128);
            Object.defineProperty(sprite, '_wasmLayout', {value: layout, writable: true, configurable: true});
        }

        const bytes = L.TARGET_VARIABLES + layout.capacity;
        const address = this.alloc(bytes);
        this.I32.fill(0, address >>> 2, (address + bytes) >>> 2);
        const memory = new TargetMemory(target, address, layout);
        const index = this.freeTargets.length > 0 ? /** @type {number} */ (this.freeTargets.pop()) : this.targets.length;
        this.targets[index] = memory;
        this.I32[(address + L.TARGET_INDEX) >>> 2] = index;
        Object.defineProperty(target, '_wasmMemory', {value: memory, writable: true, configurable: true});

        for (const slot of layout.slots.values()) this.attachSlot(memory, slot);
        for (const id of Object.keys(target.variables)) {
            if (!memory.variables.has(id) && target.variables[id].type !== Variable.BROADCAST_MESSAGE_TYPE) {
                this.addVariable(memory, id);
            }
        }
        return memory;
    }

    /**
     * @param {TargetMemory} memory
     * @param {string} id
     * @returns {{id: string, type: string, chunk: number, offset: number}} slot
     */
    addVariable (memory, id) {
        // The compiler also uses null, which means the variable with the ID "null".
        id = String(id);
        const variable = memory.target.variables[id];
        if (!variable) throw new Error(`wasm: variable ${id} does not exist`);
        const existing = memory.layout.slots.get(id);
        if (existing) {
            const attached = memory.variables.get(id);
            if (attached === variable || typeof attached === 'undefined') {
                this.attachSlot(memory, existing);
                return existing;
            }
            // Somebody replaced the variable. Scripts that were already compiled keep using the old one.
        }
        const slot = memory.layout.add(id, variable.type);
        for (const other of this.targets) {
            if (other && other.layout === memory.layout) {
                const old = other.variables.get(id);
                if (old && old === other.target.variables[id]) {
                    // Only the variables of other clones were replaced. New scripts expect this one in the new place too.
                    if (old.type === Variable.LIST_TYPE && old._array === null) this.moveListToJS(old);
                    this.detachVariable(old);
                }
                other.variables.delete(id);
                this.attachSlot(other, slot);
            }
        }
        return slot;
    }

    /**
     * @param {TargetMemory} memory
     * @param {{id: string, type: string, chunk: number, offset: number}} slot
     */
    attachSlot (memory, slot) {
        if (memory.variables.has(slot.id)) return;
        const address = this.addressOf(memory, slot);
        const variable = memory.target.variables[slot.id];
        if (!variable || variable._address) return;
        if (variable.type !== slot.type) return;
        this.attachVariable(variable, address);
        memory.variables.set(slot.id, variable);
    }

    /**
     * @param {TargetMemory} memory
     * @param {{id: string, type: string, chunk: number, offset: number}} slot
     * @returns {number}
     */
    addressOf (memory, slot) {
        if (slot.chunk === -1) return memory.address + slot.offset;
        while (memory.chunks.length <= slot.chunk) {
            const size = chunkSize(memory.chunks.length);
            const chunk = this.alloc(size);
            this.I32.fill(0, chunk >>> 2, (chunk + size) >>> 2);
            this.U32[(memory.address + L.TARGET_CHUNK_POINTERS + (memory.chunks.length * 4)) >>> 2] = chunk;
            memory.chunks.push(chunk);
        }
        return memory.chunks[slot.chunk] + slot.offset;
    }

    /**
     * A target was removed. Its memory is still there until no script can be using it.
     * @param {any} target
     */
    removeTarget (target) {
        if (target._wasmMemory) {
            this.targetsToFree.push(target._wasmMemory);
        }
    }

    /**
     * Call this when no scripts are running.
     */
    cleanUp () {
        if (this.depth !== 0) return;
        if (this.targetsToFree.length > 0) {
            for (const memory of this.targetsToFree) {
                if (memory.target._wasmMemory !== memory) continue;
                // Running scripts of other sprites could still read the variables of a sprite that was deleted.
                if (memory.target.isOriginal) continue;
                for (const variable of memory.variables.values()) this.detachVariable(variable);
                for (const chunk of memory.chunks) this.free(chunk);
                const index = this.I32[(memory.address + L.TARGET_INDEX) >>> 2];
                // @ts-ignore
                this.targets[index] = null;
                this.freeTargets.push(index);
                this.free(memory.address);
                memory.target._wasmMemory = null;
            }
            this.targetsToFree = [];
        }
        // Threads that were restarted, or were there when everything was stopped, are never told that they are done.
        // They are the only reason why there can be more here than in the runtime.
        if (this.scripts.length - this.freeScripts.length > this.runtime.threads.length) {
            const active = new Set(this.runtime.threads);
            for (const script of this.scripts) {
                if (script !== null && !active.has(script.thread)) script.release();
            }
        }
        if (this.shouldCollect()) this.collect();
    }

    // --- Scripts ---

    /**
     * @param {any} script
     * @returns {number} Index in this.scripts
     */
    addScript (script) {
        const index = this.freeScripts.length > 0 ? /** @type {number} */ (this.freeScripts.pop()) : this.scripts.length;
        this.scripts[index] = script;
        return index;
    }

    /** @param {number} index */
    removeScript (index) {
        this.scripts[index] = null;
        this.freeScripts.push(index);
    }

    /**
     * @param {Function} func
     * @returns {number} Index in this.table
     */
    addToTable (func) {
        const index = this.freeTableIndexes.length > 0 ?
            /** @type {number} */ (this.freeTableIndexes.pop()) :
            this.table.grow(1);
        this.table.set(index, func);
        return index;
    }

    /** @param {number} index */
    removeFromTable (index) {
        this.table.set(index, null);
        this.freeTableIndexes.push(index);
    }

    /** @returns {any} The innermost script that is running. */
    getCurrentScript () {
        const address = this.I32[L.CURRENT >>> 2];
        return address === 0 ? this.currentScript : this.scripts[this.I32[(address + L.SCRIPT_ID) >>> 2]];
    }

    /**
     * Has to be called before anything that needs to know what the current thread is.
     */
    syncThread () {
        if (this.I32[L.CURRENT >>> 2] === 0) return;
        const {thread} = this.getCurrentScript();
        globalState.thread = thread;
        this.runtime.sequencer.activeThread = thread;
    }

    /**
     * Has to be called when threads start, stop, or change their status.
     */
    noteEvent () {
        this.I32[L.EVENT >>> 2] = 1;
    }

    /** @param {boolean} value */
    setRedrawRequested (value) {
        this.I32[L.REDRAW >>> 2] = value ? 1 : 0;
    }

    // --- Garbage collection of strings ---

    shouldCollect () {
        return this.stringsMade > this.stringsUntilCollection;
    }

    collect () {
        const marks = new Uint8Array(this.strings.length);
        const U32 = this.U32;
        /**
         * @param {number} start
         * @param {number} end
         */
        const markRange = (start, end) => {
            for (let i = (start >>> 2) + 1; i < (end >>> 2); i += 2) {
                const tag = U32[i];
                if (tag === L.TAG_STRING || tag === L.TAG_OBJECT) {
                    const handle = U32[i - 1];
                    if (handle < marks.length) marks[handle] = 1;
                }
            }
        };
        for (const memory of this.targets) {
            if (!memory) continue;
            markRange(memory.address + L.TARGET_VARIABLES, memory.address + L.TARGET_VARIABLES + memory.layout.used);
            memory.chunks.forEach((chunk, i) => markRange(chunk, chunk + chunkSize(i)));
        }
        for (const list of this.lists) {
            if (!list || list._array !== null) continue;
            const data = U32[(list._address + L.LIST_DATA) >>> 2];
            markRange(data, data + (U32[(list._address + L.LIST_LENGTH) >>> 2] * 8));
        }
        for (const script of this.scripts) {
            if (script === null) continue;
            const {address} = script;
            markRange(address + L.SCRIPT_HEADER, address + U32[(address + L.SCRIPT_USED) >>> 2]);
        }
        markRange(L.RESULT, L.RESULT + 8);

        // Numbers of strings that are gone would never be found again
        this.folds.clear();
        const entries = this.stringTable >>> 2;
        const freeHandles = [];
        for (let handle = this.strings.length - 1; handle >= 0; handle--) {
            const entry = entries + (handle << (L.STRING_SHIFT - 2));
            if (marks[handle] === 0 && (U32[entry + (L.STRING_FLAGS >>> 2)] & L.STRING_PINNED) === 0) {
                const characters = U32[entry + (L.STRING_CHARS >>> 2)];
                if (characters !== 0) {
                    this.free(characters);
                    U32[entry + (L.STRING_CHARS >>> 2)] = 0;
                }
                this.strings[handle] = null;
                freeHandles.push(handle);
            } else {
                U32[entry + (L.STRING_FOLD >>> 2)] = 0;
            }
        }
        this.nextFold = 1;
        this.freeHandles = freeHandles;
        this.stringsMade = 0;
        this.stringsUntilCollection = Math.max(this.minimumGarbage, this.strings.length - freeHandles.length);
        if (this.runtime.debug) log.info(`wasm: ${freeHandles.length} of ${this.strings.length} strings were garbage`);
    }
}

module.exports = {
    Store,
    WasmScalar,
    WasmList
};
