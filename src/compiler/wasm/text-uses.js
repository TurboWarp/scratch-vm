// @ts-check

/**
 * @fileoverview Finds out where a project could tell the difference between a number and its text.
 *
 * Nearly all blocks treat 5 and "5" the same, but calculating with numbers is much faster. Only a few blocks don't, for
 * example "switch costume to", which looks for a costume with the name "5" but takes the 5th one for a number. So text is
 * only kept in variables, lists and arguments whose value could get to one of these blocks. Everywhere else, text that is
 * exactly what a number looks like can be replaced with that number.
 *
 * Variables are identified by their name, because "variable of sprite" blocks and broken projects do that too.
 */

const Variable = require('../../engine/variable');

/** Inputs of blocks that treat numbers and their text differently */
const SENSITIVE_INPUTS = new Map([
    ['looks_switchcostumeto', 'COSTUME'],
    ['looks_switchbackdropto', 'BACKDROP'],
    ['looks_switchbackdroptoandwait', 'BACKDROP'],
    ['sound_play', 'SOUND_MENU'],
    ['sound_playuntildone', 'SOUND_MENU'],
    // Numbers are codes of keys
    ['sensing_keypressed', 'KEY_OPTION'],
    // Numbers are rounded
    ['looks_say', 'MESSAGE'],
    ['looks_sayforsecs', 'MESSAGE'],
    ['looks_think', 'MESSAGE'],
    ['looks_thinkforsecs', 'MESSAGE'],
    ['sensing_askandwait', 'QUESTION']
]);

/** Blocks from extensions could do anything with their inputs, except for these. */
const KNOWN_BLOCKS = /^(argument|control|data|event|looks|math|motion|operator|pen|procedures|sensing|sound)_|^(text|note|colour_picker|matrix)$/;

const ANY_INPUT = '*';

/** @param {string} name */
const variableUse = name => `variable:${name}`;
/** @param {string} name */
const listUse = name => `list:${name}`;
/** @param {string} name */
const argumentUse = name => `argument:${name}`;
const RETURN_VALUE = 'return';

/** What the blocks of a sprite do with values */
class Flow {
    constructor () {
        /** @type {Set<string>} Things whose value gets to a block that treats numbers and text differently */
        this.sensitive = new Set();
        /** @type {Map<string, Set<string>>} What the value of something can come from */
        this.sources = new Map();
    }
}

/**
 * @param {any} target
 * @param {any} runtime
 * @returns {Flow}
 */
const analyze = (target, runtime) => {
    const flow = new Flow();
    const container = target.blocks;
    const blocks = container._blocks;
    const stage = runtime.getTargetForStage();
    // Finding one custom block at a time would look at all blocks each time.
    container.populateProcedureCache();

    /**
     * @param {any} field
     * @returns {string} The name of the variable or list that a block uses
     */
    const nameOf = ({id, value}) => {
        // The name in the block can be an old one.
        const variable = target.variables[id] || (stage && stage.variables[id]);
        return variable ? variable.name : value;
    };

    /**
     * @param {any} input
     * @returns {string|null} The thing that it has the unchanged value of. null if it is always a new value.
     */
    const sourceOf = input => {
        const block = input && blocks[input.block];
        if (!block) return null;
        switch (block.opcode) {
        case 'data_variable':
            return variableUse(nameOf(block.fields.VARIABLE));
        case 'data_itemoflist':
            return listUse(nameOf(block.fields.LIST));
        case 'argument_reporter_string_number':
        case 'argument_reporter_boolean':
            return argumentUse(block.fields.VALUE.value);
        case 'procedures_call':
            return RETURN_VALUE;
        case 'sensing_of':
            return variableUse(block.fields.PROPERTY.value);
        }
        return null;
    };
    const addSensitive = input => {
        const source = sourceOf(input);
        if (source) flow.sensitive.add(source);
    };
    const addSource = (use, input) => {
        const source = sourceOf(input);
        if (!source || source === use) return;
        let sources = flow.sources.get(use);
        if (!sources) {
            sources = new Set();
            flow.sources.set(use, sources);
        }
        sources.add(source);
    };

    /** @type {Map<string, string>} */
    const sensitiveInputs = new Map();
    for (const id in blocks) {
        const block = blocks[id];
        const {opcode, inputs} = block;
        switch (opcode) {
        case 'data_setvariableto':
            addSource(variableUse(nameOf(block.fields.VARIABLE)), inputs.VALUE);
            continue;
        case 'data_addtolist':
        case 'data_insertatlist':
        case 'data_replaceitemoflist':
            addSource(listUse(nameOf(block.fields.LIST)), inputs.ITEM);
            continue;
        case 'procedures_return':
            addSource(RETURN_VALUE, inputs.VALUE);
            continue;
        case 'procedures_call': {
            const code = block.mutation && block.mutation.proccode;
            const parameters = runtime.getAddonBlock(code) ? null : container.getProcedureParamNamesIdsAndDefaults(code);
            if (parameters) {
                const [names, ids] = parameters;
                for (let i = 0; i < ids.length; i++) addSource(argumentUse(names[i]), inputs[ids[i]]);
            } else {
                for (const name in inputs) addSensitive(inputs[name]);
            }
            continue;
        }
        }
        // Projects have many thousand blocks, but only a few different ones.
        let sensitiveInput = sensitiveInputs.get(opcode);
        if (typeof sensitiveInput === 'undefined') {
            sensitiveInput = SENSITIVE_INPUTS.get(opcode) || (KNOWN_BLOCKS.test(opcode) ? '' : ANY_INPUT);
            sensitiveInputs.set(opcode, sensitiveInput);
        }
        if (sensitiveInput === '') continue;
        if (sensitiveInput === ANY_INPUT) {
            for (const name in inputs) addSensitive(inputs[name]);
        } else {
            addSensitive(inputs[sensitiveInput]);
        }
    }
    return flow;
};

