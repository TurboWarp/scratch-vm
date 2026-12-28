/**
 * @fileoverview Run projects with the JavaScript backend and the WebAssembly backend of the compiler, and compare
 * everything after each frame.
 *
 * Projects are written with a few small helpers:
 *   block('operator_add', {NUM1: 1, NUM2: variable('a')})
 *   define('name %s', ['argument'], [...blocks], {warp: true}) and call('name %s', value)
 *   project([{variables: {a: 0}, lists: {l: []}, scripts: [[block('event_whenflagclicked'), ...blocks]]}])
 * The first target is the stage. IDs of variables and lists are the same as their names.
 */

const VirtualMachine = require('../../src/virtual-machine');
const jsexecute = require('../../src/compiler/jsexecute');
const BlockType = require('../../src/extension-support/block-type');
const vmLog = require('../../src/util/log');

// ---- Making projects ----

/**
 * @param {string} opcode
 * @param {Record<string, any>} [inputs] Values, blocks, or arrays of blocks
 * @param {Record<string, any>} [fields]
 * @param {any} [mutation]
 */
const block = (opcode, inputs = {}, fields = {}, mutation = null) => ({opcode, inputs, fields, mutation});

const variable = name => ({variable: name});
const setVariable = (name, value) => block('data_setvariableto', {VALUE: value}, {VARIABLE: name});
const changeVariable = (name, value) => block('data_changevariableby', {VALUE: value}, {VARIABLE: name});
const addToList = (list, value) => block('data_addtolist', {ITEM: value}, {LIST: list});
const argument = name => block('argument_reporter_string_number', {}, {VALUE: name});
const flag = () => block('event_whenflagclicked');
const stop = option => block('control_stop', {}, {STOP_OPTION: option}, {
    tagName: 'mutation', children: [], hasnext: String(option.startsWith('other'))
});

const argumentIds = code => (code.match(/%[sbn]/g) || []).map((_, i) => `input${i}`);
const call = (code, ...values) => {
    const ids = argumentIds(code);
    const inputs = {};
    values.forEach((value, i) => {
        inputs[ids[i]] = value;
    });
    return block('procedures_call', inputs, {}, {
        tagName: 'mutation', children: [], proccode: code, argumentids: JSON.stringify(ids), warp: 'false'
    });
};
const define = (code, names, blocks, {warp = false} = {}) => {
    const ids = argumentIds(code);
    const inputs = {};
    names.forEach((name, i) => {
        inputs[ids[i]] = {...argument(name), shadow: true};
    });
    const prototype = block('procedures_prototype', inputs, {}, {
        tagName: 'mutation',
        children: [],
        proccode: code,
        argumentids: JSON.stringify(ids),
        argumentnames: JSON.stringify(names),
        argumentdefaults: JSON.stringify(names.map(() => '')),
        warp: String(warp)
    });
    return [block('procedures_definition', {custom_block: {...prototype, shadow: true}}), ...blocks];
};
const returns = value => block('procedures_return', {VALUE: value});

const costume = {
    name: 'costume1',
    bitmapResolution: 1,
    dataFormat: 'svg',
    assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
    md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
    rotationCenterX: 0,
    rotationCenterY: 0
};

const convertScripts = scripts => {
    const result = {};
    let nextId = 0;
    const convertStack = (list, parent) => {
        let previous = null;
        let first = null;
        for (const item of list) {
            const id = convertBlock(item, previous || parent);
            if (previous) result[previous].next = id;
            else first = id;
            previous = id;
        }
        return first;
    };
    const convertBlock = (item, parent) => {
        const id = `b${nextId++}`;
        const converted = {
            opcode: item.opcode,
            next: null,
            parent,
            inputs: {},
            fields: {},
            shadow: !!item.shadow,
            topLevel: parent === null
        };
        if (converted.topLevel) converted.x = converted.y = 0;
        if (item.mutation) converted.mutation = item.mutation;
        result[id] = converted;
        for (const [name, value] of Object.entries(item.fields)) {
            const hasId = name === 'VARIABLE' || name === 'LIST' || name === 'BROADCAST_OPTION';
            converted.fields[name] = [String(value), hasId ? String(value) : null];
        }
        for (const [name, value] of Object.entries(item.inputs)) {
            if (Array.isArray(value)) {
                if (value.length) converted.inputs[name] = [2, convertStack(value, id)];
            } else if (name === 'BROADCAST_INPUT' && typeof value === 'string') {
                converted.inputs[name] = [1, [11, value, value]];
            } else if (value === null || typeof value !== 'object') {
                converted.inputs[name] = [1, [10, String(value)]];
            } else if (value.variable) {
                converted.inputs[name] = [3, [12, value.variable, value.variable], [10, '']];
            } else {
                converted.inputs[name] = [value.shadow ? 1 : 2, convertBlock(value, id)];
            }
        }
        return id;
    };
    for (const script of scripts) convertStack(script, null);
    return result;
};

