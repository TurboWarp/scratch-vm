// @ts-check

const {StackOpcode, InputOpcode} = require('../enums');
const {I32, I64, F64, VOID, Label, op} = require('./encoder');
const {lowWord, boxString, stringEntry, isString, isFiniteNumber, hashToIndex, storeArg} = require('./values');
const {self, addPending, requestRedraw, drawnPosition} = require('./target-code');
const {EFFECTS, SHAPE_EFFECTS} = require('./motion');
const pen = require('./pen-functions');
const L = require('./layout');

/**
 * @fileoverview The WebAssembly half of moving sprites and changing how they look, see motion.js for how it works.
 *
 * The first parameter of all functions that have to do with a target is its address.
 */

/** Size, costume, or something else changed that decides where the target can go. */
const forgetShape = [
    self, op.f64(-Infinity), op.f64store(L.TARGET_REACH_X),
    self, op.i32(0), op.i32store(L.FENCE_READY)
];

/** i32: not 0 if only JavaScript can change the costume or size of the target */
const needsJSForCostumes = [
    self, op.i32load(L.TARGET_SIMPLE), op.i32eqz, self, op.i32load(L.TARGET_COSTUMES), op.i32eqz, op.i32or
];

/**
 * Rounding errors are larger far away, and something could be infinite. JavaScript does the fencing then.
 * @param {any} size code for the sum of all sizes
 * @returns {any} code that leaves i32: 1 if WebAssembly can do it
 */
const canBeFenced = size => [
    size, op.f64(Infinity), op.f64lt,
    self, op.f64load(L.TARGET_X), op.f64abs, op.f64(1e6), op.f64le, op.i32and,
    self, op.f64load(L.TARGET_Y), op.f64abs, op.f64(1e6), op.f64le, op.i32and
];

