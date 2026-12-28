// @ts-check

/**
 * @fileoverview Finds out where a project could tell the difference between a number and its text.
 *
 * Nearly all blocks treat 5 and "5" the same, but calculating with numbers is much faster. Only a few blocks don't, for
 * example "switch costume to", which looks for a costume with the name "5" but takes the 5th one for a number. "say" and
 * monitors only round fractions. So text is only kept in variables, lists and arguments whose value could get to one of
 * these. Everywhere else, text that is exactly what a number looks like can be replaced with that number.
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
    ['sensing_keypressed', 'KEY_OPTION']
]);

/** Inputs of blocks that round numbers but not text */
const ROUNDED_INPUTS = new Map([
    ['looks_say', 'MESSAGE'],
    ['looks_sayforsecs', 'MESSAGE'],
    ['looks_think', 'MESSAGE'],
    ['looks_thinkforsecs', 'MESSAGE'],
    ['sensing_askandwait', 'QUESTION']
]);

/**
 * Inputs that are converted to numbers, compared as numbers, or used as an index. For these, "1.50" is the same as 1.5. In
 * all other inputs the characters could matter.
 */
const NUMBER_INPUTS = new Set([
    'control_for_each VALUE', 'control_repeat TIMES', 'control_wait DURATION',
    'data_changevariableby VALUE', 'data_deleteoflist INDEX', 'data_insertatlist INDEX', 'data_itemoflist INDEX',
    'data_replaceitemoflist INDEX',
    // Text that is not a number is never equal to one, no matter how it is written.
    'data_itemnumoflist ITEM', 'data_listcontainsitem ITEM', 'operator_equals OPERAND1', 'operator_equals OPERAND2',
    'looks_changeeffectby CHANGE', 'looks_changesizeby CHANGE', 'looks_goforwardbackwardlayers NUM',
    'looks_seteffectto VALUE', 'looks_setsizeto SIZE',
    'motion_changexby DX', 'motion_changeyby DY', 'motion_glidesecstoxy SECS', 'motion_glidesecstoxy X',
    'motion_glidesecstoxy Y', 'motion_gotoxy X', 'motion_gotoxy Y', 'motion_movesteps STEPS',
    'motion_pointindirection DIRECTION', 'motion_setx X', 'motion_sety Y', 'motion_turnleft DEGREES',
    'motion_turnright DEGREES',
    'operator_add NUM1', 'operator_add NUM2', 'operator_divide NUM1', 'operator_divide NUM2', 'operator_letter_of LETTER',
    'operator_mathop NUM', 'operator_mod NUM1', 'operator_mod NUM2', 'operator_multiply NUM1', 'operator_multiply NUM2',
    'operator_round NUM', 'operator_subtract NUM1', 'operator_subtract NUM2',
    'pen_changePenColorParamBy VALUE', 'pen_changePenSizeBy SIZE', 'pen_setPenColorParamTo VALUE',
    'pen_setPenColorToColor COLOR', 'pen_setPenSizeTo SIZE',
    'sound_changeeffectby VALUE', 'sound_changevolumeby VOLUME', 'sound_seteffectto VALUE', 'sound_setvolumeto VOLUME'
]);

/**
 * Inputs from the list above where text that isn't a number could do something else than the number that it is converted
 * to, which usually is 0. Lists have items like "last".
 */
const COMPARED_INPUTS = /^(data_deleteoflist|data_insertatlist|data_itemoflist|data_replaceitemoflist) INDEX$|^(data_itemnumoflist|data_listcontainsitem) ITEM$|^operator_equals |^pen_setPenColorToColor /;

/** Text that is an index for a random item */
const RANDOM = /^(random|any)$/;

/** Blocks that always report a number */
const NUMBER_BLOCKS = new Set([
    'data_itemnumoflist', 'data_lengthoflist', 'math_angle', 'math_integer', 'math_number', 'math_positive_number',
    'math_whole_number', 'motion_direction', 'motion_xposition', 'motion_yposition', 'operator_add', 'operator_divide',
    'operator_length', 'operator_mathop', 'operator_mod', 'operator_multiply', 'operator_round', 'operator_subtract',
    'sensing_mousex', 'sensing_mousey', 'sensing_timer'
]);