/**
 * @param {any[]} targets
 * @returns {any} project.json
 */
const project = targets => ({
    targets: targets.map((target, i) => ({
        isStage: i === 0,
        name: i === 0 ? 'Stage' : (target.name || `Sprite${i}`),
        variables: Object.fromEntries(Object.entries(target.variables || {}).map(([k, v]) => [k, [k, v]])),
        lists: Object.fromEntries(Object.entries(target.lists || {}).map(([k, v]) => [k, [k, v]])),
        broadcasts: Object.fromEntries((target.broadcasts || []).map(name => [name, name])),
        blocks: target.blocks || convertScripts(target.scripts || []),
        comments: {},
        currentCostume: 0,
        costumes: (target.costumes || ['costume1', 'costume2']).map(name => ({...costume, name})),
        sounds: [],
        volume: 100,
        layerOrder: i,
        ...(i === 0 ? {
            tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null
        } : {
            visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'
        })
    })),
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}
});

// ---- Extension with blocks that do unusual things ----

/**
 * Its opcodes start with "test_".
 */
class TestExtension {
    constructor (vm, log) {
        this.vm = vm;
        this.log = log;
        /** Promises that are resolved between frames, so that both backends see that at the same time. */
        this.waiting = [];
        this.edge = false;
        this.predicate = 0;
    }

    getInfo () {
        const any = {type: 'string', defaultValue: ''};
        return {
            id: 'test',
            name: 'Test',
            blocks: [
                {opcode: 'command', blockType: BlockType.COMMAND, text: 'command [A] [B]', arguments: {A: any, B: any}},
                {opcode: 'report', blockType: BlockType.REPORTER, text: 'report [A]', arguments: {A: any}},
                {opcode: 'reportRaw', blockType: BlockType.REPORTER, text: 'raw [KIND]', arguments: {KIND: any}},
                {opcode: 'isTrue', blockType: BlockType.BOOLEAN, text: 'true? [A]', arguments: {A: any}},
                {
                    opcode: 'promiseCommand', blockType: BlockType.COMMAND, text: 'wait [FRAMES] frames',
                    arguments: {FRAMES: any}
                },
                {
                    opcode: 'promiseReport', blockType: BlockType.REPORTER, text: 'report [A] after [FRAMES] frames',
                    arguments: {A: any, FRAMES: any}
                },
                {
                    opcode: 'rejects', blockType: BlockType.REPORTER, text: 'reject after [FRAMES] frames',
                    arguments: {FRAMES: any}
                },
                {opcode: 'yields', blockType: BlockType.COMMAND, text: 'yield [N] times', arguments: {N: any}},
                {opcode: 'yieldTicks', blockType: BlockType.COMMAND, text: 'yield [N] ticks', arguments: {N: any}},
                {opcode: 'yieldReport', blockType: BlockType.REPORTER, text: 'yield [N] times', arguments: {N: any}},
                {
                    opcode: 'getVariable', blockType: BlockType.REPORTER, text: 'variable [NAME]',
                    arguments: {NAME: any}
                },
                {
                    opcode: 'setVariable', blockType: BlockType.COMMAND, text: 'set [NAME] to [VALUE]',
                    arguments: {NAME: any, VALUE: any}
                },
                {
                    opcode: 'pushToList', blockType: BlockType.COMMAND, text: 'push [VALUE] to [NAME]',
                    arguments: {NAME: any, VALUE: any}
                },
                {opcode: 'reverseList', blockType: BlockType.COMMAND, text: 'reverse [NAME]', arguments: {NAME: any}},
                {opcode: 'throws', blockType: BlockType.COMMAND, text: 'throw if [A]', arguments: {A: any}},
                {opcode: 'deleteClones', blockType: BlockType.COMMAND, text: 'delete clones'},
                {opcode: 'startHats', blockType: BlockType.COMMAND, text: 'start hats'},
                {opcode: 'stopThread', blockType: BlockType.COMMAND, text: 'stop script'},
                {
                    opcode: 'ifBlock', blockType: BlockType.CONDITIONAL, text: 'if [A]', branchCount: 2,
                    arguments: {A: any}
                },
                {
                    opcode: 'repeatBlock', blockType: BlockType.LOOP, text: 'repeat [N]', branchCount: 1,
                    arguments: {N: any}
                },
                {opcode: 'whenEvent', blockType: BlockType.EVENT, text: 'when event', isEdgeActivated: false},
                {
                    opcode: 'whenEdge', blockType: BlockType.HAT, text: 'when [A] becomes true', isEdgeActivated: true,
                    arguments: {A: any}
                },
                {
                    opcode: 'whenPredicate', blockType: BlockType.HAT, text: 'when [A]', isEdgeActivated: false,
                    arguments: {A: any}
                }
            ]
        };
    }

