// @ts-check

const log = require('../../util/log');
const {I32, VOID, Label, Func, Module, op} = require('./encoder');
const L = require('./layout');

/**
 * @fileoverview The first half of garbage collection: finds all strings that something uses. See Store.collect() for
 * the other half.
 */

/** Shorter lists don't take long to look at. */
const MIN_STABLE_LENGTH = 1024;

/** Look at this many values at once. */
const GROUP = 8;

/**
 * (start, end, address of marks, number of handles). For each string between start and end, writes 1 to marks. This is
 * WebAssembly because projects can have lists with millions of items.
 */
const makeModule = () => {
    const func = new Func('mark', [I32, I32, I32, I32], []);
    func.exported = true;
    const [at, end, marks, count] = [0, 1, 2, 3];
    const groupEnd = func.local(I32);
    const handle = func.local(I32);
    const tag = func.local(I32);
    const groups = new Label();
    const values = new Label();

    const load = i => [op.get(at), op.f64load(i * 8)];
    let sum = [];
    for (let i = 0; i < GROUP; i += 2) {
        const pair = [load(i), load(i + 1), op.f64add];
        sum = i === 0 ? pair : [sum, pair, op.f64add];
    }

    func.code = op.loop(groups, VOID,
        op.get(at), op.get(end), op.i32geu, op.if(VOID, [op.return]),
        op.get(end), op.set(groupEnd),
        op.get(end), op.get(at), op.i32sub, op.i32(GROUP * 8), op.i32geu,
        op.if(VOID, [
            // Everything that isn't a number is a NaN, and the sum is NaN if one of them is. Lists are often only
            // numbers. If the sum is NaN for another reason, that only takes more time.
            op.get(at), op.i32(GROUP * 8), op.i32add, op.set(groupEnd),
            sum, op.i64reinterpret, op.i64(0x7fffffffffffffffn), op.i64and,
            op.i64(0x7ff0000000000000n), op.i64leu,
            op.if(VOID, [op.get(groupEnd), op.set(at), op.br(groups)])
        ]),
        op.loop(values, VOID,
            op.get(at), op.i32load(4), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
            op.get(tag), op.i32(L.TAG_OBJECT), op.i32eq, op.i32or,
            op.if(VOID, [
                op.get(at), op.i32load(), op.tee(handle), op.get(count), op.i32ltu,
                op.if(VOID, [op.get(marks), op.get(handle), op.i32add, op.i32(1), op.i32store8()])
            ]),
            op.get(at), op.i32(8), op.i32add, op.tee(at), op.get(groupEnd), op.i32ltu, op.brIf(values)
        ),
        op.br(groups)
    );
    const module = new Module();
    module.add(func);
    return new WebAssembly.Module(module.encode());
};

/** @type {WebAssembly.Module|null} */
let compiled = null;

/**
 * @param {WebAssembly.Memory} memory
 * @returns {(start: number, end: number, marks: number, count: number) => void}
 */
const createMarker = memory => {
    if (compiled === null) compiled = makeModule();
    return /** @type {any} */ (new WebAssembly.Instance(compiled, {env: {memory}}).exports.mark);
};

