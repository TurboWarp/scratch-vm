// @ts-check

/**
 * @fileoverview Minimal WebAssembly binary encoder.
 *
 * Code is a tree of nested arrays. Numbers in it are bytes, objects are control flow whose encoding depends
 * on where it ends up (branches count the blocks around them, calls need the final function index).
 */

const I32 = 0x7f;
const I64 = 0x7e;
const F64 = 0x7c;
const V128 = 0x7b;
const VOID = 0x40;

/**
 * @param {number} n
 * @returns {number[]}
 */
const uleb = n => {
    const out = [];
    do {
        let byte = n % 128;
        n = Math.floor(n / 128);
        if (n !== 0) byte |= 0x80;
        out.push(byte);
    } while (n !== 0);
    return out;
};

/**
 * @param {number} n Integer that fits in 32 bits, signed or unsigned.
 * @returns {number[]}
 */
const sleb = n => {
    n |= 0;
    const out = [];
    for (;;) {
        const byte = n & 0x7f;
        n >>= 7;
        if ((n === 0 && !(byte & 0x40)) || (n === -1 && (byte & 0x40))) {
            out.push(byte);
            return out;
        }
        out.push(byte | 0x80);
    }
};

/**
 * @param {bigint} n
 * @returns {number[]}
 */
const sleb64 = n => {
    n = BigInt.asIntN(64, n);
    const out = [];
    for (;;) {
        const byte = Number(n & 0x7fn);
        n >>= 7n;
        if ((n === 0n && !(byte & 0x40)) || (n === -1n && (byte & 0x40))) {
            out.push(byte);
            return out;
        }
        out.push(byte | 0x80);
    }
};

const f64Scratch = new Float64Array(1);
const f64Bytes = new Uint8Array(f64Scratch.buffer);
const f64Words = new Uint32Array(f64Scratch.buffer);

/** Something that can be branched to. */
class Label {}

/** Type of functions that are called with their index in a table. */
class Signature {
    /**
     * @param {number[]} params
     * @param {number[]} results
     */
    constructor (params, results) {
        this.params = params;
        this.results = results;
        /** Set when the module is encoded. */
        this.index = -1;
    }
}

/**
 * Something that can be called.
 */
class Callable {
    /**
     * @param {string} name
     * @param {number[]} params
     * @param {number[]} results
     */
    constructor (name, params, results) {
        this.name = name;
        this.params = params;
        this.results = results;
        this.index = -1;
    }
}

class Func extends Callable {
    /**
     * @param {string} name
     * @param {number[]} params
     * @param {number[]} results
     */
    constructor (name, params, results) {
        super(name, params, results);
        /** @type {number[]} */
        this.locals = [];
        /** @type {any} */
        this.code = [];
        this.exported = false;
        /** @type {Template|null} Used instead of code */
        this.template = null;
        /** @type {Callable[]} What the template calls */
        this.callables = [];
    }

    /**
     * @param {number} type
     * @returns {number} Index of the new local
     */
    local (type) {
        this.locals.push(type);
        return this.params.length + this.locals.length - 1;
    }
}

/**
 * @param {number} hint 1 if the branch is likely, 0 if it is not
 * @param {any} code from op.if
 */
const hinted = (hint, code) => {
    code[0].hint = hint;
    return code;
};

/**
 * Instructions with a small number are used very often, so make them only once.
 * @param {number} opcode
 * @returns {(i: number) => number[]}
 */
const instructionWithIndex = opcode => {
    /** @type {number[][]} */
    const made = [];
    return i => made[i] || (made[i] = [opcode, ...uleb(i)]);
};

// Everything below makes code. The names follow the names of the instructions.
/**
 * Same for instructions that use memory.
 * @param {number} opcode
 * @param {number} align
 * @returns {(offset?: number) => number[]}
 */
const memoryInstruction = (opcode, align) => {
    /** @type {Map<number, number[]>} */
    const made = new Map();
    return (offset = 0) => {
        let instruction = made.get(offset);
        if (!instruction) {
            instruction = [opcode, align, ...uleb(offset)];
            // Most offsets are the same in every script. Don't remember all others forever.
            if (offset < 4096) made.set(offset, instruction);
        }
        return instruction;
    };
};

/**
 * @param {number} opcode
 * @returns {(offset?: number) => number[]}
 */
const simdMemoryInstruction = opcode => (offset = 0) => [0xfd, opcode, 3, ...uleb(offset)];

/** @type {number[][]} */
const smallIntegers = [];
/**
 * @param {number} n
 * @returns {number[]}
 */
