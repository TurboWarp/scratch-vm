// @ts-check

const {StackOpcode, InputOpcode, InputType} = require('../enums');
const {IntermediateInput, IntermediateStack, IntermediateStackBlock} = require('../intermediate');
const {variableKey} = require('./analysis');
const {
    ANYTHING, ANY_NUMBER, REAL_NUMBER, COUNTER, POSITIVE_COUNTER, COUNTER_LIMIT, MAX_STEP, isWhole, isInRange, either, factOf
} = require('./facts');

/**
 * @fileoverview Guess what variables contain while a loop runs. Generated code checks everything that is not certain,
 * and runs another version of the function if a guess was wrong. See FunctionGenerator.settle() in wasmgen.
 */

/** @typedef {import('./facts').Fact} Fact */

/**
 * What some code does with variables, not including the custom blocks that it calls. Uses of arguments have keys like
 * 'argument:0'.
 */
class Usage {
    constructor () {
        /** @type {Array<{key: string, value: any}>} value is an IntermediateInput, or null for some whole number */
        this.assignments = [];
        /** @type {Array<{variant: string, args: any[]}>} */
        this.calls = [];
        /** @type {Set<string>} Variables that are used as an index or to calculate one */
        this.indexes = new Set();
        /** @type {Set<string>} Variables that have to be converted to numbers */
        this.numbers = new Set();
        /** @type {Set<string>} Variables whose letters or length are used */
        this.texts = new Set();
    }

    /** @param {Usage} other */
    add (other) {
        if (other === UNUSED) return;
        for (const i of other.assignments) this.assignments.push(i);
        for (const i of other.calls) this.calls.push(i);
        for (const i of other.indexes) this.indexes.add(i);
        for (const i of other.numbers) this.numbers.add(i);
        for (const i of other.texts) this.texts.add(i);
    }

    isEmpty () {
        return (
            this.assignments.length === 0 && this.calls.length === 0 && this.indexes.size === 0 &&
            this.numbers.size === 0 && this.texts.size === 0
        );
    }
}

/** For the many blocks that do nothing with variables. Never changes. */
const UNUSED = new Usage();

/**
 * @param {any} input
 * @returns {string|null}
 */
const keyOf = input => {
    if (input.opcode === InputOpcode.VAR_GET) return variableKey(input.inputs.variable);
    if (input.opcode === InputOpcode.PROCEDURE_ARGUMENT) return `argument:${input.inputs.index}`;
    return null;
};

/** @param {any} input */
const withoutStringCast = input => (input.opcode === InputOpcode.CAST_STRING ? input.inputs.target : input);

/**
 * @param {any} input Used as an index
 * @param {Set<string>} into
 */
const addIndexes = (input, into) => {
    const key = keyOf(input);
    if (key) into.add(key);
    switch (input.opcode) {
    case InputOpcode.CAST_NUMBER:
    case InputOpcode.CAST_NUMBER_INDEX:
        addIndexes(input.inputs.target, into);
        break;
    case InputOpcode.OP_ADD:
    case InputOpcode.OP_SUBTRACT:
    case InputOpcode.OP_MULTIPLY:
        addIndexes(input.inputs.left, into);
        addIndexes(input.inputs.right, into);
        break;
    }
};

/** Blocks whose result usually is not a whole number */
const FRACTIONS = new Set([
    InputOpcode.OP_DIVIDE, InputOpcode.OP_SQRT, InputOpcode.OP_SIN, InputOpcode.OP_COS, InputOpcode.OP_TAN
]);

/**
 * @param {any} input
 * @returns {boolean} false if it is unlikely that the value is a whole number
 */
const canBeWhole = input => {
    const {opcode, inputs} = input;
    switch (opcode) {
    case InputOpcode.CONSTANT:
        return Number.isInteger(inputs.value);
    case InputOpcode.CAST_NUMBER:
        return canBeWhole(inputs.target);
    case InputOpcode.OP_ADD:
    case InputOpcode.OP_SUBTRACT:
    case InputOpcode.OP_MULTIPLY:
        return canBeWhole(inputs.left) && canBeWhole(inputs.right);
    }
    return !FRACTIONS.has(opcode);
};

/**
 * @param {string} key Key of a variable
 * @param {any} value IntermediateInput that the variable is set to
 * @returns {boolean} true if this is the same text as before with something added to its end
 */
