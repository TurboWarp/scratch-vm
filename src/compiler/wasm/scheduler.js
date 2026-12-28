// @ts-check

const {I32, F64, VOID, Label, Signature, Func, Module, op} = require('./encoder');
const {STATUS_PAUSED, STATUS_IDLE} = require('./wasmgen');
const L = require('./layout');

/**
 * @fileoverview Runs all scripts again and again without going through JavaScript each time.
 *
 * If nothing asks for a redraw, the sequencer runs all scripts many times per frame. Some projects do this 90000 times,
 * and each script does very little each time. So once all scripts are paused in WebAssembly, runPasses() does the same
 * as Sequencer.stepThreads() until something happens that needs more than that, called an event: a script stops or
 * starts, a script waits for something in JavaScript, a script needs more space to be saved, ...
 */

/** Go back to JavaScript after so many milliseconds. The sequencer decides whether the frame should go on. */
const MAX_TIME = 2;
/** For clocks that stand still, like in tests */
const MAX_PASSES = 1 << 16;
/** Look at the time at least once in this many passes. A power of 2 */
const MAX_UNCHECKED = 32;
/** If a pass takes more milliseconds than this, look at the time after each one, as some can take much longer. */
const SLOW_PASS = 0.05;

/** How many scripts runBatch() runs at once at first, and at most */
const MIN_BATCH = 4;
const MAX_BATCH = 1024;

// The scheduler's list has these for each script, all i32
/** Address of a paused script */
const ENTRY_ADDRESS = 0;
/** For the others: index of its function in Store.table */
const ENTRY_FUNC = 4;
const ENTRY_TARGET = 8;
/** One of KIND_* */
const ENTRY_KIND = 12;
const ENTRY_SIZE_LOG2 = 4;

const KIND_PAUSED = 0;
/** Did not run yet */
const KIND_NEW = 1;
/** Did not run yet, and has no way to pause */
const KIND_NEVER_PAUSES = 2;
/** Ran and stopped */
const KIND_FINISHED = 3;

const RESULT_LIMIT = 0;
const RESULT_EVENT = 1;
const RESULT_IDLE = 2;
const RESULT_REDRAW = 3;

/**
 * Makes the module with the function runPasses. Its arguments are the address of a list of scripts, see ENTRY_*, the
 * length of that list, how many passes there can be, whether to stop when a redraw was requested, the time, when to stop,
 * and whether this is a batch. It returns one of RESULT_*.
 *
 * A batch is a part of only one pass. There, scripts can be new, and when one stops, the others still run.
 * @returns {Uint8Array}
 */
