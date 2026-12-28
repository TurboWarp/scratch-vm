const {test} = require('node:test');
const assert = require('node:assert');
const VM = require('../../src/index');
const Sprite = require('../../src/sprites/sprite');
const RenderedTarget = require('../../src/sprites/rendered-target');
const {WasmRenderedTarget, isPenStateAttached} = require('../../src/compiler/wasm/target');
const {getStore} = require('../../src/compiler/wasm');
const Mouse = require('../../src/io/mouse');
const {block, variable, setVariable, flag, project, define, call} = require('../fixtures/wasm-compare');
const L = require('../../src/compiler/wasm/layout');

// runtime._step() uses this if there is a renderer.
global.document = global.document || {hidden: false};

/** Just enough of a renderer for moving and drawing lines */
class TestRenderer {
    constructor () {
        this._xRight = 240;
        this._yTop = 180;
        this.useHighQualityRender = false;
        this.skinVersion = 1;
        this._allDrawables = [];
        this._allSkins = [{renderQuality: 1}];
        this.lines = [];
        this.slowLines = 0;
        this.canDrawPenLines = () => true;
    }
    setLayerGroupOrdering () {}
    createDrawable () {
        const drawable = {
            position: [0, 0],
            _position: [0, 0],
            _direction: 90,
            _scale: [100, 100],
            _skin: null,
            enabledEffects: 0,
            _uniforms: {},
            _highQuality: false,
            reach: 10,
            getFenceReach: () => drawable.reach,
            isProvablyUnfenced: (x, y) => Math.abs(x) <= 240 + drawable.reach && Math.abs(y) <= 180 + drawable.reach,
            setPosition: (x, y) => {
                drawable.position = drawable._position = [x, y];
            },
            setConvexHullDirty: () => {},
            // Like a square with a side of 20
            getFenceShape: shape => {
                shape.set([drawable._scale[0] / 10, drawable._scale[1] / 10, 0, 0]);
                return true;
            }
        };
        this._allDrawables.push(drawable);
        return this._allDrawables.length - 1;
    }
    createPenSkin () {
        return 0;
    }
    updateDrawableSkinId (id, skinId) {
        this._allDrawables[id]._skin = this._allSkins[skinId];
    }
    hasNormalFencing () {
        return this.getFencedPositionOfDrawable === TestRenderer.prototype.getFencedPositionOfDrawable;
    }
    hasNormalFenceBounds () {
        return true;
    }
    updateDrawablePosition () {}
    penClear () {}
    draw () {}
    updateDrawableDragging () {}
    destroyDrawable () {}
    destroySkin () {}
    getCurrentSkinSize () {
        return [40, 40];
    }
    updateDrawableVisible () {}
    updateDrawableEffect () {}
    updateDrawableDirectionScale (id, direction, scale) {
        this._allDrawables[id]._direction = direction;
        this._allDrawables[id]._scale = scale;
    }
    getFencedPositionOfDrawable () {
        return [1, 2];
    }
    penPoint () {
        this.slowLines++;
    }
    penLine () {
        this.slowLines++;
    }
    penLines (skin, data, start, end) {
        this.lines.push(...data.slice(start, end));
    }
}

const setup = wasm => {
    const vm = new VM();
    const renderer = new TestRenderer();
    vm.runtime.attachRenderer(renderer);
    vm.setCompilerOptions({wasm});
    vm.extensionManager.loadExtensionIdSync('pen');
    const sprite = new Sprite(null, vm.runtime);
    sprite.costumes = [{name: 'costume', skinId: 0}];
    const target = sprite.createClone();
    vm.runtime.addTarget(target);
    return {vm, runtime: vm.runtime, renderer, target};
};

/** The JavaScript functions that WebAssembly calls */
const helper = (runtime, name) => {
    const {helpers} = require('../../src/compiler/wasm/motion-helpers');
    const store = getStore(runtime);
    return helpers[name].make({store, runtime, target: T => store.targets[store.I32[T >>> 2]].target});
};

test('class depends on the option', () => {
    assert.ok(!(setup(false).target instanceof WasmRenderedTarget));
    const {target} = setup(true);
    assert.ok(target instanceof WasmRenderedTarget);
    assert.ok(target instanceof RenderedTarget);
    assert.strictEqual(target.direction, 90);
    assert.strictEqual(target.visible, true);
    assert.strictEqual(target.onTargetMoved, null);
});

test('targets from before the option was switched on are converted', () => {
    const {runtime, target} = setup(false);
    target.x = 12;
    target.size = 50;
    target.visible = false;
    getStore(runtime).getTarget(target);
    assert.ok(target instanceof WasmRenderedTarget);
    assert.strictEqual(target.x, 12);
    assert.strictEqual(target.size, 50);
    assert.strictEqual(target.visible, false);
});

