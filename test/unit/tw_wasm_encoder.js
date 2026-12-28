const {test} = require('node:test');
const assert = require('node:assert');
const {I32, F64, VOID, Label, Func, Module, op} = require('../../src/compiler/wasm/encoder');
const wasm = require('../../src/compiler/wasm');
const {disassemble} = require('../fixtures/wasm-disassemble');

/**
 * @param {number[]} params
 * @param {number[]} results
 * @param {(func: any) => any} makeCode
 * @param {Record<string, any>} [imports] Functions that take and return one f64
 * @returns {Function}
 */
const compile = (params, results, makeCode, imports = {}) => {
    const module = new Module();
    const callables = {};
    for (const name of Object.keys(imports)) callables[name] = module.import('js', name, [F64], [F64]);
    const func = module.add(new Func('func', params, results));
    func.exported = true;
    func.code = makeCode(func, callables);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(module.encode(true)), {
        env: {memory: new WebAssembly.Memory({initial: 1})},
        js: imports
    });
    return instance.exports.func;
};

test('integers', () => {
    const values = [0, 1, -1, 63, 64, -64, -65, 127, 128, 8191, 8192, -8192, -8193, 2 ** 20, (2 ** 31) - 1, -(2 ** 31)];
    for (const value of values) {
        assert.strictEqual(compile([], [I32], () => op.i32(value))(), value);
        assert.strictEqual(compile([], [I32], () => [op.i64(BigInt(value)), op.i32wrap])(), value);
    }
    // Unsigned ones are the same as signed ones with the same bits
    assert.strictEqual(compile([], [I32], () => op.i32(0xfffc0000))(), 0xfffc0000 | 0);
    const upper = compile([], [I32], () => [op.i64(0xfffc0000n << 32n), op.i64(32n), op.i64shru, op.i32wrap]);
    assert.strictEqual(upper(), 0xfffc0000 | 0);
});

test('floats', () => {
    for (const value of [0, -0, 1.5, 1e300, 5e-324, Infinity, -Infinity, NaN]) {
        assert.ok(Object.is(compile([], [F64], () => op.f64(value))(), value));
    }
    const bits = [op.f64bits(123, 0xfffc0000), op.i64reinterpret];
    assert.strictEqual(compile([], [I32], () => [bits, op.i32wrap])(), 123);
    assert.strictEqual(compile([], [I32], () => [bits, op.i64(32n), op.i64shru, op.i32wrap])(), 0xfffc0000 | 0);
});

test('memory with big offsets', () => {
    for (const offset of [0, 8, 120, 128, 16376, 16384, 65520]) {
        const func = compile([F64], [F64], () => [
            op.i32(8), op.get(0), op.f64store(offset - 8 < 0 ? 0 : offset - 8),
            op.i32(8), op.f64load(offset - 8 < 0 ? 0 : offset - 8)
        ]);
        assert.strictEqual(func(1.25), 1.25);
    }
});

test('branches go to the right label', () => {
    // if (a) goes to the outer label, otherwise to the inner one, from inside of other blocks
    const func = compile([I32], [I32], () => {
        const outer = new Label();
        const inner = new Label();
        return [
            op.block(outer, VOID,
                op.block(inner, VOID,
                    op.i32(1), op.if(VOID, [
                        op.block(new Label(), VOID, op.get(0), op.brIf(outer), op.br(inner))
                    ], [op.br(outer)])
                ),
                op.i32(2), op.return
            ),
            op.i32(1)
        ];
    });
    assert.strictEqual(func(1), 1);
    assert.strictEqual(func(0), 2);
    assert.throws(() => compile([], [], () => [op.br(new Label())]), /not around it/);
});

test('loops and local variables of different types', () => {
    const sum = compile([I32], [F64], func => {
        const result = func.local(F64);
        const i = func.local(I32);
        const unused = [func.local(F64), func.local(F64), func.local(I32)];
        assert.deepStrictEqual([result, i, ...unused], [1, 2, 3, 4, 5]);
        const loop = new Label();
        const end = new Label();
        return [
            op.block(end, VOID, op.loop(loop, VOID,
                op.get(i), op.get(0), op.i32ges, op.brIf(end),
                op.get(i), op.i32(1), op.i32add, op.tee(i), op.f64converts, op.get(result), op.f64add, op.set(result),
                op.br(loop)
            )),
            op.get(result)
        ];
    });
    assert.strictEqual(sum(100), 5050);
});

test('calls of imported functions', () => {
    const func = compile([F64], [F64], (_, {double, negate}) => [
        op.get(0), op.call(double), op.call(negate)
    ], {double: i => i * 2, negate: i => -i});
    assert.strictEqual(func(4), -8);
});

test('functions with much code', () => {
    // Sizes need several bytes
    const func = compile([F64], [F64], () => [
        op.get(0), new Array(20000).fill([op.f64(1), op.f64add])
    ]);
    assert.strictEqual(func(0.5), 20000.5);
    const manyLocals = compile([], [I32], f => {
        for (let i = 0; i < 300; i++) f.local(i % 2 ? I32 : F64);
        return [op.i32(7), op.set(299), op.get(299)];
    });
    assert.strictEqual(manyLocals(), 7);
});

test('names that are not ASCII', () => {
    const module = new Module();
    const func = module.add(new Func('blöck 日本', [], []));
    func.exported = true;
    const instance = new WebAssembly.Instance(new WebAssembly.Module(module.encode(true)), {
        env: {memory: new WebAssembly.Memory({initial: 1})}
    });
    assert.deepStrictEqual(Object.keys(instance.exports), ['blöck 日本']);
});

test('isSupported', () => {
    assert.strictEqual(wasm.isSupported(), true);
});

test('disassembler', () => {
    const module = new Module();
    const callee = module.import('js', 'callee', [F64], [F64]);
    const func = module.add(new Func('func name', [I32], []));
    func.local(I32);
    func.local(F64);
    func.local(F64);
    const loop = new Label();
    func.code = op.loop(loop, VOID,
        op.get(0), op.i32load(12), op.if(VOID, [
            op.i32(0), op.f64(-0), op.call(callee), op.f64store(300)
        ], [
            op.i64(-5n), op.i64reinterpret, op.i32truncs, op.f64x2abs, op.v128load(16), op.br(loop)
        ])
    );
    assert.deepStrictEqual(disassemble(module.encode(true)), [{name: 'func name', text: [
        'func name: 49 bytes, local variables after the parameters: 1 i32, 2 f64',
        '  loop',
        '    get(0) i32load(12) if',
        '      i32(0) f64(-0) call(js.callee) f64store(300)',
        '    else',
        '      i64(-5) i64reinterpret i32truncs f64x2abs v128load(16) br(1)',
        '    end',
        '  end',
        'end'
    ].join('\n')}]);
});

test('disassembler knows all instructions', () => {
    for (const [name, value] of Object.entries(op)) {
        const isMemory = /load|store/.test(name);
        if (!isMemory && !Array.isArray(value)) continue;
        const module = new Module();
        module.add(new Func('func', [], [])).code = isMemory ? value(1000) : value;
        const [{text}] = disassemble(module.encode(true));
        assert.strictEqual(text.split('\n')[1].trim(), isMemory ? `${name}(1000)` : name);
    }
});