const isAppending = (key, value) => {
    if (value.opcode !== InputOpcode.OP_JOIN) return false;
    let first = value;
    while (first.opcode === InputOpcode.OP_JOIN || first.opcode === InputOpcode.CAST_STRING) {
        first = first.opcode === InputOpcode.OP_JOIN ? first.inputs.left : first.inputs.target;
    }
    return first.opcode === InputOpcode.VAR_GET && variableKey(first.inputs.variable) === key;
};

/** What Store.getWrongGuesses() can contain: it often is something else than a whole number that isn't too large */
const WRONG_ALWAYS = 'always';
/** It often is negative */
const WRONG_SIGN = 'sign';

class LoopAnalysis {
    /** @param {Record<string, any>} procedures IntermediateScripts by variant */
    constructor (procedures) {
        this.procedures = procedures;
        /** @type {Map<any, Usage>} */
        this.usages = new Map();
        /** @type {Set<string>|null} */
        this.assigned = null;
        /** @type {Map<string, number>|null} How often each custom block is used in the others */
        this.callCounts = null;
    }

    /**
     * @param {string} variant
     * @returns {boolean} true if custom blocks use this custom block in exactly one place
     */
    isCalledOnce (variant) {
        if (this.callCounts === null) {
            this.callCounts = new Map();
            for (const {stack} of Object.values(this.procedures)) {
                if (!stack) continue;
                for (const call of this.usageOf(stack).calls) {
                    this.callCounts.set(call.variant, (this.callCounts.get(call.variant) || 0) + 1);
                }
            }
        }
        return this.callCounts.get(variant) === 1;
    }

    /**
     * @param {string} key
     * @param {any[]} scripts All scripts in the module
     * @returns {boolean} true if one of them sets this variable
     */
    isAssigned (key, scripts) {
        if (this.assigned === null) {
            this.assigned = new Set();
            for (const {stack} of scripts) {
                if (stack) for (const assignment of this.usageOf(stack).assignments) this.assigned.add(assignment.key);
            }
        }
        return this.assigned.has(key);
    }

    /**
     * @param {any} script
     * @param {(variant: string) => boolean} canInline false if a custom block will not become a part of the same function
     * @returns {Set<string>} Keys of variables that the script adds text to, including custom blocks that might be written
     * into its function
     */
    findAppended (script, canInline) {
        const result = new Set();
        const visited = new Set();
        const visit = stack => {
            if (!stack) return;
            const {assignments, calls} = this.usageOf(stack);
            for (const {key, value} of assignments) if (value && isAppending(key, value)) result.add(key);
            for (const {variant} of calls) {
                if (visited.has(variant)) continue;
                visited.add(variant);
                if (canInline(variant)) visit(this.procedures[variant].stack);
            }
        };
        visit(script.stack);
        return result;
    }

    /**
     * @param {any} node IntermediateStack, IntermediateStackBlock, or IntermediateInput
     * @returns {Usage}
     */
    usageOf (node) {
        if (node.opcode === InputOpcode.CONSTANT || node.opcode === InputOpcode.VAR_GET) return UNUSED;
        const cached = this.usages.get(node);
        if (cached) return cached;
        let result = new Usage();
        this.addUsageOf(node, result);
        if (result.isEmpty()) result = UNUSED;
        this.usages.set(node, result);
        return result;
    }

    /**
     * @param {any} node
     * @param {Usage} result
     */
    addUsageOf (node, result) {
        if (node instanceof IntermediateStack) {
            for (const block of node.blocks) result.add(this.usageOf(block));
            return;
        }

        const visit = value => {
            if (
                value instanceof IntermediateInput ||
                value instanceof IntermediateStack ||
                value instanceof IntermediateStackBlock
            ) {
                result.add(this.usageOf(value));
            }
        };
        const {inputs, opcode} = node;
        for (const key in inputs) visit(inputs[key]);
        for (const key of ['arguments', 'inputs']) {
            if (inputs[key] && typeof inputs[key] === 'object') {
                for (const name in inputs[key]) visit(inputs[key][name]);
            }
        }

        switch (opcode) {
        case InputOpcode.CAST_NUMBER_INDEX:
            addIndexes(inputs.target, result.indexes);
            break;
        case InputOpcode.CAST_NUMBER: {
            const key = keyOf(inputs.target);
            if (key) result.numbers.add(key);
            break;
        }
        case InputOpcode.OP_LETTER_OF:
        case InputOpcode.OP_CONTAINS:
        case InputOpcode.OP_LENGTH: {
            const key = keyOf(withoutStringCast(inputs.string));
            if (key) result.texts.add(key);
            break;
        }
        case InputOpcode.LIST_GET:
        case StackOpcode.LIST_REPLACE:
            addIndexes(inputs.index, result.indexes);
            break;
        case StackOpcode.VAR_SET:
            result.assignments.push({key: variableKey(inputs.variable), value: inputs.value});
            break;
        case StackOpcode.CONTROL_FOR:
            result.assignments.push({key: variableKey(inputs.variable), value: null});
            break;
        case StackOpcode.PROCEDURE_CALL:
            // InputOpcode.PROCEDURE_CALL is the same
            result.calls.push({variant: inputs.variant, args: inputs.arguments});
            break;
        }
    }

