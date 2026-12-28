// @ts-check

const RenderedTarget = require('../../sprites/rendered-target');
const Scratch3LooksBlocks = require('../../blocks/scratch3_looks');
const Scratch3MotionBlocks = require('../../blocks/scratch3_motion');
const Scratch3PenBlocks = require('../../extensions/scratch3_pen');
const Cast = require('../../util/cast');
const {WasmRenderedTarget, MOVING_FUNCTIONS, attachPenState} = require('./target');
const L = require('./layout');

/**
 * @fileoverview The JavaScript half of moving sprites and drawing with the pen in WebAssembly. The other half is in
 * motion-functions.js.
 *
 * WebAssembly changes a target's properties in memory and remembers that this target is "dirty". It writes pen lines to
 * a buffer. The renderer and the runtime are told about all of that by flush(), which runs before JavaScript could
 * notice: when a script finishes or pauses, and before blocks written in JavaScript, except for those that are known
 * not to care. So while a script moves a sprite 1000 times, its Drawable is only updated once.
 *
 * WebAssembly only does the simple cases. If TARGET_REACH_X or PEN_READY say that it can't, it calls the functions in
 * helpers below. They either prepare what is missing or let the normal implementation of the block do it. That is also
 * what happens if an extension replaced one of the functions that are not called anymore otherwise.
 */

/**
 * Functions that WebAssembly does the work of. If one of them is replaced, the replacement has to run.
 * @typedef {object} Originals
 * @property {string[]} names
 * @property {Record<string, Function>} functions
 * @property {(function(any, Record<string, Function>): boolean)|null} isPatched
 */

/**
 * @param {any} object
 * @param {string[]} names
 * @returns {Originals}
 */
const originals = (object, names) => ({
    names,
    functions: Object.fromEntries(names.map(name => [name, object[name]])),
    isPatched: null
});

/**
 * @param {any} object
 * @param {Originals} expected
 * @returns {boolean} true if one of the functions was replaced
 */
const isPatched = (object, expected) => {
    if (expected.isPatched === null) {
        // This runs in each frame and for each clone. A loop over the names would make each of these property accesses
        // several times slower.
        const checks = expected.names.map(name => `object.${name} !== functions.${name}`);
         
        const func = new Function('object', 'functions', `return ${checks.join(' ||\n')};`);
        expected.isPatched = /** @type {any} */ (func);
    }
    // @ts-ignore
    return expected.isPatched(object, expected.functions);
};

const TARGET_FUNCTIONS = originals(RenderedTarget.prototype, MOVING_FUNCTIONS);

const EDGE_FUNCTIONS = originals(RenderedTarget.prototype, ['isTouchingObject', 'isTouchingEdge', 'getBounds']);

/** How many convex hulls to keep in memory */
const MAX_HULLS = 500;

const LOOKS_FUNCTIONS = originals(Scratch3LooksBlocks.prototype, [
    '_setCostume',
    'clampEffect',
    '_getBubbleState',
    '_renderBubble'
]);

const MOTION_FUNCTIONS = originals(Scratch3MotionBlocks.prototype, ['_moveSteps']);

const PEN_FUNCTIONS = originals(Scratch3PenBlocks.prototype, [
    '_getPenState',
    '_getPenLayerID',
    '_penDown',
    '_penUp',
    '_setPenColorToColor',
    '_updatePenColor',
    '_setOrChangeColorParam',
    '_transparencyToAlpha',
    '_clampColorParam',
    '_wrapColor',
    '_changePenSizeBy',
    '_setPenSizeTo',
    '_clampPenSize',
    '_stamp',
    '_setPenHueToNumber',
    '_changePenHueBy',
    '_setPenShadeToNumber',
    '_changePenShadeBy',
    '_legacyUpdatePenColor'
]);

/** @type {Array<'color'|'saturation'|'brightness'|'transparency'>} Indexes are used by penSetParamSlow */
const PEN_PARAMS = ['color', 'saturation', 'brightness', 'transparency'];
/** Bits of effects that make the renderer forget the convex hull: fisheye, whirl, pixelate, and mosaic */
const SHAPE_EFFECTS = 0b0011110;
/** In the order of StampBuffer in scratch-render */
const STAMP_UNIFORMS = [
    'u_color', 'u_brightness', 'u_ghost', 'u_fisheye', 'u_whirl', 'u_pixelate', 'u_mosaic'
];
/** Bits for penSetLegacy */
const LEGACY_CHANGE = 1;
const LEGACY_SHADE = 2;

/** The bit of an effect in TARGET_DIRTY is DIRTY_EFFECT << its index */
const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];

/**
 * The sprite that each costume is watched for. See watchCostume().
 * @type {WeakMap<any, any>}
 */
const watchedCostumes = new WeakMap();

