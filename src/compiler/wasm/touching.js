// @ts-check

const {I32, F64, VOID, Label, op} = require('./encoder');
const {drawnPosition} = require('./target-code');
const {global, placeShape} = require('./own-shape');
const {findSprite} = require('./target');
const L = require('./layout');

/**
 * @fileoverview Answers "touching (sprite)" and "touching mouse-pointer" in WebAssembly if the sprites are far away from
 * each other, which is the most common answer. JavaScript does the rest.
 *
 * It compares the boxes around costumes, which are calculated from what is in memory. So this works without telling the
 * renderer about all changes first. Boxes can be a bit too large, and there is some space for rounding errors.
 *
 * Questions also have an effect: the renderer makes textures for the current size of all sprites that it looks at, and
 * larger textures have better silhouettes. So sizes for which there is no texture yet are left to JavaScript.
 *
 * If the same sprite asks again and again whether it is touching the same others while only it is moving, WebAssembly also
 * looks at pixels. It has a mask for this: which pixels of the stage the others cover, one byte for each. The values are the
 * ones of Mask in scratch-render's TouchingQueries. JavaScript fills in a part of it when something looks there for the
 * first time. The mask is right until something visible changes, except for the place of the sprite that asks.
 */

/** After preparing did not work, wait for this many questions the first time, and at most. */
const MIN_PAUSE = 4;
const MAX_PAUSE = 1024;

/** Make a mask after this many questions by the same sprite while the others didn't change. */
const MIN_QUESTIONS = 16;

/** If masks were only good for less answers than this each time, wait longer before trying again. */
const MIN_ANSWERS = 2;

/** How often that has to happen */
const MAX_USELESS = 4;

/** How many bytes of masks to have */
const MAX_MASKS = 8 * 1024 * 1024;

/** How many columns and rows of a mask to fill in at once. A power of 2 */
const TILE = 8;

// See Mask in scratch-render's TouchingQueries. Others only mean that JavaScript has to be asked.
const UNKNOWN = 0;
const EMPTY = 1;
const FULL = 2;
const ASK = 3;

/**
 * What is known about the sprite with some name.
 * @typedef TouchingSprite
 * @property {string} name
 * @property {number} address See TOUCHING_SPRITE_* in layout.js
 * @property {any} sprite null while it isn't known
 * @property {number} list Address of the list of targets
 * @property {number} capacity Length of that list
 * @property {number} pause Don't try to prepare for this many questions
 * @property {number} nextPause
 * @property {any} asker The target that asked the last time WebAssembly didn't know the answer
 * @property {number} questions How many times it did that while the mask stayed the same
 * @property {number} maskPause Don't use a mask for this many of these questions
 * @property {number} nextMaskPause
 * @property {number} useless How many times in a row a mask was good for only a few answers
 * @property {any} mask What scratch-render uses. It belongs to other drawables if maskVersion isn't its version.
 * @property {number} maskVersion
 * @property {number} pixels Address of the copy, 0 if there is none
 * @property {number} pixelsLength
 * @property {boolean} hasPixels Whether the copy is about the same version
 */

