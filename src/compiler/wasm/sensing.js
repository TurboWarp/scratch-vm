// @ts-check

const RenderedTarget = require('../../sprites/rendered-target');
const {I32, F64, VOID, Label, op} = require('./encoder');
const {drawnPosition} = require('./target-code');
const touching = require('./touching');
const L = require('./layout');

/**
 * @fileoverview Answers "touching color" in WebAssembly for small sprites that move around, for example to draw 3D
 * scenes from a map.
 *
 * JavaScript answers the first question. scratch-render remembers the shape of the sprite and the colors of the pixels
 * behind it, see TouchingQueries there. Its table with these colors is in the memory shared with WebAssembly. If the next
 * thing that happens is that the same sprite moves, WebAssembly can look at the pixels in the new place by itself. It has
 * to do exactly the same calculations as scratch-render for that. If a pixel's color isn't known yet, JavaScript has to
 * find it out. After it had to do that several times while nothing else changed, WebAssembly gets everything that it needs
 * for that too: a list of what is on the stage, and the pixels of all costumes in there.
 *
 * TOUCHING_TARGET is 0 while something might be different than at the time of the last question. Most of that is only
 * known to JavaScript: scratch-render calls forget() for all changes. Things that WebAssembly did without telling
 * JavaScript so far are in the list of DIRTY_TARGETS or in the lists of pen lines and stamps, see motion.js.
 */

const originalIsTouchingColor = RenderedTarget.prototype.isTouchingColor;

/** WebAssembly doesn't look at more pixels than this. For larger sprites, scratch-render has better ideas. */
const MAX_AREA = 1024;

/** Silhouettes with more pixels than this stay in JavaScript */
const MAX_SILHOUETTE = 64 * 1024;

/** How many bytes of silhouettes to keep in memory */
const MAX_ALL_SILHOUETTES = 1024 * 1024;

/** How many bytes of colors of silhouettes to keep in memory */
const MAX_COLORS = 16 * 1024 * 1024;

/** With more, finding out a color takes too long. */
const MAX_LAYERS = 100;

/** Copying colors is only worth it if there are this many questions before anything changes. */
const MIN_QUESTIONS = 16;

/** See TouchingQueries in scratch-render */
const FLOATING_POINT_ERROR_ALLOWANCE = 1e-6;
const UNKNOWN = 0;
const AMBIGUOUS = 0xffff;

/** @type {Record<string, number>} */
const NUMBERS = {};
[
    'offsetX', 'offsetY', 'minX', 'maxX', 'minY', 'maxY', 'scale', 'm0', 'm1', 'm4', 'm5', 'i0', 'i1', 'i4', 'i5',
    'left', 'right', 'bottom', 'top', 'x', 'y', 'size', 'red', 'green', 'blue',
    'firstColumn', 'lastColumn', 'firstRow', 'lastRow'
].forEach((name, i) => {
    NUMBERS[name] = L.TOUCHING_NUMBERS + (i * 8);
});

class Touching {
    /**
     * @param {import('./store').Store} store
     */
    constructor (store) {
        this.store = store;
        this.renderer = null;
        /** Address and length of the table of colors */
        this.codes = 0;
        this.codesLength = 0;
        /**
         * Where silhouettes are in memory, one byte per pixel: 1 if there is something
         * @type {Map<any, {version: number, address: number, length: number}>}
         */
        this.silhouettes = new Map();
        this.silhouettesLength = 0;
        /**
         * What prepareShape() was last called for
         * @type {any}
         */
        this.last = {};

        /**
         * Where the colors of silhouettes are in memory
         * @type {Map<any, {version: number, address: number, length: number}>}
         */
        this.colors = new Map();
        this.colorsLength = 0;
        /** Address of the space for layers, and for how many */
        this.layers = 0;
        this.layersCapacity = 0;
        // What the layers are for
        /** @type {any} */
        this.scene = null;
        this.revision = -1;
        // How often JavaScript was asked about the current state
        this.minQuestions = MIN_QUESTIONS;
        this.questions = 0;
        /** @type {any} */
        this.questionsScene = null;
        this.questionsRevision = -1;

        this.forget();
    }

    /** Called by scratch-render whenever something changed */
    forget () {
        this.store.I32[L.TOUCHING_TARGET >>> 2] = 0;
    }