    /**
     * @param {any} script IntermediateScript of a custom block
     * @param {any[]} scripts All scripts that could use it
     * @param {Set<string>} inlined Custom blocks that are written into it
     * @param {Map<string, string>} wrong From Store.getWrongGuesses()
     * @returns {number[]} Indexes of arguments that probably are whole numbers and used as indexes of lists
     */
    guessArguments (script, scripts, inlined, wrong) {
        const {indexes} = this.collect([script.stack], inlined)[0].usage;
        const result = [];
        for (let i = 0; i < script.arguments.length; i++) {
            if (indexes.has(`argument:${i}`) && !wrong.has(`argument:${i}`)) result.push(i);
        }
        if (result.length === 0) return result;
        const calls = scripts.filter(i => i.stack).flatMap(i => this.usageOf(i.stack).calls)
            .filter(i => i.variant === script.procedureVariant);
        return result.filter(i => calls.every(({args}) => i < args.length && canBeWhole(args[i])));
    }

    /**
     * Same as usageOf() for code and all custom blocks that are written into the same function.
     * @param {any[]} nodes
     * @param {Set<string>} inlined Variants of these custom blocks
     * @returns {Array<{variant: string|null, usage: Usage}>}
     */
    collect (nodes, inlined) {
        const own = new Usage();
        for (const node of nodes) own.add(this.usageOf(node));
        const parts = [{variant: /** @type {string|null} */ (null), usage: own}];
        for (const variant of inlined) {
            const usage = new Usage();
            usage.add(this.usageOf(this.procedures[variant].stack));
            parts.push({variant, usage});
        }
        // Variables are used in the same way as the arguments that they are passed for.
        const byVariant = new Map(parts.map(i => [i.variant, i.usage]));
        for (let changed = true; changed;) {
            changed = false;
            for (const {usage} of parts) {
                for (const {variant, args} of usage.calls) {
                    const callee = byVariant.get(variant);
                    if (!callee) continue;
                    args.forEach((arg, i) => {
                        const key = keyOf(arg);
                        if (!key || !callee.indexes.has(`argument:${i}`) || usage.indexes.has(key)) return;
                        usage.indexes.add(key);
                        changed = true;
                    });
                }
            }
        }
        return parts;
    }

    /**
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @returns {Set<string>} Variables and arguments that are used as an index
     */
    indexesIn (nodes, inlined) {
        const result = new Set();
        for (const {variant, usage} of this.collect(nodes, inlined)) {
            for (const key of usage.indexes) if (variant === null || !key.startsWith('argument:')) result.add(key);
        }
        return result;
    }

    /**
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @returns {Set<string>} Variables and arguments that are converted to numbers
     */
    numbersIn (nodes, inlined) {
        const result = new Set();
        for (const {variant, usage} of this.collect(nodes, inlined)) {
            for (const key of usage.numbers) if (variant === null || !key.startsWith('argument:')) result.add(key);
        }
        return result;
    }

    /**
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @returns {Set<string>} Variables and arguments whose letters or length are used
     */
    textsIn (nodes, inlined) {
        const result = new Set();
        for (const {variant, usage} of this.collect(nodes, inlined)) {
            for (const key of usage.texts) if (variant === null || !key.startsWith('argument:')) result.add(key);
        }
        return result;
    }

