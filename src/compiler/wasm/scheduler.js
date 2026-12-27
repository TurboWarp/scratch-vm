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

/** How many passes there can be before the sequencer looks at the time */
const MAX_PASSES = 1 << 16;

const RESULT_LIMIT = 0;
const RESULT_EVENT = 1;
const RESULT_IDLE = 2;
const RESULT_REDRAW = 3;

/**
 * Makes the module with the function runPasses. Its arguments are the address of a list with addresses of scripts, the
 * length of that list, how many passes there can be, and whether to stop when a redraw was requested. It returns one of
 * RESULT_*.
 * @returns {Uint8Array}
 */
const makeModule = () => {
    const module = new Module();
    const script = new Signature([I32, I32], [I32]);
    module.signatures.push(script);
    const func = new Func('runPasses', [I32, I32, I32, I32], [I32]);
    func.exported = true;
    module.add(func);

    const [list, count, limit, checkRedraw] = [0, 1, 2, 3];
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
            op.get(passes), op.get(limit), op.i32ltu, op.brIf(pass)
        ),
        op.i32(RESULT_LIMIT)
    ];
    return module.encode(true);
};

class Scheduler {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        const module = new WebAssembly.Module(makeModule());
        const {exports} = new WebAssembly.Instance(module, {env: {memory: store.memory, table: store.table}});
        /** @type {Function} */
        this.runPasses = /** @type {any} */ (exports.runPasses);
        /** Address and size of the list for runPasses */
        this.list = 0;
        this.capacity = 0;

        /** @type {number[]} Indexes of the threads in the list */
        this.indexes = [];
        /** How many threads wait for others. They are not in the list. */
        this.waiting = 0;

        /** How many passes to do before looking at the time again */
        this.limit = 16;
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
        const {store, indexes} = this;
        indexes.length = 0;
        this.waiting = 0;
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
                script.isPausedInWasm !== true || script.pending !== null
            ) {
                return false;
            }
            if (script.waitingFor !== null) {
                // If something about it is going to change, then other scripts could have to know that.
                if (!script.isWaitingForRunning()) return false;
                this.waiting++;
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
     * @returns {boolean} false if the sequencer has to do the next pass
     */
    run (threads, maximum, checkRedraw) {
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
        if (this.indexes.length === 0) {
            this.isIdle = true;
            return true;
        }

        // Frames can be long, and nothing is running here.
        if (store.shouldCollect()) store.collect();
        store.I32[L.EVENT >>> 2] = 0;
        store.I32[L.PASSES >>> 2] = 0;
        store.depth = 1;
        store.motion.checkSettings();
        const limit = Math.min(this.limit, maximum);
        try {
            const result = this.runPasses(this.list, this.indexes.length, limit, checkRedraw ? 1 : 0);
            this.passes = store.I32[L.PASSES >>> 2];
            if (result === RESULT_IDLE) {
                this.isIdle = true;
            } else if (result === RESULT_EVENT) {
                const index = store.I32[L.PASS_INDEX >>> 2];
                this.index = this.indexes[index];
                this.active = index + this.waiting;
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

    /**
     * @param {number} time How long run() took in milliseconds
     */
    adjust (time) {
        if (time < 1) {
            this.limit = Math.min(MAX_PASSES, this.limit * 2);
        } else if (time > 2) {
            this.limit = Math.max(1, this.limit >>> 1);
        }
    }
}

module.exports = {Scheduler};
