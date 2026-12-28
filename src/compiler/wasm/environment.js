// @ts-check

const {globalState} = require('../jsexecute');
const blocks = require('./blocks');
const {prepareSite, startSite, resumeSite, WARP_TIME} = require('./sites');
const L = require('./layout');

/**
 * @fileoverview Makes the JavaScript functions that a WebAssembly module imports.
 */

/**
 * What the functions in blocks.js can use.
 * @param {import('./store').Store} store
 * @param {any[]} sites From WasmGenerator.sites
 */
const createEnvironment = (store, sites) => {
    const {runtime} = store;

    /**
     * @param {number} index
     * @returns {any} Argument that was passed in memory
     */
    const arg = index => {
        const value = store.F64[(L.ARGS >>> 3) + index];
        return value === value ? value : store.read(L.ARGS + (index * 8));
    };

    /** Loops and blocks that can pause. Each of these returns 0 if the script can go on. */
    const control = {
        check () {
            const script = store.getCurrentScript();
            script.checks++;
            if (script.checks === script.nextRestart || store.restartAlways) {
                // Browsers don't switch to optimized code in the middle of a loop. Leaving and entering the function
                // again does that.
                script.nextRestart *= 2;
            } else if (store.depth !== 1 || !store.shouldCollect()) {
                return 0;
            }
            script.isInternalPause = true;
            store.noteEvent();
            return 1;
        },

        checkStuck () {
            store.syncThread();
            if (runtime.sequencer.timer.timeElapsed() > WARP_TIME) return 1;
            return control.check();
        },

        growFrames: size => store.getCurrentScript().growFrames(size),

        startSite: (T, index) => startSite(store, sites[index], arg),

        resumeSite: () => resumeSite(store)
    };
    store.motion.watchSites(control, sites);

    return {
        store,
        runtime,
        globalState,
        control,
        arg,
        stage: () => runtime.getTargetForStage(),
        target: T => store.targets[store.I32[T >>> 2]].target,
        string: handle => store.getString(handle),
        color: packed => [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255],
        site: index => {
            const site = sites[index];
            if (!site.target) {
                site.target = site.name === '_stage_' ?
                    runtime.getTargetForStage() :
                    runtime.getSpriteTargetByName(site.name);
            }
            return site.target;
        }
    };
};

/**
 * @param {any} env
 * @param {import('./blocks').BlockDefinition} definition
 * @returns {Function}
 */
const createBlockFunction = (env, definition) => {
    const {store} = env;
    const run = definition.make(env);
    const func = definition.ignoresMotion ? run : (T, a, b) => {
        store.motion.flush();
        return run(T, a, b);
    };
    if (definition.result === 's') {
        return (T, a, b) => {
            const string = func(T, a, b);
            store.U32[L.RESULT >>> 2] = store.constant(string);
            store.U32[(L.RESULT + 4) >>> 2] = L.TAG_STRING;
        };
    }
    if (definition.result === 'v') {
        return (T, a, b) => store.write(L.RESULT, func(T, a, b));
    }
    return func;
};

/**
 * @param {import('./store').Store} store
 * @param {import('./wasmgen').WasmGenerator} generator Has to be done
 * @returns {Record<string, Record<string, any>>}
 */
const createImports = (store, generator) => {
    const {sites} = generator;
    for (const site of sites) prepareSite(store.runtime, site);
    const env = createEnvironment(store, sites);
    const imports = {env: {memory: store.memory}, js: {}, input: {}, stacked: {}, fallback: {}, resume: {}};
    for (const {module, callable} of generator.module.imports) {
        const {name} = callable;
        if (module === 'js') imports.js[name] = blocks.helpers[name].make(env);
        if (module === 'input') imports.input[name] = createBlockFunction(env, blocks.inputs[name]);
        if (module === 'stacked') imports.stacked[name] = createBlockFunction(env, blocks.stacked[name]);
    }
    return imports;
};

module.exports = {createEnvironment, createImports};
