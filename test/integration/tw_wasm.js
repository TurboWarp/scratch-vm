const {test} = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
    block, variable, setVariable, changeVariable, argument, flag, call, define, returns, project, compare,
    addToList, run, stop
} = require('../fixtures/wasm-compare');

/**
 * @fileoverview Projects that have to do the same with the JavaScript and the WebAssembly backend of the compiler.
 */

/** Collect garbage and leave and enter functions again whenever possible. */
const stress = store => {
    store.loopBudget = 1;
    store.maxWrongGuesses = 1;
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
            const result = await compare(project(targets), {prepareStore, frames: 40, ...options});
            assert.strictEqual(result.difference, null);
            assert.strictEqual(result.js.compileErrors, 0);
            check(result.wasm.states[result.wasm.states.length - 2], result.wasm);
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

same('branches of extension blocks', [{variables: {steps: 0, i: 0, a: 0}, lists: {log: []}}, {
    scripts: [slow, [
        flag(),
        block('test_ifBlock', {A: 'true', SUBSTACK: [addToList('log', 'yes')], SUBSTACK2: [addToList('log', 'no')]}),
        block('test_ifBlock', {
            A: call('slow %s', 'false'),
            SUBSTACK: [addToList('log', 'yes')],
            SUBSTACK2: [setVariable('a', 5), block('control_wait', {DURATION: 0}), addToList('log', variable('a'))]
        }),
        block('test_repeatBlock', {
            N: 3,
            SUBSTACK: [
                changeVariable('i', 1),
                block('test_repeatBlock', {N: 2, SUBSTACK: [addToList('log', variable('i'))]}),
                block('test_ifBlock', {A: 'false'})
            ]
        }),
        block('control_repeat', {TIMES: 3, SUBSTACK: [
            changeVariable('i', 1),
            block('test_ifBlock', {A: 'true', SUBSTACK: [
                addToList('log', variable('i')), block('test_yields', {N: 2}), addToList('log', variable('a'))
            ]})
        ]})
    ]]
}], state => {
    assert.deepStrictEqual(state.targets[0]['list log'], ['yes', 5, 1, 1, 2, 2, 3, 3, 4, 5, 5, 5, 6, 5]);
});

test('an extension block with a promise at the end of a branch at the end of a loop', async () => {
    // JavaScript would run the extension block again instead of continuing with the outer loop.
    const {states} = await run(project([{variables: {i: 0}, lists: {log: []}}, {
        scripts: [[
            flag(),
            block('control_repeat', {TIMES: 3, SUBSTACK: [
                changeVariable('i', 1),
                block('test_ifBlock', {A: 'true', SUBSTACK: [
                    addToList('log', variable('i')), block('test_promiseCommand', {FRAMES: 1})
                ]})
            ]})
        ]]
    }]), true);
    assert.deepStrictEqual(states[states.length - 2].targets[0]['list log'], [1, 2, 3]);
});

same('calculating with positions that are NaN', [{variables: {far: 'Infinity', a: '', b: '', c: ''}}, {
    scripts: [[
        flag(),
        block('motion_movesteps', {STEPS: variable('far')}),
        block('motion_movesteps', {STEPS: block('operator_subtract', {NUM1: 0, NUM2: variable('far')})}),
        // 0 / 0 is impossible here, but dividing can still result in NaN, which is 0 as a number.
        setVariable('a', block('operator_add', {
            NUM1: block('operator_divide', {
                NUM1: block('operator_subtract', {NUM1: 100, NUM2: 90}), NUM2: block('motion_yposition')
            }),
            NUM2: 1
        })),
        setVariable('b', block('operator_add', {NUM1: block('motion_yposition'), NUM2: 1})),
        setVariable('c', block('operator_add', {
            NUM1: block('operator_divide', {
                NUM1: block('operator_subtract', {NUM1: 100, NUM2: 90}), NUM2: variable('b')
            }),
            NUM2: 1
        })),
        block('motion_setx', {X: variable('a')})
    ]]
}], state => {
    assert.strictEqual(state.targets[0]['variable a'], 1);
    assert.strictEqual(state.targets[0]['variable c'], 1);
});

same('booleans in variables as numbers', [{
    variables: {a: 0, b: 0, x: 1, i: 0}, lists: {list: ['p', 'q', 'r'], log: []}
}, {
    scripts: [define('add %s %s', ['p', 'q'], [
        addToList('log', block('data_itemoflist', {
            INDEX: block('operator_add', {NUM1: argument('p'), NUM2: 2})
        }, {LIST: 'list'})),
        addToList('log', block('operator_add', {NUM1: argument('p'), NUM2: argument('q')}))
    ], {warp: true}), define('work', [], [
        call('add %s %s', block('operator_gt', {OPERAND1: variable('x'), OPERAND2: 0}), variable('x')),
        block('control_repeat', {TIMES: 2, SUBSTACK: [
            changeVariable('i', 1),
            setVariable('a', block('operator_gt', {OPERAND1: variable('i'), OPERAND2: 0})),
            addToList('log', block('data_itemoflist', {
                INDEX: block('operator_add', {NUM1: variable('a'), NUM2: 1})
            }, {LIST: 'list'})),
            addToList('log', block('data_itemoflist', {INDEX: variable('a')}, {LIST: 'list'})),
            setVariable('b', block('operator_multiply', {
                NUM1: block('operator_subtract', {NUM1: variable('x'), NUM2: variable('a')}), NUM2: 5
            })),
            addToList('log', variable('b')),
            changeVariable('x', variable('a'))
        ]})
    ], {warp: true}), [flag(), call('work')]]
}], state => {
    assert.deepStrictEqual(state.targets[0]['list log'], ['r', 2, 'q', 'p', 0, 'q', 'p', 5]);
});

same('letters as numbers', [{
    variables: {text: '7 a\u0663-0\u00b2\ud83d\ude00e9', i: 0, sum: 0}, lists: {list: ['p', 'q', 'r'], log: []}
}, {
    scripts: [define('work', [], [
        block('control_repeat', {TIMES: 13, SUBSTACK: [
            changeVariable('i', 1),
            addToList('log', block('operator_multiply', {
                NUM1: block('operator_letter_of', {LETTER: variable('i'), STRING: variable('text')}), NUM2: 1.5
            })),
            changeVariable('sum', block('operator_letter_of', {LETTER: variable('i'), STRING: variable('text')})),
            addToList('log', block('data_itemoflist', {
                INDEX: block('operator_subtract', {
                    NUM1: block('operator_letter_of', {LETTER: variable('i'), STRING: variable('text')}), NUM2: 5
                })
            }, {LIST: 'list'}))
        ]})
    ], {warp: true}), [flag(), call('work')]]
}], state => {
    assert.strictEqual(state.targets[0]['variable sum'], 16);
});

test('text of small numbers becomes a number when it is stored', async () => {
    const {states} = await run(project([{variables: {b: '', text: 'x7y'}, lists: {list: []}}, {
        scripts: [define('copy', [], [
            addToList('list', block('operator_letter_of', {LETTER: 2, STRING: variable('text')})),
            setVariable('b', block('data_itemoflist', {INDEX: 1}, {LIST: 'list'}))
        ], {warp: true}), [flag(), call('copy')]]
    }]), true);
    const {targets} = states[states.length - 2];
    assert.equal(targets[0]['variable b'], '7');
});

const count = define('count', [], [changeVariable('calls', 1), returns(variable('calls'))]);

same('inputs of blocks for effects that do not exist are not evaluated', [{variables: {calls: 0}}, {
    scripts: [count, [
        flag(),
        block('looks_seteffectto', {VALUE: call('count')}, {EFFECT: 'NOTHING'}),
        block('looks_changeeffectby', {CHANGE: call('count')}, {EFFECT: 'NOTHING'}),
        block('looks_changeeffectby', {CHANGE: call('count')}, {EFFECT: 'GHOST'})
    ]]
}], state => {
    assert.strictEqual(state.targets[0]['variable calls'], 1);
    assert.strictEqual(state.targets[1]['effect ghost'], 1);
});

same('the time of wait blocks starts before the number of seconds is evaluated', [{variables: {steps: 0}}, {
    scripts: [slow, [
        flag(), block('control_wait', {DURATION: call('slow %s', 0.15)}), block('test_command', {A: 'done'})
    ]]
}], state => assert.strictEqual(state.log.length, 1));

test('waiting in the input of a wait block', async () => {
    // JavaScript throws an error because both use the same timer.
    const {states} = await run(project([{variables: {calls: 0}}, {
        scripts: [
            define('wait', [], [block('control_wait', {DURATION: 0.1}), returns(0.1)]),
            [flag(), block('control_wait', {DURATION: call('wait')}), block('test_command', {A: 'done'})]
        ]
    }]), true);
    assert.deepStrictEqual(states[states.length - 2].log, [['command', 'done', void 0]]);
    assert.strictEqual(states[3].log.length, 0);
});

same('errors in extensions', [{variables: {i: 0, j: 0}}, {
    scripts: [[
        flag(),
        changeVariable('i', 1),
        block('control_repeat', {TIMES: 3, SUBSTACK: [
            changeVariable('i', 1),
            block('test_throws', {A: block('operator_equals', {OPERAND1: variable('i'), OPERAND2: 3})}),
            block('test_command', {A: variable('i')})
        ]})
    ], [
        flag(), block('control_repeat', {TIMES: 3, SUBSTACK: [changeVariable('j', 1)]})
    ]]
}], state => {
    assert.strictEqual(state.targets[0]['variable i'], 3);
    assert.deepStrictEqual(state.log, [['command', 2, void 0], ['error', 'from extension']]);
});

test('endless recursion', async () => {
    // Stops with an error in every frame in both. How deep it gets is different.
    const json = project([{variables: {i: 0}}, {
        scripts: [
            define('recurse %s', ['n'], [
                changeVariable('i', 1),
                block('control_repeat', {TIMES: 2, SUBSTACK: [
                    call('recurse %s', block('operator_add', {NUM1: argument('n'), NUM2: 1}))
                ]})
            ], {warp: true}),
            [flag(), call('recurse %s', 0)]
        ]
    }]);
    for (const useWasm of [false, true]) {
        const {states} = await run(json, useWasm, {frames: 3});
        assert.deepStrictEqual(
            states[3].log,
            new Array(3).fill(['error', 'Maximum call stack size exceeded']),
            useWasm ? 'WebAssembly' : 'JavaScript'
        );
        assert.ok(states[3].targets[0]['variable i'] > 3000);
        assert.strictEqual(states[3].threads.length, 1);
    }
});

same('values that Scratch does not know', [{variables: {}, lists: {l: []}}, {
    scripts: [[
        flag(),
        ...['undefined', 'null', 'object', 'array', 'empty', 'nan', 'zero', 'true'].flatMap(kind => {
            const value = () => block('test_reportRaw', {KIND: kind});
            // Searching for arrays doesn't find equal arrays in JavaScript.
            const find = kind === 'array' ? 1 : value();
            return [
                addToList('l', value()),
                addToList('l', block('operator_join', {STRING1: value(), STRING2: '!'})),
                addToList('l', block('operator_add', {NUM1: value(), NUM2: 0.5})),
                addToList('l', block('operator_equals', {OPERAND1: value(), OPERAND2: value()})),
                addToList('l', block('operator_lt', {OPERAND1: value(), OPERAND2: 'n'})),
                addToList('l', block('operator_gt', {OPERAND1: value(), OPERAND2: 0})),
                addToList('l', block('operator_not', {OPERAND: value()})),
                addToList('l', block('data_itemoflist', {INDEX: value()}, {LIST: 'l'})),
                addToList('l', block('data_itemnumoflist', {ITEM: find}, {LIST: 'l'}))
            ];
        })
    ]]
}], state => assert.strictEqual(state.targets[0]['list l'].length, 72), {frames: 5});

same('order of inputs in hats that use custom blocks', [{variables: {calls: 0, a: 1}}, {
    scripts: [count, [
        block('test_whenEdge', {A: block('operator_equals', {
            OPERAND1: block('operator_join', {STRING1: variable('a'), STRING2: call('count')}),
            OPERAND2: '15'
        })}),
        block('test_command', {A: 'started'})
    ], [
        flag(), block('control_repeat', {TIMES: 9, SUBSTACK: [
            setVariable('a', 2), block('control_wait', {DURATION: 0}), setVariable('a', 1)
        ]})
    ]]
}], () => {});

const move = define('move %s', ['pauses'], [
    block('motion_gotoxy', {X: 50, Y: 60}),
    block('looks_setsizeto', {SIZE: 70}),
    block('control_if', {
        CONDITION: block('operator_equals', {OPERAND1: argument('pauses'), OPERAND2: 1}),
        SUBSTACK: [block('control_wait', {DURATION: 0})]
    }),
    returns(1)
]);

for (const pauses of [0, 1]) {
    const report = () => block('test_command', {
        A: block('operator_join', {STRING1: block('motion_xposition'), STRING2: block('motion_yposition')}),
        B: block('looks_size')
    });
    same(`inputs that move the sprite and ${pauses ? 'pause' : 'do not pause'}`, [{}, {
        scripts: [move, [
            flag(),
            block('motion_changexby', {DX: call('move %s', pauses)}), report(),
            block('motion_changeyby', {DY: call('move %s', pauses)}), report(),
            block('motion_setx', {X: call('move %s', pauses)}), report(),
            block('motion_sety', {Y: call('move %s', pauses)}), report(),
            block('looks_changesizeby', {CHANGE: call('move %s', pauses)}), report()
        ]]
    }], state => assert.strictEqual(state.log.length, 5));
}

test('scripts with thousands of blocks that pause', async () => {
    const {states, compileErrors} = await run(project([{variables: {i: 0}}, {
        scripts: [[flag(), ...new Array(6000).fill([
            changeVariable('i', 1), block('control_wait', {DURATION: 0})
        ]).flat()]]
    }]), true, {frames: 5});
    assert.strictEqual(compileErrors, 0);
    assert.strictEqual(states[5].targets[0]['variable i'], 5);
});

same('returning a value outside of custom blocks', [{variables: {calls: 0}}, {
    scripts: [count, [flag(), returns(call('count'))]]
}], state => assert.strictEqual(state.targets[0]['variable calls'], 0), {frames: 3});

const sensingOf = (object, property) => block('sensing_of', {
    OBJECT: {...block('sensing_of_object_menu', {}, {OBJECT: object}), shadow: true}
}, {PROPERTY: property});

same('variables of other sprites', [{
    variables: {global: 1, result: ''},
    scripts: [[
        flag(),
        setVariable('global', 5),
        setVariable('result', sensingOf('_stage_', 'global')),
        setVariable('global', 6),
        block('test_command', {A: variable('result'), B: sensingOf('_stage_', 'global')}),
        block('test_command', {A: sensingOf('Sprite1', 'local'), B: sensingOf('Sprite1', 'nothing')}),
        block('test_command', {A: sensingOf('nobody', 'local')})
    ]]
}, {
    variables: {local: 'a'},
    scripts: [define('test', [], [
        setVariable('local', 'b'),
        block('test_command', {A: sensingOf('Sprite1', 'local'), B: sensingOf('_stage_', 'global')}),
        block('control_repeat', {TIMES: 3, SUBSTACK: [
            setVariable('local', block('operator_join', {STRING1: sensingOf('Sprite1', 'local'), STRING2: 'c'})),
            setVariable('global', block('operator_add', {NUM1: sensingOf('_stage_', 'global'), NUM2: 1}))
        ]}),
        block('test_command', {A: sensingOf('Sprite1', 'local'), B: sensingOf('_stage_', 'global')})
    ], {warp: true}), [
        flag(),
        call('test'),
        block('control_create_clone_of', {
            CLONE_OPTION: {...block('control_create_clone_of_menu', {}, {CLONE_OPTION: '_myself_'}), shadow: true}
        })
    ], [
        block('control_start_as_clone'), setVariable('local', 'clone'), call('test')
    ]]
}], state => assert.strictEqual(state.log.length, 7), {frames: 4});

same('temporary variables of custom blocks that are written into the script', [{
    variables: {a: 'text', calls: 0}, lists: {l: ['x', 'y', 'z']}
}, {
    scripts: [define('complex %s', ['n'], [
        // Uses temporary variables of all types
        setVariable('calls', block('operator_add', {
            NUM1: block('operator_multiply', {NUM1: variable('calls'), NUM2: argument('n')}), NUM2: variable('a')
        })),
        block('data_replaceitemoflist', {
            INDEX: block('operator_join', {STRING1: '', STRING2: 2}), ITEM: argument('n')
        }, {LIST: 'l'}),
        block('control_if', {
            CONDITION: block('operator_lt', {OPERAND1: argument('n'), OPERAND2: variable('a')}),
            SUBSTACK: [changeVariable('calls', argument('n'))]
        }),
        returns(argument('n'))
    ], {warp: true}), [
        flag(),
        block('test_command', {
            A: block('operator_equals', {OPERAND1: variable('a'), OPERAND2: call('complex %s', 'text')}),
            B: block('operator_lt', {OPERAND1: variable('a'), OPERAND2: call('complex %s', 7)})
        }),
        block('data_replaceitemoflist', {
            INDEX: block('operator_join', {STRING1: '', STRING2: 1}), ITEM: call('complex %s', 8)
        }, {LIST: 'l'}),
        block('test_command', {A: variable('a'), B: call('complex %s', 9)}),
        block('data_insertatlist', {
            INDEX: block('operator_join', {STRING1: '', STRING2: 1}), ITEM: call('complex %s', 10)
        }, {LIST: 'l'}),
        block('motion_gotoxy', {X: variable('a'), Y: call('complex %s', 11)}),
        block('test_command', {A: call('complex %s', call('complex %s', 12)), B: call('complex %s', 13)})
    ]]
}], state => assert.deepStrictEqual(state.log.map(i => i.slice(1)), [[true, false], ['text', 9], [12, 13]]), {frames: 3});

same('custom blocks that set variables on the right side of "and" and "or"', [{variables: {a: 0, b: 0}}, {
    scripts: [define('set %s', ['value'], [
        changeVariable('a', 1), returns(argument('value'))
    ], {warp: true}), [
        flag(),
        ...['operator_and', 'operator_or'].flatMap(opcode => ['true', 'false'].flatMap(left => [
            changeVariable('b', 1),
            block('test_command', {
                A: block(opcode, {
                    OPERAND1: block('operator_equals', {OPERAND1: left, OPERAND2: 'true'}),
                    OPERAND2: block('operator_equals', {
                        OPERAND1: call('set %s', variable('b')), OPERAND2: variable('a')
                    })
                }),
                B: variable('a')
            })
        ]))
    ]]
}], state => {
    assert.deepStrictEqual(state.log.map(i => i.slice(1)), [[true, 1], [false, 1], [true, 1], [false, 2]]);
}, {frames: 3});

const whenReceived = name => block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: name});