    command (args) {
        this.log.push(['command', args.A, args.B]);
    }
    report (args) {
        return args.A;
    }
    reportRaw (args) {
        this.log.push(['reportRaw', args.KIND]);
        return {
            undefined: void 0, null: null, object: {a: 1}, array: [1, 2], empty: [], nan: NaN, zero: -0, true: true
        }[args.KIND];
    }
    isTrue (args) {
        this.log.push(['isTrue', args.A]);
        return String(args.A) === 'true';
    }
    wait (frames, finish) {
        if (!(frames > 0)) return finish();
        return new Promise((resolve, reject) => {
            this.waiting.push({frames: Math.min(5, frames), run: () => {
                try {
                    resolve(finish());
                } catch (e) {
                    reject(e);
                }
            }});
        });
    }
    promiseCommand (args) {
        return this.wait(+args.FRAMES, () => {});
    }
    promiseReport (args) {
        return this.wait(+args.FRAMES, () => args.A);
    }
    rejects (args) {
        return this.wait(+args.FRAMES || 1, () => {
            throw new Error('rejected');
        });
    }
    yields (args, util) {
        if (typeof util.stackFrame.left === 'undefined') util.stackFrame.left = Math.min(+args.N || 0, 5);
        if (util.stackFrame.left-- > 0) util.yield();
    }
    yieldTicks (args, util) {
        if (typeof util.stackFrame.left === 'undefined') util.stackFrame.left = Math.min(+args.N || 0, 5);
        if (util.stackFrame.left-- > 0) util.yieldTick();
    }
    yieldReport (args, util) {
        this.yields(args, util);
        return util.stackFrame.left;
    }
    getVariable (args, util) {
        const found = util.target.lookupVariableByNameAndType(String(args.NAME), '') ||
            util.target.lookupVariableByNameAndType(String(args.NAME), 'list');
        if (!found) return 'nothing';
        return Array.isArray(found.value) ? found.value.join() : found.value;
    }
    setVariable (args, util) {
        const found = util.target.lookupVariableByNameAndType(String(args.NAME), '');
        if (found) found.value = args.VALUE;
    }
    pushToList (args, util) {
        const found = util.target.lookupVariableByNameAndType(String(args.NAME), 'list');
        if (found) found.value.push(args.VALUE);
    }
    reverseList (args, util) {
        const found = util.target.lookupVariableByNameAndType(String(args.NAME), 'list');
        if (found) found.value.reverse();
    }
    throws (args) {
        if (String(args.A) === 'true') throw new Error('from extension');
    }
    deleteClones () {
        const {runtime} = this.vm;
        for (const target of runtime.targets.filter(i => !i.isOriginal)) {
            runtime.disposeTarget(target);
            runtime.stopForTarget(target);
        }
    }
    startHats (args, util) {
        util.startHats('test_whenEvent');
        util.startHats('test_whenPredicate');
    }
    stopThread (args, util) {
        util.stopThisScript();
    }
    ifBlock (args) {
        return String(args.A) === 'true' ? 1 : 2;
    }
    repeatBlock (args, util) {
        if (typeof util.stackFrame.left === 'undefined') util.stackFrame.left = Math.min(+args.N || 0, 10);
        if (util.stackFrame.left-- > 0) util.startBranch(1, true);
    }
    whenEdge (args) {
        return String(args.A) === 'true';
    }
    whenPredicate () {
        return this.predicate++ % 2 === 0;
    }

