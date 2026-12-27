const {test} = require('node:test');
const assert = require('node:assert');
const {InputOpcode, InputType} = require('../../src/compiler/enums');
const {IntermediateInput} = require('../../src/compiler/intermediate');
const {LoopAnalysis} = require('../../src/compiler/wasm/loops');
const {factOf, wholeFact, typeFact, isWhole, either, implies} = require('../../src/compiler/wasm/facts');

const TYPES = {
    [InputOpcode.OP_ADD]: InputType.NUMBER_OR_NAN,
    [InputOpcode.OP_SUBTRACT]: InputType.NUMBER_OR_NAN,
    [InputOpcode.OP_MULTIPLY]: InputType.NUMBER_OR_NAN,
    [InputOpcode.OP_DIVIDE]: InputType.NUMBER_OR_NAN,
    [InputOpcode.OP_MOD]: InputType.NUMBER_OR_NAN,
    [InputOpcode.OP_ABS]: InputType.NUMBER_POS | InputType.NUMBER_ZERO,
    [InputOpcode.OP_FLOOR]: InputType.NUMBER_INT | InputType.NUMBER_INF,
    [InputOpcode.OP_CEILING]: InputType.NUMBER_INT | InputType.NUMBER_INF,
    [InputOpcode.OP_ROUND]: InputType.NUMBER_INT | InputType.NUMBER_INF
};

const mod = (n, modulus) => {
    let result = n % modulus;
    if (result / modulus < 0) result += modulus;
    return result;
};

const CALCULATE = {
    [InputOpcode.OP_ADD]: (a, b) => a + b,
    [InputOpcode.OP_SUBTRACT]: (a, b) => a - b,
    [InputOpcode.OP_MULTIPLY]: (a, b) => a * b,
    [InputOpcode.OP_DIVIDE]: (a, b) => a / b,
    [InputOpcode.OP_MOD]: mod,
    [InputOpcode.OP_ABS]: Math.abs,
    [InputOpcode.OP_FLOOR]: Math.floor,
    [InputOpcode.OP_CEILING]: Math.ceil,
    [InputOpcode.OP_ROUND]: Math.round
};
const UNARY = [InputOpcode.OP_ABS, InputOpcode.OP_FLOOR, InputOpcode.OP_CEILING, InputOpcode.OP_ROUND];

const check = (fact, value, description) => {
    if (isWhole(fact)) {
        assert.ok(Number.isInteger(value) && !Object.is(value, -0), `${description} is ${value}`);
        assert.ok(value >= fact.low && value <= fact.high, `${description} is ${value}`);
    }
    assert.ok(IntermediateInput.getNumberInputType(value) & fact.type, `${description} is ${value}`);
};

test('facts are true for all possible values', () => {
    let seed = 1;
    const random = n => {
        seed = (seed * 16807) % 2147483647;
        return seed % n;
    };
    const RANGES = [[0, 0], [1, 1], [0, 3], [-3, 0], [-2, 5], [1, 7], [-9, -4], [2, 2], [-1, -1]];
    const variables = new Map();
    const inputs = [];
    RANGES.forEach(([low, high], id) => {
        variables.set(`stage:${id}`, wholeFact(low, high));
        inputs.push([
            new IntermediateInput(InputOpcode.VAR_GET, InputType.ANY, {variable: {scope: 'stage', id}}),
            low, high
        ]);
    });
    const make = depth => {
        if (depth === 0) {
            const [input, low, high] = inputs[random(inputs.length)];
            return {input, sample: () => low + random(high - low + 1)};
        }
        const opcodes = Object.keys(CALCULATE);
        const opcode = opcodes[random(opcodes.length)];
        const calculate = CALCULATE[opcode];
        const cast = input => new IntermediateInput(InputOpcode.CAST_NUMBER, InputType.NUMBER, {target: input});
        const toNumber = value => (Number.isNaN(value) ? 0 : value);
        const left = make(depth - 1);
        if (UNARY.includes(opcode)) {
            return {
                input: new IntermediateInput(opcode, TYPES[opcode], {value: cast(left.input)}),
                sample: () => calculate(toNumber(left.sample()))
            };
        }
        const right = make(depth - 1);
        return {
            input: new IntermediateInput(opcode, TYPES[opcode], {left: cast(left.input), right: cast(right.input)}),
            sample: () => calculate(toNumber(left.sample()), toNumber(right.sample()))
        };
    };
    let whole = 0;
    for (let i = 0; i < 3000; i++) {
        const {input, sample} = make(1 + random(3));
        const fact = factOf(input, {variables, arguments: []});
        if (isWhole(fact)) whole++;
        for (let j = 0; j < 30; j++) check(fact, sample(), JSON.stringify(input));
    }
    assert.ok(whole > 500);
});

test('results can be NaN if an operand can be', () => {
    const position = new IntermediateInput(InputOpcode.MOTION_Y_GET, InputType.NUMBER);
    const ten = new IntermediateInput(InputOpcode.CONSTANT, InputType.NUMBER_POS_INT, {value: 10});
    const environment = {variables: new Map(), arguments: []};
    for (const opcode of Object.keys(CALCULATE)) {
        const inputs = UNARY.includes(opcode) ? {value: position} : {left: ten, right: position};
        const input = new IntermediateInput(opcode, TYPES[opcode], inputs);
        assert.ok(factOf(input, environment).type & InputType.NUMBER_NAN, opcode);
        const sum = new IntermediateInput(InputOpcode.OP_ADD, InputType.NUMBER, {left: input, right: ten});
        assert.ok(factOf(sum, environment).type & InputType.NUMBER_NAN, opcode);
    }
});

test('finds what loops use as a number or an index', () => {
    const get = id => new IntermediateInput(InputOpcode.VAR_GET, InputType.ANY, {variable: {scope: 'stage', id}});
    const cast = target => new IntermediateInput(InputOpcode.CAST_NUMBER, InputType.NUMBER, {target});
    const argument = new IntermediateInput(InputOpcode.PROCEDURE_ARGUMENT, InputType.ANY, {index: 1});
    const sum = new IntermediateInput(InputOpcode.OP_ADD, InputType.NUMBER, {left: cast(get('a')), right: cast(argument)});
    const item = new IntermediateInput(InputOpcode.LIST_GET, InputType.ANY, {list: {scope: 'stage', id: 'l'}, index: get('b')});
    const join = new IntermediateInput(InputOpcode.OP_JOIN, InputType.STRING, {left: item, right: sum});
    const analysis = new LoopAnalysis({});
    assert.deepStrictEqual([...analysis.numbersIn([join], new Set())].sort(), ['argument:1', 'stage:a']);
    assert.deepStrictEqual([...analysis.indexesIn([join], new Set())], ['stage:b']);
});

test('combining facts', () => {
    assert.deepStrictEqual(either(wholeFact(1, 2), wholeFact(-1, 0)), wholeFact(-1, 2));
    assert.ok(!isWhole(either(wholeFact(1, 2), typeFact(InputType.NUMBER))));
    assert.ok(implies(wholeFact(1, 2), wholeFact(0, 3)));
    assert.ok(!implies(wholeFact(1, 4), wholeFact(0, 3)));
    assert.ok(!implies(typeFact(InputType.NUMBER), wholeFact(0, 3)));
    assert.ok(implies(wholeFact(1, 2), typeFact(InputType.NUMBER)));
    assert.ok(!implies(typeFact(InputType.ANY), typeFact(InputType.NUMBER)));
});
