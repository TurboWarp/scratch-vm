const {test} = require('node:test');
const assert = require('node:assert');
const VM = require('../../src/index');
const Sprite = require('../../src/sprites/sprite');
const RenderedTarget = require('../../src/sprites/rendered-target');
const {WasmRenderedTarget, WasmPenState} = require('../../src/compiler/wasm/target');
const {getStore} = require('../../src/compiler/wasm');
const L = require('../../src/compiler/wasm/layout');

/** Just enough of a renderer for moving and drawing lines */
class TestRenderer {
    constructor () {
        this._xRight = 240;
        this._yTop = 180;
        this.useHighQualityRender = false;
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
            reach: 10,
            getFenceReach: () => drawable.reach,
            isProvablyUnfenced: (x, y) => Math.abs(x) <= 240 + drawable.reach && Math.abs(y) <= 180 + drawable.reach,
            setPosition: (x, y) => {
                drawable.position = [x, y];
            }
        };
        this._allDrawables.push(drawable);
        return this._allDrawables.length - 1;
    }
    createPenSkin () {
        return 0;
    }
    updateDrawableSkinId () {}
    updateDrawablePosition () {}
    updateDrawableVisible () {}
    updateDrawableEffect () {}
    updateDrawableDirectionScale (id, direction) {
        this._allDrawables[id].direction = direction;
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
    const {helpers} = require('../../src/compiler/wasm/motion');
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
    assert.ok(store.motion.preparePen(target, address));
    const state = pen._getPenState(target);
    assert.ok(state instanceof WasmPenState);
    assert.strictEqual(JSON.stringify(state), before);
    state.penAttributes.color4f[0] = 0.25;
    assert.strictEqual(state.penAttributes.color4f[0], 0.25);
    assert.strictEqual(state.penAttributes, state.penAttributes);

    // An extension replaces it
    target.setCustomState('Scratch.pen', JSON.parse(before));
    assert.ok(!(pen._getPenState(target) instanceof WasmPenState));
    assert.ok(store.motion.preparePen(target, address));
    assert.strictEqual(JSON.stringify(pen._getPenState(target)), before);

    // Clones get a normal copy
    pen._penDown(target);
    const clone = target.makeClone();
    assert.strictEqual(pen._getPenState(clone).penDown, true);
    assert.strictEqual(clone.onTargetMoved, pen._onTargetMoved);
});

test('things that WebAssembly must not do by itself', () => {
    const {runtime, renderer, target} = setup(true);
    const store = getStore(runtime);
    const {address} = store.getTarget(target);
    const setXY = helper(runtime, 'setXYSlow');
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