test('properties survive changes of the memory', () => {
    const {runtime, target} = setup(true);
    const store = getStore(runtime);
    target.x = -3.5;
    target.currentCostume = 7;
    const {address} = store.getTarget(target);
    assert.strictEqual(target.x, -3.5);
    store.alloc(store.memory.buffer.byteLength);
    assert.strictEqual(target.x, -3.5);
    // Only the memory of clones is freed
    target.isOriginal = false;
    store.removeTarget(target);
    store.cleanUp();
    store.I32.fill(-1, address >>> 2, (address >>> 2) + 40);
    assert.strictEqual(target.x, -3.5);
    assert.strictEqual(target.currentCostume, 7);
});

test('pen state', () => {
    const {runtime, target} = setup(true);
    const store = getStore(runtime);
    const pen = runtime.ext_pen;
    const {address} = store.getTarget(target);
    pen._setPenColorToColor('#ff8000', target);
    const before = JSON.stringify(pen._getPenState(target));
    assert.ok(!store.motion.preparePen(target, address), 'the quality of the pen layer is not known yet');
    pen._getPenLayerID();
    assert.ok(store.motion.preparePen(target, address));
    const state = pen._getPenState(target);
    assert.ok(isPenStateAttached(target, state));
    assert.strictEqual(JSON.stringify(state), before);
    state.penAttributes.color4f[0] = 0.25;
    assert.strictEqual(state.penAttributes.color4f[0], 0.25);
    assert.strictEqual(state.penAttributes, state.penAttributes);

    // An extension replaces it
    target.setCustomState('Scratch.pen', JSON.parse(before));
    assert.ok(!isPenStateAttached(target, pen._getPenState(target)));
    assert.ok(!isPenStateAttached(target, state));
    assert.strictEqual(state.penAttributes.color4f[0], 0.25);
    assert.ok(store.motion.preparePen(target, address));
    assert.strictEqual(JSON.stringify(pen._getPenState(target)), before);

    // Clones get a copy
    pen._penDown(target);
    const clone = target.makeClone();
    assert.strictEqual(pen._getPenState(clone).penDown, true);
    assert.strictEqual(clone.onTargetMoved, pen._onTargetMoved);
});

test('pen states of clones', () => {
    const {runtime, target} = setup(true);
    const store = getStore(runtime);
    const pen = runtime.ext_pen;
    const {address} = store.getTarget(target);
    pen._getPenLayerID();
    pen._setPenColorToColor('#ff8000', target);
    pen._setPenSizeTo(7, target);
    pen._penDown(target);
    const normal = target.makeClone();
    assert.ok(!isPenStateAttached(normal, pen._getPenState(normal)));
    assert.ok(store.motion.preparePen(target, address));
    const expected = JSON.stringify(pen._getPenState(target));
    assert.strictEqual(JSON.stringify(pen._getPenState(normal)), expected);

    const clone = target.makeClone();
    const state = pen._getPenState(clone);
    assert.ok(isPenStateAttached(clone, state));
    assert.strictEqual(JSON.stringify(state), expected);
    assert.strictEqual(clone.onTargetMoved, pen._onTargetMoved);
    // Colors are calculated later
    store.I32[(address + L.PEN_IS_LAZY) >>> 2] = L.PEN_LAZY_COLOR4F;
    store.F64[(address + L.PEN_COLOR) >>> 3] = 50;
    const second = target.makeClone();
    assert.strictEqual(JSON.stringify(pen._getPenState(second)), JSON.stringify(pen._getPenState(target)));
    // They are independent
    state.penAttributes.color4f[0] = 0.25;
    state.penAttributes.diameter = 3;
    state.penDown = false;
    assert.strictEqual(state.penAttributes.color4f, state.penAttributes.color4f);
    assert.ok(Array.isArray(state.penAttributes.color4f));
    assert.strictEqual(state.penAttributes.color4f[0], 0.25);
    assert.strictEqual(pen._getPenState(target).penAttributes.diameter, 7);
    assert.strictEqual(pen._getPenState(target).penDown, true);
    // Moving to other memory
    const {address: cloneAddress} = store.getTarget(clone);
    assert.ok(store.motion.preparePen(clone, cloneAddress));
    assert.strictEqual(store.F64[(cloneAddress + L.PEN_DIAMETER) >>> 3], 3);
    store.removeTarget(clone);
    store.cleanUp();
    assert.strictEqual(state.penAttributes.diameter, 3);
    assert.strictEqual(state.penAttributes.color4f[0], 0.25);
    // An extension replaces it or a part of it
    const third = target.makeClone();
    const thirdState = pen._getPenState(third);
    thirdState.penAttributes = {color4f: [0, 1, 0, 1], diameter: 5};
    assert.strictEqual(thirdState.penAttributes.color4f[1], 1);
    third.setCustomState('Scratch.pen', JSON.parse(expected));
    assert.strictEqual(thirdState.penAttributes.diameter, 5);
    assert.strictEqual(JSON.stringify(pen._getPenState(third)), expected);
    // Something was added
    pen._getPenState(target).added = 1;
    assert.strictEqual(pen._getPenState(target.makeClone()).added, 1);
});

