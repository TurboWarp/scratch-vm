// @ts-check

const log = require('../../util/log');
const jsexecute = require('../jsexecute');
const {Store} = require('./store');
const {Scheduler} = require('./scheduler');
const {
    WasmGenerator,
    UnsupportedError,
    STATUS_PAUSED,
    STATUS_RESUMED_FROM_PROMISE,
    STATUS_IDLE
} = require('./wasmgen');
const {CHECKED_LIMIT} = require('./facts');
const {WRONG_ALWAYS, WRONG_SIGN} = require('./loops');
const blocks = require('./blocks');
const L = require('./layout');

/**
 * @fileoverview Runs scripts that were compiled to WebAssembly.
 */

const {globalState} = jsexecute;

/** Blocks that only change threads in ways that the runtime notices */
const CORE_BLOCKS = /^(control|data|event|looks|motion|operator|sensing|sound|pen|music|procedures)_/;

/** See Sequencer.WARP_TIME */
const WARP_TIME = 500;

const DONE = Object.freeze({done: true, value: void 0});
const NOT_DONE = Object.freeze({done: false, value: undefined});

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
            supported = module instanceof WebAssembly.Module && new Function('return true')();
        } catch (e) {
            // ignore
        }
    }
    return supported;
};

/**
 * @param {any} runtime
 * @param {any[]} threads
 * @returns {'done'|'running'|'waiting'} What a script that waits for these threads has to know. waiting means that all of
 * them are waiting for something themselves.
 */
const getStateOfThreads = (runtime, threads) => {
    const allThreads = runtime.threads;
    let anyRunning = false;
    for (let i = 0; i < threads.length; i++) {
        if (allThreads.indexOf(threads[i]) !== -1) {
            anyRunning = true;
            break;
        }
    }
    if (!anyRunning) return 'done';

    for (let i = 0; i < threads.length; i++) {
        if (!runtime.isWaitingThread(threads[i])) return 'running';
    }
    return 'waiting';
};

/**
 * Same as waitThreads() in jsexecute
 * @param {any} runtime
 * @param {any[]} threads What the script waits for
 * @param {any} thread The script's thread
 * @returns {boolean}
 */
const isStillWaiting = (runtime, threads, thread) => {
    const state = getStateOfThreads(runtime, threads);
    if (state === 'waiting') thread.status = 3; // STATUS_YIELD_TICK
    return state !== 'done';
};

/**
 * A script that can pause. Has the same interface as a generator.
 */
class RunningScript {
    /**
     * @param {Store} store
     * @param {WasmScript} script
     * @param {number} target Address
     * @param {any} thread
     */
    constructor (store, script, target, thread) {
        this.store = store;
        this.script = script;
        this.target = target;
        this.thread = thread;
        this.finished = false;

        /** Where the script is saved when it is paused, see SCRIPT_* in layout.js. 0 if it never was. */
        this.address = 0;
        this.capacity = 0;
        this.isPausedInWasm = false;

        /** Resuming the script does nothing until something else changes. */
        this.isIdle = false;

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

        /**
         * Stack frame of a block that only waits until its timer is over.
         * @type {{timer: any, duration: number}|null}
         */
        this.sleep = null;
    }

    /**
     * @returns {boolean} Whether running the script would only find out again that a timer is not over yet
     */
    isSleeping () {
        const {sleep} = this;
        return sleep !== null && sleep.timer.timeElapsed() < sleep.duration * 1000;
    }

    /**
     * @returns {number} When a sleeping script has to run again, in the same unit as Date.now()
     */
    getWakeTime () {
        const {timer, duration} = /** @type {any} */ (this.sleep);
        return timer.startTime + (duration * 1000);
    }

    /**
     * @returns {boolean} Whether the script is waiting for other scripts
     */
    isWaiting () {
        if (this.waitingFor === null) return false;
        if (isStillWaiting(this.store.runtime, this.waitingFor, this.thread)) return true;
        this.waitingFor = null;
        return false;
    }

    /**
     * @returns {boolean} Whether next() would only find out again that other scripts are still running
     */
    isWaitingForRunning () {
        return this.waitingFor !== null &&
            getStateOfThreads(this.store.runtime, this.waitingFor) === 'running';
    }

