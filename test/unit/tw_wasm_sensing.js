const {test} = require('node:test');
const assert = require('node:assert');
const Runtime = require('../../src/engine/runtime');
const RenderedTarget = require('../../src/sprites/rendered-target');
const {Store} = require('../../src/compiler/wasm/store');
const {Module, Func, I32} = require('../../src/compiler/wasm/encoder');
const {functions} = require('../../src/compiler/wasm/functions');
const sensing = require('../../src/compiler/wasm/sensing');
const L = require('../../src/compiler/wasm/layout');

let seed = 1;
const int = n => {
    seed = seed * 48271 % 2147483647;
    return Math.floor(seed / 2147483647 * n);
};
const pick = list => list[int(list.length)];

/** Colors that touching blocks can tell apart have different codes */
const codeOf = color => ((color >> 19) << 9) | (((color >> 11) & 31) << 4) | ((color >> 4) & 15);
const COLORS = [0xffffff, 0x000000, 0xff0000, 0x123456, 0x00ff80];

const WIDTH = 41;
const HEIGHT = 31;

/**
 * Enough of scratch-render for one drawable. scratch-render itself is tested for giving the same answers as here.
 */
class TestRenderer {
    constructor () {
        this._xLeft = -20;
        this._xRight = 20;
        this._yBottom = -15;
        this._yTop = 15;
        this.scene = {width: WIDTH, left: -20, bottom: -15, codes: null};
        this.questions = 0;
    }

    setTouchingListener (listener, allocate) {
        this.listener = listener;
        this.allocate = allocate;
        this.scene.codes = allocate(WIDTH * HEIGHT);
        if (this.colors) this.scene.codes.set(this.colors);
    }

    /** Make a new shape and new colors */
    change () {
        const width = 1 + int(6);
        const height = 1 + int(6);
        const data = [];
        for (let i = 0; i < width * height; i++) data.push(0, 0, 0, pick([0, 100, 255]));
        this.silhouette = {_width: width, _height: height, _colorData: data, version: seed};
        const angle = pick([0, 0, 1]);
        const scale = pick([1, 1, 2.5]);
        const m0 = Math.fround(width * scale * Math.cos(angle));
        const m1 = Math.fround(width * scale * Math.sin(angle));
        const m4 = Math.fround(-height * scale * Math.sin(angle));
        const m5 = Math.fround(height * scale * Math.cos(angle));
        const determinant = 1 / ((m0 * m5) - (m4 * m1));
        const maxX = Math.abs(m0 / 2) + Math.abs(m4 / 2);
        const maxY = Math.abs(m1 / 2) + Math.abs(m5 / 2);
        this.shape = {
            width,
            height,
            version: seed,
            silhouetteVersion: seed,
            isNearest: int(2) === 0,
            hasHull: int(2) === 0,
            offsetX: pick([0, 0.5, -1.25]),
            offsetY: pick([0, 0.5, 3]),
            minX: -maxX,
            maxX,
            minY: -maxY,
            maxY,
            scale: determinant,
            m0,
            m1,
            m4,
            m5,
            i0: Math.fround(determinant * m5),
            i1: Math.fround(determinant * -m1),
            i4: Math.fround(determinant * -m4),
            i5: Math.fround(determinant * m0)
        };
        this.colors = new Uint16Array(WIDTH * HEIGHT).map(() => codeOf(pick(COLORS)) + 1);
        if (this.listener) this.listener.forget();
        if (this.scene.codes) {
            this.scene.codes = this.allocate(WIDTH * HEIGHT);
            this.scene.codes.set(this.colors);
        }
    }

    getTouchingState () {
        this.scene.codes = this.allocate(WIDTH * HEIGHT);
        return {shape: this.shape, scene: this.scene, maxArea: this.maxArea};
    }

