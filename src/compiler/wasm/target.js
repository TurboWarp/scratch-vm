// @ts-check

const RenderedTarget = require('../../sprites/rendered-target');
const Color = require('../../util/color');
const L = require('./layout');

/**
 * @fileoverview Targets whose position, pen, etc. are in the memory that WebAssembly works on. Everything else in the
 * VM and extensions can use their properties like those of any other target.
 */

/** How many targets share one PrivateMemory. Making an ArrayBuffer takes longer than everything else a clone needs. */
const PRIVATE_TARGETS = 64;
/** A multiple of 8 */
const PRIVATE_SIZE = (L.TARGET_PROPERTIES_END + 7) & -8;

/** Same interface as Store for targets that no WebAssembly uses (yet). */
class PrivateMemory {
    constructor () {
        const buffer = new ArrayBuffer(PRIVATE_TARGETS * PRIVATE_SIZE);
        this.F64 = new Float64Array(buffer);
        this.I32 = new Int32Array(buffer);
        this.used = 0;
    }

    /** @returns {number} Address of space for one target, filled with 0 */
    allocate () {
        return this.used++ * PRIVATE_SIZE;
    }
}

let privateMemory = new PrivateMemory();
/** @returns {PrivateMemory} Has space for at least one target */
const getPrivateMemory = () => {
    if (privateMemory.used === PRIVATE_TARGETS) privateMemory = new PrivateMemory();
    return privateMemory;
};

const originalIsTouchingSprite = RenderedTarget.prototype.isTouchingSprite;
const originalDuplicateVariables = RenderedTarget.prototype.duplicateVariables;

/**
 * The last sprite that was found by its name in each runtime. Most projects ask about the same one again and again.
 * @type {WeakMap<any, {name: string, sprite: any}>}
 */
const lastSprites = new WeakMap();

/**
 * @param {any} runtime
 * @param {string} name
 * @returns {any} Sprite of runtime.getSpriteTargetByName(name), or null
 */
const findSprite = (runtime, name) => {
    const last = lastSprites.get(runtime);
    // Sprites that were deleted have no clones
    if (last && last.name === name && last.sprite.name === name && last.sprite.clones.length > 0) return last.sprite;
    const target = runtime.getSpriteTargetByName(name);
    if (!target) return null;
    const {sprite} = target;
    // If there are more, the first one can change.
    if (runtime.targets.every(i => i.isStage || i.sprite === sprite || i.sprite.name !== name)) {
        lastSprites.set(runtime, {name, sprite});
    }
    return sprite;
};

/** @type {number[]} */
const candidates = [];

/** These are accessors in WasmRenderedTarget and normal properties in RenderedTarget. */
const MOVED_PROPERTIES = [
    'x',
    'y',
    'direction',
    'size',
    'currentCostume',
    'visible',
    'dragging',
    'rotationStyle',
    'onTargetMoved',
    'onTargetVisualChange'
];

/** What WebAssembly does by itself instead of calling these */
const MOVING_FUNCTIONS = [
    'setXY',
    'setDirection',
    'setSize',
    'setCostume',
    'setEffect',
    'clearEffects',
    'setVisible',
    'emitVisualChange',
    '_getRenderedDirectionAndScale'
];

class WasmRenderedTarget extends RenderedTarget {
    /**
     * @override
     */
    initProperties () {
        const memory = getPrivateMemory();
        const address = memory.allocate();
        memory.F64[(address + L.TARGET_REACH_X) >>> 3] = -Infinity;
        memory.F64[(address + L.TARGET_REACH_Y) >>> 3] = -Infinity;
        memory.F64[(address + L.TARGET_TURNED) >>> 3] = NaN;
        memory.F64[(address + L.TARGET_ROTATED) >>> 3] = NaN;

        /**
         * Where the properties are.
         * @type {PrivateMemory|import('./store').Store}
         */
        this._memory = memory;
        /** Address in there */
        this._address = address;
        /**
         * The function in onTargetMoved, or the last one if it is currently null.
         * @type {Function|null}
         */
        this._movedListener = null;
        /** @type {Function|null} */
        this._visualListener = null;
        /**
         * Parts of the pen state if it is in memory, see attachPenState
         * @type {any}
         */
        this._penAttributes = null;
        /** @type {any} */
        this._penColor = null;
        this._rotationStyle = '';
        /**
         * Owned by Store
         * @type {any}
         */
        this._wasmMemory = null;
    }