    next () {
        if (this.finished) return DONE;
        const {store} = this;
        if (this.sleep !== null) {
            if (this.isSleeping()) {
                this.isIdle = true;
                return NOT_DONE;
            }
            this.sleep = null;
        }
        if (
            this.address !== 0 &&
            store.F64[(this.address + L.SCRIPT_WAKE_AT) >>> 3] > store.runtime.currentMSecs
        ) {
            this.isIdle = true;
            return NOT_DONE;
        }
        if (this.isWaiting()) {
            // The status could have just changed. That can matter to scripts that wait for this one.
            this.isIdle = this.thread.status === 0; // STATUS_RUNNING
            return NOT_DONE;
        }
        if (store.depth !== 0) return this.nextNested();

        store.currentScript = this;
        store.depth = 1;
        try {
            return this.settle(this.enter());
        } catch (e) {
            this.stopAfterError();
            throw e;
        } finally {
            store.depth = 0;
            store.motion.flush();
        }
    }

    /**
     * Same as next() while another script is on the stack, for example because it started a hat block.
     */
    nextNested () {
        const {store} = this;
        const oldPointer = store.U32[L.SP >>> 2];
        const oldLimit = store.U32[L.SP_LIMIT >>> 2];
        const oldAddress = store.I32[L.CURRENT >>> 2];
        const oldScript = store.currentScript;
        store.I32[L.CURRENT >>> 2] = 0;
        store.currentScript = this;
        store.depth++;
        try {
            return this.settle(this.enter());
        } catch (e) {
            this.stopAfterError();
            throw e;
        } finally {
            store.depth--;
            store.currentScript = oldScript;
            store.I32[L.CURRENT >>> 2] = oldAddress;
            store.U32[L.SP >>> 2] = oldPointer;
            store.U32[L.SP_LIMIT >>> 2] = oldLimit;
            store.motion.flush();
        }
    }

    /**
     * Start or resume the script.
     * @returns {number} Status, see wasmgen.js
     */
    enter () {
        const {store, address} = this;
        store.motion.checkSettings();
        if (address === 0) {
            store.U32[L.SP >>> 2] = 0;
            store.U32[L.SP_LIMIT >>> 2] = 0;
            return this.script.func(this.target, 0);
        }
        store.U32[L.SP >>> 2] = address + store.I32[(address + L.SCRIPT_USED) >>> 2];
        store.U32[L.SP_LIMIT >>> 2] = address + this.capacity;
        return this.script.func(this.target, 1);
    }

    /**
     * Do what is necessary after the script was running.
     * @param {number} status What the script returned
     * @returns {any}
     */
    settle (status) {
        const {store} = this;
        for (;;) {
            if (status !== STATUS_PAUSED && status !== STATUS_IDLE) {
                this.release();
                store.runtime.sequencer.retireThread(this.thread);
                return DONE;
            }
            // The first pause made space for saving the script, so there is an address.
            const {address} = this;
            store.I32[(address + L.SCRIPT_USED) >>> 2] = store.U32[L.SP >>> 2] - address;
            store.F64[(address + L.SCRIPT_WAKE_AT) >>> 3] = store.F64[L.WAKE_AT >>> 3];
            store.F64[L.WAKE_AT >>> 3] = 0;
            this.isPausedInWasm = true;
            if (!this.isInternalPause) {
                this.isIdle = status === STATUS_IDLE;
                return NOT_DONE;
            }
            this.isInternalPause = false;
            if (store.depth === 1 && store.shouldCollect()) store.collect();
            status = this.enter();
        }
    }

    /**
     * Get space for saving a function's local variables.
     * @param {number} size
     * @returns {number} New end of the used part
     */
    growFrames (size) {
        const {store} = this;
        const isFirst = this.address === 0;
        const used = isFirst ? L.SCRIPT_HEADER : store.U32[L.SP >>> 2] - this.address;
        const address = store.alloc(Math.max(248, (used + size) * 2));
        this.capacity = store.sizeOf(address);
        if (isFirst) {
            store.U8.fill(0, address, address + L.SCRIPT_HEADER);
            store.I32[(address + L.SCRIPT_FUNC) >>> 2] = this.script.getTableIndex();
            store.I32[(address + L.SCRIPT_TARGET) >>> 2] = this.target;
            store.I32[(address + L.SCRIPT_ID) >>> 2] = store.addScript(this);
        } else {
            store.U8.copyWithin(address, this.address, this.address + used);
            store.free(this.address);
        }
        this.address = address;
        store.I32[(address + L.SCRIPT_LIMIT) >>> 2] = address + this.capacity;
        store.U32[L.SP_LIMIT >>> 2] = address + this.capacity;
        if (store.I32[L.CURRENT >>> 2] !== 0) {
            store.I32[L.CURRENT >>> 2] = address;
            // The scheduler has the old address. In a batch that doesn't matter because the script only runs once.
            if (store.scheduler.batchCount === 0) store.noteEvent();
        }
        return address + used;
    }