class Marker {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /** 1 for each handle that is used. Only right directly after mark(). */
        this.marks = new Uint8Array(0);
        /** @type {ReturnType<typeof createMarker>|null} */
        this.markStrings = null;
        /** @type {Set<any>} Lists that didn't change for a while */
        this.stableLists = new Set();
        /** 1 for all handles that are, or were, in one of them */
        this.stableMarks = new Uint8Array(0);
    }

    /**
     * Find the strings that variables, lists, paused scripts, and constants use.
     * @returns {{marks: Uint8Array, scanned: number}} 1 for each handle that is used, and how many values it looked at. The
     *   length of marks is a multiple of 4.
     */
    mark () {
        const {store} = this;
        const count = store.strings.length;
        if (this.marks.length < count) this.marks = new Uint8Array((store.stringCapacity + 3) & ~3);
        if (this.markStrings === null) this.markStrings = createMarker(store.memory);
        const {marks, markStrings} = this;
        // Second half: marks that will be added to stableMarks
        const half = (count + 7) & ~7;
        let marksInMemory = 0;
        try {
            marksInMemory = store.alloc(half * 2);
        } catch (e) {
            // The memory is full. This is when garbage collection is needed the most, so do it slowly.
            log.warn('wasm: no space for finding garbage', e);
        }
        let hasNewStable = false;
        // Not earlier, because the memory could have grown.
        const {U8, U32} = store;
        if (marksInMemory === 0) marks.fill(0);
        else U8.fill(0, marksInMemory, marksInMemory + count);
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
            markStrings(start, end, isStable ? marksInMemory + half : marksInMemory, count);
        };
        for (const memory of store.targets) if (memory) memory.forEachRange(markRange);
        const hasStableLists = this.markLists(markRange);
        for (const script of store.scripts) {
            if (script === null) continue;
            const {address} = script;
            markRange(address + L.SCRIPT_HEADER, address + U32[(address + L.SCRIPT_USED) >>> 2]);
        }
        markRange(L.RESULT, L.RESULT + 8);

        if (marksInMemory !== 0) {
            marks.set(U8.subarray(marksInMemory, marksInMemory + count));
            if (hasNewStable) {
                const {stableMarks} = this;
                const from = marksInMemory + half;
                for (let i = 0; i < count; i++) stableMarks[i] |= U8[from + i];
            }
            store.free(marksInMemory);
        }
        if (hasStableLists) {
            // Four at once
            const from = new Uint32Array(this.stableMarks.buffer, 0, marks.length >>> 2);
            const to = new Uint32Array(marks.buffer, 0, marks.length >>> 2);
            const end = (count + 3) >>> 2;
            for (let i = 0; i < end; i++) to[i] |= from[i];
        }
        for (const handle of store.pinnedHandles) marks[handle] = 1;
        return {marks, scanned};
    }

    /**
     * Mark the strings in all lists. Often there are long lists that never change, so this remembers what is in those.
     * @param {(start: number, end: number, isStable?: boolean) => void} markRange
     * @returns {boolean} true if everything in stableMarks has to be marked too
     */
    markLists (markRange) {
        const {store, marks, stableLists} = this;
        const header = list => list._address >>> 2;
        const isChanged = list => (
            list._array !== null || !list._address || store.lists[store.I32[header(list) + (L.LIST_OWNER >>> 2)]] !== list ||
            store.I32[header(list) + (L.LIST_CHANGED >>> 2)] !== 0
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

        for (const list of store.lists) {
            if (list && list._copy) markRange(list._copy.data, list._copy.data + (list._copy.length * 8));
            if (!list || list._array !== null || stableLists.has(list)) continue;
            const data = store.U32[header(list) + (L.LIST_DATA >>> 2)];
            const length = store.U32[header(list) + (L.LIST_LENGTH >>> 2)];
            // Collections since the last change
            list._quiet = isChanged(list) ? 0 : (list._quiet || 0) + 1;
            const isStable = length >= MIN_STABLE_LENGTH && list._quiet >= 2 ** (list._changes || 0);
            markRange(data, data + (length * 8), isStable);
            if (isStable) stableLists.add(list);
            store.I32[header(list) + (L.LIST_CHANGED >>> 2)] = 0;
        }
        return stableLists.size > 0;
    }

    /**
     * Same as the function from makeModule(), but doesn't need space in the memory.
     * @param {number} start
     * @param {number} end
     * @param {Uint8Array} marks
     */
    markSlowly (start, end, marks) {
        const {U32, strings} = this.store;
        const count = strings.length;
        for (let i = start >>> 2; i < end >>> 2; i += 2) {
            const tag = U32[i + 1];
            if ((tag === L.TAG_STRING || tag === L.TAG_OBJECT) && U32[i] < count) marks[U32[i]] = 1;
        }
    }
}

module.exports = {createMarker, Marker};
