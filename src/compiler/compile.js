// @ts-check

const {IRGenerator} = require('./irgen');
const {IROptimizer} = require('./iroptimizer');
const JSGenerator = require('./jsgen');
const oldCompilerCompatibility = require('./old-compiler-compatibility');
const wasm = require('./wasm');
const log = require('../util/log');

/**
 * A script or procedure that has been compiled to a live JavaScript factory function.
 */
class CompiledScript {
    /**
     * @param {import("./intermediate").IntermediateScript} script
     * @param {Function} factory From JSGenerator
     * @param {Map<string, CompiledScript>} procedures Compiled procedures by variant
     */
    constructor (script, factory, procedures) {
        this.yields = script.yields;
        this.executableHat = script.executableHat;
        this.factory = factory;
        this.procedures = procedures;
        this.perTargetCache = new WeakMap();
    }

    /**
     * @param {import("../engine/target")} target
     * @returns {Function} The target's function for this script.
     */
    getFunction (target) {
        if (!this.perTargetCache.has(target)) {
            // Factory calls setFunction before getProcedure so mutually recursive procedures can call each other.
            // That also works for self-recursion.
            // We do have a stack overflow risk if a project has 2000+ procedures called by a single script but that's
            // not a realistic scenario.

            /** @param {string} variant */
            const getProcedure = variant => {
                const script = /** @type {CompiledScript} */ (this.procedures.get(variant));
                return script.getFunction(target);
            };

            /** @param {Function} fn */
            const setFunction = fn => this.perTargetCache.set(target, fn);

            this.factory(target, getProcedure, setFunction);
        }
        return this.perTargetCache.get(target);
    }
}

/**
 * @param {import("../engine/thread")} thread
 * @returns {boolean} false if something needs scripts to be JavaScript
 */
const canUseWasm = thread => !(
    thread.target.runtime.needsMoreThanWasm ||
    // Extensions that generate JavaScript
    oldCompilerCompatibility.enabled ||
    // The profiler
    thread.target.runtime.sampler.enableCommands
);

/**
 * @param {import("../engine/thread")} thread
 * @returns {CompiledScript|null} null if error.
 */
const compile = thread => {
    try {
        const ir = new IRGenerator(thread).generate();
        new IROptimizer(ir).optimize();

        const {compilerOptions} = thread.target.runtime;
        if (compilerOptions.wasm && wasm.isSupported() && canUseWasm(thread)) {
            const script = wasm.compileToWasm(thread, ir);
            if (script) return script;
        }

        const {compiledProcedures} = thread.blockContainer._cache;
        /** @param {import("./intermediate").IntermediateScript} script */
        const compileScript = script => {
            const factory = new JSGenerator(script, ir, thread.target).compile();
            return new CompiledScript(script, factory, compiledProcedures);
        };

        const entry = compileScript(ir.entry);
        for (const [variant, script] of Object.entries(ir.procedures)) {
            if (!compiledProcedures.has(variant)) {
                compiledProcedures.set(variant, compileScript(script));
            }
        }
        return entry;
    } catch (error) {
        log.error('cannot compile script', thread.target.getName(), error);
        thread.target.runtime.emitCompileError(thread.target, error);
        return null;
    }
};

/**
 * Compile a script to WebAssembly before it is needed, without anybody noticing.
 * @param {import("../engine/thread")} thread
 * @returns {any} null if that isn't possible. Then compile() will find out why when the script starts.
 */
const compileInAdvance = thread => {
    if (!wasm.isSupported() || !canUseWasm(thread)) return null;
    thread.isOnlyCompiling = true;
    try {
        const ir = new IRGenerator(thread).generate();
        new IROptimizer(ir).optimize();
        return wasm.compileToWasm(thread, ir);
    } catch (error) {
        return null;
    }
};

module.exports = compile;
module.exports.compileInAdvance = compileInAdvance;
