// @ts-check

const Variable = require('../../engine/variable');
const Trig = require('../../util/tw-trig');
const log = require('../../util/log');
const {Motion} = require('./motion');
const {Touching} = require('./sensing');
const {WasmRenderedTarget} = require('./target');
const L = require('./layout');
const TextMemory = require('./text-memory');
const {globalState} = require('../jsexecute');

/**
 * @fileoverview Owner of the memory that generated WebAssembly works on: strings, variables, and lists.
 */

const PAGE = 65536;
/** About this many unused handles are given to generated code at once, which is how we know how many it uses. */
const HANDLE_GROUP = 2048;
/** Text longer than this doesn't grow in memory. JavaScript's strings are at most eight times as long. */
const MAX_BUFFER_LENGTH = 2 ** 26;
/** Small enough that everything about strings which are only used for a short time stays in the CPU's cache */
const MIN_STRINGS_UNTIL_COLLECTION = 16384;
const MIN_TEXT_UNTIL_COLLECTION = 2 ** 22;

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
     * The items without moving them. For reading only. Monitors ask for this in every frame and look at whether it is
     * the same array, so make it behave like a JavaScript list: it is always the same one, with the current items.
     * @returns {any[]}
     */
    peek () {
        if (this._array !== null) return this._array;
        if (!this._view) Object.defineProperty(this, '_view', {value: [], writable: true, configurable: true});
        return this._store.readList(this._address, this._view);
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
        /** Never free the address, because it is in the code of other targets' scripts. */
        this.keep = false;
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
        this.top = L.HEAP;
        /** @type {number[][]} Free blocks by the logarithm of their size */
        this.freeBlocks = Array.from({length: 33}, () => []);

        this.text = new TextMemory(this);
        /**
         * Strings by handle. null if the string is only in memory, see getString(). Also null for unused handles.
         * @type {any[]}
         */
        this.strings = [];
        /** @type {number[]} Handles for which there is something in strings */
        this.handlesInJS = [];
        /** @type {number[]} Handles that are never garbage */
        this.pinnedHandles = [];
        /**
         * Ranges of unused handles that generated code doesn't have yet: end of the last one, its start, end of the
         * one before that, ...
         * @type {number[]}
         */
        this.freeRanges = [];
        this.marks = new Uint8Array(0);
        this.stringCapacity = 0;
        this.stringTable = 0;
        this.growStrings(4096);
        /** @type {Map<string, number>} */
        this.constants = new Map();
        /** About how many strings were made since the last garbage collection */
        this.stringsMade = 0;
        this.stringsUntilCollection = MIN_STRINGS_UNTIL_COLLECTION;
        this.textUntilCollection = MIN_TEXT_UNTIL_COLLECTION;
        /** Space for characters of strings that are never garbage */
        this.pinnedTop = 0;
        this.pinnedEnd = 0;
        this.addFixedStrings();

        /** @type {TargetMemory[]} */
        this.targets = [];
        /** @type {number[]} */
        this.freeTargets = [];
        /** @type {any[]} */
        this.lists = [];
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
        if (runtime.ioDevices) this.moveTimer();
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
        this.minimumGarbage = MIN_STRINGS_UNTIL_COLLECTION;
        this.motion = new Motion(this);
        this.touching = new Touching(this);
    }

    refreshViews () {
        const buffer = this.memory.buffer;
        this.F64 = new Float64Array(buffer);
        this.F32 = new Float32Array(buffer);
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
     * Move the start of the project timer to memory. Everything else can use the clock like before.
     */
    moveTimer () {
        const {runtime} = this;
        const {clock} = runtime.ioDevices;
        const timer = clock._projectTimer;
        let {startTime} = timer;
        let paused = clock._paused;
        this.F64[L.TIMER_START >>> 3] = startTime;
        this.I32[L.TIMER_PAUSED >>> 2] = paused ? 1 : 0;
        // These use runtime.wasmStore because projects that are loaded later have another store.
        Object.defineProperty(timer, 'startTime', {
            configurable: true,
            enumerable: true,
            get: () => (runtime.wasmStore ? runtime.wasmStore.F64[L.TIMER_START >>> 3] : startTime),
            set: value => {
                startTime = value;
                if (runtime.wasmStore) runtime.wasmStore.F64[L.TIMER_START >>> 3] = value;
            }
        });
        Object.defineProperty(clock, '_paused', {
            configurable: true,
            enumerable: true,
            get: () => paused,
            set: value => {
                paused = value;
                if (runtime.wasmStore) runtime.wasmStore.I32[L.TIMER_PAUSED >>> 2] = value ? 1 : 0;
            }
        });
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

    // --- Allocator. Blocks have sizes that are powers of 2, and start with their size class. ---

    /**
     * @param {number} bytes
     * @returns {number} Address, divisible by 8. The memory is not cleared.
     */
    alloc (bytes) {
        let size = 32 - Math.clz32(bytes + 7);
        if (size < 5) size = 5;
        const free = this.freeBlocks[size];
        if (free.length > 0) {
            return /** @type {number} */ (free.pop());
        }
        const block = this.top;
        const end = block + (2 ** size);
        this.reserve(end);
        this.top = end;
        this.U32[block >>> 2] = size;
        return block + 8;
    }

    /**
     * Make the memory bigger if necessary.
     * @param {number} end First address that is not needed
     */
    reserve (end) {
        if (end <= this.F64.byteLength) return;
        const missing = Math.ceil((end - this.F64.byteLength) / PAGE);
        // Growing is slow, so grow by at least a quarter if possible.
        const extra = Math.floor(this.F64.byteLength / PAGE / 4);
        try {
            this.memory.grow(Math.max(missing, extra));
        } catch (e) {
            this.memory.grow(missing);
        }
        this.refreshViews();
    }

    /**
     * Get memory that will never be given to free().
     * @param {number} bytes
     * @param {number} alignment Power of 2, at least 32
     * @returns {number} Address
     */
    allocAligned (bytes, alignment) {
        const address = Math.ceil(this.top / alignment) * alignment;
        this.reserve(address + bytes);
        // Make normal blocks of what is in between
        while (address - this.top >= 32) {
            const size = 31 - Math.clz32(address - this.top);
            this.U32[this.top >>> 2] = size;
            this.freeBlocks[size].push(this.top + 8);
            this.top += 2 ** size;
        }
        this.top = address + bytes;
        return address;
    }

    /** @param {number} address */
    free (address) {
        this.freeBlocks[this.U32[(address - 8) >>> 2]].push(address);
    }

    /**
     * @param {number} address
     * @returns {number} Bytes that fit there
     */
    sizeOf (address) {
        return (2 ** this.U32[(address - 8) >>> 2]) - 8;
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
        if (tag === L.TAG_STRING) return this.getString(this.U32[address >>> 2]);
        if (tag === L.TAG_OBJECT) return this.strings[this.U32[address >>> 2]];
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
        const address = this.alloc(capacity << L.STRING_SHIFT);
        if (this.stringTable !== 0) {
            const bytes = this.stringCapacity << L.STRING_SHIFT;
            this.U8.copyWithin(address, this.stringTable, this.stringTable + bytes);
            this.free(this.stringTable);
        }
        this.stringTable = address;
        this.stringCapacity = Math.floor(this.sizeOf(address) / (1 << L.STRING_SHIFT));
        this.U32[L.STRING_TABLE >>> 2] = address;
    }

    addFixedStrings () {
        this.addHandles(L.FIRST_FREE_HANDLE);
        const add = (handle, string) => {
            this.setString(handle, string, string.length);
            this.pin(handle);
        };
        for (let i = 0; i < 256; i++) add(i, String.fromCharCode(i));
        add(L.HANDLE_EMPTY, '');
        add(L.HANDLE_TRUE, 'true');
        add(L.HANDLE_FALSE, 'false');
        for (let i = 10; i < L.SMALL_INTEGERS; i++) add(i + L.HANDLE_INTEGERS, String(i));
    }

    /**
     * Make the string table bigger.
     * @param {number} count
     * @returns {number} The first new handle
     */
    addHandles (count) {
        const first = this.strings.length;
        const end = first + count;
        if (end > this.stringCapacity) this.growStrings(Math.max(end, this.stringCapacity * 2));
        for (let handle = first; handle < end; handle++) this.strings.push(null);
        return first;
    }

    /**
     * Called when generated code or newHandle() needs a handle and there are none.
     * @returns {number} FREE_RANGE
     */
    refillHandles () {
        const {freeRanges} = this;
        if (freeRanges.length === 0) {
            const first = this.addHandles(HANDLE_GROUP);
            freeRanges.push(first + HANDLE_GROUP, first);
        }
        let next = 0;
        let count = 0;
        while (freeRanges.length > 0 && count < HANDLE_GROUP) {
            const start = /** @type {number} */ (freeRanges.pop());
            let end = /** @type {number} */ (freeRanges.pop());
            if (end - start > HANDLE_GROUP) {
                freeRanges.push(end, start + HANDLE_GROUP);
                end = start + HANDLE_GROUP;
            }
            const entry = this.stringTable + (start << L.STRING_SHIFT);
            this.U32[(entry + L.RANGE_END) >>> 2] = end;
            this.U32[(entry + L.RANGE_NEXT) >>> 2] = next;
            next = start;
            count += end - start;
        }
        this.stringsMade += count;
        this.U32[L.FREE_RANGE >>> 2] = next;
        return next;
    }

    /**
     * Same as newString in text.js
     * @param {*} value
     * @param {number} length
     * @returns {number}
     */
    newHandle (value, length) {
        let handle = this.U32[L.FREE_HANDLE >>> 2];
        if (handle === this.U32[L.FREE_HANDLES_END >>> 2]) {
            handle = this.U32[L.FREE_RANGE >>> 2] || this.refillHandles();
            const entry = this.stringTable + (handle << L.STRING_SHIFT);
            this.U32[L.FREE_HANDLES_END >>> 2] = this.U32[(entry + L.RANGE_END) >>> 2];
            this.U32[L.FREE_RANGE >>> 2] = this.U32[(entry + L.RANGE_NEXT) >>> 2];
        }
        this.U32[L.FREE_HANDLE >>> 2] = handle + 1;
        this.setString(handle, value, length);
        // Very long strings count more because they use more memory
        this.stringsMade += length >>> 10;
        return handle;
    }

    /**
     * @param {number} handle
     * @param {*} value
     * @param {number} length
     */
    setString (handle, value, length) {
        this.strings[handle] = value;
        this.handlesInJS.push(handle);
        const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
        const U32 = this.U32;
        U32[entry + (L.STRING_LENGTH >>> 2)] = length;
        U32[entry + (L.STRING_CHARS >>> 2)] = 0;
        U32[entry + (L.STRING_BUFFER >>> 2)] = 0;
        U32[entry + (L.STRING_FLAGS >>> 2)] = 0;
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
     * @param {number} handle
     * @returns {string}
     */
    getString (handle) {
        const string = this.strings[handle];
        if (string !== null) return string;
        const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
        this.handlesInJS.push(handle);
        return (this.strings[handle] = this.text.read(
            this.U32[entry + (L.STRING_CHARS >>> 2)],
            this.U32[entry + (L.STRING_LENGTH >>> 2)]
        ));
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
        return this.pin(handle);
    }

    /**
     * Make sure that a string is never garbage.
     * @param {number} handle
     * @returns {number} handle
     */
    pin (handle) {
        const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
        const string = this.strings[handle];
        const flags = this.U32[entry + (L.STRING_FLAGS >>> 2)];
        if (string !== null && string.length <= 256 && (flags & L.STRING_PINNED) === 0) {
            // Has to be a multiple of 8, with space for reading and writing too much
            const bytes = 8 + ((string.length + 3) >>> 2 << 3);
            if (this.pinnedTop + bytes > this.pinnedEnd) {
                this.pinnedTop = this.alloc(4096 - 8);
                this.pinnedEnd = this.pinnedTop + 4096 - 8;
            }
            const U16 = this.U16;
            for (let i = 0; i < string.length; i++) U16[(this.pinnedTop >>> 1) + i] = string.charCodeAt(i);
            this.U32[entry + (L.STRING_CHARS >>> 2)] = this.pinnedTop;
            this.pinnedTop += bytes;
        }
        if ((flags & L.STRING_PINNED) === 0) {
            this.U32[entry + (L.STRING_FLAGS >>> 2)] |= L.STRING_PINNED;
            this.pinnedHandles.push(handle);
        }
        return handle;
    }

    /**
     * Fill in the numbers of a string.
     * @param {number} handle
     */
    parse (handle) {
        const string = this.getString(handle);
        const number = +string;
        const entry = this.stringTable + (handle << L.STRING_SHIFT);
        const isNaN = number !== number;
        this.F64[(entry + L.STRING_NUMBER) >>> 3] = isNaN ? 0 : number;
        this.F64[(entry + L.STRING_COMPARE) >>> 3] = (
            isNaN || (number === 0 && isNotActuallyZero(string)) ? NaN : number
        );
        this.I32[(entry + L.STRING_FLAGS) >>> 2] |= L.STRING_PARSED | (isNaN ? L.STRING_IS_NAN : 0);
    }

    /**
     * Copy a string's characters to memory.
     * @param {number} handle
     * @returns {number} Their address
     */
    flatten (handle) {
        const address = this.text.write(this.strings[handle]);
        this.U32[(this.stringTable + (handle << L.STRING_SHIFT) + L.STRING_CHARS) >>> 2] = address;
        return address;
    }

    /**
     * Move a string to a place where it can grow.
     * @param {number} handle Its characters are already in memory
     * @param {number} extra How many characters will be added
     * @returns {number} Address of the end of the string, 0 if this isn't possible
     */
    makeGrowable (handle, extra) {
        const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
        const length = this.U32[entry + (L.STRING_LENGTH >>> 2)];
        if (length + extra > MAX_BUFFER_LENGTH) return 0;
        const buffer = this.text.makeBuffer(this.U32[entry + (L.STRING_CHARS >>> 2)], length, extra * 2);
        this.U32[entry + (L.STRING_CHARS >>> 2)] = buffer + L.BUFFER_CHARS;
        this.U32[entry + (L.STRING_BUFFER >>> 2)] = buffer;
        return buffer + L.BUFFER_CHARS + (length * 2);
    }

    // --- Lists ---

    /**
     * @param {number} list Address of header
     * @param {any[]} [result] Array to put the items in
     * @returns {any[]}
     */
    readList (list, result = []) {
        const data = this.U32[(list + L.LIST_DATA) >>> 2];
        const length = this.I32[(list + L.LIST_LENGTH) >>> 2];
        const F64 = this.F64;
        const start = data >>> 3;
        if (result.length > length) result.length = length;
        for (let i = 0; i < length; i++) {
            const value = F64[start + i];
            // The array never has holes, because this makes it one longer at most.
            result[i] = value === value ? value : this.read(data + (i * 8));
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
        for (let i = 0; i < length; i++) {
            const value = array[i];
            if (typeof value === 'number' && value === value) this.F64[(base >>> 3) + i] = value;
            // Extensions can make lists with holes. Reading those items returns an empty string.
            else this.write(base + (i * 8), value ?? '');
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
        const newBase = this.alloc(Math.max(7, (length * 2) - 1) * 8);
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
        const before = (length >>> 1) + 8;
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
        // The option could have been switched on after this target was made.
        if (!(target instanceof WasmRenderedTarget)) WasmRenderedTarget.convert(target);
        target.moveProperties(this, address);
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
        this.motion.checkFunctions();
        if (this.depth !== 0) return;
        if (this.targetsToFree.length > 0) {
            for (const memory of this.targetsToFree) {
                if (memory.target._wasmMemory !== memory) continue;
                // Running scripts of other sprites could still read the variables of a sprite that was deleted.
                if (memory.target.isOriginal) continue;
                memory.target.detach();
                for (const variable of memory.variables.values()) this.detachVariable(variable);
                if (!memory.keep) {
                    for (const chunk of memory.chunks) this.free(chunk);
                    this.free(memory.address);
                }
                const index = this.I32[(memory.address + L.TARGET_INDEX) >>> 2];
                // @ts-ignore
                this.targets[index] = null;
                this.freeTargets.push(index);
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
        return (
            this.stringsMade > this.stringsUntilCollection ||
            this.text.bytesMade > this.textUntilCollection
        );
    }

    /**
     * Only call this when no script is running or the only one is paused, as strings can be in local variables, and
     * characters move.
     */
    collect () {
        const count = this.strings.length;
        if (this.marks.length < count) this.marks = new Uint8Array(this.stringCapacity);
        const {marks, U32} = this;
        marks.fill(0, 0, count);
        for (const handle of this.pinnedHandles) marks[handle] = 1;
        /** How many values were looked at */
        let scanned = 0;
        /**
         * @param {number} start
         * @param {number} end
         */
        const markRange = (start, end) => {
            scanned += (end - start) >>> 3;
            for (let i = (start >>> 2) + 1; i < (end >>> 2); i += 2) {
                const tag = U32[i];
                if (tag === L.TAG_STRING || tag === L.TAG_OBJECT) {
                    const handle = U32[i - 1];
                    if (handle < count) marks[handle] = 1;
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

        this.motion.forgetCostumeNames();

        // Forget strings in JavaScript
        const {text, strings} = this;
        let inJS = 0;
        for (const handle of this.handlesInJS) {
            if (marks[handle] === 0) strings[handle] = null;
            else this.handlesInJS[inJS++] = handle;
        }
        this.handlesInJS.length = inJS;

        // Find out which handles and characters are still used. Garbage takes nearly no time here.
        text.startCollection();
        /** @type {number[]} */
        const ranges = [];
        const table = this.stringTable >>> 2;
        let live = 0;
        // Handles below FIRST_FREE_HANDLE are always in use.
        for (let handle = count - 1; handle >= L.FIRST_FREE_HANDLE;) {
            const end = handle + 1;
            while (marks[handle] === 0) handle--;
            if (handle + 1 < end) ranges.push(end, handle + 1);
            for (; handle >= L.FIRST_FREE_HANDLE && marks[handle] === 1; handle--) {
                live++;
                const entry = table + (handle << (L.STRING_SHIFT - 2));
                const characters = U32[entry + (L.STRING_CHARS >>> 2)];
                if (characters !== 0) text.count(characters, U32[entry + (L.STRING_LENGTH >>> 2)]);
            }
        }
        // Low handles are used first.
        this.freeRanges = ranges;
        U32[L.FREE_HANDLE >>> 2] = 0;
        U32[L.FREE_HANDLES_END >>> 2] = 0;
        U32[L.FREE_RANGE >>> 2] = 0;

        const sparse = text.findSparse();
        if (sparse !== null) this.moveCharacters(sparse, marks);
        text.finishCollection(sparse);

        // The time this takes should be small compared to what was done since the last time.
        this.stringsMade = 0;
        this.stringsUntilCollection = Math.max(this.minimumGarbage, live, scanned / 2);
        this.textUntilCollection = Math.max(MIN_TEXT_UNTIL_COLLECTION, text.bytesUsed, scanned * 16);
        if (this.runtime.debug) log.info(`wasm: ${live} of ${count} strings are used`);
    }

    /**
     * Move the characters of all strings that are in some blocks.
     * @param {Uint8Array} sparse
     * @param {Uint8Array} marks
     */
    moveCharacters (sparse, marks) {
        const {text} = this;
        for (let handle = L.FIRST_FREE_HANDLE; handle < this.strings.length; handle++) {
            if (marks[handle] === 0) continue;
            const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
            const characters = this.U32[entry + (L.STRING_CHARS >>> 2)];
            if (characters === 0 || sparse[text.blockOf[characters >>> TextMemory.GRANULE_SHIFT]] === 0) continue;
            const moved = text.move(characters, this.U32[entry + (L.STRING_LENGTH >>> 2)]);
            this.U32[entry + (L.STRING_CHARS >>> 2)] = moved;
            this.U32[entry + (L.STRING_BUFFER >>> 2)] = 0;
        }
    }
}

module.exports = {
    Store,
    WasmScalar,
    WasmList
};