class SpriteTouching {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /** @type {TouchingSprite[]} */
        this.sprites = [];
        /** @type {Map<string, number>} Indexes in there */
        this.indexes = new Map();
        /** Whether any script asks about sprites or the mouse */
        this.isUsed = false;
        /** Whether the renderer answers questions in the way that we know. Set by Motion.checkFunctions(). */
        this.isUsual = false;
        /** Length of all masks */
        this.masksLength = 0;
        this.minQuestions = MIN_QUESTIONS;
    }

    /**
     * @param {string} name
     * @returns {number} Index in this.sprites
     */
    getIndex (name) {
        let index = this.indexes.get(name);
        if (typeof index === 'undefined') {
            const address = this.store.alloc(L.TOUCHING_SPRITE_SIZE);
            this.store.I32[(address + L.TOUCHING_SPRITE_COUNT) >>> 2] = -1;
            this.store.I32[(address + L.TOUCHING_SPRITE_STATE) >>> 2] = 0;
            this.store.I32[(address + L.TOUCHING_SPRITE_ANSWERS) >>> 2] = 0;
            index = this.sprites.length;
            this.sprites.push({
                name, address, sprite: null, list: 0, capacity: 0, pause: 0, nextPause: MIN_PAUSE,
                asker: null, questions: 0, maskPause: 0, nextMaskPause: MIN_QUESTIONS, useless: 0, mask: null, maskVersion: 0, pixels: 0, pixelsLength: 0, hasPixels: false
            });
            this.indexes.set(name, index);
        }
        return index;
    }

    /** @param {boolean} isUsual */
    setUsual (isUsual) {
        this.isUsual = isUsual;
        this.store.I32[L.CAN_TOUCH >>> 2] = isUsual ? 1 : 0;
    }

    /** @param {TouchingSprite} entry */
    forget (entry) {
        this.store.I32[(entry.address + L.TOUCHING_SPRITE_COUNT) >>> 2] = -1;
        this.store.I32[(entry.address + L.TOUCHING_SPRITE_STATE) >>> 2] = 0;
        entry.sprite = null;
    }

    /**
     * @param {any} sprite It has more or fewer clones now.
     */
    forgetSprite (sprite) {
        for (const entry of this.sprites) if (entry.sprite === sprite) this.forget(entry);
    }

    /** There can be other sprites now. */
    forgetAll () {
        for (const entry of this.sprites) this.forget(entry);
    }

    /** Extensions can change all of this directly. */
    beforeFrame () {
        const {I32} = this.store;
        for (const entry of this.sprites) {
            const {sprite, name, address} = entry;
            if (
                sprite !== null &&
                (sprite.name !== name || sprite.clones.length !== I32[(address + L.TOUCHING_SPRITE_COUNT) >>> 2])
            ) {
                this.forget(entry);
            }
        }
    }

    /**
     * @param {any} target
     * @param {number} address of the target
     * @param {number} index From getIndex()
     * @param {boolean} isReady true if WebAssembly knew enough, but some of the sprites are close.
     * @returns {boolean}
     */
    ask (target, address, index, isReady) {
        const entry = this.sprites[index];
        this.flush(target, address);
        const result = target.isTouchingObject(entry.name);
        if (isReady) {
            this.prepareMask(entry, target, address);
        } else if (this.isUsual) {
            if (entry.pause > 0) {
                entry.pause--;
            } else if (this.prepareTarget(target, address) && this.prepareSprite(entry)) {
                entry.nextPause = MIN_PAUSE;
            } else {
                entry.pause = entry.nextPause;
                entry.nextPause = Math.min(entry.nextPause * 2, MAX_PAUSE);
            }
        }
        return result;
    }

    /**
     * Same as Motion.flush(), but masks stay right if only the target that asks has moved.
     * @param {any} target
     * @param {number} address
     */
    flush (target, address) {
        const {I32, motion} = this.store;
        const hasOnlyMoved = (
            I32[L.DIRTY_TARGETS >>> 2] === address &&
            I32[(address + L.TARGET_NEXT_DIRTY) >>> 2] === 0 &&
            I32[(address + L.TARGET_DIRTY) >>> 2] === L.DIRTY_POSITION
        );
        const state = I32[L.TOUCHING_STATE >>> 2];
        motion.flush();
        if (!hasOnlyMoved) return;
        for (const entry of this.sprites) {
            // Pen lines can make the memory larger.
            if (entry.sprite === target.sprite) this.store.I32[(entry.address + L.TOUCHING_SPRITE_STATE) >>> 2] = 0;
        }
        this.store.I32[L.TOUCHING_STATE >>> 2] = state;
    }

    /**
     * Allow WebAssembly to look at pixels if that seems to be worth it.
     * @param {TouchingSprite} entry
     * @param {any} target The renderer just answered a question for it.
     * @param {number} address
     */
    prepareMask (entry, target, address) {
        const {store} = this;
        const {touching} = store;
        const {renderer} = store.runtime;
        // Its own place would be in the mask otherwise.
        if (entry.sprite === target.sprite || typeof renderer.getTouchingMask !== 'function') return;
        if (entry.maskPause > 0) {
            entry.maskPause--;
            return;
        }
        const state = renderer.getTouchingMask(target.drawableID);
        if (state === null) return;
        const {mask, shape} = state;
        if (entry.mask !== mask || entry.maskVersion !== mask.version) {
            entry.mask = mask;
            entry.maskVersion = mask.version;
            entry.hasPixels = false;
            entry.questions = 0;
        }
        if (entry.asker !== target) {
            entry.asker = target;
            entry.questions = 0;
        }
        if (entry.questions < this.minQuestions) {
            entry.questions++;
            return;
        }
        if (!this.isMaskUseful(entry)) return;
        if (renderer !== touching.renderer) {
            // We would not know about changes. So this works the next time.
            touching.connect(renderer);
            return;
        }
        if (!entry.hasPixels && !this.startMask(entry)) return;
        if (!touching.shape.prepare(address, target, shape, renderer, true)) return;
        store.I32[(entry.address + L.TOUCHING_SPRITE_ASKER) >>> 2] = address;
        store.I32[(entry.address + L.TOUCHING_SPRITE_STATE) >>> 2] = store.I32[L.TOUCHING_STATE >>> 2];
    }

    /**
     * Some sprites always move together with others, or only ask once per frame.
     * @param {TouchingSprite} entry Its mask can be used soon.
     * @returns {boolean} false if it's better to wait
     */
    isMaskUseful (entry) {
        const answers = (entry.address + L.TOUCHING_SPRITE_ANSWERS) >>> 2;
        if (this.store.I32[answers] >= MIN_ANSWERS) {
            entry.useless = 0;
            entry.nextMaskPause = MIN_QUESTIONS;
        } else if (++entry.useless > MAX_USELESS) {
            entry.useless = 0;
            entry.maskPause = entry.nextMaskPause;
            entry.nextMaskPause = Math.min(entry.nextMaskPause * 2, MAX_PAUSE);
        }
        this.store.I32[answers] = 0;
        return entry.maskPause === 0;
    }

    /**
     * Make a copy of a mask without any pixels.
     * @param {TouchingSprite} entry
     * @returns {boolean} false if there is no space
     */
    startMask (entry) {
        const {store} = this;
        const {address, mask} = entry;
        const length = mask.width * mask.height;
        if (length !== entry.pixelsLength) {
            if (this.masksLength - entry.pixelsLength + length > MAX_MASKS) return false;
            if (entry.pixels !== 0) store.free(entry.pixels);
            entry.pixels = store.alloc(length);
            this.masksLength += length - entry.pixelsLength;
            entry.pixelsLength = length;
        }
        store.U8.fill(UNKNOWN, entry.pixels, entry.pixels + length);
        const {left, right, bottom, top} = mask.getBounds();
        store.F64.set([left, right, bottom, top], (address + L.TOUCHING_SPRITE_BOUNDS) >>> 3);
        store.I32[(address + L.TOUCHING_SPRITE_ORIGIN) >>> 2] =
            entry.pixels - (mask.bottom * mask.width) - mask.left;
        store.I32[(address + L.TOUCHING_SPRITE_WIDTH) >>> 2] = mask.width;
        entry.hasPixels = true;
        return true;
    }

    /**
     * Fill in a part of a mask that WebAssembly uses now.
     * @param {number} index
     * @param {number} x Position of a pixel that isn't known yet
     * @param {number} y
     * @returns {number} its value
     */
    lookAt (index, x, y) {
        const {mask, maskVersion, pixels} = this.sprites[index];
        // scratch-render can use it for something else without telling us.
        if (mask.version !== maskVersion) return ASK;
        const {left, bottom, width, height} = mask;
        const firstX = Math.max(left, x & -TILE);
        const firstY = Math.max(bottom, y & -TILE);
        const lastX = Math.min(left + width - 1, x | (TILE - 1));
        const lastY = Math.min(bottom + height - 1, y | (TILE - 1));
        const {U8} = this.store;
        for (let row = firstY; row <= lastY; row++) {
            const start = pixels + ((row - bottom) * width) - left;
            for (let column = firstX; column <= lastX; column++) U8[start + column] = mask.look(column, row);
        }
        return U8[pixels + ((y - bottom) * width) + x - left];
    }

    /**
     * Allow WebAssembly to know where a target is. Call Motion.flush() before.
     * @param {any} target The renderer just looked at it for a question.
     * @param {number} address
     * @returns {boolean} false if that isn't possible
     */
    prepareTarget (target, address) {
        const {store} = this;
        const {motion} = store;
        if (store.I32[(address + L.TARGET_CAN_TOUCH) >>> 2] === 0) {
            if (
                !motion.prepareSimple(target, address) ||
                store.I32[(address + L.TARGET_COSTUMES) >>> 2] === 0 ||
                target._drawable._visible !== target.visible ||
                !motion.hasNormalTouching(target)
            ) {
                return false;
            }
            store.I32[(address + L.TARGET_CAN_TOUCH) >>> 2] = 1;
        }
        // The renderer doesn't look at anything else if it is hidden.
        return !target.visible || (motion.checkPlace(target, address) && this.prepareCostume(target, address));
    }

    /**
     * Remember for which sizes there are textures.
     * @param {any} target
     * @param {number} address
     * @returns {boolean}
     */
    prepareCostume (target, address) {
        const {motion, F64, I32} = this.store;
        const costume = I32[(address + L.TARGET_COSTUMES) >>> 2] +
            L.COSTUMES_FIRST + (target.currentCostume * L.COSTUME_SIZE);
        if (I32[(costume + L.COSTUME_VERSION) >>> 2] !== motion.skinVersion) motion.loadCostume(target);
        const low = (costume + L.COSTUME_TOUCH_LOW) >>> 3;
        const size = Math.abs(target.size);
        if (size > F64[low] && size <= F64[low + 1]) return true;
        const range = motion.renderer.getTouchingRange(target.drawableID);
        if (range === null) return false;
        F64[low] = range[0];
        F64[low + 1] = range[1];
        return true;
    }

    /**
     * @param {TouchingSprite} entry
     * @returns {boolean} false if that isn't possible
     */
    prepareSprite (entry) {
        const {store} = this;
        const sprite = findSprite(store.runtime, entry.name);
        if (sprite === null) return false;
        const {clones} = sprite;
        const addresses = clones.map(clone => store.getTarget(clone).address);
        for (let i = 0; i < clones.length; i++) {
            if (!this.prepareTarget(clones[i], addresses[i])) return false;
        }
        if (store.I32[(entry.address + L.TOUCHING_SPRITE_COUNT) >>> 2] !== -1 && entry.sprite === sprite) return true;
        if (clones.length > entry.capacity) {
            if (entry.list !== 0) store.free(entry.list);
            entry.capacity = clones.length * 2;
            entry.list = store.alloc(entry.capacity * 4);
        }
        store.I32.set(addresses, entry.list >>> 2);
        store.I32[(entry.address + L.TOUCHING_SPRITE_LIST) >>> 2] = entry.list;
        store.I32[(entry.address + L.TOUCHING_SPRITE_COUNT) >>> 2] = clones.length;
        entry.sprite = sprite;
        // Tell us about changes
        sprite._wasmTouching = this;
        return true;
    }

    /** The mouse could be somewhere else. */
    forgetMouse () {
        this.store.I32[L.MOUSE_BOX_READY >>> 2] = 0;
    }

    /**
     * @param {any} target
     * @param {number} address
     * @param {boolean} isReady true if WebAssembly knew where both are, but they are close
     * @returns {boolean} Whether the target touches the mouse
     */
    askMouse (target, address, isReady) {
        const {store} = this;
        const {motion, runtime} = store;
        motion.flush();
        const result = target.isTouchingObject('_mouse_');
        const {mouse} = runtime.ioDevices;
        if (this.isUsual && !isReady && mouse && this.prepareTarget(target, address)) {
            const bounds = runtime.renderer.clientSpaceToScratchBounds(mouse.getClientX(), mouse.getClientY());
            const {F64} = store;
            F64[L.MOUSE_BOX >>> 3] = (bounds.left + bounds.right) / 2;
            F64[(L.MOUSE_BOX + 8) >>> 3] = (bounds.bottom + bounds.top) / 2;
            F64[(L.MOUSE_BOX + 16) >>> 3] = (bounds.right - bounds.left) / 2;
            F64[(L.MOUSE_BOX + 24) >>> 3] = (bounds.top - bounds.bottom) / 2;
            store.I32[L.MOUSE_BOX_READY >>> 2] = 1;
        }
        return result;
    }
}