for (const passes of [1, 2, 3, 5]) {
    same(`scripts that wait for waiting scripts, ${passes} times per frame`, [{variables: {i: 0}, broadcasts: ['one', 'two']}, {
        scripts: [
            [flag(), block('event_broadcastandwait', {BROADCAST_INPUT: 'one'}), changeVariable('i', 100)],
            [whenReceived('one'), block('event_broadcastandwait', {BROADCAST_INPUT: 'two'}), changeVariable('i', 10)],
            [whenReceived('two'), block('test_yields', {N: 3}), block('test_promiseCommand', {FRAMES: 2}),
                changeVariable('i', 1)],
            [flag(), block('control_wait_until', {
                CONDITION: block('operator_gt', {OPERAND1: variable('i'), OPERAND2: 10})
            }), block('test_command', {A: variable('i')})]
        ]
    }], state => {
        assert.strictEqual(state.log.length, 1);
        assert.strictEqual(state.targets[0]['variable i'], 111);
    }, {frames: 12, passes});
}

const listBlock = (opcode, inputs) => block(opcode, inputs, {LIST: 'list'});
const findInList = value => listBlock('data_itemnumoflist', {ITEM: value});

for (const [name, index, expected] of [
    ['item #', findInList('a'), ['b', 'c']],
    ['contains', block('operator_add', {NUM1: listBlock('data_listcontainsitem', {ITEM: 'a'}), NUM2: 0}), ['a', 'c']]
]) {
    same(`deleting items again and again with an index that depends on the list: ${name}`, [{
        lists: {list: ['a', 'b', 'a', 'c']}
    }, {
        scripts: [
            define('delete', [], [
                block('control_repeat', {TIMES: 2, SUBSTACK: [listBlock('data_deleteoflist', {INDEX: index})]})
            ], {warp: true}),
            [flag(), call('delete')]
        ]
    }], state => {
        assert.deepStrictEqual(state.targets[0]['list list'], expected);
    });
}

same('deleting an item after inserting one, with an index that depends on the list', [{
    lists: {list: ['a', 'b', 'a', 'c']}
}, {
    scripts: [[
        flag(),
        listBlock('data_insertatlist', {INDEX: 1, ITEM: 'z'}),
        listBlock('data_deleteoflist', {INDEX: findInList('a')})
    ]]
}], state => {
    assert.deepStrictEqual(state.targets[0]['list list'], ['z', 'b', 'a', 'c']);
});

same('random numbers in an index that does not exist are only calculated once', [{
    variables: {x: 0, y: 0},
    lists: {list: ['a']}
}, {
    scripts: [
        define('count', [], [block('control_repeat', {TIMES: 2000, SUBSTACK: [
            block('control_if', {
                CONDITION: block('operator_equals', {
                    OPERAND1: listBlock('data_itemoflist', {INDEX: block('operator_add', {
                        NUM1: variable('y'),
                        NUM2: block('operator_equals', {
                            OPERAND1: block('operator_random', {FROM: 1, TO: 2}),
                            OPERAND2: 1
                        })
                    })}),
                    OPERAND2: 'a'
                }),
                SUBSTACK: [changeVariable('x', 1)]
            })
        ]})], {warp: true}),
        [flag(), call('count')]
    ]
}], state => {
    const x = state.targets[0]['variable x'];
    assert.ok(x > 800 && x < 1200, `${x}`);
});

// Frame 1: right after the script has started
for (const frame of [1, 10]) test(`addons can move the start of "wait" in frame ${frame}`, async () => {
    const results = [];
    const targets = [{variables: {done: 0}}, {
        scripts: [[flag(), block('control_wait', {DURATION: 1}), setVariable('done', 1)]]
    }];
    for (const useWasm of [false, true]) {
        const done = [];
        // Done by the test's clock
        await run(project(targets), useWasm, {
            frames: 80,
            beforeFrame: (vm, i) => {
                const [thread] = vm.runtime.threads;
                if (i === frame) {
                    assert.strictEqual(typeof thread.timer.startTime, 'number');
                    thread.timer.startTime += 500;
                }
                done.push(vm.runtime.getTargetForStage().variables.done.value);
            }
        });
        results.push(done.indexOf(1));
    }
    assert.ok(results[0] > 30);
    assert.strictEqual(results[1], results[0]);
});