/** Changes after which the Drawable has another convex hull */
const HULL_CHANGES = (
    L.DIRTY_COSTUME | L.DIRTY_SHAPE | L.DIRTY_VISIBLE | L.DIRTY_CLEARED | (L.DIRTY_EFFECT * SHAPE_EFFECTS)
);

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
    ...pen.functions,

    // (target, DIRTY_* bits)
    markDirty: {
        params: [I32, I32], results: [],
        make: (m, f) => {
            const dirty = f.local(I32);
            return [
                self, op.i32load(L.TARGET_DIRTY), op.tee(dirty), op.i32eqz,
                op.if(VOID, [
                    self, op.i32(0), op.i32load(L.DIRTY_TARGETS), op.i32store(L.TARGET_NEXT_DIRTY),
                    op.i32(0), self, op.i32store(L.DIRTY_TARGETS),
                    addPending(L.PENDING_CHANGES),
                    // The scheduler has to know this before flush() runs.
                    self, op.i32load(L.TARGET_VISIBLE),
                    op.if(VOID, requestRedraw)
                ]),
                op.get(1), op.i32(HULL_CHANGES), op.i32and,
                op.if(VOID, [self, op.i32(0), op.i32store(L.TARGET_HULL)]),
                self, op.get(dirty), op.get(1), op.i32or, op.i32store(L.TARGET_DIRTY)
            ];
        }
    },

    // RenderedTarget.setXY
    setXY: {
        params: [I32, F64, F64], results: [],
        make: (m, f) => {
            const oldX = f.local(F64);
            const oldY = f.local(F64);
            const how = f.local(I32);
            const position = f.local(F64);
            const inset = f.local(F64);
            const low = f.local(F64);
            const high = f.local(F64);
            const difference = f.local(F64);
            const limit = f.local(F64);

            // The box around the drawable where it is now. Drawables have 32 bit floats.
            const drawn = property => [drawnPosition(m, property), op.f32demote, op.f64promote, op.set(position)];
            const box = (size, middle) => [
                self, op.f64load(middle), op.get(position), op.f64add, op.f32demote, op.f64promote, op.set(limit),
                self, op.f64load(size), op.f64neg, op.get(limit), op.f64add, op.set(low),
                self, op.f64load(size), op.get(limit), op.f64add, op.set(high)
            ];
            const length = [op.get(low), op.get(high), op.f64sub, op.f64abs];
            const fence = (parameter, property, size, middle, edge) => [
                drawn(property), box(size, middle),
                op.get(parameter), op.get(position), op.f64sub, op.set(difference),
                op.i32(0), op.f64load(edge), op.f64(15), op.get(inset), op.f64min, op.f64sub, op.set(limit),
                op.get(high), op.get(difference), op.f64add, op.get(limit), op.f64neg, op.f64lt,
                op.if(VOID, [
                    op.get(position), op.get(limit), op.get(high), op.f64add, op.f64sub, op.f64ceil, op.set(parameter)
                ], [
                    op.get(low), op.get(difference), op.f64add, op.get(limit), op.f64gt,
                    op.if(VOID, [
                        op.get(position), op.get(limit), op.get(low), op.f64sub, op.f64add, op.f64floor,
                        op.set(parameter)
                    ])
                ])
            ];

            const isInReach = [
                op.get(1), op.f64abs, self, op.f64load(L.TARGET_REACH_X), op.f64le,
                op.get(2), op.f64abs, self, op.f64load(L.TARGET_REACH_Y), op.f64le,
                op.i32and
            ];

            return [
                isInReach, op.i32eqz,
                op.ifUnlikely(VOID, [
                    self, op.f64load(L.TARGET_REACH_X), op.f64(-Infinity), op.f64eq,
                    op.if(I32, [self, op.call(m.use('fitReach')), op.if(I32, isInReach, op.i32(0))], op.i32(0)),
                    op.if(I32, op.i32(1), [
                        self, op.i32load(L.FENCE_READY), op.i32eqz,
                        op.if(I32, [self, op.call(m.use('fitShape'))], op.i32(1)),
                        // Positions that are NaN can't be fenced here
                        op.get(1), op.get(1), op.f64eq, op.i32and, op.get(2), op.get(2), op.f64eq, op.i32and,
                        op.if(I32, op.i32(2), [self, op.get(1), op.get(2), op.call(m.js('setXYSlow'))])
                    ]),
                    op.tee(how), op.i32eqz, op.if(VOID, op.return),
                    op.get(how), op.i32(2), op.i32eq,
                    op.if(VOID, [
                        // RenderWebGL.getFencedPositionOfDrawable
                        drawn(L.TARGET_X), box(L.FENCE_WIDTH, L.FENCE_X), length,
                        drawn(L.TARGET_Y), box(L.FENCE_HEIGHT, L.FENCE_Y), length,
                        op.f64min, op.f64(2), op.f64div, op.f64floor, op.set(inset),
                        fence(1, L.TARGET_X, L.FENCE_WIDTH, L.FENCE_X, L.STAGE_RIGHT),
                        fence(2, L.TARGET_Y, L.FENCE_HEIGHT, L.FENCE_Y, L.STAGE_TOP)
                    ])
                ]),
                self, op.f64load(L.TARGET_X), op.set(oldX),
                self, op.f64load(L.TARGET_Y), op.set(oldY),
                self, op.get(1), op.f64store(L.TARGET_X),
                self, op.get(2), op.f64store(L.TARGET_Y),
                self, op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_POSITION), op.i32and, op.i32eqz,
                op.if(VOID, [self, op.i32(L.DIRTY_POSITION), op.call(m.use('markDirty'))]),
                self, op.i32load(L.TARGET_LISTENER),
                op.if(VOID, [
                    self, op.get(oldX), op.get(oldY), op.get(1), op.get(2), op.call(m.use('penLine'))
                ])
            ];
        }
    },

    // RenderedTarget.setDirection
    setDirection: {
        params: [I32, F64], results: [],
        make: m => [
            isFiniteNumber(op.get(1)), op.i32eqz, op.if(VOID, op.return),
            self, op.i32load(L.TARGET_SIMPLE), op.i32eqz,
            op.ifUnlikely(VOID, [
                self, op.get(1), op.call(m.js('setDirectionSlow')), op.i32eqz,
                op.if(VOID, op.return)
            ]),
            self, op.i32(0), op.i32store(L.FENCE_READY),
            // MathUtil.wrapClamp(direction, -179, 180)
            self,
            op.get(1), op.get(1), op.f64(-179), op.f64sub, op.f64(360), op.f64div, op.f64floor, op.f64(360), op.f64mul,
            op.f64sub, op.f64store(L.TARGET_DIRECTION),
            self, op.i32(L.DIRTY_DIRECTION), op.call(m.use('markDirty'))
        ]
    },

    // (target) -> address of its costume in memory, see COSTUME_* in layout.js. TARGET_COSTUMES can't be 0.
    costume: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const costume = f.local(I32);
            return [
                self, op.i32load(L.TARGET_COSTUMES), op.i32(L.COSTUMES_FIRST), op.i32add,
                self, op.f64load(L.TARGET_COSTUME), op.i32truncs, op.i32(L.COSTUME_SIZE), op.i32mul, op.i32add,
                op.tee(costume), op.i32load(L.COSTUME_VERSION), op.i32(0), op.i32load(L.SKIN_VERSION), op.i32ne,
                op.ifUnlikely(VOID, [self, op.call(m.js('loadCostume'))]),
                op.get(costume)
            ];
        }
    },

    // Find out where a target certainly doesn't have to be fenced. This does not depend on its direction.
    // (target) -> 1, or 0 if only JavaScript can do it
    fitReach: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const costume = f.local(I32);
            const size = f.local(F64);
            const width = f.local(F64);
            const height = f.local(F64);
            const centerX = f.local(F64);
            const centerY = f.local(F64);
            const half = f.local(F64);
            const outsideX = f.local(F64);
            const outsideY = f.local(F64);
            const reach = f.local(F64);
            const scaled = [op.get(size), op.f64mul, op.f64abs];
            return [
                self, op.i32load(L.TARGET_COSTUMES), op.i32eqz,
                self, op.i32load(L.TARGET_IN_PLACE), op.i32eqz, op.i32or,
                op.if(VOID, [op.i32(0), op.return]),

                // Many projects set the size to Infinity while an empty costume is on, to go anywhere. Those are never
                // fenced either.
                op.i32(0), op.i32load(L.FENCING), op.i32eqz,
                self, op.f64load(L.TARGET_SIZE), op.f32demote, op.f64promote, op.f64abs, op.f64(Infinity), op.f64eq,
                op.i32or,
                op.if(VOID, [
                    self, op.f64(Infinity), op.f64store(L.TARGET_REACH_X),
                    self, op.f64(Infinity), op.f64store(L.TARGET_REACH_Y),
                    op.i32(1), op.return
                ]),

                // Drawable._calculateFenceReach. This doesn't have to be exact, only never too large.
                self, op.call(m.use('costume')), op.set(costume),
                self, op.f64load(L.TARGET_SIZE), op.f64(100), op.f64div, op.set(size),
                op.get(costume), op.f64load(L.COSTUME_WIDTH), scaled, op.f64(2), op.f64div, op.set(width),
                op.get(costume), op.f64load(L.COSTUME_HEIGHT), scaled, op.f64(2), op.f64div, op.set(height),
                op.get(costume), op.f64load(L.COSTUME_X), scaled, op.set(centerX),
                op.get(costume), op.f64load(L.COSTUME_Y), scaled, op.set(centerY),
                op.get(width), op.get(height), op.f64add, op.set(half),
                canBeFenced([op.get(half), op.get(centerX), op.f64add, op.get(centerY), op.f64add]),
                op.i32eqz, op.if(VOID, [op.i32(0), op.return]),

                op.get(centerX), op.get(width), op.f64sub, op.set(outsideX),
                op.get(centerY), op.get(height), op.f64sub, op.set(outsideY),
                op.get(outsideX), op.get(outsideY), op.f64max, op.f64(0), op.f64le,
                op.if(F64, [op.get(outsideX), op.get(outsideY), op.f64max, op.f64neg], [
                    op.get(outsideX), op.f64(0), op.f64max, op.tee(outsideX), op.get(outsideX), op.f64mul,
                    op.get(outsideY), op.f64(0), op.f64max, op.tee(outsideY), op.get(outsideY), op.f64mul,
                    op.f64add, op.f64sqrt, op.f64neg
                ]),
                op.f64(15), op.get(half), op.f64min, op.f64sub,
                op.get(centerX), op.get(centerY), op.f64add, op.f64neg, op.f64max,
                op.f64(1), op.get(half), op.f64(1e-5), op.f64mul, op.f64max, op.f64sub, op.set(reach),
                self, op.i32(0), op.f64load(L.STAGE_RIGHT), op.get(reach), op.f64add, op.f64store(L.TARGET_REACH_X),
                self, op.i32(0), op.f64load(L.STAGE_TOP), op.get(reach), op.f64add, op.f64store(L.TARGET_REACH_Y),
                op.i32(1)
            ];
        }
    },

    // Calculate everything that fencing a target needs from its size, costume, and direction, like Drawable does.
    // (target) -> 1, or 0 if only JavaScript can do it
    fitShape: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const costume = f.local(I32);
            const style = f.local(I32);
            const direction = f.local(F64);
            const scaleX = f.local(F64);
            const scaleY = f.local(F64);
            const width = f.local(F64);
            const height = f.local(F64);
            const centerX = f.local(F64);
            const centerY = f.local(F64);
            const cos = f.local(F64);
            const sin = f.local(F64);
            const f32 = [op.f32demote, op.f64promote];
            const halfOf = (size, part) => [
                op.f64(0.5), op.get(size), op.get(part), op.f64mul, f32, op.f64mul, op.f64abs
            ];
            return [
                self, op.i32load(L.TARGET_COSTUMES), op.i32eqz,
                self, op.i32load(L.TARGET_IN_PLACE), op.i32eqz, op.i32or,
                op.if(VOID, [op.i32(0), op.return]),

                // RenderedTarget._getRenderedDirectionAndScale
                self, op.i32load(L.TARGET_ROTATION_STYLE), op.set(style),
                self, op.f64load(L.TARGET_SIZE), op.tee(scaleX), op.set(scaleY),
                self, op.f64load(L.TARGET_DIRECTION), op.set(direction),
                op.get(style),
                op.if(VOID, [
                    op.get(style), op.i32(L.ROTATION_LEFT_RIGHT), op.i32eq,
                    op.get(direction), op.f64(0), op.f64lt, op.i32and,
                    op.if(VOID, [op.get(scaleX), op.f64neg, op.set(scaleX)]),
                    op.f64(90), op.set(direction)
                ]),

                // Drawable._updateSkinScale
                op.get(scaleX), f32, op.set(scaleX),
                op.get(scaleY), f32, op.set(scaleY),
                self, op.call(m.use('costume')), op.tee(costume),
                op.f64load(L.COSTUME_WIDTH), op.get(scaleX), op.f64mul, op.f64(100), op.f64div, f32, op.set(width),
                op.get(costume), op.f64load(L.COSTUME_HEIGHT), op.get(scaleY), op.f64mul, op.f64(100), op.f64div, f32,
                op.set(height),
                op.get(costume), op.f64load(L.COSTUME_X), op.get(scaleX), op.f64mul, op.f64(100), op.f64div, f32,
                op.set(centerX),
                op.get(costume), op.f64load(L.COSTUME_Y), op.get(scaleY), op.f64mul, op.f64(100), op.f64div, op.f64neg,
                f32, op.set(centerY),
                canBeFenced([
                    op.get(width), op.f64abs, op.get(height), op.f64abs, op.f64add,
                    op.get(centerX), op.f64abs, op.f64add, op.get(centerY), op.f64abs, op.f64add
                ]),
                op.i32eqz, op.if(VOID, [op.i32(0), op.return]),

                // Drawable._calculateTransform and getFenceShape
                self, op.f64load(L.TARGET_ROTATED), op.get(direction), op.f64ne,
                op.if(VOID, [self, op.get(direction), op.call(m.js('rotated'))]),
                self, op.f32load(L.ROTATION_COS), op.f64promote, op.set(cos),
                self, op.f32load(L.ROTATION_SIN), op.f64promote, op.set(sin),
                self, halfOf(width, cos), halfOf(height, sin), op.f64add, op.f64store(L.FENCE_WIDTH),
                self, halfOf(width, sin), halfOf(height, cos), op.f64add, op.f64store(L.FENCE_HEIGHT),
                self, op.get(cos), op.get(centerX), op.f64mul, op.get(sin), op.f64neg, op.get(centerY), op.f64mul,
                op.f64add, op.f64store(L.FENCE_X),
                self, op.get(sin), op.get(centerX), op.f64mul, op.get(cos), op.get(centerY), op.f64mul,
                op.f64add, op.f64store(L.FENCE_Y),
                self, op.i32(1), op.i32store(L.FENCE_READY),
                op.i32(1)
            ];
        }
    },

    // (target) -> whether it is touching the edge, like RenderedTarget.isTouchingEdge
    touchingEdge: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const hull = f.local(I32);
            const end = f.local(I32);
            const costume = f.local(I32);
            const style = f.local(I32);
            const scaleX = f.local(F64);
            const scaleY = f.local(F64);
            const cos = f.local(F64);
            const sin = f.local(F64);
            const centerX = f.local(F64);
            const centerY = f.local(F64);
            const x = f.local(F64);
            const y = f.local(F64);
            const pointX = f.local(F64);
            const pointY = f.local(F64);
            // How far away something is from the middle of the stage at most
            const farX = f.local(F64);
            const farY = f.local(F64);
            const outside = f.local(F64);
            const margin = f.local(F64);
            const next = new Label();
            const slow = new Label();
            const inCostume = (property, scale) => [op.get(costume), op.f64load(property), op.get(scale), op.f64mul];
            return [
                op.block(slow, VOID,
                    self, op.i32load(L.TARGET_HULL), op.tee(hull), op.i32eqz, op.brIf(slow),

                    // RenderedTarget._getRenderedDirectionAndScale
                    self, op.i32load(L.TARGET_ROTATION_STYLE), op.set(style),
                    self, op.f64load(L.TARGET_SIZE), op.f64(100), op.f64div, op.tee(scaleX), op.set(scaleY),
                    op.get(style),
                    op.if(VOID, [
                        op.get(style), op.i32(L.ROTATION_LEFT_RIGHT), op.i32eq,
                        self, op.f64load(L.TARGET_DIRECTION), op.f64(0), op.f64lt, op.i32and,
                        op.if(VOID, [op.get(scaleX), op.f64neg, op.set(scaleX)]),
                        op.f64(-1), op.set(cos)
                    ], [
                        self, op.f64load(L.TARGET_TURNED), self, op.f64load(L.TARGET_DIRECTION), op.f64ne,
                        op.if(VOID, [self, op.call(m.use('turn'))]),
                        // Drawables turn by 270 - direction, and "move steps" uses 90 - direction.
                        self, op.f64load(L.TARGET_COS), op.f64neg, op.set(cos),
                        self, op.f64load(L.TARGET_SIN), op.f64neg, op.set(sin)
                    ]),

                    // Drawable._updateSkinScale
                    self, op.call(m.use('costume')), op.set(costume),
                    inCostume(L.COSTUME_X, scaleX), op.set(centerX),
                    inCostume(L.COSTUME_Y, scaleY), op.f64neg, op.set(centerY),
                    inCostume(L.COSTUME_WIDTH, scaleX), op.set(scaleX),
                    inCostume(L.COSTUME_HEIGHT, scaleY), op.set(scaleY),
                    drawnPosition(m, L.TARGET_X), op.set(x),
                    drawnPosition(m, L.TARGET_Y), op.set(y),

                    op.get(hull), op.get(hull), op.i32load(), op.i32(4), op.i32shl, op.i32add, op.set(end),
                    op.loop(next, VOID,
                        op.get(hull), op.f64load(16), op.get(scaleX), op.f64mul, op.get(centerX), op.f64add, op.set(pointX),
                        op.get(hull), op.f64load(24), op.get(scaleY), op.f64mul, op.get(centerY), op.f64add, op.set(pointY),
                        op.get(pointX), op.get(cos), op.f64mul, op.get(pointY), op.get(sin), op.f64mul, op.f64sub,
                        op.get(x), op.f64add, op.f64abs, op.get(farX), op.f64max, op.set(farX),
                        op.get(pointX), op.get(sin), op.f64mul, op.get(pointY), op.get(cos), op.f64mul, op.f64add,
                        op.get(y), op.f64add, op.f64abs, op.get(farY), op.f64max, op.set(farY),
                        op.get(hull), op.i32(16), op.i32add, op.tee(hull), op.get(end), op.i32ltu, op.brIf(next)
                    ),

                    op.get(farX), op.i32(0), op.f64load(L.STAGE_RIGHT), op.f64sub,
                    op.get(farY), op.i32(0), op.f64load(L.STAGE_TOP), op.f64sub, op.f64max, op.set(outside),
                    // Drawables have 32 bit floats, so JavaScript has to decide if it is close.
                    op.get(scaleX), op.f64abs, op.get(scaleY), op.f64abs, op.f64add, op.get(centerX), op.f64abs, op.f64add,
                    op.get(centerY), op.f64abs, op.f64add, op.get(x), op.f64abs, op.f64add, op.get(y), op.f64abs, op.f64add,
                    op.f64(1e-5), op.f64mul, op.f64(0.01), op.f64add, op.set(margin),
                    // This also is false if something is NaN.
                    op.get(outside), op.f64abs, op.get(margin), op.f64gt, op.get(margin), op.f64(1), op.f64lt, op.i32and,
                    op.if(VOID, [op.get(outside), op.f64(0), op.f64gt, op.return])
                ),
                self, op.call(m.js('touchingEdgeSlow'))
            ];
        }
    },

    // RenderedTarget.setSize
    setSize: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const costume = f.local(I32);
            const min = f.local(F64);
            const max = f.local(F64);
            const scale = f.local(F64);
            const width = [op.get(costume), op.f64load(L.COSTUME_WIDTH)];
            const height = [op.get(costume), op.f64load(L.COSTUME_HEIGHT)];
            return [
                needsJSForCostumes,
                op.ifUnlikely(VOID, [
                    self, op.get(1), op.call(m.js('setSizeSlow')), op.i32eqz, op.if(VOID, op.return)
                ]),
                op.f64(Infinity), op.set(max),
                op.get(1), op.f64(100), op.f64div, op.set(scale),
                op.i32(0), op.i32load(L.FENCING),
                op.if(VOID, [
                    self, op.call(m.use('costume')), op.set(costume),
                    // Most sizes are far away from the limits. Finding that out doesn't need the slow divisions.
                    op.get(scale), op.f64(1), op.f64ge,
                    op.get(scale), width, op.f64mul, op.f64(5.01), op.f64ge,
                    op.get(scale), height, op.f64mul, op.f64(5.01), op.f64ge, op.i32and, op.i32or,
                    op.get(scale), width, op.f64mul, op.f64(1.01), op.f64mul,
                    op.i32(0), op.f64load(L.MAX_WIDTH), op.f64le, op.i32and,
                    op.get(scale), height, op.f64mul, op.f64(1.01), op.f64mul,
                    op.i32(0), op.f64load(L.MAX_HEIGHT), op.f64le, op.i32and,
                    op.if(VOID, [], [
                        op.f64(5), width, op.f64div, op.f64(5), height, op.f64div, op.f64max, op.f64(1), op.f64min,
                        op.set(min),
                        op.i32(0), op.f64load(L.MAX_WIDTH), width, op.f64div,
                        op.i32(0), op.f64load(L.MAX_HEIGHT), height, op.f64div, op.f64min, op.set(max)
                    ])
                ]),
                self,
                op.get(scale), op.get(min), op.f64max, op.get(max), op.f64min,
                op.f64(100), op.f64mul, op.tee(max), op.f64store(L.TARGET_SIZE),
                // Everything else is about how large the target is now.
                forgetShape,
                self, op.i32(L.DIRTY_DIRECTION), op.call(m.use('markDirty'))
            ];
        }
    },

    // RenderedTarget.setCostume
    setCostume: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const count = f.local(F64);
            const whole = f.local(I32);
            const skinOf = index => [
                self, op.i32load(L.TARGET_COSTUMES), index, op.i32truncs, op.i32(L.COSTUME_SIZE), op.i32mul, op.i32add,
                op.i32load(L.COSTUMES_FIRST + L.COSTUME_SKIN)
            ];
            return [
                needsJSForCostumes,
                op.ifUnlikely(VOID, [
                    self, op.get(1), op.call(m.js('setCostumeSlow')), op.i32eqz, op.if(VOID, op.return)
                ]),
                // Usually this is the index of a costume.
                op.get(1), op.i32truncs, op.tee(whole), op.f64converts, op.get(1), op.f64eq,
                op.get(whole), self, op.i32load(L.TARGET_COSTUMES), op.i32load(L.COSTUMES_COUNT), op.i32ltu, op.i32and,
                // Changes -0 to 0
                op.ifLikely(VOID, [op.get(whole), op.f64converts, op.set(1)], [
                    isFiniteNumber(op.get(1)),
                    op.if(F64, [op.get(1), op.call(m.use('round'))], op.f64(0)), op.set(1),
                    self, op.i32load(L.TARGET_COSTUMES), op.i32load(L.COSTUMES_COUNT), op.f64converts, op.set(count),
                    // MathUtil.wrapClamp(index, 0, count - 1). Adding 0 changes -0 to 0.
                    op.get(1), op.get(1), op.get(count), op.f64div, op.f64floor, op.get(count), op.f64mul, op.f64sub,
                    op.f64(0), op.f64add, op.set(1)
                ]),
                op.get(1), self, op.f64load(L.TARGET_COSTUME), op.f64ne,
                op.if(VOID, [
                    self, op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_COSTUME), op.i32and,
                    op.if(VOID, [
                        skinOf([self, op.f64load(L.TARGET_COSTUME)]), skinOf(op.get(1)), op.i32ne,
                        op.if(VOID, [self, op.i32(L.DIRTY_SHAPE), op.call(m.use('markDirty'))])
                    ]),
                    self, op.get(1), op.f64store(L.TARGET_COSTUME), forgetShape
                ]),
                self, op.i32(L.DIRTY_COSTUME), op.call(m.use('markDirty'))
            ];
        }
    },

    // (target, number starting from 1): Scratch3LooksBlocks._setCostume
    setCostumeNumber: {
        params: [I32, F64], results: [],
        make: m => [
            needsJSForCostumes,
            op.ifUnlikely(VOID, [
                self, op.get(1), op.call(m.js('setCostumeNumberSlow')), op.i32eqz, op.if(VOID, op.return)
            ]),
            self, op.get(1), op.f64(1), op.f64sub, op.call(m.use('setCostume'))
        ]
    },

    // (target, something that is not a number): Scratch3LooksBlocks._setCostume
    setCostumeByName: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const handle = f.local(I32);
            const chars = f.local(I32);
            const length = f.local(I32);
            const last = f.local(I32);
            const hash = f.local(I64);
            const entry = f.local(I32);
            const next = new Label();
            // The factor is 2^64 divided by the golden ratio
            const addToHash = part => [
                op.get(hash), part, op.i64xor, op.i64(-7046029254386353131n), op.i64mul, op.set(hash)
            ];
            const lookUp = [
                op.get(entry), op.i32load(), op.get(handle), op.call(m.use('isSameName')),
                op.if(VOID, [
                    self, op.get(entry), op.f64load(8), op.call(m.use('setCostume')), op.return
                ])
            ];
            return [
                isString(op.get(1)),
                self, op.i32load(L.TARGET_COSTUMES), op.i32(0), op.i32ne, op.i32and,
                op.if(VOID, [
                    lowWord(op.get(1)), op.tee(handle), op.call(m.use('chars')), op.set(chars),
                    stringEntry(op.get(handle)), op.i32load(L.STRING_LENGTH), op.tee(length), op.i64extendu, op.set(hash),
                    op.get(chars), op.get(length), op.i32(1), op.i32shl, op.i32add, op.i32(8), op.i32sub, op.set(last),
                    // Four characters at once. The last ones can overlap with the ones before them.
                    op.get(length), op.i32(4), op.i32geu,
                    op.if(VOID, [
                        op.loop(next, VOID,
                            op.get(chars), op.get(last), op.i32ltu,
                            op.if(VOID, [
                                addToHash([op.get(chars), op.i64load()]),
                                op.get(chars), op.i32(8), op.i32add, op.set(chars),
                                op.br(next)
                            ])
                        ),
                        addToHash([op.get(last), op.i64load()])
                    ], [
                        op.loop(next, VOID,
                            op.get(length),
                            op.if(VOID, [
                                addToHash([op.get(chars), op.i32load16u(), op.i64extendu]),
                                op.get(chars), op.i32(2), op.i32add, op.set(chars),
                                op.get(length), op.i32(1), op.i32sub, op.set(length),
                                op.br(next)
                            ])
                        )
                    ]),
                    self, op.i32load(L.TARGET_COSTUMES), op.i32load(L.COSTUMES_NAMES),
                    // The upper bits depend on all characters.
                    op.get(hash), op.i64(48n), op.i64shru, op.i32wrap,
                    self, op.i32load(L.TARGET_COSTUMES), op.i32load(L.COSTUMES_NAMES_MASK), op.i32and,
                    op.i32(L.COSTUME_NAME_SIZE), op.i32mul, op.i32add, op.set(entry),

                    // Each name has two places. Sprites often switch between two costumes again and again.
                    op.get(entry), op.i32load(),
                    op.if(VOID, [
                        lookUp,
                        op.get(entry), op.i32(L.COSTUME_NAME_SIZE), op.i32add, op.tee(entry), op.i32load(),
                        op.if(VOID, lookUp)
                    ])
                ]),
                storeArg(0, op.get(1)),
                self, op.get(entry), op.call(m.js('costumeByName')),
                op.if(VOID, [self, op.i32(0), op.f64load(L.RESULT), op.call(m.use('setCostume'))])
            ];
        }
    },

    // (target) -> name of its costume, as f64
    costumeName: {
        params: [I32], results: [F64],
        make: (m, f) => {
            const name = f.local(I32);
            return [
                self, op.i32load(L.TARGET_COSTUMES),
                op.if(VOID, [
                    self, op.i32load(L.TARGET_COSTUMES),
                    self, op.f64load(L.TARGET_COSTUME), op.i32truncs, op.i32(L.COSTUME_SIZE), op.i32mul, op.i32add,
                    op.i32load(L.COSTUMES_FIRST + L.COSTUME_NAME), op.tee(name),
                    op.if(VOID, [boxString(op.get(name)), op.return])
                ]),
                self, op.call(m.js('loadCostumeName')),
                op.i32(0), op.f64load(L.RESULT)
            ];
        }
    },

    // (target, 0 or 1): RenderedTarget.setVisible and Scratch3LooksBlocks._renderBubble
    setVisible: {
        params: [I32, I32], results: [],
        make: m => [
            self, op.i32load(L.TARGET_SIMPLE), self, op.i32load(L.TARGET_IS_SILENT), op.i32and, op.i32eqz,
            op.ifUnlikely(VOID, [
                self, op.get(1), op.call(m.js('setVisibleSlow')), op.i32eqz, op.if(VOID, op.return)
            ]),
            self, op.i32load(L.TARGET_VISIBLE), op.get(1), op.i32ne,
            op.if(VOID, [
                self, op.get(1), op.i32store(L.TARGET_VISIBLE),
                self,
                op.i32(L.DIRTY_VISIBLE | L.DIRTY_SHAPE), op.i32(L.DIRTY_VISIBLE),
                self, op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_VISIBLE), op.i32and, op.select,
                op.call(m.use('markDirty'))
            ], [
                self, op.i32(L.DIRTY_VISIBLE), op.call(m.use('markDirty'))
            ]),
            // markDirty only does this if it's the first change.
            op.get(1), op.if(VOID, requestRedraw)
        ]
    },

    // (target, index in EFFECTS, value): clampEffect in the looks blocks and RenderedTarget.setEffect
    setEffect: {
        params: [I32, I32, F64], results: [],
        make: m => [
            self, op.i32load(L.TARGET_SIMPLE), op.i32eqz,
            op.ifUnlikely(VOID, [
                self, op.get(1), op.get(2), op.call(m.js('setEffectSlow')), op.i32eqz, op.if(VOID, op.return)
            ]),
            op.get(1), op.i32(EFFECTS.indexOf('ghost')), op.i32eq,
            op.if(VOID, [op.get(2), op.f64(0), op.f64max, op.f64(100), op.f64min, op.set(2)]),
            op.get(1), op.i32(EFFECTS.indexOf('brightness')), op.i32eq,
            op.if(VOID, [op.get(2), op.f64(-100), op.f64max, op.f64(100), op.f64min, op.set(2)]),
            self, op.get(1), op.i32(3), op.i32shl, op.i32add, op.get(2), op.f64store(L.TARGET_EFFECTS),
            self, op.i32load(L.TARGET_CAN_STAMP),
            op.if(VOID, [self, op.get(1), op.get(2), op.call(m.use('setStampEffect'))]),
            self, op.i32(L.DIRTY_EFFECT), op.get(1), op.i32shl, op.call(m.use('markDirty'))
        ]
    },

    // RenderedTarget.clearEffects
    clearEffects: {
        params: [I32], results: [],
        make: m => [
            self, op.i32load(L.TARGET_SIMPLE), op.i32eqz,
            op.ifUnlikely(VOID, [self, op.call(m.js('clearEffectsSlow')), op.i32eqz, op.if(VOID, op.return)]),
            EFFECTS.map((_, i) => [self, op.f64(0), op.f64store(L.TARGET_EFFECTS + (i * 8))]),
            self, op.i32load(L.TARGET_CAN_STAMP),
            op.if(VOID, [
                self, op.i32(0), op.i32store(L.TARGET_STAMP_EFFECTS),
                // Same as setStampEffect with 0
                [0, 0, 1, 1, -0, 0, 1].map((uniform, i) => [
                    self, op.f64(uniform), op.f32demote, op.f32store(L.TARGET_STAMP_EFFECTS + 4 + (i * 4))
                ])
            ]),
            self, op.i32(L.DIRTY_CLEARED | (((1 << EFFECTS.length) - 1) * L.DIRTY_EFFECT)), op.call(m.use('markDirty'))
        ]
    },

    // (target, index in EFFECTS) -> value
    getEffect: {
        params: [I32, I32], results: [F64],
        make: m => [
            self, op.i32load(L.TARGET_DIRTY), op.i32(L.DIRTY_EFFECT), op.get(1), op.i32shl, op.i32and,
            op.if(F64,
                [self, op.get(1), op.i32(3), op.i32shl, op.i32add, op.f64load(L.TARGET_EFFECTS)],
                [self, op.get(1), op.call(m.js('getEffect'))]
            )
        ]
    },

    // (target): make TARGET_COS and TARGET_SIN right for its direction
    turn: {
        params: [I32], results: [],
        make: (m, f) => {
            const direction = f.local(F64);
            const bits = f.local(I64);
            const turn = f.local(I32);
            return [
                self, op.f64load(L.TARGET_DIRECTION), op.tee(direction), op.i64reinterpret, op.tee(bits), op.i32wrap,
                op.get(bits), op.i64(32n), op.i64shru, op.i32wrap, op.i32xor,
                hashToIndex([], L.TURNS_COUNT), op.i32(5), op.i32shl, op.i32(L.TURNS), op.i32add, op.set(turn),
                op.get(turn), op.f64load(), op.get(direction), op.f64ne,
                op.ifUnlikely(VOID, [op.get(turn), op.get(direction), op.call(m.js('calculateTurn'))]),
                self, op.get(direction), op.f64store(L.TARGET_TURNED),
                self, op.get(turn), op.f64load(8), op.f64store(L.TARGET_COS),
                self, op.get(turn), op.f64load(16), op.f64store(L.TARGET_SIN)
            ];
        }
    },

    // Scratch3MotionBlocks._moveSteps
    moveSteps: {
        params: [I32, F64], results: [],
        make: m => [
            self, op.i32load(L.TARGET_SIMPLE), op.i32eqz,
            op.ifUnlikely(VOID, [
                self, op.get(1), op.call(m.js('moveStepsSlow')), op.i32eqz, op.if(VOID, op.return)
            ]),
            self, op.f64load(L.TARGET_TURNED), self, op.f64load(L.TARGET_DIRECTION), op.f64ne,
            op.ifUnlikely(VOID, [self, op.call(m.use('turn'))]),
            self,
            self, op.f64load(L.TARGET_X), op.get(1), self, op.f64load(L.TARGET_COS), op.f64mul, op.f64add,
            self, op.f64load(L.TARGET_Y), op.get(1), self, op.f64load(L.TARGET_SIN), op.f64mul, op.f64add,
            op.call(m.use('setXY'))
        ]
    },

    // limitPrecision in blocks.js
    limitPrecision: {
        params: [F64], results: [F64],
        make: (m, f) => {
            const rounded = f.local(F64);
            return [
                // Only matters for numbers that are nearly whole, so it doesn't have to round 0.5 like Math.round
                op.get(0), op.f64nearest, op.tee(rounded),
                op.get(0),
                op.get(0), op.get(rounded), op.f64sub, op.f64abs, op.f64(1e-9), op.f64lt,
                op.select
            ];
        }
    }
};

