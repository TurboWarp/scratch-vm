// @ts-check

const L = require('./layout');

/**
 * @fileoverview Decides which part of the store's memory is used for what.
 *
 * Memory can never be given back to the browser, so it is important to use it again. Small blocks have a few fixed
 * sizes and are only used again for blocks of the same size. Everything else is made of regions: when one is freed, it
 * becomes one with the free regions next to it, and a new one can be any part of a free region.
 */

const PAGE = 65536;
/** Regions start at multiples of this and their size is a multiple of this. */
const UNIT = 1024;
/** Blocks with at most this many bytes are small. */
const MAX_SMALL = 4096;
/** Size of the regions that small blocks are made from */
const SLAB = 65536;
/** Never ask for more than this many pages that are not needed yet. */
const MAX_EXTRA_PAGES = 1024;

/**
 * Sizes of small blocks: four between each power of 2 and the next one, but at least 8 bytes apart.
 * @type {number[]}
 */
const SMALL_SIZES = [];
for (let size = 32; size <= MAX_SMALL; size += Math.max(8, 2 ** (29 - Math.clz32(size)))) SMALL_SIZES.push(size);

/** Smallest size class for each number of bytes, divided by 8 */
const CLASS_OF = new Uint8Array((MAX_SMALL / 8) + 1);
for (let i = 0, sizeClass = 0; i < CLASS_OF.length; i++) {
    if (i * 8 > SMALL_SIZES[sizeClass]) sizeClass++;
    CLASS_OF[i] = sizeClass;
}

/**
 * Blocks start with 8 bytes that have the index in SMALL_SIZES, or the size of larger blocks. Users only see the
 * address after that.
 */
const HEADER = 8;

/** The memory can't get any larger. See Runtime._stepThreads() for what happens then. */
class OutOfMemoryError extends RangeError {
    constructor () {
        super('wasm: out of memory');
    }
}