    /**
     * Code that we don't know was running. It could have replaced methods of the renderer, its skins, or its drawables.
     */
    noteForeignCode () {
        this.forget();
        if (this.renderer !== null && typeof this.renderer.noteForeignCode === 'function') {
            this.renderer.noteForeignCode();
        }
    }

    /**
     * @param {any} renderer
     */
    connect (renderer) {
        this.renderer = renderer;
        this.forget();
        if (typeof renderer.setTouchingListener !== 'function') return;
        renderer.setTouchingListener(this, length => {
            const {store} = this;
            if (length !== this.codesLength) {
                if (this.codes !== 0) store.free(this.codes);
                this.codes = store.alloc(length * 2);
                this.codesLength = length;
                store.U16.fill(0, this.codes >>> 1, (this.codes >>> 1) + length);
            }
            return store.U16.subarray(this.codes >>> 1, (this.codes >>> 1) + length);
        });
    }

    /** scratch-render stops using our memory. */
    disconnect () {
        const {renderer} = this;
        this.renderer = null;
        if (renderer && typeof renderer.setTouchingListener === 'function') {
            renderer.setTouchingListener(null, length => new Uint16Array(length));
        }
    }

    /**
     * @param {any} silhouette
     * @returns {number} Address of its pixels, one byte for each
     */
    getSilhouette (silhouette) {
        const old = this.silhouettes.get(silhouette);
        if (old && old.version === silhouette.version) return old.address;
        const {store} = this;
        const {_width: width, _height: height, _colorData: data} = silhouette;
        const length = width * height;
        if (old || this.silhouettesLength + length > MAX_ALL_SILHOUETTES) {
            // Animated costumes would fill the memory otherwise.
            for (const {address} of this.silhouettes.values()) store.free(address);
            this.silhouettes.clear();
            this.silhouettesLength = 0;
            this.last = {};
        }
        const address = store.alloc(length);
        for (let i = 0; i < length; i++) store.U8[address + i] = data[(i * 4) + 3] === 0 ? 0 : 1;
        this.silhouettes.set(silhouette, {version: silhouette.version, address, length});
        this.silhouettesLength += length;
        return address;
    }

    /**
     * @param {number} address of the target
     * @param {any} target
     * @param {number[]} color
     * @returns {boolean}
     */
    ask (address, target, color) {
        const {store} = this;
        const {renderer} = store.runtime;
        if (renderer !== this.renderer && renderer) this.connect(renderer);
        store.motion.flush();
        const result = target.isTouchingColor(color);
        if (
            renderer && typeof renderer.getTouchingState === 'function' && target.renderer === renderer &&
            target.isTouchingColor === originalIsTouchingColor
        ) {
            const state = renderer.getTouchingState(target.drawableID);
            if (state !== null && state.scene.codes.buffer === store.U16.buffer) {
                this.prepare(address, target, state);
                this.prepareScene(state.scene);
            }
        }
        return result;
    }

    /**
     * Write what WebAssembly needs to find out colors.
     * @param {any} scene
     */
    prepareScene (scene) {
        const {store} = this;
        if (typeof scene.getLayers !== 'function') return;
        if (this.scene !== scene || this.revision !== scene.revision) {
            store.I32[L.TOUCHING_LAYERS >>> 2] = 0;
            if (this.questionsScene !== scene || this.questionsRevision !== scene.revision) {
                this.questionsScene = scene;
                this.questionsRevision = scene.revision;
                this.questions = 0;
            }
            if (this.questions++ < this.minQuestions) return;
            this.writeScene(scene);
        }
    }

