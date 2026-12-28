// @ts-check

const {globalState} = require('../jsexecute');
const Timer = require('../../util/timer');
const {STATUS_PAUSED, STATUS_IDLE} = require('./wasmgen');
const L = require('./layout');

/**
 * @fileoverview What the VM uses to run a script that was compiled to WebAssembly: CompiledScript and generators, but
 * for functions in a WebAssembly module.
 */

/** @typedef {import('./store').Store} Store */

const DONE = Object.freeze({done: true, value: void 0});
const NOT_DONE = Object.freeze({done: false, value: undefined});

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
        if (store.F64[wakeAt] <= 0) return null;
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

    /**
     * The same for glide blocks.
     * @returns {{timer: Timer}|null} null if the script isn't gliding
     */
    getGlideFrame () {
        const {store, address} = this;
        if (address === 0) return null;
        const wakeAt = (address + L.SCRIPT_WAKE_AT) >>> 3;
        if (store.F64[wakeAt] >= 0) return null;
        return {
            timer: Object.create(Timer.prototype, {
                nowObj: {value: Timer.nowObj},
                startTime: {
                    get: () => -store.F64[wakeAt],
                    set: time => {
                        store.F64[wakeAt] = -time;
                    }
                }
            })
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

module.exports = {WasmScript, RunningScript, isStillWaiting};
