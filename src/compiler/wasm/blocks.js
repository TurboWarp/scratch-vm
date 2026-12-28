// @ts-check

const {StackOpcode, InputOpcode} = require('../enums');
const L = require('./layout');
const Cast = require('../../util/cast');
const Color = require('../../util/color');
const MathUtil = require('../../util/math-util');
const Trig = require('../../util/tw-trig');
const motionHelpers = require('./motion-helpers');
const sensing = require('./sensing');

/** Shorter strings are always copied to memory when their characters are needed. */
const MAX_EAGER_LENGTH = 2000;

/**
 * @fileoverview Blocks that generated WebAssembly runs by calling JavaScript.
 *
 * Arguments:
 *   n: number
 *   s: string (arrives as handle)
 *   b: boolean (arrives as 0 or 1)
 *   v: anything (arrives in memory, see env.arg)
 *   c: color (arrives as 0xRRGGBB)
 *   k: string constant that is written in the block, like the name of an effect (arrives as handle)
 *   id: variable or list that is written in the block (its ID arrives as handle)
 *   o: name of a target that is written in the block (arrives as index, see env.site)
 * Results: n, s (only for strings that there are not many of, like names), b, v, or undefined for command blocks.
 *
 * Effect on variables that the script currently keeps in WebAssembly's local variables:
 *   touches undefined: the block doesn't look at variables
 *   touches 'read': the block might read variables
 *   touches 'write': the block might change variables, or run code from extensions
 */

/**
 * @typedef BlockDefinition
 * @property {Array<[string, string]>} [args] Names of inputs and their types
 * @property {string} [result]
 * @property {string} [touches]
 * @property {boolean} [notStage] Does nothing in the stage
 * @property {boolean} [ignoresMotion] Doesn't use Drawables, the pen layer, or runtime.redrawRequested, so it can run
 *   without Motion.flush()
 * @property {boolean} [moves] Changes sprites or the pen, which can run code from extensions that listen for that
 * @property {(env: any) => Function} make The function gets the target's address and then the arguments
 */

const limitPrecision = value => {
    const rounded = Math.round(value);
    const delta = value - rounded;
    return (Math.abs(delta) < 1e-9) ? rounded : value;
};

