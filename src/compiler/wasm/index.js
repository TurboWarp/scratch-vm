// @ts-check

const log = require('../../util/log');
const {Store} = require('./store');
const {Scheduler} = require('./scheduler');
const {WasmGenerator, UnsupportedError} = require('./wasmgen');
const {createImports} = require('./environment');
const {WasmScript} = require('./running-script');
const {CHECKED_LIMIT} = require('./facts');
const {WRONG_ALWAYS, WRONG_SIGN} = require('./loops');
const L = require('./layout');

/**
 * @fileoverview Compiles scripts to WebAssembly. See README.md for how everything here works together.
 */

/**
 * @param {any} runtime
 * @returns {Store|null} null if this project is too large
 */
const getStore = runtime => {
    if (!runtime.wasmStore) {
        const store = new Store(runtime);
        if (!store.hasSpaceFor(runtime.targets)) {
            runtime.needsMoreThanWasm = true;
            return null;
        }
        store.scheduler = new Scheduler(store);
        // Not earlier, because the runtime would use it even if something went wrong.
        runtime.wasmStore = store;
    }
    return runtime.wasmStore;
};

/** @type {boolean|null} */
let supported = null;
const isSupported = () => {
    if (supported === null) {
        supported = false;
        try {
            // Uses memory.copy, i32.trunc_sat_f64_s, and i64. WebAssembly.validate() would not notice if the page's
            // Content-Security-Policy doesn't allow WebAssembly.
            const module = new WebAssembly.Module(new Uint8Array([
                0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 10, 26, 1, 24, 0,
                65, 0, 65, 0, 65, 0, 252, 10, 0, 0,
                68, 0, 0, 0, 0, 0, 0, 0, 0, 252, 2, 26, 11
            ]));
            // The JavaScript around it is generated too, and a page can allow only WebAssembly.
            supported = Boolean(module) && new Function('return true')();
        } catch (e) {
            // ignore
        }
    }
    return supported;
};

/**
 * Find out why a function could not go on.
 * @param {Store} store
 * @param {any} guess From WasmGenerator.guesses
 * @param {number} target Address
 * @returns {boolean} true if something new was added to Store.getWrongGuesses()
 */
const noteWrongGuesses = (store, guess, target) => {
    const wrong = store.getWrongGuesses(guess.script);
    let isNew = false;
    const check = (key, value) => {
        const isInteger = Number.isInteger(value) && Math.abs(value) <= CHECKED_LIMIT;
        if (isInteger && value >= 0 && !Object.is(value, -0)) return;
        const reason = isInteger && value < 0 && !key.startsWith('argument:') ? WRONG_SIGN : WRONG_ALWAYS;
        if (wrong.get(key) === WRONG_ALWAYS || wrong.get(key) === reason) return;
        wrong.set(key, reason);
        isNew = true;
    };
    const own = store.targets[store.I32[target >>> 2]].target;
    for (const [key, variable] of guess.variables) {
        const owner = variable.scope === 'other' ?
            variable.target :
            (variable.scope === 'stage' ? store.runtime.getTargetForStage() : own);
        const current = owner.variables[variable.id];
        if (current) check(key, current.value);
    }
    // The function just saved them.
    const frame = store.I32[L.SP >>> 2] - guess.frameSize;
    for (const index of guess.arguments) {
        const value = store.F64[(frame + ((index + 1) * 8)) >>> 3];
        // Negative numbers are expected here.
        check(`argument:${index}`, value < 0 ? -value : value);
    }
    return isNew;
};

/** How many versions there can be, not including the ones without guesses */
const MAX_VERSIONS = 4;

/**
 * Make functions that run the versions of functions that don't depend on guesses, or that can resume. They are compiled
 * when they are used for the first time.
 * @param {Store} store
 * @param {any} sprite
 * @param {{entry: any, procedures: Record<string, any>}} scripts
 * @param {WasmGenerator} mainGenerator The one that made the version with guesses
 * @param {Record<string, any>} mainImports Imports of the module that needs them. They are added to this.
 */
