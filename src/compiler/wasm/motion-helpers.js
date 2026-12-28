// @ts-check

const {EFFECTS, PEN_PARAMS, LEGACY_CHANGE, LEGACY_SHADE} = require('./motion');
const L = require('./layout');

/**
 * @fileoverview JavaScript functions that the code from motion-functions.js and pen-functions.js calls if it can't do
 * something by itself.
 */

/**
 * For functions that need TARGET_SIMPLE.
 * @param {string} params
 * @param {(target: any, a?: any, b?: any) => void} run What to do if WebAssembly can't change this target
 * @param {boolean} [needsCostumes] The function also needs TARGET_COSTUMES.
 */
const whenNotSimple = (params, run, needsCostumes = false) => ({
    params, result: 'i',
    make: ({store, target}) => (T, a, b) => {
        const {motion} = store;
        motion.flush();
        const self = target(T);
        if (
            motion.prepareSimple(self, T) &&
            (!needsCostumes || store.I32[(T + L.TARGET_COSTUMES) >>> 2] !== 0)
        ) {
            return 1;
        }
        run(self, a, b);
        return 0;
    }
});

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

    // These return 0 if it was done, 1 if WebAssembly can do it now.
    setDirectionSlow: whenNotSimple('if', (self, direction) => self.setDirection(direction)),
    moveStepsSlow: whenNotSimple('if', (self, steps) => {
        self.runtime.ext_scratch3_motion._moveSteps(steps, self);
    }),
    setEffectSlow: whenNotSimple('iif', (self, effect, value) => {
        const name = EFFECTS[effect];
        self.setEffect(name, self.runtime.ext_scratch3_looks.clampEffect(name, value));
    }),
    clearEffectsSlow: whenNotSimple('i', self => self.clearEffects()),
    setCostumeSlow: whenNotSimple('if', (self, index) => self.setCostume(index), true),
    setCostumeNumberSlow: whenNotSimple('if', (self, number) => {
        self.runtime.ext_scratch3_looks._setCostume(self, number);
    }, true),
    setSizeSlow: whenNotSimple('if', (self, size) => self.setSize(size), true),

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

module.exports = {helpers};