/** @type {Record<string, BlockDefinition>} */
const inputs = {
    [InputOpcode.SENSING_KEY_DOWN]: {
        args: [['key', 'v']], result: 'b',
        make: ({runtime, arg}) => () => runtime.ioDevices.keyboard.getKeyIsDown(arg(0))
    },
    [InputOpcode.LOOKS_SIZE_GET]: {
        result: 'n',
        make: ({target}) => T => Math.round(target(T).size)
    },
    [InputOpcode.LOOKS_BACKDROP_NAME]: {
        result: 's',
        make: ({stage}) => () => stage().getCostumes()[stage().currentCostume].name
    },
    [InputOpcode.LOOKS_BACKDROP_NUMBER]: {
        result: 'n',
        make: ({stage}) => () => stage().currentCostume + 1
    },
    [InputOpcode.LOOKS_COSTUME_NAME]: {
        result: 's',
        make: ({target}) => T => target(T).getCostumes()[target(T).currentCostume].name
    },
    [InputOpcode.LOOKS_COSTUME_NUMBER]: {
        result: 'n',
        make: ({target}) => T => target(T).currentCostume + 1
    },
    [InputOpcode.MOTION_DIRECTION_GET]: {
        result: 'n',
        make: ({target}) => T => target(T).direction
    },
    [InputOpcode.MOTION_DIRECTION_TO]: {
        args: [['x', 'n'], ['y', 'n']], result: 'n',
        make: ({target}) => (T, x, y) => 90 - MathUtil.radToDeg(Math.atan2(y - target(T).y, x - target(T).x))
    },
    [InputOpcode.MOTION_X_GET]: {
        result: 'n',
        make: ({target}) => T => limitPrecision(target(T).x)
    },
    [InputOpcode.MOTION_Y_GET]: {
        result: 'n',
        make: ({target}) => T => limitPrecision(target(T).y)
    },
    [InputOpcode.MOTION_RANDOM_X]: {
        result: 'n',
        make: ({runtime}) => () => Math.round(runtime.stageWidth * (Math.random() - 0.5))
    },
    [InputOpcode.MOTION_RANDOM_Y]: {
        result: 'n',
        make: ({runtime}) => () => Math.round(runtime.stageHeight * (Math.random() - 0.5))
    },
    [InputOpcode.OP_RANDOM]: {
        args: [['low', 'v'], ['high', 'v']], result: 'n',
        make: ({runtime, arg}) => () => runtime.ext_scratch3_operators._random(arg(0), arg(1))
    },
    [InputOpcode.SENSING_ANSWER]: {
        result: 'v',
        make: ({runtime}) => () => runtime.ext_scratch3_sensing._answer
    },
    [InputOpcode.SENSING_COLOR_TOUCHING_COLOR]: {
        args: [['target', 'c'], ['mask', 'c']], result: 'b',
        make: ({target, color}) => (T, a, b) => target(T).colorIsTouchingColor(color(a), color(b))
    },
    [InputOpcode.SENSING_TOUCHING_COLOR]: {
        args: [['color', 'c']], result: 'b',
        make: ({target, color}) => (T, a) => target(T).isTouchingColor(color(a))
    },
    [InputOpcode.SENSING_TOUCHING_OBJECT]: {
        args: [['object', 'v']], result: 'b',
        make: ({target, arg}) => T => target(T).isTouchingObject(arg(0))
    },
    [InputOpcode.SENSING_TIME_DATE]: {result: 'n', make: () => () => new Date().getDate()},
    [InputOpcode.SENSING_TIME_WEEKDAY]: {result: 'n', make: () => () => new Date().getDay() + 1},
    [InputOpcode.SENSING_TIME_DAYS_SINCE_2000]: {
        result: 'n',
        make: () => () => (Date.now() - 946684800000) / (24 * 60 * 60 * 1000)
    },
    [InputOpcode.SENSING_TIME_HOUR]: {result: 'n', make: () => () => new Date().getHours()},
    [InputOpcode.SENSING_TIME_MINUTE]: {result: 'n', make: () => () => new Date().getMinutes()},
    [InputOpcode.SENSING_TIME_MONTH]: {result: 'n', make: () => () => new Date().getMonth() + 1},
    [InputOpcode.SENSING_TIME_SECOND]: {result: 'n', make: () => () => new Date().getSeconds()},
    [InputOpcode.SENSING_TIME_YEAR]: {result: 'n', make: () => () => new Date().getFullYear()},
    [InputOpcode.SENSING_DISTANCE]: {
        args: [['target', 'v']], result: 'n',
        make: ({runtime, target, arg}) => T => {
            const self = target(T);
            if (self.isStage) return 10000;
            const menu = arg(0);
            let targetX;
            let targetY;
            if (menu === '_mouse_') {
                targetX = runtime.ioDevices.mouse.getScratchX();
                targetY = runtime.ioDevices.mouse.getScratchY();
            } else {
                const distTarget = runtime.getSpriteTargetByName(menu);
                if (!distTarget) return 10000;
                targetX = distTarget.x;
                targetY = distTarget.y;
            }
            const dx = self.x - targetX;
            const dy = self.y - targetY;
            return Math.sqrt((dx * dx) + (dy * dy));
        }
    },
    [InputOpcode.SENSING_OF]: {
        args: [['object', 'v'], ['property', 'k']], result: 'v', touches: 'read',
        make: ({runtime, arg, string}) => (T, property) => runtime.ext_scratch3_sensing.getAttributeOf({
            OBJECT: arg(0),
            PROPERTY: string(property)
        })
    },
    [InputOpcode.SENSING_OF_BACKDROP_NUMBER]: {result: 'n', make: ({stage}) => () => stage().currentCostume + 1},
    [InputOpcode.SENSING_OF_BACKDROP_NAME]: {
        result: 's',
        make: ({stage}) => () => stage().getCostumes()[stage().currentCostume].name
    },
    [InputOpcode.SENSING_OF_VOLUME]: {
        args: [['object', 'o']], result: 'v',
        make: ({site}) => (T, o) => (site(o) ? site(o).volume : 0)
    },
    [InputOpcode.SENSING_SPRITE_EXISTS]: {
        args: [['object', 'v']], result: 'b',
        make: ({runtime, arg}) => () => (runtime.getSpriteTargetByName(arg(0)) ? 1 : 0)
    },
    [InputOpcode.SENSING_OF_POS_X]: {
        args: [['object', 'o']], result: 'n',
        make: ({site}) => (T, o) => (site(o) ? site(o).x : 0)
    },
    [InputOpcode.SENSING_OF_POS_Y]: {
        args: [['object', 'o']], result: 'n',
        make: ({site}) => (T, o) => (site(o) ? site(o).y : 0)
    },
    [InputOpcode.SENSING_OF_DIRECTION]: {
        args: [['object', 'o']], result: 'n',
        make: ({site}) => (T, o) => (site(o) ? site(o).direction : 0)
    },
    [InputOpcode.SENSING_OF_COSTUME_NUMBER]: {
        args: [['object', 'o']], result: 'n',
        make: ({site}) => (T, o) => (site(o) ? site(o).currentCostume + 1 : 0)
    },
    [InputOpcode.SENSING_OF_COSTUME_NAME]: {
        args: [['object', 'o']], result: 'v',
        make: ({site}) => (T, o) => (site(o) ? site(o).getCostumes()[site(o).currentCostume].name : 0)
    },
    [InputOpcode.SENSING_OF_SIZE]: {
        args: [['object', 'o']], result: 'n',
        make: ({site}) => (T, o) => (site(o) ? site(o).size : 0)
    },
    [InputOpcode.SENSING_USERNAME]: {
        result: 's',
        make: ({runtime}) => () => runtime.ioDevices.userData.getUsername()
    },
    [InputOpcode.SENSING_TIMER_GET]: {
        result: 'n',
        make: ({runtime}) => () => runtime.ioDevices.clock.projectTimer()
    },
    [InputOpcode.CONTROL_COUNTER]: {
        result: 'n',
        make: ({runtime}) => () => runtime.ext_scratch3_control._counter
    },
    [InputOpcode.TW_KEY_LAST_PRESSED]: {
        result: 'v',
        make: ({runtime}) => () => runtime.ioDevices.keyboard.getLastKeyPressed()
    }
};