    /** Resolve promises. */
    endFrame () {
        const ready = this.waiting.filter(i => --i.frames <= 0);
        this.waiting = this.waiting.filter(i => i.frames > 0);
        for (const {run} of ready) run();
    }
}

// ---- Running them ----

/** How often scripts look whether they are stuck while warpTimer is on. Normally 100. */
let stuckBudget = 100;
const originalIsStuck = jsexecute.runtimeFunctions.isStuck;
jsexecute.runtimeFunctions.isStuck = () => originalIsStuck().replace('stuckCounter === 100', `stuckCounter === ${stuckBudget}`);

const readTarget = target => {
    const result = {
        name: target.getName(),
        isOriginal: target.isOriginal,
        x: target.x,
        y: target.y,
        size: target.size,
        direction: target.direction,
        visible: target.visible,
        costume: target.currentCostume
    };
    for (const effect of Object.keys(target.effects)) result[`effect ${effect}`] = target.effects[effect];
    for (const [id, data] of Object.entries(target.variables)) {
        if (data.type === 'broadcast_msg') continue;
        if (data.type === 'list') result[`list ${id}`] = data.peek().slice();
        else result[`variable ${id}`] = data.value;
    }
    return result;
};

/**
 * @typedef Options
 * @property {number} [frames]
 * @property {number} [passes] How many times per frame each script runs until it pauses. Fewer if the screen changes.
 * @property {boolean} [warpTimer] Scripts that are stuck pause.
 * @property {number} [stuckBudget] How often they look at the time.
 * @property {(store: any) => void} [prepareStore] Change something before the first script gets compiled
 * @property {(vm: any, frame: number) => void} [beforeFrame]
 * @property {boolean} [mustUseWasm] Complain about scripts that are compiled to JavaScript because WebAssembly doesn't
 *   support something. Mistakes like invalid modules are always reported.
 * @property {number} [maximumListLength] Stop when a list gets longer than this
 */

/**
 * Scripts that can't be compiled to WebAssembly run as JavaScript, so without this, tests would not notice mistakes.
 * @param {boolean} mustUseWasm
 * @returns {{problems: string[], stop: () => void}}
 */
const watchLog = mustUseWasm => {
    const problems = [];
    const old = {};
    for (const level of ['error', 'warn', 'info']) {
        old[level] = vmLog[level];
        vmLog[level] = (...args) => {
            const isProblem = level !== 'info' || mustUseWasm;
            if (isProblem && String(args[0]).startsWith('wasm: compiling to JavaScript instead')) {
                problems.push(args.join(' '));
            }
            return old[level].apply(vmLog, args);
        };
    }
    return {problems, stop: () => Object.assign(vmLog, old)};
};

/**
 * @param {any} json From project()
 * @param {boolean} useWasm
 * @param {Options} options
 */
