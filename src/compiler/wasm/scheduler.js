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

const RESULT_LIMIT = 0;
const RESULT_EVENT = 1;
const RESULT_IDLE = 2;
const RESULT_REDRAW = 3;

/**
 * Makes the module with the function runPasses. Its arguments are the address of a list with addresses of scripts, the
 * length of that list, how many passes there can be, whether to stop when a redraw was requested, and when to stop. It
 * returns one of RESULT_*.
 * @returns {Uint8Array}
 */
const makeModule = () => {
    const module = new Module();
    const script = new Signature([I32, I32], [I32]);
    module.signatures.push(script);
    const now = module.import('env', 'now', [], [F64]);
    const func = new Func('runPasses', [I32, I32, I32, I32, F64, F64], [I32]);
    func.exported = true;
    module.add(func);

    const [list, count, limit, checkRedraw, time, endTime] = [0, 1, 2, 3, 4, 5];
    const interval = func.local(I32);
    const unchecked = func.local(I32);
    const newTime = func.local(F64);
    const passes = func.local(I32);
    const end = func.local(I32);
    const next = func.local(I32);
    const current = func.local(I32);
    const status = func.local(I32);
    const isIdle = func.local(I32);
    const wakeAt = func.local(F64);
    const pass = new Label();
    const threads = new Label();
    const skip = new Label();
    func.code = [
        op.get(list), op.get(count), op.i32(2), op.i32shl, op.i32add, op.set(end),
        op.i32(1), op.tee(interval), op.set(unchecked),
        op.loop(pass, VOID,
            op.get(list), op.set(next),
            op.i32(1), op.set(isIdle),
            op.loop(threads, VOID,
                op.block(skip, VOID,
                    op.get(next), op.i32load(), op.tee(current), op.f64load(L.SCRIPT_WAKE_AT),
                    op.i32(0), op.f64load(L.NOW), op.f64gt, op.brIf(skip),

                    // Same as RunningScript.enter()
                    op.i32(0), op.get(current), op.i32store(L.CURRENT),
                    op.i32(0), op.get(current), op.get(current), op.i32load(L.SCRIPT_USED), op.i32add,
                    op.i32store(L.SP),
                    op.i32(0), op.get(current), op.i32load(L.SCRIPT_LIMIT), op.i32store(L.SP_LIMIT),
                    op.get(current), op.i32load(L.SCRIPT_TARGET),
                    op.i32(1),
                    op.get(current), op.i32load(L.SCRIPT_FUNC),
                    op.callIndirect(script), op.set(status),

                    op.i32(0), op.i32load(L.EVENT),
                    op.get(status), op.i32(STATUS_PAUSED), op.i32ne,
                    op.get(status), op.i32(STATUS_IDLE), op.i32ne, op.i32and,
                    op.i32or,
                    op.ifUnlikely(VOID, [
                        op.i32(0), op.get(passes), op.i32store(L.PASSES),
                        op.i32(0), op.get(next), op.get(list), op.i32sub, op.i32(2), op.i32shru,
                        op.i32store(L.PASS_INDEX),
                        op.i32(0), op.get(status), op.i32store(L.PASS_STATUS),
                        op.i32(RESULT_EVENT), op.return
                    ]),

                    // Same as RunningScript.settle()
                    op.get(current), op.i32(0), op.i32load(L.SP), op.get(current), op.i32sub,
                    op.i32store(L.SCRIPT_USED),
                    op.get(current), op.i32(0), op.f64load(L.WAKE_AT), op.tee(wakeAt), op.f64store(L.SCRIPT_WAKE_AT),
                    op.get(wakeAt), op.f64(0), op.f64ne,
                    op.if(VOID, [op.i32(0), op.f64(0), op.f64store(L.WAKE_AT)]),
                    op.get(isIdle), op.get(status), op.i32(STATUS_IDLE), op.i32eq, op.i32and, op.set(isIdle)
                ),
                op.get(next), op.i32(4), op.i32add, op.tee(next), op.get(end), op.i32ltu, op.brIf(threads)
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
        if (threads.length > this.capacity) {
            if (this.list !== 0) store.free(this.list);
            this.capacity = threads.length * 2;
            this.list = store.alloc(this.capacity * 4);
        }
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
            I32[(this.list >>> 2) + indexes.length] = script.address;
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
        store.I32[L.EVENT >>> 2] = 0;
        store.I32[L.PASSES >>> 2] = 0;
        store.depth = 1;
        store.motion.checkSettings();
        const time = performance.now();
        try {
            const result = this.runPasses(
                this.list, this.indexes.length, Math.min(maximum, MAX_PASSES), checkRedraw ? 1 : 0, time, time + maximumTime
            );
            this.passes = store.I32[L.PASSES >>> 2];
            if (result === RESULT_IDLE) {
                this.isIdle = !wakesInThisFrame;
            } else if (result === RESULT_EVENT) {
                const index = store.I32[L.PASS_INDEX >>> 2];
                this.index = this.indexes[index];
                // The sequencer looks at the ones after it.
                this.active = index + this.waiting.filter(i => i < this.index).length;
                if (this.passes === 0) this.pause = 4;
                store.syncThread();
                const script = store.getCurrentScript();
                // The script could have to go on immediately, see RunningScript.settle().
                store.currentScript = script;
                store.I32[L.CURRENT >>> 2] = 0;
                script.settle(store.I32[L.PASS_STATUS >>> 2]);
            }
        } catch (e) {
            store.getCurrentScript().stopAfterError();
            throw e;
        } finally {
            store.depth = 0;
            store.I32[L.CURRENT >>> 2] = 0;
            store.motion.flush();
        }
        return true;
    }
}

module.exports = {Scheduler};