/**
 * The generated code calls these only if something could be different than after the last call, see showMonitor() in
 * wasmgen.js.
 * @param {string} element
 * @param {boolean} value
 * @returns {BlockDefinition}
 */
const showMonitor = (element, value) => ({
    args: [[element, 'id']],
    ignoresMotion: true,
    make: ({runtime, stage, string}) => (T, handle) => {
        const id = string(handle);
        const block = runtime.monitorBlocks.getBlock(id);
        if (block && block.isMonitored === value) {
            // Some projects do this in each frame. Then changeBlock() only makes sure that targetId is right.
            const field = block.fields.VARIABLE || block.fields.LIST;
            if (field && (stage().variables[field.id] ? block.targetId === null : block.targetId)) {
                runtime.monitorBlocks.emitProjectChanged();
                return;
            }
        }
        runtime.monitorBlocks.changeBlock({id, element: 'checkbox', value}, runtime);
    }
});

/** Blocks that show and hide monitors. The names are those of inputs. */
const monitors = {
    [StackOpcode.LIST_HIDE]: {variable: 'list', isVisible: false},
    [StackOpcode.LIST_SHOW]: {variable: 'list', isVisible: true},
    [StackOpcode.VAR_HIDE]: {variable: 'variable', isVisible: false},
    [StackOpcode.VAR_SHOW]: {variable: 'variable', isVisible: true}
};