const i32const = n => {
    if (n >= 0 && n < 1024) return smallIntegers[n] || (smallIntegers[n] = [0x41, ...sleb(n)]);
    return [0x41, ...sleb(n)];
};

const f64const = () => [
    0x44, f64Bytes[0], f64Bytes[1], f64Bytes[2], f64Bytes[3], f64Bytes[4], f64Bytes[5], f64Bytes[6], f64Bytes[7]
];
const op = {
    get: instructionWithIndex(0x20),
    set: instructionWithIndex(0x21),
    tee: instructionWithIndex(0x22),
    i32: i32const,
    /** @param {bigint} n */
    i64: n => [0x42, ...sleb64(n)],
    f64: n => {
        f64Scratch[0] = n;
        return f64const();
    },
    /**
     * A 64 bit float from its bits, for NaNs that carry something.
     * @param {number} low
     * @param {number} high
     * @returns {number[]}
     */
    f64bits: (low, high) => {
        f64Words[0] = low;
        f64Words[1] = high;
        return f64const();
    },

    f64load: memoryInstruction(0x2b, 3),
    f64store: memoryInstruction(0x39, 3),
    f32load: memoryInstruction(0x2a, 2),
    f32store: memoryInstruction(0x38, 2),
    i32load: memoryInstruction(0x28, 2),
    i32store: memoryInstruction(0x36, 2),
    i64load: memoryInstruction(0x29, 3),
    i64store: memoryInstruction(0x37, 3),
    i32load16u: memoryInstruction(0x2f, 1),
    i32load8u: memoryInstruction(0x2d, 0),
    i32store16: memoryInstruction(0x3b, 1),
    i32store8: memoryInstruction(0x3a, 0),
    memoryCopy: [0xfc, 0x0a, 0, 0],

    /** @param {Label} label */
    block: (label, type, ...code) => [{t: 0, op: 0x02, label, type}, code, {t: 1}],
    /** @param {Label} label Branches to it start the loop again. */
    loop: (label, type, ...code) => [{t: 0, op: 0x03, label, type}, code, {t: 1}],
    /** The start of a block that is ended by op.end. @param {Label} label */
    start: label => ({t: 0, op: 0x02, label, type: VOID}),
    end: {t: 1},
    if: (type, then, otherwise) => [{t: 0, op: 0x04, label: null, type}, then, otherwise ? [0x05, otherwise] : [], {t: 1}],
    /** if whose first branch usually runs */
    ifLikely: (type, then, otherwise) => hinted(1, op.if(type, then, otherwise)),
    /** if whose first branch rarely runs */
    ifUnlikely: (type, then, otherwise) => hinted(0, op.if(type, then, otherwise)),
    br: label => ({t: 2, op: 0x0c, label}),
    brIf: label => ({t: 2, op: 0x0d, label}),
    /** Rarely jumps */
    brIfUnlikely: label => ({t: 2, op: 0x0d, label, hint: 0}),
    /** @param {Callable} callable */
    call: callable => ({t: 3, callable}),
    /** @param {Signature} signature Has to be in Module.signatures. The index comes after the arguments. */
    callIndirect: signature => ({t: 4, signature}),
    return: [0x0f],
    unreachable: [0x00],
    drop: [0x1a],
    select: [0x1b],

    i32eqz: [0x45],
    i32eq: [0x46],
    i32ne: [0x47],
    i32lts: [0x48],
    i32ltu: [0x49],
    i32gts: [0x4a],
    i32gtu: [0x4b],
    i32les: [0x4c],
    i32leu: [0x4d],
    i32ges: [0x4e],
    i32geu: [0x4f],
    i64eqz: [0x50],
    i64eq: [0x51],
    i64ne: [0x52],
    i64ltu: [0x54],
    i64gts: [0x55],
    i64les: [0x57],
    i64leu: [0x58],
    i64geu: [0x5a],
    f64eq: [0x61],
    f64ne: [0x62],
    f64lt: [0x63],
    f64gt: [0x64],
    f64le: [0x65],
    f64ge: [0x66],
    i32add: [0x6a],
    i32sub: [0x6b],
    i32mul: [0x6c],
    i32and: [0x71],
    i32or: [0x72],
    i32xor: [0x73],
    i32shl: [0x74],
    i32shrs: [0x75],
    i32shru: [0x76],
    i64add: [0x7c],
    i64sub: [0x7d],
    i64mul: [0x7e],
    i64divu: [0x80],
    i64remu: [0x82],
    i64and: [0x83],
    i64or: [0x84],
    i64xor: [0x85],
    i64shl: [0x86],
    i64shrs: [0x87],
    i64shru: [0x88],
    f64abs: [0x99],
    f64neg: [0x9a],
    f64ceil: [0x9b],
    f64floor: [0x9c],
    f64trunc: [0x9d],
    f64nearest: [0x9e],
    f64sqrt: [0x9f],
    f64add: [0xa0],
    f64sub: [0xa1],
    f64mul: [0xa2],
    f64div: [0xa3],
    f64min: [0xa4],
    f64max: [0xa5],
    f64copysign: [0xa6],
    i32wrap: [0xa7],
    i64extends: [0xac],
    i64extendu: [0xad],
    f32demote: [0xb6],
    f64promote: [0xbb],
    f64converts: [0xb7],
    f64convertu: [0xb8],
    i64reinterpret: [0xbd],
    f64reinterpret: [0xbf],
    i32truncs: [0xfc, 0x02],
    i32truncu: [0xfc, 0x03],
    i64truncs: [0xfc, 0x06],
    f64convertsi64: [0xb9],
    i64rems: [0x81],
    i32divu: [0x6e],
    i32rems: [0x6f],
    i32remu: [0x70],

    // SIMD. Two 64 bit floats at once.
    v128load: simdMemoryInstruction(0x00),
    v128store: simdMemoryInstruction(0x0b),
    f64x2splat: [0xfd, 0x14],
    f64x2ne: [0xfd, 0x48],
    f64x2lt: [0xfd, 0x49],
    v128and: [0xfd, 0x4e],
    v128xor: [0xfd, 0x51],
    f64x2nearest: [0xfd, 0x94, 0x01],
    i64x2allTrue: [0xfd, 0xc3, 0x01],
    i64x2shl: [0xfd, 0xcb, 0x01],
    f64x2abs: [0xfd, 0xec, 0x01],
    f64x2add: [0xfd, 0xf0, 0x01],
    f64x2sub: [0xfd, 0xf1, 0x01],
    f64x2mul: [0xfd, 0xf2, 0x01],
    f64x2div: [0xfd, 0xf3, 0x01]
};