    /**
     * @param {RenderedTarget} target Turned into an instance of this class.
     */
    static convert (target) {
        /** @type {any} */
        const anyTarget = target;
        const values = MOVED_PROPERTIES.map(name => anyTarget[name]);
        const {variables} = anyTarget;
        for (const name of MOVED_PROPERTIES) delete anyTarget[name];
        delete anyTarget.variables;
        Object.setPrototypeOf(target, WasmRenderedTarget.prototype);
        anyTarget.variables = variables;
        anyTarget.initProperties();
        MOVED_PROPERTIES.forEach((name, i) => {
            anyTarget[name] = values[i];
        });
    }

    /**
     * Move the properties to other memory.
     * @param {PrivateMemory|import('./store').Store} memory
     * @param {number} address
     */
    moveProperties (memory, address) {
        const from = this._memory.I32;
        const to = memory.I32;
        const difference = (this._address - address) / 4;
        const end = (address + L.TARGET_PROPERTIES_END) >>> 2;
        for (let i = (address + L.TARGET_PROPERTIES) >>> 2; i < end; i++) to[i] = from[i + difference];
        this._memory = memory;
        this._address = address;
    }

    /** The store is about to free the memory of this target. */
    detach () {
        const memory = getPrivateMemory();
        this.moveProperties(memory, memory.allocate());
        this.forgetReach();
    }

    /**
     * Something that decides whether WebAssembly can move this target by itself has changed.
     */
    forgetReach () {
        const {F64, I32} = this._memory;
        F64[(this._address + L.TARGET_REACH_X) >>> 3] = -Infinity;
        I32[(this._address + L.FENCE_READY) >>> 2] = 0;
        I32[(this._address + L.TARGET_SIMPLE) >>> 2] = 0;
        I32[(this._address + L.TARGET_COSTUMES) >>> 2] = 0;
        I32[(this._address + L.TARGET_IN_PLACE) >>> 2] = 0;
        I32[(this._address + L.TARGET_CAN_STAMP) >>> 2] = 0;
        I32[(this._address + L.TARGET_HULL) >>> 2] = 0;
        I32[(this._address + L.TARGET_CAN_TOUCH) >>> 2] = 0;
    }

    noteForeignCode () {
        const {runtime} = this;
        if (runtime.wasmStore) runtime.wasmStore.motion.noteForeignCode();
        else runtime.wasmHasForeignCode = true;
    }

    /** The next position that might have to be fenced needs Drawable.getFenceShape() again. */
    forgetFence () {
        this._memory.I32[(this._address + L.FENCE_READY) >>> 2] = 0;
    }

    /**
     * Called by scratch-render's Drawable
     */
    onFenceReachChanged () {
        if (!this.runtime.wasmStore.motion.isFlushing) this.forgetReach();
    }

    /**
     * Called by scratch-render's Drawable
     */
    onDirectionChanged () {
        // Extensions can do this without changing the direction of the target.
        if (!this.runtime.wasmStore.motion.isFlushing) this.forgetReach();
    }

    /**
     * Called by scratch-render's Drawable
     */
    onPositionChanged () {
        if (!this.runtime.wasmStore.motion.isFlushing) this.forgetPlace();
    }