/** @type {Record<string, BlockDefinition>} */
const stacked = {
    [StackOpcode.CONTROL_CLONE_CREATE]: {
        args: [['target', 's']], touches: 'write',
        make: ({runtime, target, string}) => (T, name) => {
            runtime.ext_scratch3_control._createClone(string(name), target(T));
        }
    },
    [StackOpcode.CONTROL_STOP_OTHERS]: {
        touches: 'write',
        make: ({runtime, store, target, globalState}) => T => {
            store.syncThread();
            runtime.stopForTarget(target(T), globalState.thread);
        }
    },
    [StackOpcode.CONTROL_CLEAR_COUNTER]: {
        make: ({runtime}) => () => {
            runtime.ext_scratch3_control._counter = 0;
        }
    },
    [StackOpcode.CONTORL_INCR_COUNTER]: {
        make: ({runtime}) => () => {
            runtime.ext_scratch3_control._counter++;
        }
    },
    [StackOpcode.EVENT_BROADCAST]: {
        // This only starts scripts and doesn't run them yet, so the renderer can stay behind.
        args: [['broadcast', 'v']], touches: 'write', ignoresMotion: true,
        make: ({runtime, arg}) => () => {
            runtime.broadcast(arg(0));
        }
    },
    [StackOpcode.LIST_HIDE]: showMonitor('list', false),
    [StackOpcode.LIST_SHOW]: showMonitor('list', true),
    [StackOpcode.VAR_HIDE]: showMonitor('variable', false),
    [StackOpcode.VAR_SHOW]: showMonitor('variable', true),

    // The renderer doesn't need to know where sprites are to change their order.
    [StackOpcode.LOOKS_LAYER_BACKWARD]: {
        args: [['layers', 'n']], notStage: true, ignoresMotion: true,
        make: ({target}) => (T, layers) => target(T).goBackwardLayers(layers)
    },
    [StackOpcode.LOOKS_LAYER_FORWARD]: {
        args: [['layers', 'n']], notStage: true, ignoresMotion: true,
        make: ({target}) => (T, layers) => target(T).goForwardLayers(layers)
    },
    [StackOpcode.LOOKS_LAYER_BACK]: {
        notStage: true, ignoresMotion: true,
        make: ({target}) => T => target(T).goToBack()
    },
    [StackOpcode.LOOKS_LAYER_FRONT]: {
        notStage: true, ignoresMotion: true,
        make: ({target}) => T => target(T).goToFront()
    },
    [StackOpcode.LOOKS_EFFECT_CLEAR]: {
        make: ({target}) => T => target(T).clearEffects()
    },
    [StackOpcode.LOOKS_EFFECT_CHANGE]: {
        args: [['effect', 'k'], ['value', 'n']],
        make: ({runtime, target, string}) => (T, effect, value) => {
            const self = target(T);
            const name = string(effect);
            self.setEffect(name, runtime.ext_scratch3_looks.clampEffect(name, value + self.effects[name]));
        }
    },
    [StackOpcode.LOOKS_EFFECT_SET]: {
        args: [['effect', 'k'], ['value', 'n']],
        make: ({runtime, target, string}) => (T, effect, value) => {
            const name = string(effect);
            target(T).setEffect(name, runtime.ext_scratch3_looks.clampEffect(name, value));
        }
    },
    [StackOpcode.LOOKS_SIZE_CHANGE]: {
        args: [['size', 'n']],
        make: ({target}) => (T, size) => target(T).setSize(target(T).size + size)
    },
    [StackOpcode.LOOKS_SIZE_SET]: {
        args: [['size', 'n']],
        make: ({target}) => (T, size) => target(T).setSize(size)
    },
    [StackOpcode.LOOKS_HIDE]: {
        make: ({runtime, target}) => T => {
            target(T).setVisible(false);
            runtime.ext_scratch3_looks._renderBubble(target(T));
        }
    },
    [StackOpcode.LOOKS_SHOW]: {
        make: ({runtime, target}) => T => {
            target(T).setVisible(true);
            runtime.ext_scratch3_looks._renderBubble(target(T));
        }
    },
    [StackOpcode.LOOKS_BACKDROP_NEXT]: {
        touches: 'write',
        make: ({runtime, stage}) => () => {
            runtime.ext_scratch3_looks._setBackdrop(stage(), stage().currentCostume + 1, true);
        }
    },
    [StackOpcode.LOOKS_BACKDROP_SET]: {
        args: [['backdrop', 'v']], touches: 'write',
        make: ({runtime, stage, arg}) => () => {
            runtime.ext_scratch3_looks._setBackdrop(stage(), arg(0));
        }
    },
    [StackOpcode.LOOKS_COSTUME_NEXT]: {
        make: ({target}) => T => target(T).setCostume(target(T).currentCostume + 1)
    },
    [StackOpcode.LOOKS_COSTUME_SET]: {
        args: [['costume', 'v']],
        make: ({runtime, target, arg}) => T => {
            runtime.ext_scratch3_looks._setCostume(target(T), arg(0));
        }
    },
    [StackOpcode.LOOKS_SAY]: {
        args: [['message', 'v']], touches: 'write',
        make: ({runtime, target, arg}) => T => runtime.ext_scratch3_looks._say(arg(0), target(T))
    },
    [StackOpcode.LOOKS_THINK]: {
        args: [['message', 'v']], touches: 'write',
        make: ({runtime, target, arg}) => T => runtime.ext_scratch3_looks._think(arg(0), target(T))
    },

    [StackOpcode.MOTION_X_CHANGE]: {
        args: [['dx', 'n']],
        make: ({target}) => (T, dx) => {
            const self = target(T);
            self.setXY(self.x + dx, self.y);
        }
    },
    [StackOpcode.MOTION_Y_CHANGE]: {
        args: [['dy', 'n']],
        make: ({target}) => (T, dy) => {
            const self = target(T);
            self.setXY(self.x, self.y + dy);
        }
    },
    [StackOpcode.MOTION_X_SET]: {
        args: [['x', 'n']],
        make: ({target}) => (T, x) => target(T).setXY(x, target(T).y)
    },
    [StackOpcode.MOTION_Y_SET]: {
        args: [['y', 'n']],
        make: ({target}) => (T, y) => target(T).setXY(target(T).x, y)
    },
    [StackOpcode.MOTION_XY_SET]: {
        args: [['x', 'n'], ['y', 'n']],
        make: ({target}) => (T, x, y) => target(T).setXY(x, y)
    },
    [StackOpcode.MOTION_IF_ON_EDGE_BOUNCE]: {
        make: ({runtime, target}) => T => runtime.ext_scratch3_motion._ifOnEdgeBounce(target(T))
    },
    [StackOpcode.MOTION_DIRECTION_SET]: {
        args: [['direction', 'n']],
        make: ({target}) => (T, direction) => target(T).setDirection(direction)
    },
    [StackOpcode.MOTION_ROTATION_STYLE_SET]: {
        args: [['style', 'k']],
        make: ({target, string}) => (T, style) => target(T).setRotationStyle(string(style))
    },
    [StackOpcode.MOTION_STEP]: {
        args: [['steps', 'n']],
        make: ({runtime, target}) => (T, steps) => runtime.ext_scratch3_motion._moveSteps(steps, target(T))
    },

    [StackOpcode.PEN_CLEAR]: {
        make: ({runtime}) => () => runtime.ext_pen.clear()
    },
    [StackOpcode.PEN_DOWN]: {
        make: ({runtime, target}) => T => runtime.ext_pen._penDown(target(T))
    },
    [StackOpcode.PEN_UP]: {
        make: ({runtime, target}) => T => runtime.ext_pen._penUp(target(T))
    },
    [StackOpcode.PEN_STAMP]: {
        make: ({runtime, target}) => T => runtime.ext_pen._stamp(target(T))
    },
    [StackOpcode.PEN_COLOR_SET]: {
        args: [['color', 'v']],
        make: ({runtime, target, arg}) => T => runtime.ext_pen._setPenColorToColor(arg(0), target(T))
    },
    [StackOpcode.PEN_SIZE_SET]: {
        args: [['size', 'n']],
        make: ({runtime, target}) => (T, size) => runtime.ext_pen._setPenSizeTo(size, target(T))
    },
    [StackOpcode.PEN_SIZE_CHANGE]: {
        args: [['size', 'n']],
        make: ({runtime, target}) => (T, size) => runtime.ext_pen._changePenSizeBy(size, target(T))
    },
    [StackOpcode.PEN_COLOR_PARAM_SET]: {
        args: [['param', 'v'], ['value', 'n']],
        make: ({runtime, target, arg}) => (T, value) => {
            const pen = runtime.ext_pen;
            pen._setOrChangeColorParam(arg(0), value, pen._getPenState(target(T)), false);
        }
    },
    [StackOpcode.PEN_COLOR_PARAM_CHANGE]: {
        args: [['param', 'v'], ['value', 'n']],
        make: ({runtime, target, arg}) => (T, value) => {
            const pen = runtime.ext_pen;
            pen._setOrChangeColorParam(arg(0), value, pen._getPenState(target(T)), true);
        }
    },
    [StackOpcode.PEN_COLOR_HUE_CHANGE_LEGACY]: {
        args: [['hue', 'n']],
        make: ({runtime, target}) => (T, hue) => runtime.ext_pen._changePenHueBy(hue, target(T))
    },
    [StackOpcode.PEN_COLOR_HUE_SET_LEGACY]: {
        args: [['hue', 'n']],
        make: ({runtime, target}) => (T, hue) => runtime.ext_pen._setPenHueToNumber(hue, target(T))
    },
    [StackOpcode.PEN_COLOR_SHADE_CHANGE_LEGACY]: {
        args: [['shade', 'n']],
        make: ({runtime, target}) => (T, shade) => runtime.ext_pen._changePenShadeBy(shade, target(T))
    },
    [StackOpcode.PEN_COLOR_SHADE_SET_LEGACY]: {
        args: [['shade', 'n']],
        make: ({runtime, target}) => (T, shade) => runtime.ext_pen._setPenShadeToNumber(shade, target(T))
    },

    [StackOpcode.SENSING_TIMER_RESET]: {
        make: ({runtime}) => () => runtime.ioDevices.clock.resetProjectTimer()
    }
};