/** Properties of another target for each kind of "x position of sprite" */
const OTHER_TARGET = {
    [InputOpcode.SENSING_OF_POS_X]: L.TARGET_X,
    [InputOpcode.SENSING_OF_POS_Y]: L.TARGET_Y,
    [InputOpcode.SENSING_OF_DIRECTION]: L.TARGET_DIRECTION,
    [InputOpcode.SENSING_OF_SIZE]: L.TARGET_SIZE,
    [InputOpcode.SENSING_OF_COSTUME_NUMBER]: L.TARGET_COSTUME
};

/** @param {number} offset */
const property = offset => [self, op.f64load(offset)];

/**
 * Blocks that report something.
 * @type {Record<string, (func: any, input: any) => any>} Makes code that leaves f64. null if JavaScript has to do it.
 */
const inputs = {
    [InputOpcode.MOTION_X_GET]: func => func.position(L.TARGET_X, () => [
        property(L.TARGET_X), op.call(func.generator.use('limitPrecision'))
    ]),
    [InputOpcode.MOTION_Y_GET]: func => func.position(L.TARGET_Y, () => [
        property(L.TARGET_Y), op.call(func.generator.use('limitPrecision'))
    ]),
    [InputOpcode.MOTION_DIRECTION_GET]: () => property(L.TARGET_DIRECTION),
    [InputOpcode.LOOKS_SIZE_GET]: ({generator}) => [property(L.TARGET_SIZE), op.call(generator.use('round'))],
    [InputOpcode.LOOKS_COSTUME_NUMBER]: () => [property(L.TARGET_COSTUME), op.f64(1), op.f64add],
    [InputOpcode.LOOKS_COSTUME_NAME]: ({generator}) => [self, op.call(generator.use('costumeName'))]
};

