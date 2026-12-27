const {test} = require('node:test');
const assert = require('node:assert');
const {
    block, variable, setVariable, changeVariable, argument, flag, call, define, returns, project, compare
} = require('../fixtures/wasm-compare');

/**
 * @fileoverview Projects that have to do the same with the JavaScript and the WebAssembly backend of the compiler.
 */

/** Collect garbage and leave and enter functions again whenever possible. */
const stress = store => {
    store.loopBudget = 1;
    store.restartAlways = true;
    store.shouldCollect = () => store.stringsMade > 0;
};

/**
 * @param {string} name
 * @param {any[]} targets See project()
 * @param {(finalState: any, result: any) => void} check Makes sure that the project does what the test is about
 * @param {any} [options]
 */
const same = (name, targets, check, options = {}) => {
    for (const [mode, prepareStore] of [['', null], [' with stress', stress]]) {
        test(`${name}${mode}`, async () => {
            const result = await compare(project(targets), {prepareStore, ...options});
            assert.strictEqual(result.difference, null);
            assert.strictEqual(result.js.compileErrors, 0);
            check(result.wasm.states[result.wasm.states.length - 1], result.wasm);
        });
    }
};

const slow = define('slow %s', ['value'], [
    block('control_repeat', {TIMES: 3, SUBSTACK: [changeVariable('steps', 1)]}),
    returns(argument('value'))
]);

same('strings survive garbage collection while a later input pauses', [{
    variables: {steps: 0, a: 'x', result: ''}
}, {
    scripts: [slow, [
        flag(),
        setVariable('result', block('operator_join', {
            STRING1: block('operator_join', {STRING1: variable('a'), STRING2: 'yy'}),
            STRING2: call('slow %s', 'z')
        }))
    ]]
}], state => {
    assert.strictEqual(state.targets[0]['variable result'], 'xyyz');
});