    /**
     * @param {number} x
     * @param {number} y
     * @param {number} code
     * @returns {boolean}
     */
    isTouching (x, y, code) {
        const {shape, silhouette} = this;
        const round = shape.hasHull ? Math.fround : value => value;
        const clamp = (value, edge) => Math.max(-edge, Math.min(edge, value));
        const m12 = Math.fround(shape.offsetX + x);
        const m13 = Math.fround(shape.offsetY + y);
        const left = Math.floor(clamp(round(shape.minX + m12), 20));
        const right = Math.ceil(clamp(round(shape.maxX + m12), 20));
        const bottom = Math.floor(clamp(round(shape.minY + m13), 15));
        const top = Math.ceil(clamp(round(shape.maxY + m13), 15));
        if (left === right || bottom === top) return false;
        const i12 = Math.fround(shape.scale * ((shape.m4 * m13) - (m12 * shape.m5)));
        const i13 = Math.fround(shape.scale * ((m12 * shape.m1) - (shape.m0 * m13)));
        const has = (column, row) => (
            column >= 0 && row >= 0 && column < shape.width && row < shape.height &&
            silhouette._colorData[(((row * shape.width) + column) * 4) + 3] > 0
        );
        const withoutError = value => (Math.abs(value) < 1e-6 ? 0 : value);
        for (let row = bottom; row <= top; row++) {
            for (let column = left; column <= right; column++) {
                if (this.colors[((row + 15) * WIDTH) + column + 20] !== code + 1) continue;
                const u = withoutError(Math.fround(0.5 - ((column * shape.i0) + (row * shape.i4) + i12)));
                const v = withoutError(Math.fround(((column * shape.i1) + (row * shape.i5) + i13) + 0.5));
                const a = Math.floor(u * (shape.width - 1));
                const b = Math.floor(v * (shape.height - 1));
                if (has(a, b)) return true;
                if (!shape.isNearest && (has(a + 1, b) || has(a, b + 1) || has(a + 1, b + 1))) return true;
            }
        }
        return false;
    }
}

const setup = () => {
    const runtime = new Runtime();
    const store = new Store(runtime);
    const renderer = new TestRenderer();
    renderer.maxArea = Infinity;
    renderer.change();
    runtime.renderer = renderer;
    store.motion.flush = () => {
        store.I32[L.DIRTY_TARGETS >>> 2] = 0;
    };
    const address = store.alloc(L.TARGET_VARIABLES);
    store.U8.fill(0, address, address + L.TARGET_VARIABLES);
    const position = [0, 0];
    const target = {
        renderer,
        drawableID: 0,
        _drawable: {
            _position: position,
            get skin () {
                return {_silhouette: renderer.silhouette};
            }
        },
        isTouchingColor: RenderedTarget.prototype.isTouchingColor
    };
    renderer.isTouchingColor = (id, [r, g, b]) => {
        renderer.questions++;
        if (store.I32[(address + L.TARGET_DIRTY) >>> 2] !== 0) {
            store.I32[(address + L.TARGET_DIRTY) >>> 2] = 0;
            position[0] = Math.fround(Math.round(store.F64[(address + L.TARGET_X) >>> 3]));
            position[1] = Math.fround(Math.round(store.F64[(address + L.TARGET_Y) >>> 3]));
        }
        return renderer.isTouching(position[0], position[1], codeOf((r << 16) | (g << 8) | b));
    };

    const module = new Module();
    const funcs = new Map();
    const helper = module.import('js', 'touchingColor', [I32, I32], [I32]);
    const m = {
        store,
        js: () => helper,
        use: name => {
            if (!funcs.has(name)) {
                const definition = sensing.functions[name] || functions[name];
                const func = new Func(name, definition.params, definition.results);
                funcs.set(name, func);
                module.add(func);
                func.code = definition.make(m, func);
            }
            return funcs.get(name);
        }
    };
    m.use('touchingColor').exported = true;
    const js = {
        touchingColor: sensing.helpers.touchingColor.make({
            store,
            target: () => target,
            color: packed => [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255]
        })
    };
    const {exports} = new WebAssembly.Instance(
        new WebAssembly.Module(module.encode(true)), {env: {memory: store.memory}, js}
    );
    return {
        store,
        renderer,
        address,
        ask: color => exports.touchingColor(address, color) !== 0,
        // Like setXY
        move: (x, y) => {
            store.F64[(address + L.TARGET_X) >>> 3] = x;
            store.F64[(address + L.TARGET_Y) >>> 3] = y;
            store.I32[(address + L.TARGET_DIRTY) >>> 2] = L.DIRTY_POSITION;
            store.I32[(address + L.TARGET_NEXT_DIRTY) >>> 2] = 0;
            store.I32[L.DIRTY_TARGETS >>> 2] = address;
        }
    };
};