    /**
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @param {Iterable<string>} keys Variables that are in local variables during the loop
     * @param {Map<string, Fact>} known What is certain when the loop starts
     * @param {Array<Fact|undefined>} args Facts about the arguments of the custom block with the loop
     * @param {(key: string) => boolean} canBeNumber false for variables that probably contain text
     * @param {Map<string, string>} wrong From Store.getWrongGuesses()
     * @returns {{facts: Map<string, Fact>, whole: Set<string>}} Facts for the start of each iteration, and variables
     * that should be integers
     */
    guess (nodes, inlined, keys, known, args, canBeNumber, wrong) {
        const parts = this.collect(nodes, inlined);
        const indexes = new Set();
        const assigned = new Set();
        for (const {usage} of parts) {
            for (const key of usage.indexes) indexes.add(key);
            for (const {key} of usage.assignments) assigned.add(key);
        }

        /** @type {Map<string, Fact>} */
        const facts = new Map();
        const whole = new Set();
        for (const key of keys) {
            const fact = known.get(key) || ANYTHING;
            if (isWhole(fact) && !assigned.has(key)) {
                facts.set(key, fact);
                if (indexes.has(key)) whole.add(key);
            } else if (
                isWhole(fact) ||
                // If something was calculated that is not certain to be a whole number, it often isn't one.
                (indexes.has(key) && wrong.get(key) !== WRONG_ALWAYS && (fact.type === ANYTHING.type ? canBeNumber(key) : (
                    (fact.type & COUNTER.type) !== 0 && (fact.type & InputType.NUMBER_FRACT) === 0
                )))
            ) {
                // Negative indexes don't exist
                const isPositive = isWhole(fact) ? fact.low >= 0 : !wrong.has(key);
                facts.set(key, isPositive ? POSITIVE_COUNTER : COUNTER);
                whole.add(key);
            } else if ((fact.type & ~ANY_NUMBER.type) === 0) {
                facts.set(key, assigned.has(key) ? ((fact.type & ~REAL_NUMBER.type) ? ANY_NUMBER : REAL_NUMBER) : fact);
            }
        }

        // Take back what the assignments in the loop contradict. If something was missed, a check fails later.
        /** @type {Map<string|null, Array<Fact|undefined>>} */
        const argumentFacts = new Map([[null, args]]);
        for (let changed = true; changed;) {
            changed = false;
            for (const {variant, usage} of parts) {
                const environment = {variables: facts, arguments: argumentFacts.get(variant) || []};
                for (const call of usage.calls) {
                    if (!inlined.has(call.variant)) continue;
                    let into = argumentFacts.get(call.variant);
                    if (!into) {
                        into = [];
                        argumentFacts.set(call.variant, into);
                        changed = true;
                    }
                    for (let i = 0; i < call.args.length; i++) {
                        const old = into[i];
                        let fact = factOf(call.args[i], environment);
                        if (old) {
                            fact = either(old, fact);
                            if (isWhole(old) && (fact.low !== old.low || fact.high !== old.high)) {
                                // Whole numbers could change a few times in each round, so don't be too exact.
                                fact = isWhole(fact) && fact.low >= -COUNTER_LIMIT * 2 && fact.high <= COUNTER_LIMIT * 2 ?
                                    {type: COUNTER.type, low: -COUNTER_LIMIT * 2, high: COUNTER_LIMIT * 2} :
                                    either(fact, REAL_NUMBER);
                            }
                            if (fact.type === old.type && Object.is(fact.low, old.low)) continue;
                        }
                        into[i] = fact;
                        changed = true;
                    }
                }
                for (const {key, value} of usage.assignments) {
                    const guess = facts.get(key);
                    if (!guess) continue;
                    const fact = value ? factOf(value, environment) : REAL_NUMBER;
                    if (isWhole(guess)) {
                        if (isInRange(fact, guess, MAX_STEP)) continue;
                        if (guess !== COUNTER && isInRange(fact, COUNTER, MAX_STEP)) {
                            facts.set(key, COUNTER);
                            changed = true;
                            continue;
                        }
                        whole.delete(key);
                    }
                    const all = guess.type | fact.type;
                    if ((all & ~ANY_NUMBER.type) !== 0) {
                        facts.delete(key);
                        changed = true;
                    } else {
                        const next = (all & ~REAL_NUMBER.type) === 0 ? REAL_NUMBER : ANY_NUMBER;
                        if (next !== guess) {
                            facts.set(key, next);
                            changed = true;
                        }
                    }
                }
            }
        }
        return {facts, whole};
    }
}

module.exports = {
    LoopAnalysis,
    isAppending,
    WRONG_ALWAYS,
    WRONG_SIGN,
    withoutStringCast
};