class Output {
    constructor () {
        this.bytes = new Uint8Array(1024);
        this.length = 0;
    }

    /** @param {number} extra */
    reserve (extra) {
        if (this.length + extra > this.bytes.length) {
            const bigger = new Uint8Array(Math.max(this.bytes.length * 2, this.length + extra));
            bigger.set(this.bytes.subarray(0, this.length));
            this.bytes = bigger;
        }
    }

    /** @param {number} byte */
    byte (byte) {
        if (this.length === this.bytes.length) this.reserve(1);
        this.bytes[this.length++] = byte;
    }

    /** @param {number} n */
    uleb (n) {
        while (n >= 128) {
            this.byte((n % 128) | 0x80);
            n = Math.floor(n / 128);
        }
        this.byte(n);
    }

    /** @param {ArrayLike<number>} list */
    all (list) {
        for (let i = 0; i < list.length; i++) this.byte(list[i]);
    }

    /** @param {string} name */
    name (name) {
        if (/[^ -~]/.test(name)) {
            const encoded = new TextEncoder().encode(name);
            this.uleb(encoded.length);
            this.all(encoded);
            return;
        }
        this.uleb(name.length);
        for (let i = 0; i < name.length; i++) this.byte(name.charCodeAt(i));
    }

    /** @param {Output} other */
    append (other) {
        this.appendBytes(other.bytes, 0, other.length);
    }

    /**
     * @param {Uint8Array} bytes
     * @param {number} start
     * @param {number} end
     */
    appendBytes (bytes, start, end) {
        this.reserve(end - start);
        if (end - start < 32) {
            for (let i = start; i < end; i++) this.bytes[this.length++] = bytes[i];
        } else {
            this.bytes.set(bytes.subarray(start, end), this.length);
            this.length += end - start;
        }
    }

    /**
     * @param {number} id
     * @param {Output} content
     */
    section (id, content) {
        this.byte(id);
        this.uleb(content.length);
        this.append(content);
    }

    finish () {
        return this.bytes.slice(0, this.length);
    }
}

/**
 * Encodes the code of one function at a time. There are hundreds of thousands of arrays in there when a large project
 * starts, so this only uses local variables of this function, and writes without checking for the end.
 */