test('things that WebAssembly must not do by itself', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const setXY = helper(runtime, 'setXYSlow');
    renderer.hasNormalFencing = () => false;
    store.motion.checkFunctions();
    assert.strictEqual(setXY(address, 5, 6), 1);
    assert.strictEqual(target.x, 0, 'left to WebAssembly');

    assert.strictEqual(setXY(address, 1000, 0), 0);
    assert.strictEqual(target.x, 1, 'fenced');

    target.dragging = true;
    assert.strictEqual(setXY(address, 5, 6), 0);
    assert.strictEqual(target.x, 1);
    target.dragging = false;
    assert.strictEqual(setXY(address, 5, 6), 1);

    let changes = 0;
    target.onTargetVisualChange = () => changes++;
    assert.strictEqual(setXY(address, 5, 6), 0);
    assert.strictEqual(changes, 1);
    target.onTargetVisualChange = null;

    let moves = 0;
    target.onTargetMoved = () => moves++;
    assert.strictEqual(setXY(address, 5, 6), 0);
    assert.strictEqual(moves, 1);
    target.onTargetMoved = null;
    assert.strictEqual(setXY(address, 5, 6), 1);

    renderer._allDrawables[target.drawableID].fenceReachListener.onFenceReachChanged();
    renderer._allDrawables[target.drawableID].reach = -300;
    assert.strictEqual(setXY(address, 5, 6), 0);
    runtime.setRuntimeOptions({fencing: false});
    store.motion.checkSettings();
    assert.strictEqual(setXY(address, 5000, 6), 1);
});

test('functions replaced by extensions', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const pen = runtime.ext_pen;
    const setXY = helper(runtime, 'setXYSlow');
    pen._penDown(target);
    assert.strictEqual(setXY(address, 5, 6), 1);

    const original = pen._onTargetMoved;
    let calls = 0;
    pen._onTargetMoved = (...args) => {
        calls++;
        original(...args);
    };
    target.onTargetMoved = pen._onTargetMoved;
    store.motion.checkFunctions();
    const linesBefore = renderer.slowLines;
    assert.strictEqual(setXY(address, 5, 6), 0);
    assert.strictEqual(calls, 1);
    assert.strictEqual(renderer.slowLines, linesBefore + 1);
    pen._onTargetMoved = original;
    target.onTargetMoved = null;
    store.motion.checkFunctions();
    assert.strictEqual(setXY(address, 7, 8), 1);

    const {setXY: originalSetXY} = RenderedTarget.prototype;
    RenderedTarget.prototype.setXY = function (...args) {
        calls++;
        originalSetXY.apply(this, args);
    };
    store.motion.checkFunctions();
    assert.strictEqual(setXY(address, 7, 8), 0);
    assert.strictEqual(calls, 2);
    RenderedTarget.prototype.setXY = originalSetXY;
});

test('text bubbles', () => {
    const {runtime, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const isSilent = () => store.I32[(address + L.TARGET_IS_SILENT) >>> 2] !== 0;
    const looks = runtime.ext_scratch3_looks;
    assert.ok(!isSilent());
    assert.ok(store.motion.prepareSilent(target, address));
    assert.ok(isSilent());

    // Hidden sprites remember what they say until they are shown.
    target.setVisible(false);
    looks._updateBubble(target, 'say', 'hello');
    assert.strictEqual(looks._getBubbleState(target).text, 'hello');
    assert.ok(!isSilent());
    assert.ok(!store.motion.prepareSilent(target, address));

    looks._updateBubble(target, 'say', '');
    assert.ok(store.motion.prepareSilent(target, address));
    target.setCustomState('Scratch.looks', {text: 'hello'});
    assert.ok(!isSilent());
});

test('names of costumes', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    renderer.hasNormalFencing = () => true;
    renderer.hasNormalFenceBounds = () => true;
    target._drawable._skin = renderer._allSkins[0];
    store.motion.checkFunctions();
    const remembered = () => {
        const costumes = store.I32[(address + L.TARGET_COSTUMES) >>> 2];
        return costumes === 0 ? 0 : store.I32[(costumes + L.COSTUMES_FIRST + L.COSTUME_NAME) >>> 2];
    };
    const load = helper(runtime, 'loadCostumeName');
    load(address);
    assert.strictEqual(store.read(L.RESULT), 'costume');
    assert.notStrictEqual(remembered(), 0);
    store.collect();
    assert.strictEqual(remembered(), 0);

    load(address);
    assert.notStrictEqual(remembered(), 0);
    target.renameCostume(0, 'other');
    assert.strictEqual(remembered(), 0);
    load(address);
    assert.strictEqual(store.read(L.RESULT), 'other');
});

test('quality of the pen layer', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    renderer._allSkins.push({renderQuality: 2});
    renderer.createPenSkin = () => 1;
    helper(runtime, 'penSetSizeSlow')(address, 4, 0);
    assert.strictEqual(store.I32[(address + L.PEN_READY) >>> 2], 0);
    helper(runtime, 'penDownSlow')(address);
    assert.strictEqual(store.I32[(address + L.PEN_READY) >>> 2], 1);
    assert.strictEqual(store.F64[L.PEN_QUALITY >>> 3], 2);
    assert.strictEqual(target.getCustomState('Scratch.pen').penAttributes.diameter, 4);
});