/** Blocks from extensions could do anything with their inputs, except for these. */
const KNOWN_BLOCKS = /^(argument|control|data|event|looks|math|motion|operator|pen|procedures|sensing|sound)_|^(text|note|colour_picker|matrix)$/;

const ANY_INPUT = '*';

/** @param {string} name */
const variableUse = name => `variable:${name}`;
/** @param {string} name */
const listUse = name => `list:${name}`;
/**
 * @param {string|undefined} procedureCode
 * @param {string} name
 */
const argumentUse = (procedureCode, name) => `argument:${name} of ${procedureCode}`;
const RETURN_VALUE = 'return';

/** What the blocks of a sprite do with values */
class Flow {
    constructor () {
        /** @type {Set<string>} Things whose value gets to a block that treats numbers and text differently */
        this.sensitive = new Set();
        /** @type {Set<string>} Things whose value gets to something that rounds numbers */
        this.rounded = new Set();
        /** @type {Set<string>} Things whose characters matter, so that "1.50" can't be replaced with 1.5 */
        this.spelled = new Set();
        /** @type {Set<string>} Things that are not always converted to a number, not including those in the other sets */
        this.compared = new Set();
        /** @type {Set<string>} Things that are converted to a number or compared somewhere */
        this.calculated = new Set();
        /** @type {Set<string>} Arguments that are used for something else than calling a custom block */
        this.used = new Set();
        /** Whether the text "random" or "any" is somewhere else than directly in the index of an item */
        this.hasRandom = false;
        /** @type {Map<string, Set<string>>} What the value of something can come from */
        this.sources = new Map();
    }
}

/**
 * @param {Record<string, any>} blocks
 * @returns {Map<string, string|undefined>} For each block that reports an argument, the code of the custom block that it is in.
 *   Blocks that aren't here never run.
 */
const findArguments = blocks => {
    const procedureCodes = new Map();
    for (const definitionId in blocks) {
        const definition = blocks[definitionId];
        if (definition.opcode !== 'procedures_definition') continue;
        const prototype = definition.inputs.custom_block && blocks[definition.inputs.custom_block.block];
        const code = prototype && prototype.mutation && prototype.mutation.proccode;
        const queue = [definition.next];
        while (queue.length !== 0) {
            const id = queue.pop();
            const block = blocks[id];
            if (!block || procedureCodes.has(id)) continue;
            if (block.opcode.startsWith('argument_reporter')) procedureCodes.set(id, code);
            if (block.next) queue.push(block.next);
            for (const name in block.inputs) queue.push(block.inputs[name].block);
        }
    }
    return procedureCodes;
};

/**
 * @param {Record<string, any>} blocks
 * @param {any} input
 * @returns {number} The number that is written in the block, or NaN
 */
const constantOf = (blocks, input) => {
    const block = input && blocks[input.block];
    if (!block || block.opcode !== 'text') return NaN;
    const {value} = block.fields.TEXT;
    return `${value}`.trim() === '' ? NaN : +value;
};

/**
 * @param {Record<string, any>} blocks
 * @param {any} input
 * @returns {boolean} true if it certainly is a number, or text that is one
 */
const isNumber = (blocks, input) => {
    const block = input && blocks[input.block];
    return !!block && (NUMBER_BLOCKS.has(block.opcode) || !Number.isNaN(constantOf(blocks, input)));
};

/**
 * @param {Record<string, any>} blocks
 * @param {any} block
 * @returns {boolean} true if an input is text like "random", except for the index of an item
 */