const {encodeCode} = (() => {
    let bytes = new Uint8Array(65536);
    let at = 0;
    /** @type {Array<Label|null>} Blocks around the current code, innermost last */
    let labels = [];
    /** @type {Array<[number, number]>} */
    let hints = [];
    /** @type {Array<{offset: number, callable: Callable}>|null} */
    let calls = null;

    /** @param {number} n */
    const writeUleb = n => {
        while (n >= 128) {
            bytes[at++] = (n % 128) | 0x80;
            n = Math.floor(n / 128);
        }
        bytes[at++] = n;
    };

    /** @param {any} item Something that isn't an array or a number */
    const writeObject = item => {
        if (item.t === 0) {
            labels.push(item.label);
            if (typeof item.hint === 'number') hints.push([at, item.hint]);
            bytes[at++] = item.op;
            bytes[at++] = item.type;
        } else if (item.t === 1) {
            labels.pop();
            bytes[at++] = 0x0b;
        } else if (item.t === 2) {
            const index = labels.lastIndexOf(item.label);
            if (index === -1) throw new Error('wasm: branch to a label that is not around it');
            if (typeof item.hint === 'number') hints.push([at, item.hint]);
            bytes[at++] = item.op;
            writeUleb(labels.length - 1 - index);
        } else if (item.t === 3) {
            bytes[at++] = 0x10;
            if (calls === null) {
                if (item.callable.index === -1) throw new Error(`wasm: ${item.callable.name} is not in this module`);
                writeUleb(item.callable.index);
            } else {
                calls.push({offset: at, callable: item.callable});
            }
        } else if (item.t === 4) {
            bytes[at++] = 0x11;
            writeUleb(item.signature.index);
            bytes[at++] = 0;
        } else {
            throw new Error('wasm: unknown code');
        }
    };

    /**
     * @param {any[]} code
     * @param {number} i Where to start
     */
    const writeArray = (code, i) => {
        const length = code.length;
        for (; i < length; i++) {
            const item = code[i];
            if (typeof item === 'number') {
                bytes[at++] = item;
                continue;
            }
            const itemLength = item.length;
            if (typeof itemLength === 'undefined') {
                writeObject(item);
                continue;
            }
            // Most arrays are instructions, which only have numbers.
            let j = 0;
            while (j < itemLength) {
                const byte = item[j];
                if (typeof byte !== 'number') break;
                bytes[at++] = byte;
                j++;
            }
            if (j < itemLength) writeArray(item, j);
        }
    };

    return {
        /**
         * @param {any[]} code
         * @param {Output} out
         * @param {Array<{offset: number, callable: Callable}>|null} callsToFind If this isn't null, the index of
         *  functions that are called is not written. Instead they are added to this.
         * @returns {Array<[number, number]>} Offsets of branches in out, and whether they are likely
         */
        encodeCode (code, out, callsToFind) {
            for (;;) {
                at = 0;
                labels = [null];
                hints = [];
                calls = callsToFind === null ? null : [];
                writeArray(code, 0);
                if (at <= bytes.length) break;
                // What was written after the end is lost. Try again with enough space.
                bytes = new Uint8Array(at * 2);
            }
            const start = out.length;
            out.appendBytes(bytes, 0, at);
            if (callsToFind !== null && calls !== null) {
                for (const {offset, callable} of calls) callsToFind.push({offset: offset + start, callable});
            }
            for (const hint of hints) hint[0] += start;
            const result = hints;
            // Don't keep code alive
            labels = [];
            hints = [];
            calls = null;
            return result;
        }
    };
})();

/**
 * @param {Func} func
 * @param {Output} out
 * @param {Array<{offset: number, callable: Callable}>|null} calls See encodeCode()
 * @returns {Array<[number, number]>} Branch hints
 */
const encodeFunction = (func, out, calls) => {
    const groups = [];
    for (const type of func.locals) {
        if (groups.length && groups[groups.length - 1][1] === type) groups[groups.length - 1][0]++;
        else groups.push([1, type]);
    }
    out.uleb(groups.length);
    for (const [count, type] of groups) {
        out.uleb(count);
        out.byte(type);
    }
    const hints = encodeCode(func.code, out, calls);
    out.byte(0x0b);
    return hints;
};

/**
 * A function that is encoded once and then used in many modules. Only the indexes of the functions that it calls are
 * different.
 */
class Template {
    /** @param {Func} func */
    constructor (func) {
        const out = new Output();
        /** @type {Array<{offset: number, callable: Callable}>} */
        this.calls = [];
        this.hints = encodeFunction(func, out, this.calls);
        this.bytes = out.finish();
    }

    /**
     * @param {Callable[]} callables What to call instead of the functions in calls
     * @param {Output} out
     * @returns {Array<[number, number]>} Branch hints
     */
    write (callables, out) {
        /** @type {Array<[number, number]>} */
        const hints = [];
        let nextHint = 0;
        let start = 0;
        for (let i = 0; i <= this.calls.length; i++) {
            const end = i < this.calls.length ? this.calls[i].offset : this.bytes.length;
            for (; nextHint < this.hints.length && this.hints[nextHint][0] < end; nextHint++) {
                const [offset, hint] = this.hints[nextHint];
                hints.push([offset - start + out.length, hint]);
            }
            out.appendBytes(this.bytes, start, end);
            start = end;
            if (i < this.calls.length) out.uleb(callables[i].index);
        }
        return hints;
    }
}