// Numbers and their text are different if that text is the name of a costume.
for (const names of [['a', '10', 'b', '2.5'], ['a', 'b', 'c', 'd']]) {
    same(`text of numbers that are names: ${names.join()}`, [{
        variables: {x: 0, big: 0, sum: 0}
    }, {
        costumes: names,
        variables: {text: '10', other: '2.5'},
        lists: {list: ['10', '2.5'], used: []},
        scripts: [[
            flag(),
            setVariable('x', block('operator_join', {STRING1: '1', STRING2: '0'})),
            block('control_repeat', {TIMES: 3, SUBSTACK: [
                changeVariable('sum', block('operator_add', {NUM1: variable('x'), NUM2: variable('text')})),
                setVariable('big', variable('x')),
                block('looks_switchcostumeto', {COSTUME: variable('big')}),
                addToList('used', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
                block('looks_switchcostumeto', {COSTUME: variable('text')}),
                addToList('used', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
                block('looks_switchcostumeto', {COSTUME: listBlock('data_itemoflist', {INDEX: 2})}),
                addToList('used', block('looks_costumenumbername', {}, {NUMBER_NAME: 'number'})),
                block('looks_switchcostumeto', {COSTUME: 1})
            ]})
        ]]
    }], state => {
        assert.strictEqual(state.targets[0]['variable sum'], 60);
        const used = state.targets[1]['list used'];
        // Without a name, the number is used: costume 10 is the same as costume 2, and 2.5 is rounded.
        const expected = names.includes('10') ? [2, 2, 4] : [2, 2, 3];
        assert.deepStrictEqual(used.map(Number), [...expected, ...expected, ...expected]);
    });
}

same('setting a variable to itself keeps text', [{variables: {x: 5, y: 5, z: 5}}, {scripts: [[
    flag(),
    setVariable('x', ''),
    setVariable('x', variable('x')),
    setVariable('y', 'abc'),
    setVariable('y', variable('y')),
    setVariable('z', '12'),
    setVariable('z', variable('z')),
    changeVariable('z', 1)
]]}], ({targets}) => {
    assert.strictEqual(targets[0]['variable x'], '');
    assert.strictEqual(targets[0]['variable y'], 'abc');
    assert.strictEqual(targets[0]['variable z'], 13);
});

// Names are found with a hash of their characters, which reads several of them at once.
{
    const names = [];
    for (let length = 1; length <= 19; length++) {
        // Different at the start, in the middle, or at the end
        for (const at of new Set([0, length >> 1, length - 1])) {
            names.push(`${'n'.repeat(at)}${at}x${'n'.repeat(length - at)}`.slice(0, length + 1));
        }
    }
    const unique = Array.from(new Set(names));
    const searched = [...unique, 'n', 'missing', 'nnnnnnnn', '', `${unique[5]} `];
    same('costumes with names of all lengths', [{variables: {i: 0, name: ''}}, {
        costumes: unique,
        lists: {names: searched, used: []},
        scripts: [[flag(), call('test')], define('test', [], [
            block('control_repeat', {TIMES: searched.length * 2, SUBSTACK: [
                changeVariable('i', 1),
                setVariable('name', block('data_itemoflist', {
                    INDEX: block('operator_add', {
                        NUM1: block('operator_mod', {NUM1: variable('i'), NUM2: searched.length}), NUM2: 1
                    })
                }, {LIST: 'names'})),
                block('looks_switchcostumeto', {COSTUME: variable('name')}),
                addToList('used', block('looks_costumenumbername', {}, {NUMBER_NAME: 'name'})),
                // The same characters, but new text
                block('looks_switchcostumeto', {COSTUME: 1}),
                block('looks_switchcostumeto', {COSTUME: block('operator_join', {STRING1: '', STRING2: variable('name')})}),
                addToList('used', block('looks_costumenumbername', {}, {NUMBER_NAME: 'name'}))
            ]})
        ], {warp: true})]
    }], state => {
        const used = state.targets[1]['list used'];
        for (let i = 0; i < searched.length; i++) {
            const name = searched[(i + 1) % searched.length];
            if (unique.includes(name)) assert.deepStrictEqual(used.slice(i * 2, (i * 2) + 2).map(String), [name, name]);
        }
    });
}

same('a letter whose position changes while the text is calculated', [{variables: {steps: 0, position: 0}}, {
    scripts: [
        define('text', [], [
            setVariable('position', '2.0'),
            block('control_repeat', {TIMES: 2, SUBSTACK: [changeVariable('steps', 1)]}),
            returns('abc')
        ]),
        [
            flag(),
            changeVariable('position', 1),
            block('test_command', {A: block('operator_letter_of', {LETTER: variable('position'), STRING: call('text')})})
        ]
    ]
}], state => {
    assert.strictEqual(state.log[0][1], 'b');
});

// The frame ends when all scripts that ran in a pass stopped, even if one of them restarted others. The scripts after
// the one that did that must not count twice. Found by a fuzzer.
test('waiting for scripts that restart each other', async () => {
    const json = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/wasm-restart.json'), 'utf8'));
    const {difference} = await compare(json, {
        passes: 5,
        beforeFrame: (vm, i) => {
            if (i === 3) vm.runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: 'm0'});
        }
    });
    assert.strictEqual(difference, null);
});

// Scripts that start in the same frame run together, see Scheduler.runBatch().
same('scripts that stop themselves or others right after they started', [{variables: {a: 0, b: 0}}, {
    scripts: [
        [flag(), changeVariable('a', 1), block('test_stopThread'), changeVariable('b', 1)],
        [flag(), changeVariable('a', 1), block('test_stopThread'), block('test_yields', {N: 1}), changeVariable('b', 1)],
        [flag(), changeVariable('a', 1)],
        [flag(), changeVariable('a', 1), block('control_wait', {DURATION: 0}), changeVariable('b', 100)],
        [flag(), changeVariable('a', 1), stop('other scripts in sprite'), changeVariable('a', 1)],
        [flag(), changeVariable('b', 1)]
    ]
}], state => {
    assert.strictEqual(state.targets[0]['variable a'], 6);
    assert.strictEqual(state.targets[0]['variable b'], 0);
});

// "continue" in JavaScript used to run the extension's block again instead of the loop that it is in. Found by a fuzzer.
for (const [name, options] of [['', {}], [' with warp timer', {warpTimer: true}]]) {
    same(`a promise at the end of a branch of an extension block at the end of a loop${name}`, [{
        variables: {i: 0, j: 0},
        lists: {log: []}
    }, {
        scripts: [[
            flag(),
            block('control_repeat', {TIMES: 5, SUBSTACK: [
                changeVariable('i', 1),
                block('test_ifBlock', {A: 'true', SUBSTACK: [
                    addToList('log', variable('i')),
                    block('test_promiseCommand', {FRAMES: 1})
                ]})
            ]}),
            block('control_repeat', {TIMES: 2, SUBSTACK: [
                changeVariable('j', 1),
                block('test_repeatBlock', {N: 2, SUBSTACK: [
                    addToList('log', variable('j')),
                    block('test_promiseCommand', {FRAMES: 1})
                ]})
            ]}),
            addToList('log', 'end')
        ]]
    }], state => {
        assert.deepStrictEqual(state.targets[0]['list log'], [1, 2, 3, 4, 5, 1, 1, 2, 2, 'end']);
    }, options);
}

/** Blocks for adding text to variables, where WebAssembly makes the string longer in place if nothing else uses it */
const join = (a, b) => block('operator_join', {STRING1: a, STRING2: b});
const append = (name, value) => setVariable(name, join(variable(name), value));
const nothing = Array.from({length: 70}, () => changeVariable('steps', 0));
const inWarp = (name, start, body, check) => same(name, [{
    variables: {steps: 0, i: 0, x: '', y: '', z: ''}, lists: {log: []}
}, {
    // Custom blocks with many blocks are not written into the ones that use them, unless there is only one of those.
    scripts: [
        define('keep', [], [...nothing, setVariable('y', variable('x'))], {warp: true}),
        define('add', [], [...nothing, append('x', '+')], {warp: true}),
        define('get', [], [append('x', '!'), returns(variable('x'))], {warp: true}),
        define('main', [], [call('keep'), call('add'), setVariable('x', start), block('control_repeat', {TIMES: 4, SUBSTACK: body})], {warp: true}),
        [flag(), call('main')]
    ]
}], check);
const log = state => state.targets[0]['list log'];

inWarp('text that is added to after another custom block used it', '', [
    call('keep'), append('x', 'ab'), append('x', 'c'), addToList('log', variable('y'))
], state => {
    assert.deepStrictEqual(log(state), ['', 'abc', 'abcabc', 'abcabcabc']);
});

inWarp('text that is added to after it was put into a list', '', [
    append('x', 'ab'), append('x', 'c'), addToList('log', variable('x')), append('x', 'd')
], state => {
    assert.deepStrictEqual(log(state), ['abc', 'abcdabc', 'abcdabcdabc', 'abcdabcdabcdabc']);
});

inWarp('text that is used as a number and then added to', '', [
    append('x', '1'), append('x', '2'),
    addToList('log', block('operator_add', {NUM1: variable('x'), NUM2: 1})),
    append('x', 3),
    addToList('log', block('operator_gt', {OPERAND1: variable('x'), OPERAND2: 100})),
    addToList('log', block('operator_add', {NUM1: variable('x'), NUM2: 0}))
], state => {
    assert.deepStrictEqual(log(state).slice(0, 6), [13, true, 123, 12313, true, 123123]);
});

for (const [length, start] of [['short', 'ab'], ['long', 'ab'.repeat(300)]]) {
    inWarp(`${length} text that something else is also made from`, start, [
        append('x', 'c'), append('x', 'd'),
        setVariable('y', join(variable('x'), 'q')), setVariable('z', join(variable('x'), 'rst')),
        append('x', 'e'), append('x', join(variable('x'), 'f')), append('y', 'g'),
        setVariable('x', block('operator_letter_of', {LETTER: 3, STRING: variable('x')})),
        addToList('log', variable('y')), addToList('log', variable('z')), setVariable('x', join(start, variable('i'))),
        changeVariable('i', 1)
    ], state => {
        const items = log(state);
        assert.strictEqual(items[0], `${start}cdqg`);
        assert.strictEqual(items[1], `${start}cdrst`);
    });
}

inWarp('text that JavaScript already has', '', [
    append('x', '\u0130'), append('x', 'b'),
    // Only JavaScript can convert this to lower case.
    addToList('log', block('operator_contains', {STRING1: variable('x'), STRING2: '\u0130'})),
    append('x', 'c'), append('x', 'd')
], state => {
    assert.strictEqual(state.targets[0]['variable x'], '\u0130bcd'.repeat(4));
});

inWarp('inputs that change the variable they are added to', '', [
    append('x', 'ab'), append('x', 'c'),
    append('x', call('get')), append('x', 'd'),
    addToList('log', block('operator_letter_of', {
        LETTER: block('operator_length', {STRING: call('get')}), STRING: variable('x')
    })),
    call('add'), addToList('log', variable('x'))
], state => {
    assert.strictEqual(log(state)[1], 'abcabc!d!+');
});

inWarp('numbers and booleans that are added to text', '', [
    append('x', '='), append('x', 0.1), append('x', block('operator_divide', {NUM1: -1, NUM2: 0})),
    append('x', block('operator_multiply', {NUM1: -1, NUM2: 0})), append('x', 1e21), append('x', 7),
    append('x', block('operator_gt', {OPERAND1: 2, OPERAND2: 1})),
    append('x', block('operator_letter_of', {LETTER: 100, STRING: 'abc'})),
    append('x', block('operator_letter_of', {LETTER: 1, STRING: '\u65e5'}))
], state => {
    assert.strictEqual(state.targets[0]['variable x'], '=0.1-Infinity01e+217true\u65e5'.repeat(4));
});

/** WebAssembly remembers where things are in lists. See LIST_SEARCHES in layout.js */
const words = Array.from({length: 20}, (_, i) => `word${i}`);
const find = value => block('data_itemnumoflist', {ITEM: value}, {LIST: 'words'});
const searching = (name, blocks, expected) => same(name, [{
    variables: {steps: 0, i: 0, x: '', y: '', z: ''}, lists: {log: [], words}
}, {
    scripts: [define('main', [], blocks, {warp: true}), [
        flag(), block('control_repeat', {TIMES: 3, SUBSTACK: [call('main'), changeVariable('i', 1)]})
    ]]
}], state => {
    assert.deepStrictEqual(log(state), expected);
});

