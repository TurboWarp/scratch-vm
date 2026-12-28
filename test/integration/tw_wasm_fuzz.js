const {test} = require('node:test');
const assert = require('node:assert');
const {check} = require('../fixtures/wasm-fuzz');

// See the fixture for how to try many more.
test('random projects do the same with both backends of the compiler', async () => {
    for (let seed = 0; seed < 60; seed++) assert.strictEqual(await check(seed), null, `project ${seed}`);
});
