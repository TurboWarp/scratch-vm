/**
 * @fileoverview Makes random projects and compares what they do with the JavaScript and the WebAssembly backend of the
 * compiler. test/integration/tw_wasm_fuzz.js does this for a few projects. To try many more:
 *   node test/fixtures/wasm-fuzz.js <first seed> <number of projects>
 * The same seed always makes the same project. For each one with a difference, this prints the seed and the first
 * difference. To look at one of them:
 *   SHOW=1 node test/fixtures/wasm-fuzz.js <seed> 1
 */

const {log} = console;
if (require.main === module && !process.env.SHOW) {
    // Projects do a lot of things that the VM warns about. It remembers these functions, so this has to be first.
    for (const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = () => {};
}

const {
    block, variable, setVariable, changeVariable, addToList, argument, flag, stop, call, define, returns, project, compare
} = require('./wasm-compare');

/** g is for the stage, s for the sprite. */
const VARIABLES = ['g0', 'g1', 's0', 's1'];
const LISTS = ['G0', 'S0'];
const MESSAGES = ['m0', 'm1'];

/** Values that are often handled in a special way. "all" is not here because of the difference in makeClear(). */
const VALUES = [
    0, 1, 2, 3, -1, 0.5, -2.5, 10, 100, 1e20, '-0', '', ' ', 'a', 'Apple', 'APPLE', 'abc', 'true', 'false', 'Infinity',
    '-Infinity', 'NaN', '0x10', '1e3', ' 5', '1.0', '007', 'last', 'äö', 'ÄÖ', 'straße', '日本', 'costume2'
];

class ProjectGenerator {
    /** @param {number} seed */
    constructor (seed) {
        this.state = Math.imul(seed + 1, 0x9e3779b1);
        // How often there are blocks that can pause
        this.pauses = this.pick([0.03, 0.1, 0.25]);
        /** @type {Array<{code: string, names: string[], warp: boolean}>} Custom blocks */
        this.procedures = [];
        /** @type {string[]} Names of the arguments in the current custom block */
        this.arguments = [];
    }

    /** @returns {number} from 0 to 1, like Math.random() */
    random () {
        this.state = (this.state + 0x6d2b79f5) | 0;
        let result = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
        result = (result + Math.imul(result ^ (result >>> 7), 61 | result)) ^ result;
        return ((result ^ (result >>> 14)) >>> 0) / (2 ** 32);
    }

    /** @param {number} limit */
    integer (limit) {
        return Math.floor(this.random() * limit);
    }

    /** @param {number} probability */
    chance (probability) {
        return this.random() < probability;
    }

    /**
     * @template T
     * @param {T[]} options
     * @returns {T}
     */
    pick (options) {
        return options[this.integer(options.length)];
    }

    // --- Inputs. depth is how many blocks can be inside of each other. ---

    leaf () {
        if (this.arguments.length > 0 && this.chance(0.3)) return argument(this.pick(this.arguments));
        return this.chance(0.5) ? variable(this.pick(VARIABLES)) : this.pick(VALUES);
    }

    /** @param {number} depth */
    pausingInput (depth) {
        const input = () => this.any(depth - 1);
        const FRAMES = this.integer(3);
        return this.pick([
            () => block('test_report', {A: input()}),
            () => block('test_promiseReport', {A: input(), FRAMES}),
            () => block('test_yieldReport', {N: FRAMES}),
            () => {
                const {code, names} = this.pick(this.procedures);
                return call(code, ...names.map(input));
            }
        ])();
    }

    /** @param {number} depth */
    number (depth) {
        if (depth <= 0 || this.chance(0.25)) return this.leaf();
        if (this.chance(this.pauses)) return this.pausingInput(depth);
        const input = () => this.number(depth - 1);
        return this.pick([
            () => block('operator_add', {NUM1: input(), NUM2: input()}),
            () => block('operator_subtract', {NUM1: input(), NUM2: input()}),
            () => block('operator_multiply', {NUM1: input(), NUM2: input()}),
            () => block('operator_divide', {NUM1: input(), NUM2: input()}),
            () => block('operator_mod', {NUM1: input(), NUM2: input()}),
            () => block('operator_mod', {NUM1: input(), NUM2: this.pick([1, 3, 8, 360, 0.5, -3])}),
            () => block('operator_round', {NUM: input()}),
            () => block('operator_random', {FROM: input(), TO: input()}),
            () => block('operator_mathop', {NUM: input()}, {
                OPERATOR: this.pick(['abs', 'floor', 'ceiling', 'sqrt', 'sin', 'cos', 'tan', 'atan', 'ln', 'e ^', '10 ^'])
            }),
            () => block('operator_length', {STRING: this.any(depth - 1)}),
            () => block('data_itemnumoflist', {ITEM: this.any(depth - 1)}, {LIST: this.pick(LISTS)}),
            () => block('data_lengthoflist', {}, {LIST: this.pick(LISTS)}),
            () => block(this.pick(['motion_xposition', 'motion_yposition', 'motion_direction', 'looks_size']))
        ])();
    }

    /** @param {number} depth */
    condition (depth) {
        const input = () => this.any(depth - 1);
        const inner = () => this.condition(depth - 1);
        const comparisons = ['operator_equals', 'operator_lt', 'operator_gt'];
        if (depth <= 0) return block(this.pick(comparisons), {OPERAND1: this.leaf(), OPERAND2: this.leaf()});
        return this.pick([
            () => block(this.pick(comparisons), {OPERAND1: input(), OPERAND2: input()}),
            () => block('operator_and', {OPERAND1: inner(), OPERAND2: inner()}),
            () => block('operator_or', {OPERAND1: inner(), OPERAND2: inner()}),
            () => block('operator_not', {OPERAND: inner()}),
            () => block('operator_contains', {STRING1: input(), STRING2: this.leaf()}),
            () => block('data_listcontainsitem', {ITEM: input()}, {LIST: this.pick(LISTS)}),
            () => block('test_isTrue', {A: input()})
        ])();
    }

    /** @param {number} depth */
    any (depth) {
        if (depth <= 0 || this.chance(0.3)) return this.leaf();
        if (this.chance(this.pauses)) return this.pausingInput(depth);
        if (this.chance(0.5)) return this.number(depth);
        return this.pick([
            () => block('operator_join', {STRING1: this.any(depth - 1), STRING2: this.any(depth - 1)}),
            () => block('operator_letter_of', {LETTER: this.number(depth - 1), STRING: this.any(depth - 1)}),
            () => block('data_itemoflist', {INDEX: this.index(depth - 1)}, {LIST: this.pick(LISTS)}),
            () => block('data_listcontents', {}, {LIST: this.pick(LISTS)}),
            () => this.condition(depth - 1)
        ])();
    }

    /** @param {number} depth */
    index (depth) {
        return this.chance(0.15) ? this.pick(['last', 'random', 'any', '0', '-1', '1.7']) : this.number(depth);
    }

    // --- Commands ---

    // Everything that could go on forever uses fuel and stops when there is none left.

    hasNoFuel () {
        return block('operator_lt', {OPERAND1: variable('fuel'), OPERAND2: 1});
    }

    useFuel () {
        return changeVariable('fuel', -1);
    }

    /**
     * Text must not get longer all the time.
     * @param {any} text
     * @param {any} reset
     */
    limit (text, reset) {
        const isLong = block('operator_gt', {OPERAND1: block('operator_length', {STRING: text}), OPERAND2: 300});
        return block('control_if', {CONDITION: isLong, SUBSTACK: [reset]});
    }

    /** @param {string} LIST */
    changeList (LIST) {
        const command = this.pick([
            () => addToList(LIST, this.any(2)),
            () => addToList(LIST, this.any(2)),
            () => block('data_replaceitemoflist', {INDEX: this.index(2), ITEM: this.any(2)}, {LIST}),
            () => block('data_insertatlist', {INDEX: this.index(1), ITEM: this.any(2)}, {LIST}),
            () => block('data_deleteoflist', {INDEX: this.chance(0.1) ? this.leaf() : this.index(1)}, {LIST})
        ])();
        return [command, this.limit(block('data_listcontents', {}, {LIST}), call(`clear ${LIST}`))];
    }

    pausingCommand () {
        const N = this.integer(3);
        return this.pick([
            () => block('control_wait', {DURATION: this.pick([0, 0.05, 0.1])}),
            () => block('control_wait_until', {CONDITION: this.condition(1)}),
            () => block('event_broadcastandwait', {BROADCAST_INPUT: this.pick(MESSAGES)}),
            () => block('test_promiseCommand', {FRAMES: N}),
            () => block('test_yields', {N}),
            () => block('test_yieldTicks', {N})
        ])();
    }

    /** @param {number} depth */
    controlCommand (depth) {
        const inner = () => this.stack(depth - 1);
        const loop = () => [this.useFuel(), ...inner()];
        return this.pick([
            () => block('control_if', {CONDITION: this.condition(2), SUBSTACK: inner()}),
            () => block('control_if_else', {CONDITION: this.condition(2), SUBSTACK: inner(), SUBSTACK2: inner()}),
            () => block('control_repeat', {TIMES: this.integer(5), SUBSTACK: loop()}),
            () => block('control_repeat', {
                TIMES: block('operator_mod', {NUM1: this.number(1), NUM2: 5}), SUBSTACK: loop()
            }),
            () => block('control_for_each', {VALUE: this.integer(5), SUBSTACK: loop()}, {VARIABLE: this.pick(VARIABLES)}),
            () => block('control_repeat_until', {
                CONDITION: block('operator_or', {OPERAND1: this.hasNoFuel(), OPERAND2: this.condition(1)}),
                SUBSTACK: loop()
            }),
            () => block('control_forever', {SUBSTACK: [
                block('control_if', {CONDITION: this.hasNoFuel(), SUBSTACK: [stop('this script')]}), ...loop()
            ]}),
            () => block('test_repeatBlock', {N: this.integer(4), SUBSTACK: loop()})
        ])();
    }

    /**
     * @param {number} depth
     * @returns {any[]}
     */
    command (depth) {
        if (this.chance(this.pauses)) return [this.pausingCommand()];
        if (depth > 0 && this.chance(0.3)) return [this.controlCommand(depth)];
        const name = this.pick(VARIABLES);
        return this.pick([
            () => [setVariable(name, this.any(3)), this.limit(variable(name), setVariable(name, 'cut'))],
            () => [setVariable(name, this.any(3)), this.limit(variable(name), setVariable(name, 'cut'))],
            () => [changeVariable(name, this.number(2))],
            () => this.changeList(this.pick(LISTS)),
            () => this.changeList(this.pick(LISTS)),
            () => [this.pick([
                () => block('motion_changexby', {DX: this.number(1)}),
                () => block('motion_gotoxy', {X: this.number(2), Y: this.number(2)}),
                () => block('motion_pointindirection', {DIRECTION: this.number(1)}),
                () => block('motion_movesteps', {STEPS: this.number(1)}),
                () => block('looks_setsizeto', {SIZE: this.number(1)})
            ])()],
            () => {
                const {code, names} = this.pick(this.procedures);
                return [call(code, ...names.map(() => this.any(2)))];
            },
            () => [this.pick([
                // Extensions can look at everything and change it.
                () => block('test_command', {A: this.any(2), B: this.any(1)}),
                () => block('test_setVariable', {NAME: name, VALUE: this.any(1)}),
                () => block('test_pushToList', {NAME: this.pick(LISTS), VALUE: this.any(1)}),
                () => block('test_reverseList', {NAME: this.pick(LISTS)})
            ])()],
            () => [block('event_broadcast', {BROADCAST_INPUT: this.pick(MESSAGES)})]
        ])();
    }

    /** @param {number} depth */
    stack (depth) {
        const result = [];
        for (let i = this.integer(3); i >= 0; i--) result.push(...this.command(depth));
        // Nothing can come after this.
        if (this.chance(0.05)) result.push(stop('this script'));
        return result;
    }

    // --- Projects ---

    makeProcedure ({code, names, warp}) {
        this.arguments = names;
        const body = [
            block('control_if', {CONDITION: this.hasNoFuel(), SUBSTACK: [returns(this.leaf())]}),
            this.useFuel(),
            ...this.stack(2),
            returns(this.any(2))
        ];
        this.arguments = [];
        return define(code, names, body, {warp});
    }

    /**
     * "delete all" has a known difference if this runs in an input of a block that uses the same list, see README.md of the
     * backend.
     * @param {string} LIST
     */
    makeClear (LIST) {
        return define(`clear ${LIST}`, [], [block('control_repeat', {
            TIMES: block('data_lengthoflist', {}, {LIST}),
            // With only the first block, WebAssembly would delete all at once and never check the warp timer.
            SUBSTACK: [block('data_deleteoflist', {INDEX: 'last'}, {LIST}), changeVariable('deleted', 1)]
        })], {warp: true});
    }

    generate () {
        this.procedures = Array.from({length: 2 + this.integer(3)}, (_, i) => {
            const names = ['a', 'b', 'c'].slice(0, this.integer(4));
            return {code: `block${i}${' %s'.repeat(names.length)}`, names, warp: this.chance(0.5)};
        });
        const scripts = [
            ...LISTS.map(list => this.makeClear(list)),
            ...this.procedures.map(procedure => this.makeProcedure(procedure))
        ];
        const hats = [flag(), flag(), ...MESSAGES.map(BROADCAST_OPTION => (
            block('event_whenbroadcastreceived', {}, {BROADCAST_OPTION})
        ))];
        for (const hat of hats) scripts.push([hat, ...this.stack(2), ...this.stack(2)]);
        const variables = prefix => Object.fromEntries(
            VARIABLES.filter(name => name.startsWith(prefix)).map(name => [name, this.leafValue()])
        );
        const list = () => Array.from({length: this.integer(8)}, () => this.leafValue());
        return project([
            {variables: {fuel: 40, deleted: 0, ...variables('g')}, lists: {G0: list()}, broadcasts: MESSAGES},
            {variables: variables('s'), lists: {S0: list()}, scripts}
        ]);
    }

    leafValue () {
        return this.pick(VALUES);
    }
}

/** Do rare things all the time. */
const stress = store => {
    // Leave and enter functions again whenever loops check whether that is necessary.
    store.loopBudget = 1;
    store.restartAlways = true;
    store.maxWrongGuesses = 1;
    store.shouldCollect = () => store.stringsMade > 0;
    // Extensions get proxies instead of arrays.
    store.maximumBudget = 0;
    store.moveBudget = 0;
    // Nothing can depend on what was in the memory before, or use it later.
    const {alloc, free} = store;
    store.alloc = function (bytes) {
        const address = alloc.call(this, bytes);
        this.U8.fill(0xab, address, address + this.sizeOf(address));
        return address;
    };
    store.free = function (address) {
        this.U8.fill(0xcd, address, address + this.sizeOf(address));
        free.call(this, address);
    };
};

/**
 * @param {number} seed
 * @returns {Promise<string|null>} The first difference between JavaScript and WebAssembly, or null
 */
const check = async seed => {
    const json = new ProjectGenerator(seed).generate();
    // Both have to check whether they are stuck at the same places, because the time never stops then.
    const options = {
        frames: 20, passes: [1, 3, 20][seed % 3], stuckBudget: 1, warpTimer: seed % 4 >= 2,
        prepareStore: store => {
            store.stuckBudget = 1;
            if (seed % 2 === 1) stress(store);
        }
    };
    const {difference} = await compare(json, options);
    return difference;
};

module.exports = {ProjectGenerator, check};

if (require.main === module) {
    const [first, count] = process.argv.slice(2).map(Number);
    (async () => {
        let differences = 0;
        for (let seed = first; seed < first + count; seed++) {
            const difference = await check(seed);
            if (difference === null) continue;
            differences++;
            log(`${seed}: ${difference}`);
        }
        log(`${differences} of ${count} projects are different`);
        process.exit(differences === 0 ? 0 : 1);
    })();
}