    /**
     * Addons that pause projects change when "wait" started, like they do with Timer.
     * @returns {{startTime: number}|null} null if the script isn't waiting
     */
    getTimer () {
        const {store, address} = this;
        if (address === 0) return null;
        const wakeAt = (address + L.SCRIPT_WAKE_AT) >>> 3;
        if (store.F64[wakeAt] === 0) return null;
        // Only the end of the wait matters.
        return {
            get startTime () {
                return store.F64[wakeAt];
            },
            set startTime (time) {
                store.F64[wakeAt] = time;
            }
        };
    }

    release () {
        this.finished = true;
        this.sleep = null;
        this.isPausedInWasm = false;
        if (this.address !== 0) {
            this.store.removeScript(this.store.I32[(this.address + L.SCRIPT_ID) >>> 2]);
            this.script.releaseTableIndex();
            this.store.free(this.address);
            this.address = 0;
            this.capacity = 0;
        }
    }

    /**
     * In JavaScript, generators can't be resumed after an error, but other functions start again from the beginning.
     */
    stopAfterError () {
        this.release();
        this.finished = !this.script.startsAgain;
        this.isInternalPause = false;
        this.pending = null;
        this.waitingFor = null;
        this.sleep = null;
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

    // Threads can be converted to JSON, see getPlaygroundData()
    toJSON () {
        return {};
    }
}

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
    const current = () => /** @type {RunningScript} */ (store.getCurrentScript());

    const arg = index => {
        const value = store.F64[(L.ARGS >>> 3) + index];
        return value === value ? value : store.read(L.ARGS + (index * 8));
    };

    /**
     * @param {any} site
     * @param {Function} blockFunction
     * @param {any} inputs
     * @param {any} blockUtility
     * @returns {any}
     */
    const runBlock = (site, blockFunction, inputs, blockUtility) => {
        if (site.isCore) return blockFunction(inputs, blockUtility);
        store.block = blockFunction;
        store.blockCalls++;
        const returnValue = blockFunction(inputs, blockUtility);
        store.block = null;
        return returnValue;
    };