    /**
     * @param {any} scene
     */
    writeScene (scene) {
        const {store} = this;
        const layers = scene.getLayers();
        this.scene = scene;
        this.revision = scene.revision;
        if (layers.length > MAX_LAYERS) return;

        // Things that can make the memory larger
        if (layers.length > this.layersCapacity) {
            if (this.layers !== 0) store.free(this.layers);
            this.layersCapacity = layers.length * 2;
            this.layers = store.alloc(this.layersCapacity * L.LAYER_SIZE);
        }
        const wanted = new Set();
        let length = 0;
        for (const layer of layers) {
            if (!layer.isKnown) continue;
            const {shape} = layer;
            const silhouette = shape.drawable.skin._silhouette;
            if (!wanted.has(silhouette)) {
                const size = shape.width * shape.height * 4;
                if (length + size > MAX_COLORS) {
                    layer.isKnown = false;
                    continue;
                }
                length += size;
                wanted.add(silhouette);
            }
        }
        const addresses = this.getColors(wanted, length);

        const {I32: i32, F64: f64} = store;
        const {bounds, outerBounds} = scene;
        let address = this.layers;
        for (const {shape, index, isKnown, hasGhost, ghost} of layers) {
            const numbers = address >>> 3;
            for (let i = 0; i < 4; i++) {
                f64[numbers + (L.LAYER_OUTER >>> 3) + i] = outerBounds[(index * 4) + i];
                f64[numbers + (L.LAYER_BOUNDS >>> 3) + i] = bounds[(index * 4) + i];
            }
            const matrix = numbers + (L.LAYER_MATRIX >>> 3);
            f64[matrix] = shape.i0;
            f64[matrix + 1] = shape.i4;
            f64[matrix + 2] = shape.i12;
            f64[matrix + 3] = shape.i1;
            f64[matrix + 4] = shape.i5;
            f64[matrix + 5] = shape.i13;
            f64[numbers + (L.LAYER_GHOST >>> 3)] = ghost;
            i32[(address + L.LAYER_DATA) >>> 2] = isKnown ? addresses.get(shape.drawable.skin._silhouette) : 0;
            i32[(address + L.LAYER_COLUMNS) >>> 2] = isKnown ? shape.width : 0;
            i32[(address + L.LAYER_ROWS) >>> 2] = isKnown ? shape.height : 0;
            i32[(address + L.LAYER_KNOWN) >>> 2] = isKnown ? 1 : 0;
            i32[(address + L.LAYER_HAS_GHOST) >>> 2] = hasGhost ? 1 : 0;
            i32[(address + L.LAYER_PREMULTIPLIED) >>> 2] = shape.isPremultiplied ? 1 : 0;
            address += L.LAYER_SIZE;
        }
        const color = store.runtime.renderer._backgroundColor4f;
        f64[NUMBERS.size >>> 3] = scene.maxSize;
        f64[NUMBERS.red >>> 3] = 255 * color[0];
        f64[NUMBERS.green >>> 3] = 255 * color[1];
        f64[NUMBERS.blue >>> 3] = 255 * color[2];
        i32[L.TOUCHING_BACKGROUND >>> 2] = scene.backgroundCode;
        i32[L.TOUCHING_LAYERS_END >>> 2] = address;
        i32[L.TOUCHING_LAYERS >>> 2] = this.layers;
        // WebAssembly doesn't tell anyone where it writes colors.
        scene.useRows(scene.bottom, scene.bottom + scene.height - 1);
    }

    /**
     * @param {Set<any>} silhouettes
     * @param {number} length How many bytes all of them need
     * @returns {Map<any, number>} Addresses of their colors
     */
    getColors (silhouettes, length) {
        const {store, colors} = this;
        let missing = 0;
        for (const silhouette of silhouettes) {
            const old = colors.get(silhouette);
            const size = silhouette._width * silhouette._height * 4;
            if (!old || old.length !== size) missing += size;
        }
        if (this.colorsLength + missing > MAX_COLORS) {
            for (const {address} of colors.values()) store.free(address);
            colors.clear();
            this.colorsLength = 0;
        }
        const result = new Map();
        for (const silhouette of silhouettes) {
            const {version, _colorData: data} = silhouette;
            const size = silhouette._width * silhouette._height * 4;
            let entry = colors.get(silhouette);
            if (entry && entry.length !== size) {
                store.free(entry.address);
                this.colorsLength -= entry.length;
                entry = null;
            }
            if (!entry) {
                entry = {version: -1, address: store.alloc(size), length: size};
                colors.set(silhouette, entry);
                this.colorsLength += size;
            }
            if (entry.version !== version) {
                store.U8.set(data, entry.address);
                entry.version = version;
            }
            result.set(silhouette, entry.address);
        }
        return result;
    }