    /**
     * Called by scratch-render's Drawable
     */
    onStampChanged () {
        if (!this.runtime.wasmStore.motion.isFlushing) {
            this._memory.I32[(this._address + L.TARGET_CAN_STAMP) >>> 2] = 0;
        }
    }

    /**
     * Called by scratch-render's Drawable
     */
    onHullChanged () {
        this._memory.I32[(this._address + L.TARGET_HULL) >>> 2] = 0;
    }

    /**
     * Called by scratch-render's Drawable
     */
    onVisibleChanged () {
        if (!this.runtime.wasmStore.motion.isFlushing) this.forgetVisible();
    }

    /** The Drawable could be visible while the target isn't. */
    forgetVisible () {
        this._memory.I32[(this._address + L.TARGET_CAN_TOUCH) >>> 2] = 0;
    }

    /** The Drawable might be somewhere else now. */
    forgetPlace () {
        const {I32} = this._memory;
        I32[(this._address + L.FENCE_READY) >>> 2] = 0;
        I32[(this._address + L.TARGET_IN_PLACE) >>> 2] = 0;
    }

    // @ts-ignore
    get x () {
        return this._memory.F64[(this._address + L.TARGET_X) >>> 3];
    }
    set x (value) {
        this._memory.F64[(this._address + L.TARGET_X) >>> 3] = value;
        this.forgetPlace();
    }

    // @ts-ignore
    get y () {
        return this._memory.F64[(this._address + L.TARGET_Y) >>> 3];
    }
    set y (value) {
        this._memory.F64[(this._address + L.TARGET_Y) >>> 3] = value;
        this.forgetPlace();
    }

    // @ts-ignore
    get direction () {
        return this._memory.F64[(this._address + L.TARGET_DIRECTION) >>> 3];
    }
    set direction (value) {
        this._memory.F64[(this._address + L.TARGET_DIRECTION) >>> 3] = value;
        this.forgetFence();
    }

    // @ts-ignore
    get size () {
        return this._memory.F64[(this._address + L.TARGET_SIZE) >>> 3];
    }
    set size (value) {
        this._memory.F64[(this._address + L.TARGET_SIZE) >>> 3] = value;
        this.forgetReach();
    }

    // @ts-ignore
    get currentCostume () {
        return this._memory.F64[(this._address + L.TARGET_COSTUME) >>> 3];
    }
    set currentCostume (value) {
        this._memory.F64[(this._address + L.TARGET_COSTUME) >>> 3] = value;
        this.forgetReach();
    }

    // @ts-ignore
    get visible () {
        return this._memory.I32[(this._address + L.TARGET_VISIBLE) >>> 2] !== 0;
    }
    set visible (value) {
        this._memory.I32[(this._address + L.TARGET_VISIBLE) >>> 2] = value ? 1 : 0;
        this.forgetVisible();
    }

    // @ts-ignore
    get dragging () {
        return this._memory.I32[(this._address + L.TARGET_DRAGGING) >>> 2] !== 0;
    }
    set dragging (value) {
        this._memory.I32[(this._address + L.TARGET_DRAGGING) >>> 2] = value ? 1 : 0;
        this.forgetReach();
    }

    // @ts-ignore
    get rotationStyle () {
        return this._rotationStyle;
    }
    set rotationStyle (value) {
        this._rotationStyle = value;
        let style = L.ROTATION_ALL_AROUND;
        if (value === RenderedTarget.ROTATION_STYLE_NONE) style = L.ROTATION_NONE;
        else if (value === RenderedTarget.ROTATION_STYLE_LEFT_RIGHT) style = L.ROTATION_LEFT_RIGHT;
        this._memory.I32[(this._address + L.TARGET_ROTATION_STYLE) >>> 2] = style;
        this.forgetFence();
    }