test('extensions can keep the pen state', () => {
    const {runtime, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const pen = runtime.ext_pen;
    pen._getPenLayerID();
    const state = pen._getPenState(target);
    const {penAttributes} = state;
    const {color4f} = penAttributes;
    state.added = 42;
    const before = JSON.stringify(state);
    assert.ok(store.motion.preparePen(target, address));
    assert.strictEqual(pen._getPenState(target), state);
    assert.strictEqual(state.penAttributes, penAttributes);
    assert.strictEqual(penAttributes.color4f, color4f);
    assert.ok(Array.isArray(color4f));
    assert.strictEqual(JSON.stringify(state), before);
    assert.strictEqual(JSON.stringify({...state}), before);

    store.alloc(store.memory.buffer.byteLength);
    color4f[1] = 0.75;
    assert.strictEqual(store.F64[(address + L.PEN_COLOR4F + 8) >>> 3], 0.75);
    store.F64[(address + L.PEN_COLOR4F + 8) >>> 3] = 0.5;
    assert.deepStrictEqual([...color4f], [0, 0.5, 1, 1]);
    assert.strictEqual(color4f.length, 4);

    const newColor = [1, 0, 0, 1];
    penAttributes.color4f = newColor;
    assert.strictEqual(penAttributes.color4f, newColor);
    assert.strictEqual(store.F64[(address + L.PEN_COLOR4F) >>> 3], 1);
    state.penAttributes = {color4f: [0, 0.25, 0, 1], diameter: 9};
    assert.strictEqual(store.F64[(address + L.PEN_DIAMETER) >>> 3], 9);
    assert.strictEqual(store.F64[(address + L.PEN_COLOR4F + 8) >>> 3], 0.25);
    assert.deepStrictEqual(penAttributes, {color4f: [1, 0, 0, 1], diameter: 1});
});

test('functions that are replaced after sprites have moved', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const setXY = helper(runtime, 'setXYSlow');
    const reach = () => store.F64[(address + L.TARGET_REACH_X) >>> 3];
    assert.strictEqual(setXY(address, 5, 6), 1);
    assert.strictEqual(setXY(address, 1000, 6), 2);
    assert.strictEqual(store.I32[(address + L.FENCE_READY) >>> 2], 1);

    // For all sprites
    renderer.getFencedPositionOfDrawable = () => [27, 0];
    store.motion.checkFunctions();
    assert.strictEqual(store.I32[(address + L.FENCE_READY) >>> 2], 0);
    assert.strictEqual(setXY(address, 1000, 6), 0);
    assert.strictEqual(target.x, 27);
    assert.strictEqual(setXY(address, 5, 6), 1);
    assert.notStrictEqual(reach(), -Infinity);
    assert.ok(!runtime.wasmHasForeignCode);

    // For one sprite. This is noticed right away.
    target.setXY = function (x, y) {
        this.x = x + 1;
        this.y = y;
    };
    assert.ok(runtime.wasmHasForeignCode);
    assert.strictEqual(reach(), -Infinity);
    assert.strictEqual(setXY(address, 5, 6), 0);
    assert.strictEqual(target.x, 6);
    delete target.setXY;
    assert.strictEqual(target.setXY, RenderedTarget.prototype.setXY);
    assert.strictEqual(setXY(address, 5, 6), 1);
});

test('costumes that are replaced without telling the sprite', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const {costumes} = target.sprite;
    renderer._allSkins.push({renderQuality: 1}, {renderQuality: 1});
    target.sprite.addCostumeAt({name: 'second', skinId: 1}, 1);
    const inMemory = () => store.I32[(address + L.TARGET_COSTUMES) >>> 2] !== 0;
    const prepare = () => store.motion.prepareSimple(target, address) && inMemory();
    target.updateAllDrawableProperties();
    assert.ok(prepare());
    costumes[1].skinId = 2;
    assert.ok(!inMemory());
    assert.strictEqual(costumes[1].skinId, 2);
    assert.ok(prepare());
    costumes[1].name = 'new name';
    assert.ok(!inMemory());
    assert.strictEqual(target.getCostumeIndexByName('new name'), 1);
    assert.strictEqual(JSON.stringify(costumes[1]), '{"name":"new name","skinId":2}');

    assert.ok(prepare());
    costumes.pop();
    store.motion.beforeFrame();
    assert.ok(!inMemory());
});

test('drawables that are stretched', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    target.updateAllDrawableProperties();
    const drawable = renderer._allDrawables[target.drawableID];
    const inMemory = () => {
        target.forgetReach();
        assert.ok(store.motion.prepareSimple(target, address));
        return store.I32[(address + L.TARGET_COSTUMES) >>> 2] !== 0;
    };
    assert.ok(inMemory());
    drawable._scale = [200, 100];
    assert.ok(!inMemory());
    drawable._scale = [100, 100];
    drawable._direction = 45;
    assert.ok(!inMemory());
    drawable._direction = 90;
    assert.ok(inMemory());
    drawable.fenceReachListener.onDirectionChanged();
    assert.strictEqual(store.I32[(address + L.TARGET_COSTUMES) >>> 2], 0);
});

