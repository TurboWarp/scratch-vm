// @ts-check

const {StackOpcode, InputOpcode, InputType} = require('../enums');
const BlockType = require('../../extension-support/block-type');
const Cast = require('../../util/cast');
const Trig = require('../../util/tw-trig');
const {IntermediateInput, IntermediateStack, IntermediateStackBlock} = require('../intermediate');
const {I32, I64, F64, VOID, Label, Callable, Func, Template, Module, op} = require('./encoder');
const {functions} = require('./functions');
const {MAX_JOIN} = require('./text');
const {highWord, lowWord, boxString, boxBoolean, stringEntry, storeArg, noteListItem, forgetSearches, EMPTY} = require('./values');
const {Analysis, listKey, variableKey} = require('./analysis');
const {
    ANYTHING, REAL_NUMBER, ANY_NUMBER, COUNTER, CHECKED_LIMIT, MAX_STEP,
    isWhole, fitsI32, either, isInRange, implies, factOf
} = require('./facts');
const {LoopAnalysis, isAppending, withoutStringCast} = require('./loops');
const blocks = require('./blocks');
const motion = require('./motion-functions');
const sensing = require('./sensing');
const {getTextUses, variableUse, listUse, argumentUse} = require('./text-uses');
const L = require('./layout');

/**
 * @fileoverview Convert intermediate representations to WebAssembly.
 *
 * Scripts and custom blocks become functions with the target's address as first parameter.
 *
 * Some functions can stop early ("exit"). They return a status: 0 when done, STATUS_PAUSED, or STATUS_RETIRED.
 * To pause, a function saves its local variables to memory together with the number of the place where it was, and
 * returns STATUS_PAUSED. Its caller sees that and does the same. To resume, the outermost function is called again with
 * its second parameter set to 1. It restores its local variables, jumps to where it was, and calls the next function
 * in the same way.
 *
 * To be able to jump, each stack of blocks is made of a list of pieces ("atoms"). Those that contain places where a
 * function can resume know the numbers of these places, and at the start of the stack there is a jump to the right one.
 *
 * In blocks that run without screen refresh, variables and arguments that are used as indexes are expected to be whole
 * numbers, which makes loops much faster. This is checked at the start of the function and of each loop, and when it is
 * resumed, see settle(). If it is wrong, the function saves its local variables like for a pause and lets another
 * version of itself go on, which was generated without such guesses. Both versions have the same places and save the
 * same things.
 *
 * Blocks that run without screen refresh usually only pause if they take very long. Being able to jump into the middle of
 * loops makes them slower, so the normal version of these functions can't do that. Another version resumes them.
 */

/** Something that can't be compiled to WebAssembly (but probably to JavaScript). */
class UnsupportedError extends Error {}

const STATUS_PAUSED = 1;
const STATUS_RETIRED = 2;
/** The block is done, but its promise only just resolved. See StackOpcode.COMPATIBILITY_LAYER in jsgen */
const STATUS_RESUMED_FROM_PROMISE = 3;

/**
 * Same as STATUS_PAUSED, but the script did nothing since it was resumed at the same place. It will do nothing again
 * until something changes, like a variable or the time.
 */
const STATUS_IDLE = 4;

/** Only used inside of functions: a guess was wrong, so the other version of the function has to go on. */
const STATUS_WRONG_GUESS = 5;

/** Blocks whose result is NaN if one of their inputs is NaN */
const ARITHMETIC = new Set([
    InputOpcode.OP_ADD, InputOpcode.OP_SUBTRACT, InputOpcode.OP_MULTIPLY, InputOpcode.OP_DIVIDE, InputOpcode.OP_MOD,
    InputOpcode.OP_ABS, InputOpcode.OP_FLOOR, InputOpcode.OP_CEILING, InputOpcode.OP_SQRT, InputOpcode.OP_ROUND,
    InputOpcode.OP_SIN, InputOpcode.OP_COS
]);

/** Blocks in ARITHMETIC that take longer */
const EXPENSIVE = new Set([InputOpcode.OP_MOD, InputOpcode.OP_SIN, InputOpcode.OP_COS]);

/** Blocks whose result only depends on their inputs, and that are worth calculating only once if a loop repeats them */
const COSTLY = new Set([
    InputOpcode.OP_DIVIDE, InputOpcode.OP_MOD, InputOpcode.OP_SQRT, InputOpcode.OP_SIN, InputOpcode.OP_COS,
    InputOpcode.OP_TAN, InputOpcode.OP_ASIN, InputOpcode.OP_ACOS, InputOpcode.OP_ATAN, InputOpcode.OP_POW_E,
    InputOpcode.OP_POW_10, InputOpcode.OP_LOG_E, InputOpcode.OP_LOG_10
]);
/** What the blocks do that call JavaScript, except for "sin" and "cos" */
const FUNCTIONS = new Map([
    [InputOpcode.OP_TAN, Trig.tan],
    [InputOpcode.OP_ASIN, n => (Math.asin(n) * 180) / Math.PI],
    [InputOpcode.OP_ACOS, n => (Math.acos(n) * 180) / Math.PI],
    [InputOpcode.OP_ATAN, n => (Math.atan(n) * 180) / Math.PI],
    [InputOpcode.OP_POW_E, Math.exp],
    [InputOpcode.OP_POW_10, n => 10 ** n],
    [InputOpcode.OP_LOG_E, Math.log],
    [InputOpcode.OP_LOG_10, n => Math.log(n) / Math.LN10]
]);

/** How many of these are calculated before a loop. Each one needs a register. */
const MAX_CONSTANTS_PER_LOOP = 24;
/** How many blocks one of them can have */
const MAX_REPEATED_SIZE = 150;
/** How many blocks a loop can have to remember items of lists */
const MAX_SHORT_LOOP = 120;

const LOOPS = new Set([StackOpcode.CONTROL_REPEAT, StackOpcode.CONTROL_WHILE, StackOpcode.CONTROL_FOR]);

/** Custom blocks with up to this many blocks are written into the scripts that use them */
const MAX_INLINE_SIZE = 60;
/**
 * Same for custom blocks that are only used in one place if that is in a loop. Emulators have many custom blocks that are
 * used once and rarely run. Those would only make the script slower.
 */
const MAX_INLINE_SIZE_ONCE = 300;
/** How many blocks a function can get that way */
const MAX_INLINED_BLOCKS = 1500;

/**
 * A piece of a stack of blocks.
 * @typedef Atom
 * @property {any} code
 * @property {number} first First place in here where the function can resume. -1 if none.
 * @property {number} last Last one
 */

/**
 * @param {string} name Name of a helper in blocks.js
 * @returns {{params: number[], results: number[]}} Its type in WebAssembly
 */
const typeOfHelper = name => {
    const type = i => (i === 'i' ? I32 : F64);
    const {params, result} = blocks.helpers[name];
    return {params: [...params].map(type), results: [...result].map(type)};
};

/**
 * @param {string} name Name of something in functions.js, motion-functions.js or sensing.js
 * @returns {any}
 */
const definitionOf = name => functions[name] || motion.functions[name] || sensing.functions[name];

/**
 * Nearly every module needs some of the same functions, so they are only made once.
 * @param {import('./store').Store} store Some functions have addresses in them.
 * @param {string} name See definitionOf()
 * @returns {Template}
 */
const getTemplate = (store, name) => {
    let template = store.templates.get(name);
    if (!template) {
        const definition = definitionOf(name);
        const func = new Func(name, definition.params, definition.results);
        func.code = definition.make({
            store,
            use: other => {
                const {params, results} = definitionOf(other);
                return new Func(other, params, results);
            },
            js: other => {
                const {params, results} = typeOfHelper(other);
                return new Callable(other, params, results);
            }
        }, func);
        template = new Template(func);
        store.templates.set(name, template);
    }
    return template;
};

/**
 * Generates a module from scripts and the custom blocks they need.
 */
class WasmGenerator {
    /**
     * @param {import('./store').Store} store
     * @param {any} target
     * @param {any[]} scripts IntermediateScripts
     * @param {Record<string, any>} procedures IntermediateScripts by variant
     * @param {WasmGenerator} [previous] Made another version of the same scripts. Analyzing them takes about as long as
     *  generating a function.
     */
    constructor (store, target, scripts, procedures, previous) {
        this.store = store;
        this.target = target;
        this.stage = store.runtime.getTargetForStage();
        this.textUses = getTextUses(store.runtime);
        this.memory = store.getTarget(target);
        // Tests don't always have a stage
        this.stageMemory = this.stage ? store.getTarget(this.stage) : this.memory;
        this.scripts = scripts;
        this.procedures = procedures;
        /** @type {Map<IntermediateInput, any>} */
        this.ofVariables = previous ? previous.ofVariables : new Map();
        /**
         * Extensions listen for moving sprites or replaced a function for that. Then all blocks that move something are
         * done by JavaScript in the same way as in jsgen.js, and can read and write any variable.
         */
        this.hasForeignCode = !!store.runtime.wasmHasForeignCode;
        if (previous && previous.hasForeignCode === this.hasForeignCode) {
            this.analysis = previous.analysis.withoutFunctions();
            this.loopAnalysis = previous.loopAnalysis;
        } else {
            this.analysis = new Analysis(scripts, procedures, input => this.ofVariable(input), this.hasForeignCode);
            this.loopAnalysis = new LoopAnalysis(procedures);
        }
        this.module = new Module();
        /** @type {Map<string, Func>} */
        this.used = new Map();
        /** @type {Map<string, import('./encoder').Callable>} */
        this.imported = new Map();
        /** @type {any[]} Things that JavaScript functions need to know about specific blocks */
        this.sites = [];
        /**
         * For functions that depend on guesses: how many places they have and what they save when they pause, which has
         * to be the same in both versions.
         * @type {Map<string, string>}
         */
        this.frameLayouts = new Map();
        /** @type {Map<string, any>} Results of guardOf() */
        this.guards = new Map();
        /**
         * Same functions: what is guessed to contain whole numbers, and how large the function's stack frame is
         * @type {Map<string, {script: any, frameSize: number, variables: Map<string, any>, arguments: number[]}>}
         */
        this.guesses = new Map();
        /**
         * Where variables are. All versions of a function use the same places, even if a variable was deleted since then.
         * @type {Map<string, {base: any, offset: number}>}
         */
        this.addresses = new Map();
    }

    /**
     * Call this when the module was made. Other versions of functions can still be made later, so this generator stays in
     * memory for as long as the script. The code uses much more memory than what they need.
     */
    forgetCode () {
        this.module = new Module();
        this.used.clear();
        this.imported.clear();
        this.guards.clear();
        this.analysis = this.analysis.withoutFunctions();
    }

    // Used by functions.js

    /**
     * @param {string} name Name of something in functions.js, motion-functions.js or sensing.js
     * @returns {Func}
     */
    use (name) {
        const existing = this.used.get(name);
        if (existing) return existing;
        const template = getTemplate(this.store, name);
        const {params, results} = definitionOf(name);
        const func = new Func(name, params, results);
        this.used.set(name, func);
        this.module.add(func);
        func.template = template;
        func.callables = template.calls.map(({callable}) => (
            // Only functions from blocks.js are not a Func.
            callable instanceof Func ? this.use(callable.name) : this.js(callable.name)
        ));
        return func;
    }

    /**
     * @param {string} name Name of a helper in blocks.js
     * @returns {import('./encoder').Callable}
     */
    js (name) {
        const existing = this.imported.get(name);
        if (existing) return existing;
        const {params, results} = typeOfHelper(name);
        const imported = this.module.import('js', name, params, results);
        this.imported.set(name, imported);
        return imported;
    }

    /**
     * @param {'input'|'stacked'} kind
     * @param {string} opcode
     * @param {import('./blocks').BlockDefinition} definition
     * @returns {import('./encoder').Callable}
     */
    jsBlock (kind, opcode, definition) {
        const key = `${kind}:${opcode}`;
        const existing = this.imported.get(key);
        if (existing) return existing;
        const params = [I32];
        for (const [_, type] of definition.args || []) {
            if (type === 'n') params.push(F64);
            else if (type !== 'v') params.push(I32);
        }
        // Strings and values are returned in memory
        const results = definition.result === 'n' ? [F64] : (definition.result === 'b' ? [I32] : []);
        const imported = this.module.import(kind, opcode, params, results);
        this.imported.set(key, imported);
        return imported;
    }

    /**
     * @param {any} variable
     * @returns {{base: any, offset: number}} Where a variable or a list header is
     */
    addressOf (variable) {
        const key = variableKey(variable);
        let address = this.addresses.get(key);
        if (!address) {
            address = this.findAddress(variable);
            this.addresses.set(key, address);
        }
        return address;
    }

    /**
     * @param {any} variable
     * @returns {{base: any, offset: number}}
     */
    findAddress (variable) {
        if (variable.scope === 'other') {
            const other = this.store.getTarget(variable.target);
            // The address is part of the code now
            other.keep = true;
            return {base: op.i32(0), offset: this.store.addressOf(other, this.store.addVariable(other, variable.id))};
        }
        const isStage = variable.scope === 'stage' || this.target === this.stage;
        const memory = isStage ? this.stageMemory : this.memory;
        const slot = this.store.addVariable(memory, variable.id);
        if (isStage) {
            return {base: op.i32(0), offset: this.store.addressOf(memory, slot)};
        }
        if (slot.chunk === -1) return {base: op.get(0), offset: slot.offset};
        return {
            base: [op.get(0), op.i32load(L.TARGET_CHUNK_POINTERS + (slot.chunk * 4))],
            offset: slot.offset
        };
    }

    /**
     * @param {any} variable
     * @returns {boolean} false if it probably contains text that a user entered
     */
    canBeNumber (variable) {
        if (this.loopAnalysis.isAssigned(variableKey(variable), [...this.scripts, ...Object.values(this.procedures)])) {
            return true;
        }
        const target = variable.scope === 'other' ?
            variable.target :
            (variable.scope === 'stage' ? this.stage : this.target);
        const current = target.variables[variable.id];
        return !!current && typeof current.value === 'number';
    }

    /**
     * @param {any} variable
     * @returns {boolean} true if it probably contains something else than a number, now or when a script is running
     */
    isProbablyText (variable) {
        const target = variable.scope === 'other' ?
            variable.target :
            (variable.scope === 'stage' ? this.stage : this.target);
        const current = target.variables[variable.id];
        return !!current && typeof current.value !== 'number';
    }

    /**
     * @param {any} list
     * @returns {boolean} true if many of its items are something else than a number, for example if they are empty
     */
    hasTextItems (list) {
        const target = list.scope === 'stage' ? this.stage : this.target;
        const variable = target.variables[list.id];
        return !!variable && this.store.hasTextItems(variable);
    }

    /**
     * @param {any} procedure IntermediateScript
     * @param {string} name
     * @returns {boolean} true if the custom block only uses the argument in calculations, so that it always can be a number
     */
    isNumericArgument (procedure, name) {
        return !this.textUses.compared.has(argumentUse(procedure.procedureCode, name));
    }

    /**
     * @param {any} procedure IntermediateScript
     * @param {string} name of an argument
     * @returns {boolean} false if it makes no difference what the argument is
     */
    isUsedArgument (procedure, name) {
        return this.textUses.used.has(argumentUse(procedure.procedureCode, name));
    }

    /**
     * Many custom blocks do nothing if a condition isn't true. For example, 3D projects have one that draws a triangle but
     * first makes sure that it can be seen. Finding that out before the call saves a lot of time if it often happens.
     * @param {string} variant
     * @returns {{condition: IntermediateInput, isNegated: boolean}|null} The custom block does nothing if the condition isn't
     *   true, or if it is true and isNegated. null if there is no condition like that, or if it takes too long to check.
     */
    guardOf (variant) {
        let guard = this.guards.get(variant);
        if (typeof guard !== 'undefined') return guard;
        guard = null;
        const {stack} = this.procedures[variant];
        const first = stack && stack.blocks[0];
        if (first && first.opcode === StackOpcode.CONTROL_IF_ELSE) {
            const {condition, whenTrue, whenFalse} = first.inputs;
            const stops = whenTrue.blocks.length !== 0 && whenTrue.blocks[0].opcode === StackOpcode.CONTROL_STOP_SCRIPT;
            const {size, changes} = this.analysis.effectsOf(condition);
            if (
                (stops || (stack.blocks.length === 1 && whenFalse.blocks.length === 0)) &&
                size <= MAX_GUARD_SIZE && !changes && isQuickToCheck(condition)
            ) {
                guard = {condition, isNegated: stops};
            }
        }
        this.guards.set(variant, guard);
        return guard;
    }

    /**
     * Find the variable that a "variable of sprite" block uses.
     * @param {IntermediateInput} input
     * @returns {any} Same format as in the IR except for a new scope 'other', or null if there is no such variable
     */
    ofVariable (input) {
        let result = this.ofVariables.get(input);
        if (typeof result !== 'undefined') return result;
        result = null;
        const {object, property} = input.inputs;
        if (object.opcode !== InputOpcode.CONSTANT) throw new UnsupportedError('dynamic target');
        const name = `${object.inputs.value}`;
        const target = name === '_stage_' ? this.stage : this.store.runtime.getSpriteTargetByName(name);
        const variable = target && target.lookupVariableByNameAndType(property, '', true);
        if (variable) {
            const id = Object.keys(target.variables).find(i => target.variables[i] === variable);
            // This has to be the same scope that other blocks use for the same variable.
            result = target === this.stage ? {scope: target === this.target ? 'target' : 'stage', id} : {
                scope: 'other',
                id,
                target,
                // The same memory as a variable with the scope 'target' unless this runs in a clone.
                isOwnSprite: target.sprite === this.target.sprite
            };
        }
        this.ofVariables.set(input, result);
        return result;
    }

    /**
     * @param {string} name Name of a sprite or _stage_
     * @returns {number} Address of the original target, 0 if it doesn't exist (yet).
     */
    addressOfTarget (name) {
        const target = name === '_stage_' ? this.stage : this.store.runtime.getSpriteTargetByName(name);
        if (!target) return 0;
        const memory = this.store.getTarget(target);
        // The address is part of the code now
        memory.keep = true;
        return memory.address;
    }

    /**
     * @param {string|null} [only] Name of a function. Then the module only has another version of it, and imports the other
     * functions from the module that was generated before.
     * @param {boolean} [canGuess] false for a version without guesses
     * @returns {Uint8Array}
     */
    generate (only = null, canGuess = true) {
        const all = [...this.scripts, ...Object.values(this.procedures).filter(i => i.stack !== null)];
        /** @type {Array<[any, Func]>} */
        const generated = [];
        all.forEach((script, i) => {
            const info = /** @type {import('./analysis').ScriptInfo} */ (this.analysis.scripts.get(script));
            const params = [I32];
            if (info.exits) params.push(I32);
            for (let j = 0; j < script.arguments.length; j++) params.push(F64);
            const results = info.exits ? [I32] : (script.isProcedure ? [F64] : []);
            const simplified = script.procedureCode.replace(/%\w/g, '').replace(/[^a-zA-Z0-9]+/g, '_');
            const name = script.isProcedure ? `block${i}_${simplified.substring(0, 30)}` : `script${i}`;
            if (only !== null) info.func = this.module.import('functions', name, params, results);
            if (only === null || only === name) {
                const func = this.module.add(new Func(name, params, results));
                func.exported = !script.isProcedure || only !== null;
                if (only === null) info.func = func;
                generated.push([script, func]);
            }
        });
        for (const [script, func] of generated) {
            const {exits, pauses} = /** @type {import('./analysis').ScriptInfo} */ (this.analysis.scripts.get(script));
            const canResume = only !== null || !script.isWarp || !exits || pauses;
            const generator = new FunctionGenerator(this, script, func, canGuess, canResume);
            generator.generate();
            const layout = `${generator.places} ${generator.saved.map(i => i[0]).join()}`;
            if (generator.fallback) {
                this.guesses.set(func.name, {
                    script,
                    frameSize: (generator.saved.length + script.arguments.length + 1) * 8,
                    variables: generator.guessedVariables,
                    arguments: generator.guessedArguments
                });
            }
            if (only !== null) {
                if (this.frameLayouts.get(func.name) !== layout) {
                    throw new Error(`wasm: versions of ${func.name} are different`);
                }
            } else if (generator.fallback || !canResume) {
                this.frameLayouts.set(func.name, layout);
            }
        }
        if (this.frameLayouts.size !== 0) for (const [_, func] of generated) func.exported = true;
        return this.module.encode(true);
    }
}

/**
 * Lists often contain groups of items, and then a variable is always multiplied with the same number before it is used as an
 * index. The product gets a key too.
 * @param {string} key of a variable or argument
 * @param {number} factor
 * @returns {string} Key for VariableState.indexes
 */
const productKey = (key, factor) => `${key}\0${factor}`;

/**
 * @param {string} key from VariableState.indexes
 * @returns {string} Key of the variable or argument that it depends on
 */
const factorlessKey = key => {
    const end = key.indexOf('\0');
    return end === -1 ? key : key.substring(0, end);
};

/**
 * An item of a list whose index is a calculation with variables and arguments.
 * @typedef Item
 * @property {string} key
 * @property {string} list Its key
 * @property {Set<string>} variables Keys of the variables in the index
 * @property {string} base Key of the index without a whole number that is added to it
 * @property {number} offset That number
 * @property {boolean} isNumber true if the index certainly is a number and not text like "last"
 */

/**
 * Which variables are in local variables at some point of a function.
 */
class VariableState {
    constructor () {
        /** @type {Set<string>} The local variable has the current value. */
        this.valid = new Set();
        /** @type {Set<string>} The value in memory is old. */
        this.dirty = new Set();
        /** @type {Map<string, import('./facts').Fact>} What is known about the values of valid variables. */
        this.facts = new Map();
        /** @type {Set<string>} There is also a local variable with the current value as an integer. */
        this.whole = new Set();
        /** @type {Set<string>} Only that one has the current value. */
        this.stale = new Set();
        /**
         * @type {Set<string>} Variables, arguments and products of them (see productKey) with a valid local variable for using
         * them as an index
         */
        this.indexes = new Set();
        /**
         * Variables and arguments with a valid local variable for using them as a number. Only for those that probably are
         * something else, like text.
         * @type {Set<string>}
         */
        this.numbers = new Set();
        /**
         * Things that were calculated before a loop because they stay the same in it, see FunctionGenerator.repeated.
         * The values are the variables that they depend on.
         * @type {Map<string, Set<string>>}
         */
        this.repeated = new Map();
        /**
         * Items of lists that are still in a local variable, see FunctionGenerator.rememberItem().
         * @type {Map<string, Item>}
         */
        this.items = new Map();
        /** @type {Set<string>} Variables and arguments with valid local variables for looking at their text */
        this.texts = new Set();
        /** @type {Set<number>} TARGET_X or TARGET_Y if a local variable has what the block for it reports */
        this.positions = new Set();
        /** This point is never reached. */
        this.unreachable = false;
        /** The function's local variable busy is certain to be 1 */
        this.isBusy = false;
        /** Changes whenever facts change */
        this.revision = 0;
    }

    /** @param {string} key */
    forget (key) {
        this.valid.delete(key);
        this.facts.delete(key);
        this.whole.delete(key);
        this.stale.delete(key);
        for (const index of this.indexes) if (factorlessKey(index) === key) this.indexes.delete(index);
        this.numbers.delete(key);
        for (const [input, variables] of this.repeated) if (variables.has(key)) this.repeated.delete(input);
        for (const [item, {list, variables}] of this.items) if (list === key || variables.has(key)) this.items.delete(item);
        this.texts.delete(key);
        this.revision++;
    }

    /**
     * Items of a list changed.
     * @param {string} list
     * @param {Item|null} [changed] The only one that changed
     */
    forgetItems (list, changed = null) {
        for (const [key, variables] of this.repeated) if (variables.has(list)) this.repeated.delete(key);
        for (const [key, item] of this.items) {
            if (item.list !== list && !item.variables.has(list)) continue;
            // For example, items i and i + 1 are never the same.
            if (
                changed && changed.isNumber && item.isNumber && changed.base === item.base &&
                changed.offset !== item.offset && !item.variables.has(list)
            ) continue;
            this.items.delete(key);
        }
    }

    /**
     * @param {string} key
     * @param {import('./facts').Fact} fact
     */
    learn (key, fact) {
        this.facts.set(key, fact);
        this.revision++;
    }

    forgetAll () {
        this.valid.clear();
        this.facts.clear();
        this.whole.clear();
        this.stale.clear();
        this.indexes.clear();
        this.numbers.clear();
        this.repeated.clear();
        this.items.clear();
        this.texts.clear();
        this.positions.clear();
        this.revision++;
    }

    clone () {
        const result = new VariableState();
        result.valid = new Set(this.valid);
        result.dirty = new Set(this.dirty);
        result.facts = new Map(this.facts);
        result.whole = new Set(this.whole);
        result.stale = new Set(this.stale);
        result.indexes = new Set(this.indexes);
        result.numbers = new Set(this.numbers);
        result.repeated = new Map(this.repeated);
        result.items = new Map(this.items);
        result.texts = new Set(this.texts);
        result.positions = new Set(this.positions);
        result.isBusy = this.isBusy;
        result.unreachable = this.unreachable;
        return result;
    }
}

/**
 * Variables that are used as an index get another local variable with their value as a 64 bit integer if it is one that
 * fits into 32 bits, and otherwise NO_INDEX. No list is long enough for the sum of up to MAX_INDEX_PARTS of these with
 * NO_INDEX in it to be the index of an item, so nothing has to be checked except for the length of the list.
 */
const NO_INDEX = 2n ** 40n;
/** Other parts of an index are used without NO_INDEX if they are certain to be between -MAX_INDEX and MAX_INDEX. */
const MAX_INDEX = 2 ** 27;
const MAX_INDEX_PARTS = 4;

/** The bits of the 64 bit float 2 ** 63 */
const BITS_OF_2_63 = 0x43e0000000000000n;

/** @param {IntermediateInput} input */
const isPowerOfTwo = input => (
    input.opcode === InputOpcode.CONSTANT && input.inputs.value >= 1 && input.inputs.value <= 2 ** 30 &&
    Number.isInteger(Math.log2(input.inputs.value))
);

/**
 * @param {IntermediateInput} input
 * @returns {number} n if this is the constant 2 ** n with n from 1 to 52, otherwise 0
 */
const powerOfTwo = input => {
    while (input.opcode === InputOpcode.CAST_NUMBER) input = input.inputs.target;
    if (input.opcode !== InputOpcode.CONSTANT) return 0;
    const result = Math.log2(Cast.toNumber(input.inputs.value));
    return Number.isInteger(result) && result >= 1 && result <= 52 ? result : 0;
};

/** @param {IntermediateInput} input */
const isNumberOfItem = ({opcode, inputs}) => (
    opcode === InputOpcode.CAST_NUMBER && inputs.target.opcode === InputOpcode.LIST_GET
);

/** @param {IntermediateInput} input */
const withoutNumberCast = input => (input.opcode === InputOpcode.CAST_NUMBER ? input.inputs.target : input);

/**
 * @param {IntermediateInput} input
 * @returns {boolean} true if this certainly is text with a point, so that "pick random" with it makes decimals
 */
const containsPoint = ({opcode, inputs}) => {
    if (opcode === InputOpcode.CONSTANT) return typeof inputs.value === 'string' && inputs.value.includes('.');
    if (opcode === InputOpcode.CAST_STRING) return containsPoint(inputs.target);
    return opcode === InputOpcode.OP_JOIN && (containsPoint(inputs.left) || containsPoint(inputs.right));
};

