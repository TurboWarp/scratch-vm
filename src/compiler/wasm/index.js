// @ts-check

const log = require('../../util/log');
const jsexecute = require('../jsexecute');
const {Store} = require('./store');
const {
    WasmGenerator,
    UnsupportedError,
    STATUS_PAUSED,
    STATUS_RESUMED_FROM_PROMISE,
    STATUS_IDLE
} = require('./wasmgen');
const blocks = require('./blocks');
const L = require('./layout');

/**
 * @fileoverview Runs scripts that were compiled to WebAssembly.
 */

const {globalState} = jsexecute;

/** See Sequencer.WARP_TIME */
const WARP_TIME = 500;

const DONE = Object.freeze({done: true, value: void 0});
const NOT_DONE = Object.freeze({done: false, value: undefined});

/**
 * @param {any} runtime
 * @returns {Store}
 */
const getStore = runtime => {
    if (!runtime.wasmStore) {
        runtime.wasmStore = new Store(runtime);
    }
    return runtime.wasmStore;
};

/** @type {boolean|null} */
let supported = null;
const isSupported = () => {
    if (supported === null) {
        supported = false;
        try {
            // Uses memory.copy, i32.trunc_sat_f64_s, and i64
            supported = WebAssembly.validate(new Uint8Array([
                0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 10, 26, 1, 24, 0,
                65, 0, 65, 0, 65, 0, 252, 10, 0, 0,
                68, 0, 0, 0, 0, 0, 0, 0, 0, 252, 2, 26, 11
            ]));
        } catch (e) {
            // ignore
        }
    }
    return supported;
};

/**
 * A script that can pause. Has the same interface as a generator.
 */
class RunningScript {
    /**
     * @param {Store} store
     * @param {Function} func
     * @param {number} target Address
     * @param {any} thread
     */
    constructor (store, func, target, thread) {
        this.store = store;
        this.func = func;
        this.target = target;
        this.thread = thread;
        this.finished = false;

        // Local variables of paused functions are stored here
        this.buffer = 0;
        this.capacity = 0;
        this.used = 0;

        /** Resuming the script does nothing until something else changes. */
        this.isIdle = false;
        /** The script has nothing to do before runtime.currentMSecs is this. */
        this.wakeAt = 0;

        /** The current pause is not a pause of the thread. It should go on immediately. */
        this.isInternalPause = false;
        this.checks = 0;
        this.nextRestart = 2;

        /**
         * JavaScript that the innermost function is waiting for.
         * @type {Generator|null}
         */
        this.pending = null;
        /** @type {any} */
        this.pendingSite = null;
        this.resumedFromPromise = false;

        /**
         * Threads that have to stop before the script can go on.
         * @type {any[]|null}
         */
        this.waitingFor = null;
    }

    next () {
        if (this.finished) return DONE;
        const {store} = this;
        if (this.wakeAt !== 0) {
            if (store.runtime.currentMSecs < this.wakeAt) return NOT_DONE;
            this.wakeAt = 0;
        }
        if (this.waitingFor !== null) {
            if (isStillWaiting(store.runtime, this.waitingFor, this.thread)) return NOT_DONE;
            this.waitingFor = null;
        }
        if (store.depth !== 0) return this.nextNested();

        store.currentScript = this;
        store.depth = 1;
        try {
            return this.run();
        } catch (e) {
            // Generators can't be resumed after an error either.
            this.release();
            throw e;
        } finally {
            store.depth = 0;
        }
    }

    /**
     * Same as next() while another script is on the stack, for example because it started a hat block.
     */
    nextNested () {
        const {store} = this;
        const oldPointer = store.I32[L.SP >>> 2];
        const oldLimit = store.I32[L.SP_LIMIT >>> 2];
        const oldScript = store.currentScript;
        store.currentScript = this;
        store.depth++;
        try {
            return this.run();
        } catch (e) {
            this.release();
            throw e;
        } finally {
            store.depth--;
            store.currentScript = oldScript;
            store.I32[L.SP >>> 2] = oldPointer;
            store.I32[L.SP_LIMIT >>> 2] = oldLimit;
        }
    }

    run () {
        const {store} = this;
        for (;;) {
            store.I32[L.SP >>> 2] = this.buffer + this.used;
            store.I32[L.SP_LIMIT >>> 2] = this.buffer + this.capacity;
            const status = this.func(this.target, this.used === 0 ? 0 : 1);
            if (status !== STATUS_PAUSED && status !== STATUS_IDLE) {
                this.used = 0;
                this.release();
                store.runtime.sequencer.retireThread(this.thread);
                return DONE;
            }
            // Views could have changed because the memory was grown
            this.used = store.I32[L.SP >>> 2] - this.buffer;
            if (!this.isInternalPause) {
                this.isIdle = status === STATUS_IDLE;
                this.wakeAt = store.F64[L.WAKE_AT >>> 3];
                if (this.wakeAt !== 0) store.F64[L.WAKE_AT >>> 3] = 0;
                return NOT_DONE;
            }
            this.isInternalPause = false;
            if (store.depth === 1 && store.shouldCollect()) store.collect();
        }
    }