test('mouse that is moved right before scripts run', () => {
    const {runtime} = setup(true);
    const store = getStore(runtime);
    store.usesMouse = true;
    const mouse = runtime.ioDevices.mouse;
    assert.ok(mouse instanceof Mouse);
    mouse.postData({x: 340, canvasWidth: 480});
    assert.strictEqual(store.F64[L.MOUSE_X >>> 3], 100);
    runtime.on('BEFORE_EXECUTE', () => {
        mouse._scratchX = 7;
    });
    runtime._step();
    assert.strictEqual(store.F64[L.MOUSE_X >>> 3], 7);
});

/**
 * Run a project with both compilers.
 * @param {any[]} blocks After the green flag
 * @param {(context: {vm: any, runtime: any, target: any, log: any[]}) => void} change What an extension does
 * @returns {Promise<any[]>} Values of variables before and after the change, and what was logged
 */
const runBoth = async (blocks, change) => {
    const results = [];
    for (const wasm of [false, true]) {
        const vm = new VM();
        const {runtime} = vm;
        vm.attachRenderer(new TestRenderer());
        vm.setCompilerOptions({wasm});
        vm.extensionManager.loadExtensionIdSync('pen');
        await vm.loadProject(project([
            {variables: {a: 0, b: 0, c: 0}},
            {scripts: [[flag(), ...blocks]]}
        ]));
        const [stage, target] = runtime.targets;
        const log = [];
        const run = () => {
            vm.greenFlag();
            runtime._step();
            log.push(...['a', 'b', 'c'].map(name => stage.variables[name].value), target.x, target.y);
        };
        run();
        change({vm, runtime, target, log});
        run();
        run();
        assert.strictEqual(!!runtime.wasmStore, wasm);
        results.push(log);
    }
    assert.deepStrictEqual(results[1], results[0]);
    return results[0];
};
const setX = x => block('motion_setx', {X: x});

test('listeners can use variables', async () => {
    const log = await runBoth([
        setVariable('a', 5),
        setX(20),
        setVariable('b', variable('a')),
        block('control_repeat', {TIMES: 3, SUBSTACK: [
            block('motion_changexby', {DX: 1}),
            block('data_changevariableby', {VALUE: 1}, {VARIABLE: 'c'})
        ]})
    ], ({runtime, target, log: values}) => {
        const {a, c} = runtime.targets[0].variables;
        target.onTargetMoved = () => {
            values.push(`${a.value} ${c.value}`);
            a.value = 'text';
            c.value *= 2;
        };
    });
    assert.ok(log.includes('5 1'));
    assert.ok(log.includes('text'));
});

test('functions of blocks that are replaced', async () => {
    await runBoth([
        setX(20),
        block('motion_movesteps', {STEPS: 10}),
        block('looks_changeeffectby', {CHANGE: 300}, {EFFECT: 'GHOST'}),
        block('looks_switchcostumeto', {COSTUME: 2}),
        block('pen_setPenColorToColor', {COLOR: variable('a')}),
        setVariable('a', '#ff00ff')
    ], ({runtime, target, log}) => {
        runtime.ext_scratch3_motion._moveSteps = (steps, self) => self.setXY(self.x, steps * 2);
        runtime.ext_scratch3_looks.clampEffect = (effect, value) => {
            log.push(effect, value);
            return value;
        };
        runtime.ext_scratch3_looks._setCostume = (self, costume) => log.push(self === target, costume);
        runtime.ext_pen._setPenColorToColor = color => log.push(color);
    });
});

test('extensions see the color after its parts were changed', async () => {
    const setParam = (name, value) => block('pen_setPenColorParamTo', {
        COLOR_PARAM: {...block('pen_menu_colorParam', {}, {colorParam: name}), shadow: true}, VALUE: value
    });
    await runBoth([
        setParam('color', 30), setParam('saturation', 60), setParam('brightness', 80), setParam('transparency', 25),
        block('data_changevariableby', {VALUE: 1}, {VARIABLE: 'a'})
    ], ({runtime, target, log}) => {
        const state = runtime.ext_pen._getPenState(target);
        const {penAttributes: {color4f}} = state;
        const note = () => log.push([...color4f], state.color, state.saturation, state.brightness, state._shade);
        // In both orders, and with changes that develop's pen extension doesn't notice
        const step = change => {
            runtime._step();
            runtime.greenFlag();
            runtime._step();
            change();
            note();
        };
        step(() => {});
        step(() => {
            color4f[1] = 0.125;
        });
        step(() => {
            state.transparency = 75;
        });
        step(() => {
            state.color = 10;
        });
        step(() => {
            state.saturation = NaN;
        });
    });
});

