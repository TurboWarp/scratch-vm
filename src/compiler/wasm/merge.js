// @ts-check

const {StackOpcode, InputOpcode, InputType} = require('../enums');
const {IntermediateInput, IntermediateStack, IntermediateStackBlock} = require('../intermediate');
const {variableKey} = require('./analysis');

/**
 * @fileoverview Make one calculation from blocks that set a variable and then only change that number again. That needs
 * less checks for values that are not numbers, and the variable is only stored once.
 */

/** Blocks whose result is NaN if one of their inputs is NaN */
const ARITHMETIC = new Set([
    InputOpcode.OP_ADD, InputOpcode.OP_SUBTRACT, InputOpcode.OP_MULTIPLY, InputOpcode.OP_DIVIDE, InputOpcode.OP_MOD,
    InputOpcode.OP_ABS, InputOpcode.OP_FLOOR, InputOpcode.OP_CEILING, InputOpcode.OP_SQRT, InputOpcode.OP_ROUND,
    InputOpcode.OP_SIN, InputOpcode.OP_COS
]);

/** Other blocks that can run in any order */
const SIMPLE = new Set([
    InputOpcode.CONSTANT, InputOpcode.VAR_GET, InputOpcode.PROCEDURE_ARGUMENT, InputOpcode.CAST_NUMBER,
    InputOpcode.LIST_GET, InputOpcode.LIST_LENGTH, InputOpcode.OP_TAN, InputOpcode.OP_ASIN, InputOpcode.OP_ACOS,
    InputOpcode.OP_ATAN, InputOpcode.OP_LOG_E, InputOpcode.OP_LOG_10, InputOpcode.OP_POW_E, InputOpcode.OP_POW_10,
    InputOpcode.SENSING_MOUSE_X, InputOpcode.SENSING_MOUSE_Y
]);

/** Blocks in one calculation */
const MAX_SIZE = 60;

const NAMES = ['value', 'target', 'left', 'right', 'index'];

/**
 * @param {IntermediateInput} input
 * @returns {number} Number of blocks, or Infinity if this could do more than calculate a number
 */
const sizeOf = ({opcode, inputs}) => {
    if (!ARITHMETIC.has(opcode) && !SIMPLE.has(opcode)) return Infinity;
    // Could be "random"
    if (
        opcode === InputOpcode.LIST_GET &&
        !inputs.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)
    ) return Infinity;
    let result = 1;
    for (const name of NAMES) if (inputs[name] instanceof IntermediateInput) result += sizeOf(inputs[name]);
    return result;
};

/**
 * @param {IntermediateInput} input
 * @param {string} key
 * @returns {number} How many times it uses the variable
 */
const countUses = ({opcode, inputs}, key) => {
    if (opcode === InputOpcode.VAR_GET) return variableKey(inputs.variable) === key ? 1 : 0;
    let result = 0;
    for (const name of NAMES) if (inputs[name] instanceof IntermediateInput) result += countUses(inputs[name], key);
    return result;
};

/**
 * @param {IntermediateInput} input
 * @param {string} key
 * @param {IntermediateInput} value
 * @returns {IntermediateInput|null} The same with a value instead of the variable, null if it isn't used as a number
 */
const replaceVariable = (input, key, value) => {
    const {opcode, inputs} = input;
    if (opcode === InputOpcode.VAR_GET) return value.toType(InputType.NUMBER);
    if (opcode !== InputOpcode.CAST_NUMBER && !ARITHMETIC.has(opcode)) return null;
    const name = /** @type {string} */ (NAMES.find(i => (
        inputs[i] instanceof IntermediateInput && countUses(inputs[i], key) > 0
    )));
    const replaced = replaceVariable(inputs[name], key, value);
    if (!replaced) return null;
    if (opcode === InputOpcode.CAST_NUMBER) return replaced.toType(InputType.NUMBER);
    return new IntermediateInput(opcode, input.type, {...inputs, [name]: replaced});
};

/**
 * @param {any} first IntermediateStackBlock
 * @param {any} second The next one
 * @returns {any|null} Another block that does the same as both
 */
const merge = (first, second) => {
    if (first.opcode !== StackOpcode.VAR_SET || second.opcode !== StackOpcode.VAR_SET) return null;
    const {variable, value} = first.inputs;
    const next = second.inputs.value;
    const key = variableKey(variable);
    if (variable.isCloud || variableKey(second.inputs.variable) !== key) return null;
    // "set x to x" doesn't make it a number.
    if (next.opcode === InputOpcode.VAR_GET) return null;
    if (sizeOf(value) + sizeOf(next) > MAX_SIZE || countUses(next, key) !== 1) return null;
    const merged = replaceVariable(next, key, value);
    return merged && new IntermediateStackBlock(StackOpcode.VAR_SET, {variable, value: merged});
};

/** @param {any} stack IntermediateStack. All stacks inside of it are changed too. */
const mergeAssignments = stack => {
    /** @type {any[]} */
    const result = [];
    for (const block of stack.blocks) {
        for (const input of Object.values(block.inputs)) {
            if (input instanceof IntermediateStack) mergeAssignments(input);
        }
        const last = result[result.length - 1];
        const merged = last && merge(last, block);
        if (merged) result[result.length - 1] = merged;
        else result.push(block);
    }
    if (result.length !== stack.blocks.length) stack.blocks = result;
};

module.exports = {
    ARITHMETIC,
    mergeAssignments
};