const makeModule = () => {
    const module = new Module();
    const script = new Signature([I32, I32], [I32]);
    const simpleScript = new Signature([I32], []);
    module.signatures.push(script, simpleScript);
    const now = module.import('env', 'now', [], [F64]);
    const func = new Func('runPasses', [I32, I32, I32, I32, F64, F64, I32], [I32]);
    func.exported = true;
    module.add(func);

    const [list, count, limit, checkRedraw, time, endTime, isBatch] = [0, 1, 2, 3, 4, 5, 6];
    const interval = func.local(I32);
    const unchecked = func.local(I32);
    const newTime = func.local(F64);
    const passes = func.local(I32);
    const end = func.local(I32);
    const next = func.local(I32);
    const current = func.local(I32);
    const status = func.local(I32);
    const isFinished = func.local(I32);
    const isIdle = func.local(I32);
    const wakeAt = func.local(F64);
    const pass = new Label();
    const threads = new Label();
    const skip = new Label();
    func.code = [
        op.get(list), op.get(count), op.i32(ENTRY_SIZE_LOG2), op.i32shl, op.i32add, op.set(end),
        op.i32(1), op.tee(interval), op.set(unchecked),
        op.loop(pass, VOID,
            op.get(list), op.set(next),
            op.i32(1), op.set(isIdle),
            op.loop(threads, VOID,
                op.block(skip, VOID,
                    op.get(next), op.i32load(ENTRY_KIND), op.i32eqz,
                    op.if(VOID, [
                        op.get(next), op.i32load(ENTRY_ADDRESS), op.tee(current), op.f64load(L.SCRIPT_WAKE_AT),
                        op.i32(0), op.f64load(L.NOW), op.f64gt, op.brIf(skip),

                        // Same as RunningScript.enter()
                        op.i32(0), op.get(current), op.i32store(L.CURRENT),
                        op.i32(0), op.get(current), op.get(current), op.i32load(L.SCRIPT_USED), op.i32add,
                        op.i32store(L.SP),
                        op.i32(0), op.get(current), op.i32load(L.SCRIPT_LIMIT), op.i32store(L.SP_LIMIT),
                        op.get(current), op.i32load(L.SCRIPT_TARGET),
                        op.i32(1),
                        op.get(current), op.i32load(L.SCRIPT_FUNC),
                        op.callIndirect(script), op.set(status)
                    ], [
                        op.i32(0), op.get(next), op.get(list), op.i32sub, op.i32(ENTRY_SIZE_LOG2 - 1), op.i32shru,
                        op.i32(1), op.i32or, op.i32store(L.CURRENT),
                        op.i32(0), op.i32(0), op.i32store(L.SP),
                        op.i32(0), op.i32(0), op.i32store(L.SP_LIMIT),
                        op.get(next), op.i32load(ENTRY_KIND), op.i32(KIND_NEW), op.i32eq,
                        op.if(VOID, [
                            op.get(next), op.i32load(ENTRY_TARGET), op.i32(0),
                            op.get(next), op.i32load(ENTRY_FUNC),
                            op.callIndirect(script), op.set(status)
                        ], [
                            op.get(next), op.i32load(ENTRY_TARGET),
                            op.get(next), op.i32load(ENTRY_FUNC),
                            op.callIndirect(simpleScript),
                            op.i32(0), op.set(status)
                        ])
                    ]),

                    op.get(status), op.i32(STATUS_PAUSED), op.i32ne,
                    op.get(status), op.i32(STATUS_IDLE), op.i32ne, op.i32and, op.set(isFinished),

                    op.i32(0), op.i32load(L.EVENT),
                    op.get(isFinished), op.get(isBatch), op.i32eqz, op.i32and,
                    op.i32or,
                    op.ifUnlikely(VOID, [
                        op.i32(0), op.get(passes), op.i32store(L.PASSES),
                        op.i32(0), op.get(next), op.get(list), op.i32sub, op.i32(ENTRY_SIZE_LOG2), op.i32shru,
                        op.i32store(L.PASS_INDEX),
                        op.i32(0), op.get(status), op.i32store(L.PASS_STATUS),
                        op.i32(RESULT_EVENT), op.return
                    ]),

                    op.get(isFinished),
                    op.if(VOID, [
                        op.get(next), op.i32(KIND_FINISHED), op.i32store(ENTRY_KIND),
                        op.i32(0), op.i32(0), op.i32load(L.FINISHED), op.i32(1), op.i32add, op.i32store(L.FINISHED),
                        op.i32(0), op.set(isIdle),
                        op.br(skip)
                    ]),

                    // Same as RunningScript.settle(). The address is a new one if the script needed more space.
                    op.i32(0), op.i32load(L.CURRENT), op.set(current),
                    op.get(current), op.i32(0), op.i32load(L.SP), op.get(current), op.i32sub,
                    op.i32store(L.SCRIPT_USED),
                    op.get(current), op.i32(0), op.f64load(L.WAKE_AT), op.tee(wakeAt), op.f64store(L.SCRIPT_WAKE_AT),
                    op.get(wakeAt), op.f64(0), op.f64ne,
                    op.if(VOID, [op.i32(0), op.f64(0), op.f64store(L.WAKE_AT)]),
                    op.get(isIdle), op.get(status), op.i32(STATUS_IDLE), op.i32eq, op.i32and, op.set(isIdle)
                ),
                op.get(next), op.i32(1 << ENTRY_SIZE_LOG2), op.i32add, op.tee(next), op.get(end), op.i32ltu,
                op.brIf(threads)
            ),
            op.i32(0), op.get(passes), op.i32(1), op.i32add, op.tee(passes), op.i32store(L.PASSES),
            op.get(isIdle), op.if(VOID, [op.i32(RESULT_IDLE), op.return]),
            op.get(checkRedraw), op.i32(0), op.i32load(L.REDRAW), op.i32and,
            op.if(VOID, [op.i32(RESULT_REDRAW), op.return]),
            op.get(passes), op.get(limit), op.i32geu, op.if(VOID, [op.i32(RESULT_LIMIT), op.return]),
            op.get(unchecked), op.i32(1), op.i32sub, op.tee(unchecked), op.brIf(pass),

            op.call(now), op.tee(newTime), op.get(endTime), op.f64ge,
            op.if(VOID, [op.i32(RESULT_LIMIT), op.return]),
            // interval = time per pass > SLOW_PASS ? 1 : min(interval * 2, MAX_UNCHECKED)
            op.i32(1),
            op.get(interval), op.get(interval), op.i32(MAX_UNCHECKED), op.i32ltu, op.i32shl,
            op.get(newTime), op.get(time), op.f64sub,
            op.get(interval), op.f64converts, op.f64(SLOW_PASS), op.f64mul, op.f64gt,
            op.select, op.tee(interval), op.set(unchecked),
            op.get(newTime), op.set(time),
            op.br(pass)
        ),
        op.unreachable
    ];
    return module.encode(true);
};