class Motion {
    /**
     * @param {import('./store').Store} store
     */
    constructor (store) {
        this.store = store;
        this.runtime = store.runtime;

        /** WebAssembly can move sprites. */
        this.canMove = false;
        /** WebAssembly can do the pen blocks. */
        this.canUsePen = false;
        /** WebAssembly can fence sprites. */
        this.canFence = false;
        this.fenceShape = new Float64Array(4);
        /** flush() is telling the renderer about changes that are already in memory. */
        this.isFlushing = false;
        /** WebAssembly can find out whether sprites touch the edge. */
        this.canFindEdge = false;
        /**
         * Convex hulls in memory, see TARGET_HULL. Drawables that look the same share the array, and it never changes.
         * @type {Map<any, number>}
         */
        this.hulls = new Map();
        /** @type {Set<any>} Sprites whose costumes are in memory, as _wasmCostumes */
        this.sprites = new Set();

        // Settings that the values in memory were made for
        this.renderer = null;
        this.penExtension = null;
        this.penSkin = null;
        this.monitorVersion = -1;
        this.fencing = true;
        this.miscLimits = true;
        this.highQuality = false;
        this.right = 0;
        this.top = 0;
        this.stageWidth = 0;
        this.stageHeight = 0;
        this.skinVersion = 0;
        this.penQuality = 1;
        this.interpolation = false;

        this.penLines = store.alloc(L.PEN_LINES * L.PEN_LINE_SIZE);
        store.I32[L.PENDING >>> 2] = 0;
        store.I32[L.DIRTY_TARGETS >>> 2] = 0;
        store.I32[L.PEN_NEXT >>> 2] = this.penLines;
        store.I32[L.PEN_LIMIT >>> 2] = this.penLines + (L.PEN_LINES * L.PEN_LINE_SIZE);
        /** Address of the first stamp. 0 until something is stamped. */
        this.stamps = 0;
        store.I32[L.STAMP_NEXT >>> 2] = 0;
        store.I32[L.STAMP_LIMIT >>> 2] = 0;
        store.I32[L.STAMP_START >>> 2] = 0;
        store.I32[L.CAN_STAMP >>> 2] = 0;

        /** Address of f64[256]: i / 255 */
        this.divide255 = store.alloc(256 * 8);
        for (let i = 0; i < 256; i++) store.F64[(this.divide255 >>> 3) + i] = i / 255;

        /**
         * States of text bubbles that prepareSilent() has changed
         * @type {WeakSet<any>}
         */
        this.watchedBubbles = new WeakSet();
        /** Address of a table with recently used colors, see penColorEntry */
        this.penColors = store.alloc(L.PEN_COLORS * L.PEN_COLOR_SIZE);
        store.I32.fill(0, this.penColors >>> 2, (this.penColors + (L.PEN_COLORS * L.PEN_COLOR_SIZE)) >>> 2);

        this.checkFunctions();
    }

    /**
     * Look for functions that were replaced by extensions. This is done before each frame and after running a block
     * from an extension for the first time.
     */
    checkFunctions () {
        const {runtime} = this;
        const renderer = runtime.renderer || null;
        const pen = runtime.ext_pen || null;
        const motion = runtime.ext_scratch3_motion;
        const looks = runtime.ext_scratch3_looks;
        const isMotionPatched =
            isPatched(RenderedTarget.prototype, TARGET_FUNCTIONS) ||
            isPatched(WasmRenderedTarget.prototype, TARGET_FUNCTIONS) ||
            (!!looks && isPatched(looks, LOOKS_FUNCTIONS)) ||
            (!!motion && isPatched(motion, MOTION_FUNCTIONS));
        const isPenPatched = pen !== null &&
            (isPatched(pen, PEN_FUNCTIONS) || pen._onTargetMoved !== pen._originalOnTargetMoved);
        if (isMotionPatched || isPenPatched) this.noteForeignCode();
        const canMove = !!renderer && !!motion && !!looks && !isMotionPatched;
        const canFence = canMove && typeof renderer.hasNormalFencing === 'function' && renderer.hasNormalFencing();
        const canFindEdge = canMove &&
            typeof renderer.hasNormalBounds === 'function' && renderer.hasNormalBounds() &&
            !isPatched(RenderedTarget.prototype, EDGE_FUNCTIONS) &&
            !isPatched(WasmRenderedTarget.prototype, EDGE_FUNCTIONS);
        const canUsePen = canMove && pen !== null && !isPenPatched &&
            typeof renderer.canDrawPenLines === 'function' &&
            renderer.canDrawPenLines(pen._penSkinId);
        if (
            canMove !== this.canMove ||
            canFence !== this.canFence ||
            canFindEdge !== this.canFindEdge ||
            canUsePen !== this.canUsePen ||
            pen !== this.penExtension
        ) {
            this.canMove = canMove;
            this.canFence = canFence;
            this.canFindEdge = canFindEdge;
            this.canUsePen = canUsePen;
            this.penExtension = pen;
            this.forgetEverything();
        }
        this.checkSettings();
    }

    /** Runs before each frame. */
    beforeFrame () {
        this.checkFunctions();
        for (const sprite of this.sprites) {
            // Extensions can change the array of costumes directly.
            const count = this.store.I32[(sprite._wasmCostumes + L.COSTUMES_COUNT) >>> 2];
            if (sprite.costumes_.length !== count) sprite.onCostumesChanged();
        }
    }

    /**
     * Moving sprites now runs something that does not come from us, which can do anything. Scripts that start from now
     * on are compiled again, see hasForeignCode in wasmgen.js. The ones that are already running call the functions of
     * extensions too, but only see what those do to variables if they read them from memory.
     */
    noteForeignCode () {
        const {runtime} = this;
        if (runtime.wasmHasForeignCode) return;
        runtime.wasmHasForeignCode = true;
        // Tests use objects that aren't a complete runtime.
        if (runtime.resetAllCaches) runtime.resetAllCaches();
    }

    /**
     * Look for settings that changed. This has to run each time JavaScript might have changed them, so it has to be
     * quick.
     */
    checkSettings () {
        const {runtime} = this;
        this.store.touching.noteForeignCode();
        const {monitorBlocks} = runtime;
        if (monitorBlocks && monitorBlocks._version !== this.monitorVersion) {
            this.monitorVersion = monitorBlocks._version;
            this.store.I32[L.MONITOR_VERSION >>> 2] += 2;
        }
        const {runtimeOptions} = runtime;
        const renderer = runtime.renderer || null;
        if (
            runtimeOptions.fencing !== this.fencing ||
            runtimeOptions.miscLimits !== this.miscLimits ||
            runtime.interpolationEnabled !== this.interpolation ||
            renderer !== this.renderer ||
            (renderer !== null && (
                renderer.useHighQualityRender !== this.highQuality ||
                renderer._xRight !== this.right ||
                renderer._yTop !== this.top
            )) ||
            runtime.stageWidth !== this.stageWidth ||
            runtime.stageHeight !== this.stageHeight ||
            (this.penSkin !== null && this.penSkin.renderQuality !== this.penQuality)
        ) {
            this.updateSettings();
        }
        if (renderer !== null && renderer.skinVersion !== this.skinVersion) {
            this.skinVersion = renderer.skinVersion;
            this.store.I32[L.SKIN_VERSION >>> 2] = this.skinVersion;
        }
        if (this.stamps !== 0) this.checkStamps();
    }

