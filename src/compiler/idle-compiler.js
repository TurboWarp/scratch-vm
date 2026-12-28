// @ts-check

const {getTextUses} = require('./wasm/text-uses');

/**
 * @fileoverview Compiles the scripts of a project while the browser has nothing else to do, so that less of that has to
 * happen when somebody starts the project. Then moves all lists to the memory that these scripts
 * use. Some have millions of items. At the same time, the GPU draws costumes for the first time.
 */

/** Don't start with another script if there is less time left than this (ms). Most need less, but a few need more. */
const MINIMUM_TIME = 5;

/** These run right after the start. Others may never run. */
const FIRST_HATS = new Set(['event_whenflagclicked']);

/** For browsers without requestIdleCallback: how long to work at once, and how long to wait before that (ms) */
const FALLBACK_TIME = 10;
const FALLBACK_DELAY = 30;
/** How long to wait if a project is running then */
const FALLBACK_BUSY_DELAY = 1000;

class IdleCompiler {
    /** @param {any} runtime */
    constructor (runtime) {
        this.runtime = runtime;
        /** @type {Array<{target: any, topBlock: string}>} The next one is the last one. */
        this.queue = [];
        /**
         * Draws costumes in advance.
         * @type {{continue: function({timeRemaining: function(): number}): boolean}|null}
         */
        this.skinPreparer = null;
        /**
         * From requestIdleCallback or setTimeout
         * @type {any}
         */
        this.request = null;
    }

    /** Call this when a project was loaded. */
    start () {
        this.stop();
        // Not in Node
        if (typeof requestIdleCallback !== 'function' && typeof requestAnimationFrame !== 'function') return;
        const {compilerOptions, renderer} = this.runtime;
        if (renderer && typeof renderer.prepareSkins === 'function') this.skinPreparer = renderer.prepareSkins();
        // Compiling to JavaScript is quick because browsers only look at most of it when it runs.
        if (compilerOptions.enabled && compilerOptions.wasm) this.findScripts();
        if (this.queue.length !== 0 || this.skinPreparer !== null) this.schedule();
    }

    /** Fill the queue. */
    findScripts () {
        const first = [];
        const others = [];
        for (const target of this.runtime.targets) {
            if (!target.isOriginal) continue;
            for (const topBlock of target.blocks.getScripts()) {
                const {opcode} = target.blocks.getBlock(topBlock);
                if (this.runtime.getIsHat(opcode)) (FIRST_HATS.has(opcode) ? first : others).push({target, topBlock});
            }
        }
        this.queue = [...others.reverse(), ...first.reverse()];
    }

    stop () {
        this.queue = [];
        this.skinPreparer = null;
        if (this.request !== null) {
            if (typeof requestIdleCallback === 'function') cancelIdleCallback(this.request);
            else clearTimeout(this.request);
        }
        this.request = null;
    }

    schedule () {
        if (typeof requestIdleCallback === 'function') {
            this.request = requestIdleCallback(deadline => this.work(deadline));
            return;
        }
        // Safari doesn't have it. Nothing says when it is idle there, so don't do anything while a project is running.
        const isRunning = this.runtime.threads.length !== 0;
        this.request = setTimeout(() => {
            if (this.runtime.threads.length !== 0) {
                this.schedule();
                return;
            }
            const end = performance.now() + FALLBACK_TIME;
            this.work({timeRemaining: () => Math.max(0, end - performance.now())});
        }, isRunning ? FALLBACK_BUSY_DELAY : FALLBACK_DELAY);
    }

    /** @param {{timeRemaining: function(): number}} deadline */
    work (deadline) {
        this.request = null;
        const isPreparing = this.prepareSkins(deadline);
        let isBusy = this.doNext();
        while (isBusy && deadline.timeRemaining() > MINIMUM_TIME) isBusy = this.doNext();
        if (isBusy || isPreparing) this.schedule();
    }

    /**
     * @param {{timeRemaining: function(): number}} deadline
     * @returns {boolean} false if there was nothing to do
     */
    prepareSkins (deadline) {
        if (this.skinPreparer === null) return false;
        // When the project runs, the GPU has better things to do. Some costumes will never be used.
        if (this.runtime.threads.length !== 0 || !this.skinPreparer.continue(deadline)) this.skinPreparer = null;
        return this.skinPreparer !== null;
    }

    /** @returns {boolean} false if there was nothing to do */
    doNext () {
        const next = this.queue.pop();
        if (!next) return this.runtime.wasmStore !== null && this.runtime.wasmStore.moveNextList();
        const {target, topBlock} = next;
        // Sprites and scripts can be deleted at any time.
        if (this.runtime.targets.includes(target) && target.blocks.getBlock(topBlock)) this.compile(target, topBlock);
        return true;
    }

    /**
     * @param {any} target
     * @param {string} topBlock
     */
    compile (target, topBlock) {
        // Avoid circular dependencies
        const Thread = require('../engine/thread');
        const {compileInAdvance} = require('./compile');
        // This can find out that cached scripts are outdated.
        if (!this.runtime.areTextUsesKnown) getTextUses(this.runtime);
        if (target.blocks._cache.compiledScripts.has(topBlock)) return;
        const thread = new Thread(topBlock);
        thread.target = target;
        thread.blockContainer = target.blocks;
        const script = compileInAdvance(thread);
        // Compiling can reset the cache.
        if (script) target.blocks._cache.compiledScripts.set(topBlock, script);
    }
}

module.exports = IdleCompiler;