test('sprites with infinite size are not fenced', async () => {
    const vm = new VM();
    const {runtime} = vm;
    const renderer = new TestRenderer();
    vm.attachRenderer(renderer);
    vm.setCompilerOptions({wasm: true});
    vm.extensionManager.loadExtensionIdSync('pen');
    const goTo = (x, y) => [
        block('looks_switchcostumeto', {COSTUME: 1}),
        block('looks_setsizeto', {SIZE: 'Infinity'}),
        block('looks_switchcostumeto', {COSTUME: 2}),
        block('motion_gotoxy', {X: x, Y: y})
    ];
    await vm.loadProject(project([{variables: {a: 0}}, {scripts: [[
        flag(), block('control_repeat', {TIMES: 20, SUBSTACK: [
            ...goTo(-3000, 4000),
            ...goTo(block('operator_add', {NUM1: 5000, NUM2: variable('a')}), 0),
            block('data_changevariableby', {VALUE: 1}, {VARIABLE: 'a'})
        ]})
    ]]}]));
    renderer._allSkins = [0, 40].map(size => ({renderQuality: 1, size: [size, size], rotationCenter: [0, 0]}));
    renderer.getCurrentSkinSize = id => renderer._allDrawables[id]._skin.size;
    const target = runtime.targets[1];
    const [costume] = target.sprite.costumes;
    target.sprite.costumes = [{...costume, name: 'empty', skinId: 0}, {...costume, name: 'big', skinId: 1}];
    const drawable = renderer._allDrawables[target.drawableID];
    drawable.getFenceReach = () => (Number.isFinite(drawable._scale[0]) ? 10 : Infinity);
    target.updateAllDrawableProperties();

    const {motion} = getStore(runtime);
    const {prepareReach} = motion;
    let slow = 0;
    motion.prepareReach = function (...args) {
        slow++;
        return prepareReach.apply(this, args);
    };
    vm.greenFlag();
    for (let i = 0; i < 25; i++) runtime._step();
    assert.strictEqual(target.x, 5019);
    assert.strictEqual(target.y, 0);
    assert.strictEqual(target.size, Infinity);
    assert.ok(slow < 4, `${slow}`);
});

test('stamps', async () => {
    const results = [];
    for (const wasm of [false, true]) {
        const vm = new VM();
        const {runtime} = vm;
        const renderer = new TestRenderer();
        const stamps = [];
        let slowStamps = 0;
        renderer.canAddStamps = () => true;
        renderer.getStampRange = () => [40, 60];
        renderer.penStamp = (skinId, id) => {
            slowStamps++;
            const {_position: position, _direction, _scale: scale} = renderer._allDrawables[id];
            stamps.push([...position.map(Math.round), _direction, ...scale]);
        };
        renderer.penLinesAndStamps = (skinId, lines, start, end, records, first, count) => {
            const {F32, F64} = runtime.wasmStore;
            for (let word = first; count > 0; word += L.STAMP_SIZE >>> 2, count--) {
                const at = word << 2;
                stamps.push([
                    F32[(at + L.STAMP_X) >>> 2], F32[(at + L.STAMP_Y) >>> 2], F64[(at + L.STAMP_DIRECTION) >>> 3],
                    F32[(at + L.STAMP_SCALE_X) >>> 2], F32[(at + L.STAMP_SCALE_Y) >>> 2]
                ]);
            }
        };
        vm.attachRenderer(renderer);
        vm.setCompilerOptions({wasm});
        vm.extensionManager.loadExtensionIdSync('pen');
        const stamp = () => block('pen_stamp');
        await vm.loadProject(project([{}, {scripts: [[
            flag(), block('looks_setsizeto', {SIZE: 50}), setX(3.7), stamp(), setX(-20), stamp(),
            block('motion_pointindirection', {DIRECTION: -30}), stamp(),
            block('motion_setrotationstyle', {}, {STYLE: 'left-right'}), stamp(),
            // Outside of the range
            block('looks_setsizeto', {SIZE: 70}), stamp(), block('looks_setsizeto', {SIZE: 50}), stamp(), stamp()
        ]]}]));
        renderer._allSkins = [{renderQuality: 1, size: [40, 40], rotationCenter: [20, 20]}];
        const target = runtime.targets[1];
        for (const costume of target.sprite.costumes) costume.skinId = 0;
        target.updateAllDrawableProperties();
        vm.greenFlag();
        runtime._step();
        assert.strictEqual(stamps.length, 7);
        if (wasm) assert.ok(slowStamps < 4, `${slowStamps}`);
        results.push(stamps);
    }
    assert.deepStrictEqual(results[1], results[0]);
});