    /**
     * Get space for saving a function's local variables.
     * @param {number} size
     * @returns {number} New end of the used part
     */
    growFrames (size) {
        const {store} = this;
        const used = store.I32[L.SP >>> 2] - this.buffer;
        const buffer = store.alloc(Math.max(248, (used + size) * 2));
        if (this.buffer !== 0) {
            store.U8.copyWithin(buffer, this.buffer, this.buffer + used);
            store.free(this.buffer);
        } else {
            store.threads.add(this);
        }
        this.buffer = buffer;
        this.capacity = store.sizeOf(buffer);
        store.I32[L.SP_LIMIT >>> 2] = buffer + this.capacity;
        return buffer + used;
    }

    isFinished () {
        return this.finished || this.thread.status === 4 /* STATUS_DONE */;
    }

    release () {
        this.finished = true;
        if (this.buffer !== 0) {
            this.store.free(this.buffer);
            this.buffer = 0;
            this.capacity = 0;
            this.used = 0;
        }
        this.store.threads.delete(this);
    }

    // Part of the interface of generators

    return () {
        this.release();
        return DONE;
    }

    throw (error) {
        this.release();
        throw error;
    }

    [Symbol.iterator] () {
        return this;
    }
}

/**
 * Same as waitThreads() in jsexecute
 * @param {any} runtime
 * @param {any[]} threads What the script waits for
 * @param {any} thread The script's thread
 * @returns {boolean}
 */
const isStillWaiting = (runtime, threads, thread) => {
    const allThreads = runtime.threads;
    let anyRunning = false;
    for (let i = 0; i < threads.length; i++) {
        if (allThreads.indexOf(threads[i]) !== -1) {
            anyRunning = true;
            break;
        }
    }
    if (!anyRunning) return false;

    for (let i = 0; i < threads.length; i++) {
        if (!runtime.isWaitingThread(threads[i])) return true;
    }
    thread.status = 3; // STATUS_YIELD_TICK
    return true;
};

const isPromise = value => (
    // see engine/execute.js
    value !== null &&
    typeof value === 'object' &&
    typeof value.then === 'function'
);

/**
 * JavaScript functions for a module.
 * @param {Store} store
 * @param {any[]} sites
 */
