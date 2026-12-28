// @ts-check

const {I32, F64, VOID, Label, op} = require('./encoder');
const {drawnPosition} = require('./target-code');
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
 */

/** After preparing did not work, wait for this many questions the first time, and at most. */
const MIN_PAUSE = 4;
const MAX_PAUSE = 1024;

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
 */

class SpriteTouching {
    /** @param {import('./store').Store} store */
    constructor (store) {
        this.store = store;
        /** @type {TouchingSprite[]} */
        this.sprites = [];
        /** @type {Map<string, number>} Indexes in there */
        this.indexes = new Map();
        /** Whether the renderer answers questions in the way that we know. Set by Motion.checkFunctions(). */
        this.isUsual = false;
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
            index = this.sprites.length;
            this.sprites.push({name, address, sprite: null, list: 0, capacity: 0, pause: 0, nextPause: MIN_PAUSE});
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
        this.store.motion.flush();
        const result = target.isTouchingObject(entry.name);
        if (!isReady && this.isUsual) {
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
     * @returns {boolean} Whether the target touches the mouse
     */
    askMouse (target, address) {
        const {store} = this;
        const {motion, runtime} = store;
        motion.flush();
        const result = target.isTouchingObject('_mouse_');
        const {mouse} = runtime.ioDevices;
        if (this.isUsual && mouse && this.prepareTarget(target, address)) {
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
            const isFar = (position, property, middle, size, half) => [
                op.get(position),
                drawnPosition(m, property, op.get(other)), op.get(other), op.f64load(middle), op.f64add,
                op.f64sub, op.f64abs,
                op.get(size), op.get(other), op.f64load(half), op.f64add,
                extraSpace([op.get(other), op.f64load(L.TARGET_SIZE)]), op.f64add, op.f64gt
            ];
            return [
                op.block(useJS, VOID,
                    op.i32(0), op.i32load(L.CAN_TOUCH), op.i32eqz, op.brIf(useJS),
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
        make: m => {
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
                        op.if(VOID, [op.i32(0), op.return])
                    ])
                ]),
                self, op.call(m.js('touchingMouseSlow'))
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
    touchingMouseSlow: {
        params: 'i', result: 'i',
        make: ({store, target}) => T => (store.spriteTouching.askMouse(target(T), T) ? 1 : 0)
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
    if (name === '_mouse_') return [self, op.call(generator.use('touchingMouse'))];
    const touching = generator.store.spriteTouching;
    const index = touching.getIndex(name);
    return [
        self, op.i32(touching.sprites[index].address), op.i32(index), op.call(generator.use('touchingSprite'))
    ];
};

module.exports = {SpriteTouching, functions, helpers, compileTouching};