// See getTargetXY() in scratch3_motion
for (const [opcode, size] of [
    [InputOpcode.MOTION_RANDOM_X, L.STAGE_WIDTH],
    [InputOpcode.MOTION_RANDOM_Y, L.STAGE_HEIGHT]
]) {
    inputs[opcode] = ({generator}) => [
        op.i32(0), op.f64load(size), op.call(generator.use('random')), op.f64(0.5), op.f64sub, op.f64mul,
        op.call(generator.use('round'))
    ];
}

inputs[InputOpcode.MOTION_DIRECTION_TO] = (func, {inputs: {x, y}}) => [
    op.f64(90),
    func.number(y), property(L.TARGET_Y), op.f64sub, func.number(x), property(L.TARGET_X), op.f64sub,
    op.call(func.generator.js('atan2')), op.f64(180), op.f64mul, op.f64(Math.PI), op.f64div, op.f64sub
];

/**
 * @param {any} generator
 * @param {number} address of a sprite's original target
 * @returns {any} code that leaves whether the sprite still has the name that it has now
 */
const spriteExists = ({store}, address) => {
    const version = address + L.TARGET_NAME_VERSION;
    return [op.i32(0), op.i32load(version), op.i32(store.I32[version >>> 2]), op.i32eq];
};

inputs[InputOpcode.SENSING_SPRITE_EXISTS] = ({generator}, {inputs: {object}}) => {
    const address = generator.addressOfTarget(`${object.inputs.value}`);
    return address === 0 ? null : spriteExists(generator, address);
};

