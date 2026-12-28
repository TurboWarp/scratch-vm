// @ts-check

const {StackOpcode, InputOpcode, InputType} = require('../enums');
const {IntermediateInput, IntermediateStack, IntermediateStackBlock} = require('../intermediate');
const blocks = require('./blocks');

/**
 * @fileoverview Find out what scripts do to variables and whether they can stop early.
 */

// Keys are needed all the time, so both of these remember them.

/**
 * Lists have an address and a length instead of a value. Those only change when the number of items changes.
 * @param {any} list
 * @returns {string}
 */
const listKey = list => {
    if (!list.listKey) list.listKey = `list:${list.scope}:${list.id}`;
    return list.listKey;
};

/**
 * @param {any} variable From an IR node, or from ofVariable() in wasmgen
 * @returns {string}
 */
const variableKey = variable => {
    if (!variable.variableKey) {
        variable.variableKey = variable.scope === 'other' ?
            `other:${variable.target.id}:${variable.id}` :
            `${variable.scope}:${variable.id}`;
    }
    return variable.variableKey;
};

/** Longer descriptions aren't worth it. */
const MAX_DESCRIPTION = 200;

/**
 * @param {any} input
 * @returns {string} Usually the same if two inputs have the same value at the same time, and different if they don't
 */
const describe = input => {
    const {opcode, inputs} = input;
    if (opcode === InputOpcode.VAR_GET) return variableKey(inputs.variable);
    if (opcode === InputOpcode.CAST_NUMBER) return describe(inputs.target);
    let result = opcode;
    for (const name in inputs) {
        const value = inputs[name];
        if (value instanceof IntermediateInput) result += `(${describe(value)})`;
        else if (name === 'list') result += `(${listKey(value)})`;
        else if (typeof value !== 'object') result += `(${value})`;
        if (result.length > MAX_DESCRIPTION) break;
    }
    return result;
};

/** Blocks that by themselves only decide what runs next */
const UNCHANGING_BLOCKS = new Set([
    StackOpcode.NOP,
    StackOpcode.CONTROL_IF_ELSE,
    StackOpcode.CONTROL_WHILE,
    StackOpcode.CONTROL_WAIT_UNTIL
]);

/** Inputs that can have another value each time without anything else happening */
const CHANGING_INPUTS = new Set([
    InputOpcode.OP_RANDOM,
    InputOpcode.PROCEDURE_CALL,
    InputOpcode.COMPATIBILITY_LAYER,
    InputOpcode.ADDON_CALL,
    InputOpcode.SENSING_TIME_DATE,
    InputOpcode.SENSING_TIME_WEEKDAY,
    InputOpcode.SENSING_TIME_DAYS_SINCE_2000,
    InputOpcode.SENSING_TIME_HOUR,
    InputOpcode.SENSING_TIME_MINUTE,
    InputOpcode.SENSING_TIME_MONTH,
    InputOpcode.SENSING_TIME_SECOND,
    InputOpcode.SENSING_TIME_YEAR
]);

/** @type {Map<string, any>} Never changes */
const NO_VARIABLES = new Map();
/** @type {Set<string>} Never changes */
const NOTHING = new Set();

/**
 * @param {Set<string>} set Can be NOTHING
 * @param {Set<string>} other
 * @returns {Set<string>} Contains both
 */
const union = (set, other) => {
    if (other.size === 0) return set;
    if (set === NOTHING) return new Set(other);
    for (const i of other) set.add(i);
    return set;
};

/**
 * What some code does, not including the custom blocks that it calls. There is one of these for every block, and most
 * do very little, so sets are only made when something is in them.
 */
class Effects {
    constructor () {
        /**
         * Variables that are used directly
         * @type {Map<string, any>}
         */
        this.uses = NO_VARIABLES;
        /** @type {Set<string>} Variables that are set directly */
        this.sets = NOTHING;
        /** @type {Set<string>} Keys of lists that get another number of items */
        this.resizes = NOTHING;
        /** @type {Set<string>} Keys of lists whose items change, including those */
        this.changedLists = NOTHING;
        /** @type {Set<string>} Custom blocks that are called */
        this.calls = NOTHING;
        /** Might read any variable */
        this.readsAll = false;
        /** Might write any variable */
        this.writesAll = false;
        /** Always pauses, or probably does */
        this.pauses = false;
        /** Can stop early for a reason other than calling something that does */
        this.exits = false;
        /** Has a loop that should not go on forever */
        this.loops = false;
        /** Running this again right after it could do something different, even if no other script runs in between */
        this.changes = false;
        /** Number of blocks */
        this.size = 0;
    }