const addFallbacks = (store, sprite, scripts, mainGenerator, mainImports) => {
    /**
     * @param {string} name
     * @param {number} version 0 for no guesses
     */
    const compile = (name, version) => {
        const generator = new WasmGenerator(
            store, sprite.clones[0], [scripts.entry], scripts.procedures, mainGenerator
        );
        generator.frameLayouts = mainGenerator.frameLayouts;
        generator.addresses = mainGenerator.addresses;
        // Decides how arguments are passed
        generator.textUses = mainGenerator.textUses;
        const bytes = generator.generate(name, version !== 0);
        const imports = createImports(store, generator);
        const guess = generator.guesses.get(name);
        if (guess) imports.fallback[name] = makeFallback(name, guess, version);
        imports.functions = mainImports.functions;
        const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
        return /** @type {any} */ (instance.exports[name]);
    };
    /**
     * @param {string} name
     * @param {any} guess From WasmGenerator.guesses
     * @param {number} version
     * @returns {Function}
     */
    const makeFallback = (name, guess, version) => {
        /** @type {Function|null} */
        let fallback = null;
        let count = 0;
        return (...args) => {
            if (++count === store.maxWrongGuesses && version < MAX_VERSIONS && noteWrongGuesses(store, guess, args[0])) {
                fallback = compile(name, version + 1);
            }
            if (fallback === null) fallback = compile(name, 0);
            return fallback(...args);
        };
    };
    for (const name of mainGenerator.frameLayouts.keys()) {
        mainImports.fallback[name] = makeFallback(name, mainGenerator.guesses.get(name), 1);
        /** @type {Function|null} */
        let resume = null;
        mainImports.resume[name] = (...args) => {
            if (resume === null) resume = compile(name, 1);
            return resume(...args);
        };
    }
};

/**
 * @param {any} thread
 * @param {import('../intermediate').IntermediateRepresentation} ir
 * @returns {WasmScript|null} null if this script needs something that isn't possible here
 */
const compileToWasm = (thread, ir) => {
    const {target} = thread;
    const {runtime} = target;
    let store;
    try {
        store = getStore(runtime);
    } catch (e) {
        log.warn('wasm: could not make memory, so scripts will be compiled to JavaScript', e);
        supported = false;
        return null;
    }
    if (store === null) {
        log.info('wasm: compiling to JavaScript instead because the lists are too large');
        return null;
    }
    const generator = new WasmGenerator(store, target, [ir.entry], ir.procedures);
    let bytes;
    try {
        bytes = generator.generate();
    } catch (e) {
        if (e instanceof UnsupportedError) {
            log.info(`wasm: compiling to JavaScript instead because of ${e.message}`);
            return null;
        }
        // A mistake in here. The script can still run as JavaScript.
        log.error('wasm: compiling to JavaScript instead because of an error', e);
        return null;
    }

    const imports = createImports(store, generator);
    if (generator.frameLayouts.size !== 0) {
        addFallbacks(store, target.sprite, {entry: ir.entry, procedures: ir.procedures}, generator, imports);
    }
    store.updateInput();
    let instance;
    try {
        instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
    } catch (e) {
        // Browsers have limits for how big modules and functions can be. Older ones allow only 4 KB in the main thread.
        log.warn('wasm: compiling to JavaScript instead because of', e);
        return null;
    }
    // Fallbacks call other functions
    imports.functions = instance.exports;
    const info = /** @type {any} */ (generator.analysis.scripts.get(ir.entry));
    generator.forgetCode();
    return new WasmScript(
        store,
        /** @type {any} */ (instance.exports[info.func.name]),
        info.exits,
        ir.entry.executableHat,
        !ir.entry.yields
    );
};

module.exports = {
    compileToWasm,
    getStore,
    isSupported
};