class Allocator {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /** Everything from here to the end of the memory was never used, or is not used anymore. */
        this.top = Math.ceil(L.HEAP / UNIT) * UNIT;
        /**
         * Start and end of each free region, in the order of their addresses. There is always something between them,
         * and between the last one and top.
         * @type {number[]}
         */
        this.regions = [];
        /** @type {number[][]} Free small blocks by size class */
        this.freeBlocks = SMALL_SIZES.map(() => []);
        /** What is left of the current slab */
        this.slabStart = 0;
        this.slabEnd = 0;
    }

    /**
     * @param {number} bytes
     * @returns {number} Address, divisible by 8. The memory is not cleared.
     */
    alloc (bytes) {
        const total = bytes + HEADER;
        if (total > MAX_SMALL) {
            const size = Math.ceil(total / UNIT) * UNIT;
            const block = this.takeRegion(size, UNIT);
            this.store.U32[block >>> 2] = size;
            return block + HEADER;
        }
        const sizeClass = CLASS_OF[(total + 7) >>> 3];
        const free = this.freeBlocks[sizeClass];
        if (free.length > 0) return /** @type {number} */ (free.pop());
        const size = SMALL_SIZES[sizeClass];
        if (this.slabStart + size > this.slabEnd) this.nextSlab();
        const block = this.slabStart;
        this.slabStart += size;
        this.store.U32[block >>> 2] = sizeClass;
        return block + HEADER;
    }

    nextSlab () {
        const start = this.takeRegion(SLAB, UNIT);
        // Make smaller blocks of what is left
        let left = this.slabEnd - this.slabStart;
        while (left >= SMALL_SIZES[0]) {
            let sizeClass = CLASS_OF[left >>> 3];
            if (SMALL_SIZES[sizeClass] > left) sizeClass--;
            this.store.U32[this.slabStart >>> 2] = sizeClass;
            this.freeBlocks[sizeClass].push(this.slabStart + HEADER);
            this.slabStart += SMALL_SIZES[sizeClass];
            left -= SMALL_SIZES[sizeClass];
        }
        this.slabStart = start;
        this.slabEnd = start + SLAB;
    }

    /** @param {number} address */
    free (address) {
        const block = address - HEADER;
        const size = this.store.U32[block >>> 2];
        if (size > MAX_SMALL) this.freeRegion(block, size);
        else this.freeBlocks[size].push(address);
    }

    /**
     * @param {number} address
     * @returns {number} Bytes that fit there
     */
    sizeOf (address) {
        const size = this.store.U32[(address - HEADER) >>> 2];
        return (size > MAX_SMALL ? size : SMALL_SIZES[size]) - HEADER;
    }

    /**
     * Try to make a block larger without moving it.
     * @param {number} address
     * @param {number} bytes
     * @returns {boolean} false if that isn't possible
     */
    extend (address, bytes) {
        const block = address - HEADER;
        const size = this.store.U32[block >>> 2];
        if (size <= MAX_SMALL) return false;
        const newSize = Math.ceil((bytes + HEADER) / UNIT) * UNIT;
        if (newSize <= size) return true;
        const end = block + size;
        const newEnd = block + newSize;
        if (end === this.top) {
            if (!this.reserve(newEnd)) return false;
            this.top = newEnd;
        } else {
            const {regions} = this;
            const i = this.findRegion(end);
            if (regions[i] !== end || regions[i + 1] < newEnd) return false;
            if (regions[i + 1] === newEnd) regions.splice(i, 2);
            else regions[i] = newEnd;
        }
        this.store.U32[block >>> 2] = newSize;
        return true;
    }

    /**
     * Free the end of a block.
     * @param {number} address
     * @param {number} bytes How many are still needed
     */
    shrink (address, bytes) {
        const block = address - HEADER;
        const size = this.store.U32[block >>> 2];
        // It has to stay a large block.
        const newSize = Math.max(MAX_SMALL + UNIT, Math.ceil((bytes + HEADER) / UNIT) * UNIT);
        if (size <= newSize) return;
        this.store.U32[block >>> 2] = newSize;
        this.freeRegion(block + newSize, size - newSize);
    }

    /**
     * @param {number} address
     * @returns {number} Index in regions of the first one that starts there or later
     */
    findRegion (address) {
        const {regions} = this;
        let low = 0;
        let high = regions.length / 2;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (regions[middle * 2] < address) low = middle + 1;
            else high = middle;
        }
        return low * 2;
    }

    /**
     * @param {number} size Multiple of UNIT
     * @param {number} alignment The address will be divisible by this. Power of 2, at least UNIT.
     * @returns {number} Address
     */
    takeRegion (size, alignment) {
        let start = this.takeFreeRegion(size, alignment);
        if (start !== -1) return start;

        start = Math.ceil(this.top / alignment) * alignment;
        if (start + size > this.store.memory.buffer.byteLength) {
            // Before making the memory larger, look for things that aren't needed.
            this.store.trimLists();
            const trimmed = this.takeFreeRegion(size, alignment);
            if (trimmed !== -1) return trimmed;
            start = Math.ceil(this.top / alignment) * alignment;
            if (!this.reserve(start + size)) {
                this.store.isFull = true;
                throw new OutOfMemoryError();
            }
        }
        const oldTop = this.top;
        this.top = start + size;
        if (start !== oldTop) this.freeRegion(oldTop, start - oldTop);
        return start;
    }

    /**
     * @param {number} size
     * @param {number} alignment
     * @returns {number} Address, or -1 if no free region is large enough
     */
    takeFreeRegion (size, alignment) {
        const {regions} = this;
        // Use the smallest one that is large enough, so that large ones stay large.
        let best = -1;
        let bestSize = Infinity;
        for (let i = 0; i < regions.length; i += 2) {
            const available = regions[i + 1] - regions[i];
            if (available < size || available >= bestSize) continue;
            if ((Math.ceil(regions[i] / alignment) * alignment) + size > regions[i + 1]) continue;
            best = i;
            bestSize = available;
            if (available === size) break;
        }
        if (best === -1) return -1;
        const start = regions[best];
        const end = regions[best + 1];
        const result = Math.ceil(start / alignment) * alignment;
        const left = [];
        if (start !== result) left.push(start, result);
        if (result + size !== end) left.push(result + size, end);
        if (left.length === 2) {
            regions[best] = left[0];
            regions[best + 1] = left[1];
        } else {
            regions.splice(best, 2, ...left);
        }
        return result;
    }

    /**
     * @param {number} start
     * @param {number} size
     */
    freeRegion (start, size) {
        const {regions} = this;
        let end = start + size;
        const i = this.findRegion(start);
        const mergeBefore = i > 0 && regions[i - 1] === start;
        const mergeAfter = i < regions.length && regions[i] === end;
        if (mergeBefore) start = regions[i - 2];
        if (mergeAfter) end = regions[i + 1];
        const first = mergeBefore ? i - 2 : i;
        const count = (mergeBefore ? 2 : 0) + (mergeAfter ? 2 : 0);
        if (end === this.top) {
            this.top = start;
            regions.splice(first, count);
        } else if (count === 2) {
            regions[first] = start;
            regions[first + 1] = end;
        } else {
            regions.splice(first, count, start, end);
        }
    }

    /**
     * Make the memory larger if necessary.
     * @param {number} end First address that is not needed
     * @returns {boolean} false if that isn't possible
     */
    reserve (end) {
        const {memory} = this.store;
        const size = memory.buffer.byteLength;
        if (end <= size) return true;
        const missing = Math.ceil((end - size) / PAGE);
        // Growing is slow, so get more than needed if possible.
        const extra = Math.min(MAX_EXTRA_PAGES, Math.floor(size / PAGE / 4));
        try {
            memory.grow(Math.max(missing, extra));
        } catch (e) {
            try {
                memory.grow(missing);
            } catch (e2) {
                return false;
            }
        }
        this.store.refreshViews();
        return true;
    }
}

Allocator.OutOfMemoryError = OutOfMemoryError;

module.exports = Allocator;