/** @param {import('./facts').Fact|undefined} fact */
const isNumber = fact => !!fact && (fact.type & ~InputType.NUMBER) === 0;

/** @param {IntermediateInput} input */
const isShortDivisor = ({opcode, inputs: {value}}) => (
    opcode === InputOpcode.CONSTANT && value >= 1e-60 && value < (Number.isInteger(+value) ? 2 ** 26 : 1e60)
);

/**
 * @param {string} value
 * @returns {{mask: bigint, start: bigint}|null} Arguments for equalToASCII, null if it can't be used
 */
const quickText = value => {
    // The sign of the unit kelvin becomes a k in lower case.
    if (!/^[\0-\x7f]+$/.test(value) || /k/i.test(value.substring(0, 4))) return null;
    const start = value.substring(0, 4).toLowerCase();
    let mask = 0n;
    let bits = 0n;
    for (let i = 0; i < start.length; i++) {
        if (/[a-z]/.test(start[i])) mask |= 0x20n << BigInt(i * 16);
        bits |= BigInt(start.charCodeAt(i)) << BigInt((4 - start.length + i) * 16);
    }
    return {mask, start: BigInt.asIntN(64, bits)};
};

/**
 * @param {any} variable
 * @returns {string|null} See text-uses.js. null if it always has to keep text.
 */
const useOf = variable => (variable.isCloud ? null : variableUse(variable.name));

/** Blocks that always have the same result if their inputs, variables and lists are the same. Not complete. */
const REPEATABLE = new Set([
    ...ARITHMETIC, InputOpcode.CONSTANT, InputOpcode.VAR_GET, InputOpcode.PROCEDURE_ARGUMENT, InputOpcode.CAST_NUMBER,
    InputOpcode.CAST_NUMBER_OR_NAN, InputOpcode.CAST_NUMBER_INDEX, InputOpcode.LIST_LENGTH
]);

/**
 * @param {IntermediateInput} input
 * @returns {boolean} true if this can be calculated again
 */
const isRepeatable = ({opcode, inputs}) => (
    REPEATABLE.has(opcode) &&
    ['target', 'value', 'left', 'right'].every(name => !(inputs[name] && inputs[name].opcode) || isRepeatable(inputs[name]))
);

/** Conditions with more blocks than this are not checked before calling a custom block, see WasmGenerator.guardOf() */
const MAX_GUARD_SIZE = 40;
const QUICK_BLOCKS = new Set([
    ...REPEATABLE, InputOpcode.LIST_GET, InputOpcode.OP_EQUALS, InputOpcode.OP_LESS, InputOpcode.OP_GREATER,
    InputOpcode.OP_AND, InputOpcode.OP_OR, InputOpcode.OP_NOT, InputOpcode.CAST_BOOLEAN
]);
for (const opcode of [InputOpcode.OP_MOD, InputOpcode.OP_SIN, InputOpcode.OP_COS]) QUICK_BLOCKS.delete(opcode);

/**
 * @param {IntermediateInput} input
 * @returns {boolean} true if there are only blocks in it that take little time
 */
const isQuickToCheck = ({opcode, inputs}) => (
    QUICK_BLOCKS.has(opcode) &&
    Object.values(inputs).every(input => !(input instanceof IntermediateInput) || isQuickToCheck(input))
);

/** Blocks that never move a sprite. Everything in them is compiled like all other blocks. */
const KEEPS_POSITION = new Set([
    StackOpcode.VAR_SET, StackOpcode.LIST_ADD, StackOpcode.LIST_DELETE, StackOpcode.LIST_DELETE_ALL,
    StackOpcode.LIST_INSERT, StackOpcode.LIST_REPLACE, StackOpcode.CONTROL_IF_ELSE, StackOpcode.CONTROL_REPEAT,
    StackOpcode.CONTROL_WHILE, StackOpcode.CONTROL_FOR, StackOpcode.PROCEDURE_CALL, StackOpcode.PROCEDURE_RETURN,
    StackOpcode.CONTROL_STOP_SCRIPT, ...Object.values(StackOpcode).filter(opcode => opcode.startsWith('pen.'))
]);

const NO_FACTS = new Map();
const NOTHING = new Set();
const READ_ALL = {reads: NOTHING, writes: NOTHING, changedLists: NOTHING, readsAll: true, writesAll: false};
const WRITE_ALL = {reads: NOTHING, writes: NOTHING, changedLists: NOTHING, readsAll: true, writesAll: true};

/** Turn a 64 bit float with a whole number into an integer. Adding this moves it to the lower half of the bits. */
const TO_I32 = [op.f64((2 ** 52) + (2 ** 51)), op.f64add, op.i64reinterpret, op.i32wrap];

/** For numbers that don't fit into 32 bits. Results are at most 2 ** 53, see factOf() */
const WIDE_INSTRUCTIONS = new Map([
    [InputOpcode.OP_ADD, op.i64add], [InputOpcode.OP_SUBTRACT, op.i64sub], [InputOpcode.OP_MULTIPLY, op.i64mul]
]);

/** Comparisons of 64 bit floats, and the same for integers */
const WHOLE_COMPARISONS = new Map([[op.f64eq, op.i32eq], [op.f64lt, op.i32lts], [op.f64gt, op.i32gts]]);

class FunctionGenerator {
    /**
     * @param {WasmGenerator} generator
     * @param {any} script
     * @param {Func} func
     * @param {boolean} canGuess true to generate code that only works if variables contain what is expected
     * @param {boolean} canResume false if this version of the function doesn't have to be able to resume
     */
    constructor (generator, script, func, canGuess, canResume) {
        this.generator = generator;
        this.canGuess = canGuess;
        this.canResume = canResume;
        /**
         * Another version of this function that always works. It is only generated when it is needed for the first time.
         * @type {import('./encoder').Callable|null}
         */
        this.fallback = null;
        /** @type {Map<string, any>} Variables that are guessed to contain whole numbers */
        this.guessedVariables = new Map();
        /** @type {number[]} */
        this.guessedArguments = [];
        this.analysis = generator.analysis;
        this.script = script;
        const info = /** @type {import('./analysis').ScriptInfo} */ (generator.analysis.scripts.get(script));
        this.func = func;
        this.exits = info.exits;
        this.firstArgument = this.exits ? 2 : 1;

        /** @type {Record<number, number[]>} Temporary local variables that are not used right now. */
        this.freeTemporaries = {[I32]: [], [I64]: [], [F64]: []};
        /** @type {Record<number, number[]>} Same, for those that keep their value when the function pauses. */
        this.freeSaved = {[I32]: [], [I64]: [], [F64]: []};
        /** @type {Array<[number, number]>} Types and indexes of temporaries of the current block. */
        this.temporaries = [];
        /** @type {Array<[number, number]>} */
        this.savedTemporaries = [];
        /** @type {Array<[number, number]>} All local variables that have to be saved */
        this.saved = [];

        // Local variables that only functions which exit need.
        /** Where to resume. 0 when running normally. */
        this.place = this.exits ? this.func.local(I32) : -1;
        this.status = this.exits ? this.func.local(I32) : -1;
        // To know when to use STATUS_IDLE. Blocks that run without screen refresh don't need it.
        this.canBeIdle = this.exits && !script.isWarp;
        /** Whether anything happened that could make the next iteration different */
        this.busy = this.canBeIdle ? this.func.local(I32) : -1;
        /** Place where the function was resumed */
        this.resumedAt = this.canBeIdle ? this.func.local(I32) : -1;
        this.budget = -1;
        this.exitLabel = new Label();
        /** How many places there are */
        this.places = 0;
        this.stuckAddress = 0;

        /**
         * length is only for lists, whole is for variables with whole numbers.
         * @type {Map<string, {local: number, base: any, offset: number, length: number, whole: number}>}
         */
        this.variables = new Map();
        /**
         * true in loops with few blocks. In others there are so many values to remember that most of them would not be in
         * registers, and loading an item again is as fast as that.
         */
        this.isShortLoop = false;
        /** @type {Map<string, number>} Local variables for VariableState.items */
        this.itemLocals = new Map();
        /** @type {Map<string, number>} Local variables for VariableState.indexes */
        this.indexLocals = new Map();
        /** The next item of a list that is read is stored somewhere else, see storedValue(). */
        this.changesItem = false;
        /** @type {Map<number, number>} Local variables for VariableState.positions */
        this.positionLocals = new Map();
        /** @type {Map<string, number>} Local variables for VariableState.numbers */
        this.numberLocals = new Map();
        /**
         * What VariableState.repeated can contain. The keys are from repeatKey().
         * @type {Map<string, {local: number, input: IntermediateInput}>}
         */
        this.repeated = new Map();
        /**
         * Inputs with variables that change in a loop, but always have the same value when this is calculated. The values are
         * keys in this.repeated.
         * @type {Map<IntermediateInput, string>}
         */
        this.repeatKeys = new Map();
        /**
         * Local variables for VariableState.texts: the handle, address of the characters, and length
         * @type {Map<string, {handle: number, chars: number, length: number}>}
         */
        this.textLocals = new Map();
        /** @type {number[]} Those that are not used anymore */
        this.freeIndexLocals = [];
        /**
         * For variables that this function adds text to: local variables with the handle of a string that nothing except
         * for the variable uses, if it is still the variable's value. Otherwise with something that is not the variable's
         * handle. See append().
         * @type {Map<string, number>}
         */
        this.owned = new Map();
        // It has to be known from the start, because in loops something can run before what is compiled earlier.
        for (const key of generator.loopAnalysis.findAppended(script, variant => !this.analysis.procedure(variant).exits)) {
            this.owned.set(key, func.local(I32));
        }
        /** What is currently compiled uses the text of variables, but doesn't put it anywhere else. */
        this.isOnlyLooking = false;
        this.state = new VariableState();

        /** @type {Atom[]} Atoms that have to run before the rest of what is currently being compiled. */
        this.before = [];
        this.isInHat = false;
        /**
         * Code that leaves the value of each argument.
         * @type {any[]}
         */
        this.argumentCode = script.arguments.map((_, i) => op.get(this.firstArgument + i));
        /**
         * What is known about them
         * @type {Array<import('./facts').Fact|undefined>}
         */
        this.argumentFacts = script.arguments.map(i => (generator.isNumericArgument(script, i) ? REAL_NUMBER : undefined));
        /**
         * See updateFactCache()
         * @type {any}
         */
        this.factCache = null;
        /**
         * Inputs of the call that is currently being written into this function
         * @type {IntermediateInput[]}
         */
        this.argumentInputs = [];
        /**
         * Local variables with the same values as integers, if they are certain to be whole numbers
         * @type {Array<number|undefined>}
         */
        this.argumentIntegers = [];
        /** Prefix for keys of the current arguments in VariableState.indexes */
        this.argumentPrefix = 'argument:';
        /**
         * Custom blocks that are currently being written into this function, innermost last.
         * @type {Array<{variant: string, label: Label, result: number, exits: Array<{state: VariableState, code: any[]}>}>}
         */
        this.inlining = [];
        /** Blocks in all custom blocks that were written into this function. */
        this.inlinedSize = 0;
        this.usedModulo = false;
        /**
         * Parts of the code that compare() returned last. See jump()
         * @type {{code: any, start: any, isTrue: any, isOpposite: any, slow: any}}
         */
        this.lastComparison = {code: null, start: [], isTrue: [], isOpposite: [], slow: []};
        /** @type {Label[]} Branch here to go on with the next iteration. */
        this.loops = [];
    }

    // --- Local variables ---

    /**
     * Local variable for use within the current block.
     * @param {number} type
     * @returns {number}
     */
    temporary (type) {
        const free = this.freeTemporaries[type].pop();
        const index = typeof free === 'number' ? free : this.func.local(type);
        this.temporaries.push([type, index]);
        return index;
    }

    /**
     * Local variable for use within the current block that keeps its value when the function pauses.
     * @param {number} type
     * @returns {number}
     */
    savedTemporary (type) {
        const free = this.freeSaved[type].pop();
        let index;
        if (typeof free === 'number') {
            index = free;
        } else {
            index = this.func.local(type);
            this.saved.push([type, index]);
        }
        this.savedTemporaries.push([type, index]);
        return index;
    }

    // --- Variables ---

    /** @param {any} variable */
    slot (variable) {
        const key = variable.isList ? listKey(variable) : variableKey(variable);
        let slot = this.variables.get(key);
        if (!slot) {
            const {base, offset} = this.generator.addressOf(variable);
            slot = variable.isList ?
                {local: this.func.local(I32), base, offset, length: this.func.local(I32), whole: -1} :
                {local: this.func.local(F64), base, offset, length: -1, whole: -1};
            this.variables.set(key, slot);
        }
        return slot;
    }

    /**
     * @param {any} list
     * @returns {{data: number, length: number, prepare: any}} Local variables that have the address of the first item and
     * the number of items. prepare has to run before using them.
     */
    listLocals (list) {
        const key = listKey(list);
        const slot = this.slot({...list, isList: true});
        const prepare = this.state.valid.has(key) ? [] : this.loadVariables([key]);
        this.state.valid.add(key);
        return {data: slot.local, length: slot.length, prepare};
    }

    /**
     * @param {any} list A list that was just changed by a function
     * @returns {any} code to update its local variables
     */
    updateList (list) {
        const {data, length} = this.listLocals(list);
        const {base, offset} = this.list(list);
        return [
            base, op.i32load(offset + L.LIST_DATA), op.set(data),
            base, op.i32load(offset + L.LIST_LENGTH), op.set(length)
        ];
    }

    /**
     * @param {any} variable
     * @returns {any} code that leaves f64
     */
    readVariable (variable) {
        const key = variableKey(variable);
        const slot = this.slot(variable);
        if (this.state.stale.delete(key)) return [op.get(slot.whole), op.f64converts, op.tee(slot.local)];
        const share = this.isOnlyLooking ? [] : this.share(key);
        if (this.state.valid.has(key)) return [share, op.get(slot.local)];
        this.state.valid.add(key);
        return [share, slot.base, op.f64load(slot.offset), op.tee(slot.local)];
    }

    /**
     * Something else will use the string in a variable too.
     * @param {string} key
     * @returns {any} code
     */
    share (key) {
        const owned = this.owned.get(key);
        return typeof owned === 'undefined' ? [] : [op.i32(-1), op.set(owned)];
    }

    /**
     * @template T
     * @param {IntermediateInput} input
     * @param {() => T} callback Compiles the input to something that is not one of the strings in it.
     * @returns {T}
     */
    lookAt (input, callback) {
        // Custom blocks can change variables while others look at the text.
        if (this.isOnlyLooking || this.hasEffects(input)) return callback();
        this.isOnlyLooking = true;
        const result = callback();
        this.isOnlyLooking = false;
        return result;
    }

    /**
     * Projects often make text by adding letters to a variable. If nothing else uses the variable's string, it can
     * get longer in place. That is faster, and makes less garbage, than a new string for each letter.
     *
     * To know that, a local variable has the handle of the last string that was made here. It is changed to something else
     * wherever the variable is used in a way that could put the string somewhere else (share), including by other
     * functions (prepareFor). Local variables are also reset when the function pauses, so handles that garbage collection
     * freed are never in there.
     * @param {any} variable
     * @param {IntermediateInput} input The new value of the variable
     * @returns {any} code that leaves f64, or null if this isn't possible
     */
    append (variable, input) {
        const key = variableKey(variable);
        const owned = this.owned.get(key);
        if (typeof owned === 'undefined' || !isAppending(key, input) || this.hasEffects(input)) return null;
        const [first, ...others] = this.joinedParts(input);
        if (others.length === 0) return null;
        const text = this.lookAt(first, () => this.value(first));

        const {generator} = this;
        const next = others[0];
        const target = next.opcode === InputOpcode.CAST_STRING ? next.inputs.target : next;
        if (others.length === 1 && target.opcode === InputOpcode.OP_LETTER_OF) {
            return boxString([
                text, this.letter(target, 'letterCode'), op.get(owned),
                op.call(generator.use('appendCode')), op.tee(owned)
            ]);
        }
        if (others.length === 1) {
            return boxString([
                text, this.value(next), op.get(owned), op.call(generator.use('appendText')), op.tee(owned)
            ]);
        }
        // Others can also use the variable, so get all of them before it changes.
        const old = this.temporary(F64);
        const codes = [text, op.set(old)];
        const locals = others.map(part => {
            const local = this.temporary(F64);
            codes.push(this.value(part), op.set(local));
            return local;
        });
        return [
            codes,
            locals.map((local, i) => [
                i === 0 ? op.get(old) : boxString(op.get(owned)), op.get(local), op.get(owned),
                op.call(generator.use('appendText')), op.set(owned)
            ]),
            boxString(op.get(owned))
        ];
    }

    /**
     * @param {any} variable
     * @param {any} value code that leaves f64
     * @param {import('./facts').Fact} fact What is known about the value
     */
    writeVariable (variable, value, fact) {
        const key = variableKey(variable);
        const slot = this.slot(variable);
        this.state.forget(key);
        this.state.valid.add(key);
        this.state.dirty.add(key);
        this.state.learn(key, fact);
        return [value, op.set(slot.local)];
    }

    /** @param {string} key Key of a variable that was used before */
    wholeLocal (key) {
        const slot = /** @type {any} */ (this.variables.get(key));
        if (slot.whole === -1) slot.whole = this.func.local(I32);
        return slot.whole;
    }

    /**
     * @param {any} variable
     * @param {IntermediateInput} input The new value
     */
    setVariable (variable, input) {
        const fact = this.factOf(input);
        const appended = this.append(variable, input);
        if (appended) return this.writeVariable(variable, appended, fact);
        const integer = this.canBeIdle ? null : this.integer(input, false);
        if (!integer) return this.writeVariable(variable, this.storedValue(input, useOf(variable)), fact);
        const key = variableKey(variable);
        this.slot(variable);
        const code = [integer, op.set(this.wholeLocal(key))];
        this.state.forget(key);
        this.state.valid.add(key);
        this.state.dirty.add(key);
        this.state.learn(key, fact);
        this.state.whole.add(key);
        this.state.stale.add(key);
        return code;
    }

    /**
     * Code to copy from local variables to memory.
     * @param {Iterable<string>} keys
     * @param {VariableState} [state]
     */
    storeVariables (keys, state = this.state) {
        const code = [];
        for (const key of keys) {
            const slot = /** @type {any} */ (this.variables.get(key));
            code.push(
                slot.base,
                state.stale.has(key) ? [op.get(slot.whole), op.f64converts] : op.get(slot.local),
                op.f64store(slot.offset)
            );
        }
        return code;
    }

    /**
     * Code to copy from memory to local variables.
     * @param {Iterable<string>} keys
     */
    loadVariables (keys) {
        const code = [];
        for (const key of keys) {
            const slot = /** @type {any} */ (this.variables.get(key));
            if (slot.length === -1) {
                code.push(slot.base, op.f64load(slot.offset), op.set(slot.local));
            } else {
                code.push(
                    // As long as these variables are valid, nothing moves the list to JavaScript.
                    slot.base, op.i32load(slot.offset + L.LIST_IN_JS),
                    op.ifUnlikely(VOID, [
                        slot.base, op.i32(slot.offset), op.i32add, op.call(this.generator.js('listLoad'))
                    ]),
                    slot.base, op.i32load(slot.offset + L.LIST_DATA), op.set(slot.local),
                    slot.base, op.i32load(slot.offset + L.LIST_LENGTH), op.set(slot.length)
                );
            }
        }
        return code;
    }

    /** Make memory up to date. */
    flush () {
        const code = this.storeVariables(this.state.dirty);
        this.state.dirty.clear();
        return code;
    }

    /**
     * Something is about to run that might use variables in memory.
     * @param {{reads: Set<string>, writes: Set<string>, changedLists: Set<string>, readsAll: boolean, writesAll: boolean}} effects
     * @returns {any} code
     */
    prepareFor (effects) {
        const {state} = this;
        state.positions.clear();
        const shared = [...this.owned.keys()].filter(key => (
            effects.readsAll || effects.writesAll || effects.reads.has(key) || effects.writes.has(key)
        )).map(key => this.share(key));
        if (effects.writesAll) {
            const code = this.flush();
            state.forgetAll();
            return [shared, code];
        }
        const needed = [];
        for (const key of state.dirty) {
            if (effects.readsAll || effects.reads.has(key) || effects.writes.has(key)) needed.push(key);
        }
        const code = this.storeVariables(needed);
        for (const key of needed) state.dirty.delete(key);
        for (const key of effects.writes) state.forget(key);
        for (const key of effects.changedLists) state.forgetItems(key);
        if (effects.readsAll) {
            state.items.clear();
            // Reading .value of a list moves it to JavaScript
            for (const key of state.valid) if (key.startsWith('list:')) state.valid.delete(key);
        }
        return [shared, code];
    }

    /**
     * Two branches come together again.
     * @param {VariableState} a
     * @param {VariableState} b
     * @returns {{state: VariableState, endOfA: any[], endOfB: any[]}}
     */
    merge (a, b) {
        if (a.unreachable) return {state: b.clone(), endOfA: [], endOfB: []};
        if (b.unreachable) return {state: a.clone(), endOfA: [], endOfB: []};
        const state = new VariableState();
        state.isBusy = a.isBusy && b.isBusy;
        for (const key of a.indexes) if (b.indexes.has(key)) state.indexes.add(key);
        for (const key of a.numbers) if (b.numbers.has(key)) state.numbers.add(key);
        for (const [key, uses] of a.repeated) if (b.repeated.has(key)) state.repeated.set(key, uses);
        for (const [key, item] of a.items) if (b.items.has(key)) state.items.set(key, item);
        for (const key of a.texts) if (b.texts.has(key)) state.texts.add(key);
        for (const key of a.positions) if (b.positions.has(key)) state.positions.add(key);
        for (const key of a.valid) {
            if (!b.valid.has(key)) continue;
            state.valid.add(key);
            if (a.dirty.has(key) || b.dirty.has(key)) state.dirty.add(key);
            const factA = a.facts.get(key);
            const factB = b.facts.get(key);
            if (factA && factB) state.facts.set(key, either(factA, factB));
            if (a.whole.has(key) && b.whole.has(key)) {
                state.whole.add(key);
                if (a.stale.has(key) || b.stale.has(key)) state.stale.add(key);
            }
        }
        return {state, endOfA: this.leave(a, state), endOfB: this.leave(b, state)};
    }

    /**
     * Go from the end of a branch to where branches come together.
     * @param {VariableState} from
     * @param {VariableState} to from merge()
     * @returns {any[]} code
     */
    leave (from, to) {
        const code = this.storeVariables([...from.dirty].filter(key => !to.valid.has(key)), from);
        for (const key of from.stale) if (to.valid.has(key) && !to.stale.has(key)) code.push(this.refresh(key));
        return code;
    }

    /**
     * Update the normal local variable of a variable from the one with an integer.
     * @param {string} key
     */
    refresh (key) {
        const slot = /** @type {any} */ (this.variables.get(key));
        return [op.get(slot.whole), op.f64converts, op.set(slot.local)];
    }

    /**
     * Prepare local variables for the start of a loop or for going on after a pause, where some things have to be true
     * about them. What isn't certain is checked.
     * @param {VariableState} from All variables that are valid in 'to' have to be valid here.
     * @param {VariableState} to
     * @param {number} extra How much larger than expected integers can be. See facts.js
     * @param {() => any} makeFailure Makes code that runs if something is not true and does not go on after this. All
     * local variables are as in 'from' then.
     * @returns {any} code
     */
    settle (from, to, extra, makeFailure) {
        const failed = new Label();
        const done = new Label();
        const checks = [];
        const conversions = [];
        let canFail = false;
        for (const key of to.valid) {
            const slot = /** @type {any} */ (this.variables.get(key));
            if (slot.length !== -1) continue;
            const fact = from.facts.get(key) || ANYTHING;
            const expected = to.facts.get(key);
            const isInteger = from.whole.has(key);
            if (expected && isWhole(expected)) {
                const isSafe = isInRange(fact, expected, extra);
                if (!isInteger && (!isSafe || to.whole.has(key))) {
                    const local = this.wholeLocal(key);
                    checks.push(op.get(slot.local), TO_I32);
                    if (isSafe) {
                        checks.push(op.set(local));
                    } else {
                        canFail = true;
                        // -0 is different here
                        checks.push(
                            op.tee(local), op.f64converts, op.i64reinterpret,
                            op.get(slot.local), op.i64reinterpret, op.i64ne, op.brIfUnlikely(failed)
                        );
                    }
                }
                if (!isSafe) {
                    canFail = true;
                    checks.push(this.isOutside(key, expected), op.brIfUnlikely(failed));
                }
            } else if (expected && !implies(fact, expected)) {
                canFail = true;
                checks.push(
                    op.get(slot.local), op.get(slot.local), op.f64ne,
                    // The result of a calculation can be NaN, which is still a number.
                    implies(ANY_NUMBER, expected) ? op.ifUnlikely(VOID, [
                        highWord(op.get(slot.local)), op.i32(Math.min(L.TAG_STRING, L.TAG_BOOLEAN, L.TAG_OBJECT)),
                        op.i32geu, op.brIfUnlikely(failed)
                    ]) : op.brIfUnlikely(failed)
                );
            }
            if (from.stale.has(key) && !to.stale.has(key)) conversions.push(this.refresh(key));
        }
        if (!canFail) return [checks, conversions];
        return [
            op.block(done, VOID,
                op.block(failed, VOID, checks, op.br(done)),
                makeFailure()
            ),
            conversions
        ];
    }

    /**
     * @param {string} key Variable with an integer
     * @param {import('./facts').Fact} fact
     * @returns {any} code that leaves i32: 1 if it is outside of the range in checks
     */
    isOutside (key, fact) {
        // It can still get larger before the next check.
        const low = Math.max(fact.low, -CHECKED_LIMIT);
        const high = Math.min(fact.high, CHECKED_LIMIT);
        const slot = /** @type {any} */ (this.variables.get(key));
        return [op.get(slot.whole), op.i32(low), op.i32sub, op.i32(high - low), op.i32gtu];
    }

    /**
     * Forget facts that would be hard to check or wrong after a pause.
     * @returns {any} code
     */
    simplifyFacts () {
        const {state} = this;
        // Other scripts often change variables while one that isn't in warp waits.
        if (!this.canGuess || this.canBeIdle) {
            const code = [...state.stale].map(key => this.refresh(key));
            state.facts.clear();
            state.revision++;
            state.whole.clear();
            state.stale.clear();
            return code;
        }
        state.revision++;
        for (const [key, fact] of state.facts) {
            if (isWhole(fact) && fitsI32(fact)) continue;
            if (implies(fact, REAL_NUMBER)) state.facts.set(key, REAL_NUMBER);
            else if (implies(fact, ANY_NUMBER)) state.facts.set(key, ANY_NUMBER);
            else state.facts.delete(key);
        }
        return [];
    }

    /**
     * Stop because a guess was wrong. Variables in memory have to be up to date.
     * @param {any} place code that leaves the number of the place where the other version should go on
     */
    failGuess (place) {
        if (!this.fallback) {
            const {func} = this;
            this.fallback = this.generator.module.import('fallback', func.name, func.params, func.results);
        }
        return [
            op.i32(STATUS_WRONG_GUESS), op.set(this.status),
            place, op.set(this.place),
            op.br(this.exitLabel)
        ];
    }

