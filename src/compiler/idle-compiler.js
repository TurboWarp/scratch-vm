// @ts-check

const {getTextUses} = require('./wasm/text-uses');

/**
 * @fileoverview Compiles the scripts of a project while the browser has nothing else to do, so that less of that has to
 * happen when somebody starts the project.
 */

/** Don't start with another script if there is less time left than this (ms). Most need less, but a few need more. */
const MINIMUM_TIME = 5;

/** These run right after the start. Others may never run. */
const FIRST_HATS = new Set(['event_whenflagclicked']);

class IdleCompiler {
    /** @param {any} runtime */
    constructor (runtime) {
        this.runtime = runtime;
        /** @type {Array<{target: any, topBlock: string}>} The next one is the last one. */
        this.queue = [];
        /** @type {number|null} */
        this.request = null;
    }

    /** Call this when a project was loaded. */
    start () {
        this.stop();
        const {compilerOptions} = this.runtime;
        // Compiling to JavaScript is quick because browsers only look at most of it when it runs.
        if (!compilerOptions.enabled || !compilerOptions.wasm || typeof requestIdleCallback !== 'function') return;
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
        this.schedule();
    }

    stop () {
        this.queue = [];
        if (this.request !== null) cancelIdleCallback(this.request);
        this.request = null;
    }

    schedule () {
        if (this.queue.length === 0) return;
        this.request = requestIdleCallback(deadline => {
            this.request = null;
            do {
                const {target, topBlock} = /** @type {any} */ (this.queue.pop());
                // Sprites and scripts can be deleted at any time.
                if (this.runtime.targets.includes(target) && target.blocks.getBlock(topBlock)) {
                    this.compile(target, topBlock);
                }
            } while (this.queue.length !== 0 && deadline.timeRemaining() > MINIMUM_TIME);
            this.schedule();
        });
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
