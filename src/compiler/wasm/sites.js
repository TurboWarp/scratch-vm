// @ts-check

const log = require('../../util/log');
const {globalState} = require('../jsexecute');
const {isStillWaiting} = require('./running-script');
const {STATUS_PAUSED, STATUS_RESUMED_FROM_PROMISE, STATUS_IDLE} = require('./wasmgen');
const L = require('./layout');

/**
 * @fileoverview Blocks that scripts run in JavaScript and that can pause: those from extensions and addons, everything that
 * jsgen.js runs in the compatibility layer, and "broadcast and wait". Each place in a script that has one is called a
 * site, see FunctionGenerator.site() in wasmgen.js.
 */

/** Blocks that only change threads in ways that the runtime notices */
const CORE_BLOCKS = /^(control|data|event|looks|motion|operator|sensing|sound|pen|music|procedures)_/;

/** See Sequencer.WARP_TIME */
const WARP_TIME = 500;

const isPromise = value => (
    // see engine/execute.js
    value !== null &&
    typeof value === 'object' &&
    typeof value.then === 'function'
);

/**
 * Look up what is needed to run a site.
 * @param {any} runtime
 * @param {any} site
 */
const prepareSite = (runtime, site) => {
    if (site.kind !== 'compat') return;
    site.blockFunction = runtime.getOpcodeFunction(site.opcode);
    site.isCore = CORE_BLOCKS.test(site.opcode);
    // See the end of scratch3_sound.js
    site.isSet = (
        site.isCore && site.names.length === 1 && site.blockFunction && site.blockFunction.isSet
    ) || null;
};

/**
 * @param {import('./store').Store} store
 * @param {any} site
 * @param {Function} blockFunction
 * @param {any} inputs
 * @param {any} blockUtility
 * @returns {any}
 */
const runBlock = (store, site, blockFunction, inputs, blockUtility) => {
    if (site.isCore) return blockFunction(inputs, blockUtility);
    store.block = blockFunction;
    store.blockCalls++;
    const returnValue = blockFunction(inputs, blockUtility);
    store.block = null;
    return returnValue;
};

/**
 * @param {any} thread
 * @param {Promise<any>} promise
 * @yields While the promise is not resolved
 * @returns {Generator<void, any>}
 */
const waitPromise = function* (thread, promise) {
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

/**
 * Finish a block after its first run. See executeInCompatibilityLayer() in jsexecute.
 * @param {import('./running-script').RunningScript} script
 * @param {any} site
 * @param {Function} blockFunction
 * @param {any} inputs
 * @param {any} stackFrame
 * @param {any} returnValue Of the first run
 * @yields When the thread has to pause
 * @returns {Generator<void, any>}
 */
const continueBlock = function* (script, site, blockFunction, inputs, stackFrame, returnValue) {
    const {store} = script;
    const {thread, blockUtility} = globalState;

    if (isPromise(returnValue)) {
        returnValue = yield* waitPromise(thread, returnValue);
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
                    if (store.runtime.sequencer.timer.timeElapsed() > WARP_TIME) yield;
                }
            } else {
                if (stackFrame.isOnlyWaiting) script.sleep = stackFrame;
                yield;
            }
        } else {
            // status is STATUS_YIELD_TICK, always yield to the event loop
            yield;
        }

        blockUtility.init(thread, site.id, stackFrame);
        returnValue = runBlock(store, site, blockFunction, inputs, blockUtility);
        if (isPromise(returnValue)) {
            returnValue = yield* waitPromise(thread, returnValue);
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
 * @param {import('./store').Store} store
 * @param {any} site
 * @param {any} value
 */
const finishBlock = (store, site, value) => {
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
 * @param {import('./store').Store} store
 * @returns {number} 0 if the block is done, otherwise one of STATUS_* from wasmgen.js
 */
const resumeSite = store => {
    const script = store.getCurrentScript();
    // Threads that the script waited for are done
    if (script.pending === null) return 0;
    store.syncThread();
    const {done, value} = script.pending.next();
    if (!done) return STATUS_PAUSED;
    const site = script.pendingSite;
    script.pending = null;
    script.pendingSite = null;
    finishBlock(store, site, value);
    if (script.resumedFromPromise) {
        script.resumedFromPromise = false;
        return STATUS_RESUMED_FROM_PROMISE;
    }
    return 0;
};

/**
 * "broadcast and wait"
 * @param {import('./store').Store} store
 * @param {any} script The running one
 * @param {any} inputs
 * @returns {number} Same as resumeSite
 */
const broadcastAndWait = (store, script, inputs) => {
    const {runtime} = store;
    const threads = runtime.startHats('event_whenbroadcastreceived', inputs);
    if (!isStillWaiting(runtime, threads, globalState.thread)) return 0;
    script.waitingFor = threads;
    store.noteEvent();
    // If the other scripts don't do anything there is no reason to check again. See RunningScript.next()
    return globalState.thread.status === 0 /* STATUS_RUNNING */ ? STATUS_IDLE : STATUS_PAUSED;
};

/**
 * Start the block of a site.
 * @param {import('./store').Store} store
 * @param {any} site
 * @param {(index: number) => any} arg See createEnvironment()
 * @returns {number} Same as resumeSite
 */
const startSite = (store, site, arg) => {
    const script = store.getCurrentScript();
    const inputs = {};
    for (let i = 0; i < site.names.length; i++) inputs[site.names[i]] = arg(i);
    store.syncThread();
    if (site.kind === 'broadcastAndWait') return broadcastAndWait(store, script, inputs);

    Object.assign(inputs, site.fields);
    const {thread, blockUtility} = globalState;
    // Extensions can do anything
    if (!site.isCore) store.noteEvent();
    const blockFunction = site.kind === 'addon' ?
        store.runtime.getAddonBlock(site.opcode).callback :
        site.blockFunction;
    // Blocks with branches keep theirs from one iteration to the next
    const stackFrame = site.hasBranches ? arg(site.names.length) : {};
    blockUtility.init(thread, site.id, stackFrame);
    const returnValue = runBlock(store, site, blockFunction, inputs, blockUtility);
    if (thread.status === 0 /* STATUS_RUNNING */ && !isPromise(returnValue)) {
        finishBlock(store, site, returnValue);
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
    return resumeSite(store);
};

module.exports = {prepareSite, startSite, resumeSite, WARP_TIME};