    // @ts-ignore
    get onTargetMoved () {
        return this._memory.I32[(this._address + L.TARGET_LISTENER) >>> 2] === 0 ? null : this._movedListener;
    }
    set onTargetMoved (listener) {
        this._memory.I32[(this._address + L.TARGET_LISTENER) >>> 2] = listener ? 1 : 0;
        if (listener && listener !== this._movedListener) {
            const pen = this.runtime.ext_pen;
            if (!pen || listener !== pen._originalOnTargetMoved) this.noteForeignCode();
            this._movedListener = listener;
            this._memory.I32[(this._address + L.PEN_READY) >>> 2] = 0;
        }
        this.forgetReach();
    }

    // @ts-ignore
    get onTargetVisualChange () {
        return this._visualListener;
    }
    set onTargetVisualChange (listener) {
        this._visualListener = listener;
        if (listener) {
            const looks = this.runtime.ext_scratch3_looks;
            if (!looks || listener !== looks._onTargetChanged) this.noteForeignCode();
        }
        this.forgetReach();
    }

    // @ts-ignore
    get variables () {
        // Most clones are never asked.
        if (this._copiedVariables !== null) {
            const copied = this._copiedVariables;
            this._copiedVariables = null;
            this._variables = this.runtime.wasmStore.makeCopiedVariables(this, copied);
        }
        return this._variables;
    }
    set variables (variables) {
        this._variables = variables;
        /**
         * Variables of the target that this is a clone of, if there are no objects for this target's variables yet.
         * @type {import('./store').CopiedVariables|null}
         */
        this._copiedVariables = null;
    }

    /**
     * @param {any} newClone
     * @override
     */
    copyVariablesTo (newClone) {
        const store = this.runtime.wasmStore;
        if (
            !store ||
            RenderedTarget.prototype.duplicateVariables !== originalDuplicateVariables ||
            !store.copyVariables(this, newClone)
        ) {
            super.copyVariablesTo(newClone);
        }
    }

    /** @returns {boolean} false if an extension replaced isTouchingSprite() of this class */
    static hasNormalTouching () {
        return WasmRenderedTarget.prototype.isTouchingSprite === originalWasmIsTouchingSprite &&
            WasmRenderedTarget.prototype.isTouchingObject === RenderedTarget.prototype.isTouchingObject &&
            WasmRenderedTarget.prototype.isTouchingPoint === RenderedTarget.prototype.isTouchingPoint;
    }

    /** The text bubble might have changed, see prepareSilent in motion.js. */
    forgetBubble () {
        this._memory.I32[(this._address + L.TARGET_IS_SILENT) >>> 2] = 0;
    }

    /**
     * @param {any} spriteName
     * @returns {boolean}
     * @override
     */
    isTouchingSprite (spriteName) {
        if (typeof spriteName !== 'string' || RenderedTarget.prototype.isTouchingSprite !== originalIsTouchingSprite) {
            return super.isTouchingSprite(spriteName);
        }
        const sprite = findSprite(this.runtime, spriteName);
        if (sprite === null || !this.renderer) return false;
        const {clones} = sprite;
        candidates.length = 0;
        for (let i = 0; i < clones.length; i++) if (!clones[i].dragging) candidates.push(clones[i].drawableID);
        return this.renderer.isTouchingDrawables(this.drawableID, candidates);
    }

    /**
     * @param {string} stateId
     * @param {any} newValue
     * @override
     */
    setCustomState (stateId, newValue) {
        if (stateId === 'Scratch.pen') {
            this._memory.I32[(this._address + L.PEN_READY) >>> 2] = 0;
            if (this.onTargetMoved) this.forgetReach();
            const old = this.getCustomState(stateId);
            if (old && old !== newValue && isPenStateAttached(this, old)) detachPenState(old);
        }
        if (stateId === 'Scratch.looks') this.forgetBubble();
        super.setCustomState(stateId, newValue);
    }