searching('text that is added to after searching for it', [
    setVariable('x', ''), append('x', 'wor'), append('x', 'd'), append('x', 1),
    addToList('log', find(variable('x'))), append('x', 2), addToList('log', find(variable('x')))
], [2, 13, 2, 13, 2, 13]);

searching('text with the same handle as garbage that was searched for', [
    addToList('log', find(join('wor', join('d', block('operator_add', {NUM1: variable('i'), NUM2: 3})))))
], [4, 5, 6]);

// More than what fits into the table, so different text gets the same place there.
searching('searching for a lot of different text', [
    setVariable('y', 0), setVariable('steps', 0),
    block('control_repeat', {TIMES: 1500, SUBSTACK: [
        changeVariable('steps', 1),
        changeVariable('y', block('operator_multiply', {
            NUM1: find(join('wo', join('rd', variable('steps')))), NUM2: variable('steps')
        }))
    ]}),
    addToList('log', variable('y'))
], Array.from({length: 3}, () => words.reduce((sum, _, i) => sum + (i * (i + 1)), 0)));

searching('searching in lists that change', [
    setVariable('z', 'word19'),
    addToList('log', find(variable('z'))), addToList('words', 'new'), addToList('log', find('new')),
    block('data_replaceitemoflist', {INDEX: 5, ITEM: 'WORD19'}, {LIST: 'words'}),
    addToList('log', find(variable('z'))), addToList('log', find('later')), addToList('words', 'Later'),
    addToList('log', find('later')), block('data_deleteoflist', {INDEX: 'last'}, {LIST: 'words'}),
    addToList('log', find('later')),
    block('data_replaceitemoflist', {INDEX: 5, ITEM: 7}, {LIST: 'words'}),
    addToList('log', find(variable('z'))), addToList('log', find('7')), addToList('log', find(' 7.0'))
], Array.from({length: 3}, (_, i) => [20, 21, 5, 0, 22 + i, 0, 20, 5, 5]).flat());

searching('searching for numbers between a lot of equal text', [
    block('data_deletealloflist', {}, {LIST: 'words'}),
    block('control_repeat', {TIMES: 6, SUBSTACK: [addToList('words', 'x')]}),
    block('control_repeat', {TIMES: 6, SUBSTACK: [addToList('words', '')]}),
    addToList('log', find(3)), addToList('words', ' 3 '), addToList('words', ' 3 '), addToList('log', find(3)),
    addToList('log', find(0)), addToList('words', 'x'), addToList('words', '0x0'), addToList('log', find(0))
], Array.from({length: 3}, () => [0, 13, 0, 16]).flat());

const showVariable = name => block('data_showvariable', {}, {VARIABLE: name});
const hideVariable = name => block('data_hidevariable', {}, {VARIABLE: name});

same('showing and hiding a variable many times', [{variables: {x: 1, y: 2, i: 0, warp: 0}}, {
    scripts: [
        define('often', [], [
            block('control_repeat', {TIMES: 20, SUBSTACK: [
                hideVariable('x'),
                changeVariable('warp', 1),
                showVariable('y'),
                block('control_if', {
                    CONDITION: block('operator_equals', {
                        OPERAND1: block('operator_mod', {NUM1: variable('warp'), NUM2: 7}), OPERAND2: 0
                    }),
                    SUBSTACK: [showVariable('x'), showVariable('x')]
                })
            ]})
        ], {warp: true}),
        [flag(), block('control_forever', {SUBSTACK: [call('often'), changeVariable('i', 1)]})]
    ]
}], (state, {vm}) => {
    assert.strictEqual(state.targets[0]['variable i'], 40);
    assert.strictEqual(vm.runtime.monitorBlocks.getBlock('y').isMonitored, true);
    assert.deepStrictEqual(state.monitors, {y: 2});
}, {
    beforeFrame: (vm, i) => {
        const {monitorBlocks} = vm.runtime;
        for (const id of ['x', 'y']) {
            if (i === 0) {
                monitorBlocks.createBlock({
                    id, opcode: 'data_variable', inputs: {}, fields: {VARIABLE: {name: 'VARIABLE', id, value: id}},
                    next: null, topLevel: true, parent: null, shadow: false, x: 0, y: 0, isMonitored: false
                });
            } else if (i % 5 === 0) {
                // The user can click the checkbox at any time.
                monitorBlocks.changeBlock({id, element: 'checkbox', value: i % 10 === 0});
            }
        }
    }
});

const binary = (opcode, left, right) => block(opcode, {NUM1: left, NUM2: right});
for (const [a, b] of [[7, 2], ['7', '0'], ['', 'abc'], [0, 0], ['-0', 3], ['Infinity', 'Infinity'], [1e300, 1e-300]]) {
    same(`calculations that a loop repeats: ${JSON.stringify([a, b])}`, [{
        variables: {a, b, c: 5, d: 0, i: 0, sum: 0}, lists: {log: []}
    }, {
        scripts: [
            define('change', [], [
                block('control_repeat', {TIMES: 2, SUBSTACK: [changeVariable('c', 1)]})
            ], {warp: true}),
            define('add %s', ['x'], [
                changeVariable('sum', binary('operator_divide', argument('x'), variable('b'))),
                addToList('log', binary('operator_divide', variable('a'), variable('b')))
            ], {warp: true}),
            define('loops %s %s', ['x', 'y'], [
                block('control_repeat', {TIMES: 3, SUBSTACK: [
                    changeVariable('i', 1),
                    addToList('log', binary('operator_divide', variable('a'), variable('b'))),
                    addToList('log', binary('operator_mod', argument('x'), argument('y'))),
                    addToList('log', binary('operator_add', 1, block('operator_mathop', {
                        NUM: binary('operator_divide', argument('x'), variable('b'))
                    }, {OPERATOR: 'sqrt'}))),
                    // These change
                    addToList('log', binary('operator_divide', variable('a'), variable('i'))),
                    addToList('log', binary('operator_divide', variable('a'), variable('c'))),
                    call('change'),
                    addToList('log', binary('operator_divide', variable('a'), variable('c'))),
                    call('add %s', variable('i')),
                    setVariable('d', 0),
                    block('control_repeat', {TIMES: 3, SUBSTACK: [
                        changeVariable('d', binary('operator_divide', variable('i'), argument('y'))),
                        changeVariable('d', binary('operator_mod', variable('a'), 3)),
                        addToList('log', variable('d'))
                    ]})
                ]}),
                setVariable('b', binary('operator_divide', variable('a'), variable('b'))),
                addToList('log', binary('operator_divide', variable('a'), variable('b')))
            ], {warp: true}),
            [flag(), block('control_repeat', {TIMES: 3, SUBSTACK: [
                call('loops %s %s', variable('a'), variable('b')), call('loops %s %s', 5, 1.5)
            ]})]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['variable i'], 18);
        assert.strictEqual(state.targets[0]['list log'].length, 6 * ((3 * 10) + 1));
    });
}

same('guesses about whole numbers that are always wrong', [{
    variables: {i: 0, sum: 0, runs: 0, wasm: 0}, lists: {list: [1, 2, 3, 4, 5]}
}, {
    scripts: [
        define('sum from %s', ['from'], [
            setVariable('i', argument('from')),
            block('control_repeat', {TIMES: 4, SUBSTACK: [
                changeVariable('sum', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'})),
                changeVariable('sum', block('data_itemoflist', {INDEX: argument('from')}, {LIST: 'list'})),
                changeVariable('i', 1)
            ]})
        ], {warp: true}),
        [flag(), block('control_repeat', {TIMES: 5, SUBSTACK: [
            block('control_repeat', {TIMES: 60, SUBSTACK: [
                // Fractions, negative numbers, whole numbers, and text
                call('sum from %s', 1.5),
                call('sum from %s', -3),
                call('sum from %s', variable('runs')),
                call('sum from %s', 'last'),
                changeVariable('runs', 1)
            ]})
        ]})]
    ]
}], (state, {vm}) => {
    assert.strictEqual(state.targets[0]['variable runs'], 300);
    const {wrongGuesses} = vm.runtime.wasmStore;
    assert.ok([...wrongGuesses.values()].some(i => i.size > 0));
}, {frames: 330});

inWarp('looking for characters that are written in the script', '', [
    ...['', ' ', '1', 1, 0, -10.5, 'abc1', '1abcdefgh', 'abcdefg1', 'abcdefgh1', 'abc defghi(', '\0', '\u0131\u0130', '\u2031', 'k\u212a[k', `${'0'.repeat(3000)}1`]
        .flatMap(text => [setVariable('x', text), ...[...'10 (-.[k\0'].flatMap(character => [
            addToList('log', block('operator_contains', {STRING1: text, STRING2: character})),
            addToList('log', block('operator_contains', {STRING1: variable('x'), STRING2: character}))
        ])]),
    append('x', variable('i')),
    addToList('log', block('operator_contains', {STRING1: variable('x'), STRING2: 1})),
    changeVariable('i', 1)
], state => {
    const items = log(state);
    assert.strictEqual(items.length, 4 * ((16 * 2 * 9) + 1));
    assert.strictEqual(items.slice(0, 18).some(i => `${i}` === 'true'), false);
});

{
    const places = ['Sprite1', 'Sprite2', '12', '_mouse_', '_random_', '_stage_', 'Stage', 'missing', '', variable('place')];
    const note = value => addToList('log', value);
    const reports = () => [
        note(block('motion_xposition')), note(block('motion_yposition')), note(block('motion_direction')),
        ...places.map(DISTANCETOMENU => note(block('sensing_distanceto', {DISTANCETOMENU})))
    ];
    const moves = () => places.flatMap(place => [
        block('motion_goto', {TO: place}), ...reports(),
        block('motion_changexby', {DX: 0.1}), block('motion_pointtowards', {TOWARDS: place}), ...reports(),
        block('motion_movesteps', {STEPS: 7})
    ]);
    same('blocks with the position of another sprite', [{
        variables: {place: 'Sprite1', i: 0}, lists: {log: []},
        scripts: [[flag(), block('control_forever', {SUBSTACK: places.map(DISTANCETOMENU => (
            note(block('sensing_distanceto', {DISTANCETOMENU}))
        )).concat(block('motion_goto', {TO: 'Sprite1'}), block('motion_pointtowards', {TOWARDS: '_mouse_'}))})]]
    }, {
        name: 'Sprite1',
        scripts: [[flag(), block('control_forever', {SUBSTACK: [
            changeVariable('i', 1), block('motion_turnright', {DEGREES: 33}), block('motion_movesteps', {STEPS: variable('i')}),
            setVariable('place', block('operator_letter_of', {STRING: '12', LETTER: variable('i')})),
            setVariable('place', join('Sprite', variable('place')))
        ]})]]
    }, {
        name: 'Sprite2',
        scripts: [
            define('all', [], moves(), {warp: true}),
            [
                flag(), block('control_create_clone_of', {CLONE_OPTION: '_myself_'}),
                block('control_forever', {SUBSTACK: [call('all'), ...moves()]})
            ],
            [block('control_start_as_clone'), block('control_forever', {SUBSTACK: moves()})]
        ]
    }, {name: '12', scripts: [[flag(), block('motion_goto', {TO: '_mouse_'})]]}], state => {
        assert(state.targets[0]['list log'].length > 1000);
    }, {
        frames: 12,
        mustUseWasm: true,
        beforeFrame: (vm, frame) => vm.postIOData('mouse', {
            x: (frame * 31.7) % 480, y: (frame * 17.3) % 360, canvasWidth: 480, canvasHeight: 360
        })
    });
}

{
    const glide = (SECS, X, Y) => block('motion_glidesecstoxy', {SECS, X, Y});
    const glideTo = (SECS, TO) => block('motion_glideto', {SECS, TO});
    const x = block('motion_xposition');
    const y = block('motion_yposition');
    const note = value => addToList('log', value);
    // The input pauses before the glide starts
    const later = define('later %s', ['value'], [
        block('control_wait', {DURATION: 0.05}), changeVariable('calls', 1), returns(argument('value'))
    ]);
    const targets = [{
        variables: {calls: 0, i: 0, text: '0.1'}, lists: {log: []},
        scripts: [[flag(), glide(0.1, 5, 5), changeVariable('i', 1)]]
    }, {
        name: 'Sprite1',
        scripts: [
            later,
            [flag(), block('control_forever', {SUBSTACK: [
                glide(0.1, 100, -50), note(x), glide(variable('text'), 30.3, 1e6), note(y), glide(0, 1, 2), note(x),
                glide(-1, variable('i'), 'abc'), note(y), glide('abc', x, 7.5), glide(0.0001, 3, 4), note(x),
                glide(call('later %s', 0.1), call('later %s', -200.7), y), note(x), changeVariable('i', 1)
            ]})],
            [flag(), block('control_wait', {DURATION: 0.6}), block('control_forever', {SUBSTACK: [
                block('motion_changexby', {DX: 3}), block('control_wait', {DURATION: 0.2})
            ]})]
        ]
    }, {
        name: 'Sprite2',
        scripts: [
            define('fast', [], [glide(0.1, 60, 70), note(x), glide(0, 5, 6), glideTo(0.07, 'Sprite1'), note(y)], {warp: true}),
            [flag(), block('looks_hide'), block('control_create_clone_of', {CLONE_OPTION: '_myself_'}),
                block('control_forever', {SUBSTACK: [
                    ...['Sprite1', 'Sprite2', '_mouse_', '_random_', 'missing', variable('i')].flatMap(place => [
                        glideTo(0.08, place), note(x)
                    ]),
                    call('fast'), call('slowly %s', 2)
                ]})
            ],
            // Glides while other custom blocks are waiting for it
            define('slowly %s', ['depth'], [
                glideTo(0.07, '_mouse_'), note(x), glide(0.1, variable('i'), argument('depth')),
                block('control_if', {
                    CONDITION: block('operator_gt', {OPERAND1: argument('depth'), OPERAND2: 0}),
                    SUBSTACK: [
                        call('slowly %s', block('operator_subtract', {NUM1: argument('depth'), NUM2: 1})), note(argument('depth'))
                    ]
                }),
                glide(0.05, argument('depth'), 9), note(x)
            ]),
            [block('control_start_as_clone'), block('looks_show'), glideTo(0.5, 'Sprite1'), note(x),
                block('control_repeat', {TIMES: 3, SUBSTACK: [glideTo(0.1, '_mouse_')]}),
                block('control_delete_this_clone')]
        ]
    }];
    for (const [name, options] of [
        ['gliding', {}], ['gliding with several passes per frame', {passes: 5}], ['gliding with the warp timer', {warpTimer: true}],
        ['gliding in projects that are paused', {canPause: true}]
    ]) {
        same(name, targets, state => {
            assert(state.targets[0]['list log'].length > 20);
        }, {
            frames: 150,
            mustUseWasm: true,
            beforeFrame: (vm, frame) => {
                vm.postIOData('mouse', {
                    x: (frame * 31.7) % 480, y: (frame * 17.3) % 360, canvasWidth: 480, canvasHeight: 360
                });
                if (!options.canPause || frame % 7 !== 3) return;
                // Like the debugger addon
                for (const {compatibilityStackFrame: stackFrame} of vm.runtime.threads) {
                    if (stackFrame && stackFrame.timer) stackFrame.timer.startTime += 50;
                }
            },
            ...options
        });
    }
}

{
    const send = message => block('event_broadcast', {BROADCAST_INPUT: message});
    const sendAndWait = message => block('event_broadcastandwait', {BROADCAST_INPUT: message});
    const receive = message => block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION: message});
    const note = value => addToList('log', value);
    const clone = () => block('control_create_clone_of', {CLONE_OPTION: '_myself_'});
    /** Many scripts receive the message, and some are still running when it is sent again. */
    const receivers = name => [
        [receive('a'), changeVariable('a', 1), note(`${name} a`), block('control_wait', {DURATION: 0}), note(`${name} a2`)],
        [receive('b'), note(`${name} b`), block('control_repeat', {TIMES: 3, SUBSTACK: [note(variable('a'))]}), send('c')],
        [receive('A'), note(`${name} A`), send('b'), send('b'), note(`${name} A2`)],
        [receive('c'), note(`${name} c`)]
    ];
    const betweens = {
        'nothing': [],
        'another message': [send('b')],
        'a different case': [send('A'), send('missing')],
        'stop': [stop('other scripts in sprite')],
        'a clone': [clone()],
        'waiting': [sendAndWait('a')],
        'a message with a clone and stop': [send('b'), clone(), send('b'), stop('other scripts in sprite'), send('b')],
        'the end of a turn': [block('control_wait', {DURATION: 0})]
    };
    for (const [name, between] of Object.entries(betweens)) {
        same(`sending a message again after ${name}`, [{
            variables: {a: 0, i: 0}, lists: {log: []}, broadcasts: ['a', 'b', 'c', 'A', 'missing'],
            scripts: [...receivers('stage'), [flag(), sendAndWait('a'), note('stage done'), sendAndWait('b'), note('done')]]
        }, {
            scripts: [
                ...receivers('first'),
                define('all', [], [block('control_repeat', {TIMES: 5, SUBSTACK: [
                    changeVariable('i', 1), send('a'), ...between, note(variable('i')), send('a'), send('b'), send('a')
                ]})], {warp: true}),
                [flag(), block('control_repeat', {TIMES: 4, SUBSTACK: [call('all'), note('x')]})],
                // Receives what it sends
                [receive('b'), send('a'), send('b'), send('a'), note('self')]
            ]
        }, {
            scripts: [
                ...receivers('second'), [flag(), clone(), clone()],
                [block('control_start_as_clone'), send('a'), send('b'), sendAndWait('b'), note('clone'), send('a')],
                [receive('b'), send('a'), block('control_delete_this_clone')]
            ]
        }], state => assert(state.targets[0]['list log'].length > 100), {frames: 30});
    }

    test('messages that were just sent are not sent again', async () => {
        let count = 0;
        const json = project([{variables: {i: 0}, broadcasts: ['a', 'b']}, {
            scripts: [
                define('all', [], [block('control_repeat', {TIMES: 50, SUBSTACK: [send('a'), send('b')]})], {warp: true}),
                [flag(), call('all')], [receive('a'), changeVariable('i', 1)], [receive('b'), changeVariable('i', 1)]
            ]
        }]);
        const beforeFrame = (vm, frame) => {
            if (frame !== 0 || !vm.runtime.compilerOptions.wasm) return;
            for (const name of ['_pushThread', '_restartThread']) {
                const original = vm.runtime[name];
                vm.runtime[name] = (...args) => {
                    count++;
                    return original.apply(vm.runtime, args);
                };
            }
        };
        const result = await compare(json, {frames: 5, beforeFrame, mustUseWasm: true});
        assert.strictEqual(result.difference, null);
        assert.strictEqual(result.wasm.states[3].targets[0]['variable i'], 2);
        assert(count >= 2 && count <= 3, `${count} scripts were started`);
    });
}