    updateSettings () {
        const {runtime, store} = this;
        const {runtimeOptions} = runtime;
        const renderer = runtime.renderer || null;
        this.fencing = runtimeOptions.fencing;
        this.miscLimits = runtimeOptions.miscLimits;
        this.interpolation = runtime.interpolationEnabled;
        this.renderer = renderer;
        if (renderer) {
            this.highQuality = renderer.useHighQualityRender;
            this.right = renderer._xRight;
            this.top = renderer._yTop;
        }
        this.penQuality = this.penSkin === null ? 1 : this.penSkin.renderQuality;

        store.I32[L.INTERPOLATION >>> 2] = this.interpolation ? 1 : 0;
        store.F64[L.STAGE_RIGHT >>> 3] = this.right;
        store.F64[L.STAGE_TOP >>> 3] = this.top;
        store.I32[L.HIGH_QUALITY >>> 2] = this.highQuality ? 1 : 0;
        store.I32[L.FENCING >>> 2] = this.fencing ? 1 : 0;
        this.stageWidth = runtime.stageWidth;
        this.stageHeight = runtime.stageHeight;
        // See RenderedTarget.setSize
        store.F64[L.MAX_WIDTH >>> 3] = 1.5 * this.stageWidth;
        store.F64[L.MAX_HEIGHT >>> 3] = 1.5 * this.stageHeight;
        store.F64[L.PEN_QUALITY >>> 3] = this.penQuality;
        // Same as _clampPenSize in the pen extension
        const isLimited = !this.highQuality && this.miscLimits;
        store.F64[L.PEN_SIZE_MIN >>> 3] = isLimited ? Scratch3PenBlocks.PEN_SIZE_RANGE.min : 0;
        store.F64[L.PEN_SIZE_MAX >>> 3] = isLimited ? Scratch3PenBlocks.PEN_SIZE_RANGE.max : Infinity;
        this.forgetEverything();
    }

    /** Everything has to be prepared again. */
    forgetEverything () {
        const {store} = this;
        for (const memory of store.targets) {
            if (!memory) continue;
            memory.target.forgetReach();
            store.I32[(memory.address + L.PEN_READY) >>> 2] = 0;
        }
    }

    /** Pass on everything that WebAssembly did so far. */
    flush () {
        const {store, runtime} = this;
        const pending = store.I32[L.PENDING >>> 2];
        if (pending === 0) return;
        store.I32[L.PENDING >>> 2] = 0;

        // The pen extension does nothing if it gets the same color as the last time.
        if ((pending & L.PENDING_PEN_COLOR) !== 0) runtime.ext_pen._lastColorPenState = null;

        const first = store.I32[L.DIRTY_TARGETS >>> 2];
        store.I32[L.DIRTY_TARGETS >>> 2] = 0;
        this.isFlushing = true;
        try {
            this.flushTargets(first);
        } finally {
            this.isFlushing = false;
        }

        const end = store.I32[L.PEN_NEXT >>> 2];
        const lastStamp = store.I32[L.STAMP_NEXT >>> 2];
        if (end !== this.penLines || lastStamp !== this.stamps) {
            store.I32[L.PEN_NEXT >>> 2] = this.penLines;
            store.I32[L.STAMP_NEXT >>> 2] = this.stamps;
            const skinId = runtime.ext_pen._getPenLayerID();
            const start = this.penLines >>> 2;
            if (lastStamp === this.stamps) {
                runtime.renderer.penLines(skinId, store.F32, start, end >>> 2);
            } else {
                const count = (lastStamp - this.stamps) / L.STAMP_SIZE;
                runtime.renderer.penLinesAndStamps(
                    skinId, store.F32, start, end >>> 2, store.I32, this.stamps >>> 2, count
                );
            }
        }
        if (store.I32[L.REDRAW >>> 2] !== 0) runtime.requestRedraw();
    }

    /**
     * @param {number} address First one in the list of targets that changed
     */
    flushTargets (address) {
        const {store, runtime} = this;
        const {renderer} = runtime;
        while (address !== 0) {
            const dirty = store.I32[(address + L.TARGET_DIRTY) >>> 2];
            const next = store.I32[(address + L.TARGET_NEXT_DIRTY) >>> 2];
            store.I32[(address + L.TARGET_DIRTY) >>> 2] = 0;
            const {target} = store.targets[store.I32[(address + L.TARGET_INDEX) >>> 2]];
            const drawable = target._drawable;
            if (drawable) {
                if ((dirty & L.DIRTY_COSTUME) !== 0) {
                    renderer.updateDrawableSkinId(
                        target.drawableID,
                        target.sprite.costumes[target.currentCostume].skinId
                    );
                }
                if ((dirty & L.DIRTY_VISIBLE) !== 0) {
                    renderer.updateDrawableVisible(target.drawableID, target.visible);
                }
                // Switching to another costume and back also makes the renderer forget the convex hull, and so does hiding
                // and showing. It decides how big the area is that stamps and touching blocks use.
                if ((dirty & L.DIRTY_SHAPE) !== 0) drawable.setConvexHullDirty();
                if ((dirty & L.DIRTY_POSITION) !== 0) drawable.setPosition(target.x, target.y);
                if ((dirty & L.DIRTY_DIRECTION) !== 0) {
                    const {direction, scale} = target._getRenderedDirectionAndScale();
                    renderer.updateDrawableDirectionScale(target.drawableID, direction, scale);
                }
                if (dirty >= L.DIRTY_EFFECT) this.flushEffects(target, address, dirty);
            }
            // Effects don't do this.
            if ((dirty & (L.DIRTY_EFFECT - 1)) !== 0) runtime.requestTargetsUpdate(target);
            address = next;
        }
    }