    /**
     * Write what WebAssembly needs to answer the next question.
     * @param {number} address of the target
     * @param {any} target
     * @param {any} state from RenderWebGL#getTouchingState
     */
    prepare (address, target, state) {
        const {shape, maxArea} = state;
        if (shape.width * shape.height > MAX_SILHOUETTE) return;
        if (!this.isPrepared(state)) this.prepareShape(target, state);
        const {I32: i32, F64: f64} = this.store;
        const position = target._drawable._position;
        i32[L.TOUCHING_MAX_AREA >>> 2] = Math.min(maxArea, MAX_AREA);
        f64[NUMBERS.x >>> 3] = position[0];
        f64[NUMBERS.y >>> 3] = position[1];
        i32[L.TOUCHING_TARGET >>> 2] = address;
    }

    /**
     * @param {any} state
     * @returns {boolean} Whether prepareShape() was last called for the same state
     */
    isPrepared ({shape, scene, isClamped}) {
        const {renderer, last} = this;
        return (
            last.shape === shape && last.version === shape.version &&
            last.silhouetteVersion === shape.silhouetteVersion && last.codes === this.codes &&
            last.width === scene.width && last.isClamped === isClamped && last.xLeft === renderer._xLeft && last.xRight === renderer._xRight &&
            last.yBottom === renderer._yBottom && last.yTop === renderer._yTop
        );
    }

    /**
     * Write everything that doesn't change when the target moves.
     * @param {any} target
     * @param {any} state from RenderWebGL#getTouchingState
     */
    prepareShape (target, {shape, scene, isClamped}) {
        // This can make the memory larger, so do that first.
        const silhouette = this.getSilhouette(target._drawable.skin._silhouette);
        const {store, renderer} = this;
        const {I32: i32, F64: f64} = store;
        i32[L.TOUCHING_CODES >>> 2] = this.codes;
        i32[L.TOUCHING_WIDTH >>> 2] = scene.width;
        i32[L.TOUCHING_LEFT >>> 2] = scene.left;
        i32[L.TOUCHING_BOTTOM >>> 2] = scene.bottom;
        i32[L.TOUCHING_SILHOUETTE >>> 2] = silhouette;
        i32[L.TOUCHING_COLUMNS >>> 2] = shape.width;
        i32[L.TOUCHING_ROWS >>> 2] = shape.height;
        i32[L.TOUCHING_NEAREST >>> 2] = shape.isNearest ? 1 : 0;
        i32[L.TOUCHING_HULL >>> 2] = shape.hasHull ? 1 : 0;
        const values = [
            shape.offsetX, shape.offsetY,
            shape.minX, shape.maxX, shape.minY, shape.maxY,
            shape.scale, shape.m0, shape.m1, shape.m4, shape.m5, shape.i0, shape.i1, shape.i4, shape.i5,
            isClamped ? renderer._xLeft : -Infinity, isClamped ? renderer._xRight : Infinity,
            isClamped ? renderer._yBottom : -Infinity, isClamped ? renderer._yTop : Infinity
        ];
        for (let i = 0; i < values.length; i++) f64[(L.TOUCHING_NUMBERS >>> 3) + i] = values[i];
        // The pixels in the table of colors
        f64[NUMBERS.firstColumn >>> 3] = scene.left;
        f64[NUMBERS.lastColumn >>> 3] = scene.left + scene.width - 1;
        f64[NUMBERS.firstRow >>> 3] = scene.bottom;
        f64[NUMBERS.lastRow >>> 3] = scene.bottom + scene.height - 1;
        this.last = {
            isClamped,
            shape,
            version: shape.version,
            silhouetteVersion: shape.silhouetteVersion,
            codes: this.codes,
            width: scene.width,
            xLeft: renderer._xLeft,
            xRight: renderer._xRight,
            yBottom: renderer._yBottom,
            yTop: renderer._yTop
        };
    }
}