inputs[InputOpcode.SENSING_DISTANCE] = (func, {inputs: {target}}) => {
    const {generator} = func;
    if (generator.target.isStage) return op.f64(10000);
    if (target.opcode !== InputOpcode.CONSTANT) return null;
    const name = `${target.inputs.value}`;
    let address = 0;
    if (name === '_mouse_') {
        generator.store.usesMouse = true;
    } else {
        address = generator.addressOfTarget(name);
        // The blocks for the stage and for sprites that don't exist are never run often.
        if (address === 0 || name === '_stage_') return null;
    }
    const distance = [[L.MOUSE_X, L.TARGET_X], [L.MOUSE_Y, L.TARGET_Y]].map(([mouse, coordinate]) => {
        const difference = func.temporary(F64);
        return [
            property(coordinate),
            address === 0 ? [op.i32(0), op.f64load(mouse)] : [op.i32(address), op.f64load(coordinate)],
            op.f64sub, op.tee(difference), op.get(difference), op.f64mul
        ];
    });
    const code = [distance, op.f64add, op.f64sqrt];
    return address === 0 ? code : [spriteExists(generator, address), op.if(F64, code, op.f64(10000))];
};

for (const opcode of Object.keys(OTHER_TARGET)) {
    inputs[opcode] = ({generator}, input) => {
        const {object} = input.inputs;
        if (object.opcode !== InputOpcode.CONSTANT) return null;
        const address = generator.addressOfTarget(`${object.inputs.value}`);
        if (address === 0) return null;
        return [
            op.i32(address), op.f64load(OTHER_TARGET[opcode]),
            opcode === InputOpcode.SENSING_OF_COSTUME_NUMBER ? [op.f64(1), op.f64add] : []
        ];
    };
}