    /**
     * @param {any} target
     * @param {number} address
     * @param {number} dirty
     */
    flushEffects (target, address, dirty) {
        const drawable = target._drawable;
        const first = (address + L.TARGET_EFFECTS) >>> 3;
        for (let i = 0; i < EFFECTS.length; i++) {
            if ((dirty & (L.DIRTY_EFFECT << i)) === 0) continue;
            const value = this.store.F64[first + i];
            // "clear graphic effects" is often used without any effects. The bits are the same as in ShaderManager.
            if (value === 0 && Object.is(target.effects[EFFECTS[i]], value) && (drawable.enabledEffects & (1 << i)) === 0) {
                if ((SHAPE_EFFECTS & (1 << i)) !== 0) drawable.setConvexHullDirty();
                continue;
            }
            target.effects[EFFECTS[i]] = value;
            this.runtime.renderer.updateDrawableEffect(target.drawableID, EFFECTS[i], value);
        }
        if ((dirty & L.DIRTY_CLEARED) !== 0) {
            for (const name of Object.keys(target.effects)) {
                if (EFFECTS.includes(name)) continue;
                target.effects[name] = 0;
                this.runtime.renderer.updateDrawableEffect(target.drawableID, name, 0);
            }
        }
    }

    // --- Costumes ---

    /**
     * @param {any} sprite
     * @returns {number} Address of the sprite's costumes, see COSTUMES_* in layout.js
     */
    getCostumes (sprite) {
        if (sprite._wasmCostumes) return sprite._wasmCostumes;
        const {store} = this;
        const count = sprite.costumes.length;
        const names = L.COSTUMES_FIRST + (count * L.COSTUME_SIZE);
        // A power of 2 with a lot of space left
        const nameCount = 1 << Math.max(4, Math.min(12, 33 - Math.clz32(count)));
        // The last name also needs a second place
        const size = names + ((nameCount + 1) * L.COSTUME_NAME_SIZE);
        const address = store.alloc(size);
        store.I32.fill(0, address >>> 2, (address + size) >>> 2);
        store.I32[(address + L.COSTUMES_COUNT) >>> 2] = count;
        store.I32[(address + L.COSTUMES_NAMES) >>> 2] = address + names;
        store.I32[(address + L.COSTUMES_NAMES_MASK) >>> 2] = nameCount - 1;
        for (let i = 0; i < count; i++) {
            store.I32[(address + L.COSTUMES_FIRST + (i * L.COSTUME_SIZE) + L.COSTUME_SKIN) >>> 2] =
                sprite.costumes[i].skinId;
            this.watchCostume(sprite, sprite.costumes[i]);
        }
        Object.defineProperty(sprite, '_wasmCostumes', {value: address, writable: true, configurable: true});
        this.sprites.add(sprite);
        return address;
    }

    /**
     * Notice when the skin or name of a costume is replaced without telling the sprite.
     * @param {any} sprite
     * @param {any} costume
     */
    watchCostume (sprite, costume) {
        if (watchedCostumes.get(costume) === sprite) return;
        watchedCostumes.set(costume, sprite);
        for (const property of ['skinId', 'name']) {
            let current = costume[property];
            Object.defineProperty(costume, property, {
                get: () => current,
                set: value => {
                    if (value === current) return;
                    // Changes so far were made with the old one.
                    if (sprite.runtime.wasmStore) sprite.runtime.wasmStore.motion.flush();
                    current = value;
                    sprite.onCostumesChanged();
                },
                enumerable: true,
                configurable: true
            });
        }
    }

    /**
     * The list of costumes has changed.
     * @param {any} sprite
     */
    forgetCostumes (sprite) {
        if (!sprite._wasmCostumes) return;
        this.flush();
        this.store.free(sprite._wasmCostumes);
        sprite._wasmCostumes = 0;
        this.sprites.delete(sprite);
        for (const clone of sprite.clones) {
            if (clone instanceof WasmRenderedTarget) clone.forgetReach();
        }
    }

    /** Handles of strings are about to be used for other strings. */
    forgetCostumeNames () {
        const {I32} = this.store;
        for (const sprite of this.sprites) {
            const start = I32[(sprite._wasmCostumes + L.COSTUMES_NAMES) >>> 2] >>> 2;
            const nameCount = I32[(sprite._wasmCostumes + L.COSTUMES_NAMES_MASK) >>> 2] + 2;
            I32.fill(0, start, start + (nameCount * (L.COSTUME_NAME_SIZE >>> 2)));
            const count = I32[(sprite._wasmCostumes + L.COSTUMES_COUNT) >>> 2];
            const first = sprite._wasmCostumes + L.COSTUMES_FIRST + L.COSTUME_NAME;
            for (let i = 0; i < count; i++) I32[(first + (i * L.COSTUME_SIZE)) >>> 2] = 0;
        }
    }

    /**
     * Write the size of a target's costume to memory.
     * @param {any} target
     */
    loadCostume (target) {
        const {sprite, currentCostume} = target;
        const skin = this.renderer._allSkins[sprite.costumes[currentCostume].skinId];
        const address = sprite._wasmCostumes + L.COSTUMES_FIRST + (currentCostume * L.COSTUME_SIZE);
        const {F64, I32} = this.store;
        const {size, rotationCenter} = skin;
        F64[(address + L.COSTUME_WIDTH) >>> 3] = size[0];
        F64[(address + L.COSTUME_HEIGHT) >>> 3] = size[1];
        F64[(address + L.COSTUME_X) >>> 3] = rotationCenter[0] - (size[0] / 2);
        F64[(address + L.COSTUME_Y) >>> 3] = rotationCenter[1] - (size[1] / 2);
        I32[(address + L.COSTUME_VERSION) >>> 2] = this.skinVersion;
        // Not known
        F64[(address + L.COSTUME_STAMP_LOW) >>> 3] = Infinity;
        F64[(address + L.COSTUME_STAMP_HIGH) >>> 3] = -Infinity;
    }