    /**
     * Used by the pen extension for clones.
     * @param {any} source
     * @returns {boolean} false if this can't copy the state
     */
    copyPenState (source) {
        if (!(source instanceof WasmRenderedTarget)) return false;
        const state = source.getCustomState('Scratch.pen');
        if (!isPenStateAttached(source, state) || !isUsualPenState(source, state)) return false;
        const from = source._memory;
        const to = this._memory;
        const start = source._address + L.PEN_DIAMETER;
        const end = source._address + L.PEN_SHADE + 8;
        const difference = this._address - source._address;
        let sum = 0;
        for (let i = start; i < end; i += 8) {
            const value = from.F64[i >>> 3];
            sum += value;
            to.F64[(i + difference) >>> 3] = value;
        }
        // Clone.simple() replaces these with null.
        if (!Number.isFinite(sum)) return false;
        for (const offset of [L.PEN_DOWN, L.PEN_IS_LAZY, L.PEN_SOURCE]) {
            to.I32[(this._address + offset) >>> 2] = from.I32[(source._address + offset) >>> 2];
        }
        this._penColor = null;
        this._penAttributes = new CopiedPenAttributes(this);
        this.setCustomState('Scratch.pen', new CopiedPenState(this));
        return true;
    }
}

const originalWasmIsTouchingSprite = WasmRenderedTarget.prototype.isTouchingSprite;

// Extensions replace these functions for all targets or for a single one, at any time. This finds out right away if it's
// a single one. motion.js looks for the others.
for (const name of MOVING_FUNCTIONS) {
    Object.defineProperty(WasmRenderedTarget.prototype, name, {
        get: () => /** @type {any} */ (RenderedTarget.prototype)[name],
        set (value) {
            Object.defineProperty(this, name, {value, writable: true, enumerable: true, configurable: true});
            if (this === WasmRenderedTarget.prototype) return;
            this.forgetReach();
            this.noteForeignCode();
        },
        configurable: true
    });
}

/** The target that a pen state, its penAttributes, or its color4f is attached to */
const OWNER = Symbol('wasm.owner');

/**
 * Calculate what WebAssembly left out. Same as cacheColor() and _updatePenColor() in the pen extension.
 * @param {WasmRenderedTarget} target
 */
const calculatePenColor = ({_memory: {F64, I32}, _address: address}) => {
    const lazy = I32[(address + L.PEN_IS_LAZY) >>> 2];
    if (lazy === 0) return;
    if (lazy === L.PEN_LAZY_COLOR4F) {
        I32[(address + L.PEN_IS_LAZY) >>> 2] = 0;
        const {r, g, b} = Color.hsvToRgb({
            h: F64[(address + L.PEN_COLOR) >>> 3] * 360 / 100,
            s: F64[(address + L.PEN_SATURATION) >>> 3] / 100,
            v: F64[(address + L.PEN_BRIGHTNESS) >>> 3] / 100
        });
        const color4f = (address + L.PEN_COLOR4F) >>> 3;
        F64[color4f] = r / 255;
        F64[color4f + 1] = g / 255;
        F64[color4f + 2] = b / 255;
        F64[color4f + 3] = 1 - (F64[(address + L.PEN_TRANSPARENCY) >>> 3] / 100);
        return;
    }
    const source = I32[(address + L.PEN_SOURCE) >>> 2];
    const {h, s, v} = Color.rgbToHsv({r: (source >> 16) & 255, g: (source >> 8) & 255, b: source & 255});
    I32[(address + L.PEN_IS_LAZY) >>> 2] = 0;
    F64[(address + L.PEN_COLOR) >>> 3] = (h / 360) * 100;
    F64[(address + L.PEN_SATURATION) >>> 3] = s * 100;
    F64[(address + L.PEN_BRIGHTNESS) >>> 3] = v * 100;
    F64[(address + L.PEN_SHADE) >>> 3] = v * 100 / 2;
};

/**
 * @param {number} offset
 * @param {number} needs Which PEN_LAZY_* matter for this property. "set pen color to" does nothing if PEN_LAZY_PARAMS is
 * set and the color is the same as before.
 * @returns {PropertyDescriptor}
 */