/**
 * Commands.
 * @type {Record<string, (func: any, block: any) => any>} Makes code. null if JavaScript has to do it.
 */
const stacked = {
    ...pen.stacked,

    [StackOpcode.MOTION_XY_SET]: (func, {inputs: {x, y}}) => [
        self, func.operands([[x, 'n'], [y, 'n']]), op.call(func.generator.use('setXY'))
    ],
    [StackOpcode.MOTION_X_SET]: (func, {inputs: {x}}) => [
        self, func.number(x), property(L.TARGET_Y), op.call(func.generator.use('setXY'))
    ],
    [StackOpcode.MOTION_Y_SET]: (func, {inputs: {y}}) => {
        const value = func.temporary(F64);
        return [
            func.number(y), op.set(value),
            self, property(L.TARGET_X), op.get(value), op.call(func.generator.use('setXY'))
        ];
    },
    [StackOpcode.MOTION_X_CHANGE]: (func, {inputs: {dx}}) => [
        self, func.number(dx), property(L.TARGET_X), op.f64add, property(L.TARGET_Y),
        op.call(func.generator.use('setXY'))
    ],
    [StackOpcode.MOTION_Y_CHANGE]: (func, {inputs: {dy}}) => {
        const value = func.temporary(F64);
        return [
            func.number(dy), op.set(value),
            self, property(L.TARGET_X), property(L.TARGET_Y), op.get(value), op.f64add,
            op.call(func.generator.use('setXY'))
        ];
    },
    [StackOpcode.MOTION_STEP]: (func, {inputs: {steps}}) => [
        self, func.number(steps), op.call(func.generator.use('moveSteps'))
    ],
    [StackOpcode.MOTION_DIRECTION_SET]: (func, {inputs: {direction}}) => [
        self, func.number(direction), op.call(func.generator.use('setDirection'))
    ],

    [StackOpcode.LOOKS_SIZE_SET]: (func, {inputs: {size}}) => [
        self, func.number(size), op.call(func.generator.use('setSize'))
    ],
    [StackOpcode.LOOKS_SIZE_CHANGE]: (func, {inputs: {size}}) => [
        self, func.number(size), property(L.TARGET_SIZE), op.f64add, op.call(func.generator.use('setSize'))
    ],
    [StackOpcode.LOOKS_COSTUME_NEXT]: ({generator}) => [
        self, property(L.TARGET_COSTUME), op.f64(1), op.f64add, op.call(generator.use('setCostume'))
    ],
    [StackOpcode.LOOKS_COSTUME_SET]: (func, {inputs: {costume}}) => {
        const {generator} = func;
        const set = op.call(generator.use('setCostumeNumber'));
        if (func.kind(costume) === 'n') return [self, func.number(costume), set];
        const value = func.temporary(F64);
        return [
            func.value(costume), op.set(value),
            op.get(value), op.get(value), op.f64eq,
            op.if(VOID,
                [self, op.get(value), set],
                [self, op.get(value), op.call(generator.use('setCostumeByName'))]
            )
        ];
    },
    [StackOpcode.LOOKS_SHOW]: ({generator}) => [self, op.i32(1), op.call(generator.use('setVisible'))],
    [StackOpcode.LOOKS_HIDE]: ({generator}) => [self, op.i32(0), op.call(generator.use('setVisible'))],
    [StackOpcode.LOOKS_EFFECT_CLEAR]: ({generator}) => [self, op.call(generator.use('clearEffects'))],
    [StackOpcode.LOOKS_EFFECT_SET]: (func, {inputs: {effect, value}}) => {
        const index = EFFECTS.indexOf(effect);
        if (index === -1) return null;
        return [
            self, op.i32(index), func.number(value), op.call(func.generator.use('setEffect'))
        ];
    },
    [StackOpcode.LOOKS_EFFECT_CHANGE]: (func, {inputs: {effect, value}}) => {
        const index = EFFECTS.indexOf(effect);
        if (index === -1) return null;
        const old = [self, op.i32(index), op.call(func.generator.use('getEffect'))];
        return [
            self, op.i32(index), func.number(value), old, op.f64add,
            op.call(func.generator.use('setEffect'))
        ];
    }
};

/** These do nothing in the stage */
const NOT_STAGE = [
    StackOpcode.MOTION_XY_SET,
    StackOpcode.MOTION_X_SET,
    StackOpcode.MOTION_Y_SET,
    StackOpcode.MOTION_X_CHANGE,
    StackOpcode.MOTION_Y_CHANGE,
    StackOpcode.MOTION_STEP,
    StackOpcode.MOTION_DIRECTION_SET
];

/**
 * @param {any} func FunctionGenerator
 * @param {any} input
 * @returns {any} code that leaves f64, or null if this input has to be done by JavaScript
 */
const compileInput = (func, input) => {
    const compile = inputs[input.opcode];
    return compile ? compile(func, input) : null;
};

/**
 * @param {any} func FunctionGenerator
 * @param {any} block
 * @returns {any} code, or null if this block has to be done by JavaScript
 */
const compileStacked = (func, block) => {
    const compile = stacked[block.opcode];
    if (!compile || (func.generator.target.isStage && NOT_STAGE.includes(block.opcode))) return null;
    return compile(func, block);
};

module.exports = {
    functions,
    compileInput,
    compileStacked
};