    /**
     * The part of _setCostume in the looks blocks that finds out which costume a text means.
     * @param {any} target
     * @param {string} text
     * @returns {number} Argument for setCostume. NaN if nothing should happen.
     */
    findCostume (target, text) {
        const index = target.getCostumeIndexByName(text);
        if (index !== -1) return index;
        if (Number.isNaN(Number(text)) || Cast.isWhiteSpace(text)) return NaN;
        return Number(text) - 1;
    }

    /**
     * Find out whether WebAssembly can change a target by itself.
     * @param {any} target
     * @param {number} address
     * @returns {boolean} false if it can't
     */
    prepareSimple (target, address) {
        const {I32} = this.store;
        if (I32[(address + L.TARGET_SIMPLE) >>> 2] !== 0) return true;
        const drawable = target._drawable;
        if (
            !this.canMove ||
            target.isStage ||
            target.dragging ||
            target.onTargetVisualChange ||
            // This finds functions that were replaced for this target only.
            isPatched(target, TARGET_FUNCTIONS) ||
            !drawable ||
            typeof drawable.getFenceReach !== 'function'
        ) {
            return false;
        }
        if (target.onTargetMoved && !this.preparePen(target, address)) return false;

        drawable.fenceReachListener = target;
        I32[(address + L.TARGET_SIMPLE) >>> 2] = 1;

        // Extensions can show something else instead of the costume, or stretch it.
        const costume = target.sprite.costumes[target.currentCostume];
        const skin = costume && this.renderer._allSkins[costume.skinId];
        const {direction, scale} = target._getRenderedDirectionAndScale();
        if (
            this.canFence &&
            skin && drawable._skin === skin &&
            drawable._direction === direction &&
            drawable._scale[0] === Math.fround(scale[0]) &&
            drawable._scale[1] === Math.fround(scale[1]) &&
            !this.hasUnusualSkins(target.sprite)
        ) {
            // The memory can grow, so don't use I32 for this.
            const costumes = this.getCostumes(target.sprite);
            this.store.I32[(address + L.TARGET_COSTUMES) >>> 2] = costumes;
        }
        return true;
    }

    /**
     * @param {any} sprite
     * @returns {boolean} true if a costume can't be handled in WebAssembly
     */
    hasUnusualSkins (sprite) {
        if (sprite._wasmCostumes) return false;
        for (const {skinId} of sprite.costumes) {
            const skin = this.renderer._allSkins[skinId];
            if (!skin || !this.renderer.hasNormalFenceBounds(skin)) return true;
        }
        return false;
    }

    /**
     * Do what is needed before and after blocks from extensions.
     * @param {any} control Has the functions that run them. Modified in place.
     * @param {any[]} sites
     */
    watchSites (control, sites) {
        const {startSite, resumeSite} = control;
        control.startSite = (target, index) => {
            const site = sites[index];
            if (site.isSet) {
                const {store} = this;
                const value = store.F64[L.ARGS >>> 3];
                // Anything that isn't a number is NaN here.
                if (value === value && site.isSet(store.targets[store.I32[target >>> 2]].target, value, site.fields)) {
                    this.runtime.requestRedraw();
                    return 0;
                }
            }
            this.flush();
            const status = startSite(target, index);
            if (site.hasRun) {
                // Blocks that Scratch comes with don't change settings.
                if (!site.isCore) {
                    this.checkSettings();
                    // The position of the mouse can depend on something that extensions change.
                    this.store.updateInput();
                }
            } else {
                site.hasRun = true;
                this.checkFunctions();
                this.store.updateInput();
            }
            return status;
        };
        control.resumeSite = () => {
            this.flush();
            const status = resumeSite();
            this.checkSettings();
            this.store.updateInput();
            return status;
        };
    }

    /**
     * Find out how far WebAssembly can move a target by itself.
     * @param {any} target
     * @param {number} address
     * @returns {boolean} false if it can't
     */
    prepareReach (target, address) {
        if (!this.prepareSimple(target, address)) return false;
        const {F64} = this.store;
        if (F64[(address + L.TARGET_REACH_X) >>> 3] !== -Infinity) return true;
        const reach = this.fencing ? target._drawable.getFenceReach() : Infinity;
        F64[(address + L.TARGET_REACH_X) >>> 3] = this.right + reach;
        F64[(address + L.TARGET_REACH_Y) >>> 3] = this.top + reach;
        return reach !== -Infinity;
    }

    /**
     * Allow WebAssembly to calculate the same as getFencedPositionOfDrawable if possible.
     * @param {any} target prepareReach has to return true for it
     * @param {number} address
     * @returns {boolean} false if it can't
     */
    prepareFence (target, address) {
        if (!this.checkPlace(target, address) || !target._drawable.getFenceShape(this.fenceShape)) return false;
        const {F64, I32} = this.store;
        for (let i = 0; i < 4; i++) F64[((address + L.FENCE_WIDTH) >>> 3) + i] = this.fenceShape[i];
        I32[(address + L.FENCE_READY) >>> 2] = 1;
        return true;
    }