for (const [name, special] of [
    ['text', 'text'],
    ['infinity', block('operator_divide', {NUM1: 1, NUM2: 0})],
    ['a boolean', block('operator_not')],
    ['NaN', block('operator_divide', {NUM1: 0, NUM2: 0})]
]) {
    const items = Array.from({length: 2500}, (_, i) => [
        `Word ${i % 2000}`, i, `${i}.50`, `É${i}`, i / 4, `0x${i.toString(16)}`, -i, `${i},${i + 1}`
    ][i % 8]).concat(['', ' ', '\u212a', '-0', 'nan', ...(name === 'text' ? [] : ['infinity', '1e999']), 'x', 'x']);
    const questions = [
        'word 8', 'WORD 1992', 1, '1.0', '2.5', 2.5, '2.50', 'é3', 'É11', 0.5, '.5', '0x5', 5, '-14', '7,8', '8,9', '', ' ', 0, -0,
        '0', 'k', 'K', '\u212a', 'NaN', 'Infinity', 'infinity', '1e999', '1e3', 1000, 'x', 'missing', 'new', 99999
    ];
    const find = value => [
        addToList('log', block('data_itemnumoflist', {ITEM: value}, {LIST: 'list'})),
        addToList('log', block('data_listcontainsitem', {ITEM: value}, {LIST: 'list'}))
    ];
    const findAll = () => [
        setVariable('i', 0), block('control_repeat', {TIMES: questions.length, SUBSTACK: [
            changeVariable('i', 1), ...find(block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'questions'}))
        ]})
    ];
    // Text like "missing 5" is different each time, so that results that are remembered don't help.
    const searchOften = () => block('control_repeat', {TIMES: 600, SUBSTACK: [
        changeVariable('n', 1), addToList('log', block('operator_add', {
            NUM1: block('data_itemnumoflist', {ITEM: join('missing ', variable('n'))}, {LIST: 'list'}),
            NUM2: block('data_itemnumoflist', {ITEM: block('operator_divide', {NUM1: variable('n'), NUM2: 4})}, {LIST: 'list'})
        }))
    ]});
    same(`searching a long list with ${name} often`, [{
        variables: {i: 0, n: 0}, lists: {log: [], list: items, questions}
    }, {
        scripts: [
            define('all', [], [
                addToList('list', special), ...findAll(), searchOften(), ...findAll(),
                block('data_addtolist', {ITEM: 'New'}, {LIST: 'list'}), block('data_addtolist', {ITEM: 99999}, {LIST: 'list'}),
                ...findAll(),
                block('data_replaceitemoflist', {INDEX: 1, ITEM: 'missing'}, {LIST: 'list'}), ...findAll(), searchOften(),
                block('data_deleteoflist', {INDEX: 2}, {LIST: 'list'}), ...findAll(), searchOften(), ...findAll(),
                block('data_insertatlist', {INDEX: 5, ITEM: 'x'}, {LIST: 'list'}), searchOften(), ...findAll()
            ], {warp: true}),
            [flag(), call('all'), block('data_deletealloflist', {}, {LIST: 'log'}), call('all')]
        ]
    }], (state, {vm}) => {
        assert(state.targets[0]['list log'].length > 1000);
        const isUsed = [...vm.runtime.wasmStore.listIndexes.values()].some(i => i.length > 2000);
        assert.strictEqual(isUsed, name === 'text');
    }, {frames: 20});
}

{
    const contents = () => block('data_listcontents', {}, {LIST: 'list'});
    const note = () => [
        addToList('log', contents()), addToList('log', block('operator_equals', {OPERAND1: contents(), OPERAND2: contents()})),
        append('all', contents()), setVariable('x', contents()), append('x', '!'), append('x', '?'), addToList('log', contents())
    ];
    same('text of a list that is used often', [{
        variables: {all: '', x: '', i: 0}, lists: {log: [], list: []}
    }, {
        scripts: [
            define('all', [], [
                ...note(), block('data_addtolist', {ITEM: 'a'}, {LIST: 'list'}), ...note(),
                block('data_addtolist', {ITEM: 5}, {LIST: 'list'}), ...note(),
                block('data_addtolist', {ITEM: 'two words'}, {LIST: 'list'}), ...note(),
                block('data_replaceitemoflist', {INDEX: 1, ITEM: '\u00e9'}, {LIST: 'list'}), ...note(),
                block('data_deleteoflist', {INDEX: 3}, {LIST: 'list'}), ...note(),
                block('data_insertatlist', {INDEX: 1, ITEM: block('operator_not')}, {LIST: 'list'}), ...note(),
                block('data_deletealloflist', {}, {LIST: 'list'}), ...note(), addToList('log', variable('x')),
                setVariable('all', '')
            ], {warp: true}),
            [flag(), block('control_repeat', {TIMES: 4, SUBSTACK: [call('all')]})]
        ]
    }], state => assert.strictEqual(state.targets[0]['list log'].length, 4 * ((8 * 3) + 1)));
}

