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
        'argument:p of one %s %s', 'list:A', 'list:B', 'variable:b', 'variable:c', 'variable:d', 'variable:e', 'variable:j'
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

const ODD_ITEMS = ['.50', '1.000000', ' 3', '0x10', '-0.250', '1e3', '007', '-0', 5, '5.0', 8, 'a', '', '12', '.50'];
const add = (left, right) => block('operator_add', {NUM1: left, NUM2: right});

test('calculations with text that JavaScript would write in another way', async () => {
    const result = await compare(project([{
        variables: {i: 0, sum: 0, x: '1.50', text: '1.50', shown: 0, equal: 0, less: 0},
        lists: {list: ODD_ITEMS, letters: ODD_ITEMS, copy: []}
    }, {
        scripts: [define('add %s', ['value'], [
            setVariable('sum', add(variable('sum'), argument('value')))
        ], {warp: true}), define('work', [], [
            block('control_repeat', {TIMES: ODD_ITEMS.length, SUBSTACK: [
                setVariable('i', add(variable('i'), 1)),
                call('add %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'})),
                addToList('copy', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'})),
                setVariable('shown', block('operator_join', {
                    STRING1: variable('shown'),
                    STRING2: block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'letters'})
                }))
            ]}),
            setVariable('x', '2.50'),
            call('add %s', '.250'),
            addToList('copy', '4.0'),
            block('data_replaceitemoflist', {INDEX: 1, ITEM: '7.0'}, {LIST: 'letters'}),
            setVariable('equal', block('data_itemnumoflist', {ITEM: '16'}, {LIST: 'list'})),
            setVariable('less', block('operator_lt', {
                OPERAND1: block('data_itemoflist', {INDEX: 5}, {LIST: 'list'}), OPERAND2: '-0.20'
            })),
            setVariable('sum', add(variable('sum'), variable('x')))
        ], {warp: true}), [flag(), call('work')]]
    }]), {frames: 3});
    assert.strictEqual(result.difference, null);
    const [state] = result.wasm.states[1].targets;
    assert.strictEqual(state['variable sum'], 0.5 + 1 + 3 + 16 - 0.25 + 1000 + 7 + 5 + 5 + 8 + 12 + 0.5 + 0.25 + 2.5);
    assert.strictEqual(state['variable equal'], 4);
    // Loaded lists look the same as before, except for text that is another item too or that JavaScript writes the same way.
    const expected = ODD_ITEMS.map(i => (i === '12' || i === '5.0' ? +i : i));
    assert.deepStrictEqual(state['list list'], expected);
    assert.deepStrictEqual(state['list letters'], ['7.0', ...ODD_ITEMS.slice(1)].map(i => (i === '12' ? 12 : i)));
    const [, items] = Object.values(result.wasm.states.at(-1).saved.targets[0].lists).find(([name]) => name === 'list');
    assert.deepStrictEqual(items, expected);
    // Nothing uses the characters of these.
    assert.strictEqual(state['variable x'], 2.5);
    assert.deepStrictEqual(state['list copy'].slice(0, 5), [0.5, 1, 3, 16, -0.25]);
    assert.strictEqual(state['list copy'].at(-1), 4);
});

test('arguments with the same name in different custom blocks', async () => {
    const vm = new VirtualMachine();
    await vm.loadProject(project([{variables: {v: ''}}, {
        scripts: [
            define('name %s', ['x'], [switchCostume(argument('x'))]),
            define('number %s', ['x'], [setVariable('v', add(argument('x'), 1))]),
            define('both %s', ['x'], [call('name %s', argument('x')), call('number %s', argument('x'))]),
            // This never has a value.
            [switchCostume(argument('x'))]
        ]
    }]));
    const {text, compared, calculated} = getTextUses(vm.runtime);
    const uses = ['name %s', 'number %s', 'both %s'].map(i => `argument:x of ${i}`);
    assert.deepStrictEqual(uses.map(i => text.has(i)), [true, false, true]);
    assert.deepStrictEqual(uses.map(i => compared.has(i)), [true, false, true]);
    assert.deepStrictEqual(uses.map(i => calculated.has(i)), [false, true, true]);
});

test('lists get their text back when a new block needs it', async () => {
    const vm = new VirtualMachine();
    vm.setCompilerOptions({wasm: true});
    const letter = block('operator_letter_of', {LETTER: 1, STRING: item('list')});
    await vm.loadProject(project([{variables: {result: 0}, lists: {list: ['.50']}}, {
        scripts: [[flag(), setVariable('result', add(item('list'), 1))], [block('looks_show')], [letter]]
    }]));
    const [stage, sprite] = vm.runtime.targets;
    const {blocks} = sprite;
    const all = Object.values(blocks._blocks);
    const letterBlock = all.find(i => i.opcode === 'operator_letter_of');
    const input = letterBlock.inputs.STRING;
    delete letterBlock.inputs.STRING;
    blocks.resetCache();
    const run = () => {
        vm.greenFlag();
        vm.runtime._step();
        return Object.values(stage.variables).find(i => i.name === 'result').value;
    };
    assert.strictEqual(run(), 1.5);
    const list = Object.values(stage.variables).find(i => i.name === 'list');
    assert.strictEqual(list._array, null);

    letterBlock.inputs.STRING = input;
    const setBlock = all.find(i => i.opcode === 'data_setvariableto');
    setBlock.inputs.VALUE.block = letterBlock.id;
    letterBlock.parent = setBlock.id;
    letterBlock.topLevel = false;
    blocks.resetCache();
    assert.strictEqual(run(), '.');
});

test('arguments that make no difference', async () => {
    const targets = [{variables: {i: 0}, lists: {log: []}}, {
        scripts: [
            define('passes %s %s', ['a', 'b'], [call('uses second %s %s', argument('a'), argument('b'))], {warp: true}),
            define('uses second %s %s', ['a', 'b'], [
                block('control_if', {
                    CONDITION: block('operator_gt', {OPERAND1: argument('b'), OPERAND2: 0}),
                    SUBSTACK: [
                        addToList('log', argument('b')),
                        call('uses second %s %s', argument('a'), add(argument('b'), -1))
                    ]
                })
            ], {warp: true}),
            define('counts %s', ['a'], [setVariable('i', add(variable('i'), 1)), returns(variable('i'))]),
            [
                flag(),
                call('passes %s %s', 'x', 3),
                call('passes %s %s', call('counts %s', 5), '2'),
                addToList('log', variable('i'))
            ]
        ]
    }];
    const vm = new VirtualMachine();
    await vm.loadProject(project(targets));
    const {used} = getTextUses(vm.runtime);
    assert.deepStrictEqual(
        ['a of passes %s %s', 'b of passes %s %s', 'a of uses second %s %s', 'b of uses second %s %s', 'a of counts %s']
            .map(i => used.has(`argument:${i}`)),
        [false, true, false, true, false]
    );
    const {difference, wasm} = await compare(project(targets), {frames: 10});
    assert.strictEqual(difference, null);
    assert.deepStrictEqual(wasm.states[8].targets[0]['list log'], [3, 2, 1, 2, 1, 1]);
});