    /**
     * Fencing starts from where the Drawable is. Something could have moved it without changing the target.
     * @param {any} target
     * @param {number} address
     * @returns {boolean} true if the Drawable is where it should be. Remembered in TARGET_IN_PLACE.
     */
    checkPlace (target, address) {
        const {I32} = this.store;
        if (I32[(address + L.TARGET_IN_PLACE) >>> 2] !== 0) return true;
        const drawable = target._drawable;
        if (!this.canFence || drawable._highQuality !== this.highQuality) return false;
        const position = drawable._position;
        const round = this.highQuality ? Math.fround : Math.round;
        if (
            position[0] !== Math.fround(round(target.x)) ||
            position[1] !== Math.fround(round(target.y))
        ) {
            return false;
        }
        I32[(address + L.TARGET_IN_PLACE) >>> 2] = 1;
        return true;
    }

    /**
     * Allow WebAssembly to find out whether a target touches the edge if possible. This never calculates a convex hull,
     * because that has an effect on other blocks. Call flush() before.
     * @param {any} target
     * @param {number} address
     */
    prepareEdge (target, address) {
        const {store, runtime, renderer} = this;
        if (
            !this.canFindEdge ||
            !this.prepareSimple(target, address) ||
            store.I32[(address + L.TARGET_COSTUMES) >>> 2] === 0 ||
            isPatched(target, EDGE_FUNCTIONS) ||
            // isTouchingEdge uses the size of the stage, and WebAssembly only knows the one that the renderer has.
            runtime.stageWidth !== 2 * this.right || runtime.stageHeight !== 2 * this.top
        ) {
            return;
        }
        const points = renderer.getHull(target.drawableID);
        if (points === null) return;
        let hull = this.hulls.get(points);
        if (typeof hull === 'undefined') {
            if (this.hulls.size >= MAX_HULLS) this.forgetHulls();
            hull = store.alloc((points.length + 1) * 16);
            this.hulls.set(points, hull);
            const [width, height] = target._drawable._skin.size;
            const {I32, F64} = store;
            I32[hull >>> 2] = points.length;
            points.forEach((point, i) => {
                // See Drawable._getTransformedHullPoints
                const to = (hull >>> 3) + ((i + 1) * 2);
                F64[to] = 0.5 - ((point[0] + 0.5) / width);
                F64[to + 1] = ((point[1] + 0.5) / height) - 0.5;
            });
        }
        store.I32[(address + L.TARGET_HULL) >>> 2] = hull;
    }

    forgetHulls () {
        const {store} = this;
        for (const memory of store.targets) if (memory) store.I32[(memory.address + L.TARGET_HULL) >>> 2] = 0;
        for (const hull of this.hulls.values()) store.free(hull);
        this.hulls.clear();
    }

    /**
     * Find out whether a target certainly has no text bubble, and notice when it gets one.
     * @param {any} target
     * @param {number} address
     * @returns {boolean}
     */
    prepareSilent (target, address) {
        const {I32} = this.store;
        if (!target.getCustomState('Scratch.looks')) {
            // Most clones never have a bubble. setCustomState() notices the first one.
            I32[(address + L.TARGET_IS_SILENT) >>> 2] = 1;
            return true;
        }
        const state = this.runtime.ext_scratch3_looks._getBubbleState(target);
        let {text} = state;
        if (!this.watchedBubbles.has(state)) {
            this.watchedBubbles.add(state);
            Object.defineProperty(state, 'text', {
                get: () => text,
                set: value => {
                    text = value;
                    target.forgetBubble();
                },
                enumerable: true,
                configurable: true
            });
        }
        if (text !== '' || state.drawableId || state.skinId) return false;
        I32[(address + L.TARGET_IS_SILENT) >>> 2] = 1;
        return true;
    }

    /**
     * Allow WebAssembly to do a target's pen blocks if possible.
     * @param {any} target
     * @param {number} address
     * @returns {boolean} false if it can't
     */
    preparePen (target, address) {
        const {I32} = this.store;
        if (I32[(address + L.PEN_READY) >>> 2] !== 0) return true;
        if (!this.canUsePen) {
            // The pen extension might have been loaded or made the skin just now.
            this.checkFunctions();
            if (!this.canUsePen) return false;
        }
        const pen = this.penExtension;
        const listener = target.onTargetMoved;
        if (listener && listener !== pen._onTargetMoved) return false;
        // The extension creates it when it is used for the first time.
        const state = target.getCustomState(Scratch3PenBlocks.STATE_KEY);
        if (!state) return false;
        // It is made when something is drawn for the first time. Lines depend on its quality.
        const skin = pen._penSkinId >= 0 ? this.runtime.renderer._allSkins[pen._penSkinId] : null;
        if (!skin) return false;
        this.usePenSkin(skin);

        attachPenState(target, state);
        pen._lastColorPenState = null;
        // WebAssembly only switches it on and off.
        target._movedListener = pen._onTargetMoved;
        I32[(address + L.PEN_READY) >>> 2] = 1;
        return true;
    }

