const {test} = require('node:test');
const assert = require('node:assert');
const Runtime = require('../../src/engine/runtime');
const RenderedTarget = require('../../src/sprites/rendered-target');
const {Store} = require('../../src/compiler/wasm/store');
const {Module, Func, I32, F64} = require('../../src/compiler/wasm/encoder');
const {functions} = require('../../src/compiler/wasm/functions');
const {helpers} = require('../../src/compiler/wasm/blocks');
const motion = require('../../src/compiler/wasm/motion-functions');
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

/** What TestRenderer has outside of the stage */
const OFFSCREEN_CODE = codeOf(0x123456) + 1;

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
        this.scene = {width: WIDTH, height: HEIGHT, left: -20, bottom: -15, codes: null};
        this.isClamped = true;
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
        return {shape: this.shape, scene: this.scene, maxArea: this.maxArea, isClamped: this.isClamped};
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
        const clamp = (value, edge) => (this.isClamped ? Math.max(-edge, Math.min(edge, value)) : value);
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
                const isOnStage = Math.abs(column) <= 20 && Math.abs(row) <= 15;
                const actual = isOnStage ? this.colors[((row + 15) * WIDTH) + column + 20] : OFFSCREEN_CODE;
                if (actual !== code + 1) continue;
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
    const imported = new Map();
    const m = {
        store,
        js: name => {
            if (!imported.has(name)) {
                const {params, result} = helpers[name];
                const types = letters => [...letters].map(i => (i === 'f' ? F64 : I32));
                imported.set(name, module.import('js', name, types(params), types(result || '')));
            }
            return imported.get(name);
        },
        use: name => {
            if (!funcs.has(name)) {
                const definition = sensing.functions[name] || motion.functions[name] || functions[name];
                const func = new Func(name, definition.params, definition.results);
                funcs.set(name, func);
                module.add(func);
                func.code = definition.make(m, func);
            }
            return funcs.get(name);
        }
    };
    m.use('touchingColor').exported = true;
    m.use('sampleColor').exported = true;
    m.use('touchingSprite').exported = true;
    const {spriteTouching} = store;
    const index = spriteTouching.getIndex('other');
    const entry = spriteTouching.sprites[index];
    const js = {
        touchingColor: sensing.helpers.touchingColor.make({
            store,
            target: () => target,
            color: packed => [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255]
        }),
        touchingSpriteSlow: () => {
            // Also counts it
            const result = renderer.isTouchingColor(0, [255, 255, 255]);
            store.motion.flush();
            spriteTouching.prepareMask(entry, target, address);
            return result ? 1 : 0;
        },
        lookAtMask: sensing.helpers.lookAtMask.make({store})
    };
    for (const name of imported.keys()) {
        if (!js[name]) js[name] = () => assert.fail(`${name} was called`);
    }
    const {exports} = new WebAssembly.Instance(
        new WebAssembly.Module(module.encode(true)), {env: {memory: store.memory}, js}
    );
    return {
        store,
        renderer,
        address,
        sampleColor: exports.sampleColor,
        ask: color => exports.touchingColor(address, color) !== 0,
        entry,
        /** Whether it is touching a sprite that is where the background is white */
        askSprite: () => exports.touchingSprite(address, entry.address, index) !== 0,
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

test('touching color without clamping to the stage', () => {
    const {renderer, ask, move} = setup();
    renderer.isClamped = false;
    let onStage = 0;
    let count = 0;
    for (let i = 0; i < 300; i++) {
        renderer.change();
        for (let j = 0; j < 30; j++) {
            const x = int(70) - 35;
            const y = int(60) - 30;
            move(x, y);
            const color = pick(COLORS);
            const before = renderer.questions;
            assert.strictEqual(ask(color), renderer.isTouching(x, y, codeOf(color)));
            if (renderer.questions === before) onStage++;
            count++;
        }
    }
    assert.ok(onStage > count / 10 && onStage < count * 0.9, `${onStage} of ${count}`);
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

/** Something random that is on the stage */
const makeLayer = index => {
    const width = 1 + int(6);
    const height = 1 + int(6);
    const data = new Uint8ClampedArray(width * height * 4);
    const isPremultiplied = int(4) === 0;
    for (let i = 0; i < data.length; i += 4) {
        const alpha = pick([0, 255, 255, int(256)]);
        for (let j = 0; j < 3; j++) data[i + j] = int(isPremultiplied ? alpha + 1 : 256);
        data[i + 3] = alpha;
    }
    const hasGhost = int(3) === 0;
    return {
        index,
        isKnown: int(10) !== 0,
        hasGhost,
        ghost: hasGhost ? pick([0, 0.25, 0.5, 0.73, 1]) : 1,
        shape: {
            width,
            height,
            isPremultiplied,
            i0: Math.fround(pick([-0.05, 0.03, -0.1])),
            i1: Math.fround(pick([0, 0, 0.02])),
            i4: Math.fround(pick([0, 0, -0.02])),
            i5: Math.fround(pick([0.05, -0.03, 0.1])),
            i12: Math.fround(pick([0, 0.3, -0.5])),
            i13: Math.fround(pick([0, 0.3, -0.5])),
            drawable: {skin: {_silhouette: {_width: width, _height: height, _colorData: data, version: int(1e9)}}}
        }
    };
};

/** What scratch-render does, but simpler. Its rounding comes from Uint8ClampedArray too. */
const sampleLayers = (layers, scene, background, x, y) => {
    const result = new Uint8ClampedArray(3);
    const color = new Uint8ClampedArray(4);
    let rest = 1;
    const isOutside = (bounds, index, extra) => {
        const [left, right, bottom, top] = bounds.subarray(index * 4);
        return x < left - extra || x > right + extra || y < bottom - extra || y > top + extra;
    };
    const withoutError = value => (Math.abs(value) < 1e-6 ? 0 : value);
    for (const {index, isKnown, ghost, shape} of layers) {
        if (isOutside(scene.outerBounds, index, 0)) continue;
        if (isOutside(scene.bounds, index, 0)) {
            if (isOutside(scene.bounds, index, scene.maxSize)) continue;
            return 0;
        }
        if (!isKnown) return 0;
        const u = withoutError(Math.fround(0.5 - ((x * shape.i0) + (y * shape.i4) + shape.i12)));
        const v = withoutError(Math.fround(((x * shape.i1) + (y * shape.i5) + shape.i13) + 0.5));
        if (u < 0 || u > 1 || v < 0 || v > 1) continue;
        const column = Math.floor(u * (shape.width - 1));
        const row = Math.floor(v * (shape.height - 1));
        const data = shape.drawable.skin._silhouette._colorData.subarray(((row * shape.width) + column) * 4);
        color.set(data.subarray(0, 4));
        if (!shape.isPremultiplied) for (let i = 0; i < 3; i++) color[i] = data[i] * (data[3] / 255);
        if (color[3] !== 0) for (let i = 0; i < 4; i++) color[i] *= ghost;
        for (let i = 0; i < 3; i++) result[i] += color[i] * rest;
        rest *= 1 - (color[3] / 255);
        if (rest === 0) break;
    }
    for (let i = 0; i < 3; i++) result[i] += 255 * background[i] * rest;
    return codeOf((result[0] << 16) | (result[1] << 8) | result[2]) + 1;
};

test('colors behind sprites', () => {
    const {store, renderer, sampleColor, ask, move} = setup();
    ask(0);
    let known = 0;
    let count = 0;
    for (let i = 0; i < 400; i++) {
        const background = [pick([1, 0, 0.4]), pick([1, 0.9]), 1];
        const layers = Array.from({length: int(6)}, (_, index) => makeLayer(index));
        const bounds = new Float64Array(24);
        const outerBounds = new Float64Array(24);
        for (let j = 0; j < layers.length; j++) {
            const box = [int(30) - 25, int(20) + 1, int(20) - 18, int(15) + 1];
            const extra = int(3);
            bounds.set(box, j * 4);
            outerBounds.set(box.map((value, k) => value + (k % 2 === 0 ? -extra : extra)), j * 4);
        }
        const rows = [];
        const scene = {
            bounds,
            outerBounds,
            maxSize: pick([4, 1, Infinity]),
            backgroundCode: codeOf(
                (Math.round(255 * background[0]) << 16) | (Math.round(255 * background[1]) << 8) | 255
            ) + 1,
            revision: i,
            bottom: -15,
            height: HEIGHT,
            getLayers: () => layers.map(layer => Object.assign({}, layer)),
            useRows: (first, last) => rows.push([first, last])
        };
        renderer._backgroundColor4f = [...background, 1];
        if (int(30) === 0) store.touching.colorsLength = 1e9; // makes it start again
        store.touching.writeScene(scene);
        assert.deepStrictEqual(rows, [[-15, 15]]);
        for (let j = 0; j < 100; j++) {
            const x = int(41) - 20;
            const y = int(31) - 15;
            const expected = sampleLayers(layers, scene, background, x, y);
            const actual = sampleColor(x, y);
            // Premultiplied colors that are brighter than their alpha are left to JavaScript.
            if (actual !== 0 || expected === 0) assert.strictEqual(actual, expected);
            count++;
            if (actual !== 0) known++;
        }
    }
    assert.ok(known > count / 2, `${known} of ${count}`);
    move(0, 0);
});

test('WebAssembly finds out colors after JavaScript had to do it several times', () => {
    const {store, renderer, ask, move} = setup();
    const shape = {
        width: 1, height: 1, isPremultiplied: false, i0: 0, i1: 0, i4: 0, i5: 0, i12: 0, i13: 0,
        drawable: {skin: {_silhouette: {
            _width: 1, _height: 1, _colorData: new Uint8ClampedArray([255, 0, 0, 255]), version: 1
        }}}
    };
    ask(0);
    const everywhere = new Float64Array([-Infinity, Infinity, -Infinity, Infinity]);
    Object.assign(renderer.scene, {
        bounds: everywhere, outerBounds: everywhere, maxSize: 64, backgroundCode: 1, revision: 1, height: HEIGHT,
        getLayers: () => [{shape, index: 0, isKnown: true, hasGhost: false, ghost: 1}],
        useRows: () => {}
    });
    renderer._backgroundColor4f = [1, 1, 1, 1];
    renderer.colors.fill(codeOf(0xff0000) + 1);
    renderer.shape = Object.assign({}, renderer.shape, {
        width: 1, height: 1, minX: -2, maxX: 2, minY: -2, maxY: 2, offsetX: 0, offsetY: 0, version: -5,
        i0: 0, i1: 0, i4: 0, i5: 0, m0: 0, m1: 0, m4: 0, m5: 0
    });
    renderer.silhouette = {_width: 1, _height: 1, _colorData: [0, 0, 0, 255], version: -5};
    renderer.listener.forget();
    const askEverywhere = () => {
        const before = renderer.questions;
        renderer.scene.codes = renderer.allocate(WIDTH * HEIGHT);
        renderer.scene.codes.fill(0);
        for (let i = 0; i < 200; i++) {
            move(int(30) - 15, int(20) - 10);
            assert.strictEqual(ask(0xff0000), true);
            assert.strictEqual(ask(0x00ff00), false);
        }
        return renderer.questions - before;
    };
    const first = askEverywhere();
    assert.ok(first > 10 && first < 30, `${first} questions`);
    assert.strictEqual(askEverywhere(), 0);
    renderer.scene.revision++;
    renderer.listener.forget();
    assert.ok(askEverywhere() > 10);
    store.touching.minQuestions = 0;
    renderer.scene.revision++;
    renderer.listener.forget();
    assert.strictEqual(askEverywhere(), 1);
});

test('touching a sprite while moving', () => {
    const {store, renderer, address, entry, askSprite, move} = setup();
    store.I32[L.CAN_TOUCH >>> 2] = 1;
    store.I32[(address + L.TARGET_CAN_TOUCH) >>> 2] = 1;
    store.I32[(address + L.TARGET_VISIBLE) >>> 2] = 1;
    store.spriteTouching.minQuestions = 0;
    const white = codeOf(0xffffff);
    const isIn = ([left, right, bottom, top], x, y) => x >= left && x <= right && y >= bottom && y <= top;
    let state = null;
    let looks = 0;
    renderer.getTouchingMask = () => state;
    const change = () => {
        renderer.change();
        const bounds = [int(20) - 25, int(30) - 5, int(15) - 18, int(20) - 5];
        for (let i = 0; i < WIDTH * HEIGHT; i++) {
            const x = (i % WIDTH) - 20;
            const y = Math.floor(i / WIDTH) - 15;
            renderer.colors[i] = (isIn(bounds, x, y) && int(3) === 0 ? white : 0) + 1;
        }
        const {colors} = renderer;
        state = {
            shape: renderer.shape,
            mask: {
                left: -20,
                bottom: -15,
                width: WIDTH,
                height: HEIGHT,
                version: seed,
                getBounds: () => ({left: bounds[0], right: bounds[1], bottom: bounds[2], top: bounds[3]}),
                look: (x, y) => {
                    assert.ok(Math.abs(x) <= 20 && Math.abs(y) <= 15);
                    looks++;
                    return colors[((y + 15) * WIDTH) + x + 20] === white + 1 ? 2 : 1;
                }
            }
        };
        entry.asker = null;
    };
    let trueCount = 0;
    let questions = 0;
    for (let i = 0; i < 300; i++) {
        change();
        for (let j = 0; j < 30; j++) {
            const x = int(60) - 30 + pick([0, 0.25, 0.5, -0.5]);
            const y = int(46) - 23 + pick([0, 0.25, 0.5, -0.5]);
            move(x, y);
            const expected = renderer.isTouching(Math.round(x), Math.round(y), white);
            assert.strictEqual(askSprite(), expected);
            questions++;
            if (expected) trueCount++;
        }
    }
    assert.ok(trueCount > 1000 && trueCount < questions - 1000, `${trueCount} of ${questions} are true`);
    // The very first question only connects the renderer.
    assert.ok(renderer.questions <= 302, `${renderer.questions} questions`);
    assert.ok(looks <= 300 * WIDTH * HEIGHT);

    const isAsked = () => {
        const before = renderer.questions;
        askSprite();
        return renderer.questions !== before;
    };
    assert.ok(!isAsked());
    // Something visible changed
    renderer.listener.forget();
    assert.ok(isAsked());
    assert.ok(!isAsked());
    // The sprite also turned
    store.I32[(address + L.TARGET_DIRTY) >>> 2] = L.DIRTY_DIRECTION;
    store.I32[L.DIRTY_TARGETS >>> 2] = address;
    assert.ok(isAsked());
    assert.ok(!isAsked());
    // Another sprite moved
    store.I32[L.DIRTY_TARGETS >>> 2] = address + 1024;
    assert.ok(isAsked());
    // Another target asked in between
    store.I32[(entry.address + L.TOUCHING_SPRITE_ASKER) >>> 2] = address + 1024;
    assert.ok(isAsked());
    assert.ok(!isAsked());
    // It has more clones now
    store.spriteTouching.forget(entry);
    assert.ok(isAsked());
    assert.ok(!isAsked());
    // scratch-render uses the mask for something else
    state.mask.version++;
    renderer.listener.forget();
    assert.ok(isAsked());
    state.mask.version++;
    let wasAsked = false;
    for (let x = -15; x <= 15; x++) {
        move(x, 0);
        wasAsked = isAsked() || wasAsked;
    }
    assert.ok(wasAsked);
});
