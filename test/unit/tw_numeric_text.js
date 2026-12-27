const {test} = require('node:test');
const assert = require('node:assert');
const VirtualMachine = require('../../src/virtual-machine');

const ITEMS = ['5', '-1.5', '05', '1.0', '', ' 1', '-0', '1e21', '1e+21', 'Infinity', '-Infinity', 'NaN', '0x10', 'a', 7, true];

const {getTextUses} = require('../../src/compiler/wasm/text-uses');
const {
    block, variable, argument, setVariable, addToList, define, call, returns, flag, project, compare
} = require('../fixtures/wasm-compare');

const load = async wasm => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm});
    await vm.loadProject({
        targets: [{
            isStage: true, name: 'Stage', variables: {v: ['v', '5']}, lists: {l: ['l', ITEMS.slice()]}, broadcasts: {},
            blocks: {}, comments: {}, currentCostume: 0, costumes: [{
                name: 'a', dataFormat: 'svg', assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
                md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', rotationCenterX: 0, rotationCenterY: 0
            }], sounds: [], volume: 100
        }],
        meta: {semver: '3.0.0'}
    });
    return vm.runtime.getTargetForStage().variables;
};

test('values that are exactly a number are converted for WebAssembly', async () => {
    const {v, l} = await load(true);
    assert.strictEqual(v.value, 5);
    assert.deepStrictEqual(l.value, [
        5, -1.5, '05', '1.0', '', ' 1', '-0', '1e21', 1e21, 'Infinity', '-Infinity', 'NaN', '0x10', 'a', 7, true
    ]);
});

const item = (list, index = 1) => block('data_itemoflist', {INDEX: index}, {LIST: list});
const switchCostume = value => block('looks_switchcostumeto', {COSTUME: value});

test('finds everything that can get to a block that needs text', async () => {
    const vm = new VirtualMachine();
    const variables = Object.fromEntries('abcdefghijkl'.split('').map(i => [i, '']));
    await vm.loadProject(project([{variables, lists: {A: [], B: [], C: [], D: []}}, {
        scripts: [
            define('one %s %s', ['p', 'q'], [switchCostume(argument('p')), setVariable('a', argument('q'))]),
            define('two', [], [returns(variable('f'))]),
            [
                flag(),
                switchCostume(variable('b')),
                setVariable('b', variable('c')),
                setVariable('c', item('A')),
                addToList('A', variable('d')),
                block('data_insertatlist', {INDEX: variable('h'), ITEM: item('B')}, {LIST: 'A'}),
                block('data_replaceitemoflist', {INDEX: 1, ITEM: variable('b')}, {LIST: 'B'}),
                call('one %s %s', variable('e'), item('C')),
                // These always make new values
                switchCostume(block('operator_join', {STRING1: variable('g'), STRING2: ''})),
                switchCostume(block('operator_add', {NUM1: variable('g'), NUM2: item('D')})),
                block('looks_say', {MESSAGE: call('two')}),
                block('looks_setsizeto', {SIZE: variable('i')}),
                block('data_showvariable', {}, {VARIABLE: 'l'}),
                block('looks_changesizeby', {CHANGE: variable('j')}),
                block('operator_equals', {OPERAND1: variable('k'), OPERAND2: 1})
            ]
        ]
    }]));
    // Something unknown
    const {blocks} = vm.runtime.targets[1];
    Object.values(blocks._blocks).find(i => i.opcode === 'looks_changesizeby').opcode = 'extension_block';
    blocks.resetCache();
    const {text, fractions} = getTextUses(vm.runtime);
    const all = [
        'argument:p', 'list:A', 'list:B', 'variable:b', 'variable:c', 'variable:d', 'variable:e', 'variable:j'
    ];
    assert.deepStrictEqual([...text].sort(), all);
    // These are only rounded.
    assert.deepStrictEqual([...fractions].sort(), [...all, 'return', 'variable:f', 'variable:l'].sort());
});