    /**
     * Allow WebAssembly to stamp a target if possible. Call flush() before.
     * @param {any} target
     * @param {number} address
     * @returns {boolean} false if it can't
     */
    prepareStamp (target, address) {
        const {renderer} = this;
        const pen = this.penExtension;
        if (!this.canUsePen || pen._penSkinId < 0 || typeof renderer.canAddStamps !== 'function') return false;
        this.usePenSkin(renderer._allSkins[pen._penSkinId]);
        if (
            !this.prepareSimple(target, address) ||
            this.store.I32[(address + L.TARGET_COSTUMES) >>> 2] === 0 ||
            !this.checkPlace(target, address)
        ) {
            return false;
        }
        if (this.stamps === 0) {
            const {store} = this;
            const size = L.STAMPS * L.STAMP_SIZE;
            this.stamps = store.alloc(size);
            store.I32.fill(0, this.stamps >>> 2, (this.stamps + size) >>> 2);
            store.I32[L.STAMP_NEXT >>> 2] = this.stamps;
            store.I32[L.STAMP_START >>> 2] = this.stamps;
            store.I32[L.STAMP_LIMIT >>> 2] = this.stamps + size;
        }
        this.checkStamps();
        const {F64, F32, I32} = this.store;
        if (I32[L.CAN_STAMP >>> 2] === 0) return false;
        // This does not make a texture if there is none yet.
        const range = renderer.getStampRange(pen._penSkinId, target.drawableID);
        if (range === null) return false;

        const costume = I32[(address + L.TARGET_COSTUMES) >>> 2] +
            L.COSTUMES_FIRST + (target.currentCostume * L.COSTUME_SIZE);
        if (I32[(costume + L.COSTUME_VERSION) >>> 2] !== this.skinVersion) this.loadCostume(target);
        F64[(costume + L.COSTUME_STAMP_LOW) >>> 3] = range[0];
        F64[(costume + L.COSTUME_STAMP_HIGH) >>> 3] = range[1];

        const {enabledEffects, _uniforms: uniforms} = target._drawable;
        const effects = (address + L.TARGET_STAMP_EFFECTS) >>> 2;
        I32[effects] = enabledEffects;
        STAMP_UNIFORMS.forEach((name, i) => {
            F32[effects + 1 + i] = uniforms[name];
        });
        I32[(address + L.TARGET_CAN_STAMP) >>> 2] = 1;
        return true;
    }

    /** Find out whether stamps can currently wait until they are drawn together. */
    checkStamps () {
        this.store.I32[L.CAN_STAMP >>> 2] = this.canUsePen && this.renderer.canAddStamps(this.penExtension._penSkinId) ? 1 : 0;
    }

    /**
     * @param {any} skin of the pen layer
     */
    usePenSkin (skin) {
        if (skin === this.penSkin) return;
        this.penSkin = skin;
        this.checkSettings();
    }

    /**
     * Run an implementation from the pen extension, and try to make the next time quicker.
     * @param {number} address
     * @param {(pen: any, target: any) => void} run
     */
    runPen (address, run) {
        this.flush();
        const {target} = this.store.targets[this.store.I32[(address + L.TARGET_INDEX) >>> 2]];
        run(this.runtime.ext_pen, target);
        this.preparePen(target, address);
    }
}

/**
 * Functions for WebAssembly, see helpers in blocks.js
 * @type {Record<string, {params: string, result: string, make: (env: any) => Function}>}
 */
