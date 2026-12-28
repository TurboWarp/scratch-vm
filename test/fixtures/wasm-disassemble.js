/**
 * @fileoverview Prints the WebAssembly that the compiler generates in a form that people can read. Only knows the
 * instructions in src/compiler/wasm/encoder.js.
 *
 * Preload this with node --require to print functions while something runs. WASM_FUNCTIONS is a regular expression for
 * their names, for example "." for all of them:
 *   WASM_FUNCTIONS=. node --require ./test/fixtures/wasm-disassemble.js something.js
 */

const {op} = require('../../src/compiler/wasm/encoder');

const TYPES = {0x7f: 'i32', 0x7e: 'i64', 0x7c: 'f64', 0x7b: 'v128'};
/** Some instructions have one of these first. */
const PREFIXES = [0xfc, 0xfd];

/** Names of instructions without anything after them, by their number. See numberOf() */
const SIMPLE = new Map();
/** Names of instructions with an alignment and an offset */
const MEMORY = new Map();

/**
 * @param {number[]} bytes Start of an instruction
 * @returns {number} Its number, with the prefix in the upper bits
 */
const numberOf = ([first, second, third]) => {
    if (!PREFIXES.includes(first)) return first;
    return (first << 16) | (second < 128 ? second : (second & 127) | (third << 7));
};
for (const [name, value] of Object.entries(op)) {
    if (Array.isArray(value)) SIMPLE.set(numberOf(value), name);
    else if (/load|store/.test(name)) MEMORY.set(numberOf(value(0)), name);
}

class Reader {
    /** @param {Uint8Array} bytes */
    constructor (bytes) {
        this.bytes = bytes;
        this.at = 0;
    }

    byte () {
        return this.bytes[this.at++];
    }

    /**
     * @param {boolean} isSigned
     * @returns {bigint}
     */
    integer (isSigned) {
        let result = 0n;
        let shift = 0n;
        let byte;
        do {
            byte = this.byte();
            result |= BigInt(byte & 127) << shift;
            shift += 7n;
        } while (byte & 128);
        return isSigned && (byte & 64) ? result - (1n << shift) : result;
    }

    unsigned () {
        return Number(this.integer(false));
    }

    float () {
        const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.at, 8);
        this.at += 8;
        const number = view.getFloat64(0, true);
        // Text and booleans are NaNs with something in them, see layout.js.
        if (Number.isNaN(number)) return `nan:0x${view.getBigUint64(0, true).toString(16)}`;
        return Object.is(number, -0) ? '-0' : String(number);
    }

    name () {
        const length = this.unsigned();
        this.at += length;
        return new TextDecoder().decode(this.bytes.subarray(this.at - length, this.at));
    }
}

/**
 * @param {Uint8Array} bytes
 * @returns {{imports: string[], names: Map<number, string>, bodies: Array<{start: number, end: number}>}} Functions that
 *   are imported have the first indexes, and then the bodies follow.
 */
const readSections = bytes => {
    const reader = new Reader(bytes);
    reader.at = 8;
    const imports = [];
    const names = new Map();
    const bodies = [];
    while (reader.at < bytes.length) {
        const id = reader.byte();
        const size = reader.unsigned();
        const end = reader.at + size;
        if (id === 2) {
            for (let count = reader.unsigned(); count > 0; count--) {
                const module = reader.name();
                const name = reader.name();
                const kind = reader.byte();
                if (kind === 0) {
                    reader.unsigned();
                    imports.push(`${module}.${name}`);
                } else {
                    // A table has the type of its items first. Then both have a minimum and sometimes a maximum.
                    if (kind === 1) reader.byte();
                    const hasMaximum = reader.byte() !== 0;
                    reader.unsigned();
                    if (hasMaximum) reader.unsigned();
                }
            }
        } else if (id === 10) {
            for (let count = reader.unsigned(); count > 0; count--) {
                const length = reader.unsigned();
                bodies.push({start: reader.at, end: reader.at + length});
                reader.at += length;
            }
        } else if (id === 0 && reader.name() === 'name') {
            // encoder.js only writes the part with the names of functions.
            reader.byte();
            reader.unsigned();
            for (let count = reader.unsigned(); count > 0; count--) names.set(reader.unsigned(), reader.name());
        }
        reader.at = end;
    }
    return {imports, names, bodies};
};

