// @ts-check

const RenderedTarget = require('../../sprites/rendered-target');
const Color = require('../../util/color');
const L = require('./layout');

/**
 * @fileoverview Targets whose position, pen, etc. are in the memory that WebAssembly works on. Everything else in the
 * VM and extensions can use their properties like those of any other target.
 */

/** Same interface as Store for targets that no WebAssembly uses (yet). */
class PrivateMemory {
    constructor () {
        const buffer = new ArrayBuffer(L.TARGET_PROPERTIES_END);
        this.F64 = new Float64Array(buffer);
        this.I32 = new Int32Array(buffer);
    }
}

const originalIsTouchingSprite = RenderedTarget.prototype.isTouchingSprite;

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

class WasmRenderedTarget extends RenderedTarget {
    /**
     * @override
     */
    initProperties () {
        const memory = new PrivateMemory();
        memory.F64[L.TARGET_REACH_X >>> 3] = -Infinity;
        memory.F64[L.TARGET_REACH_Y >>> 3] = -Infinity;
        memory.F64[L.TARGET_TURNED >>> 3] = NaN;
        memory.F64[L.TARGET_ROTATED >>> 3] = NaN;

        /**
         * Where the properties are.
         * @type {PrivateMemory|import('./store').Store}
         */
        this._memory = memory;
        /** Address in there */
        this._address = 0;
        /**
         * The function in onTargetMoved, or the last one if it is currently null.
         * @type {Function|null}
         */
        this._movedListener = null;
        /** @type {Function|null} */
        this._visualListener = null;
        this._rotationStyle = '';
    }

    /**
     * @param {RenderedTarget} target Turned into an instance of this class.
     */
    static convert (target) {
        /** @type {any} */
        const anyTarget = target;
        const values = MOVED_PROPERTIES.map(name => anyTarget[name]);
        for (const name of MOVED_PROPERTIES) delete anyTarget[name];
        Object.setPrototypeOf(target, WasmRenderedTarget.prototype);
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
        this.moveProperties(new PrivateMemory(), 0);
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
        if (!this.runtime.wasmStore.motion.isFlushing) this.forgetFence();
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
        this.forgetReach();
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
        }
        if (stateId === 'Scratch.looks') this.forgetBubble();
        super.setCustomState(stateId, newValue);
    }
}

/**
 * Same interface as the penAttributes of a normal pen state.
 */
class WasmPenAttributes {
    /** @param {WasmRenderedTarget} target */
    constructor (target) {
        this._target = target;
        /** @type {Float64Array|null} */
        this._color4f = null;
    }

    get diameter () {
        const {_memory, _address} = this._target;
        return _memory.F64[(_address + L.PEN_DIAMETER) >>> 3];
    }
    set diameter (value) {
        const {_memory, _address} = this._target;
        _memory.F64[(_address + L.PEN_DIAMETER) >>> 3] = value;
    }

    // Extensions can also write to items of this.
    get color4f () {
        const {_memory, _address} = this._target;
        const {buffer} = _memory.F64;
        const start = _address + L.PEN_COLOR4F;
        const old = this._color4f;
        if (old !== null && old.buffer === buffer && old.byteOffset === start) return old;
        this._color4f = new Float64Array(buffer, start, 4);
        return this._color4f;
    }
    set color4f (values) {
        this.color4f.set(values);
    }

    toJSON () {
        return {
            color4f: Array.from(this.color4f),
            diameter: this.diameter
        };
    }
}

/**
 * Replaces the pen state from the pen extension. The state itself is in the memory of its target.
 */
class WasmPenState {
    /**
     * @param {WasmRenderedTarget} target
     * @param {any} state Copied to the target's memory
     */
    constructor (target, state) {
        this._target = target;
        this.penAttributes = new WasmPenAttributes(target);
        target._memory.I32[(target._address + L.PEN_IS_LAZY) >>> 2] = 0;
        this.penDown = state.penDown;
        this.color = state.color;
        this.saturation = state.saturation;
        this.brightness = state.brightness;
        this.transparency = state.transparency;
        this._shade = state._shade;
        this.penAttributes.color4f = state.penAttributes.color4f;
        this.penAttributes.diameter = state.penAttributes.diameter;
    }

    /**
     * @param {number} property Offset
     * @returns {number}
     */
    _read (property) {
        const {_memory, _address} = this._target;
        if (_memory.I32[(_address + L.PEN_IS_LAZY) >>> 2] !== 0) this._calculate();
        return _memory.F64[(_address + property) >>> 3];
    }

    /**
     * @param {number} property Offset
     * @param {number} value
     */
    _write (property, value) {
        const {_memory, _address} = this._target;
        if (_memory.I32[(_address + L.PEN_IS_LAZY) >>> 2] !== 0) this._calculate();
        _memory.F64[(_address + property) >>> 3] = value;
    }

    /**
     * Calculate what "set pen color to" left out. Same as cacheColor() in the pen extension.
     */
    _calculate () {
        const {_memory, _address} = this._target;
        const source = _memory.I32[(_address + L.PEN_SOURCE) >>> 2];
        const {h, s, v} = Color.rgbToHsv({r: (source >> 16) & 255, g: (source >> 8) & 255, b: source & 255});
        _memory.I32[(_address + L.PEN_IS_LAZY) >>> 2] = 0;
        const {F64} = _memory;
        F64[(_address + L.PEN_COLOR) >>> 3] = (h / 360) * 100;
        F64[(_address + L.PEN_SATURATION) >>> 3] = s * 100;
        F64[(_address + L.PEN_BRIGHTNESS) >>> 3] = v * 100;
        F64[(_address + L.PEN_SHADE) >>> 3] = v * 100 / 2;
    }

    get penDown () {
        const {_memory, _address} = this._target;
        return _memory.I32[(_address + L.PEN_DOWN) >>> 2] !== 0;
    }
    set penDown (value) {
        const {_memory, _address} = this._target;
        _memory.I32[(_address + L.PEN_DOWN) >>> 2] = value ? 1 : 0;
    }

    get color () {
        return this._read(L.PEN_COLOR);
    }
    set color (value) {
        this._write(L.PEN_COLOR, value);
    }

    get saturation () {
        return this._read(L.PEN_SATURATION);
    }
    set saturation (value) {
        this._write(L.PEN_SATURATION, value);
    }

    get brightness () {
        return this._read(L.PEN_BRIGHTNESS);
    }
    set brightness (value) {
        this._write(L.PEN_BRIGHTNESS, value);
    }

    get transparency () {
        return this._read(L.PEN_TRANSPARENCY);
    }
    set transparency (value) {
        this._write(L.PEN_TRANSPARENCY, value);
    }

    get _shade () {
        return this._read(L.PEN_SHADE);
    }
    set _shade (value) {
        this._write(L.PEN_SHADE, value);
    }

    // The pen extension clones states with this.
    toJSON () {
        return {
            penDown: this.penDown,
            color: this.color,
            saturation: this.saturation,
            brightness: this.brightness,
            transparency: this.transparency,
            _shade: this._shade,
            penAttributes: this.penAttributes
        };
    }
}

module.exports = {
    WasmRenderedTarget,
    WasmPenState
};