const helpers = {
    // Returns 0 if it was done, 1 if WebAssembly can do it now, 2 if WebAssembly has to fence the position first.
    setXYSlow: {
        params: 'iff', result: 'i',
        make: ({store, target}) => (T, x, y) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareReach(self, T)) {
                motion.checkPlace(self, T);
                if (
                    Math.abs(x) <= store.F64[(T + L.TARGET_REACH_X) >>> 3] &&
                    Math.abs(y) <= store.F64[(T + L.TARGET_REACH_Y) >>> 3]
                ) {
                    return 1;
                }
                if (x === x && y === y && motion.prepareFence(self, T)) return 2;
            }
            self.setXY(x, y);
            return 0;
        }
    },
    // Returns 0 if it was done, 1 if WebAssembly can do it now.
    setDirectionSlow: {
        params: 'if', result: 'i',
        make: ({store, target}) => (T, direction) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T)) return 1;
            self.setDirection(direction);
            return 0;
        }
    },
    // Is it touching the edge? WebAssembly might be able to find that out next time.
    touchingEdgeSlow: {
        params: 'i', result: 'i',
        make: ({store, target}) => T => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            const result = self.isTouchingObject('_edge_');
            motion.prepareEdge(self, T);
            return result ? 1 : 0;
        }
    },
    // Returns 0 if it was done, 1 if WebAssembly can do it now.
    moveStepsSlow: {
        params: 'if', result: 'i',
        make: ({store, runtime, target}) => (T, steps) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T)) return 1;
            runtime.ext_scratch3_motion._moveSteps(steps, self);
            return 0;
        }
    },
    // The first half of _moveSteps. Browsers don't agree on the last bits of these, so WebAssembly can't calculate them.
    calculateTurn: {
        params: 'if', result: '',
        make: ({store}) => (turn, direction) => {
            const {F64} = store;
            const radians = (90 - direction) * Math.PI / 180;
            F64[turn >>> 3] = direction;
            F64[(turn + 8) >>> 3] = Math.cos(radians);
            F64[(turn + 16) >>> 3] = Math.sin(radians);
        }
    },

    // Same. Only returns 1 if the costumes are in memory as well.
    setCostumeSlow: {
        params: 'if', result: 'i',
        make: ({store, target}) => (T, index) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T) && store.I32[(T + L.TARGET_COSTUMES) >>> 2] !== 0) return 1;
            self.setCostume(index);
            return 0;
        }
    },
    setCostumeNumberSlow: {
        params: 'if', result: 'i',
        make: ({store, target, runtime}) => (T, number) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T) && store.I32[(T + L.TARGET_COSTUMES) >>> 2] !== 0) return 1;
            runtime.ext_scratch3_looks._setCostume(self, number);
            return 0;
        }
    },
    setSizeSlow: {
        params: 'if', result: 'i',
        make: ({store, target}) => (T, size) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T) && store.I32[(T + L.TARGET_COSTUMES) >>> 2] !== 0) return 1;
            self.setSize(size);
            return 0;
        }
    },
    setEffectSlow: {
        params: 'iif', result: 'i',
        make: ({store, target, runtime}) => (T, effect, value) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T)) return 1;
            const name = EFFECTS[effect];
            self.setEffect(name, runtime.ext_scratch3_looks.clampEffect(name, value));
            return 0;
        }
    },
    clearEffectsSlow: {
        params: 'i', result: 'i',
        make: ({store, target}) => T => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T)) return 1;
            self.clearEffects();
            return 0;
        }
    },
    // The value of an effect that WebAssembly didn't change since the last flush()
    getEffect: {
        params: 'ii', result: 'f',
        make: ({target}) => (T, effect) => target(T).effects[EFFECTS[effect]]
    },
    loadCostume: {
        params: 'i', result: '',
        make: ({store, target}) => T => store.motion.loadCostume(target(T))
    },
    // Switch to a costume that is not a number. Returns 0 if it was done, 1 if RESULT is the argument for setCostume.
    // place is where the name can be remembered, or 0.
    costumeByName: {
        params: 'ii', result: 'i',
        make: ({store, target, runtime, arg}) => (T, place) => {
            const {motion, I32, F64} = store;
            const self = target(T);
            const costume = arg(0);
            const isText = store.U32[(L.ARGS + 4) >>> 2] === L.TAG_STRING;
            if (isText && motion.canMove) {
                const index = motion.findCostume(self, costume);
                if (index === index) {
                    F64[L.RESULT >>> 3] = index;
                    if (place !== 0) {
                        I32[place >>> 2] = I32[L.ARGS >>> 2];
                        F64[(place + 8) >>> 3] = index;
                    }
                    return 1;
                }
            }
            motion.flush();
            runtime.ext_scratch3_looks._setCostume(self, costume);
            return 0;
        }
    },
    // Writes the name of the costume to RESULT
    loadCostumeName: {
        params: 'i', result: '',
        make: ({store, target}) => T => {
            const {motion, I32} = store;
            const self = target(T);
            if (I32[(T + L.TARGET_SIMPLE) >>> 2] === 0) {
                motion.flush();
                motion.prepareSimple(self, T);
            }
            const index = self.currentCostume;
            store.write(L.RESULT, self.getCostumes()[index].name);
            const costumes = store.I32[(T + L.TARGET_COSTUMES) >>> 2];
            if (costumes !== 0 && store.U32[(L.RESULT + 4) >>> 2] === L.TAG_STRING) {
                store.I32[(costumes + L.COSTUMES_FIRST + (index * L.COSTUME_SIZE) + L.COSTUME_NAME) >>> 2] =
                    store.I32[L.RESULT >>> 2];
            }
        }
    },
    // Returns 0 if it was done, 1 if WebAssembly can do it now.
    setVisibleSlow: {
        params: 'ii', result: 'i',
        make: ({store, target, runtime}) => (T, visible) => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareSimple(self, T) && motion.prepareSilent(self, T)) return 1;
            self.setVisible(visible !== 0);
            runtime.ext_scratch3_looks._renderBubble(self);
            return 0;
        }
    },
    // Calculate a part of the Drawable's rotation matrix
    rotated: {
        params: 'if', result: '',
        make: ({store}) => (T, direction) => {
            // See Drawable._calculateTransform
            const rotation = (270 - direction) * Math.PI / 180;
            store.F64[(T + L.TARGET_ROTATED) >>> 3] = direction;
            store.F32[(T + L.ROTATION_COS) >>> 2] = Math.cos(rotation);
            store.F32[(T + L.ROTATION_SIN) >>> 2] = Math.sin(rotation);
        }
    },

    flushMotion: {
        params: '', result: '',
        make: ({store}) => () => store.motion.flush()
    },
    // Returns 0 if it was done, 1 if WebAssembly can do it now.
    stampSlow: {
        params: 'i', result: 'i',
        make: ({store, runtime, target}) => T => {
            const {motion} = store;
            motion.flush();
            const self = target(T);
            if (motion.prepareStamp(self, T)) return 1;
            runtime.ext_pen._stamp(self);
            return 0;
        }
    },
    penDownSlow: {
        params: 'i', result: '',
        make: ({store}) => T => store.motion.runPen(T, (pen, target) => pen._penDown(target))
    },
    penUpSlow: {
        params: 'i', result: '',
        make: ({store}) => T => store.motion.runPen(T, (pen, target) => pen._penUp(target))
    },
    penSetColorValueSlow: {
        params: 'i', result: '',
        make: ({store, arg}) => T => store.motion.runPen(T, (pen, target) => {
            pen._setPenColorToColor(arg(0), target);
        })
    },
    penSetColorSlow: {
        params: 'if', result: '',
        make: ({store}) => (T, color) => store.motion.runPen(T, (pen, target) => {
            pen._setPenColorToColor(color, target);
        })
    },
    penSetParamSlow: {
        params: 'ifii', result: '',
        make: ({store}) => (T, value, isChange, param) => store.motion.runPen(T, (pen, target) => {
            pen._setOrChangeColorParam(PEN_PARAMS[param], value, pen._getPenState(target), isChange !== 0);
        })
    },
    penSetLegacySlow: {
        params: 'ifi', result: '',
        make: ({store}) => (T, value, bits) => store.motion.runPen(T, (pen, target) => {
            if (bits === 0) pen._setPenHueToNumber(value, target);
            else if (bits === LEGACY_CHANGE) pen._changePenHueBy(value, target);
            else if (bits === LEGACY_SHADE) pen._setPenShadeToNumber(value, target);
            else pen._changePenShadeBy(value, target);
        })
    },
    penUpdateLegacySlow: {
        params: 'i', result: '',
        make: ({store}) => T => store.motion.runPen(T, (pen, target) => {
            pen._legacyUpdatePenColor(pen._getPenState(target));
        })
    },
    penSetSizeSlow: {
        params: 'ifi', result: '',
        make: ({store}) => (T, size, isChange) => store.motion.runPen(T, (pen, target) => {
            if (isChange === 0) pen._setPenSizeTo(size, target);
            else pen._changePenSizeBy(size, target);
        })
    }
};

module.exports = {
    Motion,
    PEN_PARAMS,
    LEGACY_CHANGE,
    LEGACY_SHADE,
    EFFECTS,
    SHAPE_EFFECTS,
    helpers
};
