const {test} = require('node:test');
const assert = require('node:assert');
const {
    block, variable, setVariable, changeVariable, argument, flag, call, define, returns, project, compare, addToList
} = require('../fixtures/wasm-compare');

/**
 * @fileoverview The WebAssembly backend keeps many things in local variables so that it doesn't have to find them out again:
 * numbers, items, letters, angles and so on. These tests use each of them before and after everything that could change
 * them: pauses, called blocks, recursion, extensions, garbage collection and other scripts.
 */

const binary = (opcode, left, right) => block(`operator_${opcode}`, {NUM1: left, NUM2: right});
const compareValues = (opcode, left, right) => block(`operator_${opcode}`, {OPERAND1: left, OPERAND2: right});
const add = (left, right) => binary('add', left, right);
const mathOf = (name, value) => block('operator_mathop', {NUM: value}, {OPERATOR: name});
const join = (left, right) => block('operator_join', {STRING1: left, STRING2: right});
const letterOf = (index, text) => block('operator_letter_of', {LETTER: index, STRING: text});
const contains = (text, part) => block('operator_contains', {STRING1: text, STRING2: part});
const item = (index, list = 'list') => block('data_itemoflist', {INDEX: index}, {LIST: list});
const lengthOf = list => block('data_lengthoflist', {}, {LIST: list});
const replace = (index, value) => block('data_replaceitemoflist', {INDEX: index, ITEM: value}, {LIST: 'list'});
const remove = index => block('data_deleteoflist', {INDEX: index}, {LIST: 'list'});
const search = (value, list = 'list') => block('data_itemnumoflist', {ITEM: value}, {LIST: list});
const random = (from, to) => block('operator_random', {FROM: from, TO: to});
const repeat = (times, body) => block('control_repeat', {TIMES: times, SUBSTACK: body});
const when = (condition, body, otherwise = []) => (
    block('control_if_else', {CONDITION: condition, SUBSTACK: body, SUBSTACK2: otherwise})
);
const note = value => addToList('log', value);

const number = variable('number');
const text = variable('text');
const i = variable('i');

/** @type {Record<string, any[]>} Blocks that use something that can be remembered */
const USES = {
    'angles': [
        note(mathOf('sin', number)), note(add(mathOf('cos', number), mathOf('sin', number))),
        note(add(mathOf('cos', argument('a')), mathOf('sin', argument('a'))))
    ],
    'numbers': [
        note(add(number, 1)), note(binary('mod', number, 7)), changeVariable('i', 1), note(binary('mod', i, 4)), note(item(i))
    ],
    'numbers of text': [note(add(text, 1)), note(binary('multiply', text, 1)), note(add(argument('b'), 1))],
    'text': [
        note(letterOf(2, text)), note(letterOf(add(i, 1), text)), note(block('operator_length', {STRING: text})),
        note(letterOf(2, argument('b')))
    ],
    'text that gets longer': [
        setVariable('text', join(text, 'x')), setVariable('text', join(text, letterOf(i, 'abcdef'))), note(text),
        when(compareValues('gt', block('operator_length', {STRING: text}), 20), [setVariable('text', '')])
    ],
    'sets of letters': [
        note(compareValues('equals', letterOf(i, text), 'b')), note(contains('abcxyz1', letterOf(i, text))),
        when(compareValues('equals', letterOf(1, text), 'a'), [note('a')], [
            when(compareValues('equals', letterOf(1, text), 'x'), [note('x')])
        ])
    ],
    'comparing with constants': [
        when(compareValues('equals', text, 'abc'), [note(1)], [when(compareValues('equals', text, 'xyz'), [note(2)], [note(3)])]),
        note(contains(text, '1')), note(contains(text, '.'))
    ],
    'where lists are': [
        note(item(1)), note(lengthOf('list')), note(item('last')), addToList('list', number), remove('last'), remove(1),
        addToList('list', i), note(lengthOf('list'))
    ],
    'items': [
        note(item(i)), note(add(item(i), 1)), note(item(add(i, 1))), note(item(add(binary('multiply', i, 2), 1))),
        note(item(add(binary('multiply', i, 2), 2)))
    ],
    'items that were replaced': [
        replace(i, add(item(i), 1)), replace(add(i, 1), number), note(item(i)), note(item(add(i, 1)))
    ],
    'what stays the same in a loop': [
        note(add(item(2), 1)), note(mathOf('sqrt', item(2))), note(binary('divide', number, 3)),
        note(binary('divide', argument('a'), 7))
    ],
    'variables that get the same value again': [
        setVariable('same', binary('divide', number, 3)), note(mathOf('sqrt', variable('same')))
    ],
    'searching lists': [note(search(5)), note(search(number)), note(search(text)), note(search('abc'))],
    'searching long lists': [
        // This has to happen many times before there is an index.
        repeat(66, [changeVariable('n', 1), setVariable('found', search(join('missing', variable('n')), 'long'))]),
        note(search(text, 'long')), addToList('long', text), note(search(text, 'long')), note(search(number, 'long')),
        block('data_replaceitemoflist', {INDEX: i, ITEM: text}, {LIST: 'long'}), note(search(text, 'long')),
        block('data_deleteoflist', {INDEX: 'last'}, {LIST: 'long'}), note(search(text, 'long'))
    ],
    'text of lists': [note(block('data_listcontents', {}, {LIST: 'list'}))],
    'random numbers': [note(random(1, number)), note(random('0.0', number)), note(random(text, join(number, '.0')))]
};