/**
 * @param {Reader} reader At the start of the function's code
 * @param {number} end
 * @param {(index: number) => string} nameOf Name of a function
 * @returns {string[]} Lines
 */
const readCode = (reader, end, nameOf) => {
    const lines = [];
    let line = [];
    let depth = 1;
    const endLine = () => {
        if (line.length > 0) lines.push('  '.repeat(depth) + line.join(' '));
        line = [];
    };
    while (reader.at < end) {
        const opcode = reader.byte();
        switch (opcode) {
        case 0x02:
        case 0x03:
        case 0x04: {
            const type = TYPES[reader.byte()];
            line.push(['block', 'loop', 'if'][opcode - 0x02] + (type ? `:${type}` : ''));
            endLine();
            depth++;
            continue;
        }
        case 0x05:
            endLine();
            lines.push(`${'  '.repeat(depth - 1)}else`);
            continue;
        case 0x0b:
            endLine();
            depth--;
            lines.push(`${'  '.repeat(depth)}end`);
            continue;
        case 0x0c:
        case 0x0d:
            // The number says how many blocks are between this and the one that it leaves or starts again.
            line.push(`${opcode === 0x0c ? 'br' : 'brIf'}(${reader.unsigned()})`);
            endLine();
            continue;
        case 0x10:
            line.push(`call(${nameOf(reader.unsigned())})`);
            continue;
        case 0x11:
            reader.unsigned();
            reader.byte();
            line.push('callIndirect');
            continue;
        case 0x20:
            line.push(`get(${reader.unsigned()})`);
            continue;
        case 0x21:
            line.push(`set(${reader.unsigned()})`);
            endLine();
            continue;
        case 0x22:
            line.push(`tee(${reader.unsigned()})`);
            continue;
        case 0x41:
            line.push(`i32(${reader.integer(true)})`);
            continue;
        case 0x42:
            line.push(`i64(${reader.integer(true)})`);
            continue;
        case 0x44:
            line.push(`f64(${reader.float()})`);
            continue;
        }

        const number = PREFIXES.includes(opcode) ? (opcode << 16) | reader.unsigned() : opcode;
        const memoryName = MEMORY.get(number);
        if (memoryName) {
            reader.byte();
            line.push(`${memoryName}(${reader.unsigned()})`);
            if (memoryName.includes('store')) endLine();
            continue;
        }
        const name = SIMPLE.get(number);
        if (!name) throw new Error(`unknown instruction ${number.toString(16)}`);
        if (name === 'memoryCopy') reader.at += 2;
        line.push(name);
    }
    return lines;
};

/**
 * @param {Uint8Array} bytes A module
 * @returns {Array<{name: string, text: string}>} All of its functions, except for those that are imported. The text uses the
 *   names in op from encoder.js.
 */
const disassemble = bytes => {
    const {imports, names, bodies} = readSections(bytes);
    const nameOf = index => (index < imports.length ? imports[index] : names.get(index) || `function ${index}`);
    return bodies.map(({start, end}, i) => {
        const reader = new Reader(bytes);
        reader.at = start;
        const locals = [];
        for (let count = reader.unsigned(); count > 0; count--) {
            const length = reader.unsigned();
            locals.push(`${length} ${TYPES[reader.byte()]}`);
        }
        const name = nameOf(imports.length + i);
        const lines = readCode(reader, end, nameOf);
        const header = `${name}: ${end - start} bytes, local variables after the parameters: ${locals.join(', ') || 'none'}`;
        return {name, text: [header, ...lines].join('\n')};
    });
};

if (process.env.WASM_FUNCTIONS) {
    const wanted = new RegExp(process.env.WASM_FUNCTIONS);
    const {Module} = WebAssembly;
    const PrintingModule = function (bytes) {
        for (const {name, text} of disassemble(new Uint8Array(bytes))) {
            if (wanted.test(name)) console.log(`${text}\n`);
        }
        return new Module(bytes);
    };
    PrintingModule.prototype = Module.prototype;
    WebAssembly.Module = PrintingModule;
}

module.exports = {disassemble};