const penNumber = (offset, needs) => ({
    get () {
        /** @type {WasmRenderedTarget} */
        const target = this[OWNER];
        if ((target._memory.I32[(target._address + L.PEN_IS_LAZY) >>> 2] & needs) !== 0) calculatePenColor(target);
        return target._memory.F64[(target._address + offset) >>> 3];
    },
    set (value) {
        /** @type {WasmRenderedTarget} */
        const target = this[OWNER];
        if ((target._memory.I32[(target._address + L.PEN_IS_LAZY) >>> 2] & needs) !== 0) calculatePenColor(target);
        target._memory.F64[(target._address + offset) >>> 3] = value;
    },
    enumerable: true,
    configurable: true
});

/** Items of color4f. This is still the same array. */
const COLOR_PROPERTIES = Object.fromEntries([0, 1, 2, 3].map(i => [i, penNumber(L.PEN_COLOR4F + (i * 8), L.PEN_LAZY_COLOR4F)]));

/**
 * @param {WasmRenderedTarget} target
 * @returns {number[]} color4f
 */
const getPenColor = target => {
    if (target._penColor === null) {
        // Clones only get this array when it is needed.
        const color = [0, 0, 0, 0];
        Object.defineProperty(color, OWNER, {value: target, configurable: true});
        for (const i in COLOR_PROPERTIES) Object.defineProperty(color, i, COLOR_PROPERTIES[i]);
        target._penColor = color;
    }
    return target._penColor;
};

/** @type {Record<string, PropertyDescriptor>} */
const ATTRIBUTE_PROPERTIES = {
    color4f: {
        get () {
            return getPenColor(this[OWNER]);
        },
        set (value) {
            /** @type {WasmRenderedTarget} */
            const target = this[OWNER];
            if (value === target._penColor) return;
            detach(getPenColor(target), COLOR_PROPERTIES);
            target._penColor = value;
            attach(target, value, COLOR_PROPERTIES);
        },
        enumerable: true,
        configurable: true
    },
    diameter: penNumber(L.PEN_DIAMETER, 0)
};

const ANY_LAZY = L.PEN_LAZY_PARAMS | L.PEN_LAZY_COLOR4F;

/** @type {Record<string, PropertyDescriptor>} */
const PEN_PROPERTIES = {
    penDown: {
        get () {
            const {_memory, _address} = this[OWNER];
            return _memory.I32[(_address + L.PEN_DOWN) >>> 2] !== 0;
        },
        set (value) {
            const {_memory, _address} = this[OWNER];
            _memory.I32[(_address + L.PEN_DOWN) >>> 2] = value ? 1 : 0;
        },
        enumerable: true,
        configurable: true
    },
    color: penNumber(L.PEN_COLOR, ANY_LAZY),
    saturation: penNumber(L.PEN_SATURATION, ANY_LAZY),
    brightness: penNumber(L.PEN_BRIGHTNESS, ANY_LAZY),
    transparency: penNumber(L.PEN_TRANSPARENCY, ANY_LAZY),
    _shade: penNumber(L.PEN_SHADE, ANY_LAZY),
    penAttributes: {
        get () {
            return this[OWNER]._penAttributes;
        },
        set (value) {
            /** @type {WasmRenderedTarget} */
            const target = this[OWNER];
            if (value === target._penAttributes) return;
            detachAttributes(target);
            attachAttributes(target, value);
        },
        enumerable: true,
        configurable: true
    }
};

/**
 * Replace properties of an object with accessors that use the memory of a target. The object stays the same, because
 * extensions can keep it or add something to it.
 * @param {WasmRenderedTarget} target
 * @param {any} object
 * @param {Record<string, PropertyDescriptor>} properties
 */
