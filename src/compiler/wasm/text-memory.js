// @ts-check

const L = require('./layout');

/**
 * @fileoverview Memory for the characters of strings.
 *
 * It is made of blocks. New characters are written after each other into the current block, by generated code or from
 * here. Nothing in a block is freed by itself. Instead, garbage collection finds out how much of each block is still
 * needed. Blocks that are not needed get used again, and what is left in mostly empty ones moves somewhere else. This
 * is possible because only the string table knows where characters are.
 *
 * Generated code can write up to 8 bytes too many, and read as much, so there is always some space at the end.
 */

/** Blocks start at multiples of this, so an address is enough to find the block. */
const GRANULE_SHIFT = 14;
const GRANULE = 1 << GRANULE_SHIFT;
/** Size of blocks that many strings share */
const SHARED_BLOCK = 65536;
/** Strings with more bytes get their own block. */
const MAX_SHARED = 8192;
const PADDING = 16;
/** Keep this many shared blocks when nothing uses them, because they will be needed soon. */
const MAX_FREE_BLOCKS = 256;

/** Strings longer than this are not converted at once with String.fromCharCode */
const MAX_FROM_CHAR_CODE = 4096;

class TextMemory {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /** @type {number[]} Address of each block, 0 if it was freed */
        this.addresses = [0];
        /** @type {number[]} Size of each block */
        this.sizes = [0];
        /** @type {number[]} Bytes that are still used according to the current garbage collection */
        this.used = [0];
        /** @type {number[]} Unused numbers of blocks */
        this.unusedNumbers = [];
        /** Number of the block for each part of the memory. 0 if it isn't part of a block. */
        this.blockOf = new Uint32Array(1024);
        /** @type {number[]} Addresses of free blocks that can be used for many strings again */
        this.freeBlocks = [];
        /** Size of all blocks that were made since the last garbage collection */
        this.bytesMade = 0;
        /** Size of all blocks that are in use */
        this.bytesUsed = 0;

