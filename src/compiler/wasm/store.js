// @ts-check

const Variable = require('../../engine/variable');
const Keyboard = require('../../io/keyboard');
const log = require('../../util/log');
const {Motion} = require('./motion');
const {Touching} = require('./sensing');
const {WasmRenderedTarget} = require('./target');
const {UnsupportedError} = require('./wasmgen');
const L = require('./layout');
const listProxy = require('./list-proxy');
const ListIndex = require('./list-index');
const Allocator = require('./allocator');
const TextMemory = require('./text-memory');
const createMarker = require('./mark');
const {TrigSlots, writeTrigNumbers} = require('./trig');
const {getTextUses, listUse, toFiniteNumber} = require('./text-uses');
const {globalState} = require('../jsexecute');

/**
 * @fileoverview Owner of the memory that generated WebAssembly works on: strings, variables, and lists.
 */

/** About this many unused handles are given to generated code at once, which is how we know how many it uses. */
const HANDLE_GROUP = 2048;
/** Text longer than this doesn't grow in memory. JavaScript's strings are at most eight times as long. */
const MAX_BUFFER_LENGTH = 2 ** 26;
/** Small enough that everything about strings which are only used for a short time stays in the CPU's cache */
const MIN_STRINGS_UNTIL_COLLECTION = 16384;
const MIN_TEXT_UNTIL_COLLECTION = 2 ** 22;
/** Shorter lists don't take long to look at. */
const MIN_STABLE_LENGTH = 1024;
/** How many functions that no script uses can stay in the table */
const MAX_UNUSED_SCRIPTS = 256;
/** Lists with less space than this always keep it. */
const MIN_TRIMMED_CAPACITY = 8192;
/** How many strings moveListToWasm() remembers */
const MAX_KNOWN_STRINGS = 50000;
/** How many items next to each other writeList() expects to be deleted at most */
const MAX_DELETED = 4;
/** After this many items that are not in memory yet, writeList() stops looking if most others weren't either. */
const MAX_MISSES = 32;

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
 * @returns {{memory: WebAssembly.Memory, maximum: number}} The maximum size is in pages of 64 KB.
 */