const self = op.get(0);

/**
 * Boxes can be this much larger than half the size of costumes: 1 because they are rounded to whole pixels, and half a
 * pixel of the costume for convex hulls, whose size depends on the size of the target.
 * @param {any} size code for the size in percent
 */
const extraSpace = size => [size, op.f64abs, op.f64(50), op.f64div, op.f64(2), op.f64add];

/**
 * Code for touchingSprite that returns 0 or 1 if a mask is enough to know that.
 * @param {any} m
 * @param {any} f
 * @param {any} useBoxes Where to go otherwise
 */
const lookAtMask = (m, f, useBoxes) => {
    const row = f.local(I32);
    const lastRow = f.local(I32);
    const firstColumn = f.local(I32);
    const column = f.local(I32);
    const lastColumn = f.local(I32);
    const pixel = f.local(I32);
    const start = f.local(I32);
    const nextRow = new Label();
    const nextColumn = new Label();
    const skip = new Label();
    const place = placeShape(m, f, useBoxes);
    const {left, right, bottom, top, i12, i13} = place;
    const bound = (value, offset, limit) => [
        op.get(value), op.get(1), op.f64load(L.TOUCHING_SPRITE_BOUNDS + offset), limit, op.set(value)
    ];
    return [
        op.get(1), op.i32load(L.TOUCHING_SPRITE_STATE), global(L.TOUCHING_STATE), op.i32ne, op.brIf(useBoxes),
        global(L.TOUCHING_SHAPE), self, op.i32ne, op.brIf(useBoxes),
        op.get(1), op.i32load(L.TOUCHING_SPRITE_ASKER), self, op.i32ne, op.brIf(useBoxes),
        global(L.CAN_TOUCH), op.i32eqz, op.brIf(useBoxes),
        self, op.i32load(L.TARGET_CAN_TOUCH), op.i32eqz, op.brIf(useBoxes),
        self, op.i32load(L.TARGET_VISIBLE), op.i32eqz, op.brIf(useBoxes),
        place.findBounds,
        bound(left, 0, op.f64max),
        bound(right, 8, op.f64min),
        bound(bottom, 16, op.f64max),
        bound(top, 24, op.f64min),
        op.get(left), op.get(right), op.f64gt, op.get(bottom), op.get(top), op.f64gt, op.i32or,
        op.if(VOID, [op.i32(0), op.return]),
        op.get(1), op.get(1), op.i32load(L.TOUCHING_SPRITE_ANSWERS), op.i32(1), op.i32add,
        op.i32store(L.TOUCHING_SPRITE_ANSWERS),
        place.findInverse,
        op.get(left), op.i32truncs, op.set(firstColumn),
        op.get(right), op.i32truncs, op.set(lastColumn),
        op.get(bottom), op.i32truncs, op.set(row),
        op.get(top), op.i32truncs, op.set(lastRow),
        op.loop(nextRow, VOID,
            op.get(1), op.i32load(L.TOUCHING_SPRITE_ORIGIN),
            op.get(row), op.get(1), op.i32load(L.TOUCHING_SPRITE_WIDTH), op.i32mul, op.i32add, op.set(start),
            op.get(firstColumn), op.set(column),
            op.loop(nextColumn, VOID,
                op.block(skip, VOID,
                    op.get(start), op.get(column), op.i32add, op.i32load8u(), op.tee(pixel),
                    op.i32(EMPTY), op.i32eq, op.brIf(skip),
                    op.get(column), op.f64converts, op.get(row), op.f64converts, op.get(i12), op.get(i13),
                    op.call(m.use('touchesPixel')), op.i32eqz, op.brIf(skip),
                    op.get(pixel), op.i32(UNKNOWN), op.i32eq,
                    op.if(VOID, [
                        op.get(2), op.get(column), op.get(row), op.call(m.js('lookAtMask')), op.tee(pixel),
                        op.i32(EMPTY), op.i32eq, op.brIf(skip)
                    ]),
                    op.get(pixel), op.i32(FULL), op.i32ne, op.brIf(useBoxes),
                    op.i32(1), op.return
                ),
                op.get(column), op.i32(1), op.i32add, op.tee(column),
                op.get(lastColumn), op.i32les, op.brIf(nextColumn)
            ),
            op.get(row), op.i32(1), op.i32add, op.tee(row), op.get(lastRow), op.i32les, op.brIf(nextRow)
        ),
        op.i32(0), op.return
    ];
};

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
    // (target) -> 1 if FENCE_WIDTH and so on are right for it, 0 if only JavaScript knows where it is
    findBox: {
        params: [I32], results: [I32],
        make: m => [
            self, op.i32load(L.TARGET_CAN_TOUCH), self, op.i32load(L.TARGET_IN_PLACE), op.i32and, op.i32eqz,
            op.if(VOID, [op.i32(0), op.return]),
            self, op.i32load(L.FENCE_READY),
            op.if(I32, op.i32(1), [self, op.call(m.use('fitShape'))])
        ]
    },

    // (target) -> 1 if asking about it doesn't make a texture
    hasTouchingTexture: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const costume = f.local(I32);
            const size = [self, op.f64load(L.TARGET_SIZE), op.f64abs];
            return [
                self, op.call(m.use('costume')), op.set(costume),
                size, op.get(costume), op.f64load(L.COSTUME_TOUCH_LOW), op.f64gt,
                size, op.get(costume), op.f64load(L.COSTUME_TOUCH_HIGH), op.f64le, op.i32and
            ];
        }
    },

    // (target, address of a TouchingSprite, its index) -> 0 or 1
    touchingSprite: {
        params: [I32, I32, I32], results: [I32],
        make: (m, f) => {
            const at = f.local(I32);
            const end = f.local(I32);
            const other = f.local(I32);
            const isClose = f.local(I32);
            const isReady = f.local(I32);
            const x = f.local(F64);
            const y = f.local(F64);
            const width = f.local(F64);
            const height = f.local(F64);
            const useJS = new Label();
            const done = new Label();
            const next = new Label();
            const skip = new Label();
            const useBoxes = new Label();
            const isFar = (position, property, middle, size, half) => [
                op.get(position),
                drawnPosition(m, property, op.get(other)), op.get(other), op.f64load(middle), op.f64add,
                op.f64sub, op.f64abs,
                op.get(size), op.get(other), op.f64load(half), op.f64add,
                extraSpace([op.get(other), op.f64load(L.TARGET_SIZE)]), op.f64add, op.f64gt
            ];
            return [
                op.block(useBoxes, VOID, lookAtMask(m, f, useBoxes)),
                op.block(useJS, VOID,
                    global(L.CAN_TOUCH), op.i32eqz, op.brIf(useJS),
                    op.get(1), op.i32load(L.TOUCHING_SPRITE_COUNT), op.tee(end), op.i32(0), op.i32lts, op.brIf(useJS),
                    self, op.i32load(L.TARGET_CAN_TOUCH), op.i32eqz, op.brIf(useJS),
                    self, op.i32load(L.TARGET_VISIBLE), op.i32eqz, op.if(VOID, [op.i32(0), op.return]),
                    self, op.call(m.use('findBox')), op.i32eqz, op.brIf(useJS),
                    // For questions about this target, any size is fine if one is.
                    self, op.call(m.use('costume')), op.f64load(L.COSTUME_TOUCH_LOW), op.f64(Infinity), op.f64eq,
                    op.brIf(useJS),
                    drawnPosition(m, L.TARGET_X), self, op.f64load(L.FENCE_X), op.f64add, op.set(x),
                    drawnPosition(m, L.TARGET_Y), self, op.f64load(L.FENCE_Y), op.f64add, op.set(y),
                    self, op.f64load(L.FENCE_WIDTH), extraSpace([self, op.f64load(L.TARGET_SIZE)]), op.f64add,
                    op.set(width),
                    self, op.f64load(L.FENCE_HEIGHT), extraSpace([self, op.f64load(L.TARGET_SIZE)]), op.f64add,
                    op.set(height),

                    op.get(1), op.i32load(L.TOUCHING_SPRITE_LIST), op.tee(at),
                    op.get(end), op.i32(2), op.i32shl, op.i32add, op.set(end),
                    op.block(done, VOID, op.loop(next, VOID,
                        op.get(at), op.get(end), op.i32eq, op.brIf(done),
                        op.block(skip, VOID,
                            op.get(at), op.i32load(), op.tee(other), self, op.i32eq, op.brIf(skip),
                            // While something is dragged, this is 0.
                            op.get(other), op.i32load(L.TARGET_CAN_TOUCH), op.i32eqz, op.brIf(useJS),
                            op.get(other), op.i32load(L.TARGET_VISIBLE), op.i32eqz, op.brIf(skip),
                            op.get(other), op.call(m.use('findBox')), op.i32eqz, op.brIf(useJS),
                            op.get(other), op.call(m.use('hasTouchingTexture')), op.i32eqz, op.brIf(useJS),
                            isFar(x, L.TARGET_X, L.FENCE_X, width, L.FENCE_WIDTH), op.brIf(skip),
                            isFar(y, L.TARGET_Y, L.FENCE_Y, height, L.FENCE_HEIGHT), op.brIf(skip),
                            op.i32(1), op.set(isClose)
                        ),
                        op.get(at), op.i32(4), op.i32add, op.set(at), op.br(next)
                    )),
                    op.get(isClose), op.i32eqz, op.if(VOID, [op.i32(0), op.return]),
                    op.i32(1), op.set(isReady)
                ),
                self, op.get(2), op.get(isReady), op.call(m.js('touchingSpriteSlow'))
            ];
        }
    },

    // (target) -> 0 or 1
    touchingMouse: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const isReady = f.local(I32);
            const isFar = (box, property, middle, half) => [
                drawnPosition(m, property), self, op.f64load(middle), op.f64add,
                op.i32(0), op.f64load(L.MOUSE_BOX + box), op.f64sub, op.f64abs,
                self, op.f64load(half), op.i32(0), op.f64load(L.MOUSE_BOX + box + 16), op.f64add,
                extraSpace([self, op.f64load(L.TARGET_SIZE)]), op.f64add, op.f64gt
            ];
            return [
                op.i32(0), op.i32load(L.CAN_TOUCH), op.i32(0), op.i32load(L.MOUSE_BOX_READY), op.i32and,
                op.if(VOID, [
                    self, op.call(m.use('findBox')),
                    op.if(VOID, [
                        isFar(0, L.TARGET_X, L.FENCE_X, L.FENCE_WIDTH),
                        isFar(8, L.TARGET_Y, L.FENCE_Y, L.FENCE_HEIGHT), op.i32or,
                        op.if(VOID, [op.i32(0), op.return]),
                        op.i32(1), op.set(isReady)
                    ])
                ]),
                self, op.get(isReady), op.call(m.js('touchingMouseSlow'))
            ];
        }
    }
};