/** @type {Record<string, any[]>} Some things are only remembered in loops with few blocks. */
const SMALL_USES = {
    'one item': [note(item(i))],
    'one item as a number': [note(add(item(i), 1))],
    'items next to each other': [note(item(i)), note(item(add(i, 1)))],
    'one item that was replaced': [replace(i, number), note(item(i))],
    'one item that was replaced with a changed index': [replace(i, call('move and get')), note(item(i))],
    'the last item': [note(item(variable('last'))), note(item(add(variable('last'), 1)))],
    'an item that stays the same': [note(add(item(2), 1)), note(mathOf('sqrt', item(argument('a'))))]
};

/** @type {any[][]} */
const SMALL_BETWEEN = [
    [replace(i, number)],
    [replace(1, number)],
    [replace(add(1, i), number)],
    [replace('last', number)],
    [replace(add(variable('last'), 1), 'new')],
    [remove(1)],
    [block('data_insertatlist', {INDEX: 1, ITEM: number}, {LIST: 'list'})],
    [block('data_deletealloflist', {}, {LIST: 'list'}), addToList('list', i)],
    [changeVariable('i', 1)],
    [call('replace')],
    [call('wait')],
    [repeat(2, [changeVariable('n', 1)])],
    [repeat(2, [replace(i, variable('n')), changeVariable('n', 1)])],
    [when(compareValues('gt', number, 2), [replace(i, 'yes')], [replace(2, 'no')])],
    [when(compareValues('gt', number, 2), [note(item(i))], [changeVariable('i', 1), note(item(i))])],
    [block('test_reverseList', {NAME: 'list'})],
    [block('test_setVariable', {NAME: 'i', VALUE: 2})],
    [setVariable('n', block('test_promiseReport', {A: 1, FRAMES: 1}))]
];

/** @type {any[][]} Blocks that could change that */
const BETWEEN = [
    [repeat(3, [changeVariable('n', 1)])],
    [repeat(2, [repeat(2, [changeVariable('n', 1)]), changeVariable('n', 1)])],
    [call('loop')],
    [call('wait')],
    [when(compareValues('equals', binary('mod', variable('n'), 2), 0), [call('wait')]), changeVariable('n', 1)],
    [block('test_yields', {N: 1})],
    [setVariable('n', add(block('test_promiseReport', {A: number, FRAMES: 1}), number))],
    [note(join(text, join(call('later %s', i), number))), note(add(item(i), call('later %s', i)))],
    [call('change')],
    [replace(i, call('changed')), note(add(number, call('changed'))), note(join(item(i), call('changed')))],
    [when(compareValues('gt', variable('depth'), 0), [
        changeVariable('depth', -1), changeVariable('number', 1), call('work %s %s', add(number, 1), text)
    ])],
    [block('test_setVariable', {NAME: 'number', VALUE: 7}), block('test_reverseList', {NAME: 'list'})],
    [block('test_setVariable', {NAME: 'text', VALUE: 'xyz'}), block('test_pushToList', {NAME: 'list', VALUE: 5})],
    [repeat(4, [setVariable('garbage', join(variable('garbage'), 'garbage')), setVariable('garbage', join('g', i))])],
    [block('event_broadcastandwait', {BROADCAST_INPUT: 'change'})],
    [when(compareValues('gt', number, 5), [call('change')], [call('loop')])],
    [block('data_deletealloflist', {}, {LIST: 'list'}), addToList('list', i)]
];