const createEnvironment = (store, sites) => {
    const {runtime} = store;

    /** @returns {RunningScript} */
    const current = () => /** @type {RunningScript} */ (store.currentScript);

    const arg = index => {
        const value = store.F64[(L.ARGS >>> 3) + index];
        return value === value ? value : store.read(L.ARGS + (index * 8));
    };

    /**
     * Finish the function after the first run of the block. See executeInCompatibilityLayer() in jsexecute.
     */
    const continueBlock = function* (script, site, blockFunction, inputs, stackFrame, returnValue) {
        const {thread, blockUtility} = globalState;

        const executeBlock = () => {
            blockUtility.init(thread, site.id, stackFrame);
            return blockFunction(inputs, blockUtility);
        };
        const waitPromise = function* (promise) {
            let result;
            thread.status = 1; // STATUS_PROMISE_WAIT
            promise.then(value => {
                result = value;
                thread.status = 0; // STATUS_RUNNING
            }, error => {
                log.warn('Promise rejected in compiled script:', error);
                result = `${error}`;
                thread.status = 0; // STATUS_RUNNING
            });
            yield;
            return result;
        };

        if (isPromise(returnValue)) {
            returnValue = yield* waitPromise(returnValue);
            script.resumedFromPromise = site.useFlags;
            return returnValue;
        }
        if (thread.status === 1 /* STATUS_PROMISE_WAIT */ || thread.status === 4 /* STATUS_DONE */) {
            // Something external is forcing us to stop
            yield;
            // Make up a return value because whatever is forcing us to stop can't specify one
            return '';
        }
        while (thread.status === 2 /* STATUS_YIELD */ || thread.status === 3 /* STATUS_YIELD_TICK */) {
            // Yielded threads will run next iteration.
            if (thread.status === 2 /* STATUS_YIELD */) {
                thread.status = 0; // STATUS_RUNNING
                // Yield back to the event loop when stuck or not in warp mode.
                if (site.isWarp) {
                    const counter = site.stuckAddress >>> 2;
                    if (++store.I32[counter] === 100) {
                        store.I32[counter] = 0;
                        if (runtime.sequencer.timer.timeElapsed() > WARP_TIME) yield;
                    }
                } else {
                    yield;
                }
            } else {
                // status is STATUS_YIELD_TICK, always yield to the event loop
                yield;
            }

            returnValue = executeBlock();
            if (isPromise(returnValue)) {
                returnValue = yield* waitPromise(returnValue);
                script.resumedFromPromise = site.useFlags;
                return returnValue;
            }
            if (thread.status === 1 /* STATUS_PROMISE_WAIT */ || thread.status === 4 /* STATUS_DONE */) {
                yield;
                return '';
            }
        }
        return returnValue;
    };

    /**
     * Run a script's pending generator.
     */
    const step = () => {
        const script = current();
        // Threads that the script waited for are done
        if (script.pending === null) return 0;
        const {done, value} = script.pending.next();
        if (!done) return STATUS_PAUSED;
        const site = script.pendingSite;
        script.pending = null;
        script.pendingSite = null;
        if (site.hasResult) store.write(L.RESULT, value);
        if (script.resumedFromPromise) {
            script.resumedFromPromise = false;
            return STATUS_RESUMED_FROM_PROMISE;
        }
        return 0;
    };

    const control = {
        check () {
            const script = current();
            script.checks++;
            if (script.checks === script.nextRestart) {
                // Browsers don't switch to optimized code in the middle of a loop. Leaving and entering the function
                // again does that.
                script.nextRestart *= 2;
                script.isInternalPause = true;
                return 1;
            }
            if (store.depth === 1 && store.shouldCollect()) {
                script.isInternalPause = true;
                return 1;
            }
            return 0;
        },

        checkStuck () {
            if (runtime.sequencer.timer.timeElapsed() > WARP_TIME) return 1;
            return control.check();
        },

        growFrames: size => current().growFrames(size),

        startSite (T, index) {
            const site = sites[index];
            const script = current();
            const inputs = {};
            for (let i = 0; i < site.names.length; i++) inputs[site.names[i]] = arg(i);

            if (site.kind === 'broadcastAndWait') {
                const threads = runtime.startHats('event_whenbroadcastreceived', inputs);
                if (!isStillWaiting(runtime, threads, globalState.thread)) return 0;
                script.waitingFor = threads;
                // If the other scripts don't do anything there is no reason to check again.
                return STATUS_IDLE;
            }

            Object.assign(inputs, site.fields);
            const {thread, blockUtility} = globalState;
            const blockFunction = site.kind === 'addon' ?
                runtime.getAddonBlock(site.opcode).callback :
                site.blockFunction;
            const stackFrame = {};
            blockUtility.init(thread, site.id, stackFrame);
            const returnValue = blockFunction(inputs, blockUtility);
            if (thread.status === 0 /* STATUS_RUNNING */ && !isPromise(returnValue)) {
                if (site.hasResult) store.write(L.RESULT, returnValue);
                return 0;
            }
            script.pending = continueBlock(script, site, blockFunction, inputs, stackFrame, returnValue);
            script.pendingSite = site;
            return step();
        },

        resumeSite: step
    };

    return {
        store,
        runtime,
        globalState,
        control,
        arg,
        stage: () => runtime.getTargetForStage(),
        target: T => store.targets[store.I32[T >>> 2]].target,
        string: handle => store.strings[handle],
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
    const func = definition.make(env);
    const {store} = env;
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
 * Has the same interface as CompiledScript
 */
class WasmScript {
    /**
     * @param {Store} store
     * @param {Function} func
     * @param {boolean} yields
     * @param {boolean} executableHat
     */
    constructor (store, func, yields, executableHat) {
        this.store = store;
        this.func = func;
        this.yields = yields;
        this.executableHat = executableHat;
    }

    /**
     * @param {any} target
     * @returns {Function}
     */
    getFunction (target) {
        const {store, func} = this;
        const {address} = store.getTarget(target);
        if (this.yields) {
            return thread => new RunningScript(store, func, address, thread);
        }
        return () => {
            const {thread} = globalState;
            store.depth++;
            try {
                func(address);
            } finally {
                store.depth--;
            }
            store.runtime.sequencer.retireThread(thread);
        };
    }
}

/**
 * @param {any} thread
 * @param {import('../intermediate').IntermediateRepresentation} ir
 * @returns {WasmScript|null} null if this script needs something that isn't possible here
 */
const compileToWasm = (thread, ir) => {
    const {target} = thread;
    const {runtime} = target;
    const store = getStore(runtime);
    const generator = new WasmGenerator(store, target, [ir.entry], ir.procedures);
    let bytes;
    try {
        bytes = generator.generate();
    } catch (e) {
        if (e instanceof UnsupportedError) {
            log.info(`wasm: compiling to JavaScript instead because of ${e.message}`);
            return null;
        }
        throw e;
    }

    const {sites} = generator;
    for (const site of sites) {
        if (site.kind === 'compat') site.blockFunction = runtime.getOpcodeFunction(site.opcode);
    }
    const env = createEnvironment(store, sites);
    const imports = {env: {memory: store.memory}, js: {}, input: {}, stacked: {}};
    for (const {module, callable} of generator.module.imports) {
        const {name} = callable;
        imports[module][name] = module === 'js' ?
            blocks.helpers[name].make(env) :
            createBlockFunction(env, (module === 'input' ? blocks.inputs : blocks.stacked)[name]);
    }
    store.updateInput();
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, imports);
    const info = /** @type {any} */ (generator.analysis.scripts.get(ir.entry));
    return new WasmScript(
        store,
        /** @type {any} */ (instance.exports[info.func.name]),
        info.exits,
        ir.entry.executableHat
    );
};

module.exports = {
    compileToWasm,
    getStore,
    isSupported
};
