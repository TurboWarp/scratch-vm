/**
 * @fileoverview Preload this with node --require to run any test with the WebAssembly backend of the compiler.
 */

const Runtime = require('../../src/engine/runtime');

// Runtime's constructor assigns this property, which runs the setter.
Object.defineProperty(Runtime.prototype, 'compilerOptions', {
    configurable: true,
    set (value) {
        Object.defineProperty(this, 'compilerOptions', {
            value: {...value, wasm: true},
            configurable: true,
            enumerable: true,
            writable: true
        });
    }
});