const helpers = {
    // (target, index of the sprite, whether WebAssembly knew enough) -> 0 or 1
    touchingSpriteSlow: {
        params: 'iii', result: 'i',
        make: ({store, target}) => (T, index, isReady) => (
            store.spriteTouching.ask(target(T), T, index, isReady !== 0) ? 1 : 0
        )
    },
    // (index of the sprite, x, y) -> value of that pixel
    lookAtMask: {
        params: 'iii', result: 'i',
        make: ({store}) => (index, x, y) => store.spriteTouching.lookAt(index, x, y)
    },
    // (target, whether WebAssembly knew enough) -> 0 or 1
    touchingMouseSlow: {
        params: 'ii', result: 'i',
        make: ({store, target}) => (T, isReady) => (store.spriteTouching.askMouse(target(T), T, isReady !== 0) ? 1 : 0)
    }
};

/**
 * Compile "touching ( )".
 * @param {any} generator WasmGenerator
 * @param {any} object The input. Has to be a constant.
 * @returns {any} code that leaves i32
 */
const compileTouching = (generator, object) => {
    const name = `${object.inputs.value}`;
    if (name === '_edge_') return [self, op.call(generator.use('touchingEdge'))];
    generator.store.spriteTouching.isUsed = true;
    if (name === '_mouse_') return [self, op.call(generator.use('touchingMouse'))];
    const touching = generator.store.spriteTouching;
    const index = touching.getIndex(name);
    return [
        self, op.i32(touching.sprites[index].address), op.i32(index), op.call(generator.use('touchingSprite'))
    ];
};

module.exports = {SpriteTouching, functions, helpers, compileTouching};