/**
 * Functions used by generated code that are not blocks by themselves.
 * params and result use the types of WebAssembly: i for i32, f for f64.
 * @type {Record<string, {params: string, result: string, make: (env: any) => Function}>}
 */
const helpers = {
    // Strings
    flatten: {params: 'i', result: 'i', make: ({store}) => handle => store.flatten(handle)},
    refillHandles: {params: '', result: 'i', make: ({store}) => () => store.refillHandles()},
    nextTextBlock: {params: '', result: 'i', make: ({store}) => () => store.text.nextBlock()},
    makeGrowable: {
        params: 'ii', result: 'i',
        make: ({store}) => (handle, extra) => store.makeGrowable(handle, extra)
    },
    parse: {params: 'i', result: '', make: ({store}) => handle => store.parse(handle)},
    writeNumber: {
        params: 'if', result: 'i',
        make: ({store}) => (address, number) => {
            const string = `${number}`;
            const start = address >>> 1;
            const {U16} = store;
            for (let i = 0; i < string.length; i++) U16[start + i] = string.charCodeAt(i);
            return address + (string.length * 2);
        }
    },
    // These get two handles
    equalText: {
        params: 'ii', result: 'i',
        make: ({store}) => (a, b) => store.getString(a).toLowerCase() === store.getString(b).toLowerCase()
    },
    compareText: {
        params: 'ii', result: 'i',
        make: ({store}) => (a, b) => {
            const lowerA = store.getString(a).toLowerCase();
            const lowerB = store.getString(b).toLowerCase();
            if (lowerA === lowerB) return 0;
            return lowerA < lowerB ? -1 : 1;
        }
    },
    containsText: {
        params: 'ii', result: 'i',
        make: ({store}) => (a, b) => store.getString(a).toLowerCase()
            .includes(store.getString(b).toLowerCase())
    },
    // For values from extensions
    otherToString: {params: '', result: 'i', make: ({store, arg}) => () => store.string('' + arg(0))},
    otherToNumber: {params: '', result: 'f', make: ({arg}) => () => +arg(0)},
    otherToBoolean: {params: '', result: 'i', make: ({arg}) => () => Cast.toBoolean(arg(0))},
    // Same as _setPenColorToColor in the pen extension
    colorToNumber: {
        params: '', result: 'f',
        make: ({arg}) => () => {
            const color = arg(0);
            if (typeof color === 'string' && color.charCodeAt(0) === 35 /* # */) {
                const rgb = Color.hexToRgb(color);
                return rgb ? Color.rgbToDecimal(rgb) : 0;
            }
            return Cast.toNumber(color);
        }
    },
    toColor: {
        params: '', result: 'i',
        make: ({arg}) => () => {
            const [r, g, b] = Cast.toRgbColorList(arg(0));
            return (r << 16) | (g << 8) | b;
        }
    },
    join: {
        params: 'ii', result: 'i',
        make: ({store}) => (a, b) => store.string(store.getString(a) + store.getString(b))
    },
    // The character exists, but is not in memory
    letterCode: {
        params: 'ii', result: 'i',
        make: ({store}) => {
            // Only copy long strings when they get used more than once
            let lastHandle = -1;
            let uses = 0;
            return (handle, index) => {
                const string = store.strings[handle];
                if (handle !== lastHandle) {
                    lastHandle = handle;
                    uses = 0;
                }
                uses++;
                if (uses === 4 || string.length < MAX_EAGER_LENGTH) {
                    store.flatten(handle);
                    lastHandle = -1;
                }
                return string.charCodeAt(index);
            };
        }
    },
    equalSlow: {
        params: '', result: 'i',
        make: ({arg}) => () => Cast.compare(arg(0), arg(1)) === 0
    },
    lessSlow: {
        params: '', result: 'i',
        make: ({arg}) => () => {
            const v1 = arg(0);
            const v2 = arg(1);
            if (typeof v1 === 'number' && typeof v2 === 'number' && v2 === v2) return v1 < v2;
            return Cast.compare(v1, v2) < 0;
        }
    },
    greaterSlow: {
        params: '', result: 'i',
        make: ({arg}) => () => {
            const v1 = arg(0);
            const v2 = arg(1);
            if (typeof v1 === 'number' && typeof v2 === 'number' && v1 === v1) return v1 > v2;
            return Cast.compare(v1, v2) > 0;
        }
    },

    // Lists
    listLoad: {params: 'i', result: '', make: ({store}) => list => store.moveListToWasm(list)},
    listIndexOf: {params: 'i', result: 'i', make: ({store, arg}) => list => store.getListIndex(list).find(arg(0))},
    listGrow: {params: 'i', result: '', make: ({store}) => list => store.growList(list)},
    listGrowFront: {params: 'i', result: '', make: ({store}) => list => store.growListFront(list)},
    // The list is not in JavaScript and the index is not a number.
    listIndex: {
        params: 'i', result: 'i',
        make: ({arg}) => length => {
            const index = arg(0);
            if (index === 'last') return length - 1;
            if (index === 'random' || index === 'any') {
                return length > 0 ? (Math.random() * length) | 0 : -1;
            }
            const number = (+index || 0) | 0;
            return number < 1 || number > length ? -1 : number - 1;
        }
    },
    isAll: {params: '', result: 'i', make: ({arg}) => () => arg(0) === 'all'},
    listContents: {
        params: 'i', result: 'i',
        make: ({store}) => list => store.getListText(list)
    },

    // Math
    refillRandom: {
        params: '', result: 'f',
        make: ({store}) => {
            let seen = null;
            let isUsual = false;
            return () => {
                const {random} = Math;
                if (random !== seen) {
                    // If something replaced Math.random to get the same numbers each time, then the order in which
                    // blocks use them matters.
                    seen = random;
                    isUsual = /\[native code\]/.test(Function.prototype.toString.call(random));
                }
                if (isUsual) {
                    const {F64} = store;
                    for (let i = 0; i < L.RANDOM_COUNT; i++) F64[(L.RANDOM_NUMBERS >>> 3) + i] = Math.random();
                    store.I32[L.RANDOM_LEFT >>> 2] = L.RANDOM_COUNT;
                }
                return Math.random();
            };
        }
    },
    isInt: {params: '', result: 'i', make: ({arg}) => () => (Cast.isInt(arg(0)) ? 1 : 0)},
    fmod: {params: 'ff', result: 'f', make: () => (n, modulus) => n % modulus},
    sin: {params: 'f', result: 'f', make: () => Trig.sin},
    cos: {params: 'f', result: 'f', make: () => Trig.cos},
    tan: {params: 'f', result: 'f', make: () => Trig.tan},
    // Browsers know what these are if they are imported directly, and then call them without the usual detour.
    asin: {params: 'f', result: 'f', make: () => Math.asin},
    acos: {params: 'f', result: 'f', make: () => Math.acos},
    atan: {params: 'f', result: 'f', make: () => Math.atan},
    atan2: {params: 'ff', result: 'f', make: () => Math.atan2},
    now: {params: '', result: 'f', make: () => () => Date.now()},
    exp: {params: 'f', result: 'f', make: () => Math.exp},
    log: {params: 'f', result: 'f', make: () => Math.log},
    pow: {params: 'ff', result: 'f', make: () => Math.pow},

    // Control
    check: {params: '', result: 'i', make: ({control}) => control.check},
    checkStuck: {params: '', result: 'i', make: ({control}) => control.checkStuck},
    growFrames: {params: 'i', result: 'i', make: ({control}) => control.growFrames},
    deleteClone: {
        params: 'i', result: 'i',
        make: ({store, runtime, target}) => T => {
            const self = target(T);
            if (self.isOriginal) return 0;
            store.motion.flush();
            // This also stops the scripts of the clone.
            runtime.disposeTarget(self);
            return 1;
        }
    },
    stopAll: {
        params: '', result: '',
        make: ({runtime, store}) => () => {
            store.syncThread();
            store.motion.flush();
            runtime.stopAll();
        }
    },
    requestRedraw: {params: '', result: '', make: ({runtime}) => () => runtime.requestRedraw()},
    // Blocks that can pause. These return 0 if the block is done, otherwise see RunningScript
    startSite: {params: 'ii', result: 'i', make: ({control}) => control.startSite},
    resumeSite: {params: '', result: 'i', make: ({control}) => control.resumeSite},
    createStackFrame: {params: '', result: '', make: ({store}) => () => store.write(L.RESULT, {})},
    visualReport: {
        params: 'ii', result: '',
        make: ({runtime, target, string, arg}) => (T, blockId) => {
            const value = arg(0);
            // Some legacy blocks return undefined
            if (typeof value !== 'undefined') runtime.visualReport(target(T), string(blockId), value);
        }
    },
    debugger: {
        params: '', result: '',
        make: () => () => {
            debugger; // eslint-disable-line no-debugger
        }
    },
    updateCloud: {
        params: 'i', result: '',
        make: ({runtime, string, arg}) => name => {
            runtime.ioDevices.cloud.requestUpdateVariable(string(name), arg(0));
        }
    },
    xOf: {params: 'i', result: 'f', make: ({target}) => T => target(T).x},
    yOf: {params: 'i', result: 'f', make: ({target}) => T => target(T).y},
    sizeOf: {params: 'i', result: 'f', make: ({target}) => T => target(T).size},
    resetInterpolation: {
        params: 'i', result: '',
        make: ({target}) => T => {
            const self = target(T);
            if (self.interpolationData) self.interpolationData = null;
        }
    },
    edge: {
        params: 'iii', result: 'i',
        make: ({target, string}) => (T, blockId, value) => {
            const self = target(T);
            const id = string(blockId);
            const hasOldValue = self.hasEdgeActivatedValue(id);
            const oldValue = self.updateEdgeActivatedValue(id, value !== 0);
            return hasOldValue ? (!oldValue && value !== 0) : value;
        }
    }
};

// Everything about targets can be read at any time. Only the renderer can be behind.
for (const [opcode, definition] of Object.entries(inputs)) {
    definition.ignoresMotion = (
        opcode !== InputOpcode.SENSING_TOUCHING_OBJECT &&
        opcode !== InputOpcode.SENSING_TOUCHING_COLOR &&
        opcode !== InputOpcode.SENSING_COLOR_TOUCHING_COLOR
    );
}

for (const [opcode, definition] of Object.entries(stacked)) {
    definition.moves = /^(motion|looks|pen)[._]/.test(opcode);
}

Object.assign(helpers, motionHelpers.helpers, sensing.helpers);

module.exports = {inputs, stacked, monitors, helpers};