inWarp('random numbers with text', '', [
    ...['1.0', '-0.5', '.5', '1.', '1', 'a.b', 'abc', '', '1e3', '1e-3'].flatMap(text => [setVariable('x', text), ...[
        [text, 5], [5, text], [variable('x'), 7], [variable('x'), '7.0'], [variable('x'), variable('x')],
        [join(block('operator_subtract', {NUM1: 0, NUM2: variable('x')}), '.0'), variable('x')],
        [1, join(block('operator_divide', {NUM1: variable('x'), NUM2: 0}), '.00')],
        [join(variable('x'), '.0'), 3], [join('.', variable('x')), 3], [join(variable('i'), '.0'), -2]
    ].map(([FROM, TO]) => addToList('log', block('operator_random', {FROM, TO})))]),
    ...[0, -0.0, 1.5, 1e21, 1e20, -12345678901, 'x', ''].flatMap(number => [
        addToList('log', block('operator_add', {
            NUM1: join(block('operator_multiply', {NUM1: number, NUM2: variable('i')}), '.0'), NUM2: 1
        })),
        addToList('log', block('operator_divide', {
            NUM1: 1, NUM2: join(block('operator_multiply', {NUM1: number, NUM2: -1}), '.0')
        }))
    ]),
    changeVariable('i', 1)
], state => assert.strictEqual(log(state).length, 4 * ((10 * 10) + 16)));

inWarp('looking for letters in short text', '', [
    ...[' (),', 'aBk', '\0', '\u212a', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789!?.', ''].flatMap(text => (
        [...'(,abK\0\u212a8!'].map((_, i) => addToList('log', block('operator_contains', {
            STRING1: text, STRING2: block('operator_letter_of', {LETTER: i + 1, STRING: '(,abK\0\u212a8!'})
        })))
    )),
    // Different text that gets the same handle after garbage collection, and text that is made longer
    append('x', 'a'), append('x', variable('i')),
    addToList('log', block('operator_contains', {
        STRING1: variable('x'), STRING2: block('operator_letter_of', {LETTER: 1, STRING: variable('i')})
    })),
    append('x', 'b'),
    addToList('log', block('operator_contains', {
        STRING1: variable('x'), STRING2: block('operator_letter_of', {LETTER: 1, STRING: 'b'})
    })),
    addToList('log', block('operator_contains', {
        STRING1: join('q', variable('i')), STRING2: block('operator_letter_of', {LETTER: 1, STRING: variable('i')})
    })),
    addToList('log', block('operator_contains', {
        STRING1: 'xy', STRING2: block('operator_letter_of', {LETTER: 3, STRING: 'xy'})
    })),
    changeVariable('i', 1)
], state => {
    const items = log(state);
    assert.strictEqual(items.length, 4 * 58);
    // JavaScript converts the sign of the unit kelvin to k.
    const rows = ['110000000', '001110100', '000001000', '000010100', '001110111', '000000000'];
    assert.strictEqual(items.slice(0, 54).map(Number).join(''), rows.join(''));
    assert.deepStrictEqual(items.slice(54, 58), [true, true, true, true]);
});

const calculate = (operator, value) => block('operator_mathop', {NUM: value}, {OPERATOR: operator});
const NUMBERS_WITH_PARTS = [
    0, '-0', 1, 255, 256, 65535.75, 16777215, 4278190335, 4294967296, 1.5, -1, -0.5, -256, -65537.25, 1e12, 2 ** 40 + 0.5,
    9007199254740991, '9007199254740993', '9223372036854775807', '9223372036854775808', '1e19', '1e300', 'Infinity', '-Infinity',
    'abc', '', '0xff00', ' 777 ', 'true', '-1e-323', '1e-323'
];

same('taking numbers apart', [{
    variables: {i: 0, x: 0}, lists: {numbers: NUMBERS_WITH_PARTS, log: [], table: Array.from({length: 300}, (_, i) => `item ${i}`)}
}, {
    scripts: [define('parts %s', ['value'], [
        setVariable('x', argument('value')),
        ...[
            binary('operator_mod', calculate('floor', binary('operator_divide', variable('x'), 256)), 256),
            binary('operator_mod', calculate('floor', binary('operator_divide', argument('value'), 65536)), 2),
            binary('operator_mod', calculate('floor', binary('operator_divide', variable('x'), '4294967296')), 1048576),
            calculate('floor', binary('operator_divide', binary('operator_mod', variable('x'), 65536), 256)),
            calculate('floor', binary('operator_divide', binary('operator_mod', argument('value'), 16), 32)),
            binary('operator_mod', calculate('floor', binary('operator_divide', calculate(
                'floor', binary('operator_divide', variable('x'), 8)
            ), 8)), 32),
            binary('operator_divide', 1, binary('operator_mod', calculate('floor', binary(
                'operator_divide', variable('x'), 2
            )), 4)),
            block('data_itemoflist', {INDEX: binary('operator_add', binary(
                'operator_mod', calculate('floor', binary('operator_divide', variable('x'), 256)), 256
            ), 1)}, {LIST: 'table'}),
            block('data_itemoflist', {INDEX: binary('operator_subtract', 100, calculate(
                'floor', binary('operator_divide', binary('operator_mod', argument('value'), 65536), 1024)
            ))}, {LIST: 'table'})
        ].map(value => addToList('log', value))
    ], {warp: true}), [flag(), block('control_repeat', {TIMES: NUMBERS_WITH_PARTS.length, SUBSTACK: [
        changeVariable('i', 1), call('parts %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'numbers'}))
    ]})]]
}], state => {
    const log = state.targets[0]['list log'];
    assert.strictEqual(log.length, NUMBERS_WITH_PARTS.length * 9);
    // 4278190335 is 0xff0000ff
    const start = NUMBERS_WITH_PARTS.indexOf(4278190335) * 9;
    assert.deepStrictEqual(log.slice(start, start + 9), [0, 0, 0, 0, 0, 3, 1 / 3, 'item 0', 'item 99']);
});

const isBelow = (left, right) => block('operator_lt', {OPERAND1: left, OPERAND2: right});

same('custom blocks that often do nothing', [{
    variables: {i: 0, count: 0, sum: 0, limit: 3, text: 'b'}, lists: {list: [4, 'c', 1, '', 5, 'a', '2']}
}, {
    scripts: [
        define('stops %s', ['value'], [
            block('control_if', {CONDITION: isBelow(argument('value'), variable('limit')), SUBSTACK: [stop('this script')]}),
            block('control_repeat', {TIMES: 2, SUBSTACK: [changeVariable('sum', argument('value'))]}),
            // The next call needs the new value.
            changeVariable('limit', 0.5)
        ], {warp: true}),
        define('all in one %s %s', ['value', 'other'], [
            block('control_if', {
                CONDITION: block('operator_not', {OPERAND: block('operator_or', {
                    OPERAND1: isBelow(argument('value'), argument('other')), OPERAND2: isBelow(variable('text'), argument('value'))
                })}),
                SUBSTACK: [
                    changeVariable('count', 1),
                    block('control_repeat', {TIMES: 3, SUBSTACK: [changeVariable('sum', argument('other'))]})
                ]
            })
        ], {warp: true}),
        define('pauses %s', ['value'], [
            block('control_if', {CONDITION: isBelow(argument('value'), 3), SUBSTACK: [stop('this script')]}),
            changeVariable('count', 100),
            block('control_wait', {DURATION: 0}),
            changeVariable('sum', argument('value'))
        ]),
        define('all', [], [
            block('control_repeat', {TIMES: 7, SUBSTACK: [
                changeVariable('i', 1),
                call('stops %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'})),
                call('all in one %s %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'}), variable('i')),
                call('all in one %s %s', 7, block('operator_mathop', {NUM: -4}, {OPERATOR: 'sqrt'}))
            ]})
        ], {warp: true}),
        [flag(), call('all'), block('control_repeat', {TIMES: 7, SUBSTACK: [
            call('pauses %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'list'})), changeVariable('i', -1)
        ]})]
    ]
}], state => {
    assert.strictEqual(state.targets[0]['variable i'], 0);
    assert.ok(state.targets[0]['variable count'] > 200);
    assert.ok(state.targets[0]['variable limit'] > 3);
});