const global = address => [op.i32(0), op.i32load(address)];
const number = name => [op.i32(0), op.f64load(NUMBERS[name])];
const fround = [op.f32demote, op.f64promote];

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
    ...touching.functions,

    // (target, 0xRRGGBB) -> i32: 0 or 1
    touchingColor: {
        params: [I32, I32], results: [I32],
        make: (m, f) => {
            const x = f.local(F64);
            const y = f.local(F64);
            const m12 = f.local(F64);
            const m13 = f.local(F64);
            const left = f.local(F64);
            const right = f.local(F64);
            const bottom = f.local(F64);
            const top = f.local(F64);
            const i12 = f.local(F64);
            const i13 = f.local(F64);
            const wanted = f.local(I32);
            const row = f.local(I32);
            const lastRow = f.local(I32);
            const firstColumn = f.local(I32);
            const column = f.local(I32);
            const lastColumn = f.local(I32);
            const code = f.local(I32);
            const start = f.local(I32);

            const useJS = new Label();
            const nextRow = new Label();
            const nextColumn = new Label();
            const skip = new Label();

            // The position that flush() will give to the Drawable
            const position = (property, result) => [
                drawnPosition(m, property), fround, op.set(result)
            ];
            // See Shape#getBounds
            const bound = (name, offset, result) => [
                number(name), op.get(offset), op.f64add, op.set(result),
                global(L.TOUCHING_HULL), op.if(VOID, [op.get(result), fround, op.set(result)])
            ];
            // See Rectangle#clamp
            const clamp = (low, high, lowEdge, highEdge) => [
                op.get(low), number(lowEdge), op.f64max, number(highEdge), op.f64min, op.f64floor, op.set(low),
                op.get(high), number(highEdge), op.f64min, number(lowEdge), op.f64max, op.f64ceil, op.set(high)
            ];

            return [
                op.block(useJS, VOID,
                    global(L.TOUCHING_TARGET), op.get(0), op.i32ne, op.brIf(useJS),
                    // No pen lines or stamps are waiting
                    global(L.PEN_NEXT), op.i32(m.store.motion.penLines), op.i32ne, op.brIf(useJS),
                    global(L.STAMP_NEXT), global(L.STAMP_START), op.i32ne, op.brIf(useJS),
                    // Nothing about another sprite, or about this one except for its position, is waiting.
                    op.get(0), op.i32load(L.TARGET_DIRTY),
                    op.if(VOID, [
                        op.get(0), op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_POSITION), op.i32ne,
                        global(L.DIRTY_TARGETS), op.get(0), op.i32ne, op.i32or,
                        op.get(0), op.i32load(L.TARGET_NEXT_DIRTY), op.i32or, op.brIf(useJS),
                        position(L.TARGET_X, x),
                        position(L.TARGET_Y, y)
                    ], [
                        global(L.DIRTY_TARGETS), op.brIf(useJS),
                        number('x'), op.set(x),
                        number('y'), op.set(y)
                    ]),
                    // Also true for NaN
                    op.get(x), op.f64abs, op.f64(1e9), op.f64lt, op.get(y), op.f64abs, op.f64(1e9), op.f64lt, op.i32and,
                    op.i32eqz, op.brIf(useJS),

                    number('offsetX'), op.get(x), op.f64add, fround, op.set(m12),
                    number('offsetY'), op.get(y), op.f64add, fround, op.set(m13),
                    bound('minX', m12, left),
                    bound('maxX', m12, right),
                    bound('minY', m13, bottom),
                    bound('maxY', m13, top),
                    clamp(left, right, 'left', 'right'),
                    clamp(bottom, top, 'bottom', 'top'),
                    op.get(left), op.get(right), op.f64eq, op.get(bottom), op.get(top), op.f64eq, op.i32or,
                    op.if(VOID, [op.i32(0), op.return]),
                    op.get(right), op.get(left), op.f64sub, op.f64(1), op.f64add,
                    op.get(top), op.get(bottom), op.f64sub, op.f64(1), op.f64add, op.f64mul,
                    global(L.TOUCHING_MAX_AREA), op.f64converts, op.f64gt, op.brIf(useJS),
                    op.get(left), number('firstColumn'), op.f64lt, op.get(right), number('lastColumn'), op.f64gt, op.i32or,
                    op.get(bottom), number('firstRow'), op.f64lt, op.i32or, op.get(top), number('lastRow'), op.f64gt, op.i32or,
                    op.brIf(useJS),

                    // See Shape#prepare
                    number('scale'),
                    number('m4'), op.get(m13), op.f64mul, op.get(m12), number('m5'), op.f64mul, op.f64sub,
                    op.f64mul, fround, op.set(i12),
                    number('scale'),
                    op.get(m12), number('m1'), op.f64mul, number('m0'), op.get(m13), op.f64mul, op.f64sub,
                    op.f64mul, fround, op.set(i13),

                    // See colorCode() there
                    op.get(1), op.i32(10), op.i32shru, op.i32(0x3e00), op.i32and,
                    op.get(1), op.i32(7), op.i32shru, op.i32(0x1f0), op.i32and, op.i32or,
                    op.get(1), op.i32(4), op.i32shru, op.i32(0xf), op.i32and, op.i32or,
                    op.i32(1), op.i32add, op.set(wanted),

                    op.get(left), op.i32truncs, op.set(firstColumn),
                    op.get(right), op.i32truncs, op.set(lastColumn),
                    op.get(bottom), op.i32truncs, op.set(row),
                    op.get(top), op.i32truncs, op.set(lastRow),
                    op.loop(nextRow, VOID,
                        // Address of the row's color at x = 0
                        global(L.TOUCHING_CODES),
                        op.get(row), global(L.TOUCHING_BOTTOM), op.i32sub, global(L.TOUCHING_WIDTH), op.i32mul,
                        global(L.TOUCHING_LEFT), op.i32sub, op.i32(1), op.i32shl, op.i32add, op.set(start),
                        op.get(firstColumn), op.set(column),
                        op.loop(nextColumn, VOID,
                            op.block(skip, VOID,
                                op.get(start), op.get(column), op.i32(1), op.i32shl, op.i32add, op.i32load16u(),
                                op.tee(code), op.get(wanted), op.i32ne,
                                op.if(VOID, [
                                    op.get(code), op.i32(UNKNOWN), op.i32ne,
                                    op.get(code), op.i32(AMBIGUOUS), op.i32ne, op.i32and, op.brIf(skip)
                                ]),
                                op.get(column), op.f64converts, op.get(row), op.f64converts, op.get(i12), op.get(i13),
                                op.call(m.use('touchesPixel')), op.i32eqz, op.brIf(skip),
                                op.get(code), op.i32eqz, op.if(VOID, [
                                    global(L.TOUCHING_LAYERS), op.i32eqz, op.brIf(useJS),
                                    op.get(start), op.get(column), op.i32(1), op.i32shl, op.i32add,
                                    op.get(column), op.f64converts, op.get(row), op.f64converts,
                                    op.call(m.use('sampleColor')), op.tee(code), op.i32store16(),
                                    op.get(code), op.get(wanted), op.i32ne, op.get(code), op.i32eqz, op.i32eqz,
                                    op.i32and, op.brIf(skip)
                                ]),
                                op.get(code), op.get(wanted), op.i32ne, op.brIf(useJS),
                                op.i32(1), op.return
                            ),
                            op.get(column), op.i32(1), op.i32add, op.tee(column),
                            op.get(lastColumn), op.i32les, op.brIf(nextColumn)
                        ),
                        op.get(row), op.i32(1), op.i32add, op.tee(row), op.get(lastRow), op.i32les, op.brIf(nextRow)
                    ),
                    op.i32(0), op.return
                ),
                op.get(0), op.get(1), op.call(m.js('touchingColor'))
            ];
        }
    },

    // Scene#_sampleQuickly in scratch-render. (x, y) -> i32: code of the color + 1, or 0 if it's more complicated
    sampleColor: {
        params: [F64, F64], results: [I32],
        make: (m, f) => {
            const layer = f.local(I32);
            const end = f.local(I32);
            const pixel = f.local(I32);
            const alpha = f.local(I32);
            const localX = f.local(F64);
            const localY = f.local(F64);
            const factor = f.local(F64);
            const newAlpha = f.local(F64);
            // How much of what is behind is visible
            const rest = f.local(F64);
            const colors = [f.local(F64), f.local(F64), f.local(F64)];
            const results = [f.local(F64), f.local(F64), f.local(F64)];

            const nextLayer = new Label();
            const isDone = new Label();
            const skip = new Label();

            const x = op.get(0);
            const y = op.get(1);
            const field = offset => [op.get(layer), op.f64load(offset)];
            const flag = offset => [op.get(layer), op.i32load(offset)];
            /** Whether the pixel is outside of a rectangle that is made larger by some code */
            const isOutside = (offset, extra = null) => {
                const low = edge => [field(offset + edge), extra ? [extra, op.f64sub] : []];
                const high = edge => [field(offset + edge), extra ? [extra, op.f64add] : []];
                return [
                    x, low(0), op.f64lt, x, high(8), op.f64gt, op.i32or,
                    y, low(16), op.f64lt, op.i32or, y, high(24), op.f64gt, op.i32or
                ];
            };
            const isSmall = value => [op.get(value), op.f64abs, op.f64(FLOATING_POINT_ERROR_ALLOWANCE), op.f64lt];
            const clean = value => [isSmall(value), op.if(VOID, [op.f64(0), op.set(value)])];
            const isInside = value => [
                op.get(value), op.f64(0), op.f64ge, op.get(value), op.f64(1), op.f64le, op.i32and
            ];
            const index = (value, size) => [
                op.get(value), flag(size), op.i32(1), op.i32sub, op.f64converts, op.f64mul, op.f64floor, op.i32truncs
            ];
            // See colorCode() in scratch-render
            const codeOf = ([red, green, blue]) => [
                red, op.i32(0xf8), op.i32and, op.i32(6), op.i32shl,
                green, op.i32(0xf8), op.i32and, op.i32(1), op.i32shl, op.i32or,
                blue, op.i32(4), op.i32shru, op.i32or,
                op.i32(1), op.i32add
            ];
            const channel = i => [op.get(pixel), op.i32(i * 8), op.i32shru, op.i32(255), op.i32and];
            const resultCode = codeOf(results.map(i => [op.get(i), op.i32truncs]));
            // Everything is rounded like in a Uint8ClampedArray.
            const add = (value, code) => [
                op.get(value), code, op.get(rest), op.f64mul, op.f64add, op.f64nearest, op.f64(255), op.f64min, op.set(value)
            ];

            return [
                op.f64(1), op.set(rest),
                global(L.TOUCHING_LAYERS), op.set(layer),
                global(L.TOUCHING_LAYERS_END), op.set(end),
                op.block(isDone, VOID, op.loop(nextLayer, VOID,
                    op.get(layer), op.get(end), op.i32eq, op.brIf(isDone),
                    op.block(skip, VOID,
                        isOutside(L.LAYER_OUTER), op.brIf(skip),
                        isOutside(L.LAYER_BOUNDS),
                        op.if(VOID, [
                            isOutside(L.LAYER_BOUNDS, number('size')), op.brIf(skip),
                            op.i32(0), op.return
                        ]),
                        flag(L.LAYER_KNOWN), op.i32eqz, op.if(VOID, [op.i32(0), op.return]),

                        // Shape#getPixel
                        op.f64(0.5),
                        x, field(L.LAYER_MATRIX), op.f64mul, y, field(L.LAYER_MATRIX + 8), op.f64mul, op.f64add,
                        field(L.LAYER_MATRIX + 16), op.f64add, op.f64sub, fround, op.set(localX),
                        x, field(L.LAYER_MATRIX + 24), op.f64mul, y, field(L.LAYER_MATRIX + 32), op.f64mul, op.f64add,
                        field(L.LAYER_MATRIX + 40), op.f64add, op.f64(0.5), op.f64add, fround, op.set(localY),
                        clean(localX), clean(localY),
                        isInside(localX), isInside(localY), op.i32and, op.i32eqz, op.brIf(skip),
                        index(localY, L.LAYER_ROWS), flag(L.LAYER_COLUMNS), op.i32mul,
                        index(localX, L.LAYER_COLUMNS), op.i32add, op.i32(2), op.i32shl,
                        flag(L.LAYER_DATA), op.i32add, op.i32load(), op.tee(pixel),
                        op.i32(24), op.i32shru, op.tee(alpha), op.i32eqz,
                        flag(L.LAYER_PREMULTIPLIED), op.i32eqz, op.i32and, op.brIf(skip),

                        op.get(rest), op.f64(1), op.f64eq,
                        op.if(VOID, [
                            op.get(alpha), op.i32(255), op.i32eq, flag(L.LAYER_HAS_GHOST), op.i32eqz, op.i32and,
                            // Usually nothing is transparent, so only one layer matters.
                            op.if(VOID, [codeOf([0, 1, 2].map(channel)), op.return]),
                            results.map(i => [op.f64(0), op.set(i)])
                        ]),

                        op.get(alpha), op.f64converts, op.set(newAlpha),
                        flag(L.LAYER_PREMULTIPLIED),
                        op.if(F64, op.f64(1), [op.get(newAlpha), op.f64(255), op.f64div]), op.set(factor),
                        colors.map((color, i) => [
                            channel(i), op.f64converts, op.get(factor), op.f64mul, op.f64nearest, op.set(color)
                        ]),
                        // EffectTransform.transformColor
                        flag(L.LAYER_HAS_GHOST), op.get(alpha), op.i32(0), op.i32ne, op.i32and,
                        op.if(VOID, [...colors, newAlpha].map(value => [
                            op.get(value), field(L.LAYER_GHOST), op.f64mul, op.f64nearest, op.set(value)
                        ])),
                        results.map((result, i) => add(result, op.get(colors[i]))),
                        op.get(rest), op.f64(1), op.get(newAlpha), op.f64(255), op.f64div, op.f64sub, op.f64mul,
                        op.tee(rest), op.f64(0), op.f64eq, op.if(VOID, [resultCode, op.return]),
                        op.get(rest), op.f64(1), op.f64eq,
                        op.get(colors[0]), op.get(colors[1]), op.f64add, op.get(colors[2]), op.f64add,
                        op.f64(0), op.f64ne, op.i32and, op.if(VOID, [op.i32(0), op.return])
                    ),
                    op.get(layer), op.i32(L.LAYER_SIZE), op.i32add, op.set(layer), op.br(nextLayer)
                )),
                op.get(rest), op.f64(1), op.f64eq, op.if(VOID, [global(L.TOUCHING_BACKGROUND), op.return]),
                results.map((result, i) => add(result, number(['red', 'green', 'blue'][i]))),
                resultCode
            ];
        }
    },

    // Shape#isTouching. (x, y, two numbers of the inverse matrix) -> i32: 0 or 1
    touchesPixel: {
        params: [F64, F64, F64, F64], results: [I32],
        make: (m, f) => {
            const local = f.local(F64);
            const column = f.local(I32);
            const row = f.local(I32);
            const at = f.local(I32);
            // Leaves an integer. Everything outside of the silhouette is -2 or less, or the size or more.
            const place = (code, size) => [
                code, fround, op.tee(local), op.f64(0),
                op.get(local), op.f64abs, op.f64(FLOATING_POINT_ERROR_ALLOWANCE), op.f64ge, op.select,
                global(size), op.i32(1), op.i32sub, op.f64converts, op.f64mul, op.f64floor, op.i32truncs
            ];
            const isInside = (local2, size) => [op.get(local2), global(size), op.i32ltu];
            const pixel = offset => [op.get(at), op.i32load8u(offset)];
            const hasColumn = isInside(column, L.TOUCHING_COLUMNS);
            const hasRow = isInside(row, L.TOUCHING_ROWS);
            const increase = local2 => [op.get(local2), op.i32(1), op.i32add, op.set(local2)];
            const look = [
                op.get(row), global(L.TOUCHING_COLUMNS), op.i32mul, op.get(column), op.i32add,
                global(L.TOUCHING_SILHOUETTE), op.i32add, op.set(at), pixel(0), op.if(VOID, [op.i32(1), op.return])
            ];
            const lookIfInside = [hasColumn, hasRow, op.i32and, op.if(VOID, look)];
            return [
                place([
                    op.f64(0.5),
                    op.get(0), number('i0'), op.f64mul, op.get(1), number('i4'), op.f64mul, op.f64add,
                    op.get(2), op.f64add, op.f64sub
                ], L.TOUCHING_COLUMNS), op.set(column),
                place([
                    op.get(0), number('i1'), op.f64mul, op.get(1), number('i5'), op.f64mul, op.f64add,
                    op.get(3), op.f64add, op.f64(0.5), op.f64add
                ], L.TOUCHING_ROWS), op.set(row),
                lookIfInside,
                global(L.TOUCHING_NEAREST), op.if(VOID, [op.i32(0), op.return]),
                // The next column, the next row, and both
                increase(column), lookIfInside,
                increase(row), lookIfInside,
                op.get(column), op.i32(1), op.i32sub, op.set(column), lookIfInside,
                op.i32(0)
            ];
        }
    }
};

const helpers = {
    ...touching.helpers,

    // (target, 0xRRGGBB) -> i32
    touchingColor: {
        params: 'ii', result: 'i',
        make: ({store, target, color}) => (T, packed) => store.touching.ask(T, target(T), color(packed))
    }
};

module.exports = {
    Touching,
    functions,
    helpers,
    compileTouching: touching.compileTouching
};