    /** @param {Effects} other */
    add (other) {
        if (other.uses.size > 0) {
            if (this.uses === NO_VARIABLES) this.uses = new Map(other.uses);
            else for (const [key, variable] of other.uses) this.uses.set(key, variable);
        }
        this.sets = union(this.sets, other.sets);
        this.resizes = union(this.resizes, other.resizes);
        this.changedLists = union(this.changedLists, other.changedLists);
        this.calls = union(this.calls, other.calls);
        this.readsAll = this.readsAll || other.readsAll;
        this.writesAll = this.writesAll || other.writesAll;
        this.pauses = this.pauses || other.pauses;
        this.exits = this.exits || other.exits;
        this.loops = this.loops || other.loops;
        this.changes = this.changes || other.changes;
        this.size += other.size;
    }

    /**
     * @param {string} key
     * @param {any} variable
     */
    use (key, variable) {
        if (this.uses === NO_VARIABLES) this.uses = new Map();
        this.uses.set(key, variable);
    }

    /** @param {string} key */
    set (key) {
        if (this.sets === NOTHING) this.sets = new Set();
        this.sets.add(key);
    }

    /** @param {string} key */
    resize (key) {
        if (this.resizes === NOTHING) this.resizes = new Set();
        this.resizes.add(key);
        this.changeItems(key);
    }

    /** @param {string} key */
    changeItems (key) {
        if (this.changedLists === NOTHING) this.changedLists = new Set();
        this.changedLists.add(key);
    }

    /** @param {string} variant */
    call (variant) {
        if (this.calls === NOTHING) this.calls = new Set();
        this.calls.add(variant);
    }
}

const NO_EFFECTS = new Effects();

/**
 * What a script does, including the custom blocks that it calls.
 * @typedef ScriptInfo
 * @property {Set<string>} calls
 * @property {boolean} exits
 * @property {boolean} pauses
 * @property {Set<string>} reads
 * @property {Set<string>} writes
 * @property {Set<string>} changedLists
 * @property {boolean} readsAll
 * @property {boolean} writesAll
 * @property {import('./encoder').Callable|null} func
 */

class Analysis {
    /**
     * @param {any[]} scripts IntermediateScripts
     * @param {Record<string, any>} procedures IntermediateScripts by variant
     * @param {(input: any) => any} ofVariable Find the variable of a SENSING_OF_VAR
     * @param {boolean} hasForeignCode Moving a sprite can change variables. See hasForeignCode in wasmgen.js
     */
    constructor (scripts, procedures, ofVariable, hasForeignCode) {
        this.procedures = procedures;
        this.ofVariable = ofVariable;
        this.hasForeignCode = hasForeignCode;
        /** @type {Map<any, Effects>} */
        this.effects = new Map();
        /** @type {Map<any, ScriptInfo>} */
        this.scripts = new Map();
        /** @type {Map<any, string>} Descriptions of the angles of sine and cosine blocks */
        this.angles = new Map();
        /** Descriptions of angles whose sine is needed, and those whose cosine is needed */
        this.sines = new Set();
        this.cosines = new Set();
        /** @type {Map<any, string>} Descriptions of the items that blocks read or replace */
        this.items = new Map();
        /** @type {Map<string, number>} How many blocks there are for each of these items */
        this.itemCounts = new Map();
        /** Arguments of different custom blocks aren't the same. */
        this.currentScript = '';
        this.analyzeScripts([...scripts, ...Object.values(procedures)]);
    }

    /** @returns {Analysis} The same for another module, which has its own functions */
    withoutFunctions () {
        /** @type {Analysis} */
        const result = Object.assign(Object.create(Analysis.prototype), this);
        result.scripts = new Map();
        for (const [script, info] of this.scripts) result.scripts.set(script, {...info, func: null});
        return result;
    }