test('text that is a name or shown to the user stays text', async () => {
    const variables = {a: '', b: '3', c: '', said: '3.14159', key: '65', text: 'x3', number: '3.14159'};
    const result = await compare(project([{variables, lists: {list: ['3', '1'], other: ['3', '65']}}, {
        costumes: ['3', '2', '1', 'x'],
        variables: {log1: 0, log2: 0, log3: 0, log4: 0, log5: 0, log6: 0},
        scripts: [define('switch %s', ['name'], [switchCostume(argument('name'))]), define('work', [], [
            switchCostume(item('list')),
            setVariable('log1', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
            switchCostume(variable('b')),
            setVariable('log2', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
            setVariable('a', block('operator_letter_of', {LETTER: 2, STRING: variable('text')})),
            setVariable('c', block('operator_add', {NUM1: variable('a'), NUM2: 1})),
            setVariable('b', variable('a')),
            call('switch %s', variable('b')),
            setVariable('log3', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
            setVariable('a', '1'),
            call('switch %s', variable('a')),
            setVariable('log4', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
            setVariable('log5', block('operator_add', {NUM1: variable('number'), NUM2: item('other')})),
            block('looks_say', {MESSAGE: variable('said')})
        ], {warp: true}), [flag(), call('work')]]
    }]), {frames: 3});
    assert.strictEqual(result.difference, null);
    const [stage, sprite] = result.wasm.states[1].targets;
    assert.deepStrictEqual(
        ['log1', 'log2', 'log3', 'log4', 'log5'].map(i => sprite[`variable ${i}`]),
        [1, 1, 1, 3, 6.14159]
    );
    assert.strictEqual(stage['variable said'], '3.14159');
    // Nothing needs these as text.
    assert.strictEqual(stage['variable number'], 3.14159);
    assert.deepStrictEqual(stage['list other'], [3, 65]);
});

test('values stay the same without WebAssembly', async () => {
    const {v, l} = await load(false);
    assert.strictEqual(v.value, '5');
    assert.deepStrictEqual(l.value, ITEMS);
});

test('scripts that were already compiled keep text after another sprite gets a block that needs it', async () => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    await vm.loadProject(project([{variables: {v: 0}, costumes: ['1', '2']}, {
        costumes: ['a', 'b', '2'],
        scripts: [[flag(), setVariable('v', '2')]]
    }]));
    const [stage, sprite] = vm.runtime.targets;
    const run = () => {
        vm.greenFlag();
        vm.runtime._step();
    };
    run();
    const {value} = Object.values(stage.variables)[0];
    assert.strictEqual(value, 2);

    const blocks = stage.blocks;
    const create = (id, opcode, options) => blocks.createBlock({
        id, opcode, inputs: {}, fields: {}, next: null, parent: null, shadow: false, topLevel: false, ...options
    });
    create('hat', 'event_whenflagclicked', {topLevel: true, x: 0, y: 0, next: 'switch'});
    create('switch', 'looks_switchbackdropto', {
        parent: 'hat',
        inputs: {BACKDROP: {name: 'BACKDROP', block: 'variable', shadow: null}}
    });
    const [id] = Object.keys(stage.variables);
    create('variable', 'data_variable', {
        parent: 'switch',
        fields: {VARIABLE: {name: 'VARIABLE', id, value: 'v', variableType: ''}}
    });
    run();
    assert.strictEqual(stage.variables[id].value, '2');
    assert.ok(sprite.blocks._cache.compiledScripts.size > 0);
});

test('loaded variables look the same if their monitor is shown later', async () => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    await vm.loadProject(project([{
        variables: {long: '0.12345678', small: '1e-7', short: '0.5'},
        lists: {list: ['0.12345678']}
    }]));
    const values = Object.values(vm.runtime.getTargetForStage().variables).map(({name, value}) => [name, value]);
    assert.deepStrictEqual(Object.fromEntries(values), {long: '0.12345678', small: '1e-7', short: 0.5, list: [0.12345678]});
});