class Scheduler {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        const module = new WebAssembly.Module(makeModule());
        const {exports} = new WebAssembly.Instance(module, {env: {
            memory: store.memory,
            table: store.table,
            // Could be replaced later
            now: () => performance.now()
        }});
        /** @type {Function} */
        this.runPasses = /** @type {any} */ (exports.runPasses);
        /** Address and size of the list for runPasses */
        this.list = 0;
        this.capacity = 0;

        /** @type {number[]} Indexes of the threads in the list */
        this.indexes = [];
        /** @type {number[]} Indexes of threads that wait for others or sleep. They are not in the list. */
        this.waiting = [];

        /** When the first script that sleeps has to run again, in the same unit as Date.now(). They are not in the list. */
        this.wakeTime = Infinity;

        /** Don't try in so many of the next passes */
        this.pause = 0;

        // Results of run()
        /** Passes that all scripts were part of */
        this.passes = 0;
        /** Nothing can happen until the next frame */
        this.isIdle = false;
        /** Index of the thread that had an event, or -1. In that pass, only the threads before it ran as well. */
        this.index = -1;
        /** How many active threads there are before that one, or 0 */
        this.active = 0;

        /** Upper limit for the next batch. After an event, the scripts behind it have to be looked at again. */
        this.batchSize = MIN_BATCH;
        /** @type {any[]} Threads of the current batch, in the order of the list */
        this.batch = [];
        /** @type {any[]} RunningScript or null for each thread in there. Threads forget it when they are stopped. */
        this.batchScripts = [];
        /** Threads before this index were already looked at by noteStarted() */
        this.noted = 0;
        /** Length of batch. 0 while no batch is running */
        this.batchCount = 0;
        /** settleFinished() has already been done for the ones before this index */
        this.settled = 0;
        /** @type {any} The last thread that ran in the batch */
        this.lastThread = null;
        /** Whether one of the others stopped */
        this.hasStopped = false;
    }

    /**
     * @param {any} thread
     * @returns {number} KIND_* for a script that runBatch() can run, or -1
     */
    getKind (thread) {
        if (thread.status !== 0 /* STATUS_RUNNING */ || thread.wasmScript === null) return -1;
        const script = thread.generator;
        if (script === null) return thread.compiledFunction === null ? -1 : KIND_NEVER_PAUSES;
        if (
            script.finished || script.sleep !== null || script.pending !== null || script.waitingFor !== null
        ) return -1;
        if (script.isPausedInWasm) return KIND_PAUSED;
        return script.address === 0 ? KIND_NEW : -1;
    }

    /**
     * Run some of the next threads once, as part of a pass that the sequencer does. Stops after an event.
     * @param {any[]} threads
     * @param {number} start Index of the first one
     * @returns {number} How many threads ran, or 0 if it isn't worth it. The status of the last one can be anything. The
     * others are either still running or stopped. Also sets lastThread, active, hasStopped, and isIdle.
     */
    runBatch (threads, start) {
        const {store, batch} = this;
        if (store.depth !== 0) return 0;
        const limit = Math.min(threads.length - start, this.batchSize);
        if (limit < 2) return 0;
        let kind = this.getKind(threads[start]);
        // Going through the list takes longer than running only one script.
        if (kind === -1 || this.getKind(threads[start + 1]) === -1) return 0;
        if (store.shouldCollect()) store.collect();
        this.reserve(limit);

        const {I32} = store;
        let count = 0;
        do {
            const thread = threads[start + count];
            const entry = (this.list + (count << ENTRY_SIZE_LOG2)) >>> 2;
            I32[entry + (ENTRY_KIND >>> 2)] = kind;
            if (kind === KIND_PAUSED) {
                I32[entry + (ENTRY_ADDRESS >>> 2)] = thread.generator.address;
            } else {
                I32[entry + (ENTRY_FUNC >>> 2)] = thread.wasmScript.getTableIndex();
                I32[entry + (ENTRY_TARGET >>> 2)] = store.getTarget(thread.target).address;
            }
            this.batchScripts[count] = thread.generator;
            batch[count++] = thread;
            if (count === limit) break;
            kind = this.getKind(threads[start + count]);
        } while (kind !== -1);

        this.batchCount = count;
        this.settled = 0;
        this.noted = 0;
        let ran = count;
        try {
            const result = this.enter(count, 1, 0, 0, 0, 1);
            this.isIdle = result === RESULT_IDLE;
            if (result === RESULT_EVENT) {
                ran = store.I32[L.PASS_INDEX >>> 2] + 1;
                this.batchSize = Math.max(MIN_BATCH, Math.min(this.batchSize, ran * 2));
            } else {
                this.batchSize = Math.min(this.batchSize * 2, MAX_BATCH);
            }
        } catch (e) {
            // It isn't known which ones ran.
            for (let i = 0; i < count; i++) if (batch[i].isAtStart) this.noteStart(batch[i]);
            throw e;
        } finally {
            this.batchCount = 0;
            for (let i = 0; i < count; i++) {
                const entry = (this.list + (i << ENTRY_SIZE_LOG2)) >>> 2;
                if (store.I32[entry + (ENTRY_KIND >>> 2)] !== KIND_PAUSED) batch[i].wasmScript.releaseTableIndex();
            }
        }
        // Another one is in the list of threads if it was restarted.
        this.lastThread = batch[ran - 1];
        let stopped = 0;
        for (let i = 0; i < ran; i++) {
            if (batch[i].isAtStart) this.noteStart(batch[i]);
            const entry = (this.list + (i << ENTRY_SIZE_LOG2)) >>> 2;
            const kindAfter = store.I32[entry + (ENTRY_KIND >>> 2)];
            if (kindAfter === KIND_FINISHED) {
                if (i < ran - 1) stopped++;
            } else if (kindAfter === KIND_NEW) {
                // It is paused now, same as in RunningScript.settle(), unless one of the others stopped it.
                const {generator} = batch[i];
                if (generator !== null && generator.address !== 0) generator.isPausedInWasm = true;
            }
        }
        this.hasStopped = stopped !== 0;
        this.active = ran - 1 - stopped;
        batch.fill(null, 0, count);
        this.batchScripts.fill(null, 0, count);
        return ran;
    }

    /** @param {any} thread A thread that isn't at its start anymore */
    noteStart (thread) {
        thread.isAtStart = false;
        this.store.runtime.scriptChanges++;
    }

    /** Update Thread.isAtStart in the current batch. */
    noteStarted () {
        const {store, batch, batchCount} = this;
        const {I32} = store;
        for (; this.noted < batchCount; this.noted++) {
            const thread = batch[this.noted];
            if (!thread.isAtStart) continue;
            const entry = (this.list + (this.noted << ENTRY_SIZE_LOG2)) >>> 2;
            const {generator} = thread;
            if (
                I32[entry + (ENTRY_KIND >>> 2)] !== KIND_FINISHED &&
                (generator === null || generator.address === 0) &&
                I32[L.CURRENT >>> 2] !== ((this.noted << 1) | 1)
            ) {
                // This one and everything after it didn't run yet.
                return;
            }
            this.noteStart(thread);
        }
    }

    /**
     * Do what has to happen for scripts that stopped during the current batch. This is called before JavaScript could
     * notice, and at the end.
     */
    settleFinished () {
        const {store, batch} = this;
        store.I32[L.FINISHED >>> 2] = 0;
        for (let i = this.settled; i < this.batchCount; i++) {
            const entry = (this.list + (i << ENTRY_SIZE_LOG2)) >>> 2;
            if (store.I32[entry + (ENTRY_KIND >>> 2)] !== KIND_FINISHED) continue;
            this.settled = i + 1;
            if (this.batchScripts[i] !== null) this.batchScripts[i].release();
            store.runtime.sequencer.retireThread(batch[i]);
        }
    }

    /**
     * Make space in the list.
     * @param {number} count
     */
    reserve (count) {
        if (count <= this.capacity) return;
        if (this.list !== 0) this.store.free(this.list);
        this.capacity = count * 2;
        this.list = this.store.alloc(this.capacity << ENTRY_SIZE_LOG2);
    }

    /**
     * Run the scripts in the list, and finish what the one with an event was doing.
     * @param {number} count
     * @param {number} maximum See makeModule()
     * @param {number} checkRedraw
     * @param {number} time
     * @param {number} endTime
     * @param {number} isBatch
     * @returns {number} RESULT_*
     */
    enter (count, maximum, checkRedraw, time, endTime, isBatch) {
        const {store} = this;
        store.I32[L.EVENT >>> 2] = 0;
        store.I32[L.PASSES >>> 2] = 0;
        store.depth = 1;
        store.motion.checkSettings();
        try {
            const result = this.runPasses(this.list, count, maximum, checkRedraw, time, endTime, isBatch);
            this.passes = store.I32[L.PASSES >>> 2];
            if (store.I32[L.FINISHED >>> 2] !== 0) this.settleFinished();
            if (result === RESULT_EVENT) {
                store.syncThread();
                const script = store.getCurrentScript();
                store.currentScript = script;
                store.I32[L.CURRENT >>> 2] = 0;
                if (script === null) {
                    // It never pauses, so it is done.
                    store.runtime.sequencer.retireThread(store.runtime.sequencer.activeThread);
                } else {
                    // It could have to go on immediately, see RunningScript.settle().
                    script.settle(store.I32[L.PASS_STATUS >>> 2]);
                }
            }
            return result;
        } catch (e) {
            if (store.I32[L.FINISHED >>> 2] !== 0) this.settleFinished();
            // The sequencer has to know which one had the error.
            store.syncThread();
            const script = store.getCurrentScript();
            if (script !== null) script.stopAfterError();
            throw e;
        } finally {
            store.depth = 0;
            store.I32[L.CURRENT >>> 2] = 0;
            store.motion.flush();
        }
    }

    /**
     * @param {any[]} threads
     * @returns {boolean} false if there is something that can't run in here
     */
    prepare (threads) {
        const {store, indexes, waiting} = this;
        indexes.length = 0;
        waiting.length = 0;
        this.wakeTime = Infinity;
        this.reserve(threads.length);
        const {I32} = store;
        for (let i = 0; i < threads.length; i++) {
            const thread = threads[i];
            const {status} = thread;
            if (status === 1 /* STATUS_PROMISE_WAIT */ || status === 3 /* STATUS_YIELD_TICK */) continue;
            const script = thread.generator;
            if (
                status !== 0 /* STATUS_RUNNING */ || !thread.isCompiled || !script ||
                script.isPausedInWasm !== true
            ) {
                return false;
            }
            if (script.sleep !== null) {
                this.wakeTime = Math.min(this.wakeTime, script.getWakeTime());
                waiting.push(i);
                continue;
            }
            if (script.pending !== null) return false;
            if (script.waitingFor !== null) {
                // If something about it is going to change, then other scripts could have to know that.
                if (!script.isWaitingForRunning()) return false;
                waiting.push(i);
                continue;
            }
            const entry = (this.list + (indexes.length << ENTRY_SIZE_LOG2)) >>> 2;
            I32[entry + (ENTRY_KIND >>> 2)] = KIND_PAUSED;
            I32[entry + (ENTRY_ADDRESS >>> 2)] = script.address;
            indexes.push(i);
        }
        return true;
    }

    /**
     * @param {any[]} threads All threads. The sequencer has to have run all of them once in this frame.
     * @param {number} maximum How many passes there can be
     * @param {boolean} checkRedraw Stop when a redraw is requested
     * @param {number} endTime When the sequencer stops, in the same unit as Date.now()
     * @returns {boolean} false if the sequencer has to do the next pass
     */
    run (threads, maximum, checkRedraw, endTime) {
        const {store} = this;
        if (this.pause > 0) {
            this.pause--;
            return false;
        }
        if (store.depth !== 0 || !this.prepare(threads)) {
            // Looking at all threads takes time, so don't do it all the time.
            this.pause = 16;
            return false;
        }

        this.passes = 0;
        this.isIdle = false;
        this.index = -1;
        let maximumTime = MAX_TIME;
        const wakesInThisFrame = this.wakeTime < endTime;
        if (wakesInThisFrame) {
            maximumTime = Math.min(maximumTime, this.wakeTime - Date.now());
            if (!(maximumTime > 0)) return false;
        }
        if (this.indexes.length === 0) {
            this.isIdle = !wakesInThisFrame;
            return !wakesInThisFrame;
        }

        // Frames can be long, and nothing is running here.
        if (store.shouldCollect()) store.collect();
        const time = performance.now();
        const result = this.enter(
            this.indexes.length, Math.min(maximum, MAX_PASSES), checkRedraw ? 1 : 0, time, time + maximumTime, 0
        );
        if (result === RESULT_IDLE) {
            this.isIdle = !wakesInThisFrame;
        } else if (result === RESULT_EVENT) {
            const index = store.I32[L.PASS_INDEX >>> 2];
            this.index = this.indexes[index];
            // The sequencer looks at the ones after it.
            this.active = index + this.waiting.filter(i => i < this.index).length;
            if (this.passes === 0) this.pause = 4;
        }
        return true;
    }
}

module.exports = {Scheduler};