const hasRandomText = (blocks, {opcode, inputs}) => {
    for (const name in inputs) {
        if (name === 'INDEX' && opcode.startsWith('data_')) continue;
        const text = blocks[inputs[name].block];
        if (text && text.opcode === 'text' && RANDOM.test(text.fields.TEXT.value)) return true;
    }
    return false;
};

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

    const procedureCodes = findArguments(blocks);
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
            return argumentUse(procedureCodes.get(input.block), block.fields.VALUE.value);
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
    const addUsed = inputs => {
        for (const name in inputs) {
            const source = sourceOf(inputs[name]);
            if (source && source.startsWith('argument:')) flow.used.add(source);
        }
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

    /** Find inputs whose characters matter. */
    const addSpelled = ({opcode, inputs}) => {
        for (const name in inputs) {
            const source = sourceOf(inputs[name]);
            if (!source) continue;
            const other = inputs[name === 'OPERAND1' ? 'OPERAND2' : 'OPERAND1'];
            const place = `${opcode} ${name}`;
            const isInequality = opcode === 'operator_lt' || opcode === 'operator_gt';
            if (isInequality || NUMBER_INPUTS.has(place)) flow.calculated.add(source);
            if (NUMBER_INPUTS.has(place)) {
                // Text is never equal to a constant like 5, and neither is 0.
                if (COMPARED_INPUTS.test(place) && !(opcode === 'operator_equals' && constantOf(blocks, other))) {
                    flow.compared.add(source);
                }
            } else if (isInequality && isNumber(blocks, other)) {
                // Compared with other text, "1.50" could be on the other side than 1.5.
                flow.compared.add(source);
            } else {
                flow.spelled.add(source);
            }
        }
    };

    /** @type {Map<string, string>} */
    const sensitiveInputs = new Map();
    for (const id in blocks) {
        const block = blocks[id];
        const {opcode, inputs} = block;
        if (opcode !== 'procedures_call') addUsed(inputs);
        if (hasRandomText(blocks, block)) flow.hasRandom = true;
        switch (opcode) {
        case 'data_setvariableto':
            addSource(variableUse(nameOf(block.fields.VARIABLE)), inputs.VALUE);
            continue;
        case 'data_listcontents':
        case 'data_showlist':
            flow.spelled.add(listUse(nameOf(block.fields.LIST)));
            continue;
        case 'data_addtolist':
        case 'data_insertatlist':
        case 'data_replaceitemoflist':
            addSource(listUse(nameOf(block.fields.LIST)), inputs.ITEM);
            if (inputs.INDEX) addSpelled({opcode, inputs: {INDEX: inputs.INDEX}});
            continue;
        case 'data_showvariable':
            flow.rounded.add(variableUse(nameOf(block.fields.VARIABLE)));
            continue;
        case 'procedures_return':
            addSource(RETURN_VALUE, inputs.VALUE);
            continue;
        case 'procedures_call': {
            const code = block.mutation && block.mutation.proccode;
            const parameters = runtime.getAddonBlock(code) ? null : container.getProcedureParamNamesIdsAndDefaults(code);
            if (parameters) {
                const [names, ids] = parameters;
                for (let i = 0; i < ids.length; i++) addSource(argumentUse(code, names[i]), inputs[ids[i]]);
            } else {
                for (const name in inputs) addSensitive(inputs[name]);
                addUsed(inputs);
            }
            continue;
        }
        }
        if (opcode !== 'procedures_prototype') addSpelled(block);
        // Projects have many thousand blocks, but only a few different ones.
        let sensitiveInput = sensitiveInputs.get(opcode);
        if (typeof sensitiveInput === 'undefined') {
            sensitiveInput = SENSITIVE_INPUTS.get(opcode) || ROUNDED_INPUTS.get(opcode) ||
                (KNOWN_BLOCKS.test(opcode) ? '' : ANY_INPUT);
            sensitiveInputs.set(opcode, sensitiveInput);
        }
        if (sensitiveInput === '') continue;
        if (ROUNDED_INPUTS.has(opcode)) {
            const source = sourceOf(inputs[sensitiveInput]);
            if (source) flow.rounded.add(source);
        } else if (sensitiveInput === ANY_INPUT) {
            for (const name in inputs) addSensitive(inputs[name]);
        } else {
            addSensitive(inputs[sensitiveInput]);
        }
    }
    return flow;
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
    // -Infinity can't be saved as a number.
    return Number.isFinite(number) && `${number}` === value ? number : value;
};

/**
 * @param {string} text
 * @returns {number|null} The number that a text stands for in calculations and comparisons, null if it isn't one
 */
const toFiniteNumber = text => {
    if (text.trim() === '') return null;
    const number = +text;
    // -0 can't be saved in a project.
    return Number.isFinite(number) && !Object.is(number, -0) ? number : null;
};