        /** @type {number[][]} Reused for making strings */
        this.codes = [];
        this.decoder = typeof TextDecoder === 'undefined' ?
            null : new TextDecoder('utf-16le', {fatal: true, ignoreBOM: true});
    }

    /**
     * @param {number} bytes
     * @returns {number} Number of the new block
     */
    makeBlock (bytes) {
        const size = Math.ceil(bytes / GRANULE) * GRANULE;
        const address = size === SHARED_BLOCK && this.freeBlocks.length > 0 ?
            /** @type {number} */ (this.freeBlocks.pop()) :
            this.store.allocator.takeRegion(size, GRANULE);

        const number = this.unusedNumbers.length > 0 ?
            /** @type {number} */ (this.unusedNumbers.pop()) :
            this.addresses.length;
        this.addresses[number] = address;
        this.sizes[number] = size;
        this.used[number] = 0;
        const first = address / GRANULE;
        const last = (address + size) / GRANULE;
        if (last > this.blockOf.length) {
            const bigger = new Uint32Array(Math.max(last, this.blockOf.length * 2));
            bigger.set(this.blockOf);
            this.blockOf = bigger;
        }
        this.blockOf.fill(number, first, last);
        this.bytesMade += size;
        this.bytesUsed += size;
        return number;
    }

    /** @param {number} number */
    freeBlock (number) {
        const address = this.addresses[number];
        const size = this.sizes[number];
        this.blockOf.fill(0, address / GRANULE, (address + size) / GRANULE);
        if (size === SHARED_BLOCK && this.freeBlocks.length < MAX_FREE_BLOCKS) this.freeBlocks.push(address);
        else this.store.allocator.freeRegion(address, size);
        this.addresses[number] = 0;
        this.unusedNumbers.push(number);
        this.bytesUsed -= size;
    }

    /**
     * Start a new shared block.
     * @returns {number} Its address
     */
    nextBlock () {
        const address = this.addresses[this.makeBlock(SHARED_BLOCK)];
        const {U32} = this.store;
        U32[L.TEXT_TOP >>> 2] = address;
        U32[L.TEXT_END >>> 2] = address + SHARED_BLOCK - PADDING;
        return address;
    }

    /**
     * @param {number} bytes
     * @returns {number} Address, divisible by 8
     */
    alloc (bytes) {
        if (bytes > MAX_SHARED) return this.addresses[this.makeBlock(bytes + PADDING)];
        let {U32} = this.store;
        let address = (U32[L.TEXT_TOP >>> 2] + 7) & ~7;
        if (address + bytes > U32[L.TEXT_END >>> 2]) {
            address = this.nextBlock();
            U32 = this.store.U32;
        }
        U32[L.TEXT_TOP >>> 2] = address + bytes;
        return address;
    }

    /**
     * Make space for text that will probably grow at its end.
     * @param {number} from Address of characters to copy there
     * @param {number} length Number of these characters
     * @param {number} minimum How many characters more have to fit
     * @returns {number} Address of the TEXT_BUFFER
     */
    makeBuffer (from, length, minimum) {
        const wanted = L.BUFFER_CHARS + (((length * 2) + minimum) * 2);
        let buffer;
        let limit;
        if (wanted > MAX_SHARED) {
            const number = this.makeBlock(wanted + PADDING);
            buffer = this.addresses[number];
            limit = buffer + this.sizes[number] - PADDING;
        } else {
            buffer = this.alloc(wanted);
            limit = buffer + wanted;
        }
        const {U8, U32} = this.store;
        const start = buffer + L.BUFFER_CHARS;
        U8.copyWithin(start, from, from + (length * 2));
        U32[(buffer + L.BUFFER_USED) >>> 2] = start + (length * 2);
        U32[(buffer + L.BUFFER_LIMIT) >>> 2] = limit;
        return buffer;
    }

    /**
     * @param {string} string
     * @returns {number} Address of a copy of its characters
     */
    write (string) {
        const {length} = string;
        const address = this.alloc(length * 2);
        const start = address >>> 1;
        const {U16} = this.store;
        for (let i = 0; i < length; i++) U16[start + i] = string.charCodeAt(i);
        return address;
    }

    /**
     * @param {number} address
     * @param {number} length
     * @returns {string}
     */
    read (address, length) {
        const {U16} = this.store;
        const start = address >>> 1;
        if (length <= 256) {
            // Much faster than using a part of U16 as arguments
            let codes = this.codes[length];
            if (!codes) codes = this.codes[length] = new Array(length).fill(0);
            for (let i = 0; i < length; i++) codes[i] = U16[start + i];
            return String.fromCharCode.apply(null, codes);
        }
        if (this.decoder) {
            try {
                return this.decoder.decode(U16.subarray(start, start + length));
            } catch (e) {
                // It has half of a surrogate pair somewhere
            }
        }
        let result = '';
        for (let i = 0; i < length; i += MAX_FROM_CHAR_CODE) {
            const part = U16.subarray(start + i, start + Math.min(length, i + MAX_FROM_CHAR_CODE));
            // @ts-ignore
            result += String.fromCharCode.apply(null, part);
        }
        return result;
    }

    // Garbage collection. The string table calls these in this order.

    startCollection () {
        this.used.fill(0);
        // New characters should not go to a block that will be freed
        this.store.U32[L.TEXT_TOP >>> 2] = 0;
        this.store.U32[L.TEXT_END >>> 2] = 0;
    }

    /**
     * Count characters that are still needed. Those of strings that share them are counted several times.
     * @param {number} address
     * @param {number} length
     */
    count (address, length) {
        this.used[this.blockOf[address >>> GRANULE_SHIFT]] += (length * 2) + 8;
    }

    /**
     * Free blocks that nothing uses, and find those that are mostly empty.
     * @returns {Uint8Array|null} 1 for each block whose characters have to move. null if there are none.
     */
    findSparse () {
        const sparse = new Uint8Array(this.addresses.length);
        let found = false;
        for (let i = 1; i < this.addresses.length; i++) {
            if (this.addresses[i] === 0) continue;
            if (this.used[i] === 0) {
                this.freeBlock(i);
            } else if (this.used[i] < this.sizes[i] / 4) {
                sparse[i] = 1;
                found = true;
            }
        }
        return found ? sparse : null;
    }

    /**
     * Copy characters to a new place
     * @param {number} address
     * @param {number} length
     * @returns {number}
     */
    move (address, length) {
        const result = this.alloc(length * 2);
        const {U16} = this.store;
        const from = address >>> 1;
        const to = result >>> 1;
        if (length > 64) U16.copyWithin(to, from, from + length);
        else for (let i = 0; i < length; i++) U16[to + i] = U16[from + i];
        return result;
    }

    /** @param {Uint8Array|null} sparse */
    finishCollection (sparse) {
        if (sparse) {
            for (let i = 1; i < sparse.length; i++) if (sparse[i] === 1) this.freeBlock(i);
        }
        this.bytesMade = 0;
    }
}

TextMemory.GRANULE_SHIFT = GRANULE_SHIFT;

module.exports = TextMemory;