test('touching color while moving', () => {
    const {renderer, ask, move} = setup();
    let count = 0;
    let trueCount = 0;
    for (let i = 0; i < 300; i++) {
        renderer.change();
        for (let j = 0; j < 30; j++) {
            const x = int(60) - 30 + pick([0, 0.25, 0.5, -0.5]);
            const y = int(46) - 23 + pick([0, 0.25, 0.5, -0.5]);
            move(x, y);
            const color = pick(COLORS);
            const expected = renderer.isTouching(Math.round(x), Math.round(y), codeOf(color));
            assert.strictEqual(ask(color), expected);
            count++;
            if (expected) trueCount++;
        }
    }
    assert.ok(trueCount > 1000 && trueCount < count - 1000, `${trueCount} of ${count} are true`);
    // JavaScript only answers after changes.
    assert.ok(renderer.questions <= 301, `${renderer.questions} questions`);
});

test('JavaScript is asked when something could be different', () => {
    const {store, renderer, address, ask, move} = setup();
    const isAsked = () => {
        const before = renderer.questions;
        ask(0xffffff);
        return renderer.questions !== before;
    };
    assert.ok(isAsked());
    assert.ok(!isAsked());
    move(3, 4);
    assert.ok(!isAsked());

    // Something in scratch-render changed
    renderer.listener.forget();
    assert.ok(isAsked());
    assert.ok(!isAsked());

    // An extension could have replaced something
    let calls = 0;
    renderer.noteForeignCode = () => {
        calls++;
    };
    store.motion.checkSettings();
    assert.strictEqual(calls, 1);
    assert.ok(isAsked());
    assert.ok(!isAsked());

    // The sprite also turned
    move(3, 5);
    store.I32[(address + L.TARGET_DIRTY) >>> 2] |= L.DIRTY_DIRECTION;
    assert.ok(isAsked());
    assert.ok(!isAsked());

    // Another sprite moved
    store.I32[L.DIRTY_TARGETS >>> 2] = address + 1024;
    assert.ok(isAsked());
    move(3, 6);
    store.I32[(address + L.TARGET_NEXT_DIRTY) >>> 2] = address + 1024;
    assert.ok(isAsked());

    // A pen line is waiting
    store.I32[L.PEN_NEXT >>> 2] += L.PEN_LINE_SIZE;
    assert.ok(isAsked());
    store.I32[L.PEN_NEXT >>> 2] -= L.PEN_LINE_SIZE;
    assert.ok(!isAsked());

    // Positions that aren't numbers
    move(NaN, 0);
    assert.ok(isAsked());

    // Too many pixels
    move(0, 0);
    renderer.maxArea = 0;
    renderer.listener.forget();
    assert.ok(isAsked());
    assert.ok(isAsked());
});

test('the table of colors stays the same when memory grows', () => {
    const {store, renderer, ask} = setup();
    ask(0);
    const {codes} = renderer.scene;
    const before = codes.slice();
    store.alloc(store.memory.buffer.byteLength);
    assert.strictEqual(codes.length, 0);
    assert.deepStrictEqual(renderer.allocate(WIDTH * HEIGHT).slice(), before);
});