    /**
     * Finish the function after the first run of the block. See executeInCompatibilityLayer() in jsexecute.
     */
    const continueBlock = function* (script, site, blockFunction, inputs, stackFrame, returnValue) {
        const {thread, blockUtility} = globalState;

        const executeBlock = () => {
            blockUtility.init(thread, site.id, stackFrame);
            return runBlock(site, blockFunction, inputs, blockUtility);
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
                    // Only the time matters to blocks that wait, so check both timers each time.
                    if (stackFrame.isOnlyWaiting || ++store.I32[counter] === store.stuckBudget) {
                        store.I32[counter] = 0;
                        if (runtime.sequencer.timer.timeElapsed() > WARP_TIME) yield;
                    }
                } else {
                    if (stackFrame.isOnlyWaiting) script.sleep = stackFrame;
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
     * Store the value that a block returned.
     */
    const finishBlock = (site, value) => {
        if (site.hasBranches) {
            // See finish() in executeInCompatibilityLayer() in jsexecute.
            let isLoop = site.isLoop;
            const {_startedBranch: started} = globalState.blockUtility;
            if (typeof value === 'undefined' && started) [value, isLoop] = started;
            store.write(L.RESULT, +value);
            store.I32[L.BRANCH_IS_LOOP >>> 2] = isLoop ? 1 : 0;
        } else if (site.hasResult) {
            store.write(L.RESULT, value);
        }
    };

    /**
     * Run a script's pending generator.
     */
    const step = () => {
        const script = current();
        // Threads that the script waited for are done
        if (script.pending === null) return 0;
        store.syncThread();
        const {done, value} = script.pending.next();
        if (!done) return STATUS_PAUSED;
        const site = script.pendingSite;
        script.pending = null;
        script.pendingSite = null;
        finishBlock(site, value);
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
            if (script.checks === script.nextRestart || store.restartAlways) {
                // Browsers don't switch to optimized code in the middle of a loop. Leaving and entering the function
                // again does that.
                script.nextRestart *= 2;
                script.isInternalPause = true;
                store.noteEvent();
                return 1;
            }
            if (store.depth === 1 && store.shouldCollect()) {
                script.isInternalPause = true;
                store.noteEvent();
                return 1;
            }
            return 0;
        },

        checkStuck () {
            store.syncThread();
            if (runtime.sequencer.timer.timeElapsed() > WARP_TIME) return 1;
            return control.check();
        },

        growFrames: size => current().growFrames(size),

        startSite (T, index) {
            const site = sites[index];
            const script = current();
            const inputs = {};
            for (let i = 0; i < site.names.length; i++) inputs[site.names[i]] = arg(i);
            store.syncThread();

            if (site.kind === 'broadcastAndWait') {
                const threads = runtime.startHats('event_whenbroadcastreceived', inputs);
                if (!isStillWaiting(runtime, threads, globalState.thread)) return 0;
                script.waitingFor = threads;
                store.noteEvent();
                // If the other scripts don't do anything there is no reason to check again. See next()
                return globalState.thread.status === 0 /* STATUS_RUNNING */ ? STATUS_IDLE : STATUS_PAUSED;
            }

            Object.assign(inputs, site.fields);
            const {thread, blockUtility} = globalState;
            // Extensions can do anything
            if (!site.isCore) store.noteEvent();
            const blockFunction = site.kind === 'addon' ?
                runtime.getAddonBlock(site.opcode).callback :
                site.blockFunction;
            // Blocks with branches keep theirs from one iteration to the next
            const stackFrame = site.hasBranches ? arg(site.names.length) : {};
            blockUtility.init(thread, site.id, stackFrame);
            const returnValue = runBlock(site, blockFunction, inputs, blockUtility);
            if (thread.status === 0 /* STATUS_RUNNING */ && !isPromise(returnValue)) {
                finishBlock(site, returnValue);
                if (site.isCore || store.depth !== 1 || !store.shouldCollect()) return 0;
                // Extensions can make thousands of strings at once, for example when they change a long list. Loops don't
                // check for that often enough.
                script.isInternalPause = true;
                store.noteEvent();
                return STATUS_PAUSED;
            }
            script.pending = continueBlock(script, site, blockFunction, inputs, stackFrame, returnValue);
            script.pendingSite = site;
            store.noteEvent();
            return step();
        },

        resumeSite: step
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
 * Has the same interface as CompiledScript
 */
class WasmScript {
    /**
     * @param {Store} store
     * @param {Function} func
     * @param {boolean} yields
     * @param {boolean} executableHat
     * @param {boolean} startsAgain What to do after errors, see RunningScript.stopAfterError()
     */
    constructor (store, func, yields, executableHat, startsAgain) {
        this.isWasm = true;
        this.store = store;
        this.func = func;
        this.yields = yields;
        this.executableHat = executableHat;
        this.startsAgain = startsAgain;
        /** Index of the function in store.table, or -1 if no script is paused */
        this.tableIndex = -1;
        /** How many scripts use that */
        this.tableUses = 0;
    }

    // Threads can be converted to JSON, see getPlaygroundData()
    toJSON () {
        return {};
    }

    /**
     * Call releaseTableIndex() when it isn't needed anymore. Otherwise the table would keep all functions that were ever
     * compiled in memory.
     * @returns {number} Index of the function in store.table
     */
    getTableIndex () {
        this.tableUses++;
        if (this.tableIndex === -1) this.tableIndex = this.store.addToTable(this.func);
        return this.tableIndex;
    }

    releaseTableIndex () {
        if (--this.tableUses === 0) this.store.noteUnused(this);
    }

    /** Called some time after the last use */
    removeFromTable () {
        if (this.tableUses !== 0 || this.tableIndex === -1) return;
        this.store.removeFromTable(this.tableIndex);
        this.tableIndex = -1;
    }

    /**
     * @param {any} target
     * @returns {Function}
     */
    getFunction (target) {
        const {store, func} = this;
        const {address} = store.getTarget(target);
        if (this.yields) {
            return thread => new RunningScript(store, this, address, thread);
        }
        return () => {
            const {thread} = globalState;
            const oldAddress = store.I32[L.CURRENT >>> 2];
            store.I32[L.CURRENT >>> 2] = 0;
            store.depth++;
            store.motion.checkSettings();
            try {
                func(address);
            } finally {
                store.motion.flush();
                store.depth--;
                store.I32[L.CURRENT >>> 2] = oldAddress;
            }
            store.runtime.sequencer.retireThread(thread);
        };
    }
}

/**
 * @param {Store} store
 * @param {WasmGenerator} generator Has to be done
 * @returns {Record<string, Record<string, any>>}
 */
const createImports = (store, generator) => {
    const {sites} = generator;
    for (const site of sites) {
        if (site.kind === 'compat') {
            site.blockFunction = store.runtime.getOpcodeFunction(site.opcode);
            site.isCore = CORE_BLOCKS.test(site.opcode);
            // See the end of scratch3_sound.js
            site.isSet = (
                site.isCore && site.names.length === 1 && site.blockFunction && site.blockFunction.isSet
            ) || null;
        }
    }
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
    createEnvironment,
    getStore,
    isSupported
};