/** @type {WeakMap<any, {flows: Flow[], uses: Set<string>}>} */
const results = new WeakMap();

/**
 * Scripts that were compiled before text began to matter somewhere replace it with numbers. They could be in any sprite.
 * @param {any} runtime
 */
const forgetCompiledScripts = runtime => {
    for (const target of runtime.targets) {
        if (!target.isOriginal) continue;
        const cache = target.blocks._cache;
        cache.compiledScripts = new Map();
        cache.compiledProcedures = new Map();
        cache.intermediateProcedures = new Map();
    }
};

/**
 * @param {any} runtime
 * @returns {Set<string>} All variables, lists and arguments that have to keep text. See variableUse() and so on.
 */
const getTextUses = runtime => {
    runtime.areTextUsesKnown = true;
    const flows = [];
    for (const target of runtime.targets) {
        if (!target.isOriginal) continue;
        const cache = target.blocks._cache;
        if (!cache.textFlow) cache.textFlow = analyze(target, runtime);
        flows.push(cache.textFlow);
    }
    const old = results.get(runtime);
    if (old && old.flows.length === flows.length && old.flows.every((flow, i) => flow === flows[i])) return old.uses;

    const uses = new Set();
    /** @type {string[]} */
    const queue = [];
    const add = use => {
        if (uses.has(use)) return;
        uses.add(use);
        queue.push(use);
    };
    for (const flow of flows) flow.sensitive.forEach(add);
    while (queue.length !== 0) {
        const use = /** @type {string} */ (queue.pop());
        for (const flow of flows) {
            const sources = flow.sources.get(use);
            if (sources) sources.forEach(add);
        }
    }
    results.set(runtime, {flows, uses});
    if (old && Array.from(uses).some(use => !old.uses.has(use))) forgetCompiledScripts(runtime);
    return uses;
};

/**
 * Turn text that is exactly how a number is written into that number.
 * @param {any} value From a variable or list
 * @returns {any}
 */
const withoutNumericText = value => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 25) return value;
    const first = value.charCodeAt(0);
    // - or 0 to 9
    if (first !== 45 && !(first >= 48 && first <= 57)) return value;
    const number = +value;
    // -Infinity can't be saved as a number. Monitors show up to 6 digits after the point for numbers but not for text.
    return Number.isFinite(number) && `${number}` === value && !/\.\d{7}|e-/.test(value) ? number : value;
};

/**
 * Values that were typed, imported or set with a slider are text even if they are numbers. Replace those.
 * @param {any} runtime
 * @param {any[]} targets Sprites that were just loaded
 */
const convertLoadedText = (runtime, targets) => {
    const uses = getTextUses(runtime);
    for (const target of targets) {
        for (const id in target.variables) {
            const variable = target.variables[id];
            const {value} = variable;
            if (Array.isArray(value)) {
                if (uses.has(listUse(variable.name))) continue;
                for (let i = 0; i < value.length; i++) {
                    if (typeof value[i] === 'string') value[i] = withoutNumericText(value[i]);
                }
            } else if (
                variable.type === Variable.SCALAR_TYPE && !variable.isCloud && !uses.has(variableUse(variable.name))
            ) {
                variable.value = withoutNumericText(value);
            }
        }
    }
};

module.exports = {
    variableUse,
    listUse,
    argumentUse,
    getTextUses,
    convertLoadedText
};