test('directions are remembered exactly', async () => {
    const {helpers} = require('../../src/compiler/wasm/blocks');
    const {calculateTurn} = helpers;
    let calculated = 0;
    helpers.calculateTurn = {
        ...calculateTurn,
        make: env => {
            const calculate = calculateTurn.make(env);
            return (turn, direction) => {
                calculated++;
                calculate(turn, direction);
            };
        }
    };
    const runIn = async wasm => {
        const vm = new VM();
        const {runtime} = vm;
        vm.attachRenderer(new TestRenderer());
        vm.setCompilerOptions({wasm});
        const walk = (times, angle) => block('control_repeat', {TIMES: times, SUBSTACK: [
            block('motion_turnright', {DEGREES: angle}),
            block('motion_movesteps', {STEPS: 1.1}),
            block('data_addtolist', {ITEM: block('motion_xposition')}, {LIST: 'places'}),
            block('data_addtolist', {ITEM: block('motion_yposition')}, {LIST: 'places'})
        ]});
        await vm.loadProject(project([{variables: {a: 0}, lists: {places: []}}, {scripts: [
            define('walk', [], [
                // Directions that repeat, then so many that they don't fit, and those that are special
                walk(720, 30), walk(1500, 7.123), walk(720, 45),
                block('motion_pointindirection', {DIRECTION: block('operator_multiply', {NUM1: -1, NUM2: 0})}),
                walk(3, 0), block('motion_pointindirection', {DIRECTION: 0}), walk(3, 0),
                walk(4, 180), walk(4, 1e-300), walk(4, variable('a'))
            ], {warp: true}),
            [flag(), call('walk')]
        ]}]));
        vm.greenFlag();
        for (let i = 0; i < 5; i++) runtime._step();
        return runtime.getTargetForStage().variables.places.value.slice();
    };
    try {
        const expected = await runIn(false);
        assert.strictEqual(calculated, 0);
        const actual = await runIn(true);
        assert.strictEqual(expected.length, 2 * (720 + 1500 + 720 + 18));
        assert.ok(actual.every((value, i) => Object.is(value, expected[i])));
        // Turning by 30 or 45 degrees only has a few directions.
        assert.ok(calculated > 100 && calculated < 1700, `${calculated}`);
    } finally {
        helpers.calculateTurn = calculateTurn;
    }
});

test('touching the edge', async () => {
    const {helpers} = require('../../src/compiler/wasm/blocks');
    const {touchingEdgeSlow} = helpers;
    let slow = 0;
    helpers.touchingEdgeSlow = {
        ...touchingEdgeSlow,
        make: env => {
            const isTouching = touchingEdgeSlow.make(env);
            return T => {
                slow++;
                return isTouching(T);
            };
        }
    };

    // Convex hulls in pixels of the skins, which are not symmetrical
    const hulls = [[[0, 0], [39, 10], [20, 30]], [[10, 5], [70, 20], [79, 59], [0, 40]]];
    class EdgeRenderer extends TestRenderer {
        hasNormalBounds () {
            return this.isNormal;
        }
        getHull (id) {
            const drawable = this._allDrawables[id];
            return drawable.isVisible ? hulls[this._allSkins.indexOf(drawable._skin)] : null;
        }
        updateDrawableVisible (id, visible) {
            const drawable = this._allDrawables[id];
            drawable.isVisible = visible;
            if (drawable.fenceReachListener) drawable.fenceReachListener.onHullChanged();
        }
        getBounds (id) {
            const {_skin: skin, _direction: direction, _scale: scale, _position: position} = this._allDrawables[id];
            const hull = this.getHull(id) || [[0, 0], [skin.size[0] - 1, skin.size[1] - 1]];
            const angle = (270 - direction) * Math.PI / 180;
            const points = hull.map(point => {
                const x = (skin.rotationCenter[0] - point[0] - 0.5) * scale[0] / 100;
                const y = (point[1] + 0.5 - skin.rotationCenter[1]) * scale[1] / 100;
                return [
                    position[0] + (x * Math.cos(angle)) - (y * Math.sin(angle)),
                    position[1] + (x * Math.sin(angle)) + (y * Math.cos(angle))
                ];
            });
            const xs = points.map(i => i[0]);
            const ys = points.map(i => i[1]);
            return {left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys)};
        }
    }

    const touching = block('sensing_touchingobject', {TOUCHINGOBJECTMENU: '_edge_'});
    const note = block('data_addtolist', {ITEM: touching}, {LIST: 'log'});
    const add = (a, b) => block('operator_add', {NUM1: a, NUM2: b});
    // Goes around close to the edge while it turns
    const walk = block('control_repeat', {TIMES: 100, SUBSTACK: [
        block('data_changevariableby', {VALUE: 1}, {VARIABLE: 'i'}),
        block('motion_turnright', {DEGREES: 17}),
        block('motion_gotoxy', {
            X: block('operator_multiply', {
                NUM1: 215, NUM2: block('operator_mathop', {NUM: add(variable('i'), 0.3)}, {OPERATOR: 'sin'})
            }),
            Y: block('operator_multiply', {
                NUM1: 150, NUM2: block('operator_mathop', {NUM: add(variable('i'), 0.3)}, {OPERATOR: 'cos'})
            })
        }),
        note
    ]});
    const style = name => block('motion_setrotationstyle', {}, {STYLE: name});
    const runIn = async (wasm, isNormal) => {
        slow = 0;
        const vm = new VM();
        const {runtime} = vm;
        const renderer = new EdgeRenderer();
        renderer.isNormal = isNormal;
        vm.attachRenderer(renderer);
        vm.setCompilerOptions({wasm});
        await vm.loadProject(project([{variables: {i: 0}, lists: {log: []}}, {scripts: [
            define('walk', [], [
                walk, block('looks_setsizeto', {SIZE: 150}), walk, block('looks_switchcostumeto', {COSTUME: 2}), walk,
                style('left-right'), walk, style('don\'t rotate'), walk, block('looks_switchcostumeto', {COSTUME: 1}), note,
                style('all around'), block('looks_hide'), note, block('looks_show'), note
            ], {warp: true}),
            [flag(), call('walk')]
        ]}]));
        renderer._allSkins = [[40, 30, 20, 10], [80, 60, 0, 60]].map(([width, height, x, y]) => ({
            renderQuality: 1, size: [width, height], rotationCenter: [x, y]
        }));
        const target = runtime.targets[1];
        const [costume] = target.sprite.costumes;
        target.sprite.costumes = [{...costume, name: 'small', skinId: 0}, {...costume, name: 'big', skinId: 1}];
        target.updateAllDrawableProperties();
        vm.greenFlag();
        for (let i = 0; i < 5; i++) runtime._step();
        return runtime.getTargetForStage().variables.log.value.slice();
    };
    try {
        const expected = await runIn(false, true);
        assert.strictEqual(expected.length, 503);
        const count = expected.filter(Boolean).length;
        assert.ok(count > 50 && count < 450, `${count}`);
        assert.deepStrictEqual(await runIn(true, true), expected);
        assert.ok(slow > 3 && slow < 15, `${slow}`);
        // Extensions can replace functions of the renderer.
        assert.deepStrictEqual(await runIn(true, false), expected);
        assert.strictEqual(slow, 503);
    } finally {
        helpers.touchingEdgeSlow = touchingEdgeSlow;
    }
});