const createMemory = () => {
    // Browsers can reserve address space for the maximum. 32 bit browsers and some phones don't have that much.
    for (let maximum = 65536; maximum >= 4096; maximum /= 2) {
        try {
            return {memory: new WebAssembly.Memory({initial: 64, maximum}), maximum};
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
        /**
         * What clones of this target copied last
         * @type {CopiedVariables|null}
         */
        this.copied = null;
    }
}

/**
 * Variables of a target that was cloned. Object.keys() of a clone's variables has to have the same order. If a variable is
 * renamed later, clones keep the old name.
 * @typedef {Array<{id: string, original: any, name: string, slot: {id: string, type: string, chunk: number, offset: number}}>}
 * CopiedVariables
 */

/**
 * @param {any[]} original What a list was loaded from
 * @param {number} index
 * @param {any} value What is at that index now
 * @returns {any} The text that is stored as this number, otherwise the same value. After items were inserted or deleted
 *   before it, a number is only a number.
 */
const getOriginalText = (original, index, value) => {
    if (typeof value !== 'number') return value;
    const text = original[index];
    // Not all text was stored as a number. "" is 0 and "last" is NaN if it is converted.
    return typeof text === 'string' && Object.is(toFiniteNumber(text), value) ? text : value;
};

/**
 * What is still in memory after a list moved to JavaScript, see leaveMemory()
 * @typedef {{base: number, data: number, length: number, hasText: boolean, isOld: boolean}} ListCopy
 */

/**
 * This is a function by itself so that browsers optimize it early.
 * @param {any[]} array
 * @param {Float64Array} to
 * @param {number} start Where to write
 * @returns {number} How many items at the start of the array are numbers. Only these are written.
 */
const copyNumbers = (array, to, start) => {
    const {length} = array;
    for (let i = 0; i < length; i++) {
        const value = array[i];
        if (typeof value !== 'number' || value !== value) return i;
        to[start + i] = value;
    }
    return length;
};

class Store {
    constructor (runtime) {
        this.runtime = runtime;
        /** @type {{name: string, sprite: any}|null} See findSprite() in target.js */
        this.lastSprite = null;
        const {memory, maximum} = createMemory();
        this.memory = memory;
        /** How many bytes there can be */
        this.maximumSize = maximum * 65536;
        /** The memory was too small for something. */
        this.isFull = false;
        this.refreshViews();

        writeTrigNumbers(this.F64);
        /**
         * Text of whole lists. Keys are addresses of headers.
         * @type {Map<number, {version: number, length: number, text: string, handle: number}>}
         */
        this.listTexts = new Map();
        this.forgetHandles();
        this.F64.fill(NaN, L.TURNS >>> 3, (L.TURNS >>> 3) + (L.TURNS_COUNT * 4));
        for (let i = -L.POWERS; i <= L.POWERS; i++) {
            this.F64[(L.POWER_TABLE >>> 3) + L.POWERS + i] = 10 ** i;
        }
        this.allocator = new Allocator(this);
        /** @type {any[]} Every list that is attached, by the number in LIST_OWNER */
        this.lists = [];

        this.trigSlots = new TrigSlots(this);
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
        /** 1 for each handle that is used, only while garbage is collected */
        this.marks = new Uint8Array(0);
        /** @type {ReturnType<typeof createMarker>|null} */
        this.mark = null;
        /** @type {Set<any>} Lists that didn't change for a while */
        this.stableLists = new Set();
        /** 1 for all handles that are, or were, in one of them */
        this.stableMarks = new Uint8Array(0);
        this.stringCapacity = 0;
        this.stringTable = 0;
        this.growStrings(4096);
        /** @type {Map<string, number>} */
        this.constants = new Map();
        /** @type {Map<string, number>} Constants in lower case to numbers, see constantNumber() */
        this.constantNumbers = new Map();
        /** @type {Map<string, number>} */
        this.monitorStates = new Map();
        /** @type {Map<string, Map<string, string>>} See getWrongGuesses() */
        this.wrongGuesses = new Map();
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
        /** @type {number[]} */
        this.freeLists = [];
        /** @type {TargetMemory[]} Freed when no script is running */
        this.targetsToFree = [];
        /** @type {Map<string, import('./encoder').Template>} See getTemplate() in wasmgen.js */
        this.templates = new Map();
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
        /** @type {Set<any>} */
        this.unusedScripts = new Set();
        /** @type {any} */
        this.scheduler = null;
        /** Whether any script reads the mouse from memory */
        this.usesMouse = false;
        /**
         * For lists that are searched often. Keys are addresses of headers.
         * @type {Map<number, ListIndex>}
         */
        this.listIndexes = new Map();
        /** @type {Map<any, {address: number, scratchKey: string|null}>} The key is null for "any" */
        this.watchedKeys = new Map();
        this.setTime(runtime.currentMSecs);
        if (runtime.ioDevices) this.moveTimer();
        /**
         * Block of an extension or addon that is running
         * @type {Function|null}
         */
        this.block = null;
        /** How many of those were started */
        this.blockCalls = 0;
        /** How many items of lists can still move because of extensions, see list-proxy.js */
        this.moveBudget = listProxy.MAX_BUDGET;
        /** When something was added to that */
        this.budgetTime = 0;
        /** How many scripts are currently on the stack */
        this.depth = 0;

        // Tests change these to make rare things happen all the time.
        /** Iterations of loops until the next call of check() in index.js */
        this.loopBudget = 1000;
        /**
         * After a guess was wrong this many times, a new version of the function is made that doesn't expect the same again.
         */
        this.maxWrongGuesses = 200;
        /** Iterations of loops until they check whether they are stuck. JavaScript uses the same number. */
        this.stuckBudget = 100;
        /** Leave and enter functions again whenever check() is called */
        this.restartAlways = false;
        /** Don't collect garbage before this many strings were made */
        this.minimumGarbage = MIN_STRINGS_UNTIL_COLLECTION;
        /** See MAX_BUDGET in list-proxy.js */
        this.maximumBudget = listProxy.MAX_BUDGET;
        this.touching = new Touching(this);
        this.motion = new Motion(this);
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
        const {keyboard} = this.runtime.ioDevices;
        let watched = this.watchedKeys.get(key);
        if (!watched) {
            watched = {
                address: this.alloc(8),
                scratchKey: key === 'any' ? null : keyboard._keyArgToScratchKey(key)
            };
            this.watchedKeys.set(key, watched);
            this.I32[watched.address >>> 2] = keyboard.getKeyIsDown(key) ? 1 : 0;
        }
        return watched.address;
    }

    /** Get the current state of keyboard and mouse. Call this whenever it could have changed. */
    updateInput () {
        const {mouse, keyboard} = this.runtime.ioDevices;
        if (this.watchedKeys.size > 0) {
            // Usually no key is pressed.
            const isReplaced = keyboard.getKeyIsDown !== Keyboard.prototype.getKeyIsDown;
            const pressed = keyboard._keysPressed;
            for (const [key, {address, scratchKey}] of this.watchedKeys) {
                let isDown = false;
                if (isReplaced) {
                    isDown = keyboard.getKeyIsDown(key);
                } else if (pressed.length > 0) {
                    isDown = scratchKey === null || pressed.includes(scratchKey);
                }
                this.I32[address >>> 2] = isDown ? 1 : 0;
            }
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
            if (!list) continue;
            if (list._array !== null) {
                this.forgetCopy(list);
                continue;
            }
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
        for (let i = 0; i < L.SMALL_INTEGERS; i++) {
            const entry = this.stringTable + ((i < 10 ? i + 48 : i + L.HANDLE_INTEGERS) << L.STRING_SHIFT);
            this.F64[(entry + L.STRING_NUMBER) >>> 3] = i;
            this.F64[(entry + L.STRING_COMPARE) >>> 3] = i;
            this.U32[(entry + L.STRING_FLAGS) >>> 2] |= L.STRING_PARSED | L.STRING_IS_NUMBER;
        }
    }

    /**
     * Make the string table bigger.
     * @param {number} count
     * @returns {number} The first new handle
     */
    addHandles (count) {
        const first = this.strings.length;
        const end = first + count;
        if (end > this.stringCapacity) this.growStrings(Math.max(end, grow(this.stringCapacity)));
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
        U32[entry + (L.STRING_FLAGS >>> 2)] = L.STRING_IN_JS;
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
     * Same as getString() for text that isn't needed for long.
     * @param {number} handle
     * @returns {string}
     */
    peekString (handle) {
        const string = this.strings[handle];
        if (string !== null) return string;
        const entry = (this.stringTable + (handle << L.STRING_SHIFT)) >>> 2;
        return this.text.read(this.U32[entry + (L.STRING_CHARS >>> 2)], this.U32[entry + (L.STRING_LENGTH >>> 2)]);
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
        this.U32[entry + (L.STRING_FLAGS >>> 2)] |= L.STRING_IN_JS;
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
     * @param {string} string
     * @returns {number} A number above 0 that is the same for all constants that Scratch considers equal, see
     *   L.STRING_CONSTANT_SHIFT.
     */
    constantNumber (string) {
        const key = string.toLowerCase();
        let number = this.constantNumbers.get(key);
        if (!number) {
            number = this.constantNumbers.size + 1;
            this.constantNumbers.set(key, number);
        }
        return number;
    }

    /**
     * @param {string} id of a monitor
     * @returns {number} Address of an i32 that is MONITOR_VERSION if the monitor certainly is hidden, and
     *   MONITOR_VERSION + 1 if it certainly is shown
     */
    monitorState (id) {
        let address = this.monitorStates.get(id);
        if (typeof address === 'undefined') {
            address = this.alloc(8);
            this.I32[address >>> 2] = -1;
            this.monitorStates.set(id, address);
        }
        return address;
    }

    /**
     * @param {any} script IntermediateScript
     * @returns {Map<string, string>} What the compiler should not expect to be a whole number in this script. Keys are from
     *   variableKey(), or 'argument:0' and so on. Values are WRONG_ALWAYS or WRONG_SIGN.
     */
    getWrongGuesses (script) {
        const key = script.procedureVariant || `script ${script.topBlockId}`;
        let result = this.wrongGuesses.get(key);
        if (!result) {
            result = new Map();
            this.wrongGuesses.set(key, result);
        }
        return result;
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
     * @param {any[]|null} [original] What the list was loaded from
     * @param {number} [first] The items before this one are already there
     * @returns {any[]}
     */
    readList (list, result = [], original = null, first = 0) {
        const data = this.U32[(list + L.LIST_DATA) >>> 2];
        const length = this.I32[(list + L.LIST_LENGTH) >>> 2];
        const F64 = this.F64;
        const start = data >>> 3;
        if (result.length > length) result.length = length;
        for (let i = first; i < length; i++) {
            const value = F64[start + i];
            // The array never has holes, because this makes it one longer at most.
            result[i] = value === value ? value : this.read(data + (i * 8));
        }
        if (original) {
            const end = Math.min(length, original.length);
            for (let i = first; i < end; i++) result[i] = getOriginalText(original, i, result[i]);
        }
        return result;
    }

    /**
     * @param {number} list Address of header
     * @returns {number} Stays the same until items change. Adding some at the end doesn't count.
     */
    getListVersion (list) {
        const address = (list + L.LIST_SEARCHES) >>> 2;
        if (this.I32[address] === 0) {
            this.I32[address] = ++this.I32[L.LAST_SEARCHES >>> 2];
            this.I32[(list + L.LIST_SCANS) >>> 2] = 0;
        }
        return this.I32[address];
    }

    /**
     * @param {number} address Address of the header of a list that is in memory
     * @returns {ListIndex} For the current items
     */
    getListIndex (address) {
        const version = this.getListVersion(address);
        let index = this.listIndexes.get(address);
        if (!index || index.version !== version) {
            index = new ListIndex(this, address, version);
            this.listIndexes.set(address, index);
        }
        return index;
    }

    /**
     * @param {number} address of the header of a list that is in memory
     * @returns {number} Handle of all items as text
     */
    getListText (address) {
        const version = this.getListVersion(address);
        const length = this.I32[(address + L.LIST_LENGTH) >>> 2];
        // Projects that compare a whole list with something usually do that many times.
        let known = this.listTexts.get(address);
        if (!known || known.version !== version || known.length !== length) {
            const items = this.readList(address);
            const separator = items.every(item => `${item}`.length === 1) ? '' : ' ';
            known = {version, length, text: items.join(separator), handle: -1};
            this.listTexts.set(address, known);
        }
        if (known.handle === -1) {
            known.handle = this.string(known.text);
            const entry = (this.stringTable + (known.handle << L.STRING_SHIFT)) >>> 2;
            this.U32[entry + (L.STRING_FLAGS >>> 2)] |= L.STRING_IS_REMEMBERED;
        }
        return known.handle;
    }

    /**
     * Phones can have a limit that is lower than what some projects need.
     * @param {any[]} targets
     * @returns {boolean} Whether there probably is enough memory for their lists
     */
    hasSpaceFor (targets) {
        let bytes = 0;
        for (const target of targets) {
            for (const variable of Object.values(target.variables)) {
                if (!Array.isArray(variable.value)) continue;
                // Each text also needs an entry in the string table.
                const isText = this.hasTextItems({_array: variable.value});
                bytes += variable.value.length * (isText ? 8 + (1 << L.STRING_SHIFT) : 8);
            }
        }
        return bytes * 1.25 < this.maximumSize;
    }

    /**
     * @param {any} variable List
     * @returns {boolean} true if many of its items are something else than a number
     */
    hasTextItems (variable) {
        const array = Array.isArray(variable._array) ? variable._array : null;
        const data = array === null ? this.U32[(variable._address + L.LIST_DATA) >>> 2] >>> 3 : 0;
        const length = array === null ? this.I32[(variable._address + L.LIST_LENGTH) >>> 2] : array.length;
        // Some of them are enough to find out.
        const count = Math.min(length, 32);
        let found = 0;
        for (let i = 0; i < count; i++) {
            const index = Math.floor(i * length / count);
            const isNumber = array === null ? !Number.isNaN(this.F64[data + index]) : typeof array[index] === 'number';
            if (!isNumber) found++;
        }
        return found * 4 > count;
    }

    /**
     * The list's items will be in an array. What is in memory stays there for some time, so that
     * moveListToWasm() only has to do something for the items that changed.
     * @param {any} variable
     */
    leaveMemory (variable) {
        const {I32, U32} = this;
        const header = variable._address >>> 2;
        this.forgetCopy(variable);
        const base = U32[header + (L.LIST_BASE >>> 2)];
        if (base !== 0) {
            /** @type {ListCopy} */
            variable._copy = {
                base,
                data: U32[header + (L.LIST_DATA >>> 2)],
                length: I32[header + (L.LIST_LENGTH >>> 2)],
                hasText: !!variable._original,
                isOld: false
            };
        }
        variable._original = null;
        I32[header + (L.LIST_DATA >>> 2)] = 0;
        I32[header + (L.LIST_LENGTH >>> 2)] = 0;
        I32[header + (L.LIST_CAPACITY >>> 2)] = 0;
        I32[header + (L.LIST_BASE >>> 2)] = 0;
        I32[header + (L.LIST_IN_JS >>> 2)] = 1;
    }

    /** @param {any} variable List */
    forgetCopy (variable) {
        const copy = variable._copy;
        if (!copy) return;
        variable._copy = null;
        this.free(copy.base);
    }

    moveListToJS (variable) {
        const array = this.readList(variable._address, [], variable._original);
        this.leaveMemory(variable);
        variable._array = array;
    }

    /**
     * Lists from project files often have text like "0.500000" that is only used for calculations. It can be stored as
     * numbers, but if JavaScript asks, for example to save the project, the text has to be the same as before. See
     * getOriginalText().
     * @param {any} variable List
     * @returns {boolean} false if a script looks at the characters
     */
    canReplaceText (variable) {
        return !getTextUses(this.runtime).spelled.has(listUse(variable.name));
    }

    /**
     * Give lists back the text that they were loaded with.
     * @param {Set<string>} spelled From TextUses
     */
    restoreSpelling (spelled) {
        for (const variable of this.lists) {
            if (!variable || !variable._original || !spelled.has(listUse(variable.name))) continue;
            if (variable._array === null) this.moveListToJS(variable);
        }
    }

    /**
     * @param {any} variable List in memory
     * @param {number} index Has to be in the list
     * @returns {any}
     */
    readItem (variable, index) {
        const value = this.read(this.U32[(variable._address + L.LIST_DATA) >>> 2] + (index * 8));
        return variable._original ? getOriginalText(variable._original, index, value) : value;
    }

    /**
     * @param {any} variable List in memory that has an original
     * @returns {any[]} That can be changed. Clones can have the same one before.
     */
    getOwnOriginal (variable) {
        if (!variable._ownsOriginal) {
            variable._original = variable._original.slice();
            variable._ownsOriginal = true;
        }
        return variable._original;
    }

    /** Scripts will be JavaScript from now on. */
    moveListsToJS () {
        for (const list of this.lists) {
            if (!list) continue;
            if (list._array === null) this.moveListToJS(list);
            this.forgetCopy(list);
        }
    }

    /**
     * Move a list to memory before a script needs it.
     * @returns {boolean} false if there is none left
     */
    moveNextList () {
        if (this.isFull) return false;
        const list = this.lists.find(i => i && Array.isArray(i._array) && i._array.length > 0);
        if (!list) return false;
        try {
            this.moveListToWasm(list._address);
        } catch (error) {
            // Not enough memory. The script that needs this list will find out if there still isn't.
            return false;
        }
        return true;
    }

    /** @param {number} list Address of header */
    moveListToWasm (list) {
        const header = list >>> 2;
        const variable = this.lists[this.I32[header + (L.LIST_OWNER >>> 2)]];
        const array = Array.isArray(variable._array) ? variable._array : [];
        const length = array.length;
        // Take it, because making strings can free the copies of lists.
        /** @type {ListCopy|null} */
        const copy = variable._copy || null;
        variable._copy = null;
        const oldLength = copy === null ? 0 : copy.length;
        let base = 0;
        let data = 0;
        let result;
        try {
            if (copy !== null) ({base, data} = copy);
            if (base === 0 || data + (length * 8) > base + this.sizeOf(base)) {
                const newBase = this.alloc((base === 0 ? Math.max(length, 3) : grow(length)) * 8);
                if (base !== 0) {
                    this.U8.copyWithin(newBase, data, data + (oldLength * 8));
                    this.free(base);
                }
                base = data = newBase;
            }
            result = this.writeList(variable, data, array, oldLength);
        } catch (e) {
            // Not enough memory. The items still are in the array.
            if (base !== 0) this.free(base);
            throw e;
        }
        this.U32[header + (L.LIST_DATA >>> 2)] = data;
        this.U32[header + (L.LIST_BASE >>> 2)] = base;
        this.I32[header + (L.LIST_LENGTH >>> 2)] = length;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor((this.sizeOf(base) - (data - base)) / 8);
        this.I32[header + (L.LIST_IN_JS >>> 2)] = 0;
        const {isSame, lastReplaced} = result;
        if (!isSame || length !== oldLength) this.I32[header + (L.LIST_CHANGED >>> 2)] = 1;
        if (!isSame || length < oldLength || oldLength === 0) this.I32[header + (L.LIST_SEARCHES >>> 2)] = 0;
        // Extensions can still have the array and change it. Most lists only have numbers, and then nothing is kept.
        variable._original = lastReplaced === -1 ? null : array.slice(0, lastReplaced + 1);
        variable._ownsOriginal = true;
        // The view has the text of numbers.
        if (variable._original !== null || (copy !== null && copy.hasText)) variable._viewVersion = -1;
        variable._array = null;
    }

    /**
     * @param {any} variable List
     * @param {number} data Address of the first item
     * @param {any[]} array The new items
     * @param {number} oldLength How many items are already in memory
     * @returns {{isSame: boolean, lastReplaced: number}} Whether none of those had to be changed, and the index of the last
     *   text that is stored as a number
     */
    writeList (variable, data, array, oldLength) {
        const {length} = array;
        const {strings} = this;
        // Lists from project files often have the same strings many times. Each handle needs memory, so share them.
        /** @type {Map<string, number>} */
        const known = new Map();
        let {F64, U32} = this;
        // Most lists only have numbers, and some have millions of them.
        const numbers = copyNumbers(array, F64, data >>> 3);
        // Finding out whether these are the same would take longer than writing them.
        let isSame = numbers === 0;
        // Often items were deleted. Then the others are still in memory, only further back.
        let shift = 0;
        let misses = 0;
        let end = oldLength;
        /**
         * @param {number} index In F64
         * @param {any} value
         * @returns {boolean}
         */
        const isItem = (index, value) => {
            const old = F64[index];
            // 0 and -0 are different.
            if (old === old) return old === value && (old !== 0 || 1 / old === 1 / value);
            return typeof value === 'string' && U32[(index * 2) + 1] === L.TAG_STRING && strings[U32[index * 2]] === value;
        };
        /**
         * @param {number} i Index of a new item
         * @param {any} value The new item
         * @param {number} index Where something else is in F64
         * @returns {number} How many items were deleted there, or 0 if that isn't what happened
         */
        const findDeleted = (i, value, index) => {
            const last = Math.min(MAX_DELETED, (data >>> 3) + end - index - 2);
            for (let count = 1; count <= last; count++) {
                // Some lists have the same item many times, so also look at the next one.
                if (isItem(index + count, value) && isItem(index + count + 1, array[i + 1])) return count;
            }
            return 0;
        };
        /** @type {boolean|null} null if that wasn't necessary to know yet */
        let canReplaceText = null;
        let lastReplaced = -1;
        for (let i = numbers; i < length; i++) {
            let value = array[i];
            if (typeof value === 'string' && canReplaceText !== false && value.charCodeAt(0) < 65 /* A */) {
                const number = toFiniteNumber(value);
                if (number !== null) {
                    if (canReplaceText === null) canReplaceText = this.canReplaceText(variable);
                    if (canReplaceText) {
                        value = number;
                        lastReplaced = i;
                    }
                }
            }
            const index = (data >>> 3) + i;
            if (typeof value === 'number' && value === value) {
                // Writing a number is quicker than looking for it.
                if (isSame && i < oldLength) isSame = isItem(index, value);
                F64[index] = value;
                continue;
            }
            if (i + shift < end) {
                let isStored = isItem(index + shift, value);
                if (!isStored) {
                    const deleted = findDeleted(i, value, index + shift);
                    shift += deleted;
                    isStored = deleted !== 0;
                    if (!isStored && ++misses > MAX_MISSES && misses > i / 2) end = 0;
                }
                if (isStored) {
                    if (shift === 0) continue;
                    isSame = false;
                    // Not in F64, because JavaScript could change the bits.
                    U32[index * 2] = U32[(index + shift) * 2];
                    U32[(index * 2) + 1] = U32[((index + shift) * 2) + 1];
                    continue;
                }
            }
            if (i < oldLength) isSame = false;
            if (typeof value === 'string') {
                let handle = known.get(value);
                if (typeof handle === 'undefined') {
                    handle = this.string(value);
                    if (known.size === MAX_KNOWN_STRINGS) known.clear();
                    known.set(value, handle);
                    // The memory could have grown.
                    ({F64, U32} = this);
                }
                U32[index * 2] = handle;
                U32[(index * 2) + 1] = L.TAG_STRING;
            } else {
                // Extensions can make lists with holes. Reading those items returns an empty string.
                this.write(index * 8, value ?? '');
                ({F64, U32} = this);
            }
        }
        return {isSame, lastReplaced};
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
                this.leaveMemory(variable);
                variable._array = [];
            }
            this.forgetCopy(variable);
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

        // The option could have been switched on after this target was made.
        if (!(target instanceof WasmRenderedTarget)) WasmRenderedTarget.convert(target);
        const memory = this.makeTargetMemory(target, layout);

        for (const slot of layout.slots.values()) this.attachSlot(memory, slot);
        for (const id of Object.keys(target.variables)) {
            if (!memory.variables.has(id) && target.variables[id].type !== Variable.BROADCAST_MESSAGE_TYPE) {
                this.addVariable(memory, id);
            }
        }
        return memory;
    }

    /**
     * @param {any} target
     * @param {SpriteLayout} layout
     * @returns {TargetMemory}
     */
    makeTargetMemory (target, layout) {
        const bytes = L.TARGET_VARIABLES + layout.capacity;
        const address = this.alloc(bytes);
        this.I32.fill(0, address >>> 2, (address + bytes) >>> 2);
        const memory = new TargetMemory(target, address, layout);
        const index = this.freeTargets.length > 0 ? /** @type {number} */ (this.freeTargets.pop()) : this.targets.length;
        this.targets[index] = memory;
        this.I32[(address + L.TARGET_INDEX) >>> 2] = index;
        target.moveProperties(this, address);
        target._wasmMemory = memory;
        return memory;
    }

    /**
     * @param {any} source
     * @returns {CopiedVariables|null} null if not all variables are in memory, or if there are others in memory
     */
    getCopiedVariables (source) {
        // It is a clone too, and nothing changed its variables since then.
        if (source._copiedVariables !== null) return source._copiedVariables;
        const {layout, variables: attached, copied} = source._wasmMemory;
        const {variables} = source;
        const ids = Object.keys(variables);
        if (ids.length !== attached.size || ids.length !== layout.slots.size) return null;
        let isSame = copied !== null && copied.length === ids.length;
        for (let i = 0; i < ids.length; i++) {
            const variable = variables[ids[i]];
            if (attached.get(ids[i]) !== variable) return null;
            if (isSame && (copied[i].original !== variable || copied[i].name !== variable.name)) isSame = false;
        }
        if (isSame) return copied;
        source._wasmMemory.copied = ids.map(id => (
            {id, original: variables[id], name: variables[id].name, slot: layout.slots.get(id)}
        ));
        return source._wasmMemory.copied;
    }

    /**
     * Give a clone copies of all variables without making objects for them. See WasmRenderedTarget.variables
     * @param {any} source
     * @param {any} target New target without memory
     * @returns {boolean} false if that isn't possible
     */
    copyVariables (source, target) {
        const from = source._wasmMemory;
        if (!from || target._wasmMemory || !(target instanceof WasmRenderedTarget)) return false;
        const copied = this.getCopiedVariables(source);
        if (copied === null) return false;

        const {layout} = from;
        const to = this.makeTargetMemory(target, layout);
        this.U8.copyWithin(
            to.address + L.TARGET_VARIABLES,
            from.address + L.TARGET_VARIABLES,
            from.address + L.TARGET_VARIABLES + layout.used
        );
        for (const slot of layout.slots.values()) if (slot.chunk !== -1) this.addressOf(to, slot);
        for (let i = 0; i < to.chunks.length; i++) {
            this.U8.copyWithin(to.chunks[i], from.chunks[i], from.chunks[i] + layout.chunkUsed[i]);
        }
        for (const {id, original, slot} of copied) {
            if (slot.type === Variable.LIST_TYPE) to.variables.set(id, this.copyList(original, from, to, slot));
        }
        target.variables = null;
        target._copiedVariables = copied;
        return true;
    }

    /**
     * @param {any} original A list of the target that was cloned, or of the one that it is a clone of
     * @param {TargetMemory} from
     * @param {TargetMemory} to
     * @param {{id: string, type: string, chunk: number, offset: number}} slot
     * @returns {any} The clone's list
     */
    copyList (original, from, to, slot) {
        const {id, name, type, isCloud} = original;
        const variable = Variable.createSibling(original, id, name, type, isCloud);
        const oldList = /** @type {any} */ (from.variables.get(slot.id));
        const address = this.addressOf(to, slot);
        // This puts the empty array of a new list there.
        this.attachVariable(variable, address);
        if (oldList._array !== null) {
            variable.value = oldList._array.slice();
            return variable;
        }
        const oldHeader = oldList._address >>> 2;
        const length = this.I32[oldHeader + (L.LIST_LENGTH >>> 2)];
        const base = this.alloc(Math.max(length, 3) * 8);
        const data = this.U32[oldHeader + (L.LIST_DATA >>> 2)];
        this.U8.copyWithin(base, data, data + (length * 8));
        const header = address >>> 2;
        this.U32[header + (L.LIST_DATA >>> 2)] = base;
        this.U32[header + (L.LIST_BASE >>> 2)] = base;
        this.I32[header + (L.LIST_LENGTH >>> 2)] = length;
        this.I32[header + (L.LIST_CAPACITY >>> 2)] = Math.floor(this.sizeOf(base) / 8);
        this.I32[header + (L.LIST_IN_JS >>> 2)] = 0;
        this.I32[header + (L.LIST_CHANGED >>> 2)] = 1;
        // It is copied before anything changes it.
        variable._original = oldList._original;
        variable._ownsOriginal = false;
        oldList._ownsOriginal = false;
        variable._array = null;
        return variable;
    }

    /**
     * Something in JavaScript wants to use the variables that copyVariables() made.
     * @param {any} target
     * @param {CopiedVariables} copied
     * @returns {Record<string, any>}
     */
    makeCopiedVariables (target, copied) {
        const memory = target._wasmMemory;
        /** @type {Record<string, any>} */
        const variables = {};
        for (const {id, original, name, slot} of copied) {
            // If the target was removed, its values are gone.
            let variable = memory && memory.variables.get(id);
            if (!variable) {
                variable = Variable.createSibling(original, id, name, original.type, original.isCloud);
                if (memory) {
                    variable._store = this;
                    variable._address = this.addressOf(memory, slot);
                    memory.variables.set(id, variable);
                }
            }
            variables[id] = variable;
        }
        return variables;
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
        }
        const others = this.targets.filter(other => other && other.layout === memory.layout);
        // Make objects for variables that were only copied so far.
         
        for (const other of others) other.target.variables;
        if (existing && others.some(({variables, target}) => (
            variables.has(id) && variables.get(id) === target.variables[id]
        ))) {
            // Only the variable of this clone was replaced, for example by deleting it and undoing that. Paused scripts of
            // the others still use theirs, so all of them have to stay in the same place.
            if (this.depth !== 0 || existing.type !== variable.type) {
                // The script that is running right now could be using them.
                throw new UnsupportedError(`variable ${id}, which was replaced for only some clones`);
            }
            this.forgetVariable(memory, memory.variables.get(id));
            this.attachSlot(memory, existing);
            return existing;
        }
        // If all of them were replaced, scripts that were already compiled keep using the old ones.
        const slot = memory.layout.add(id, variable.type);
        for (const other of others) {
            other.variables.delete(id);
            this.attachSlot(other, slot);
        }
        return slot;
    }

    /**
     * The variable isn't part of its target anymore. It keeps its value.
     * @param {TargetMemory} memory
     * @param {any} variable
     */
    forgetVariable (memory, variable) {
        if (variable.type === Variable.LIST_TYPE && variable._array === null) this.moveListToJS(variable);
        this.detachVariable(variable);
        memory.variables.delete(variable.id);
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
        this.motion.beforeFrame();
        if (this.depth !== 0) return;
        if (this.targetsToFree.length > 0) {
            for (const memory of this.targetsToFree) {
                if (memory.target._wasmMemory !== memory) continue;
                if (memory.keep) {
                    // Scripts of other sprites can still read everything except for lists.
                    for (const [id, variable] of memory.variables) {
                        if (variable.type !== Variable.LIST_TYPE) continue;
                        this.detachVariable(variable);
                        memory.variables.delete(id);
                    }
                    continue;
                }
                const index = this.I32[(memory.address + L.TARGET_INDEX) >>> 2];
                // @ts-ignore
                this.targets[index] = null;
                this.freeTargets.push(index);
                memory.target.detach();
                for (const variable of memory.variables.values()) this.detachVariable(variable);
                for (const chunk of memory.chunks) this.free(chunk);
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

    /**
     * Often a script is used again soon, so its function stays in the table for some time.
     * @param {any} script WasmScript that isn't used by any thread
     */
    noteUnused (script) {
        this.unusedScripts.add(script);
        if (this.unusedScripts.size <= MAX_UNUSED_SCRIPTS) return;
        for (const unused of this.unusedScripts) unused.removeFromTable();
        this.unusedScripts.clear();
    }

    /** @returns {any} The innermost script that is running. */
    getCurrentScript () {
        const address = this.I32[L.CURRENT >>> 2];
        if (address === 0) return this.currentScript;
        if ((address & 1) !== 0) return this.scheduler.batchScripts[address >>> 1];
        return this.scripts[this.I32[(address + L.SCRIPT_ID) >>> 2]];
    }

    /**
     * @param {any} error
     * @returns {boolean}
     */
    isOutOfMemory (error) {
        return error instanceof Allocator.OutOfMemoryError;
    }

    /**
     * Has to be called before anything that needs to know what the current thread is.
     */
    syncThread () {
        const address = this.I32[L.CURRENT >>> 2];
        if (address === 0) return;
        if (this.I32[L.FINISHED >>> 2] !== 0) this.scheduler.settleFinished();
        const thread = (address & 1) === 0 ?
            this.getCurrentScript().thread :
            this.scheduler.batch[address >>> 1];
        globalState.thread = thread;
        this.runtime.sequencer.activeThread = thread;
    }

    /**
     * Has to be called when threads start, stop, or change their status.
     */
    noteEvent () {
        this.I32[L.EVENT >>> 2] = 1;
    }

    /**
     * Same as noteEvent() for a thread that was added to the end of the list. The rest of a batch still runs before it.
     */
    noteNewThread () {
        if (this.scheduler.batchCount === 0) this.noteEvent();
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
     * Mark the strings in all lists. Often there are long lists that never change, so remember what is in those.
     * @param {(start: number, end: number, isStable?: boolean) => void} markRange
     * @returns {boolean} true if everything in stableMarks has to be marked too
     */
    markLists (markRange) {
        const {marks, stableLists} = this;
        const header = list => list._address >>> 2;
        const isChanged = list => (
            list._array !== null || !list._address || this.lists[this.I32[header(list) + (L.LIST_OWNER >>> 2)]] !== list ||
            this.I32[header(list) + (L.LIST_CHANGED >>> 2)] !== 0
        );
        if (this.stableMarks.length < marks.length) {
            const oldMarks = this.stableMarks;
            this.stableMarks = new Uint8Array(marks.length);
            this.stableMarks.set(oldMarks);
        }
        let isValid = true;
        for (const list of stableLists) {
            if (isChanged(list)) {
                isValid = false;
                // Every time this happens it takes longer until the list is considered to be stable again.
                list._changes = Math.min(10, (list._changes || 0) + 1);
            }
        }
        if (!isValid) {
            this.stableMarks.fill(0);
            stableLists.clear();
        }

        for (const list of this.lists) {
            if (list && list._copy) markRange(list._copy.data, list._copy.data + (list._copy.length * 8));
            if (!list || list._array !== null || stableLists.has(list)) continue;
            const data = this.U32[header(list) + (L.LIST_DATA >>> 2)];
            const length = this.U32[header(list) + (L.LIST_LENGTH >>> 2)];
            // Collections since the last change
            list._quiet = isChanged(list) ? 0 : (list._quiet || 0) + 1;
            const isStable = length >= MIN_STABLE_LENGTH && list._quiet >= 2 ** (list._changes || 0);
            markRange(data, data + (length * 8), isStable);
            if (isStable) stableLists.add(list);
            this.I32[header(list) + (L.LIST_CHANGED >>> 2)] = 0;
        }
        return stableLists.size > 0;
    }

    /**
     * Same as the function from mark.js, but doesn't need space in the memory.
     * @param {number} start
     * @param {number} end
     * @param {Uint8Array} marks
     */
    markSlowly (start, end, marks) {
        const {U32} = this;
        const count = this.strings.length;
        for (let i = start >>> 2; i < end >>> 2; i += 2) {
            const tag = U32[i + 1];
            if ((tag === L.TAG_STRING || tag === L.TAG_OBJECT) && U32[i] < count) marks[U32[i]] = 1;
        }
    }

    /**
     * Only call this when no script is running or the only one is paused, as strings can be in local variables, and
     * characters move.
     */
    collect () {
        for (const [address, index] of this.listIndexes) if (index.isOutdated()) this.listIndexes.delete(address);
        for (const list of this.lists) {
            if (!list || !list._copy) continue;
            // Some lists are in JavaScript whenever garbage is collected because an extension often uses them. But if
            // it was there the last time too, it probably stays there.
            if (list._copy.isOld) this.forgetCopy(list);
            else list._copy.isOld = true;
        }
        const count = this.strings.length;
        if (this.marks.length < count) this.marks = new Uint8Array((this.stringCapacity + 3) & ~3);
        if (this.mark === null) this.mark = createMarker(this.memory);
        const {marks, mark} = this;
        // Second half: marks that will be added to stableMarks
        const half = (count + 7) & ~7;
        let marksInMemory = 0;
        try {
            marksInMemory = this.alloc(half * 2);
        } catch (e) {
            // The memory is full. This is when garbage collection is needed the most, so do it slowly.
            log.warn('wasm: no space for finding garbage', e);
        }
        let hasNewStable = false;
        // Not earlier, because the memory could have grown.
        const {U8, U32} = this;
        if (marksInMemory === 0) marks.fill(0);
        else U8.fill(0, marksInMemory, marksInMemory + count);
        /** How many values were looked at */
        let scanned = 0;
        /**
         * @param {number} start
         * @param {number} end
         * @param {boolean} [isStable]
         */
        const markRange = (start, end, isStable = false) => {
            scanned += (end - start) >>> 3;
            if (marksInMemory === 0) {
                this.markSlowly(start, end, isStable ? this.stableMarks : marks);
                return;
            }
            if (isStable && !hasNewStable) {
                hasNewStable = true;
                U8.fill(0, marksInMemory + half, marksInMemory + (half * 2));
            }
            mark(start, end, isStable ? marksInMemory + half : marksInMemory, count);
        };
        for (const memory of this.targets) {
            if (!memory) continue;
            markRange(memory.address + L.TARGET_VARIABLES, memory.address + L.TARGET_VARIABLES + memory.layout.used);
            memory.chunks.forEach((chunk, i) => markRange(chunk, chunk + chunkSize(i)));
        }
        const hasStableLists = this.markLists(markRange);
        for (const script of this.scripts) {
            if (script === null) continue;
            const {address} = script;
            markRange(address + L.SCRIPT_HEADER, address + U32[(address + L.SCRIPT_USED) >>> 2]);
        }
        markRange(L.RESULT, L.RESULT + 8);
        // What follows can make the memory grow.
        if (marksInMemory !== 0) marks.set(U8.subarray(marksInMemory, marksInMemory + count));
        if (hasNewStable) {
            const {stableMarks} = this;
            const from = marksInMemory + half;
            for (let i = 0; i < count; i++) stableMarks[i] |= U8[from + i];
        }
        if (marksInMemory !== 0) this.free(marksInMemory);
        if (hasStableLists) {
            // Four at once
            const from = new Uint32Array(this.stableMarks.buffer, 0, marks.length >>> 2);
            const to = new Uint32Array(marks.buffer, 0, marks.length >>> 2);
            const end = (count + 3) >>> 2;
            for (let i = 0; i < end; i++) to[i] |= from[i];
        }
        for (const handle of this.pinnedHandles) marks[handle] = 1;

        this.motion.forgetCostumeNames();
        this.forgetHandles();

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
        /** @type {number[]} */
        const liveHandles = [];
        const groups = new Uint32Array(marks.buffer, 0, marks.length >>> 2);
        // Handles below FIRST_FREE_HANDLE are always in use.
        for (let handle = count - 1; handle >= L.FIRST_FREE_HANDLE;) {
            const end = handle + 1;
            while (marks[handle] === 0) {
                // Most of them often are garbage. Handles below FIRST_FREE_HANDLE stop this.
                if ((handle & 3) === 3 && groups[handle >>> 2] === 0) handle -= 4;
                else handle--;
            }
            if (handle + 1 < end) ranges.push(end, handle + 1);
            for (; handle >= L.FIRST_FREE_HANDLE && marks[handle] === 1; handle--) {
                liveHandles.push(handle);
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
        if (sparse !== null) this.moveCharacters(sparse, liveHandles);
        const live = liveHandles.length;
        text.finishCollection(sparse);

        // The time this takes should be small compared to what was done since the last time.
        this.stringsMade = 0;
        // But with a list of 50 million items, that must not mean that a GB of garbage is allowed.
        this.stringsUntilCollection = Math.max(this.minimumGarbage, live, Math.min(scanned / 2, 500000), scanned / 32);
        this.textUntilCollection = Math.max(
            MIN_TEXT_UNTIL_COLLECTION, text.bytesUsed, live * 64, Math.min(scanned * 16, 2 ** 25), scanned
        );
        if (this.runtime.debug) log.info(`wasm: ${live} of ${count} strings are used`);
    }

    /** Empty the tables that generated code uses to remember things about handles. */
    forgetHandles () {
        for (const [address, known] of this.listTexts) {
            known.handle = -1;
            if (this.I32[(address + L.LIST_SEARCHES) >>> 2] !== known.version) this.listTexts.delete(address);
        }
        const {U8, U32} = this;
        U8.fill(0, L.KNOWN_NUMBERS, L.KNOWN_NUMBERS + (L.KNOWN_NUMBERS_COUNT * 16));
        U8.fill(0, L.SEARCHES, L.SEARCHES + (L.SEARCHES_COUNT * 16));
        U8.fill(0, L.LETTER_SETS, L.LETTER_SETS + (L.LETTER_SETS_COUNT * 32));
        // The handle 0 also exists. It is the character with the code 0.
        U32[(L.LETTER_SETS + 8) >>> 2] = 1;
    }

    /**
     * Move the characters of all strings that are in some blocks.
     * @param {Uint8Array} sparse
     * @param {number[]} handles
     */
    moveCharacters (sparse, handles) {
        const {text} = this;
        for (const handle of handles) {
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