class Module {
    constructor () {
        /** @type {Array<{module: string, callable: Callable}>} */
        this.imports = [];
        /** @type {Func[]} */
        this.funcs = [];
        /** @type {Signature[]} If there are any, the module imports a table. */
        this.signatures = [];
    }

    /**
     * @param {string} module
     * @param {string} name
     * @param {number[]} params
     * @param {number[]} results
     * @returns {Callable}
     */
    import (module, name, params, results) {
        const callable = new Callable(name, params, results);
        this.imports.push({module, callable});
        return callable;
    }

    /**
     * @param {Func} func
     * @returns {Func}
     */
    add (func) {
        this.funcs.push(func);
        return func;
    }

    /**
     * @param {boolean} [names] Include names of functions, for profilers and errors.
     * @returns {Uint8Array}
     */
    encode (names) {
        /** @type {Map<string, number>} */
        const types = new Map();
        const typeOf = ({params, results}) => {
            const key = `${params.join()}>${results.join()}`;
            if (!types.has(key)) {
                types.set(key, types.size);
                typeSection.byte(0x60);
                typeSection.uleb(params.length);
                typeSection.all(params);
                typeSection.uleb(results.length);
                typeSection.all(results);
            }
            return /** @type {number} */ (types.get(key));
        };

        const typeSection = new Output();
        const importSection = new Output();
        const functionSection = new Output();
        const exportSection = new Output();
        const codeSection = new Output();

        let index = 0;
        importSection.uleb(this.imports.length + (this.signatures.length ? 2 : 1));
        importSection.name('env');
        importSection.name('memory');
        importSection.byte(2);
        importSection.byte(0);
        importSection.uleb(1);
        if (this.signatures.length) {
            importSection.name('env');
            importSection.name('table');
            importSection.all([1, 0x70, 0, 0]);
            for (const signature of this.signatures) signature.index = typeOf(signature);
        }
        for (const {module, callable} of this.imports) {
            importSection.name(module);
            importSection.name(callable.name);
            importSection.byte(0);
            importSection.uleb(typeOf(callable));
            callable.index = index++;
        }

        functionSection.uleb(this.funcs.length);
        for (const func of this.funcs) {
            functionSection.uleb(typeOf(func));
            func.index = index++;
        }

        const exported = this.funcs.filter(i => i.exported);
        exportSection.uleb(exported.length);
        for (const func of exported) {
            exportSection.name(func.name);
            exportSection.byte(0);
            exportSection.uleb(func.index);
        }

        const hintSection = new Output();
        let functionsWithHints = 0;

        codeSection.uleb(this.funcs.length);
        const body = new Output();
        for (const func of this.funcs) {
            body.length = 0;
            const hints = func.template === null ?
                encodeFunction(func, body, null) :
                func.template.write(func.callables, body);
            if (hints.length) {
                functionsWithHints++;
                hintSection.uleb(func.index);
                hintSection.uleb(hints.length);
                for (const [offset, hint] of hints) {
                    hintSection.uleb(offset);
                    hintSection.uleb(1);
                    hintSection.byte(hint);
                }
            }
            codeSection.uleb(body.length);
            codeSection.append(body);
        }

        const out = new Output();
        out.all([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        const typeSectionWithCount = new Output();
        typeSectionWithCount.uleb(types.size);
        typeSectionWithCount.append(typeSection);
        out.section(1, typeSectionWithCount);
        out.section(2, importSection);
        out.section(3, functionSection);
        out.section(7, exportSection);
        if (functionsWithHints) {
            // Browsers that don't know this ignore it.
            const custom = new Output();
            custom.name('metadata.code.branch_hint');
            custom.uleb(functionsWithHints);
            custom.append(hintSection);
            out.section(0, custom);
        }
        out.section(10, codeSection);

        if (names) {
            const map = new Output();
            map.uleb(this.funcs.length);
            for (const func of this.funcs) {
                map.uleb(func.index);
                map.name(func.name);
            }
            const custom = new Output();
            custom.name('name');
            custom.section(1, map);
            out.section(0, custom);
        }

        return out.finish();
    }
}

module.exports = {
    I32,
    I64,
    F64,
    V128,
    VOID,
    Label,
    Signature,
    Callable,
    Func,
    Template,
    Module,
    op
};