    /**
     * @param {string} variant
     * @returns {ScriptInfo}
     */
    procedure (variant) {
        return /** @type {ScriptInfo} */ (this.scripts.get(this.procedures[variant]));
    }

    /**
     * @param {any} node IntermediateStack, IntermediateStackBlock, or IntermediateInput
     * @returns {Effects}
     */
    effectsOf (node) {
        if (node.opcode === InputOpcode.CONSTANT) return NO_EFFECTS;
        const cached = this.effects.get(node);
        if (cached) return cached;
        const result = new Effects();
        this.effects.set(node, result);

        if (node instanceof IntermediateStack) {
            for (const block of node.blocks) result.add(this.effectsOf(block));
            return result;
        }

        const visit = value => {
            if (
                value instanceof IntermediateInput ||
                value instanceof IntermediateStack ||
                value instanceof IntermediateStackBlock
            ) {
                result.add(this.effectsOf(value));
            }
        };
        const {inputs, opcode} = node;
        for (const key in inputs) {
            const value = inputs[key];
            if ((key === 'arguments' || key === 'inputs' || key === 'substacks') && value) {
                // These are nested one level deeper
                for (const name in value) visit(value[name]);
            } else {
                visit(value);
            }
        }

        result.size++;

        if (opcode === InputOpcode.OP_SIN || opcode === InputOpcode.OP_COS) this.addAngle(node);

        const isStacked = node instanceof IntermediateStackBlock;
        if (isStacked ? !UNCHANGING_BLOCKS.has(opcode) : CHANGING_INPUTS.has(opcode)) {
            result.changes = true;
        } else if (!isStacked && opcode === InputOpcode.LIST_GET && !node.inputs.index.isConstant('last')) {
            // Could be "random"
            const {index} = node.inputs;
            result.changes = result.changes ||
                !index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN);
        }
        switch (opcode) {
        case InputOpcode.LIST_GET:
            this.addItem(node);
            result.use(listKey(inputs.list), {...inputs.list, isList: true});
            break;
        case InputOpcode.LIST_LENGTH:
        case InputOpcode.LIST_INDEX_OF:
        case InputOpcode.LIST_CONTAINS:
        case InputOpcode.LIST_CONTENTS:
            result.use(listKey(inputs.list), {...inputs.list, isList: true});
            break;
        case StackOpcode.LIST_REPLACE:
            this.addItem(node);
            result.use(listKey(inputs.list), {...inputs.list, isList: true});
            result.changeItems(listKey(inputs.list));
            break;
        case StackOpcode.LIST_ADD:
        case StackOpcode.LIST_INSERT:
        case StackOpcode.LIST_DELETE:
        case StackOpcode.LIST_DELETE_ALL:
            result.use(listKey(inputs.list), {...inputs.list, isList: true});
            result.resize(listKey(inputs.list));
            break;
        case InputOpcode.VAR_GET:
            result.use(variableKey(inputs.variable), inputs.variable);
            break;
        case InputOpcode.SENSING_OF_VAR: {
            const variable = this.ofVariable(node);
            if (variable) {
                if (variable.isOwnSprite) result.readsAll = true;
                else result.use(variableKey(variable), variable);
            }
            return result;
        }
        case StackOpcode.VAR_SET:
            result.use(variableKey(inputs.variable), inputs.variable);
            result.set(variableKey(inputs.variable));
            if (inputs.variable.isCloud) result.readsAll = true;
            break;
        case StackOpcode.CONTROL_FOR:
            result.use(variableKey(inputs.variable), inputs.variable);
            result.set(variableKey(inputs.variable));
            result.loops = true;
            break;
        case StackOpcode.CONTROL_REPEAT:
        case StackOpcode.CONTROL_WHILE:
            result.loops = true;
            // Pauses if it runs for too long, even if no other loop does.
            if (inputs.warpTimer) result.exits = true;
            break;
        case StackOpcode.PROCEDURE_CALL:
            // InputOpcode.PROCEDURE_CALL is the same
            if (this.procedures[inputs.variant].stack !== null) result.call(inputs.variant);
            if (node.yields) result.pauses = true;
            break;
        case InputOpcode.ADDON_CALL:
        case InputOpcode.COMPATIBILITY_LAYER:
        case StackOpcode.CONTROL_CLONE_DELETE:
        case StackOpcode.CONTROL_STOP_ALL:
            result.exits = true;
            result.readsAll = true;
            result.writesAll = true;
            break;
        case StackOpcode.EVENT_BROADCAST_AND_WAIT:
            result.pauses = true;
            result.readsAll = true;
            result.writesAll = true;
            break;
        case StackOpcode.CONTROL_WAIT:
        case StackOpcode.CONTROL_WAIT_UNTIL:
        case StackOpcode.HAT_EDGE:
        case StackOpcode.HAT_PREDICATE:
            result.pauses = true;
            break;
        }