/** See variableUse() and so on for what the strings are. */
class TextUses {
    /**
     * @param {Flow[]} flows
     * @param {string[]} shown Variables and lists with a visible monitor
     */
    constructor (flows, shown) {
        this.flows = flows;
        this.shown = shown;
        /** @type {Set<string>} Everything that has to keep text */
        this.text = this.spread(flow => flow.sensitive, []);
        /** @type {Set<string>} Everything that has to keep the text of fractions, including what is in the other set */
        this.fractions = this.spread(flow => flow.rounded, [...this.text, ...shown]);
        /** @type {Set<string>} Everything whose characters can matter, including what is in the other sets */
        this.spelled = this.spread(flow => flow.spelled, [...this.fractions]);
        /** @type {Set<string>} Everything that can get to a calculation or comparison. Text is best for everything else. */
        this.calculated = this.spread(flow => flow.calculated, []);
        /** @type {Set<string>} All arguments that can make a difference, and other things that don't matter */
        this.used = this.spread(flow => flow.used, []);
        /**
         * false if using a variable twice as the index of an item certainly finds the same item. Ignores that lists and
         * variables could contain these words when the project is loaded, or that a script could put them together.
         */
        this.hasRandom = flows.some(flow => flow.hasRandom);
        // People can look at variables, and would notice if one contains 0 instead of nothing.
        const stored = [];
        for (const {sources} of flows) {
            for (const [use, values] of sources) if (!use.startsWith('argument:')) stored.push(...values);
        }
        /**
         * @type {Set<string>} Everything else is only used in calculations, where any text can be replaced with the number that
         * it is converted to. This is not complete for variables and lists.
         */
        this.compared = this.spread(flow => flow.compared, [...this.spelled, ...stored]);
    }

    /**
     * @param {(flow: Flow) => Set<string>} getStart
     * @param {string[]} more
     * @returns {Set<string>} These things and everything that their values can come from
     */
    spread (getStart, more) {
        const uses = new Set();
        /** @type {string[]} */
        const queue = [];
        const add = use => {
            if (uses.has(use)) return;
            uses.add(use);
            queue.push(use);
        };
        more.forEach(add);
        for (const flow of this.flows) getStart(flow).forEach(add);
        while (queue.length !== 0) {
            const use = /** @type {string} */ (queue.pop());
            for (const flow of this.flows) {
                const sources = flow.sources.get(use);
                if (sources) sources.forEach(add);
            }
        }
        return uses;
    }

    /**
     * @param {string} use
     * @param {any} value From something with this use
     * @returns {any} The same value, or a number if that makes no difference
     */
    convert (use, value) {
        if (this.text.has(use)) return value;
        const number = withoutNumericText(value);
        return typeof number === 'number' && !Number.isInteger(number) && this.fractions.has(use) ? value : number;
    }
}

/** @type {WeakMap<any, TextUses>} */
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
 * @returns {TextUses}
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
    const shown = [];
    for (const monitor of runtime.getMonitorState().valueSeq()) {
        if (!monitor.visible) continue;
        if (monitor.opcode === 'data_variable') shown.push(variableUse(monitor.params.VARIABLE));
        if (monitor.opcode === 'data_listcontents') shown.push(listUse(monitor.params.LIST));
    }
    const old = results.get(runtime);
    const isSame = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
    if (old && isSame(old.flows, flows) && isSame(old.shown, shown)) return old;
    const uses = new TextUses(flows, shown);
    results.set(runtime, uses);
    if (old) {
        const isNew = (newUses, oldUses) => Array.from(newUses).some(use => !oldUses.has(use));
        if (
            isNew(uses.text, old.text) || isNew(uses.fractions, old.fractions) || isNew(uses.spelled, old.spelled) ||
            isNew(uses.compared, old.compared) || (uses.hasRandom && !old.hasRandom)
        ) {
            forgetCompiledScripts(runtime);
            if (runtime.wasmStore) runtime.wasmStore.restoreSpelling(uses.spelled);
        }
    }
    return uses;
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
                const use = listUse(variable.name);
                for (let i = 0; i < value.length; i++) {
                    if (typeof value[i] === 'string') value[i] = uses.convert(use, value[i]);
                }
            } else if (variable.type === Variable.SCALAR_TYPE && !variable.isCloud) {
                // Its monitor rounds numbers after 6 digits but not text, and it could be shown later in the editor.
                if (typeof value === 'string' && /\.\d{7}|e-/.test(value)) continue;
                variable.value = uses.convert(variableUse(variable.name), value);
            }
        }
    }
};

module.exports = {
    TextUses,
    variableUse,
    listUse,
    argumentUse,
    getTextUses,
    convertLoadedText,
    toFiniteNumber
};