const run = async (json, useWasm, options = {}) => {
    const {
        frames = 20, passes = 1, warpTimer = false, prepareStore, beforeFrame, maximumListLength = 5000
    } = options;
    stuckBudget = options.stuckBudget || 100;

    const vm = new VirtualMachine();
    vm.setCompilerOptions({enabled: true, warpTimer, wasm: useWasm});
    const {runtime} = vm;
    const log = [];
    const extension = new TestExtension(vm, log);
    const service = vm.extensionManager._registerInternalExtension(extension);
    vm.extensionManager._loadedExtensions.set('test', service);

    // Everything that has something to do with time has to be the same in both.
    let time = 1000000;
    const realNow = Date.now;
    const realRandom = Math.random;
    let seed = 12345;
    const random = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
    };
    // Every frame runs all threads the same number of times. If scripts ask, a lot of time has passed.
    runtime.sequencer.passLimit = passes;
    runtime.sequencer.timer = {
        start () {},
        timeElapsed: () => 1000
    };
    runtime.currentStepTime = Infinity;
    let compileErrors = 0;
    vm.on('COMPILE_ERROR', (target, error) => {
        compileErrors++;
        log.push(['compile error', String(error)]);
        if (process.env.SHOW) console.log(error);
    });
    runtime.on('VISUAL_REPORT', data => {
        // Some IDs are random
        const ids = Object.keys(vm.editingTarget.blocks._blocks);
        log.push(['report', ids.indexOf(data.id), data.value]);
    });
    runtime.on('SAY', (target, type, text) => log.push(['say', target.getName(), text]));

    await vm.loadProject(JSON.parse(JSON.stringify(json)));
    if (useWasm) {
        const {getStore} = require('../../src/compiler/wasm');
        if (prepareStore) prepareStore(getStore(runtime));
    }

    const states = [];
    let isTooBig = false;
    const inFrame = callback => {
        Date.now = () => time;
        Math.random = random;
        try {
            callback();
        } catch (e) {
            if (process.env.SHOW) console.log(e);
            log.push(['error', e.message]);
        } finally {
            Date.now = realNow;
            Math.random = realRandom;
        }
    };
    const save = () => {
        states.push({
            targets: runtime.targets.map(readTarget),
            threads: runtime.threads.map(i => ({
                // Some IDs are random
                top: Object.keys(i.target.blocks._blocks).indexOf(i.topBlock),
                target: runtime.targets.indexOf(i.target),
                status: i.status
            })),
            log: log.slice(),
            counter: runtime.ext_scratch3_control._counter,
            monitors: Object.fromEntries(runtime._monitorState.values().filter(i => i.visible).map(i => [
                i.id, Array.isArray(i.value) ? i.value.slice() : i.value
            ]))
        });
        for (const target of runtime.targets) {
            for (const data of Object.values(target.variables)) {
                if (data.type === 'list' && data.peek().length > maximumListLength) isTooBig = true;
            }
        }
    };

    inFrame(() => vm.greenFlag());
    save();
    for (let i = 0; i < frames && !isTooBig; i++) {
        time += 1000 / 30;
        inFrame(() => {
            if (beforeFrame) beforeFrame(vm, i);
            runtime._step();
        });
        save();
        // Let promises resolve
        extension.endFrame();
        await new Promise(resolve => {
            setImmediate(resolve);
        });
    }
    try {
        states.push({saved: JSON.parse(vm.toJSON())});
    } catch (e) {
        states.push({saved: String(e)});
    }
    return {states, vm, isTooBig, compileErrors};
};

const show = value => {
    if (Object.is(value, -0)) return '-0';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'undefined') return 'undefined';
    const text = JSON.stringify(value);
    return text && text.length > 300 ? `${text.slice(0, 300)}...` : text;
};

/**
 * @returns {string|null} The first difference
 */
const difference = (a, b, path) => {
    if (Object.is(a, b)) return null;
    // WebAssembly stores numbers instead of their text if nothing in the project could notice that, see text-uses.js. If
    // JavaScript reads the list later, a number can have the text that the same number had in the project file.
    const isNumeric = value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
    if (
        (typeof a === 'string' || typeof b === 'string') &&
        isNumeric(a) && isNumeric(b) && Number.isFinite(+a) && Object.is(+a, +b)
    ) return null;
    if (Array.isArray(a) && Array.isArray(b)) {
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            const result = difference(a[i], b[i], `${path}[${i}]`);
            if (result) return result;
        }
        return null;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const result = difference(a[key], b[key], `${path}.${key}`);
            if (result) return result;
        }
        return null;
    }
    return `${path}: JavaScript ${show(a)}, WebAssembly ${show(b)}`;
};

/**
 * @param {any} json From project()
 * @param {Options} [options]
 * @returns {Promise<{difference: string|null, js: any, wasm: any}>}
 */
const compare = async (json, options = {}) => {
    const js = await run(json, false, options);
    const {problems, stop: stopWatching} = watchLog(Boolean(options.mustUseWasm));
    let wasm;
    try {
        wasm = await run(json, true, options);
    } finally {
        stopWatching();
    }
    if (problems.length > 0) return {difference: problems[0], js, wasm};
    let result = null;
    const count = Math.max(js.states.length, wasm.states.length);
    for (let i = 0; i < count && result === null; i++) {
        result = difference(js.states[i], wasm.states[i], `frame ${i}`);
    }
    return {difference: result, js, wasm};
};

module.exports = {
    block,
    variable,
    setVariable,
    changeVariable,
    addToList,
    argument,
    flag,
    stop,
    call,
    define,
    returns,
    project,
    run,
    compare
};