test('touching sprites when only the drawable is visible or hidden', async () => {
    const {helpers} = require('../../src/compiler/wasm/blocks');
    const {touchingSpriteSlow} = helpers;
    let slow = 0;
    helpers.touchingSpriteSlow = {
        ...touchingSpriteSlow,
        make: env => {
            const isTouching = touchingSpriteSlow.make(env);
            return (...args) => {
                slow++;
                return isTouching(...args);
            };
        }
    };

    class TouchingRenderer extends TestRenderer {
        createDrawable () {
            const id = super.createDrawable();
            this._allDrawables[id]._visible = true;
            return id;
        }
        hasNormalTouching () {
            return true;
        }
        getTouchingRange () {
            return [0, Infinity];
        }
        updateDrawableVisible (id, visible) {
            const drawable = this._allDrawables[id];
            if (drawable._visible === visible) return;
            drawable._visible = visible;
            if (drawable.fenceReachListener) drawable.fenceReachListener.onVisibleChanged();
        }
        updateDrawablePosition (id, position) {
            this._allDrawables[id].setPosition(...position);
        }
        // Costumes are 40 pixels wide.
        isTouchingDrawables (id, candidates) {
            const drawable = this._allDrawables[id];
            return drawable._visible && candidates.some(i => {
                const other = this._allDrawables[i];
                return other._visible && Math.abs(other._position[0] - drawable._position[0]) < 40;
            });
        }
    }

    const QUESTIONS = 100;
    const run = async wasm => {
        slow = 0;
        const vm = new VM();
        const {runtime} = vm;
        const renderer = new TouchingRenderer();
        vm.attachRenderer(renderer);
        vm.setCompilerOptions({wasm});
        const touching = block('sensing_touchingobject', {TOUCHINGOBJECTMENU: 'Sprite2'});
        await vm.loadProject(project([{variables: {touching: '', count: 0}}, {scripts: [
            [flag(), block('control_forever', {SUBSTACK: [
                setVariable('touching', touching),
                // Scripts that change nothing only run once per frame.
                block('data_changevariableby', {VALUE: 1}, {VARIABLE: 'count'})
            ]})]
        ]}, {scripts: []}]));
        Object.assign(renderer._allSkins[0], {size: [40, 40], rotationCenter: [20, 20]});
        const [stage, asker, other] = runtime.targets;
        for (const target of [asker, other]) {
            target.sprite.costumes = [{...target.sprite.costumes[0], skinId: 0}];
            target.updateAllDrawableProperties();
        }
        vm.greenFlag();
        const results = [];
        // Ask so many times that WebAssembly remembers something again before the next change.
        runtime.sequencer.passLimit = QUESTIONS;
        runtime.currentStepTime = Infinity;
        const step = change => {
            if (change) change();
            runtime._step();
            results.push(stage.lookupVariableByNameAndType('touching', '').value);
        };
        other.setXY(10, 0);
        step();
        for (const target of [other, asker]) {
            const showDrawable = visible => renderer.updateDrawableVisible(target.drawableID, visible);
            // Extensions can do all of this. Only what the drawable is makes a difference.
            step(() => {
                target.visible = false;
            });
            step(() => target.setVisible(false));
            step(() => showDrawable(true));
            step(() => target.setVisible(true));
            step(() => showDrawable(false));
            step(() => showDrawable(true));
        }
        step(() => other.setXY(200, 0));
        return results;
    };
    try {
        const expected = await run(false);
        const changes = [true, false, true, true, false, true];
        assert.deepStrictEqual(expected, [true, ...changes, ...changes, false]);
        assert.deepStrictEqual(await run(true), expected);
        // It has to know some answers without JavaScript, or this doesn't test anything.
        assert.ok(slow > 0 && slow < (expected.length - 2) * QUESTIONS, `${slow} questions`);
    } finally {
        helpers.touchingSpriteSlow = touchingSpriteSlow;
    }
});