const next = (list, length) => item(add(binary('mod', variable('changes'), length), 1), list);
const change = [
    changeVariable('changes', 1),
    setVariable('number', next('numbers', 5)),
    setVariable('text', next('texts', 6)),
    setVariable('i', add(binary('mod', variable('changes'), 4), 1)),
    setVariable('same', variable('changes')),
    replace(2, variable('changes')),
    replace(i, text),
    when(compareValues('gt', lengthOf('list'), 12), [
        block('data_deletealloflist', {}, {LIST: 'list'}), addToList('list', number), addToList('list', 'abc')
    ], [
        repeat(binary('mod', variable('changes'), 3), [addToList('list', variable('changes'))])
    ])
];

/**
 * @param {any[]} use
 * @param {any[][]} between
 */
const makeProject = (use, between) => project([{
    variables: {number: 3, text: 'abc', i: 1, same: 0, last: 'last', n: 0, changes: 0, garbage: '', depth: 0, found: 0, done: 0},
    lists: {
        list: [4, 5, 'abc', 7, 8, 9], numbers: [1, '2.50', -3, 1000, '7x'], texts: ['abc', 'xyz', '12', '1.5', '', true],
        long: Array.from({length: 250}, (_, index) => `item ${index}`), log: []
    },
    broadcasts: ['change']
}, {
    scripts: [
        define('change', [], change, {warp: true}),
        define('changed', [], [...change, returns(variable('changes'))], {warp: true}),
        define('loop', [], [repeat(3, [changeVariable('n', 1), changeVariable('n', 1)])], {warp: true}),
        define('wait', [], [block('control_wait', {DURATION: 0})], {warp: true}),
        define('later %s', ['value'], [block('control_wait', {DURATION: 0}), returns(argument('value'))], {warp: true}),
        define('replace', [], [replace(i, variable('changes')), changeVariable('changes', 1)], {warp: true}),
        define('move and get', [], [changeVariable('i', 1), returns(variable('changes'))], {warp: true}),
        // One loop for each, because what is remembered depends on what else is in the loop
        define('work %s %s', ['a', 'b'], [
            ...between.map(blocks => repeat(2, [...use, ...blocks, ...use])),
            ...between.flatMap(blocks => [...blocks, ...use])
        ], {warp: true}),
        [flag(), setVariable('depth', 1), call('work %s %s', number, text), call('work %s %s', 2, 'abc'), setVariable('done', 1)],
        [flag(), block('control_forever', {SUBSTACK: [call('change')]})],
        [block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: 'change'}), call('change')]
    ]
}]);

for (const [name, use] of Object.entries({...USES, ...SMALL_USES})) {
    const json = makeProject(use, name in USES ? BETWEEN : SMALL_BETWEEN);
    for (const warpTimer of [false, true]) {
        for (const isStressed of [false, true]) {
            test(`${name}${warpTimer ? ' with warp timer' : ''}${isStressed ? ' with stress' : ''}`, async () => {
                const result = await compare(json, {
                    frames: 60,
                    // That one pauses in more loops.
                    passes: name === 'searching long lists' && warpTimer ? 1000 : 25,
                    maximumListLength: 1e5,
                    warpTimer,
                    // Pause after each iteration
                    stuckBudget: 1,
                    prepareStore: store => {
                        store.stuckBudget = 1;
                        if (!isStressed) return;
                        store.loopBudget = 1;
                        store.maxWrongGuesses = 1;
                        store.restartAlways = true;
                        store.shouldCollect = () => store.stringsMade > 0;
                    },
                    mustUseWasm: true
                });
                assert.strictEqual(result.difference, null);
                assert.strictEqual(result.js.compileErrors, 0);
                const stage = result.wasm.states[result.wasm.states.length - 2].targets[0];
                assert.strictEqual(stage['variable done'], 1);
            });
        }
    }
}