    /**
     * Load variables again after a pause. Everything could have changed.
     * @param {VariableState} state What the code after this expects
     * @param {any} place code that leaves the number of the place where the function was resumed
     * @returns {any} code
     */
    reloadVariables (state, place) {
        const from = new VariableState();
        from.valid = state.valid;
        return [
            // Functions that rarely pause load all variables at their start instead, because that needs less code.
            this.loadVariables([...state.valid].filter(key => this.canBeIdle || key.startsWith('list:'))),
            this.settle(from, state, 0, () => this.failGuess(place)),
            [...state.indexes].map(key => this.updateIndex(key)),
            [...state.numbers].map(key => this.updateNumber(key)),
            this.calculateRepeated(state, state.repeated.keys()),
            [...state.texts].map(key => this.updateText(key))
        ];
    }

    // --- Facts ---

    /**
     * @param {IntermediateInput} input
     * @returns {IntermediateInput|null} The constant that this is, or null
     */
    constantOf (input) {
        if (input.opcode === InputOpcode.PROCEDURE_ARGUMENT) input = this.argumentInputs[input.inputs.index] || input;
        return input.opcode === InputOpcode.CONSTANT ? input : null;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {boolean} true if calculating this can change variables
     */
    hasEffects (input) {
        const {opcode} = input;
        if (opcode === InputOpcode.CONSTANT || opcode === InputOpcode.VAR_GET) return false;
        const {calls, exits, pauses, writesAll} = this.analysis.effectsOf(input);
        return calls.size !== 0 || exits || pauses || writesAll;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {import('./facts').Fact} What is known about its value if it is calculated next
     */
    factOf (input) {
        // Variables could change before they are used.
        if (this.hasEffects(input)) return factOf(input, {variables: NO_FACTS, arguments: this.argumentFacts});
        return factOf(input, this.updateFactCache().strict);
    }

    /**
     * Same as factOf(), but -0 counts as 0.
     * @param {IntermediateInput} input Used as an index
     * @returns {import('./facts').Fact}
     */
    indexFact (input) {
        if (this.hasEffects(input)) return factOf(input, {variables: NO_FACTS, arguments: this.argumentFacts});
        return factOf(input, this.updateFactCache().index);
    }

    /**
     * The same facts are needed many times while an input is compiled, so they are only calculated once.
     * @returns {any} Environments for factOf()
     */
    updateFactCache () {
        const {state} = this;
        if (
            this.factCache === null || this.factCache.state !== state || this.factCache.revision !== state.revision ||
            this.factCache.strict.arguments !== this.argumentFacts
        ) {
            const strict = {variables: state.facts, arguments: this.argumentFacts, known: new Map()};
            const index = {...strict, known: new Map(), ignoresZeroSign: true};
            this.factCache = {state, revision: state.revision, strict, index};
        }
        return this.factCache;
    }

    /**
     * Same as input.isAlwaysType() but knows more.
     * @param {IntermediateInput} input
     * @param {number} type
     */
    isAlways (input, type) {
        return input.isAlwaysType(type) || (this.factOf(input).type & ~type) === 0;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {boolean} true if this is a whole number that can be calculated without converting anything to an integer
     */
    isInteger (input) {
        const {inputs} = input;
        switch (input.opcode) {
        case InputOpcode.CONSTANT:
        case InputOpcode.LIST_LENGTH:
            return fitsI32(this.factOf(input));
        case InputOpcode.VAR_GET:
            return this.state.whole.has(variableKey(inputs.variable));
        case InputOpcode.PROCEDURE_ARGUMENT:
            return typeof this.argumentIntegers[inputs.index] === 'number';
        case InputOpcode.CAST_NUMBER:
            return inputs.target.opcode === InputOpcode.OP_LETTER_OF || this.isInteger(inputs.target);
        case InputOpcode.CAST_NUMBER_OR_NAN:
        case InputOpcode.CAST_NUMBER_INDEX:
            return this.isInteger(inputs.target);
        case InputOpcode.OP_ADD:
        case InputOpcode.OP_SUBTRACT:
        case InputOpcode.OP_MULTIPLY:
        case InputOpcode.OP_MOD:
            return this.isInteger(inputs.left) && this.isInteger(inputs.right) && fitsI32(this.factOf(input));
        case InputOpcode.OP_FLOOR: {
            // See integerCode()
            const {value} = inputs;
            const target = value.opcode === InputOpcode.CAST_NUMBER ? value.inputs.target : value;
            if (target.opcode !== InputOpcode.OP_DIVIDE || !fitsI32(this.factOf(input))) return false;
            const {left, right} = target.inputs;
            if (!this.isInteger(left)) return false;
            const {low, high} = this.factOf(right);
            if (low === high && Number.isInteger(Math.log2(low))) return true;
            return low > 0 && this.factOf(left).low >= 0 && this.isInteger(right);
        }
        }
        return false;
    }

    /**
     * Compile an input to code that leaves an integer.
     * @param {IntermediateInput} input
     * @param {boolean} canConvert Whether variables and other things may be converted to integers for this
     * @returns {any} code that leaves i32, or null if that isn't possible
     */
    integer (input, canConvert) {
        if (this.hasEffects(input) || !fitsI32(this.factOf(input)) || !(canConvert || this.isInteger(input))) return null;
        return this.integerCode(input);
    }

    /**
     * Compile an index that can be larger than an integer.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i64, or null if that isn't possible
     */
    wideInteger (input) {
        if (this.hasEffects(input) || !isWhole(this.indexFact(input))) return null;
        const convert = node => {
            const {inputs} = node;
            const fact = this.indexFact(node);
            if (fitsI32(fact)) return [this.integerCode(node), op.i64extends];
            const instruction = WIDE_INSTRUCTIONS.get(node.opcode);
            if (instruction && isWhole(this.indexFact(inputs.left)) && isWhole(this.indexFact(inputs.right))) {
                return [convert(inputs.left), convert(inputs.right), instruction];
            }
            if (node.opcode === InputOpcode.CAST_NUMBER) return convert(inputs.target);
            return [this.number(node), op.i64truncs];
        };
        return convert(input);
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32, or null if this isn't always a boolean
     */
    booleanAsInteger (input) {
        if (this.kind(input) === 'b') return this.boolean(input);
        return this.isAlways(input, InputType.BOOLEAN) ? lowWord(this.value(input)) : null;
    }

    /**
     * Convert a letter to a number without making text. Everything that isn't a digit is 0.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32, or null if this isn't a letter
     */
    letterAsInteger (input) {
        if (input.opcode !== InputOpcode.OP_LETTER_OF) return null;
        const code = this.letter(input, 'letterCode');
        const digit = this.temporary(I32);
        return [
            code, op.i32('0'.charCodeAt(0)), op.i32sub, op.tee(digit), op.i32(0), op.get(digit), op.i32(10), op.i32ltu,
            op.select
        ];
    }

    /**
     * @param {IntermediateInput} input Whole number that fits. -0 becomes 0.
     * @returns {any} code that leaves i32
     */
    integerCode (input) {
        const {inputs} = input;
        const binary = instruction => [this.integerCode(inputs.left), this.integerCode(inputs.right), instruction];
        const canUse = (...parts) => parts.every(i => fitsI32(this.indexFact(i)));
        switch (input.opcode) {
        case InputOpcode.CONSTANT:
            return op.i32(+inputs.value);
        case InputOpcode.LIST_LENGTH: {
            const {length, prepare} = this.listLocals(inputs.list);
            return [prepare, op.get(length)];
        }
        case InputOpcode.VAR_GET: {
            const key = variableKey(inputs.variable);
            if (this.state.whole.has(key)) return op.get(this.wholeLocal(key));
            const value = this.readVariable(inputs.variable);
            this.state.whole.add(key);
            return [value, TO_I32, op.tee(this.wholeLocal(key))];
        }
        case InputOpcode.PROCEDURE_ARGUMENT: {
            const local = this.argumentIntegers[inputs.index];
            if (typeof local === 'number') return op.get(local);
            break;
        }
        case InputOpcode.CAST_NUMBER:
        case InputOpcode.CAST_NUMBER_OR_NAN:
        case InputOpcode.CAST_NUMBER_INDEX:
            return (
                this.booleanAsInteger(inputs.target) || this.letterAsInteger(inputs.target) ||
                this.integerCode(inputs.target)
            );
        case InputOpcode.OP_ADD:
            if (canUse(inputs.left, inputs.right)) return binary(op.i32add);
            break;
        case InputOpcode.OP_SUBTRACT:
            if (canUse(inputs.left, inputs.right)) return binary(op.i32sub);
            break;
        case InputOpcode.OP_MULTIPLY:
            if (canUse(inputs.left, inputs.right)) return binary(op.i32mul);
            break;
        case InputOpcode.OP_FLOOR: {
            // Shifting to the right rounds down
            const target = inputs.value.opcode === InputOpcode.CAST_NUMBER ? inputs.value.inputs.target : inputs.value;
            if (target.opcode === InputOpcode.OP_DIVIDE && canUse(target.inputs.left, target.inputs.right)) {
                const {left, right} = target.inputs;
                const {low, high} = this.factOf(right);
                const shift = Math.log2(low);
                if (low === high && Number.isInteger(shift)) {
                    return [this.integerCode(left), op.i32(shift), op.i32shrs];
                }
                if (low > 0 && this.indexFact(left).low >= 0) {
                    return [this.integerCode(left), this.integerCode(right), op.i32divu];
                }
            }
            break;
        }
        case InputOpcode.OP_MOD:
            if (canUse(inputs.left, inputs.right) && this.indexFact(inputs.right).low > 0) {
                if (this.indexFact(inputs.left).low >= 0) return binary(op.i32remu);
                const divisor = this.temporary(I32);
                const result = this.temporary(I32);
                return [
                    this.integerCode(inputs.left), this.integerCode(inputs.right), op.tee(divisor), op.i32rems,
                    op.tee(result), op.get(result), op.i32(31), op.i32shrs, op.get(divisor), op.i32and, op.i32add
                ];
            }
            break;
        }
        return [this.number(input), TO_I32];
    }

    /**
     * @param {any} node
     * @returns {boolean} true if running node has to be noted for STATUS_IDLE
     */
    canChange (node) {
        return this.canBeIdle && this.analysis.effectsOf(node).changes;
    }

    /**
     * @param {any} node
     * @returns {any} code to run before node. See STATUS_IDLE.
     */
    noteChanges (node) {
        if (this.canBeIdle && node.opcode === StackOpcode.VAR_SET && !node.inputs.variable.isCloud) {
            // Setting a variable to the value it already has is not a change. See stacked()
            return this.noteChanges(node.inputs.value);
        }
        if (this.state.isBusy || !this.canChange(node)) return [];
        this.state.isBusy = true;
        return [op.i32(1), op.set(this.busy)];
    }

    // --- Atoms ---

    /**
     * @param {any} code
     * @returns {Atom}
     */
    atom (code) {
        return {code, first: -1, last: -1};
    }

    /**
     * Make code from atoms.
     * @param {Atom[]} atoms
     * @param {number} [startPlace] Resuming at this place starts at the first atom,
     * @param {any} [startCode] after running this.
     * @returns {any} code
     */
    assemble (atoms, startPlace = -1, startCode = []) {
        const resumable = this.canResume ? atoms.filter(i => i.first !== -1) : [];
        if (resumable.length === 0) return atoms.map(i => i.code);
        if (startPlace === -1 && resumable.length === 1 && atoms[0] === resumable[0]) {
            return atoms.map(i => i.code);
        }

        const labels = resumable.map(() => new Label());
        /** @type {any} */
        let jumps = resumable.map((atom, i) => (
            i === resumable.length - 1 ?
                op.br(labels[i]) :
                [op.get(this.place), op.i32(atom.last), op.i32les, op.brIf(labels[i])]
        ));
        if (startPlace !== -1) {
            jumps = [
                op.get(this.place), op.i32(startPlace), op.i32eq,
                op.if(VOID, [op.i32(0), op.set(this.place), startCode], jumps)
            ];
        }
        // Each of these ends one of the blocks that the code starts with. They are not nested arrays, because there can
        // be thousands of them.
        const code = [];
        for (let i = resumable.length - 1; i >= 0; i--) code.push(op.start(labels[i]));
        code.push(op.get(this.place), op.ifUnlikely(VOID, jumps));
        for (const atom of atoms) {
            if (atom.first !== -1) code.push(op.end);
            code.push(atom.code);
        }
        return code;
    }

    /**
     * Run a function while collecting what has to run before its result.
     * @template T
     * @param {() => T} callback
     * @returns {[Atom[], T]}
     */
    collect (callback) {
        const before = this.before;
        this.before = [];
        const result = callback();
        const atoms = this.before;
        this.before = before;
        return [atoms, result];
    }

    /**
     * Something that can pause. Call simplifyFacts() before.
     * @param {any} start code that leaves a status
     * @param {any} resume code that leaves a status. Runs instead of start if this is where the function resumes.
     * @param {any} [special] code to run with other statuses than 0
     * @returns {Atom}
     */
    pausable (start, resume, special = []) {
        const place = ++this.places;
        this.state.indexes.clear();
        this.state.numbers.clear();
        this.state.items.clear();
        this.state.texts.clear();
        this.state.positions.clear();
        this.state.isBusy = false;
        return {
            first: place,
            last: place,
            code: [
                this.canResume ? [
                    op.get(this.place),
                    op.ifUnlikely(I32, [
                        op.i32(0), op.set(this.place),
                        this.reloadVariables(this.state, op.i32(place)),
                        resume
                    ], start)
                ] : start,
                op.tee(this.status),
                op.ifUnlikely(VOID, [
                    special,
                    this.storeVariables(this.state.dirty),
                    op.i32(place), op.set(this.place),
                    op.br(this.exitLabel)
                ])
            ]
        };
    }

    /**
     * Pause once.
     * @returns {Atom}
     */
    yieldAtom () {
        const place = ++this.places;
        const flush = this.flush();
        this.state.forgetAll();
        this.state.isBusy = false;
        return {
            first: place,
            last: place,
            code: [
                op.get(this.place), op.i32eqz,
                op.if(VOID, [
                    flush,
                    op.i32(this.canBeIdle ? STATUS_IDLE : STATUS_PAUSED), op.set(this.status),
                    op.i32(place), op.set(this.place),
                    op.br(this.exitLabel)
                ]),
                op.i32(0), op.set(this.place)
            ]
        };
    }

    /**
     * @param {any} condition code that leaves i32, or null if skip is there instead
     * @param {() => Atom[]} makeThen
     * @param {(() => Atom[])} [makeElse]
     * @param {any} [skip] code that branches to skipLabel if the condition is false
     * @param {Label} [skipLabel]
     * @returns {Atom}
     */
    ifAtom (condition, makeThen, makeElse, skip, skipLabel) {
        const stateBefore = this.state;
        this.state = stateBefore.clone();
        const thenAtoms = makeThen();
        const thenState = this.state;
        const lastThen = this.places;
        this.state = stateBefore.clone();
        const elseAtoms = makeElse ? makeElse() : [];
        const {state, endOfA, endOfB} = this.merge(thenState, this.state);
        this.state = state;

        const resumable = this.canResume ? [...thenAtoms, ...elseAtoms].filter(i => i.first !== -1) : [];
        const thenCanResume = thenAtoms.some(i => i.first !== -1);
        const hasElse = elseAtoms.length > 0 || endOfB.length > 0;
        if (skip && resumable.length !== 0) {
            const done = new Label();
            condition = op.block(done, I32,
                    op.block(/** @type {Label} */ (skipLabel), VOID, skip, op.i32(1), op.br(done)),
                    op.i32(0)
                );
        }
        if (skip && resumable.length === 0) {
            const done = new Label();
            const code = op.block(/** @type {Label} */ (skipLabel), VOID,
                skip, this.assemble(thenAtoms), endOfA, hasElse ? op.br(done) : []
            );
            return this.atom(hasElse ? op.block(done, VOID, code, this.assemble(elseAtoms), endOfB) : code);
        }
        return {
            first: resumable.length ? resumable[0].first : -1,
            last: resumable.length ? resumable[resumable.length - 1].last : -1,
            code: [
                resumable.length ? [
                    op.get(this.place),
                    op.ifUnlikely(
                        I32,
                        thenCanResume ? [op.get(this.place), op.i32(lastThen), op.i32les] : op.i32(0),
                        condition
                    )
                ] : condition,
                op.if(
                    VOID,
                    [this.assemble(thenAtoms), endOfA],
                    hasElse ? [this.assemble(elseAtoms), endOfB] : null
                )
            ]
        };
    }

    // --- Inputs ---

    /**
     * @param {IntermediateInput} input
     * @returns {boolean} true if evaluating this input can stop the function early
     */
    canExit (input) {
        // Hats pause before each custom block
        return this.analysis.canExit(input) || (this.isInHat && this.analysis.effectsOf(input).calls.size > 0);
    }

    /**
     * Compile several inputs. If a later one can pause, the values of earlier ones are saved.
     * @param {Array<[IntermediateInput, string]>} inputs Inputs with types, see input()
     * @returns {any[]} code for each of them
     */
    operands (inputs) {
        let lastExit = -1;
        inputs.forEach(([input], i) => {
            if (this.canExit(input)) lastExit = i;
        });
        return inputs.map(([input, type], i) => {
            const code = this.input(input, type);
            if (i >= lastExit || input.opcode === InputOpcode.CONSTANT) return code;
            if (type === 's') {
                // Garbage collection only finds strings that are saved as values, not handles.
                const saved = this.savedTemporary(F64);
                this.before.push(this.atom([boxString(code), op.set(saved)]));
                return lowWord(op.get(saved));
            }
            const saved = this.savedTemporary(type === 'n' || type === 'v' ? F64 : I32);
            this.before.push(this.atom([code, op.set(saved)]));
            return op.get(saved);
        });
    }

    /**
     * @param {IntermediateInput} input
     * @param {string} type n (number), b (boolean), s (string), v (value), i (index), or c (color)
     * @returns {any} code
     */
    input (input, type) {
        switch (type) {
        case 'n': return this.number(input);
        case 'b': return this.boolean(input);
        case 's': return this.string(input);
        case 'v': return this.value(input);
        case 'i': return this.index(input);
        case 'c': return this.color(input);
        }
        throw new Error(`wasm: unknown type ${type}`);
    }

    /**
     * @param {IntermediateInput} a
     * @param {IntermediateInput} b
     * @param {any} instruction
     */
    arithmetic (a, b, instruction) {
        const [left, right] = this.operands([[a, 'n'], [b, 'n']]);
        return [left, right, instruction];
    }

    // --- Parts of numbers ---

    /**
     * Emulators and projects that work with colors take numbers apart like this: floor(x / 256) mod 256. Shifting bits is
     * faster.
     * @param {IntermediateInput} input
     * @returns {{base: IntermediateInput, shift: number, size: number, steps: Array<[any, any]>}|null} The result is made of
     *   this many bits of the base, starting from the one with the number shift. steps are [divisor, null] and [null, modulus]
     *   in the order in which the blocks do them. null if this is something else.
     */
    findBits (input) {
        const {opcode, inputs} = input;
        if (opcode === InputOpcode.CAST_NUMBER) return this.findBits(inputs.target);
        if (opcode === InputOpcode.OP_FLOOR) {
            let {value} = inputs;
            while (value.opcode === InputOpcode.CAST_NUMBER) value = value.inputs.target;
            if (value.opcode !== InputOpcode.OP_DIVIDE) return null;
            const power = powerOfTwo(value.inputs.right);
            if (power === 0) return null;
            const {left} = value.inputs;
            const step = [2 ** power, null];
            const inner = this.findBits(left);
            if (!inner) {
                let target = left;
                while (target.opcode === InputOpcode.CAST_NUMBER) target = target.inputs.target;
                const inside = target.opcode === InputOpcode.OP_MOD ? powerOfTwo(target.inputs.right) : 0;
                // This also works for fractions, because everything that is not a part of the result gets removed.
                if (inside > power) {
                    return {
                        base: target.inputs.left, shift: power, size: inside - power, steps: [[null, 2 ** inside], step]
                    };
                }
                return {base: left, shift: power, size: Infinity, steps: [step]};
            }
            if (inner.size <= power || inner.shift + power > 52) return null;
            return {
                base: inner.base, shift: inner.shift + power, size: inner.size - power, steps: [...inner.steps, step]
            };
        }
        if (opcode === InputOpcode.OP_MOD) {
            const power = powerOfTwo(inputs.right);
            const inner = power === 0 ? null : this.findBits(inputs.left);
            if (!inner) return null;
            return {...inner, size: Math.min(inner.size, power), steps: [...inner.steps, [null, 2 ** power]]};
        }
        return null;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {boolean} true if bits() works for this
     */
    isBits (input) {
        const found = this.findBits(input);
        return !!found && found.size <= 31;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {{prepare: any, isQuick: any, bits: any, slow: any}|null} prepare has to run first. If isQuick leaves 1, bits
     *   leaves the result as i32. slow always works and leaves f64. null if input isn't something for findBits().
     */
    bits (input) {
        const found = this.findBits(input);
        if (!found || found.size > 31) return null;
        const {base, shift, size, steps} = found;
        const number = this.temporary(F64);
        const slow = steps.map(([divisor, modulus], i) => (
            divisor === null ? [
                op.f64(modulus), op.call(this.generator.use('mod')),
                i === steps.length - 1 ? [] : op.call(this.generator.use('nanToZero'))
            ] : [op.f64(1 / divisor), op.f64mul, op.f64floor]
        ));
        return {
            prepare: [this.number(base), op.set(number)],
            // Not for -0, negative numbers, and NaN because the first bit is the sign
            isQuick: [op.get(number), op.i64reinterpret, op.i64(BITS_OF_2_63), op.i64ltu],
            bits: [
                op.get(number), op.i64truncs, op.i64(BigInt(shift)), op.i64shru, op.i32wrap,
                op.i32((2 ** size) - 1), op.i32and
            ],
            slow: [op.get(number), slow]
        };
    }

    // --- Calculating things before a loop ---

    /**
     * @param {IntermediateInput} input
     * @returns {string|null} The same for all inputs that do the same calculation with the same variables, arguments of the
     *   current custom block, and constants. null if there is anything else in it.
     */
    repeatKey (input) {
        const {opcode, inputs} = input;
        switch (opcode) {
        case InputOpcode.CONSTANT:
            if (typeof inputs.value === 'object') return null;
            return `${typeof inputs.value} ${Object.is(inputs.value, -0) ? '-0' : JSON.stringify(`${inputs.value}`)}`;
        case InputOpcode.VAR_GET:
            return variableKey(inputs.variable);
        case InputOpcode.PROCEDURE_ARGUMENT:
            return `${this.argumentPrefix}${inputs.index}`;
        case InputOpcode.CAST_NUMBER: {
            if (inputs.target.opcode !== InputOpcode.LIST_GET) return this.repeatKey(inputs.target);
            const {list, index} = inputs.target.inputs;
            const key = this.isStableIndex(index) ? this.repeatKey(this.withoutIndexCast(index)) : null;
            return key && `item ${listKey(list)} ${key}`;
        }
        }
        if (!ARITHMETIC.has(opcode) && !COSTLY.has(opcode)) return null;
        const parts = inputs.value ? [inputs.value] : [inputs.left, inputs.right];
        const keys = [];
        for (const part of parts) {
            const key = this.repeatKey(part);
            if (key === null) return null;
            keys.push(key);
        }
        return `${opcode}(${keys.join(', ')})`;
    }

    /**
     * @param {IntermediateInput} index
     * @returns {boolean} false if this could be a random index, so that using it twice is something else than using it once
     */
    isStableIndex (index) {
        if (index.opcode === InputOpcode.CONSTANT) return !/^(random|any)$/.test(`${index.inputs.value}`);
        return !this.generator.textUses.hasRandom || this.isNumericIndex(index);
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves the result if it was calculated before the current loop, otherwise null
     */
    repeatedInput (input) {
        if (this.state.repeated.size === 0 || (
            !COSTLY.has(input.opcode) && !ARITHMETIC.has(input.opcode) && !isNumberOfItem(input)
        )) return null;
        const known = this.repeatKeys.get(input);
        const key = known && this.state.repeated.has(known) ? known : this.repeatKey(input);
        if (key === null || !this.state.repeated.has(key)) return null;
        return op.get(/** @type {any} */ (this.repeated.get(key)).local);
    }

    /**
     * Find calculations that each iteration of a loop would repeat with the same result.
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @param {(key: string) => boolean} isConstant false for variables and lists that could change
     * @returns {string[]} Keys in this.repeated. Those that are parts of others come first.
     */
    findRepeated (nodes, inlined, isConstant) {
        /** @typedef {{input: IntermediateInput, variables: Set<string>, isCostly: boolean, size: number}} Constant */
        const found = new Map();
        /** The arguments of these are different for each call. */
        let isInlined = false;
        /**
         * Variables that change in the loop, but were set to something that is the same in each iteration. The inputs only
         * have variables in them that don't change.
         * @type {Map<string, Constant>}
         */
        let known = new Map();

        /**
         * @param {IntermediateInput} input
         * @returns {Constant|null} null if the result can be different in each iteration
         */
        const check = input => {
            const {opcode, inputs} = input;
            if (opcode === InputOpcode.CONSTANT) {
                return typeof inputs.value === 'object' ? null : {input, variables: new Set(), isCostly: false, size: 1};
            }
            if (opcode === InputOpcode.PROCEDURE_ARGUMENT) {
                return isInlined ? null : {input, variables: new Set(), isCostly: false, size: 1};
            }
            if (opcode === InputOpcode.VAR_GET) {
                const key = variableKey(inputs.variable);
                if (isConstant(key)) return {input, variables: new Set([key]), isCostly: false, size: 1};
                return known.get(key) || null;
            }
            if (isNumberOfItem(input)) {
                const {list, index} = inputs.target.inputs;
                const constant = check(this.withoutIndexCast(index));
                if (constant === null || !this.isStableIndex(index)) return null;
                const result = {variables: new Set([...constant.variables, listKey(list)]), isCostly: true, size: constant.size + 1};
                if (!isConstant(listKey(list)) || result.size > MAX_REPEATED_SIZE) {
                    add(this.withoutIndexCast(index), constant);
                    return null;
                }
                if (constant.input === this.withoutIndexCast(index)) return {...result, input};
                const target = new IntermediateInput(InputOpcode.LIST_GET, inputs.target.type, {list, index: constant.input});
                return {...result, input: new IntermediateInput(opcode, input.type, {target})};
            }
            if (opcode === InputOpcode.CAST_NUMBER) {
                const target = check(inputs.target);
                if (target === null || target.input === inputs.target) return target && {...target, input};
                return {...target, input: new IntermediateInput(opcode, input.type, {target: target.input})};
            }
            if (!ARITHMETIC.has(opcode) && !COSTLY.has(opcode)) {
                visitParts(input);
                return null;
            }
            const names = inputs.value ? ['value'] : ['left', 'right'];
            const parts = names.map(name => check(inputs[name]));
            if (parts.includes(null)) {
                parts.forEach((part, i) => {
                    if (part !== null) add(inputs[names[i]], part);
                });
                return null;
            }
            const constants = /** @type {Constant[]} */ (parts);
            const isSame = constants.every((part, i) => part.input === inputs[names[i]]);
            const result = {
                input: isSame ? input : new IntermediateInput(opcode, input.type, {
                    ...inputs, ...Object.fromEntries(constants.map((part, i) => [names[i], part.input]))
                }),
                variables: new Set(constants.flatMap(part => [...part.variables])),
                isCostly: constants.some(part => part.isCostly) || (COSTLY.has(opcode) && !(
                    // Browsers do that for divisions by constants.
                    opcode === InputOpcode.OP_DIVIDE && isPowerOfTwo(inputs.right)
                )),
                size: constants.reduce((size, part) => size + part.size, 1)
            };
            if (result.size <= MAX_REPEATED_SIZE) return result;
            constants.forEach((part, i) => add(inputs[names[i]], part));
            return null;
        };
        /**
         * @param {IntermediateInput} node Where the result is used
         * @param {Constant} constant from check(node)
         */
        const add = (node, {input, variables, isCostly}) => {
            if (!isCostly) return;
            while (input.opcode === InputOpcode.CAST_NUMBER && !isNumberOfItem(input)) input = input.inputs.target;
            while (node.opcode === InputOpcode.CAST_NUMBER && !isNumberOfItem(node)) node = node.inputs.target;
            const key = /** @type {string} */ (this.repeatKey(input));
            if (!found.has(key) && !this.state.repeated.has(key)) {
                if (found.size >= MAX_CONSTANTS_PER_LOOP) return;
                found.set(key, variables);
                if (!this.repeated.has(key)) this.repeated.set(key, {local: this.func.local(F64), input});
            }
            if (node !== input) this.repeatKeys.set(node, key);
        };
        /** @param {any} node Something that is about to change variables */
        const forgetVariables = node => {
            if (known.size === 0) return;
            const effects = this.analysis.effectsOf(node);
            for (const key of effects.sets) known.delete(key);
            for (const variant of effects.calls) {
                const {writes, writesAll} = this.analysis.procedure(variant);
                for (const key of writes) known.delete(key);
                if (writesAll) known.clear();
            }
            if (effects.writesAll) known.clear();
        };
        const visitParts = node => {
            const {inputs, opcode} = node;
            if (opcode === StackOpcode.VAR_SET && !isInlined) {
                const constant = check(inputs.value);
                if (constant) add(inputs.value, constant);
                forgetVariables(node);
                if (constant) known.set(variableKey(inputs.variable), constant);
                return;
            }
            if (opcode === StackOpcode.CONTROL_IF_ELSE) {
                // The other parts might rarely run.
                visit(inputs.condition);
                forgetVariables(node);
                return;
            }
            const isLoop = LOOPS.has(opcode);
            if (isLoop) forgetVariables(node);
            for (const name in inputs) visit(inputs[name]);
            for (const name of ['arguments', 'inputs']) {
                if (inputs[name] && typeof inputs[name] === 'object') {
                    for (const part in inputs[name]) visit(inputs[name][part]);
                }
            }
            if (isLoop || node instanceof IntermediateStackBlock) forgetVariables(node);
        };
        const visit = node => {
            if (node instanceof IntermediateStack) {
                node.blocks.forEach(visitParts);
            } else if (node instanceof IntermediateInput) {
                const constant = check(node);
                if (constant) add(node, constant);
            }
        };
        for (const node of nodes) {
            if (node instanceof IntermediateStackBlock) visitParts(node);
            else visit(node);
        }
        isInlined = true;
        known = new Map();
        for (const variant of inlined) visit(this.generator.procedures[variant].stack);
        for (const [key, variables] of found) this.state.repeated.set(key, variables);
        return [...found.keys()];
    }

    /**
     * @param {any[]} nodes
     * @returns {Set<string>|null} Keys of all lists whose items could change while these run, null if that isn't known
     */
    listsChangedBy (nodes) {
        const result = new Set();
        for (const node of nodes) {
            const effects = this.analysis.effectsOf(node);
            for (const info of [effects, ...[...effects.calls].map(i => this.analysis.procedure(i))]) {
                if (info.readsAll || info.writesAll) return null;
                for (const key of info.changedLists) result.add(key);
            }
        }
        return result;
    }

    /**
     * @param {VariableState} state The current values of all variables in it are in local variables.
     * @param {Iterable<string>} keys from this.repeated
     * @returns {any} code
     */
    calculateRepeated (state, keys) {
        const old = this.state;
        this.state = state.clone();
        this.state.repeated.clear();
        const code = [];
        for (const key of keys) {
            const {local, input} = /** @type {any} */ (this.repeated.get(key));
            code.push(this.number(input), op.set(local));
            this.state.repeated.set(key, /** @type {any} */ (state.repeated.get(key)));
        }
        this.state = old;
        return code;
    }

    /**
     * @param {IntermediateInput} input
     * @returns {number} How many times calculating this has to check whether something is a number.
     */
    countChecks (input) {
        const {inputs} = input;
        if (input.opcode === InputOpcode.CAST_NUMBER) {
            if (this.constantOf(inputs.target) || inputs.target.opcode === InputOpcode.OP_LETTER_OF) return 0;
            const isCertain = this.isAlways(inputs.target, InputType.NUMBER | InputType.BOOLEAN);
            return (isCertain ? 0 : 1) + (ARITHMETIC.has(inputs.target.opcode) ? this.countChecks(inputs.target) : 0);
        }
        if (!ARITHMETIC.has(input.opcode)) return 0;
        if (inputs.value) return this.countChecks(inputs.value);
        return this.countChecks(inputs.left) + this.countChecks(inputs.right);
    }

    /**
     * Convert something that often is a number, but not this time.
     * @param {IntermediateInput} input
     * @param {any} value code that leaves its value
     * @returns {any} code that leaves f64
     */
    toNumber (input, value) {
        const {inputs} = input;
        if (
            input.opcode === InputOpcode.LIST_GET && isRepeatable(inputs.index) &&
            !this.generator.textUses.fractions.has(listUse(inputs.list.name))
        ) {
            const index = this.isolated(() => this.value(this.withoutIndexCast(inputs.index)));
            const isSpelled = this.generator.textUses.spelled.has(listUse(inputs.list.name));
            const func = this.generator.use(isSpelled ? 'itemToNumber' : 'spelledItemToNumber');
            return [this.list(inputs.list).pointer, index, value, op.call(func)];
        }
        return [value, op.call(this.generator.use('toNumber'))];
    }

    /**
     * Calculate something as if everything was a number. As values that are not numbers are NaN, the result is NaN if
     * that was wrong. Then do it again with conversions.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves f64
     */
    speculate (input) {
        /** @type {Map<IntermediateInput, number>} Local variables with the values of things that should only run once */
        const values = new Map();
        const once = (node, code) => {
            const local = this.temporary(F64);
            values.set(node, local);
            return [code, op.tee(local)];
        };
        const combine = (node, callback) => {
            const {inputs} = node;
            const operands = inputs.value ? callback(inputs.value) : [callback(inputs.left), callback(inputs.right)];
            return [operands, this.instruction(node)];
        };

        /** Expensive parts of the calculation. Their results don't have to be calculated again unless they are NaN. */
        const expensive = new Map();
        const quick = node => {
            const repeated = this.repeatedInput(node);
            if (repeated) return repeated;
            if (ARITHMETIC.has(node.opcode)) {
                const integer = this.integer(node, false);
                if (integer) return once(node, [integer, op.f64converts]);
                if (this.isBits(node)) return once(node, this.number(node));
                if (node === input || !EXPENSIVE.has(node.opcode)) return combine(node, quick);
                const local = this.temporary(F64);
                expensive.set(node, local);
                return [combine(node, quick), op.tee(local)];
            }
            if (node.opcode === InputOpcode.CAST_NUMBER) {
                const {target} = node.inputs;
                if (this.constantOf(target)) return this.number(node);
                if (ARITHMETIC.has(target.opcode)) return quick(target);
                if (!this.isAlways(target, InputType.BOOLEAN) && target.opcode !== InputOpcode.OP_LETTER_OF) {
                    const known = this.isAlways(target, InputType.NUMBER) ? null : this.knownNumber(target);
                    if (known) return known;
                    if (target.opcode === InputOpcode.VAR_GET || target.opcode === InputOpcode.PROCEDURE_ARGUMENT) {
                        return this.value(target);
                    }
                    // Doing everything twice for each of these would be slow.
                    if (target.opcode === InputOpcode.LIST_GET && this.generator.hasTextItems(target.inputs.list)) {
                        return once(node, this.number(node));
                    }
                    return once(target, target.opcode === InputOpcode.LIST_GET ? this.listGet(target, true) : this.value(target));
                }
            }
            if (node.opcode === InputOpcode.CONSTANT) return this.number(node);
            return once(node, this.number(node));
        };
        const exact = node => {
            const local = values.get(node);
            if (typeof local === 'number') return op.get(local);
            const known = expensive.get(node);
            if (typeof known === 'number') {
                return [op.get(known), op.get(known), op.f64eq, op.if(F64, op.get(known), combine(node, exact))];
            }
            const repeated = this.repeatedInput(node);
            if (repeated) return repeated;
            if (ARITHMETIC.has(node.opcode)) return combine(node, exact);
            if (node.opcode === InputOpcode.CAST_NUMBER) {
                const {target} = node.inputs;
                if (this.constantOf(target)) return this.number(node);
                if (this.isAlways(target, InputType.NUMBER)) return exact(target);
                if (this.isAlways(target, InputType.NUMBER_OR_NAN)) {
                    return [exact(target), op.call(this.generator.use('nanToZero'))];
                }
                const known = this.knownNumber(target);
                if (known) return known;
                return this.toNumber(target, exact(target));
            }
            // Variables were already loaded.
            return this.value(node);
        };

        const result = this.temporary(F64);
        const quickCode = quick(input);
        return [
            quickCode, op.tee(result), op.get(result), op.f64eq,
            op.ifLikely(F64, op.get(result), exact(input))
        ];
    }

    /**
     * @param {IntermediateInput} input Something from ARITHMETIC
     * @returns {any} code that turns the values of its inputs into its result
     */
    instruction (input) {
        const {generator} = this;
        switch (input.opcode) {
        case InputOpcode.OP_ADD: return op.f64add;
        case InputOpcode.OP_SUBTRACT: return op.f64sub;
        case InputOpcode.OP_MULTIPLY: return op.f64mul;
        case InputOpcode.OP_DIVIDE: return op.f64div;
        case InputOpcode.OP_MOD:
            this.usedModulo = true;
            if (isPowerOfTwo(input.inputs.right)) {
                // Everything here is exact except for the subtraction, which is only rounded once like the real result.
                const divisor = +input.inputs.right.inputs.value;
                const number = this.temporary(F64);
                const result = this.temporary(F64);
                return [
                    op.drop, op.tee(number),
                    op.get(number), op.f64(1 / divisor), op.f64mul, op.f64floor, op.f64(divisor), op.f64mul,
                    op.f64sub, op.tee(result),
                    // The remainder of negative numbers can be -0.
                    op.f64(0), op.get(number), op.f64copysign,
                    op.get(result), op.f64(0), op.f64ne, op.select
                ];
            }
            if (isShortDivisor(input.inputs.right)) {
                // Same as the most frequent cases of the function, but less has to be checked.
                const divisor = +input.inputs.right.inputs.value;
                const number = this.temporary(F64);
                const result = this.temporary(F64);
                const otherwise = [op.get(number), op.f64(divisor), op.call(generator.use('mod'))];
                const isSmall = [op.f64(divisor * (2 ** 26)), op.f64lt, op.i32and];
                if (Number.isInteger(divisor)) {
                    return [
                        op.drop, op.tee(number),
                        op.get(number), op.f64(divisor), op.f64div, op.f64floor, op.f64(divisor), op.f64mul,
                        op.f64sub, op.tee(result), op.f64(0), op.f64gt,
                        op.get(number), op.f64abs, isSmall,
                        op.if(F64, op.get(result), otherwise)
                    ];
                }
                const quotient = this.temporary(F64);
                const product = divisor * ((2 ** 27) + 1);
                const high = product - (product - divisor);
                return [
                    op.drop, op.tee(number),
                    op.get(number), op.f64(divisor), op.f64div, op.f64trunc, op.tee(quotient),
                    op.f64(high), op.f64mul, op.f64sub,
                    op.get(quotient), op.f64(divisor - high), op.f64mul, op.f64sub, op.tee(result), op.f64(0), op.f64gt,
                    op.get(number), op.f64(0), op.f64gt, op.i32and,
                    op.get(number), isSmall,
                    op.if(F64, op.get(result), otherwise)
                ];
            }
            return op.call(generator.use('mod'));
        case InputOpcode.OP_ABS: return op.f64abs;
        case InputOpcode.OP_FLOOR: return op.f64floor;
        case InputOpcode.OP_CEILING: return op.f64ceil;
        case InputOpcode.OP_SQRT: return op.f64sqrt;
        case InputOpcode.OP_ROUND: {
            // Same as the function
            const number = this.temporary(F64);
            const floor = this.temporary(F64);
            return [
                op.tee(number), op.f64floor, op.tee(floor),
                op.f64(1), op.f64(0), op.get(number), op.get(floor), op.f64sub, op.f64(0.5), op.f64ge, op.select,
                op.f64add, op.get(number), op.f64copysign
            ];
        }
        case InputOpcode.OP_SIN:
        case InputOpcode.OP_COS: {
            const {angles, sines, cosines} = generator.analysis;
            const angle = angles.get(input) || generator.analysis.addAngle(input);
            return generator.store.trigSlots.code(
                generator, angle, input.opcode === InputOpcode.OP_COS, sines.has(angle) && cosines.has(angle),
                this.temporary(F64)
            );
        }
        }
        throw new Error(`wasm: ${input.opcode} is not arithmetic`);
    }

    /**
     * @param {IntermediateInput} input
     * @returns {boolean} true if this is text like ".0", which projects add to numbers to get decimals from "pick random"
     */
    isPointZero (input) {
        const constant = this.constantOf(input);
        return !!constant && /^\.0+$/.test(`${constant.inputs.value}`);
    }

    /**
     * Which representation an input naturally has.
     * @param {IntermediateInput} input
     * @returns {'n'|'b'|'s'|'v'}
     */
    kind (input) {
        switch (input.opcode) {
        case InputOpcode.VAR_GET:
        case InputOpcode.LIST_GET:
        case InputOpcode.PROCEDURE_ARGUMENT:
        case InputOpcode.PROCEDURE_CALL:
        case InputOpcode.COMPATIBILITY_LAYER:
        case InputOpcode.ADDON_CALL:
            return this.isAlways(input, InputType.NUMBER_OR_NAN) ? 'n' : 'v';
        case InputOpcode.CONSTANT:
            if (typeof input.inputs.value === 'number') return 'n';
            if (typeof input.inputs.value === 'boolean') return 'b';
            return 's';
        case InputOpcode.NOP:
            return 's';
        }
        const definition = blocks.inputs[input.opcode];
        if (definition) return /** @type {any} */ (definition.result);
        if (input.isAlwaysType(InputType.NUMBER_OR_NAN)) return 'n';
        if (input.isAlwaysType(InputType.BOOLEAN)) return 'b';
        if (input.isAlwaysType(InputType.STRING)) return 's';
        return 'v';
    }

    /**
     * Compile an input whose value is a number. Can be NaN if the input's type says so.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves f64
     */
    number (input) {
        return this.lookAt(input, () => this.numberCode(input));
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any}
     */
    numberCode (input) {
        const {inputs} = input;
        const {generator} = this;
        const repeated = this.repeatedInput(input);
        if (repeated) return repeated;
        if (ARITHMETIC.has(input.opcode)) {
            const integer = this.integer(input, false);
            if (integer) return [integer, op.f64converts];
            const bits = this.bits(input);
            if (bits) {
                return [
                    bits.prepare, bits.isQuick, op.ifLikely(F64, [bits.bits, op.f64converts], bits.slow)
                ];
            }
            if (
                this.countChecks(input) > 1 &&
                // Those can change what was already used in the first calculation
                this.analysis.effectsOf(input).calls.size === 0 &&
                !this.analysis.canExit(input)
            ) {
                return this.speculate(input);
            }
            if (inputs.value) return [this.number(inputs.value), this.instruction(input)];
            return this.arithmetic(inputs.left, inputs.right, this.instruction(input));
        }
        if (FUNCTIONS.has(input.opcode)) {
            // Many projects have blocks like "ln of 2" in their loops.
            const constant = this.constantOf(withoutNumberCast(inputs.value));
            if (constant) return op.f64(FUNCTIONS.get(input.opcode)(Cast.toNumber(constant.inputs.value)));
        }
        switch (input.opcode) {
        case InputOpcode.CONSTANT:
            return op.f64(+inputs.value);

        case InputOpcode.CAST_NUMBER: {
            const {target} = inputs;
            const constant = this.constantOf(target);
            if (constant) return op.f64(Cast.toNumber(constant.inputs.value));
            const integer = this.booleanAsInteger(target) || this.letterAsInteger(target);
            if (integer) return [integer, op.f64convertu];
            if (this.isAlways(target, InputType.NUMBER)) return this.number(target);
            const isNumberOrNaN = this.isAlways(target, InputType.NUMBER_OR_NAN);
            const known = isNumberOrNaN ? null : this.knownNumber(target);
            if (known) return known;
            if (target.opcode === InputOpcode.OP_JOIN && this.isPointZero(target.inputs.right)) {
                const left = target.inputs.left.opcode === InputOpcode.CAST_STRING ?
                    target.inputs.left.inputs.target : target.inputs.left;
                if (this.isAlways(left, InputType.NUMBER_OR_NAN)) {
                    // The text of all other numbers already has a point, an exponent or letters, so it becomes 0.
                    const number = this.temporary(F64);
                    return [
                        this.number(left), op.tee(number), op.f64(0), op.f64add, op.f64(0),
                        op.get(number), op.f64trunc, op.get(number), op.f64eq,
                        op.get(number), op.f64abs, op.f64(1e21), op.f64lt, op.i32and, op.select
                    ];
                }
            }
            const code = isNumberOrNaN ? this.number(target) : (
                target.opcode === InputOpcode.LIST_GET ? this.listGet(target, true) : this.value(target)
            );
            const temporary = this.temporary(F64);
            if (isNumberOrNaN) {
                return [
                    code, op.tee(temporary),
                    op.f64(0),
                    op.get(temporary), op.get(temporary), op.f64eq,
                    op.select
                ];
            }
            return [
                code, op.tee(temporary),
                op.get(temporary), op.f64eq,
                op.ifLikely(F64, op.get(temporary), this.toNumber(target, op.get(temporary)))
            ];
        }
        case InputOpcode.CAST_NUMBER_OR_NAN: {
            const {target} = inputs;
            if (this.isAlways(target, InputType.NUMBER_OR_NAN)) return this.number(target);
            if (this.kind(target) === 'b') return [this.boolean(target), op.f64convertu];
            return [this.value(target), op.call(generator.use('toNumberOrNaN'))];
        }
        case InputOpcode.CAST_NUMBER_INDEX:
            return [this.index(input), op.f64converts];

        case InputOpcode.OP_TAN: return [this.number(inputs.value), op.call(generator.js('tan'))];
        case InputOpcode.OP_ASIN: return this.degrees(inputs.value, 'asin');
        case InputOpcode.OP_ACOS: return this.degrees(inputs.value, 'acos');
        case InputOpcode.OP_ATAN: return this.degrees(inputs.value, 'atan');
        case InputOpcode.OP_POW_E: return [this.number(inputs.value), op.call(generator.js('exp'))];
        case InputOpcode.OP_POW_10: return [this.number(inputs.value), op.call(generator.use('pow10'))];
        case InputOpcode.OP_LOG_E: return [this.number(inputs.value), op.call(generator.js('log'))];
        case InputOpcode.OP_LOG_10:
            return [this.number(inputs.value), op.call(generator.js('log')), op.f64(Math.LN10), op.f64div];

        case InputOpcode.OP_RANDOM: {
            if (!inputs.useInts && !inputs.useFloats) {
                if (containsPoint(inputs.low) || containsPoint(inputs.high)) {
                    // toType() would change constants, but this can run more than once.
                    const [low, high] = [inputs.low, inputs.high].map(target => (
                        new IntermediateInput(InputOpcode.CAST_NUMBER, InputType.NUMBER, {target})
                    ));
                    return [this.operands([[low, 'n'], [high, 'n']]), op.call(generator.use('pickRandomFloat'))];
                }
                return [this.operands([[inputs.low, 'v'], [inputs.high, 'v']]), op.call(generator.use('pickRandom'))];
            }
            const [low, high] = this.operands([[inputs.low, 'n'], [inputs.high, 'n']]);
            const lowLocal = this.temporary(F64);
            const highLocal = this.temporary(F64);
            const random = op.call(generator.use('random'));
            const start = [low, op.set(lowLocal), high, op.set(highLocal)];
            if (inputs.useInts) {
                return [
                    start, op.get(lowLocal),
                    random, op.get(highLocal), op.f64(1), op.f64add, op.get(lowLocal), op.f64sub,
                    op.f64mul, op.f64floor, op.f64add
                ];
            }
            return [
                start,
                random, op.get(highLocal), op.get(lowLocal), op.f64sub, op.f64mul,
                op.get(lowLocal), op.f64add
            ];
        }

        case InputOpcode.SENSING_MOUSE_X:
            this.generator.store.usesMouse = true;
            return [op.i32(0), op.f64load(L.MOUSE_X)];
        case InputOpcode.SENSING_MOUSE_Y:
            this.generator.store.usesMouse = true;
            return [op.i32(0), op.f64load(L.MOUSE_Y)];

        case InputOpcode.SENSING_TIMER_GET:
            return [
                op.i32(0), op.i32load(L.TIMER_PAUSED),
                op.ifUnlikely(
                    F64, this.jsInput(input),
                    [op.i32(0), op.f64load(L.NOW), op.i32(0), op.f64load(L.TIMER_START), op.f64sub, op.f64(1000), op.f64div]
                )
            ];

        case InputOpcode.OP_LENGTH: {
            const known = this.knownText(inputs.string);
            if (known) return [op.get(known.length), op.f64converts];
            // No need to make a string only to get its length
            const parts = this.joinedParts(inputs.string);
            const handles = this.operands(parts.map(i => [i, 's']));
            return [
                parts.length === 0 ? op.i32(0) : [],
                handles.map((handle, i) => [
                    stringEntry(handle), op.i32load(L.STRING_LENGTH), i === 0 ? [] : op.i32add
                ]),
                op.f64converts
            ];
        }

        case InputOpcode.LIST_LENGTH: {
            const {length, prepare} = this.listLocals(inputs.list);
            return [prepare, op.get(length), op.f64converts];
        }
        case InputOpcode.LIST_INDEX_OF: {
            const item = this.value(inputs.item);
            return [this.list(inputs.list).pointer, item, op.call(generator.use('listFind')), op.f64converts];
        }
        }

        const kind = this.kind(input);
        if (kind === 'b') return [this.boolean(input), op.f64convertu];
        if (kind === 'n') {
            return blocks.inputs[input.opcode] ? this.jsInput(input) : this.value(input);
        }
        return [this.value(input), op.call(generator.use('toNumberOrNaN'))];
    }

    /**
     * @param {IntermediateInput} value
     * @param {string} func
     */
    degrees (value, func) {
        return [
            this.number(value), op.call(this.generator.js(func)), op.f64(180), op.f64mul, op.f64(Math.PI), op.f64div
        ];
    }

    /**
     * Compile an input used as index. Decimals are cut off, and what is too big ends up as a very big index.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32
     */
    index (input) {
        const integer = this.integer(input, true);
        if (integer) return integer;
        if (input.opcode === InputOpcode.CONSTANT) {
            const value = Math.trunc(+input.inputs.value) || 0;
            return op.i32(Math.max(-(2 ** 31), Math.min((2 ** 31) - 1, value)));
        }
        if (input.opcode === InputOpcode.CAST_NUMBER_INDEX) {
            const {target} = input.inputs;
            const kind = this.kind(target);
            if (kind === 'b') return this.boolean(target);
            if (kind === 'n') return [this.number(target), op.i32truncs];
            return [this.number(target.toType(InputType.NUMBER)), op.i32truncs];
        }
        return [this.number(input), op.i32truncs];
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32: 0 or 1
     */
    boolean (input) {
        return this.lookAt(input, () => this.booleanCode(input));
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any}
     */
    booleanCode (input) {
        const {inputs} = input;
        const {generator} = this;
        switch (input.opcode) {
        case InputOpcode.CONSTANT:
            return op.i32(Cast.toBoolean(inputs.value) ? 1 : 0);

        case InputOpcode.CAST_BOOLEAN: {
            const {target} = inputs;
            const kind = this.kind(target);
            if (kind === 'b') return this.boolean(target);
            // NaN is false
            if (kind === 'n') return [this.number(target), op.f64abs, op.f64(0), op.f64gt];
            return [this.value(target), op.call(generator.use('toBoolean'))];
        }

        case InputOpcode.OP_NOT:
            return [this.boolean(inputs.operand), op.i32eqz];
        case InputOpcode.OP_AND:
        case InputOpcode.OP_OR: {
            const isAnd = input.opcode === InputOpcode.OP_AND;
            const left = this.boolean(inputs.left);
            if (this.canExit(inputs.right)) {
                const result = this.savedTemporary(I32);
                this.before.push(this.atom([left, op.set(result)]));
                this.before.push(this.ifAtom([op.get(result), isAnd ? [] : op.i32eqz], () => {
                    const [atoms, code] = this.collect(() => this.boolean(inputs.right));
                    return [...atoms, this.atom([code, op.set(result)])];
                }));
                return op.get(result);
            }
            // The right side only runs sometimes, so not everything it does to variables is certain after it.
            const stateBefore = this.state.clone();
            const rightValue = this.boolean(inputs.right);
            const {state, endOfA, endOfB: skipped} = this.merge(this.state, stateBefore);
            // Custom blocks that are written into this function can set variables.
            const right = [rightValue, endOfA];
            this.state = state;
            return isAnd ?
                [left, op.if(I32, right, [skipped, op.i32(0)])] :
                [left, op.if(I32, [skipped, op.i32(1)], right)];
        }

        case InputOpcode.OP_EQUALS:
            return (
                this.equalsLetter(inputs.left, inputs.right) ||
                this.equalsLetter(inputs.right, inputs.left) ||
                this.compare(inputs.left, inputs.right, op.f64eq, 'equal')
            );
        case InputOpcode.OP_LESS:
            return (
                this.isNotEmpty(inputs.right, inputs.left) ||
                this.compare(inputs.left, inputs.right, op.f64lt, 'less')
            );
        case InputOpcode.OP_GREATER:
            return (
                this.isNotEmpty(inputs.left, inputs.right) ||
                this.compare(inputs.left, inputs.right, op.f64gt, 'greater')
            );

        case InputOpcode.SENSING_MOUSE_DOWN:
            this.generator.store.usesMouse = true;
            return [op.i32(0), op.i32load(L.MOUSE_DOWN)];

        case InputOpcode.OP_CONTAINS: {
            const {contains} = inputs;
            const other = contains.opcode === InputOpcode.CAST_STRING ? contains.inputs.target : contains;
            if (other.opcode === InputOpcode.OP_LETTER_OF && !this.hasEffects(input)) {
                const handle = this.temporary(I32);
                const code = this.temporary(I32);
                const set = this.temporary(I32);
                return [
                    this.string(inputs.string), op.set(handle), this.letter(other, 'letterCode'), op.set(code),
                    // The function writes to this table.
                    op.get(handle), op.i32(L.LETTER_SETS_COUNT - 1), op.i32and, op.i32(5), op.i32shl, op.tee(set),
                    op.i32load(L.LETTER_SETS), op.get(handle), op.i32eq, op.get(code), op.i32(128), op.i32ltu, op.i32and,
                    op.if(I32, [
                        op.get(set), op.get(code), op.i32(6), op.i32shru, op.i32(3), op.i32shl, op.i32add,
                        op.i64load(L.LETTER_SETS + 8), op.get(code), op.i64extendu, op.i64shru, op.i32wrap,
                        op.i32(1), op.i32and
                    ], [op.get(handle), op.get(code), op.call(generator.use('containsCode'))])
                ];
            }
            // Something like "contains 1"
            const character = other.opcode === InputOpcode.CONSTANT ? `${other.inputs.value}` : '';
            if (/^[\0-@[-`{-\x7f]$/.test(character)) {
                return [
                    this.string(inputs.string), op.i32(character.charCodeAt(0)), op.call(generator.use('containsExactly'))
                ];
            }
            const [string, part] = this.operands([[inputs.string, 's'], [inputs.contains, 's']]);
            return [string, part, op.call(generator.use('containsText'))];
        }

        case InputOpcode.LIST_CONTAINS: {
            const item = this.value(inputs.item);
            return [
                this.list(inputs.list).pointer, item, op.call(generator.use('listFind')), op.i32(0), op.i32ne
            ];
        }
        }

        if (input.opcode === InputOpcode.SENSING_KEY_DOWN && inputs.key.opcode === InputOpcode.CONSTANT) {
            return [op.i32(0), op.i32load(generator.store.watchKey(inputs.key.inputs.value))];
        }
        if (input.opcode === InputOpcode.SENSING_TOUCHING_COLOR) {
            return [op.get(0), this.operands([[inputs.color, 'c']]), op.call(generator.use('touchingColor'))];
        }
        if (input.opcode === InputOpcode.SENSING_TOUCHING_OBJECT && inputs.object.opcode === InputOpcode.CONSTANT) {
            return sensing.compileTouching(generator, inputs.object);
        }
        if (blocks.inputs[input.opcode] && blocks.inputs[input.opcode].result === 'b') return this.jsInput(input);
        if (this.kind(input) === 'n') return [this.number(input), op.f64abs, op.f64(0), op.f64gt];
        return [this.value(input), op.call(generator.use('toBoolean'))];
    }

    /**
     * @param {IntermediateInput} left
     * @param {IntermediateInput} right
     * @param {any} instruction For numbers
     * @param {string} slowName Function for everything else
     */
    compare (left, right, instruction, slowName) {
        left = this.constantOf(left) || left;
        right = this.constantOf(right) || right;
        // Custom blocks on one side could change variables that the other side uses.
        const isSimple = !this.hasEffects(left) && !this.hasEffects(right);
        const facts = [left, right].map(i => (
            isSimple ? this.factOf(i) : factOf(i, {variables: NO_FACTS, arguments: this.argumentFacts})
        ));
        if (isSimple && this.isInteger(left) && this.isInteger(right) && facts.every(fitsI32)) {
            return [this.integerCode(left), this.integerCode(right), WHOLE_COMPARISONS.get(instruction)];
        }
        if ([left, right].every((input, i) => (
            input.isAlwaysType(InputType.NUMBER) || (facts[i].type & ~InputType.NUMBER) === 0
        ))) return this.arithmetic(left, right, instruction);
        if (slowName === 'equal') {
            // Text that can't be a number is only equal to the same text.
            const isText = input => (
                input.opcode === InputOpcode.CONSTANT &&
                typeof input.inputs.value === 'string' &&
                (Number.isNaN(+input.inputs.value) || Cast.compare(input.inputs.value, 0) !== 0) &&
                !(+input.inputs.value)
            );
            const constant = isText(left) ? left : right;
            if (isText(constant)) return this.equalsText(isText(left) ? right : left, constant.inputs.value);
        }

        const [a, b] = this.operands([[left, 'v'], [right, 'v']]);
        const aLocal = this.temporary(F64);
        const bLocal = this.temporary(F64);
        const difference = this.temporary(F64);
        // Comparisons are false if something is not a number, because then it is NaN. So if one is true, both are
        // numbers, and only if the opposite isn't true either is there more to do. Browsers turn this into plain
        // branches if the result is used by one.
        const isOpposite = slowName === 'equal' ? [
            // Only NaN isn't equal to itself. Infinity - Infinity can't happen here.
            op.get(aLocal), op.get(bLocal), op.f64sub, op.tee(difference), op.get(difference), op.f64eq
        ] : [op.get(aLocal), op.get(bLocal), slowName === 'less' ? op.f64ge : op.f64le];
        // Text like '1.0' is compared like a number if the other side is one.
        const numberOf = input => {
            const {opcode, inputs: {value}} = input;
            return opcode === InputOpcode.CONSTANT && typeof value === 'string' && value.trim() !== '' ? +value : NaN;
        };
        const start = [];
        const originals = [op.get(aLocal), op.get(bLocal)];
        [[left, a, aLocal], [right, b, bLocal]].forEach(([input, code, local], i) => {
            const number = numberOf(input);
            if (number === number) {
                start.push(op.f64(number), op.set(local));
                originals[i] = code;
            } else {
                start.push(code, op.set(local));
            }
        });
        const isTrue = [op.get(aLocal), op.get(bLocal), instruction];
        const slow = [originals, op.call(this.generator.use(slowName))];
        const code = [start, isTrue, op.if(I32, op.i32(1), [isOpposite, op.ifLikely(I32, op.i32(0), slow)])];
        this.lastComparison = {code, start, isTrue, isOpposite, slow};
        return code;
    }

    /**
     * Compile a condition that decides whether to leave a block. Comparisons don't need the result as a number for this.
     * @param {IntermediateInput} input
     * @param {Label} label
     * @param {boolean} when
     * @returns {any} code that branches to the label if the input is the same as when, and otherwise goes on
     */
    jump (input, label, when) {
        switch (input.opcode) {
        case InputOpcode.OP_NOT:
            return this.jump(input.inputs.operand, label, !when);
        case InputOpcode.OP_EQUALS:
        case InputOpcode.OP_LESS:
        case InputOpcode.OP_GREATER: {
            const code = this.boolean(input);
            if (code !== this.lastComparison.code) return [code, when ? [] : op.i32eqz, op.brIf(label)];
            const {start, isTrue, isOpposite, slow} = this.lastComparison;
            if (when) return [start, isTrue, op.brIf(label), isOpposite, op.i32eqz, op.ifUnlikely(VOID, [slow, op.brIf(label)])];
            const done = new Label();
            return [
                start,
                op.block(done, VOID,
                    isTrue, op.brIf(done),
                    isOpposite, op.i32eqz, op.ifUnlikely(VOID, [slow, op.brIf(done)]),
                    op.br(label)
                )
            ];
        }
        }
        return [this.boolean(input), when ? [] : op.i32eqz, op.brIf(label)];
    }

    /**
     * @param {IntermediateInput} input
     * @param {string} text that is not a number
     * @returns {any} code that leaves i32
     */
    equalsText (input, text) {
        const {generator} = this;
        const value = this.temporary(F64);
        const known = this.temporary(I32);
        const number = generator.store.constantNumber(text);
        const quick = quickText(text);
        return [
            // Text is often compared with many constants one after another.
            highWord([this.value(input), op.tee(value)]), op.i32(L.TAG_STRING), op.i32eq,
            op.if(I32, [
                stringEntry(lowWord(op.get(value))), op.i32load(L.STRING_FLAGS),
                op.i32(L.STRING_CONSTANT_SHIFT), op.i32shru
            ], op.i32(0)), op.tee(known),
            op.if(I32, [op.get(known), op.i32(number), op.i32eq], [
                op.get(value), this.constantHandle(text),
                quick ? [
                    op.i32(text.length), op.i64(quick.mask), op.i64(quick.start), op.call(generator.use('equalToASCII'))
                ] : op.call(generator.use('equalToText')),
                op.if(I32, [op.get(value), op.i32(number), op.call(generator.use('rememberConstant'))], op.i32(0))
            ])
        ];
    }

    /** @param {string} string */
    constantHandle (string) {
        return op.i32(this.generator.store.constant(string));
    }

    /**
     * Compile the comparison of something with a constant that has at most one letter. This doesn't need any strings.
     * @param {IntermediateInput} input
     * @param {IntermediateInput} constant
     * @returns {any} code that leaves i32, or null if this isn't such a comparison
     */
    equalsLetter (input, constant) {
        if (constant.opcode !== InputOpcode.CONSTANT) return null;
        const {value} = constant.inputs;
        const isEmpty = value === '';

        if (input.opcode === InputOpcode.OP_LETTER_OF) {
            // Not sure what to do with other characters
            if (!/^[\0-\x7f]*$/.test(`${value}`)) return null;
            const codes = [];
            for (let code = 0; code < 128; code++) {
                if (Cast.compare(String.fromCharCode(code), value) === 0) codes.push(code);
            }
            // The only other character that has one of these as lower case, the sign of the unit kelvin
            if (codes.includes(107 /* k */)) codes.push(0x212a);
            if (isEmpty) codes.push(-1);
            return this.isOneOf(this.letter(input, 'letterCode'), codes);
        }

        // See layout.js for why comparing handles is enough
        const isLetter = typeof value === 'string' && /^[ -/:-~]$/.test(value) && !/k/i.test(value);
        if (!isEmpty && !isLetter) return null;
        const handles = isEmpty ? [L.HANDLE_EMPTY] : [value.toLowerCase(), value.toUpperCase()].map(i => i.charCodeAt(0));
        const kind = this.kind(input);
        if (kind === 's') return this.isOneOf(this.string(input), handles);
        if (kind !== 'v') return null;
        const code = this.value(input);
        const local = this.temporary(F64);
        const tag = this.temporary(I32);
        return [
            code, op.set(local),
            highWord(op.get(local)), op.tee(tag), op.i32(L.TAG_STRING), op.i32eq,
            op.if(I32, this.isOneOf(lowWord(op.get(local)), handles), [
                op.get(tag), op.i32(L.TAG_OBJECT), op.i32eq,
                op.ifUnlikely(
                    I32,
                    [op.get(local), this.constantHandle(value), op.call(this.generator.use('equalToText'))],
                    op.i32(0)
                )
            ])
        ];
    }

    /**
     * Compile whether something is greater than empty text. That is true for all other text.
     * @param {IntermediateInput} input
     * @param {IntermediateInput} other
     * @returns {any} code that leaves i32, or null if the other one isn't empty text or this isn't known to be simpler
     */
    isNotEmpty (input, other) {
        const constant = this.constantOf(other);
        if (constant === null || constant.inputs.value !== '') return null;
        const isEmpty = this.equalsLetter(input, constant);
        return isEmpty && [isEmpty, op.i32eqz];
    }

    /**
     * @param {any} code that leaves i32
     * @param {number[]} values
     * @returns {any} code that leaves i32: 0 or 1
     */
    isOneOf (code, values) {
        const all = [...new Set(values)];
        if (all.length === 0) return [code, op.drop, op.i32(0)];
        if (all.length === 1) return [code, op.i32(all[0]), op.i32eq];
        const local = this.temporary(I32);
        return [
            code, op.set(local),
            all.map((value, i) => [op.get(local), op.i32(value), op.i32eq, i === 0 ? [] : op.i32or])
        ];
    }

    /**
     * @param {IntermediateInput} input OP_LETTER_OF
     * @param {string} func letter or letterCode
     * @returns {any} code that leaves i32: the result of that function
     */
    letter (input, func) {
        return this.lookAt(input, () => this.letterCode(input, func));
    }

    /**
     * @param {IntermediateInput} input
     * @param {string} func
     * @returns {any}
     */
    letterCode (input, func) {
        const {inputs} = input;
        const parts = this.joinedParts(inputs.string);
        const call = op.call(this.generator.use(func));
        const known = this.hasEffects(inputs.letter) ? null : this.knownText(inputs.string);
        if (known) {
            const index = this.temporary(I32);
            const code = [
                this.index(inputs.letter), op.i32(1), op.i32sub, op.tee(index), op.get(known.length), op.i32ltu,
                op.if(I32, [
                    op.get(known.chars),
                    op.ifLikely(
                        I32, [op.get(known.chars), op.get(index), op.i32(1), op.i32shl, op.i32add, op.i32load16u()],
                        [op.get(known.handle), op.get(index), op.call(this.generator.use('letterCode'))]
                    )
                ], op.i32(-1))
            ];
            if (func === 'letterCode') return code;
            const local = this.temporary(I32);
            return [
                code, op.tee(local), op.i32(256), op.i32ltu,
                op.ifLikely(I32, op.get(local), [op.get(local), op.call(this.generator.use('characterOrNothing'))])
            ];
        }
        if (parts.length < 2 || parts.length > 4) {
            const [string, letter] = this.operands([[inputs.string, 's'], [inputs.letter, 'i']]);
            if (func !== 'letterCode' || this.loops.length === 0) return [string, letter, op.i32(1), op.i32sub, call];
            // Same as the function, but without calling it if possible
            const handle = this.temporary(I32);
            const index = this.temporary(I32);
            const entry = this.temporary(I32);
            const chars = this.temporary(I32);
            return [
                string, op.set(handle), letter, op.i32(1), op.i32sub, op.set(index),
                op.get(index), stringEntry(op.get(handle)), op.tee(entry), op.i32load(L.STRING_LENGTH), op.i32ltu,
                op.if(I32, [
                    op.get(entry), op.i32load(L.STRING_CHARS), op.tee(chars),
                    op.ifLikely(
                        I32, [op.get(chars), op.get(index), op.i32(1), op.i32shl, op.i32add, op.i32load16u()],
                        [op.get(handle), op.get(index), call]
                    )
                ], op.i32(-1))
            ];
        }
        // Find the part with this letter instead of making a string.
        const codes = this.operands([
            .../** @type {Array<[IntermediateInput, string]>} */ (parts.map(i => [i, 's'])),
            [inputs.letter, 'i']
        ]);
        const letterCode = /** @type {any} */ (codes.pop());
        const locals = codes.map(() => this.temporary(I32));
        const index = this.temporary(I32);
        const length = this.temporary(I32);
        const get = i => {
            const here = [op.get(locals[i]), op.get(index), call];
            if (i === locals.length - 1) return here;
            return [
                op.get(index), stringEntry(op.get(locals[i])), op.i32load(L.STRING_LENGTH), op.tee(length), op.i32ltu,
                op.if(I32, here, [op.get(index), op.get(length), op.i32sub, op.set(index), get(i + 1)])
            ];
        };
        return [
            codes.map((code, i) => [code, op.set(locals[i])]),
            letterCode, op.i32(1), op.i32sub, op.set(index),
            get(0)
        ];
    }

    /**
     * Find out which strings are joined to make one.
     * @param {IntermediateInput} input Its value is a string.
     * @returns {IntermediateInput[]} Values of any type. The result is their text in this order.
     */
    joinedParts (input) {
        /** @type {IntermediateInput[]} */
        const parts = [];
        const add = node => {
            if (node.opcode === InputOpcode.OP_JOIN) {
                add(node.inputs.left);
                add(node.inputs.right);
            } else if (node.opcode === InputOpcode.CAST_STRING) {
                add(node.inputs.target);
            } else if (node.opcode === InputOpcode.CONSTANT) {
                const text = `${node.inputs.value}`;
                const last = parts[parts.length - 1];
                if (text === '') return;
                if (last && last.opcode === InputOpcode.CONSTANT) {
                    parts[parts.length - 1] = this.constantText(`${last.inputs.value}${text}`);
                } else {
                    parts.push(this.constantText(text));
                }
            } else if (node.opcode !== InputOpcode.NOP) {
                parts.push(node);
            }
        };
        add(input);
        return parts;
    }

    /** @param {string} string */
    constantText (string) {
        return new IntermediateInput(InputOpcode.CONSTANT, InputType.STRING, {value: string});
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32: a handle
     */
    string (input) {
        const {inputs} = input;
        const {generator} = this;
        switch (input.opcode) {
        case InputOpcode.NOP:
            return op.i32(L.HANDLE_EMPTY);
        case InputOpcode.CONSTANT:
            return this.constantHandle(`${inputs.value}`);

        case InputOpcode.CAST_STRING: {
            const {target} = inputs;
            const known = this.knownText(target);
            if (known) {
                const isVariable = target.opcode === InputOpcode.VAR_GET && !this.isOnlyLooking;
                return [isVariable ? this.share(variableKey(target.inputs.variable)) : [], op.get(known.handle)];
            }
            const kind = this.kind(target);
            if (kind === 's') return this.string(target);
            if (kind === 'b') {
                return [op.i32(L.HANDLE_TRUE), op.i32(L.HANDLE_FALSE), this.boolean(target), op.select];
            }
            if (kind === 'n') return [this.number(target), op.call(generator.use('numberToString'))];
            const value = this.temporary(F64);
            return [
                this.value(target), op.set(value),
                highWord(op.get(value)), op.i32(L.TAG_STRING), op.i32eq,
                op.ifLikely(I32, lowWord(op.get(value)), [op.get(value), op.call(generator.use('toString'))])
            ];
        }

        case InputOpcode.OP_JOIN: {
            const parts = this.joinedParts(input);
            if (parts.length === 0) return op.i32(L.HANDLE_EMPTY);
            if (parts.length === 1) return this.string(parts[0]);
            const values = this.lookAt(input, () => this.operands(parts.map(i => [i, 'v'])));
            let code = [];
            for (let i = 0; i < values.length;) {
                // Joins what there is so far with the next ones
                const count = Math.min(values.length - i, i === 0 ? MAX_JOIN : MAX_JOIN - 1);
                code = [
                    i === 0 ? [] : boxString(code), values.slice(i, i + count),
                    op.call(generator.use(`join${count + (i === 0 ? 0 : 1)}`))
                ];
                i += count;
            }
            return code;
        }
        case InputOpcode.OP_LETTER_OF:
            return this.letter(input, 'letter');
        case InputOpcode.LIST_CONTENTS: {
            const list = this.list(inputs.list);
            return [
                list.pointer, op.call(generator.use('listLength')), op.drop,
                list.pointer, op.call(generator.js('listContents'))
            ];
        }
        }
        return [this.value(input), op.call(generator.use('toString'))];
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves i32: 0xRRGGBB
     */
    color (input) {
        if (input.opcode === InputOpcode.CONSTANT) {
            const [r, g, b] = input.inputs.value;
            return op.i32((r << 16) | (g << 8) | b);
        }
        if (input.opcode !== InputOpcode.CAST_COLOR) throw new UnsupportedError('color');
        return [this.value(input.inputs.target), op.call(this.generator.use('toColor'))];
    }

    /**
     * Compile an input that can be anything.
     * @param {IntermediateInput} input
     * @returns {any} code that leaves f64
     */
    value (input) {
        const {inputs} = input;
        switch (input.opcode) {
        case InputOpcode.NOP:
            return EMPTY;
        case InputOpcode.CONSTANT:
            if (typeof inputs.value === 'number') return op.f64(inputs.value);
            if (typeof inputs.value === 'boolean') return op.f64bits(inputs.value ? 1 : 0, L.TAG_BOOLEAN);
            return op.f64bits(this.generator.store.constant(`${inputs.value}`), L.TAG_STRING);
        case InputOpcode.PROCEDURE_ARGUMENT:
            return this.argumentCode[inputs.index];
        case InputOpcode.VAR_GET:
            return this.readVariable(inputs.variable);
        case InputOpcode.SENSING_OF_VAR: {
            const variable = this.generator.ofVariable(input);
            if (!variable) return op.f64(0);
            if (!variable.isOwnSprite) return this.readVariable(variable);
            const {base, offset} = this.generator.addressOf(variable);
            return [this.prepareFor(READ_ALL), base, op.f64load(offset)];
        }
        case InputOpcode.LIST_GET:
            return this.listGet(input);
        case InputOpcode.PROCEDURE_CALL:
            return this.call(input, true);
        case InputOpcode.COMPATIBILITY_LAYER:
        case InputOpcode.ADDON_CALL: {
            this.before.push(...this.site(input, true, false));
            const result = this.savedTemporary(F64);
            this.before.push(this.atom([op.i32(0), op.f64load(L.RESULT), op.set(result)]));
            return op.get(result);
        }
        }
        if (blocks.inputs[input.opcode] && this.kind(input) !== 'n' && this.kind(input) !== 'b') {
            return this.jsInput(input);
        }
        switch (this.kind(input)) {
        case 'n': return this.number(input);
        case 'b': return boxBoolean(this.boolean(input));
        case 's': return boxString(this.string(input));
        }
        throw new UnsupportedError(`input ${input.opcode}`);
    }

    /**
     * Prepare arguments of a function from blocks.js
     * @param {any} node
     * @param {import('./blocks').BlockDefinition} definition
     * @returns {any} code that leaves all of them
     */
    jsArguments (node, definition) {
        const args = definition.args || [];
        const dynamic = args.filter(([, type]) => 'nsbvc'.includes(type));
        const codes = this.operands(dynamic.map(([name, type]) => [node.inputs[name], type]));
        const result = [op.get(0)];
        // Values are written to memory at the end, because the code of other inputs might use the same memory.
        const stores = [];
        for (const [name, type] of args) {
            const input = node.inputs[name];
            if (type === 'k') {
                result.push(this.constantHandle(`${input}`));
            } else if (type === 'id') {
                result.push(this.constantHandle(input.id));
            } else if (type === 'o') {
                if (input.opcode !== InputOpcode.CONSTANT) throw new UnsupportedError('dynamic target');
                this.generator.sites.push({kind: 'target', name: `${input.inputs.value}`});
                result.push(op.i32(this.generator.sites.length - 1));
            } else {
                const code = codes[dynamic.findIndex(i => i[0] === name)];
                if (type === 'v') {
                    const local = this.temporary(F64);
                    result.push([code, op.set(local)]);
                    stores.push(storeArg(stores.length, op.get(local)));
                } else {
                    result.push(code);
                }
            }
        }
        return [result, stores];
    }

    /**
     * @param {IntermediateInput} input
     * @returns {any} code that leaves f64 for numbers and values, i32 for booleans
     */
    jsInput (input) {
        const quick = motion.compileInput(this, input);
        if (quick) return quick;
        const definition = blocks.inputs[input.opcode];
        const args = this.jsArguments(input, definition);
        const before = this.prepareForDefinition(definition);
        const func = this.generator.jsBlock('input', input.opcode, definition);
        const isInMemory = definition.result !== 'n' && definition.result !== 'b';
        return [args, before, op.call(func), isInMemory ? [op.i32(0), op.f64load(L.RESULT)] : []];
    }

    /** @param {import('./blocks').BlockDefinition} definition */
    prepareForDefinition (definition) {
        if (definition.touches === 'read') return this.prepareFor(READ_ALL);
        if (definition.touches === 'write' || (definition.moves && this.generator.hasForeignCode)) {
            return this.prepareFor(WRITE_ALL);
        }
        return [];
    }

    // --- Lists ---

    /**
     * @param {string} key of a valid variable or of an argument
     * @returns {any} code that updates the local variable for using it as an index. See NO_INDEX
     */
    updateIndex (key) {
        let local = this.indexLocals.get(key);
        if (typeof local === 'undefined') {
            local = this.freeIndexLocals.pop();
            if (typeof local === 'undefined') local = this.func.local(I64);
            this.indexLocals.set(key, local);
        }
        const base = factorlessKey(key);
        const variable = this.variables.get(base);
        const value = variable ? op.get(variable.local) :
            this.argumentCode[+base.substring(this.argumentPrefix.length)];
        if (base !== key) {
            const product = this.temporary(F64);
            return [
                value, op.f64(+key.substring(base.length + 1)), op.f64mul, op.set(product),
                this.toIndex(op.get(product), local)
            ];
        }
        return this.toIndex(value, local);
    }

    /**
     * @param {any} value code that leaves f64 and has no effects
     * @param {number} local
     * @returns {any} code that sets the local variable to the value, or NO_INDEX if it can't be an index
     */
    toIndex (value, local) {
        const integer = this.temporary(I32);
        return [
            value, TO_I32, op.tee(integer), op.i64extends, op.i64(NO_INDEX),
            // Comparing floats would need a branch for NaN. The bits of the difference are only 0 if they are equal, also
            // for -0.
            op.get(integer), op.f64converts, value, op.f64sub, op.i64reinterpret, op.i64eqz,
            op.select, op.set(local)
        ];
    }

    /**
     * @param {string} key of a valid variable or of an argument
     * @returns {any} code that updates the local variable for using it as a number
     */
    updateNumber (key) {
        let local = this.numberLocals.get(key);
        if (typeof local === 'undefined') {
            local = this.func.local(F64);
            this.numberLocals.set(key, local);
        }
        const variable = this.variables.get(key);
        const value = variable ? op.get(variable.local) :
            this.argumentCode[+key.substring(this.argumentPrefix.length)];
        return [
            value, op.tee(local), op.get(local), op.f64ne,
            op.if(VOID, [value, op.call(this.generator.use('toNumber')), op.set(local)])
        ];
    }

    /**
     * Prepare local variables for looking at text many times. Strings don't change, except for those that add() makes
     * longer, but then the variable was set. Characters only move while the function is paused.
     * @param {string} key of a valid variable or of an argument
     * @returns {any} code
     */
    updateText (key) {
        let locals = this.textLocals.get(key);
        if (typeof locals === 'undefined') {
            locals = {handle: this.func.local(I32), chars: this.func.local(I32), length: this.func.local(I32)};
            this.textLocals.set(key, locals);
        }
        const {handle, chars, length} = locals;
        const variable = this.variables.get(key);
        const value = variable ? op.get(variable.local) :
            this.argumentCode[+key.substring(this.argumentPrefix.length)];
        return [
            highWord(value), op.i32(L.TAG_STRING), op.i32eq,
            op.ifLikely(I32, lowWord(value), [value, op.call(this.generator.use('toString'))]), op.set(handle),
            // 0 if they aren't in memory
            stringEntry(op.get(handle)), op.tee(chars), op.i32load(L.STRING_LENGTH), op.set(length),
            op.get(chars), op.i32load(L.STRING_CHARS), op.set(chars)
        ];
    }

    /**
     * @param {IntermediateInput} input Its text is used
     * @returns {{handle: number, chars: number, length: number}|null} Local variables that are valid now
     */
    knownText (input) {
        const {opcode, inputs} = withoutStringCast(input);
        let key = '';
        if (opcode === InputOpcode.PROCEDURE_ARGUMENT) key = `${this.argumentPrefix}${inputs.index}`;
        else if (opcode === InputOpcode.VAR_GET) key = variableKey(inputs.variable);
        return this.state.texts.has(key) ? /** @type {any} */ (this.textLocals.get(key)) : null;
    }

    /**
     * Sprites often read their position many times before they move again.
     * @param {number} property TARGET_X or TARGET_Y
     * @param {() => any} load Makes code that leaves the position
     * @returns {any} code that leaves f64
     */
    position (property, load) {
        // Those could move sprites whenever something changes.
        if (this.generator.hasForeignCode) return load();
        let local = this.positionLocals.get(property);
        if (typeof local === 'undefined') {
            local = this.func.local(F64);
            this.positionLocals.set(property, local);
        }
        if (this.state.positions.has(property)) return op.get(local);
        this.state.positions.add(property);
        return [load(), op.tee(local)];
    }

    /**
     * @param {IntermediateInput} input Something that has to be converted to a number
     * @returns {any} code that leaves the number if it is known, otherwise null
     */
    knownNumber (input) {
        const {opcode, inputs} = input;
        if (opcode === InputOpcode.PROCEDURE_ARGUMENT) {
            const key = `${this.argumentPrefix}${inputs.index}`;
            return this.state.numbers.has(key) ? op.get(/** @type {number} */ (this.numberLocals.get(key))) : null;
        }
        if (opcode !== InputOpcode.VAR_GET) return null;
        const key = variableKey(inputs.variable);
        const code = [];
        if (!this.state.numbers.has(key)) {
            if (!this.generator.isProbablyText(inputs.variable)) return null;
            code.push(this.readVariable(inputs.variable), op.drop, this.updateNumber(key));
            this.state.numbers.add(key);
        }
        return [code, op.get(/** @type {number} */ (this.numberLocals.get(key)))];
    }

    /**
     * Compile a value that will be stored somewhere or used as an argument. If it is the text of a number that was already
     * used as one, then it becomes a number.
     * @param {IntermediateInput} input
     * @param {string|null} use Where it will be stored, see text-uses.js. null if it always has to keep text.
     * @param {any} [code] that leaves the value
     * @returns {any} code that leaves f64
     */
    storedValue (input, use, code = null) {
        const {textUses} = this.generator;
        if (use === null || textUses.text.has(use) || !textUses.calculated.has(use)) return code || this.value(input);
        const canBeFraction = !textUses.fractions.has(use);
        switch (input.opcode) {
        case InputOpcode.VAR_GET:
        case InputOpcode.LIST_GET:
        case InputOpcode.PROCEDURE_ARGUMENT:
            break;
        default:
            return code || this.value(input);
        }
        if (this.isAlways(input, InputType.NUMBER_OR_NAN)) return code || this.value(input);
        // Something could depend on a variable never being a number.
        const isItem = use.startsWith(listUse(''));
        if (!isItem && (input.type !== InputType.ANY || this.factOf(input).type !== InputType.ANY)) {
            return code || this.value(input);
        }
        if (!code) {
            if (
                input.opcode === InputOpcode.LIST_GET && canBeFraction &&
                !textUses.fractions.has(listUse(input.inputs.list.name))
            ) {
                this.changesItem = true;
                return this.listGet(input);
            }
            code = this.value(input);
        }
        const value = this.temporary(F64);
        const func = canBeFraction ? (textUses.spelled.has(use) ? 'withoutText' : 'withoutSpelling') : 'withoutWholeText';
        return [
            code, op.tee(value), op.get(value), op.f64eq,
            op.ifLikely(F64, op.get(value), [op.get(value), op.call(this.generator.use(func))])
        ];
    }

    /**
     * Compile an index that probably is a whole number.
     * @param {IntermediateInput} index
     * @returns {any} code that leaves i32: the index starting at 0, or something that isn't the index of an item. null
     * if this can't be used.
     */
    quickIndex (index) {
        // If this isn't the index of an item, it is calculated again.
        if (this.hasEffects(index) || this.analysis.effectsOf(index).changes) return null;
        let parts = 0;
        /** Parts that can be NO_INDEX */
        let uncertain = 0;
        let isSubtracted = false;
        const before = [];
        const visit = (input, isNegative) => {
            if (++parts > MAX_INDEX_PARTS) return null;
            const {opcode, inputs} = input;
            const {low, high} = this.indexFact(input);
            if (low >= -MAX_INDEX && high <= MAX_INDEX) return [this.integerCode(input), op.i64extends];
            switch (opcode) {
            case InputOpcode.CAST_NUMBER:
                parts--;
                return visit(inputs.target, isNegative);
            case InputOpcode.OP_ADD:
            case InputOpcode.OP_SUBTRACT: {
                parts--;
                const isSubtraction = opcode === InputOpcode.OP_SUBTRACT;
                const left = visit(inputs.left, isNegative);
                const right = left && visit(inputs.right, isNegative !== isSubtraction);
                return right && [left, right, isSubtraction ? op.i64sub : op.i64add];
            }
            case InputOpcode.VAR_GET:
            case InputOpcode.PROCEDURE_ARGUMENT: {
                if (this.constantOf(input)) return null;
                uncertain++;
                if (isNegative) isSubtracted = true;
                const isVariable = opcode === InputOpcode.VAR_GET;
                const key = isVariable ? variableKey(inputs.variable) : `${this.argumentPrefix}${inputs.index}`;
                if (!this.state.indexes.has(key)) {
                    if (isVariable) before.push(this.readVariable(inputs.variable), op.drop);
                    before.push(this.updateIndex(key));
                    this.state.indexes.add(key);
                }
                return op.get(/** @type {number} */ (this.indexLocals.get(key)));
            }
            case InputOpcode.OP_MULTIPLY: {
                const isRight = this.constantOf(withoutNumberCast(inputs.right)) !== null;
                const [value, constant] = (isRight ? [inputs.left, inputs.right] : [inputs.right, inputs.left])
                    .map(withoutNumberCast);
                const factor = this.constantOf(constant);
                const isVariable = value.opcode === InputOpcode.VAR_GET;
                if (
                    !factor || this.constantOf(value) || !(isVariable || value.opcode === InputOpcode.PROCEDURE_ARGUMENT)
                ) return null;
                const number = Cast.toNumber(factor.inputs.value);
                if (!Number.isInteger(number) || number < 2 || number > MAX_INDEX) return null;
                uncertain++;
                if (isNegative) isSubtracted = true;
                const key = productKey(
                    isVariable ? variableKey(value.inputs.variable) : `${this.argumentPrefix}${value.inputs.index}`, number
                );
                if (!this.state.indexes.has(key)) {
                    if (isVariable) before.push(this.readVariable(value.inputs.variable), op.drop);
                    before.push(this.updateIndex(key));
                    this.state.indexes.add(key);
                }
                return op.get(/** @type {number} */ (this.indexLocals.get(key)));
            }
            case InputOpcode.OP_MOD:
            case InputOpcode.OP_FLOOR: {
                const bits = this.bits(input);
                if (!bits) return null;
                uncertain++;
                if (isNegative) isSubtracted = true;
                before.push(bits.prepare);
                return [bits.isQuick, op.ifLikely(I64, [bits.bits, op.i64extendu], op.i64(NO_INDEX))];
            }
            }
            return null;
        };
        const oldState = this.state.clone();
        const code = visit(index, false);
        if (!code || (isSubtracted && uncertain > 1)) {
            this.state = oldState;
            return null;
        }
        return [before, code, op.i64(1n), op.i64sub];
    }

    /**
     * Compile something that only runs sometimes and does not change anything.
     * @template T
     * @param {() => T} callback
     * @returns {T}
     */
    isolated (callback) {
        const state = this.state;
        this.state = state.clone();
        const result = callback();
        this.state = state;
        return result;
    }

    /**
     * Compile an index that is certain to be a whole number.
     * @param {IntermediateInput} index
     * @param {number} at Local variable for the index starting at 0
     * @returns {{code: any, isInside: (length: any) => any}|null} code sets the local variable, isInside() makes code
     * that leaves 1 if it is smaller than an integer. null if the index might not be a whole number.
     */
    integerIndex (index, at) {
        if (!this.hasEffects(index) && fitsI32(this.indexFact(index))) {
            return {
                code: [this.integerCode(index), op.i32(1), op.i32sub, op.set(at)],
                isInside: length => [op.get(at), length, op.i32ltu]
            };
        }
        const wide = this.wideInteger(index);
        if (!wide) return null;
        const local = this.temporary(I64);
        return {
            code: [wide, op.i64(1n), op.i64sub, op.tee(local), op.i32wrap, op.set(at)],
            isInside: length => [op.get(local), length, op.i64extendu, op.i64ltu]
        };
    }

    /** @param {any} variable */
    list (variable) {
        const {base, offset} = this.generator.addressOf(variable);
        return {base, offset, pointer: [base, op.i32(offset), op.i32add]};
    }

    /**
     * @param {any} variable A list
     * @param {IntermediateInput} input What is written to it
     * @param {number} item Local variable with its value
     * @returns {any} code that has to run when it is written
     */
    noteListItem (variable, input, item) {
        if (this.kind(input) === 'n' || this.kind(input) === 'b') return [];
        const {base, offset} = this.list(variable);
        return noteListItem(base, op.get(item), offset);
    }

    /**
     * Do something with an item of a list if its index is a whole number and it exists.
     * @param {any} variable The list
     * @param {number} index Local variable with a value that can be anything
     * @param {any} type of the result
     * @param {(address: any) => any} access
     * @param {any} otherwise code for all other cases
     * @returns {any} code
     */
    listItem (variable, index, type, access, otherwise) {
        const {data, length, prepare} = this.listLocals(variable);
        const at = this.temporary(I32);
        const done = new Label();
        const slow = new Label();
        return [
            prepare,
            op.block(done, type,
                op.block(slow, VOID,
                    // Adding this moves whole numbers to the lower half of the bits. That is much faster than
                    // converting them, but has to be checked.
                    op.get(index), op.f64(2 ** 52), op.f64add, op.i64reinterpret, op.i32wrap, op.tee(at),
                    op.f64converts, op.get(index), op.f64ne, op.brIfUnlikely(slow),
                    op.get(at), op.i32(1), op.i32sub, op.tee(at), op.get(length), op.i32geu, op.brIfUnlikely(slow),
                    access([op.get(data), op.get(at), op.i32(3), op.i32shl, op.i32add]),
                    op.br(done)
                ),
                otherwise
            )
        ];
    }

    /**
     * Compile an index for inserting and deleting.
     * @param {any} variable The list
     * @param {IntermediateInput} index
     * @param {number} extra 1 if it can be right after the last item
     * @returns {any} code that leaves i32: the index starting at 0, or -1 if there is no such item
     */
    listPosition (variable, index, extra) {
        const list = this.list(variable);
        const at = this.temporary(I32);
        const integer = this.integerIndex(index, at);
        const quick = integer ? null : this.quickIndex(index);
        if (!integer && !quick) {
            return [list.pointer, this.value(index), op.i32(extra), op.call(this.generator.use('listIndex'))];
        }
        const {length, prepare} = this.listLocals(variable);
        const wide = this.temporary(I64);
        const limit = [op.get(length), extra ? [op.i32(extra), op.i32add] : []];
        const otherwise = integer ? op.i32(-1) : this.isolated(() => [
            list.pointer, this.value(index), op.i32(extra), op.call(this.generator.use('listIndex'))
        ]);
        return [
            integer ? integer.code : [quick, op.tee(wide), op.i32wrap, op.set(at)], prepare,
            integer ? integer.isInside(limit) : [op.get(wide), limit, op.i64extendu, op.i64ltu],
            op.ifLikely(I32, op.get(at), otherwise)
        ];
    }

    /**
     * @param {IntermediateInput} index
     * @returns {boolean} true if this is never something like 'all' or 'random'
     */
    isNumericIndex (index) {
        return this.isAlways(index, InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN);
    }

    /**
     * Compile two blocks as one if they insert something into a list and then delete an item of it. Often that is used
     * to move an item, which does not need to move all items after it twice.
     * @param {any} insert IntermediateStackBlock
     * @param {any} remove The next one
     * @returns {any[]|null} code, or null if these are not such blocks
     */
    insertAndDelete (insert, remove) {
        if (insert.opcode !== StackOpcode.LIST_INSERT || !remove || remove.opcode !== StackOpcode.LIST_DELETE) return null;
        const {list, index, item} = insert.inputs;
        const key = listKey(list);
        const deleteIndex = remove.inputs.index;
        if (
            key !== listKey(remove.inputs.list) ||
            [index, item, deleteIndex].some(i => this.hasEffects(i)) ||
            // The second index is calculated before anything is inserted.
            this.analysis.effectsOf(deleteIndex).uses.has(key) ||
            !this.isNumericIndex(deleteIndex)
        ) return null;
        const position = this.temporary(I32);
        const {pointer} = this.list(list);
        return [
            pointer,
            this.listPosition(list, index, 1), op.tee(position),
            this.value(item),
            // If nothing is inserted, there is no additional item.
            this.positionAfterInsert(list, deleteIndex, position),
            op.call(this.generator.use('listInsertDelete')),
            this.updateList(list)
        ];
    }

    /**
     * Same as listPosition(), but for a list that will have another item if something can be inserted.
     * @param {any} variable
     * @param {IntermediateInput} index
     * @param {number} position Local variable with -1 if nothing can be inserted
     */
    positionAfterInsert (variable, index, position) {
        const code = this.listPosition(variable, index, 1);
        const at = this.temporary(I32);
        const {length, prepare} = this.listLocals(variable);
        return [
            code, op.set(at), prepare,
            op.get(at), op.i32(-1),
            op.get(position), op.i32(-1), op.i32ne, op.get(at), op.get(length), op.i32ne, op.i32or,
            op.select
        ];
    }

    /**
     * Compile a loop that deletes the same item many times.
     * @param {any} block A CONTROL_REPEAT
     * @returns {any[]|null} code, or null if this is something else. Doesn't depend on guesses, see generate().
     */
    deleteRun (block) {
        const {times, do: stack} = block.inputs;
        if (!this.script.isWarp || stack.blocks.length !== 1 || stack.blocks[0].opcode !== StackOpcode.LIST_DELETE) return null;
        const {list, index} = stack.blocks[0].inputs;
        if (
            this.hasEffects(index) || this.hasEffects(times) || this.analysis.effectsOf(index).changes ||
            this.analysis.effectsOf(index).uses.has(listKey(list))
        ) return null;
        return [
            this.list(list).pointer, this.value(index),
            this.number(times), op.call(this.generator.use('round')), op.i32truncs,
            op.call(this.generator.use('listDeleteRun')),
            this.updateList(list)
        ];
    }

    /** @param {IntermediateInput} index */
    hasNumericIndex (index) {
        return index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN);
    }

    /**
     * @param {IntermediateInput} index A constant for which hasNumericIndex is true
     * @returns {any} code that leaves i32 starting at 0. Might not exist.
     */
    zeroBasedIndex (index) {
        const value = Math.trunc(+index.inputs.value) || 0;
        return op.i32(value >= 1 && value < 2 ** 31 ? value - 1 : -1);
    }

    /** @param {IntermediateInput} index */
    withoutIndexCast (index) {
        return index.opcode === InputOpcode.CAST_NUMBER_INDEX ? index.inputs.target : index;
    }

    /**
     * @param {IntermediateInput} input
     * @param {boolean} [isNumber] true if the item will be converted to a number. Then the result for items that don't exist
     *   is 0 instead of empty text, so that calculations don't have to be done again for them.
     * @returns {any} code that leaves the item
     */
    listGet (input, isNumber = false) {
        const item = this.isShortLoop && this.analysis.isSharedItem(input) ? this.itemOf(input) : null;
        if (!item) return this.loadItem(input, isNumber);
        if (!this.changesItem) {
            if (this.state.items.has(item.key)) return op.get(this.itemLocal(item.key));
            if (isNumber && this.state.items.has(`0 ${item.key}`)) return op.get(this.itemLocal(`0 ${item.key}`));
        }
        const code = this.loadItem(input, isNumber);
        const key = isNumber ? `0 ${item.key}` : item.key;
        this.state.items.set(key, item);
        return [code, op.tee(this.itemLocal(key))];
    }

    /**
     * @param {string} key from VariableState.items
     * @returns {number} Local variable
     */
    itemLocal (key) {
        let local = this.itemLocals.get(key);
        if (typeof local === 'undefined') {
            local = this.func.local(F64);
            this.itemLocals.set(key, local);
        }
        return local;
    }

    /**
     * @param {any} node LIST_GET or LIST_REPLACE
     * @returns {Item|null} null if there is something in its index that this doesn't know
     */
    itemOf (node) {
        const {list} = node.inputs;
        const index = this.withoutIndexCast(node.inputs.index);
        const indexKey = this.repeatKey(index);
        if (indexKey === null || !this.isStableIndex(node.inputs.index)) return null;
        // As a number, "last" is 0.
        const isCast = index.opcode === InputOpcode.CAST_NUMBER;
        let base = index;
        let offset = 0;
        const isWhole = input => input.opcode === InputOpcode.CONSTANT && Number.isSafeInteger(+input.inputs.value);
        for (;;) {
            const {left, right} = base.inputs;
            const isSubtraction = base.opcode === InputOpcode.OP_SUBTRACT;
            if (!isSubtraction && base.opcode !== InputOpcode.OP_ADD) break;
            if (isWhole(withoutNumberCast(right))) {
                offset += (isSubtraction ? -1 : 1) * withoutNumberCast(right).inputs.value;
                base = withoutNumberCast(left);
            } else if (!isSubtraction && isWhole(withoutNumberCast(left))) {
                offset += +withoutNumberCast(left).inputs.value;
                base = withoutNumberCast(right);
            } else {
                break;
            }
        }
        const isConstant = isWhole(base);
        if (isConstant) offset += +base.inputs.value;
        return {
            key: `${listKey(list)} ${isCast ? 'number ' : ''}${indexKey}`,
            list: listKey(list),
            variables: new Set(this.analysis.effectsOf(index).uses.keys()),
            base: isConstant ? '' : /** @type {string} */ (this.repeatKey(base)),
            offset,
            isNumber: isWhole(index) || this.isAlways(index, InputType.NUMBER)
        };
    }

    /**
     * An item is being replaced. Remember its new value if it could be used again.
     * @param {any} node LIST_REPLACE
     * @param {number} value Local variable
     * @param {any} otherwise code that leaves the item if its index is not from 1 to the length of the list
     * @returns {{replaced: any, notReplaced: any}} code for both cases
     */
    rememberItem (node, value, otherwise) {
        const item = this.itemOf(node);
        this.state.forgetItems(listKey(node.inputs.list), item);
        if (!item || !this.isShortLoop || !this.analysis.isSharedItem(node)) return {replaced: [], notReplaced: []};
        const local = this.itemLocal(item.key);
        this.state.items.set(item.key, item);
        return {replaced: [op.get(value), op.set(local)], notReplaced: [otherwise, op.set(local)]};
    }

    /**
     * @param {IntermediateInput} input
     * @param {boolean} isNumber See listGet()
     * @returns {any} code that leaves the item
     */
    loadItem (input, isNumber) {
        const {inputs} = input;
        const missing = isNumber ? op.f64(0) : EMPTY;
        const slow = isNumber ? 'listGetOrZero' : 'listGet';
        const load = this.changesItem ? address => {
            const item = this.temporary(I32);
            const value = this.temporary(F64);
            return [
                address, op.tee(item), op.f64load(), op.tee(value), op.get(value), op.f64eq,
                op.ifLikely(F64, op.get(value), [op.get(item), op.call(this.generator.use('takeWithoutText'))])
            ];
        } : address => [address, op.f64load()];
        this.changesItem = false;
        const list = this.list(inputs.list);
        const at = this.temporary(I32);
        const isLast = inputs.index.isConstant('last');
        // Only call this after compiling the index, because that could contain something that changes the list.
        const access = (isInside = limit => [op.get(at), limit, op.i32ltu]) => {
            const {data, length, prepare} = this.listLocals(inputs.list);
            return [
                prepare,
                isInside(op.get(length)),
                op.ifLikely(F64, [
                    load([op.get(data), op.get(at), op.i32(3), op.i32shl, op.i32add])
                ], missing)
            ];
        };
        if (isLast) {
            const {length, prepare} = this.listLocals(inputs.list);
            return [prepare, op.get(length), op.i32(1), op.i32sub, op.set(at), access()];
        }
        if (inputs.index.opcode === InputOpcode.CONSTANT && this.hasNumericIndex(inputs.index)) {
            const index = this.zeroBasedIndex(inputs.index);
            return [index, op.set(at), access()];
        }
        const integer = this.integerIndex(this.withoutIndexCast(inputs.index), at);
        if (integer) return [integer.code, access(integer.isInside)];
        const indexInput = this.withoutIndexCast(inputs.index);
        const quick = this.quickIndex(indexInput);
        if (quick) {
            const {data, length, prepare} = this.listLocals(inputs.list);
            const wide = this.temporary(I64);
            return [
                quick, op.set(wide), prepare,
                op.get(wide), op.get(length), op.i64extendu, op.i64ltu,
                op.ifLikely(F64, [
                    load([op.get(data), op.get(wide), op.i32wrap, op.i32(3), op.i32shl, op.i32add])
                ], this.isolated(() => [
                    list.pointer, this.value(indexInput), op.call(this.generator.use(slow))
                ]))
            ];
        }
        const index = this.value(indexInput);
        const local = this.temporary(F64);
        return [
            index, op.set(local),
            this.listItem(
                inputs.list, local, F64, load,
                [list.pointer, op.get(local), op.call(this.generator.use(slow))]
            )
        ];
    }

    // --- Things that can pause ---

    /**
     * Compile a call of a custom block.
     * @param {any} node
     * @param {boolean} isInput
     * @returns {any} code that leaves f64 if isInput, otherwise nothing.
     */
    call (node, isInput) {
        const procedure = this.generator.procedures[node.inputs.variant];
        const isNumeric = procedure.arguments.map(i => this.generator.isNumericArgument(procedure, i));
        const inputs = {
            ...node.inputs,
            arguments: node.inputs.arguments.map((input, i) => {
                if (
                    i < procedure.arguments.length && !this.hasEffects(input) && !this.analysis.effectsOf(input).changes &&
                    !this.generator.isUsedArgument(procedure, procedure.arguments[i])
                ) return new IntermediateInput(InputOpcode.CONSTANT, InputType.NUMBER_ZERO, {value: 0});
                return isNumeric[i] ? input.toType(InputType.NUMBER) : input;
            })
        };
        /** @type {import('./facts').Fact[]} */
        const facts = inputs.arguments.some(i => this.hasEffects(i)) ?
            [] : inputs.arguments.map(i => this.factOf(i));
        /** @type {Array<number|undefined>} */
        const integers = [];
        let all;
        if (facts.length !== 0 && procedure.stack !== null && this.canInline(inputs.variant)) {
            // Nothing here can pause, so the order doesn't matter.
            all = inputs.arguments.map((input, i) => {
                if (input.opcode === InputOpcode.PROCEDURE_ARGUMENT) {
                    integers[i] = this.argumentIntegers[/** @type {any} */ (input.inputs).index];
                }
                // Arguments and constants are used directly, see inline()
                const isDirect = (
                    input.opcode === InputOpcode.CONSTANT || input.opcode === InputOpcode.PROCEDURE_ARGUMENT
                );
                const integer = isDirect ? null : this.integer(input, false);
                if (!integer) {
                    return isDirect || isNumeric[i] ?
                        this.value(input) :
                        this.storedValue(input, argumentUse(procedure.procedureCode, procedure.arguments[i]));
                }
                const local = this.temporary(I32);
                integers[i] = local;
                return [integer, op.tee(local), op.f64converts];
            });
        } else {
            all = this.operands(inputs.arguments.map(i => [i, 'v']))
                .map((code, i) => (
                    isNumeric[i] ? code : this.storedValue(inputs.arguments[i], argumentUse(procedure.procedureCode, procedure.arguments[i]), code)
                ));
        }
        if (procedure.stack === null) {
            // Still need to run the arguments
            return [all.map(i => [i, op.drop]), isInput ? EMPTY : []];
        }

        const info = this.analysis.procedure(inputs.variant);
        const count = procedure.arguments.length;
        /** @type {any[]} */
        let args = all.slice(0, count);
        while (args.length < count) args.push(isNumeric[args.length] ? op.f64(0) : EMPTY);
        for (const extra of all.slice(count)) args.push([extra, op.drop]);

        const pausesFirst = (
            !this.script.isWarp && inputs.code === this.script.procedureCode
        ) || (isInput && this.isInHat);
        if (pausesFirst) {
            // Arguments have to be evaluated before the pause.
            args = args.map((code, i) => {
                if (i >= count) {
                    this.before.push(this.atom(code));
                    return [];
                }
                const local = this.savedTemporary(F64);
                this.before.push(this.atom([code, op.set(local)]));
                return op.get(local);
            });
            this.before.push(this.yieldAtom());
        }

        if (!pausesFirst && this.canInline(inputs.variant)) {
            return this.inline(inputs, args.slice(0, count), args.slice(count), facts, integers, isInput);
        }

        const func = /** @type {Func} */ (info.func);
        const makeCall = () => {
            const prepare = [this.prepareFor(info), info.exits ? this.simplifyFacts() : []];
            if (!info.exits) return [op.get(0), args, prepare, op.call(func), isInput ? [] : op.drop];
            this.before.push(this.pausable(
                [op.get(0), op.i32(0), args, prepare, op.call(func)],
                [op.get(0), op.i32(1), procedure.arguments.map(() => op.f64(0)), op.call(func)]
            ));
            return [];
        };

        const guard = isInput || pausesFirst ? null : this.generator.guardOf(inputs.variant);
        if (guard) {
            const start = [];
            args = args.map((code, i) => {
                if (i < count && i < inputs.arguments.length && inputs.arguments[i].opcode === InputOpcode.CONSTANT) return code;
                if (i >= count) {
                    start.push(code);
                    return [];
                }
                const local = this.temporary(F64);
                start.push(code, op.set(local));
                return op.get(local);
            });
            this.before.push(this.atom(start));
            const known = isNumeric.map((isNumber, i) => facts[i] || (isNumber ? REAL_NUMBER : undefined));
            const condition = this.withArguments(procedure, inputs, args, known, () => this.boolean(guard.condition));
            this.before.push(this.ifAtom([condition, guard.isNegated ? op.i32eqz : []], () => {
                const [atoms, code] = this.collect(makeCall);
                atoms.push(this.atom(code));
                return atoms;
            }));
            return [];
        }

        const code = makeCall();
        if (!info.exits || !isInput) return code;
        const result = this.savedTemporary(F64);
        this.before.push(this.atom([op.i32(0), op.f64load(L.RESULT), op.set(result)]));
        return op.get(result);
    }

    /**
     * @param {string} variant
     * @returns {boolean} true if the custom block should become a part of this function instead of being called.
     */
    canInline (variant, isInLoop = this.loops.length > 0) {
        if (this.analysis.procedure(variant).exits) return false;
        const {size} = this.analysis.effectsOf(this.generator.procedures[variant].stack);
        return (
            size <= (
                isInLoop && this.generator.loopAnalysis.isCalledOnce(variant) ? MAX_INLINE_SIZE_ONCE : MAX_INLINE_SIZE
            ) &&
            this.inlinedSize + size <= MAX_INLINED_BLOCKS &&
            variant !== this.script.procedureVariant &&
            this.inlining.every(i => i.variant !== variant)
        );
    }

    /**
     * Compile an input from another custom block that can't change anything.
     * @param {any} procedure IntermediateScript
     * @param {any} inputs of the block that calls it
     * @param {any[]} args Code that leaves the value of each argument
     * @param {Array<import('./facts').Fact|undefined>} facts What is known about them
     * @param {() => any} callback
     * @returns {any} what the callback returned
     */
    withArguments (procedure, inputs, args, facts, callback) {
        const {script, argumentCode, argumentFacts, argumentInputs, argumentIntegers, argumentPrefix} = this;
        this.inlinedSize++;
        this.script = procedure;
        this.argumentCode = args;
        this.argumentFacts = facts;
        this.argumentInputs = inputs.arguments.map(i => this.constantOf(i) || i);
        this.argumentIntegers = [];
        this.argumentPrefix = `argument in ${this.inlinedSize}:`;
        const result = callback();
        const {indexLocals, numberLocals, textLocals, state} = this;
        for (const keys of [indexLocals, numberLocals, textLocals, state.indexes, state.numbers, state.texts]) {
            for (const key of keys.keys()) if (key.startsWith(this.argumentPrefix)) keys.delete(key);
        }
        Object.assign(this, {script, argumentCode, argumentFacts, argumentInputs, argumentIntegers, argumentPrefix});
        return result;
    }

    /**
     * Compile a custom block as a part of this function.
     * @param {any} inputs
     * @param {any[]} args Code for each argument
     * @param {any[]} extraArgs Code to run that leaves nothing
     * @param {import('./facts').Fact[]} facts What is known about each argument
     * @param {Array<number|undefined>} integers See argumentIntegers
     * @param {boolean} isInput
     * @returns {any} code that leaves f64 if isInput, otherwise nothing.
     */
    inline (inputs, args, extraArgs, facts, integers, isInput) {
        const {variant} = inputs;
        const procedure = this.generator.procedures[variant];
        this.inlinedSize += this.analysis.effectsOf(procedure.stack).size;

        const code = [];
        const setLocals = [];
        const argumentCode = args.map((arg, i) => {
            // Arguments never change, so these can be used directly.
            const {opcode} = inputs.arguments[i] || {opcode: InputOpcode.CONSTANT};
            if (opcode === InputOpcode.CONSTANT || opcode === InputOpcode.PROCEDURE_ARGUMENT) return arg;
            const local = this.temporary(F64);
            code.push(arg);
            setLocals.unshift(op.set(local));
            return op.get(local);
        });
        code.push(extraArgs, setLocals);

        const outer = {
            script: this.script,
            usedModulo: this.usedModulo,
            argumentCode: this.argumentCode,
            argumentFacts: this.argumentFacts,
            argumentInputs: this.argumentInputs,
            argumentIntegers: this.argumentIntegers,
            argumentPrefix: this.argumentPrefix
        };
        const block = {variant, label: new Label(), result: isInput ? this.temporary(F64) : -1, exits: []};
        this.script = procedure;
        this.argumentCode = argumentCode;
        this.argumentFacts = facts;
        this.argumentIntegers = integers;
        this.argumentInputs = inputs.arguments.map(i => this.constantOf(i) || i);
        this.argumentPrefix = `argument in ${this.inlinedSize}:`;
        this.inlining.push(block);
        // The current block can put values in temporary variables before this code runs, even if it asks for these
        // variables after this code was compiled. So they can't be the ones that are used here.
        const {freeTemporaries} = this;
        this.freeTemporaries = {[I32]: [], [I64]: [], [F64]: []};
        const atoms = this.stack(procedure.stack);
        if (!this.state.unreachable) atoms.push(this.atom(this.return(null)));
        for (const type of [I32, I64, F64]) {
            for (const index of this.freeTemporaries[type]) this.temporaries.push([type, index]);
        }
        this.freeTemporaries = freeTemporaries;
        this.inlining.pop();
        this.script = outer.script;
        this.argumentCode = outer.argumentCode;
        // Only matters for blocks that are in the same script as the one that moves the sprite
        this.usedModulo = outer.usedModulo;
        this.argumentFacts = outer.argumentFacts;
        this.argumentInputs = outer.argumentInputs;
        this.argumentIntegers = outer.argumentIntegers;
        for (const key of this.indexLocals.keys()) {
            if (!key.startsWith(this.argumentPrefix)) continue;
            this.freeIndexLocals.push(/** @type {number} */ (this.indexLocals.get(key)));
            this.indexLocals.delete(key);
        }
        for (const key of this.numberLocals.keys()) if (key.startsWith(this.argumentPrefix)) this.numberLocals.delete(key);
        for (const key of this.textLocals.keys()) if (key.startsWith(this.argumentPrefix)) this.textLocals.delete(key);
        this.argumentPrefix = outer.argumentPrefix;

        // All places where the custom block ends come together here.
        const [first, ...others] = block.exits;
        let {state} = first;
        for (const {state: other} of others) state = this.merge(state, other).state;
        for (const exit of block.exits) {
            exit.code.push(this.leave(exit.state, state));
        }
        this.state = state;

        return [
            code,
            op.block(block.label, VOID, this.assemble(atoms)),
            isInput ? op.get(block.result) : []
        ];
    }

    /**
     * A block that is run by JavaScript and might pause.
     * @param {any} node
     * @param {boolean} hasResult
     * @param {boolean} useFlags See generateCompatibilityLayerCall in jsgen
     * @param {number} [stackFrame] For blocks with branches: local variable with the object that they use as stack frame
     * @returns {Atom[]}
     */
    site (node, hasResult, useFlags, stackFrame = -1) {
        const {generator} = this;
        const {inputs, opcode} = node;
        /** @type {any} */
        const site = {
            kind: 'compat',
            opcode: inputs.opcode,
            id: inputs.id,
            fields: inputs.fields || {},
            isWarp: this.script.isWarp,
            stuckAddress: this.stuckCounter(),
            hasResult,
            useFlags,
            hasBranches: stackFrame !== -1,
            isLoop: inputs.blockType === BlockType.LOOP
        };
        let args = inputs.inputs;
        if (opcode === StackOpcode.ADDON_CALL) {
            site.kind = 'addon';
            site.opcode = inputs.code;
            site.id = inputs.blockId;
            args = inputs.arguments;
        } else if (opcode === StackOpcode.EVENT_BROADCAST_AND_WAIT) {
            site.kind = 'broadcastAndWait';
            args = {BROADCAST_OPTION: inputs.broadcast};
        }
        site.names = Object.keys(args);
        if (site.names.length >= L.MAX_ARGS) throw new UnsupportedError('too many inputs');
        const index = generator.sites.length;
        generator.sites.push(site);

        const [atoms, codes] = this.collect(() => this.operands(site.names.map(i => [args[i], 'v'])));
        const locals = codes.map(() => this.temporary(F64));
        const start = [
            codes.map((code, i) => [code, op.set(locals[i])]),
            locals.map((local, i) => storeArg(i, op.get(local))),
            stackFrame === -1 ? [] : storeArg(locals.length, op.get(stackFrame)),
            this.prepareFor(WRITE_ALL),
            op.get(0), op.i32(index), op.call(generator.js('startSite'))
        ];
        atoms.push(this.pausable(
            start,
            op.call(generator.js('resumeSite')),
            useFlags ? [
                op.get(this.status), op.i32(STATUS_RESUMED_FROM_PROMISE), op.i32eq,
                op.brIf(this.loops[this.loops.length - 1])
            ] : []
        ));
        return atoms;
    }

    /**
     * @returns {number} Address of this script's counter for checking whether it is stuck.
     */
    stuckCounter () {
        if (this.stuckAddress === 0) {
            this.stuckAddress = this.generator.store.alloc(8);
            this.generator.store.I32[this.stuckAddress >>> 2] = 0;
        }
        return this.stuckAddress;
    }

    // --- Stacked blocks ---

    /**
     * @param {any} stack IntermediateStack
     * @param {boolean} [isLast] true if the end of this stack is the end of an iteration of a loop
     * @returns {Atom[]}
     */
    stack (stack, isLast = false) {
        const atoms = [];
        const {blocks: list} = stack;
        for (let i = 0; i < list.length && !this.state.unreachable; i++) {
            // Temporary variables can be used again by the next block
            const {temporaries, savedTemporaries} = this;
            this.temporaries = [];
            this.savedTemporaries = [];
            // Those with other blocks inside of them do this for their inputs.
            const {opcode} = list[i];
            if (opcode !== StackOpcode.CONTROL_IF_ELSE && opcode !== StackOpcode.CONTROL_WHILE) {
                atoms.push(this.atom(this.noteChanges(list[i])));
            }
            const [before, code] = this.collect(() => {
                const pair = this.insertAndDelete(list[i], list[i + 1]);
                if (!pair) return this.stacked(list[i], isLast && i === list.length - 1);
                i++;
                return pair;
            });
            if (!KEEPS_POSITION.has(opcode)) this.state.positions.clear();
            // Replacing an item does this itself.
            if (opcode !== StackOpcode.LIST_REPLACE) {
                for (const key of this.analysis.effectsOf(list[i]).changedLists) this.state.forgetItems(key);
            }
            atoms.push(...before);
            if (code.length) atoms.push(this.atom(code));
            for (const [type, index] of this.temporaries) this.freeTemporaries[type].push(index);
            for (const [type, index] of this.savedTemporaries) this.freeSaved[type].push(index);
            this.temporaries = temporaries;
            this.savedTemporaries = savedTemporaries;
        }
        return atoms;
    }

    /**
     * @param {any} block IntermediateStackBlock
     * @param {boolean} isLast
     * @returns {any[]} code
     */
    stacked (block, isLast) {
        const {generator} = this;
        const {inputs} = block;
        switch (block.opcode) {
        case StackOpcode.LOOKS_EFFECT_SET:
        case StackOpcode.LOOKS_EFFECT_CHANGE:
            // The input isn't evaluated either if there is no such effect.
            if (!Object.prototype.hasOwnProperty.call(generator.target.effects, inputs.effect)) return [];
            break;

        case StackOpcode.NOP:
            return [];

        case StackOpcode.CONTROL_IF_ELSE: {
            this.before.push(this.atom(this.noteChanges(inputs.condition)));
            const skipLabel = new Label();
            const skip = this.jump(inputs.condition, skipLabel, false);
            this.before.push(this.ifAtom(
                null,
                () => this.stack(inputs.whenTrue, isLast),
                () => this.stack(inputs.whenFalse, isLast),
                skip, skipLabel
            ));
            return [];
        }
        case StackOpcode.CONTROL_REPEAT: {
            const run = this.deleteRun(block);
            if (run) return run;
            this.loop(block);
            return [];
        }
        case StackOpcode.CONTROL_WHILE:
        case StackOpcode.CONTROL_FOR:
            this.loop(block);
            return [];

        case StackOpcode.CONTROL_STOP_SCRIPT:
            return this.return(null);
        case StackOpcode.PROCEDURE_RETURN:
            // The value isn't evaluated if nobody is going to use it.
            return this.return(this.script.isProcedure ? this.value(inputs.value) : null);
        case StackOpcode.CONTROL_STOP_ALL: {
            const code = [this.flush(), op.call(generator.js('stopAll')), this.retire()];
            this.state.unreachable = true;
            return code;
        }
        case StackOpcode.CONTROL_CLONE_DELETE:
            return [
                this.flush(),
                op.get(0), op.call(generator.js('deleteClone')),
                op.if(VOID, this.retire())
            ];

        case StackOpcode.SENSING_TIMER_RESET:
            return [op.i32(0), op.i32(0), op.f64load(L.NOW), op.f64store(L.TIMER_START)];

        case StackOpcode.CONTROL_WAIT: {
            const now = [op.i32(0), op.f64load(L.NOW)];
            const start = this.savedTemporary(F64);
            // The time starts before the number of seconds is evaluated. That matters if it takes a while.
            this.before.push(this.atom([now, op.set(start)]));
            const seconds = this.number(inputs.seconds);
            const duration = this.savedTemporary(F64);
            // Don't run again before then. A bit earlier because of rounding.
            const sleep = [
                op.i32(0), op.get(start), op.get(duration), op.f64add, op.f64(1), op.f64sub, op.f64store(L.WAKE_AT)
            ];
            this.before.push(this.atom([
                op.f64(0), seconds, op.f64(1000), op.f64mul, op.f64max, op.set(duration),
                op.call(generator.js('requestRedraw')),
                // Already for the first pause, because the project can be paused then. See RunningScript.getTimer()
                this.script.isWarp ? [] : sleep
            ]));
            if (!this.script.isWarp) this.before.push(this.yieldAtom());
            this.waitLoop(() => [now, op.get(start), op.f64sub, op.get(duration), op.f64lt], sleep);
            return [];
        }
        case StackOpcode.MOTION_GLIDE:
            return this.glide(inputs);
        case StackOpcode.CONTROL_WAIT_UNTIL:
            this.waitLoop(
                () => [this.boolean(inputs.condition), op.i32eqz],
                this.canChange(inputs.condition) ? [op.i32(1), op.set(this.busy)] : []
            );
            return [];

        case StackOpcode.VAR_SET: {
            let code;
            if (this.canBeIdle && !this.state.isBusy) {
                const old = this.temporary(F64);
                // Has to be compiled and run before the new value, which can use the same local variable.
                this.before.push(this.atom([this.readVariable(inputs.variable), op.set(old)]));
                const fact = this.factOf(inputs.value);
                code = [
                    this.writeVariable(inputs.variable, this.storedValue(inputs.value, useOf(inputs.variable)), fact),
                    op.get(this.slot(inputs.variable).local), op.i64reinterpret,
                    op.get(old), op.i64reinterpret, op.i64ne, op.get(this.busy), op.i32or, op.set(this.busy)
                ];
            } else {
                code = this.setVariable(inputs.variable, inputs.value);
            }
            if (inputs.variable.isCloud) {
                return [
                    code, this.flush(), storeArg(0, this.readVariable(inputs.variable)),
                    this.constantHandle(inputs.variable.name), op.call(generator.js('updateCloud'))
                ];
            }
            return code;
        }

        case StackOpcode.LIST_ADD: {
            const value = this.storedValue(inputs.item, listUse(inputs.list.name));
            const item = this.temporary(F64);
            const {base, offset, pointer} = this.list(inputs.list);
            const {data, length, prepare} = this.listLocals(inputs.list);
            return [
                value, op.set(item), prepare,
                op.get(length), base, op.i32load(offset + L.LIST_CAPACITY), op.i32eq,
                op.ifUnlikely(VOID, [
                    pointer, op.call(generator.js('listGrow')),
                    base, op.i32load(offset + L.LIST_DATA), op.set(data)
                ]),
                this.noteListItem(inputs.list, inputs.item, item),
                op.get(data), op.get(length), op.i32(3), op.i32shl, op.i32add, op.get(item), op.f64store(),
                base, op.get(length), op.i32(1), op.i32add, op.tee(length), op.i32store(offset + L.LIST_LENGTH)
            ];
        }
        case StackOpcode.LIST_DELETE_ALL: {
            const {base, offset} = this.list(inputs.list);
            const {length, prepare} = this.listLocals(inputs.list);
            return [
                prepare, base, op.i32(0), op.tee(length), op.i32store(offset + L.LIST_LENGTH),
                forgetSearches(base, offset),
                // Nothing was added, but the text that was in it is garbage now.
                base, op.i32(1), op.i32store(offset + L.LIST_CHANGED)
            ];
        }
        case StackOpcode.LIST_DELETE: {
            const {base, offset, pointer} = this.list(inputs.list);
            if (inputs.index.isConstant('last')) {
                const {length, prepare} = this.listLocals(inputs.list);
                return [
                    prepare, op.get(length),
                    op.if(VOID, [
                        forgetSearches(base, offset),
                        base, op.get(length), op.i32(1), op.i32sub, op.tee(length), op.i32store(offset + L.LIST_LENGTH)
                    ])
                ];
            }
            if (this.isNumericIndex(inputs.index)) {
                return [
                    pointer, this.listPosition(inputs.list, inputs.index, 0), op.i32(1),
                    op.call(generator.use('listDelete')), this.updateList(inputs.list)
                ];
            }
            return [
                pointer, this.value(inputs.index), op.i32(1), op.call(generator.use('listDeleteRun')),
                this.updateList(inputs.list)
            ];
        }
        case StackOpcode.LIST_INSERT: {
            const {pointer} = this.list(inputs.list);
            if (this.analysis.effectsOf(inputs.item).changes) {
                // The index has to be converted at the end, because that can depend on what the item did: the list could
                // have a different length, and "random" uses the next random number.
                const [index, item] = this.operands([[inputs.index, 'v'], [inputs.item, 'v']]);
                const indexLocal = this.temporary(F64);
                const itemLocal = this.temporary(F64);
                return [
                    index, op.set(indexLocal), item, op.set(itemLocal),
                    pointer, pointer, op.get(indexLocal), op.i32(1), op.call(generator.use('listIndex')),
                    op.get(itemLocal), op.call(generator.use('listInsert')), this.updateList(inputs.list)
                ];
            }
            return [
                pointer, this.listPosition(inputs.list, inputs.index, 1), this.storedValue(inputs.item, listUse(inputs.list.name)),
                op.call(generator.use('listInsert')), this.updateList(inputs.list)
            ];
        }
        case StackOpcode.LIST_REPLACE: {
            const list = this.list(inputs.list);
            const at = this.temporary(I32);
            const item = this.temporary(F64);
            const loadAgain = index => this.isolated(() => [
                list.pointer, this.value(index), op.call(generator.use('listGet'))
            ]);
            // Only call this after compiling the inputs, because they could contain something that changes the list.
            const access = (isInside = limit => [op.get(at), limit, op.i32ltu]) => {
                const {data, length, prepare} = this.listLocals(inputs.list);
                const {replaced, notReplaced} = this.rememberItem(block, item, EMPTY);
                return [
                    prepare,
                    isInside(op.get(length)),
                    op.ifLikely(VOID, [
                        this.noteListItem(inputs.list, inputs.item, item), forgetSearches(list.base, list.offset),
                        op.get(data), op.get(at), op.i32(3), op.i32shl, op.i32add, op.get(item), op.f64store(),
                        replaced
                    ], notReplaced.length ? notReplaced : null)
                ];
            };
            if (inputs.index.opcode === InputOpcode.CONSTANT && this.hasNumericIndex(inputs.index)) {
                const index = this.zeroBasedIndex(inputs.index);
                const value = this.storedValue(inputs.item, listUse(inputs.list.name));
                return [index, op.set(at), value, op.set(item), access()];
            }
            const integer = this.analysis.canExit(inputs.item) ?
                null :
                this.integerIndex(this.withoutIndexCast(inputs.index), at);
            if (integer) {
                const value = this.storedValue(inputs.item, listUse(inputs.list.name));
                return [integer.code, value, op.set(item), access(integer.isInside)];
            }
            const indexInput = this.withoutIndexCast(inputs.index);
            const quick = this.hasEffects(inputs.item) ? null : this.quickIndex(indexInput);
            if (quick) {
                const value = this.storedValue(inputs.item, listUse(inputs.list.name));
                const {data, length, prepare} = this.listLocals(inputs.list);
                const wide = this.temporary(I64);
                const {replaced, notReplaced} = this.rememberItem(block, item, loadAgain(indexInput));
                return [
                    quick, op.set(wide), value, op.set(item), prepare,
                    op.get(wide), op.get(length), op.i64extendu, op.i64ltu,
                    op.ifLikely(VOID, [
                        this.noteListItem(inputs.list, inputs.item, item), forgetSearches(list.base, list.offset),
                        op.get(data), op.get(wide), op.i32wrap, op.i32(3), op.i32shl, op.i32add, op.get(item), op.f64store(),
                        replaced
                    ], this.isolated(() => [
                        list.pointer, this.value(indexInput), op.get(item), op.call(this.generator.use('listReplace')),
                        notReplaced
                    ]))
                ];
            }
            const [index, value] = this.operands([[this.withoutIndexCast(inputs.index), 'v'], [inputs.item, 'v']]);
            const local = this.temporary(F64);
            const {replaced, notReplaced} = this.rememberItem(
                block, item, [list.pointer, op.get(local), op.call(generator.use('listGet'))]
            );
            return [
                index, op.set(local), value, op.set(item),
                this.listItem(
                    inputs.list, local, VOID, address => [
                        this.noteListItem(inputs.list, inputs.item, item), forgetSearches(list.base, list.offset),
                        address, op.get(item), op.f64store(), replaced
                    ],
                    [list.pointer, op.get(local), op.get(item), op.call(generator.use('listReplace')), notReplaced]
                )
            ];
        }

        case StackOpcode.PROCEDURE_CALL:
            return this.call(block, false);

        case StackOpcode.COMPATIBILITY_LAYER:
            if (inputs.blockType === BlockType.CONDITIONAL || inputs.blockType === BlockType.LOOP) {
                this.branches(block, isLast);
                return [];
            }
            this.before.push(...this.site(block, false, isLast));
            return [];
        case StackOpcode.ADDON_CALL:
        case StackOpcode.EVENT_BROADCAST_AND_WAIT:
            this.before.push(...this.site(block, false, false));
            return [];

        case StackOpcode.VISUAL_REPORT:
            return [
                storeArg(0, this.value(inputs.input)),
                op.get(0), this.constantHandle(`${this.script.topBlockId}`), op.call(generator.js('visualReport'))
            ];
        case StackOpcode.DEBUGGER:
            return [op.call(generator.js('debugger'))];

        case StackOpcode.HAT_EDGE:
        case StackOpcode.HAT_PREDICATE: {
            this.isInHat = true;
            let condition = this.boolean(inputs.condition);
            this.isInHat = false;
            if (block.opcode === StackOpcode.HAT_EDGE) {
                condition = [
                    op.get(0), this.constantHandle(inputs.id), condition, op.call(generator.js('edge'))
                ];
            }
            this.before.push(this.atom([condition, op.i32eqz, op.if(VOID, [
                this.storeVariables(this.state.dirty), this.retire()
            ])]));
            this.before.push(this.yieldAtom());
            return [];
        }

        case StackOpcode.MOTION_X_CHANGE:
        case StackOpcode.MOTION_Y_CHANGE:
        case StackOpcode.LOOKS_SIZE_CHANGE: {
            const code = this.changeAfterInput(block);
            if (code) return code;
            break;
        }
        case StackOpcode.MOTION_X_SET:
        case StackOpcode.MOTION_Y_SET:
        case StackOpcode.MOTION_XY_SET: {
            this.usedModulo = false;
            const code = this.changeAfterInput(block) || this.jsStacked(block);
            if (!this.usedModulo) return code;
            return [
                code,
                op.i32(0), op.i32load(L.INTERPOLATION),
                op.if(VOID, [op.get(0), op.call(generator.js('resetInterpolation'))])
            ];
        }
        }

        if (blocks.monitors[block.opcode]) return this.showMonitor(block);
        if (blocks.stacked[block.opcode]) return this.jsStacked(block);
        throw new UnsupportedError(`block ${block.opcode}`);
    }

    /**
     * Some projects show or hide the same variable thousands of times per frame. Only the first time does something.
     * @param {any} block
     */
    showMonitor (block) {
        const {variable, isVisible} = blocks.monitors[block.opcode];
        const state = this.generator.store.monitorState(block.inputs[variable].id);
        // Leaves the value that the state has if there is nothing to do
        const wanted = [op.i32(0), op.i32load(L.MONITOR_VERSION), isVisible ? [op.i32(1), op.i32or] : []];
        return [
            op.i32(0), op.i32load(state), wanted, op.i32ne,
            op.if(VOID, [this.jsStacked(block), op.i32(0), wanted, op.i32store(state)])
        ];
    }

    /** @param {any} block */
    jsStacked (block) {
        const quick = this.generator.hasForeignCode ? null : motion.compileStacked(this, block);
        if (quick) return quick;
        const definition = blocks.stacked[block.opcode];
        if (definition.notStage && this.generator.target.isStage) return [];
        const args = this.jsArguments(block, definition);
        const before = this.prepareForDefinition(definition);
        return [args, before, op.call(this.generator.jsBlock('stacked', block.opcode, definition))];
    }

    /**
     * JavaScript reads the old position or size of the sprite before it evaluates the input. That only makes a
     * difference if the input runs something that could change them.
     * @param {any} block
     * @returns {any[]|null} code or null if the normal way does the same
     */
    changeAfterInput (block) {
        const {generator} = this;
        const {inputs, opcode} = block;
        const input = {
            [StackOpcode.MOTION_X_CHANGE]: inputs.dx,
            [StackOpcode.MOTION_Y_CHANGE]: inputs.dy,
            [StackOpcode.MOTION_Y_SET]: inputs.y,
            [StackOpcode.LOOKS_SIZE_CHANGE]: inputs.size
        }[opcode];
        if (!input || !(this.canExit(input) || this.analysis.effectsOf(input).calls.size > 0)) return null;

        const read = name => {
            const saved = this.savedTemporary(F64);
            this.before.push(this.atom([op.get(0), op.call(generator.js(name)), op.set(saved)]));
            return op.get(saved);
        };
        const set = (newOpcode, ...values) => {
            const definition = blocks.stacked[newOpcode];
            const before = this.prepareForDefinition(definition);
            return [op.get(0), values, before, op.call(generator.jsBlock('stacked', newOpcode, definition))];
        };
        if (opcode === StackOpcode.LOOKS_SIZE_CHANGE) {
            const size = read('sizeOf');
            return set(StackOpcode.LOOKS_SIZE_SET, [size, this.number(input), op.f64add]);
        }
        const x = read('xOf');
        if (opcode === StackOpcode.MOTION_X_CHANGE) {
            return set(StackOpcode.MOTION_X_SET, [x, this.number(input), op.f64add]);
        }
        if (opcode === StackOpcode.MOTION_Y_SET) return set(StackOpcode.MOTION_XY_SET, x, this.number(input));
        const y = read('yOf');
        return set(StackOpcode.MOTION_XY_SET, x, [y, this.number(input), op.f64add]);
    }

    /** Code to end the whole thread. */
    retire () {
        return [op.i32(STATUS_RETIRED), op.return];
    }

    /**
     * Compile the end of this script.
     * @param {any} value code that leaves f64, or null
     */
    return (value) {
        const code = [];
        const block = this.inlining[this.inlining.length - 1];
        if (block) {
            const end = [];
            if (block.result === -1) {
                if (value) code.push(value, op.drop);
            } else {
                code.push(value || EMPTY, op.set(block.result));
            }
            block.exits.push({state: this.state.clone(), code: end});
            code.push(end, op.br(block.label));
            this.state.unreachable = true;
            return code;
        }
        if (this.script.isProcedure) {
            // Runs before writing variables back, as it could write some of them.
            const local = this.temporary(F64);
            code.push(value || EMPTY, op.set(local), this.flush());
            if (this.exits) code.push(op.i32(0), op.get(local), op.f64store(L.RESULT), op.i32(0));
            else code.push(op.get(local));
        } else {
            code.push(this.flush());
            if (this.exits) code.push(op.i32(0));
        }
        code.push(op.return);
        this.state.unreachable = true;
        return code;
    }

    // --- Loops ---

    /**
     * Prepare variables for a loop. Those that it uses are loaded before it starts if possible.
     * @param {any[]} nodes Everything that runs in the loop
     * @param {any} place code that leaves the number of the place for resuming this loop
     * @returns {any} code to run before the loop
     */
    enterLoop (nodes, place) {
        const {state} = this;
        const next = new VariableState();
        const uses = new Map();
        const sets = new Set();
        const others = new Set();
        let canKeep = this.script.isWarp;
        let readsAll = false;
        /** @type {Set<string>} */
        const inlined = new Set();
        /** Same, but only those whose effects are complete */
        let visited = new Set();
        let isInlined = false;
        const visit = node => {
            if (visitParts(node)) return;
            const effects = this.analysis.effectsOf(node);
            for (const [key, variable] of effects.uses) uses.set(key, variable);
            for (const key of effects.sets) sets.add(key);
            readsAll = readsAll || effects.readsAll;
            if (effects.writesAll || effects.pauses) canKeep = false;
            for (const variant of effects.calls) {
                if (this.canInline(variant, true)) {
                    inlined.add(variant);
                    if (!visited.has(variant)) {
                        visited.add(variant);
                        const old = isInlined;
                        isInlined = true;
                        visit(this.generator.procedures[variant].stack);
                        isInlined = old;
                    }
                    continue;
                }
                const info = this.analysis.procedure(variant);
                const guard = this.generator.guardOf(variant);
                if (guard) for (const [key, variable] of this.analysis.effectsOf(guard.condition).uses) uses.set(key, variable);
                for (const key of info.writes) others.add(key);
                readsAll = readsAll || info.readsAll;
                if (info.writesAll || info.pauses) canKeep = false;
            }
        };
        /**
         * What runs right before the end of the script can't change anything for the next iteration.
         * @param {any} node
         * @returns {boolean} true if the parts of the node were visited, so that there is nothing more to do
         */
        const visitParts = node => {
            if (node.blocks) {
                const last = node.blocks[node.blocks.length - 1];
                if (
                    last && !isInlined &&
                    (last.opcode === StackOpcode.CONTROL_STOP_SCRIPT || last.opcode === StackOpcode.PROCEDURE_RETURN)
                ) {
                    const old = {others: [...others], canKeep, readsAll, visited: new Set(visited)};
                    node.blocks.forEach(visit);
                    others.clear();
                    old.others.forEach(key => others.add(key));
                    ({canKeep, readsAll, visited} = old);
                } else {
                    node.blocks.forEach(visit);
                }
                return true;
            }
            switch (node.opcode) {
            case StackOpcode.CONTROL_IF_ELSE:
                visit(node.inputs.condition);
                visit(node.inputs.whenTrue);
                visit(node.inputs.whenFalse);
                return true;
            case StackOpcode.CONTROL_WHILE:
                visit(node.inputs.condition);
                visit(node.inputs.do);
                return true;
            case StackOpcode.CONTROL_REPEAT:
                visit(node.inputs.times);
                visit(node.inputs.do);
                return true;
            }
            return false;
        };
        nodes.forEach(visit);
        if (canKeep) {
            for (const key of state.valid) if (!others.has(key)) next.valid.add(key);
            for (const key of uses.keys()) if (!others.has(key)) next.valid.add(key);
            if (readsAll) for (const key of next.valid) if (key.startsWith('list:')) next.valid.delete(key);
            for (const key of state.dirty) if (next.valid.has(key)) next.dirty.add(key);
            for (const key of sets) if (next.valid.has(key)) next.dirty.add(key);
        }
        const load = [];
        for (const key of next.valid) {
            if (!state.valid.has(key)) {
                this.slot(uses.get(key));
                load.push(key);
            }
        }

        const known = new Map(state.facts);
        const simplify = this.simplifyFacts();
        if (canKeep && this.canGuess) this.guessFacts(nodes, inlined, next, sets, known, uses);
        const store = this.storeVariables([...state.dirty].filter(key => !next.dirty.has(key)));
        const code = [simplify, store, this.loadVariables(load)];
        if (canKeep) {
            const indexes = this.ownKeys(this.generator.loopAnalysis.indexesIn(nodes, inlined));
            for (const key of new Set([...indexes, ...state.indexes])) {
                const base = factorlessKey(key);
                const isArgument = key.startsWith(this.argumentPrefix);
                if (isArgument || (next.valid.has(base) && !sets.has(base) && !next.whole.has(base))) {
                    next.indexes.add(key);
                }
            }
            const numbers = this.ownKeys(this.generator.loopAnalysis.numbersIn(nodes, inlined));
            for (const key of new Set([...numbers, ...state.numbers])) {
                if (key.startsWith(this.argumentPrefix)) {
                    const fact = this.argumentFacts[+key.substring(this.argumentPrefix.length)];
                    if (!fact || (fact.type & ~InputType.NUMBER) !== 0) next.numbers.add(key);
                } else if (
                    next.valid.has(key) && !sets.has(key) && !isNumber(next.facts.get(key)) &&
                    (state.numbers.has(key) || !this.canGuess || this.generator.isProbablyText(uses.get(key)))
                ) {
                    next.numbers.add(key);
                }
            }
            const texts = this.ownKeys(this.generator.loopAnalysis.textsIn(nodes, inlined));
            for (const key of new Set([...texts, ...state.texts])) {
                if (key.startsWith(this.argumentPrefix) || (next.valid.has(key) && !sets.has(key) && !next.stale.has(key))) {
                    next.texts.add(key);
                }
            }
        }
        const before = state.clone();
        for (const key of load) before.valid.add(key);
        code.push(this.settle(before, next, 0, () => [
            this.storeVariables(next.dirty, before), this.failGuess(place)
        ]));
        for (const key of next.indexes) if (!state.indexes.has(key)) code.push(this.updateIndex(key));
        for (const key of next.numbers) if (!state.numbers.has(key)) code.push(this.updateNumber(key));
        this.isShortLoop = [...nodes, ...[...inlined].map(i => this.generator.procedures[i].stack)]
            .reduce((size, node) => size + this.analysis.effectsOf(node).size, 0) <= MAX_SHORT_LOOP;
        const changedLists = this.isShortLoop ? this.listsChangedBy(nodes) : null;
        const isConstant = key => (
            key.startsWith('list:') ? changedLists !== null && !changedLists.has(key) : next.valid.has(key) && !sets.has(key)
        );
        for (const [key, variables] of state.repeated) {
            if ([...variables].every(isConstant)) next.repeated.set(key, variables);
        }
        for (const key of next.texts) if (!state.texts.has(key)) code.push(this.updateText(key));
        this.state = next;
        if (canKeep) {
            const repeated = this.findRepeated(nodes, inlined, isConstant);
            code.push(this.calculateRepeated(next, repeated));
        }
        return code;
    }

    /**
     * @param {Iterable<string>} keys From LoopAnalysis, which calls all arguments of the current custom block 'argument:0'
     * and so on
     * @returns {string[]} The same with the keys that VariableState uses while a custom block is written into another one
     */
    ownKeys (keys) {
        const result = [];
        for (const key of keys) {
            if (!key.startsWith('argument:')) {
                result.push(key);
                continue;
            }
            const index = +key.substring('argument:'.length);
            const input = this.argumentInputs[index];
            if (!input || input.opcode !== InputOpcode.CONSTANT) result.push(`${this.argumentPrefix}${index}`);
        }
        return result;
    }

    /**
     * Decide what has to be true about variables at the start of each iteration of a loop.
     * @param {any[]} nodes Everything that runs in the loop
     * @param {Set<string>} inlined Custom blocks that are written into the loop
     * @param {VariableState} next The state at the start of each iteration. Facts are added to it.
     * @param {Set<string>} sets Variables that change in the loop
     * @param {Map<string, import('./facts').Fact>} known What is certain before the loop
     * @param {Map<string, any>} uses Variables that the loop uses
     */
    guessFacts (nodes, inlined, next, sets, known, uses) {
        const {state} = this;
        const variables = [...next.valid].filter(key => !key.startsWith('list:'));
        const {facts, whole} = this.generator.loopAnalysis.guess(
            nodes, inlined, variables, known, this.argumentFacts, key => this.generator.canBeNumber(uses.get(key)),
            this.generator.store.getWrongGuesses(this.script)
        );
        for (const [key, fact] of facts) {
            if (isWhole(fact) && !isWhole(known.get(key) || ANYTHING)) this.guessedVariables.set(key, uses.get(key));
        }
        next.facts = facts;
        for (const key of facts.keys()) {
            if (!whole.has(key) && !(state.whole.has(key) && !sets.has(key))) continue;
            next.whole.add(key);
            // Converting it once before the loop is free if nothing needs that.
            if (sets.has(key)) next.stale.add(key);
        }
    }

    /**
     * Code at the end of an iteration, where the script might pause.
     * @param {number} place
     * @param {VariableState} header
     * @param {boolean} canBeStuck
     * @param {any} [beforePause] code
     */
    pauseLoop (place, header, canBeStuck, beforePause = []) {
        const {generator} = this;
        const pause = [
            beforePause,
            this.storeVariables(header.dirty, header),
            op.i32(this.canBeIdle ? STATUS_IDLE : STATUS_PAUSED), op.set(this.status),
            op.i32(place), op.set(this.place),
            op.br(this.exitLabel)
        ];
        if (!this.script.isWarp) return pause;
        // Integers could be too large after many more iterations. See facts.js
        const tooLarge = [];
        for (const [key, fact] of header.facts) {
            if (!isWhole(fact) || (fact.low >= -CHECKED_LIMIT && fact.high <= CHECKED_LIMIT)) continue;
            const isFirst = tooLarge.length === 0;
            const slot = /** @type {any} */ (this.variables.get(key));
            tooLarge.push(
                header.whole.has(key) ? this.isOutside(key, COUNTER) :
                    [op.get(slot.local), op.f64abs, op.f64(CHECKED_LIMIT), op.f64gt],
                isFirst ? [] : op.i32or
            );
        }
        const checkIntegers = tooLarge.length ? [tooLarge, op.if(VOID, [
            this.storeVariables(header.dirty, header), this.failGuess(op.i32(place))
        ])] : [];
        if (canBeStuck) {
            const counter = this.stuckCounter();
            const count = this.temporary(I32);
            return [
                op.i32(0), op.i32(0), op.i32load(counter), op.i32(1), op.i32add, op.tee(count), op.i32store(counter),
                op.get(count), op.i32(generator.store.stuckBudget), op.i32eq,
                op.ifUnlikely(VOID, [
                    op.i32(0), op.i32(0), op.i32store(counter),
                    op.call(generator.js('checkStuck')),
                    op.if(VOID, pause),
                    checkIntegers
                ])
            ];
        }
        if (this.budget === -1) this.budget = this.func.local(I32);
        return [
            op.get(this.budget), op.i32(1), op.i32sub, op.tee(this.budget), op.i32eqz,
            op.ifUnlikely(VOID, [
                op.i32(generator.store.loopBudget), op.set(this.budget),
                op.call(generator.js('check')),
                op.if(VOID, pause),
                checkIntegers
            ])
        ];
    }

    /** @param {any} block */
    loop (block) {
        const {inputs} = block;
        const canBeStuck = this.script.warpTimer || !!inputs.warpTimer;
        const nodes = [block];
        // Counting is a change
        const busy = this.canBeIdle ? [op.i32(1), op.set(this.busy)] : [];

        /** @type {any} Code at the end of an iteration */
        let step = [];
        /** @type {(() => any)|null} Makes code that leaves the loop if there is nothing left to do */
        let condition = null;
        const end = new Label();
        /** @type {(() => any)|null} Makes code for the start of an iteration */
        let start = null;

        switch (block.opcode) {
        case StackOpcode.CONTROL_REPEAT: {
            const {times} = inputs;
            // The number of times is only evaluated once, before the loop
            nodes[0] = inputs.do;
            if (times.opcode === InputOpcode.CONSTANT && Math.abs(+times.inputs.value) < 2 ** 30) {
                const counter = this.savedTemporary(I32);
                this.before.push(this.atom([op.i32(Math.round(+times.inputs.value)), op.set(counter)]));
                condition = () => [op.get(counter), op.i32(0), op.i32les, op.brIf(end)];
                step = [busy, op.get(counter), op.i32(1), op.i32sub, op.set(counter)];
            } else {
                // Infinity becomes the largest integer, which is the same.
                const counter = this.savedTemporary(I64);
                const integer = this.integer(times, false);
                if (integer) {
                    this.before.push(this.atom([integer, op.i64extends, op.set(counter)]));
                } else if (this.isAlways(times, InputType.NUMBER_INT | InputType.NUMBER_INF)) {
                    this.before.push(this.atom([this.number(times), op.i64truncs, op.set(counter)]));
                } else {
                    // Round to the nearest whole number. 0.5 is rounded up.
                    const local = this.temporary(F64);
                    this.before.push(this.atom([
                        this.number(times), op.tee(local), op.i64truncs,
                        op.get(local), op.get(local), op.f64trunc, op.f64sub, op.f64(0.5), op.f64ge,
                        op.i64extendu, op.i64add, op.set(counter)
                    ]));
                }
                condition = () => [op.get(counter), op.i64(0n), op.i64les, op.brIf(end)];
                step = [busy, op.get(counter), op.i64(1n), op.i64sub, op.set(counter)];
            }
            break;
        }
        case StackOpcode.CONTROL_FOR: {
            const counter = this.savedTemporary(F64);
            this.before.push(this.atom([op.f64(0), op.set(counter)]));
            condition = () => {
                const count = this.number(inputs.count);
                return [op.get(counter), count, op.f64lt, op.i32eqz, op.brIf(end)];
            };
            start = () => [
                busy, op.get(counter), op.f64(1), op.f64add, op.set(counter),
                this.writeVariable(inputs.variable, op.get(counter), REAL_NUMBER)
            ];
            break;
        }
        case StackOpcode.CONTROL_WHILE:
            if (this.canChange(inputs.condition)) step = busy;
            if (inputs.condition.opcode !== InputOpcode.CONSTANT || !Cast.toBoolean(inputs.condition.inputs.value)) {
                condition = () => this.jump(inputs.condition, end, false);
            }
            break;
        }

        /** @type {any[]} Filled in when it is known */
        const placeCode = [];
        const {repeated} = this.state;
        const {isShortLoop} = this;
        const prepare = this.enterLoop(nodes, placeCode);
        this.before.push(this.atom(prepare));
        const header = this.state.clone();

        const label = new Label();
        const next = new Label();

        /** @type {Atom[]} */
        const atoms = [];
        let exitState = null;
        if (condition) {
            const [conditionAtoms, code] = this.collect(condition);
            atoms.push(...conditionAtoms, this.atom(code));
            exitState = this.state.clone();
        }
        if (start) atoms.push(this.atom(start()));

        this.loops.push(next);
        atoms.push(...this.stack(inputs.do, true));
        this.loops.pop();
        this.isShortLoop = isShortLoop;

        const firstPlace = atoms.find(i => i.first !== -1);
        const place = ++this.places;
        placeCode.push(op.i32(place));
        if (!this.state.unreachable) {
            // Everything that isn't expected to only be in a local variable when the loop starts again
            const extra = [];
            for (const key of this.state.dirty) if (!header.dirty.has(key)) extra.push(key);
            // enterLoop() can be wrong about which custom blocks are written into this function.
            const missing = [];
            for (const key of header.valid) if (!this.state.valid.has(key)) missing.push(key);
            const last = this.state.clone();
            for (const key of missing) last.valid.add(key);
            atoms.push(this.atom([
                this.storeVariables(extra), this.loadVariables(missing), step,
                this.settle(last, header, MAX_STEP, () => [
                    this.storeVariables(header.dirty, last), this.failGuess(placeCode)
                ]),
                [...header.indexes].filter(key => !last.indexes.has(key)).map(key => this.updateIndex(key)),
                [...header.numbers].filter(key => !last.numbers.has(key)).map(key => this.updateNumber(key)),
                this.calculateRepeated(header, [...header.repeated.keys()].filter(key => !last.repeated.has(key))),
                [...header.texts].filter(key => !last.texts.has(key)).map(key => this.updateText(key)),
                this.pauseLoop(place, header, canBeStuck), op.br(label)
            ]));
        }

        const resume = this.canResume ? this.reloadVariables(header, placeCode) : [];
        this.before.push({
            first: firstPlace ? firstPlace.first : place,
            last: place,
            code: [
                firstPlace || !this.canResume ? [] : [
                    op.get(this.place), op.if(VOID, [op.i32(0), op.set(this.place), resume])
                ],
                op.block(end, VOID,
                    op.loop(label, VOID,
                        // Blocks that just resumed from a promise go to the end of this without pausing again
                        op.block(next, VOID,
                            firstPlace ? this.assemble(atoms, place, resume) : this.assemble(atoms),
                            op.unreachable
                        ),
                        step,
                        op.br(label)
                    )
                )
            ]
        });
        if (exitState) {
            this.state = exitState;
            for (const key of exitState.repeated.keys()) if (!repeated.has(key)) exitState.repeated.delete(key);
        } else {
            this.state = new VariableState();
            this.state.unreachable = true;
        }
    }

    /**
     * An extension block that has branches. See StackOpcode.COMPATIBILITY_LAYER in jsgen
     * @param {any} block
     * @param {boolean} isLast
     */
    branches (block, isLast) {
        const {generator} = this;
        const stackFrame = this.savedTemporary(F64);
        const branch = this.savedTemporary(F64);
        const isLoop = this.savedTemporary(I32);
        this.before.push(this.atom([
            // The block can do anything, so there is no point in keeping variables.
            this.prepareFor(WRITE_ALL),
            op.call(generator.js('createStackFrame')), op.i32(0), op.f64load(L.RESULT), op.set(stackFrame)
        ]));
        const header = this.state.clone();

        const label = new Label();
        const end = new Label();
        const next = new Label();
        const atoms = this.site(block, false, false, stackFrame);
        atoms.push(this.atom([
            op.i32(0), op.f64load(L.RESULT), op.set(branch),
            op.i32(0), op.i32load(L.BRANCH_IS_LOOP), op.set(isLoop),
            // 0 and NaN mean that there is nothing left to do
            op.get(branch), op.f64abs, op.f64(0), op.f64gt, op.i32eqz, op.brIf(end)
        ]));

        this.loops.push(next);
        for (const index of Object.keys(block.inputs.substacks)) {
            atoms.push(this.ifAtom(
                [op.get(branch), op.f64(+index), op.f64eq],
                () => this.stack(block.inputs.substacks[index], isLast)
            ));
        }
        this.loops.pop();

        const place = ++this.places;
        const flush = this.flush();
        atoms.push(this.atom([
            flush,
            op.get(isLoop), op.i32eqz, op.brIf(end),
            this.pauseLoop(place, header, this.script.warpTimer),
            op.br(label)
        ]));

        this.before.push({
            first: atoms.find(i => i.first !== -1).first,
            last: place,
            code: op.block(end, VOID,
                op.loop(label, VOID,
                    op.block(next, VOID, this.assemble(atoms, place), op.unreachable),
                    // The last block of a branch just resumed from a promise. That can only happen if this block is also
                    // the last one of a loop, which then goes on without pausing again.
                    op.get(isLoop), op.brIf(label),
                    isLast ? op.br(this.loops[this.loops.length - 1]) : op.unreachable
                )
            )
        });
        this.state = header;
    }

    /**
     * A loop that does nothing but wait.
     * @param {() => any} makeCondition Makes code that leaves 1 to keep waiting
     * @param {any} [beforePause] code
     */
    waitLoop (makeCondition, beforePause) {
        // Something else has to run to make the condition false, so there is no point in keeping variables.
        this.before.push(this.atom(this.prepareFor(WRITE_ALL)));
        this.state.isBusy = false;
        const header = this.state.clone();
        const label = new Label();
        const end = new Label();
        const [atoms, code] = this.collect(makeCondition);
        atoms.push(this.atom([code, op.i32eqz, op.brIf(end)]));
        const exitState = this.state.clone();
        const flush = this.flush();
        const firstPlace = atoms.find(i => i.first !== -1);
        const place = ++this.places;
        atoms.push(this.atom([flush, this.pauseLoop(place, header, true, beforePause), op.br(label)]));
        this.before.push({
            first: firstPlace ? firstPlace.first : place,
            last: place,
            code: [
                firstPlace ? [] : [op.i32(0), op.set(this.place)],
                op.block(end, VOID,
                    op.loop(label, VOID, firstPlace ? this.assemble(atoms, place) : this.assemble(atoms))
                )
            ]
        });
        this.state = exitState;
    }

    /**
     * Move a sprite to another place a bit further each frame. Only for scripts that aren't in warp. Unlike "wait", this
     * doesn't use the time when the frame started. See glide() in scratch3_motion.
     *
     * While the script is paused, the time when it started is only in SCRIPT_WAKE_AT. See RunningScript.getGlideFrame()
     * @param {any} inputs
     * @returns {any} code to run at the end
     */
    glide ({seconds, x, y}) {
        const {generator} = this;
        const now = op.call(generator.js('now'));
        const setXY = op.call(generator.use('setXY'));
        const values = this.operands([[seconds, 'n'], [x, 'n'], [y, 'n']]);
        const [duration, endX, endY, startX, startY] = Array.from({length: 5}, () => this.savedTemporary(F64));
        const part = this.temporary(F64);
        const start = this.temporary(F64);
        this.before.push(this.atom([
            values, op.set(endY), op.set(endX), op.f64(1000), op.f64mul, op.set(duration),
            now, op.set(start),
            op.get(0), op.f64load(L.TARGET_X), op.set(startX),
            op.get(0), op.f64load(L.TARGET_Y), op.set(startY)
        ]));
        const saveStart = [op.i32(0), op.get(start), op.f64neg, op.f64store(L.WAKE_AT)];
        // After a script was resumed and all of its functions loaded their local variables, only the header is left.
        const header = [op.i32(0), op.i32load(L.SP), op.i32(L.SCRIPT_HEADER), op.i32sub];
        // JavaScript finds out the position again each time, which only makes a difference for the next random numbers.
        const random = [op.call(generator.use('random')), op.drop];
        const wasteRandom = x.opcode === InputOpcode.MOTION_RANDOM_X ? [random, random] : [];
        // Between the start and the end
        const move = (from, to) => [
            op.get(from), op.get(part), op.get(to), op.get(from), op.f64sub, op.f64mul, op.f64add
        ];
        this.before.push(this.ifAtom([op.get(duration), op.f64(0), op.f64gt], () => this.collect(() => {
            this.before.push(this.atom(saveStart), this.yieldAtom());
            this.waitLoop(() => [
                wasteRandom,
                header, op.f64load(L.SCRIPT_WAKE_AT), op.f64neg, op.set(start),
                now, op.get(start), op.f64sub, op.tee(part), op.get(duration), op.f64lt,
                op.if(I32, [
                    op.get(part), op.get(duration), op.f64div, op.set(part),
                    op.get(0), move(startX, endX), move(startY, endY), setXY,
                    op.i32(1)
                ], op.i32(0))
            ], [this.noteBusy(), saveStart]);
            this.before.push(this.atom([header, op.f64(0), op.f64store(L.SCRIPT_WAKE_AT)]));
        })[0]));
        return [this.noteBusy(), op.get(0), op.get(endX), op.get(endY), setXY];
    }

    /** @returns {any} code to run if the script does something without pausing afterwards. */
    noteBusy () {
        return this.canBeIdle ? [op.i32(1), op.set(this.busy)] : [];
    }

    // --- Putting it together ---

    /**
     * Decide which arguments have to be whole numbers.
     * @returns {any} code to run at the start of the function, also when it is resumed
     */
    guessArguments () {
        const {script, analysis} = this;
        if (!this.canGuess || !script.isProcedure || !script.isWarp || !analysis.effectsOf(script.stack).loops) return [];
        const {procedures, scripts, loopAnalysis} = this.generator;
        const inlined = new Set();
        const visit = variant => {
            for (const other of analysis.effectsOf(procedures[variant].stack).calls) {
                if (inlined.has(other) || !this.canInline(other)) continue;
                inlined.add(other);
                visit(other);
            }
        };
        visit(script.procedureVariant);
        const failed = new Label();
        const done = new Label();
        this.guessedArguments = loopAnalysis.guessArguments(
            script, [...scripts, ...Object.values(procedures)], inlined, this.generator.store.getWrongGuesses(script)
        );
        const checks = this.guessedArguments.map(i => {
            const local = this.func.local(I32);
            this.argumentFacts[i] = COUNTER;
            this.argumentIntegers[i] = local;
            // -0 is different here
            return [
                this.argumentCode[i], TO_I32, op.tee(local), op.f64converts, op.i64reinterpret,
                this.argumentCode[i], op.i64reinterpret, op.i64ne, op.brIfUnlikely(failed),
                op.get(local), op.i32(CHECKED_LIMIT), op.i32add, op.i32(CHECKED_LIMIT * 2), op.i32gtu,
                op.brIfUnlikely(failed)
            ];
        });
        if (checks.length === 0) return [];
        return op.block(done, VOID,
            op.block(failed, VOID, checks, op.br(done)),
            // This is 0 if the function was not resumed, and then the other version runs from the start.
            this.failGuess(op.get(this.place))
        );
    }

    generate () {
        const start = this.guessArguments();
        const atoms = this.stack(this.script.stack || {blocks: []});
        if (!this.state.unreachable) atoms.push(this.atom(this.return(null)));
        const body = this.assemble(atoms);

        if (!this.exits) {
            this.func.code = [body, op.unreachable];
            return;
        }

        const saved = [
            ...this.script.arguments.map((_, i) => [F64, this.firstArgument + i]),
            ...this.saved
        ];
        const size = (saved.length + 1) * 8;
        const pointer = this.func.local(I32);
        const loads = {[I32]: op.i32load, [I64]: op.i64load, [F64]: op.f64load};
        const stores = {[I32]: op.i32store, [I64]: op.i64store, [F64]: op.f64store};
        // Everything could have changed while the function was paused.
        const variables = this.canBeIdle ? [] :
            [...this.variables].filter(([_, slot]) => slot.length === -1).map(([key]) => key);
        const load = saved.map(([type, local], i) => [op.get(pointer), loads[type]((i + 1) * 8), op.set(local)]);
        const save = saved.map(([type, local], i) => [op.get(pointer), op.get(local), stores[type]((i + 1) * 8)]);
        this.func.code = [
            this.budget === -1 ? [] : [op.i32(this.generator.store.loopBudget), op.set(this.budget)],
            op.get(1),
            this.canResume ? op.if(VOID, [
                op.i32(0), op.i32(0), op.i32load(L.SP), op.i32(size), op.i32sub, op.tee(pointer), op.i32store(L.SP),
                op.get(pointer), op.i32load(), op.set(this.place),
                this.canBeIdle ? [op.get(this.place), op.set(this.resumedAt)] : [],
                load,
                this.loadVariables(variables)
            ]) : op.ifUnlikely(VOID, [
                op.get(0), op.i32(1), this.script.arguments.map(() => op.f64(0)),
                op.call(this.generator.module.import('resume', this.func.name, this.func.params, this.func.results)), op.return
            ]),
            this.canBeIdle ? [op.get(1), op.i32eqz, op.set(this.busy)] : [],
            op.block(this.exitLabel, VOID, start, body, op.unreachable),
            op.get(this.status), op.i32(STATUS_RETIRED), op.i32eq,
            op.if(VOID, this.retire()),
            // Pause or go on with the other version
            op.i32(0), op.i32load(L.SP), op.tee(pointer), op.i32(size), op.i32add,
            op.i32(0), op.i32load(L.SP_LIMIT), op.i32gtu,
            op.if(VOID, [op.i32(size), op.call(this.generator.js('growFrames')), op.set(pointer)]),
            save,
            op.get(pointer), op.get(this.place), op.i32store(),
            op.i32(0), op.get(pointer), op.i32(size), op.i32add, op.i32store(L.SP),
            this.fallback ? [
                op.get(this.status), op.i32(STATUS_WRONG_GUESS), op.i32eq,
                op.if(VOID, [
                    op.get(0), op.i32(1), this.script.arguments.map(() => op.f64(0)), op.call(this.fallback), op.return
                ])
            ] : [],
            this.canBeIdle ? [
                op.i32(STATUS_IDLE), op.i32(STATUS_PAUSED),
                op.get(this.busy), op.i32eqz,
                op.get(this.place), op.get(this.resumedAt), op.i32eq, op.i32and,
                op.get(this.status), op.i32(STATUS_IDLE), op.i32eq, op.i32and,
                op.select
            ] : op.i32(STATUS_PAUSED)
        ];
    }
}

module.exports = {
    quickText,
    WasmGenerator,
    UnsupportedError,
    STATUS_PAUSED,
    STATUS_RETIRED,
    STATUS_RESUMED_FROM_PROMISE,
    STATUS_IDLE
};