for (const [a, b] of [[7, 2], ['', 0], ['-3', 'x'], [-0, 5]]) {
    const note = value => addToList('log', value);
    const divide = (left, right) => binary('operator_divide', left, right);
    same(`variables that get the same value in each iteration: ${JSON.stringify([a, b])}`, [{
        variables: {a, b, x: 1, y: 2, z: 3, i: 0, changes: 1}, lists: {log: []}
    }, {
        scripts: [
            define('change', [], [
                block('control_repeat', {TIMES: 1, SUBSTACK: [setVariable('y', variable('i')), changeVariable('changes', 1)]})
            ], {warp: true}),
            define('loops %s', ['p'], [block('control_repeat', {TIMES: 4, SUBSTACK: [
                changeVariable('i', 1),
                // Still from the previous iteration
                note(divide(variable('x'), 3)),
                setVariable('x', divide(variable('a'), variable('b'))),
                setVariable('y', calculate('sqrt', binary('operator_add', variable('x'), argument('p')))),
                note(variable('y')),
                setVariable('x', divide(variable('x'), variable('y'))),
                note(divide(variable('x'), variable('changes'))),
                setVariable('z', variable('b')),
                note(divide(variable('a'), variable('z'))),
                block('control_if', {CONDITION: isBelow(2, variable('i')), SUBSTACK: [
                    note(divide(variable('x'), variable('y'))),
                    setVariable('z', variable('i'))
                ]}),
                note(divide(variable('a'), variable('z'))),
                block('control_repeat', {TIMES: binary('operator_mod', variable('i'), 3), SUBSTACK: [
                    note(divide(variable('y'), 7)),
                    note(divide(variable('x'), 7)),
                    setVariable('y', variable('z')),
                    note(divide(variable('y'), 7))
                ]}),
                note(divide(variable('y'), 7)),
                setVariable('y', argument('p')),
                note(divide(variable('y'), variable('a'))),
                call('change'),
                note(divide(variable('y'), variable('a')))
            ]})], {warp: true}),
            [flag(), block('control_repeat', {TIMES: 3, SUBSTACK: [call('loops %s', 3), call('loops %s', variable('i'))]})]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['variable i'], 24);
    });
}

same('comparing with many constants', [{
    variables: {text: '', i: 0},
    lists: {
        log: [],
        texts: ['Stone', 'stone', 'STONE BRICKS', 'k', '\u212a', 'kELVIN', '\u212aelvin', '', ' ', 12, '12', 'true', true, '\u00c9t\u00e9', 'infinity', 'x']
    }
}, {
    scripts: [
        define('compare %s', ['v'], ['stone', 'STONE', 'stone bricks', 'kelvin', 'true', '\u00e9T\u00c9', 'Infinity', ' ', 'NaN'].map(i => (
            block('control_if', {
                CONDITION: block('operator_equals', {OPERAND1: argument('v'), OPERAND2: i}),
                SUBSTACK: [addToList('log', block('operator_join', {STRING1: argument('v'), STRING2: `=${i}`}))]
            })
        )), {warp: true}),
        define('all', [], [block('control_repeat', {TIMES: 3, SUBSTACK: [
            setVariable('i', 0),
            block('control_repeat', {TIMES: 16, SUBSTACK: [
                changeVariable('i', 1), call('compare %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'texts'}))
            ]}),
            // The characters of the variable change without making a new string.
            setVariable('text', ''),
            ...['sto', 'ne', ' bri', 'cks', '!'].map(part => [
                setVariable('text', block('operator_join', {STRING1: variable('text'), STRING2: part})),
                call('compare %s', variable('text'))
            ]).flat()
        ]})], {warp: true}),
        [flag(), call('all')]
    ]
}], state => {
    // 'Stone' and 'stone' twice each, 'STONE BRICKS', 'kELVIN' twice, ' ', 'true' twice, 'Été', 'infinity', and 3 more
    assert.strictEqual(state.targets[0]['list log'].length, 3 * (4 + 1 + 2 + 1 + 2 + 1 + 1 + 3));
});

for (const start of [1, '2', 0.5, '', -0, 'x', 2 ** 28, -1]) {
    const multiply = (left, right) => binary('operator_multiply', left, right);
    const item = index => block('data_itemoflist', {INDEX: index}, {LIST: 'list'});
    const get = (value, factor, more) => (
        addToList('log', item(binary('operator_add', factor ? multiply(value, factor) : multiply(3, value), more)))
    );
    same(`indexes in lists of groups: ${JSON.stringify(start)}`, [{
        variables: {i: 0, j: 0}, lists: {log: [], list: Array.from({length: 40}, (_, i) => i / 2), order: [start, 3, '1', 2.5, 1]}
    }, {
        scripts: [
            define('group %s', ['p'], [
                get(argument('p'), 3, -2), get(argument('p'), 3, -1), get(argument('p'), '3', 0), get(argument('p'), 0, 1),
                block('data_replaceitemoflist', {INDEX: multiply(argument('p'), 3), ITEM: variable('j')}, {LIST: 'list'})
            ], {warp: true}),
            define('all', [], [block('control_repeat', {TIMES: 6, SUBSTACK: [
                changeVariable('i', 1),
                setVariable('j', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'order'})),
                get(variable('j'), 4, -3), get(variable('j'), 4, -2),
                block('control_repeat', {TIMES: 2, SUBSTACK: [get(variable('j'), 4, 1), get(variable('j'), 3, 1)]}),
                block('control_repeat', {TIMES: 3, SUBSTACK: [
                    get(variable('j'), 4, 1), changeVariable('j', 1), get(variable('j'), 4, 1)
                ]}),
                call('group %s', variable('j')),
                call('group %s', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'order'})),
                get(variable('j'), 4, variable('i')),
                addToList('log', item(binary('operator_subtract', multiply(variable('j'), 4), multiply(variable('i'), 5))))
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['list log'].length, 6 * (2 + 4 + 6 + 8 + 2));
    });
}

same('functions of constants', [{variables: {x: 2}, lists: {log: []}}, {
    scripts: [
        define('log %s', ['p'], ['ln', 'log', 'e ^', '10 ^', 'tan', 'asin', 'acos', 'atan', 'sin', 'cos'].map(operator => [
            addToList('log', calculate(operator, argument('p'))),
            ...['2', 10, '', -1, '0.3', 90, 'x'].map(value => addToList('log', calculate(operator, value)))
        ]).flat(), {warp: true}),
        [flag(), call('log %s', 2), call('log %s', variable('x'))]
    ]
}], state => {
    const log = state.targets[0]['list log'];
    assert.strictEqual(log.length, 160);
    assert.strictEqual(log[1], Math.log(2));
    assert.deepStrictEqual(log.slice(0, 80), log.slice(80));
});

same('arguments that are the text "last"', [{
    variables: {}, lists: {replaced: [1, 2, 3], inserted: [1, 2, 3], deleted: [1, 2, 3], log: []}
}, {
    scripts: [
        define('replace %s', ['p'], [
            block('data_replaceitemoflist', {INDEX: argument('p'), ITEM: 'x'}, {LIST: 'replaced'})
        ], {warp: true}),
        define('insert %s', ['p'], [
            block('data_insertatlist', {INDEX: argument('p'), ITEM: 'x'}, {LIST: 'inserted'})
        ], {warp: true}),
        define('delete %s', ['p'], [block('data_deleteoflist', {INDEX: argument('p')}, {LIST: 'deleted'})], {warp: true}),
        define('get %s', ['p'], [
            addToList('log', block('data_itemoflist', {INDEX: argument('p')}, {LIST: 'replaced'}))
        ], {warp: true}),
        [flag(), ...['replace %s', 'insert %s', 'delete %s', 'get %s'].map(i => call(i, 'last'))]
    ]
}], state => {
    assert.deepStrictEqual(state.targets[0]['list replaced'], [1, 2, 'x']);
    assert.deepStrictEqual(state.targets[0]['list inserted'], [1, 2, 3, 'x']);
    assert.deepStrictEqual(state.targets[0]['list deleted'], [1, 2]);
    assert.deepStrictEqual(state.targets[0]['list log'], ['x']);
});

for (const miscLimits of [false, true]) {
    test(`sound blocks that change nothing, ${miscLimits ? 'with' : 'without'} limits`, async () => {
        const setVolume = value => block('sound_setvolumeto', {VOLUME: value});
        const setEffect = (effect, value) => block('sound_seteffectto', {VALUE: value}, {EFFECT: effect});
        const json = project([{variables: {i: 0, volume: ''}}, {
            scripts: [[
                flag(), block('control_forever', {SUBSTACK: [
                    changeVariable('i', 1),
                    setVolume(150), setVolume('100'), setVolume(100), setVolume('abc'), setVolume(0),
                    setVolume(block('operator_mathop', {NUM: variable('i')}, {OPERATOR: 'floor'})), setVolume(variable('i')),
                    setEffect('PITCH', 5000), setEffect('PITCH', 1000), setEffect('pitch', 360), setEffect('PAN', -100),
                    setEffect('PAN', block('operator_multiply', {NUM1: variable('i'), NUM2: -100})),
                    setEffect('constructor', 5), setEffect('PITCH', block('operator_divide', {NUM1: 0, NUM2: 0})),
                    setVariable('volume', block('operator_join', {
                        STRING1: variable('volume'), STRING2: block('sound_volume')
                    }))
                ]})
            ]]
        }]);
        const seen = new Map();
        const beforeFrame = (vm, frame) => {
            if (!seen.has(vm)) {
                const calls = [];
                seen.set(vm, calls);
                vm.setRuntimeOptions({miscLimits});
                for (const {sprite} of vm.runtime.targets) {
                    sprite.soundBank = {
                        setEffects: ({volume, soundEffects}) => calls.push([volume, soundEffects.pitch, soundEffects.pan]),
                        stopAllSounds: () => {}
                    };
                }
            }
            seen.get(vm).push([frame, vm.runtime.redrawRequested]);
            // Something else changes the volume.
            if (frame === 7) vm.runtime.targets[1].volume = 12;
        };
        const result = await compare(json, {frames: 40, passes: 3, beforeFrame, mustUseWasm: true});
        assert.strictEqual(result.difference, null);
        const [js, wasm] = [...seen.values()];
        assert.deepStrictEqual(wasm, js);
        assert(js.length > 50);
    });
}

for (const start of [2, '2', 1.5, 0, 'last', '', 7, -1, true]) {
    const add = (left, right) => binary('operator_add', left, right);
    const item = index => block('data_itemoflist', {INDEX: index}, {LIST: 'list'});
    const replace = (index, value) => block('data_replaceitemoflist', {INDEX: index, ITEM: value}, {LIST: 'list'});
    const note = value => addToList('log', value);
    const i = () => variable('i');
    same(`items that are used many times: ${JSON.stringify(start)}`, [{
        variables: {i: start, n: 0}, lists: {log: [], list: [1, '2.0', 'x', 4, '', 6]}
    }, {
        scripts: [
            define('change items', [], [replace(2, add(item(2), 1)), changeVariable('n', 1)], {warp: true}),
            define('change %s', ['p'], [
                note(item(argument('p'))), replace(argument('p'), 'p'), note(item(argument('p'))), note(item(i()))
            ], {warp: true}),
            define('all', [], [block('control_repeat', {TIMES: 3, SUBSTACK: [
                note(add(item(i()), item(add(i(), 1)))),
                note(item(i())),
                // The other item is the same one if the variable is "last" and the list has one item.
                replace(add(i(), 1), 10), note(item(i())), note(add(item(i()), 1)), note(item(add(i(), 1))),
                replace(i(), 'text'), note(item(i())), note(add(item(i()), 1)), note(item(add(i(), 1))),
                replace(i(), add(item(i()), 5)), note(item(i())), note(item(1)), replace(1, 3), note(item(1)), note(item(i())),
                call('change items'), note(item(2)), note(item(i())),
                call('change %s', i()), call('change %s', 2), note(item(2)),
                block('control_if', {
                    CONDITION: block('operator_and', {OPERAND1: isBelow(item(i()), 5), OPERAND2: isBelow(item(3), 5)}),
                    SUBSTACK: [note(item(3)), replace(3, 'three')]
                }),
                note(item(3)),
                block('data_insertatlist', {INDEX: i(), ITEM: 'new'}, {LIST: 'list'}), note(item(i())), note(item(3)),
                block('data_deleteoflist', {INDEX: 1}, {LIST: 'list'}), note(item(i())), note(item(3)), note(item(6)),
                block('data_addtolist', {ITEM: 'end'}, {LIST: 'list'}), note(item(6)), note(item(i())),
                block('control_repeat', {TIMES: 2, SUBSTACK: [
                    note(item(i())), replace(i(), add(item(i()), 1)), changeVariable('i', 1), note(item(i()))
                ]}),
                note(item(i())), changeVariable('i', -2), note(item(i())),
                block('control_if', {CONDITION: isBelow(1, variable('n')), SUBSTACK: [
                    block('data_deletealloflist', {}, {LIST: 'list'}), note(item(i())),
                    block('data_addtolist', {ITEM: 1}, {LIST: 'list'}), setVariable('i', 'last'), note(item(i())), replace(1, 2)
                ]}),
                note(item(i()))
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['variable n'], 3);
    });
}

for (const [a, b] of [[2, 3], ['last', '2'], [9, 'x'], [1.5, '']]) {
    const add = (left, right) => binary('operator_add', left, right);
    const item = (index, list = 'list') => block('data_itemoflist', {INDEX: index}, {LIST: list});
    const note = value => addToList('log', value);
    same(`items that stay the same in a loop: ${JSON.stringify([a, b])}`, [{
        variables: {a, b, i: 0}, lists: {log: [], list: [1, '2.0', 'x', 4], other: [3, 1, 2]}
    }, {
        scripts: [
            define('change', [], [
                block('data_replaceitemoflist', {INDEX: 1, ITEM: add(item(1, 'other'), 1)}, {LIST: 'other'})
            ], {warp: true}),
            define('all %s', ['p'], [
                block('control_repeat', {TIMES: 3, SUBSTACK: [
                    note(add(item(variable('a')), item(2))),
                    note(add(item(item(variable('b'), 'other')), item(argument('p')))),
                    changeVariable('i', add(item(variable('a')), item(add(variable('b'), 1)))),
                    note(variable('i'))
                ]}),
                block('control_repeat', {TIMES: 3, SUBSTACK: [
                    note(add(item(1, 'other'), 1)), note(add(item(item(1, 'other')), 1)), call('change'),
                    note(add(item(1, 'other'), 1)), note(add(item(1), 1))
                ]}),
                block('control_repeat', {TIMES: 3, SUBSTACK: [
                    note(add(item(1), 1)), note(add(item(4), 1)),
                    block('data_deleteoflist', {INDEX: 1}, {LIST: 'list'}), note(add(item(1), 1))
                ]})
            ], {warp: true}),
            [flag(), call('all %s', 4)]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['list list'].length, 1);
    });
}

{
    const item = index => block('data_itemoflist', {INDEX: index}, {LIST: 'list'});
    const next = binary('operator_add', variable('i'), 1);
    const replace = (index, value) => block('data_replaceitemoflist', {INDEX: index, ITEM: value}, {LIST: 'list'});
    same('replacing an item with something that changes the index', [{
        variables: {i: 0}, lists: {log: [], list: [1, 2, 3, 4, 5, 6, 7, 8]}
    }, {
        scripts: [
            define('move %s', ['by'], [changeVariable('i', argument('by')), returns('new')], {warp: true}),
            define('all', [], [block('control_repeat', {TIMES: 2, SUBSTACK: [
                setVariable('i', 2), replace(variable('i'), call('move %s', 1)),
                addToList('log', item(variable('i'))),
                // This remembers item 2 as "i + 1", and then replaces it as "i".
                setVariable('i', 2), replace(variable('i'), block('operator_join', {STRING1: call('move %s', -1), STRING2: item(next)})),
                addToList('log', item(next)), addToList('log', item(variable('i')))
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.deepStrictEqual(state.targets[0]['list log'], [3, 'newnew', 1, 3, 'newnew', 1]);
    });
}

test('other scripts change variables while a loop in a loop pauses', async () => {
    const third = block('operator_divide', {NUM1: variable('a'), NUM2: 3});
    const note = addToList('log', block('operator_mathop', {NUM: variable('b')}, {OPERATOR: 'sqrt'}));
    const loop = (times, body) => block('control_repeat', {TIMES: times, SUBSTACK: body});
    const json = project([{variables: {a: 5, b: 0, i: 0}, lists: {log: []}}, {scripts: [
        define('loop', [], [loop(3, [changeVariable('i', 1), changeVariable('i', 1)]), changeVariable('i', 1)], {warp: true}),
        define('all', [], [
            loop(3, [setVariable('b', third), loop(3, [changeVariable('i', 1)]), note]),
            loop(3, [setVariable('b', third), loop(3, [note])]),
            loop(3, [setVariable('b', third), call('loop'), note])
        ], {warp: true}),
        [flag(), call('all')],
        [flag(), block('control_forever', {SUBSTACK: [changeVariable('b', 1)]})]
    ]}]);
    for (const isStressed of [false, true]) {
        const result = await compare(json, {
            frames: 60,
            passes: 2,
            warpTimer: true,
            stuckBudget: 1,
            prepareStore: store => {
                store.stuckBudget = 1;
                if (isStressed) stress(store);
            }
        });
        assert.strictEqual(result.difference, null);
        const log = result.wasm.states[result.wasm.states.length - 2].targets[0]['list log'];
        assert.strictEqual(log.length, 15);
        assert.ok(log.some(value => value !== log[0]));
    }
});

{
    const remainder = (left, right) => binary('operator_mod', left, right);
    const item = list => block('data_itemoflist', {INDEX: variable('i')}, {LIST: list});
    const numbers = [
        0, '-0', 5, -5, 6, -6, 0.3, -1e-300, 1e300, 2 ** 26 + 5, 2 ** 31, 2 ** 53, 2 ** 62 - 512, 2 ** 62, 2 ** 63,
        -(2 ** 62), 4611686014132420608, 2147483647 * 5, -2147483647, '12', '', 'x', 'Infinity', 'NaN'
    ];
    const divisors = [3, -3, 0, '-0', 0.1, 2 ** 26, 2 ** 26 - 1, 2147483647, 1e-300, 1e300, '3', '', 'x', 'Infinity'];
    const pairs = numbers.flatMap(number => divisors.map(divisor => [number, divisor]));
    same('remainders', [{
        variables: {i: 1}, lists: {log: [], numbers: pairs.map(i => i[0]), divisors: pairs.map(i => i[1])}
    }, {
        scripts: [
            define('all', [], [block('control_repeat', {TIMES: pairs.length, SUBSTACK: [
                ...[item('divisors'), 3, 2147483647, 1000000007, 2 ** 53, 0, -7].flatMap(divisor => [
                    addToList('log', remainder(item('numbers'), divisor)),
                    // -0 is something else than 0
                    addToList('log', binary('operator_divide', 1, remainder(item('numbers'), divisor)))
                ]),
                changeVariable('i', 1)
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['list log'].length, pairs.length * 14);
    });
}

for (const [a, b] of [[2, 3], ['5', ''], ['Infinity', '-Infinity'], [0, 'x'], ['-0', '-0'], ['NaN', 1e308], [0.1, 0.2]]) {
    const item = index => block('data_itemoflist', {INDEX: index}, {LIST: 'list'});
    const note = value => addToList('log', value);
    same(`setting a variable several times: ${JSON.stringify([a, b])}`, [{
        variables: {a, b, x: 0, i: 0}, lists: {log: [], list: [a, b, 7, '1e3']}
    }, {
        scripts: [
            define('all', [], [block('control_repeat', {TIMES: 3, SUBSTACK: [
                setVariable('x', binary('operator_divide', variable('a'), variable('b'))),
                changeVariable('x', variable('b')), changeVariable('x', variable('a')), note(variable('x')),
                setVariable('x', variable('a')), changeVariable('x', variable('b')), note(variable('x')),
                setVariable('x', item(1)), setVariable('x', binary('operator_subtract', item(2), variable('x'))),
                note(variable('x')), note(binary('operator_divide', 1, variable('x'))),
                // Uses the variable twice, as text, or not at all
                setVariable('x', binary('operator_add', variable('x'), 1)),
                setVariable('x', binary('operator_multiply', variable('x'), variable('x'))), note(variable('x')),
                setVariable('x', variable('b')),
                setVariable('x', block('operator_join', {STRING1: variable('x'), STRING2: 1})), note(variable('x')),
                setVariable('x', variable('b')), setVariable('x', variable('a')), note(variable('x')),
                // As an index
                setVariable('i', 1), changeVariable('i', variable('a')), setVariable('i', item(variable('i'))),
                changeVariable('i', 1), note(variable('i')),
                setVariable('x', block('operator_random', {FROM: 1, TO: 1000})),
                changeVariable('x', block('operator_random', {FROM: 1, TO: 10})), note(variable('x')),
                changeVariable('x', 1), changeVariable('x', 1), changeVariable('x', '0.5'), note(variable('x')),
                changeVariable('b', 1)
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['list log'].length, 30);
    });
}

{
    const equals = (left, right) => block('operator_equals', {OPERAND1: left, OPERAND2: right});
    const constants = [
        '1', 1, '1.0', ' 1 ', '0', '-0', '', ' ', 'true', 'false', 'FALSE', '12', '012', '1e1', 'Infinity', 'x', '1023', '0x10'
    ];
    const values = [
        ...constants, true, false, 'True', '10', 10, 12, 1023, 16, 0, 'NaN', '1 2', '\t1', 'infinity', '1E1'
    ];
    same('comparing with constants', [{
        variables: {i: 1, yes: 0}, lists: {log: [], values}
    }, {
        scripts: [
            define('all %s %b', ['text', 'bool'], [
                block('control_if', {CONDITION: argument('bool', true), SUBSTACK: [addToList('log', 'bool')]}),
                addToList('log', argument('bool', true)),
                setVariable('yes', block('operator_gt', {OPERAND1: variable('i'), OPERAND2: 3})),
                ...constants.flatMap(constant => [
                    addToList('log', equals(argument('text'), constant)), addToList('log', equals(constant, variable('yes')))
                ])
            ], {warp: true}),
            [flag(), block('control_repeat', {TIMES: values.length, SUBSTACK: [
                call('all %s %b', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'values'}), 'false'),
                call('all %s %b', variable('i'), block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'values'})),
                changeVariable('i', 1)
            ]}), ...[[0, 0], [1, 0], [-1, 0], [0, -1]].map(([left, right]) => (
                call('all %s %b', binary('operator_divide', left, right), binary('operator_divide', left, right))
            ))]
        ]
    }], state => {
        assert.ok(state.targets[0]['list log'].length > values.length * 2 * constants.length);
    });
}

{
    const letter = (index, string) => block('operator_letter_of', {LETTER: index, STRING: string});
    const equals = (left, right) => block('operator_equals', {OPERAND1: left, OPERAND2: right});
    const text = '0189a. -\u0663\u4e00é';
    same('storing letters that can be digits', [{
        variables: {i: 0, a: '', b: '', shown: '', sum: 0, text}, lists: {log: [], letters: [], key: []}
    }, {
        scripts: [
            define('add %s', ['digit'], [
                changeVariable('sum', argument('digit')), addToList('log', equals(argument('digit'), 1)),
                addToList('log', equals(argument('digit'), 'a')), addToList('log', equals(argument('digit'), ''))
            ], {warp: true}),
            define('all', [], [block('control_repeat', {TIMES: text.length + 2, SUBSTACK: [
                setVariable('a', letter(variable('i'), variable('text'))),
                setVariable('b', letter(binary('operator_add', variable('i'), 1), '10x')),
                addToList('letters', letter(variable('i'), variable('text'))),
                addToList('log', binary('operator_add', binary('operator_multiply', variable('a'), 2), variable('b'))),
                addToList('log', block('operator_join', {STRING1: variable('a'), STRING2: variable('b')})),
                addToList('log', equals(variable('a'), variable('b'))),
                ...[0, '1', 'a', '.', '', ' ', 'A', '\u4e00', '01', 'infinity'].map(i => addToList('log', equals(variable('a'), i))),
                addToList('log', block('data_itemoflist', {INDEX: variable('a')}, {LIST: 'letters'})),
                addToList('log', binary('operator_add', block('data_itemoflist', {INDEX: variable('i')}, {LIST: 'letters'}), 1)),
                addToList('log', block('operator_length', {STRING: variable('a')})),
                addToList('log', block('operator_gt', {OPERAND1: variable('a'), OPERAND2: variable('b')})),
                call('add %s', letter(variable('i'), variable('text'))),
                changeVariable('i', 1)
            ]})], {warp: true}),
            [flag(), call('all')]
        ]
    }], state => {
        assert.strictEqual(state.targets[0]['variable sum'], 18);
    });
}

for (const isDeleted of [true, false]) {
    test(`blocks that use a sprite that is ${isDeleted ? 'deleted' : 'renamed'}`, async () => {
        const menu = (opcode, field) => ({...block(opcode, {}, {[field]: 'Sprite2'}), shadow: true});
        const move = block('motion_changexby', {DX: 50});
        const note = opcode => addToList('log', block(opcode));
        const json = project([{variables: {}, lists: {log: []}}, {
            scripts: [[flag(), block('control_forever', {SUBSTACK: [
                move, block('motion_goto', {TO: menu('motion_goto_menu', 'TO')}), note('motion_xposition'),
                move, block('motion_glideto', {SECS: 0.02, TO: menu('motion_glideto_menu', 'TO')}), note('motion_xposition'),
                block('motion_turnright', {DEGREES: 10}),
                block('motion_pointtowards', {TOWARDS: menu('motion_pointtowards_menu', 'TOWARDS')}), note('motion_direction'),
                addToList('log', block('sensing_distanceto', {
                    DISTANCETOMENU: menu('sensing_distancetomenu', 'DISTANCETOMENU')
                }))
            ]})]]
        }, {
            scripts: [[flag(), block('motion_gotoxy', {X: 77, Y: 20})]]
        }]);
        const result = await compare(json, {
            frames: 30,
            mustUseWasm: true,
            beforeFrame: (vm, frame) => {
                if (frame === 10) {
                    const {id} = vm.runtime.getSpriteTargetByName('Sprite2');
                    if (isDeleted) vm.deleteSprite(id);
                    else vm.renameSprite(id, 'something else');
                }
                // Now blocks have the new name.
                if (frame === 20) vm.greenFlag();
            }
        });
        assert.strictEqual(result.difference, null);
        const log = frame => result.wasm.states[frame].targets[0]['list log'];
        assert.ok(!log(9).includes(10000));
        assert.ok(log(19).includes(10000));
        assert.strictEqual(log(28).at(-1) === 10000, isDeleted);
    });
}

same('gliding to a sprite that is nowhere', [{variables: {}, lists: {log: []}}, {
    scripts: [[
        flag(),
        block('motion_gotoxy', {X: 10, Y: 20}),
        block('motion_glideto', {SECS: 0.1, TO: {...block('motion_glideto_menu', {}, {TO: 'Sprite2'}), shadow: true}}),
        addToList('log', block('motion_yposition'))
    ]]
}, {
    // Its y position is infinity * 0, which is NaN.
    scripts: [[flag(), block('motion_movesteps', {STEPS: Infinity})]]
}], state => {
    assert.deepStrictEqual(state.targets[0]['list log'], [0]);
}, {mustUseWasm: true});