const attach = (target, object, properties) => {
    const old = {...object};
    Object.defineProperty(object, OWNER, {value: target, configurable: true});
    for (const name in properties) {
        Object.defineProperty(object, name, properties[name]);
        object[name] = old[name];
    }
};

/**
 * Make normal properties out of them again.
 * @param {any} object
 * @param {Record<string, PropertyDescriptor>} properties
 */
const detach = (object, properties) => {
    for (const name of Object.keys(properties)) {
        Object.defineProperty(object, name, {
            value: object[name],
            writable: true,
            enumerable: true,
            configurable: true
        });
    }
    delete object[OWNER];
};

/**
 * @param {WasmRenderedTarget} target
 * @param {any} attributes
 */
const attachAttributes = (target, attributes) => {
    target._penAttributes = attributes;
    target._penColor = attributes.color4f;
    attach(target, attributes.color4f, COLOR_PROPERTIES);
    attach(target, attributes, ATTRIBUTE_PROPERTIES);
};

/** @param {WasmRenderedTarget} target */
const detachAttributes = target => {
    const attributes = target._penAttributes;
    detach(getPenColor(target), COLOR_PROPERTIES);
    detach(attributes, ATTRIBUTE_PROPERTIES);
};

/**
 * Move a pen state from the pen extension to the memory of its target.
 * @param {WasmRenderedTarget} target
 * @param {any} state
 */
const attachPenState = (target, state) => {
    if (state[OWNER] === target) return;
    // Somebody gave the state of another target to this one.
    if (state[OWNER]) detachPenState(state);
    target._memory.I32[(target._address + L.PEN_IS_LAZY) >>> 2] = 0;
    attachAttributes(target, state.penAttributes);
    attach(target, state, PEN_PROPERTIES);
};

/** @param {any} state */
const detachPenState = state => {
    const target = state[OWNER];
    detachAttributes(target);
    detach(state, PEN_PROPERTIES);
};

/**
 * @param {any} target
 * @param {any} state
 * @returns {boolean} true if this pen state is in the memory of this target
 */
const isPenStateAttached = (target, state) => state[OWNER] === target;

/**
 * @param {any} target
 * @param {any} state Has to be attached
 * @returns {boolean} false if an extension added something
 */
const isUsualPenState = (target, state) => (
    state.penAttributes === target._penAttributes &&
    (state instanceof CopiedPenState ?
        Object.keys(state).length === 0 :
        Object.keys(state).length === Object.keys(PEN_PROPERTIES).length) &&
    (target._penAttributes instanceof CopiedPenAttributes ?
        Object.keys(target._penAttributes).length === 0 :
        Object.keys(target._penAttributes).length === Object.keys(ATTRIBUTE_PROPERTIES).length) &&
    (target._penColor === null || target._penColor.length === 4)
);

/**
 * The pen states of clones are always in memory, so their properties can be in the prototype. Defining them for each
 * object is slow.
 */
class CopiedPenState {
    /** @param {WasmRenderedTarget} target */
    constructor (target) {
        // @ts-ignore
        this[OWNER] = target;
    }

    toJSON () {
        return Object.fromEntries(Object.keys(PEN_PROPERTIES).map(name => [name, /** @type {any} */ (this)[name]]));
    }
}
Object.defineProperties(CopiedPenState.prototype, PEN_PROPERTIES);

/** Same for penAttributes */
class CopiedPenAttributes {
    /** @param {WasmRenderedTarget} target */
    constructor (target) {
        // @ts-ignore
        this[OWNER] = target;
    }

    toJSON () {
        return Object.fromEntries(Object.keys(ATTRIBUTE_PROPERTIES).map(name => [name, /** @type {any} */ (this)[name]]));
    }
}
Object.defineProperties(CopiedPenAttributes.prototype, ATTRIBUTE_PROPERTIES);

module.exports = {
    WasmRenderedTarget,
    findSprite,
    MOVING_FUNCTIONS,
    attachPenState,
    isPenStateAttached
};
