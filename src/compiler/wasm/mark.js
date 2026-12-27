// @ts-check

const {I32, VOID, Label, Func, Module, op} = require('./encoder');
const L = require('./layout');

/**
 * @fileoverview Finds all strings in a part of the memory, for garbage collection. This is WebAssembly because projects
 * can have lists with millions of items.
 */

/** Look at this many values at once. */
const GROUP = 8;

/** (start, end, address of marks, number of handles). For each string between start and end, writes 1 to marks. */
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

module.exports = createMarker;