        const definition = isStacked ? blocks.stacked[opcode] : blocks.inputs[opcode];
        if (definition && definition.touches) {
            result.readsAll = true;
            if (definition.touches === 'write') result.writesAll = true;
        }
        if (this.hasForeignCode && definition && definition.moves) {
            result.readsAll = true;
            result.writesAll = true;
        }
        return result;
    }

    /**
     * @param {any} input OP_SIN or OP_COS
     * @returns {string} Description of the angle
     */
    addAngle (input) {
        const angle = `${this.currentScript} ${describe(input.inputs.value)}`;
        this.angles.set(input, angle);
        (input.opcode === InputOpcode.OP_SIN ? this.sines : this.cosines).add(angle);
        return angle;
    }

    /** @param {any} node LIST_GET or LIST_REPLACE */
    addItem (node) {
        const {list, index} = node.inputs;
        const item = `${this.currentScript} ${listKey(list)} ${describe(index)}`;
        this.items.set(node, item);
        this.itemCounts.set(item, (this.itemCounts.get(item) || 0) + 1);
    }

    /**
     * @param {any} node LIST_GET or LIST_REPLACE
     * @returns {boolean} true if other blocks of the script probably use the same item
     */
    isSharedItem (node) {
        const item = this.items.get(node);
        return typeof item === 'string' && /** @type {number} */ (this.itemCounts.get(item)) > 1;
    }

    /** @param {any[]} scripts */
    analyzeScripts (scripts) {
        const variants = new Map(Object.entries(this.procedures).map(([variant, script]) => [script, variant]));
        for (const script of scripts) {
            this.currentScript = variants.get(script) || '';
            const effects = script.stack ? this.effectsOf(script.stack) : new Effects();
            // Loops that are not in warp always pause.
            const pauses = effects.pauses || (effects.loops && !script.isWarp);
            this.scripts.set(script, {
                calls: effects.calls,
                exits: effects.exits || effects.loops || pauses,
                pauses,
                reads: new Set(effects.uses.keys()),
                writes: new Set([...effects.sets, ...effects.resizes]),
                changedLists: new Set(effects.changedLists),
                readsAll: effects.readsAll,
                writesAll: effects.writesAll,
                func: null
            });
        }

        let changed = true;
        const merge = (into, from) => {
            for (const i of from) {
                if (!into.has(i)) {
                    into.add(i);
                    changed = true;
                }
            }
        };
        while (changed) {
            changed = false;
            for (const info of this.scripts.values()) {
                for (const variant of info.calls) {
                    const other = this.procedure(variant);
                    for (const flag of ['exits', 'pauses', 'readsAll', 'writesAll']) {
                        if (other[flag] && !info[flag]) {
                            info[flag] = true;
                            changed = true;
                        }
                    }
                    merge(info.reads, other.reads);
                    merge(info.writes, other.writes);
                    merge(info.changedLists, other.changedLists);
                }
            }
        }
    }

    /**
     * @param {any} node
     * @returns {boolean} true if running this can stop the function early
     */
    canExit (node) {
        const effects = this.effectsOf(node);
        if (effects.exits || effects.pauses || effects.loops) return true;
        for (const variant of effects.calls) {
            if (this.procedure(variant).exits) return true;
        }
        return false;
    }
}

module.exports = {
    Analysis,
    listKey,
    variableKey
};
