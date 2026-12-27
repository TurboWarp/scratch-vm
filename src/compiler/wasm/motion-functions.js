// @ts-check

const {StackOpcode, InputOpcode} = require('../enums');
const {I32, F64, VOID, op} = require('./encoder');
const {storeArg} = require('./functions');
const {PEN_PARAMS} = require('./motion');
const L = require('./layout');

/**
 * @fileoverview The WebAssembly half of moving sprites and drawing with the pen, see motion.js for how it works.
 *
 * The first parameter of all functions that have to do with a target is its address.
 */

const self = op.get(0);

/** @param {number} bits */
const addPending = bits => [
    op.i32(0), op.i32(0), op.i32load(L.PENDING), op.i32(bits), op.i32or, op.i32store(L.PENDING)
];

const requestRedraw = [op.i32(0), op.i32(1), op.i32store(L.REDRAW)];

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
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
            const drawn = property => [
                op.i32(0), op.i32load(L.HIGH_QUALITY),
                op.if(F64, [self, op.f64load(property)], [self, op.f64load(property), op.call(m.use('round'))]),
                op.f32demote, op.f64promote, op.set(position)
            ];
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

            return [
                op.get(1), op.f64abs, self, op.f64load(L.TARGET_REACH_X), op.f64le,
                op.get(2), op.f64abs, self, op.f64load(L.TARGET_REACH_Y), op.f64le,
                op.i32and, op.i32eqz,
                op.ifUnlikely(VOID, [
                    // Positions that are NaN can't be fenced here
                    self, op.i32load(L.FENCE_READY),
                    op.get(1), op.get(1), op.f64eq, op.i32and, op.get(2), op.get(2), op.f64eq, op.i32and,
                    op.if(I32, op.i32(2), [self, op.get(1), op.get(2), op.call(m.js('setXYSlow'))]),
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
            op.get(1), op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz, op.if(VOID, op.return),
            self, op.f64load(L.TARGET_REACH_X), op.f64(-Infinity), op.f64eq,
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

    // Scratch3MotionBlocks._moveSteps
    moveSteps: {
        params: [I32, F64], results: [],
        make: m => [
            self, op.f64load(L.TARGET_TURNED), self, op.f64load(L.TARGET_DIRECTION), op.f64ne,
            op.if(VOID, [self, op.call(m.js('turned'))]),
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
                op.get(0), op.call(m.use('round')), op.tee(rounded),
                op.get(0),
                op.get(0), op.get(rounded), op.f64sub, op.f64abs, op.f64(1e-9), op.f64lt,
                op.select
            ];
        }
    },

    // (target, x0, y0, x1, y1): PenSkin.drawLine
    penLine: {
        params: [I32, F64, F64, F64, F64], results: [],
        make: (m, f) => {
            const at = f.local(I32);
            const diameter = f.local(F64);
            const offset = f.local(F64);
            const quality = f.local(F64);
            const alpha = f.local(F64);
            const differenceX = f.local(F64);
            const differenceY = f.local(F64);
            const transformed = i => [
                op.get(i), op.get(offset), op.f64add, op.get(quality), op.f64mul, op.set(i)
            ];
            const premultiplied = i => [
                op.get(at), self, op.f64load(L.PEN_COLOR4F + (i * 8)), op.get(alpha), op.f64mul,
                op.f32demote, op.f32store(i * 4)
            ];
            return [
                op.i32(0), op.i32load(L.PEN_NEXT), op.tee(at),
                op.i32(0), op.i32load(L.PEN_LIMIT), op.i32eq,
                op.ifUnlikely(VOID, [op.call(m.js('flushMotion')), op.i32(0), op.i32load(L.PEN_NEXT), op.set(at)]),
                addPending(L.PENDING_CHANGES),
                requestRedraw,

                // The renderer replaces 0 and NaN with 1
                self, op.f64load(L.PEN_DIAMETER), op.tee(diameter), op.f64abs, op.f64(0), op.f64gt, op.i32eqz,
                op.if(VOID, [op.f64(1), op.set(diameter)]),
                op.f64(0.5), op.f64(0),
                op.get(diameter), op.f64(1), op.f64eq, op.get(diameter), op.f64(3), op.f64eq, op.i32or,
                op.select, op.set(offset),
                op.i32(0), op.f64load(L.PEN_QUALITY), op.set(quality),
                transformed(1), transformed(2), transformed(3), transformed(4),
                op.get(3), op.get(1), op.f64sub, op.set(differenceX),
                op.get(4), op.get(2), op.f64sub, op.set(differenceY),

                self, op.f64load(L.PEN_COLOR4F + 24), op.set(alpha),
                premultiplied(0), premultiplied(1), premultiplied(2),
                op.get(at), op.get(alpha), op.f32demote, op.f32store(12),
                op.get(at), op.get(diameter), op.get(quality), op.f64mul, op.f32demote, op.f32store(16),
                op.get(at),
                op.get(differenceX), op.get(differenceX), op.f64mul,
                op.get(differenceY), op.get(differenceY), op.f64mul, op.f64add,
                op.f64sqrt, op.f32demote, op.f32store(20),
                op.get(at), op.get(1), op.f32demote, op.f32store(24),
                op.get(at), op.get(2), op.f64neg, op.f32demote, op.f32store(28),
                op.get(at), op.get(differenceX), op.f32demote, op.f32store(32),
                op.get(at), op.get(differenceY), op.f64neg, op.f32demote, op.f32store(36),

                op.i32(0), op.get(at), op.i32(L.PEN_LINE_SIZE), op.i32add, op.i32store(L.PEN_NEXT)
            ];
        }
    },

    penDown: {
        params: [I32], results: [],
        make: m => [
            self, op.i32load(L.PEN_READY), op.i32eqz,
            op.ifUnlikely(VOID, [self, op.call(m.js('penDownSlow')), op.return]),
            self, op.i32load(L.PEN_DOWN), op.i32eqz,
            op.if(VOID, [
                self, op.i32(1), op.i32store(L.PEN_DOWN),
                self, op.i32(1), op.i32store(L.TARGET_LISTENER)
            ]),
            self,
            self, op.f64load(L.TARGET_X), self, op.f64load(L.TARGET_Y),
            self, op.f64load(L.TARGET_X), self, op.f64load(L.TARGET_Y),
            op.call(m.use('penLine'))
        ]
    },

    penUp: {
        params: [I32], results: [],
        make: m => [
            self, op.i32load(L.PEN_READY), op.i32eqz,
            op.ifUnlikely(VOID, [self, op.call(m.js('penUpSlow')), op.return]),
            self, op.i32load(L.PEN_DOWN),
            op.if(VOID, [
                self, op.i32(0), op.i32store(L.PEN_DOWN),
                self, op.i32(0), op.i32store(L.TARGET_LISTENER)
            ])
        ]
    },

    // (0xRRGGBB, address): writes color, saturation, and brightness of the pen there. cacheColor in the pen extension.
    colorToHsv: {
        params: [I32, I32], results: [],
        make: (m, f) => {
            const r = f.local(F64);
            const g = f.local(F64);
            const b = f.local(F64);
            const min = f.local(F64);
            const max = f.local(F64);
            const h = f.local(F64);
            const s = f.local(F64);
            const component = shift => [
                op.get(0), op.i32(shift), op.i32shru, op.i32(255), op.i32and, op.i32(3), op.i32shl,
                op.f64load(m.store.motion.divide255)
            ];
            const hue = (i, a, c) => [
                op.f64(i), op.get(a), op.get(c), op.f64sub, op.get(max), op.get(min), op.f64sub, op.f64div, op.f64sub,
                op.f64(60), op.f64mul
            ];
            return [
                component(16), op.set(r), component(8), op.set(g), component(0), op.set(b),
                op.get(r), op.get(g), op.f64min, op.get(b), op.f64min, op.set(min),
                op.get(r), op.get(g), op.f64max, op.get(b), op.f64max, op.set(max),
                op.get(min), op.get(max), op.f64ne,
                op.if(VOID, [
                    op.get(r), op.get(min), op.f64eq,
                    op.if(F64, hue(3, g, b), [
                        op.get(g), op.get(min), op.f64eq,
                        op.if(F64, hue(5, b, r), hue(1, r, g))
                    ]),
                    op.tee(h), op.f64(360), op.f64eq, op.if(VOID, [op.f64(0), op.set(h)]),
                    op.get(max), op.get(min), op.f64sub, op.get(max), op.f64div, op.set(s)
                ]),
                op.get(1), op.get(h), op.f64(360), op.f64div, op.f64(100), op.f64mul, op.f64store(0),
                op.get(1), op.get(s), op.f64(100), op.f64mul, op.f64store(8),
                op.get(1), op.get(max), op.f64(100), op.f64mul, op.f64store(16)
            ];
        }
    },

    // (address of color, saturation, and brightness from 0 to 100) -> 0xRRGGBB. All have to be finite.
    // Color.hsvToRgb
    hsvToColor: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const h = f.local(F64);
            const s = f.local(F64);
            const v = f.local(F64);
            const p = f.local(F64);
            const fraction = f.local(F64);
            const i = f.local(I32);
            const component = code => [code, op.f64(255), op.f64mul, op.f64floor, op.i32truncs];
            const clamped = offset => [
                op.f64(0), op.get(0), op.f64load(offset), op.f64(100), op.f64div, op.f64(1), op.f64min, op.f64max
            ];
            const q = [op.get(v), op.f64(1), op.get(s), op.get(fraction), op.f64mul, op.f64sub, op.f64mul];
            const t = [
                op.get(v), op.f64(1), op.get(s), op.f64(1), op.get(fraction), op.f64sub, op.f64mul, op.f64sub, op.f64mul
            ];
            const color = (red, green, blue) => [
                component(red), op.i32(16), op.i32shl,
                component(green), op.i32(8), op.i32shl, op.i32or,
                component(blue), op.i32or, op.return
            ];
            return [
                op.get(0), op.f64load(0), op.f64(360), op.f64mul, op.f64(100), op.f64div, op.tee(h),
                op.f64(0), op.f64lt, op.get(h), op.f64(360), op.f64ge, op.i32or,
                op.if(VOID, [
                    op.get(h), op.f64(360), op.call(m.js('fmod')), op.tee(h), op.f64(0), op.f64lt,
                    op.if(VOID, [op.get(h), op.f64(360), op.f64add, op.set(h)])
                ]),
                clamped(8), op.set(s),
                clamped(16), op.set(v),
                op.get(h), op.f64(60), op.f64div, op.tee(fraction), op.f64floor, op.i32truncs, op.set(i),
                op.get(fraction), op.get(fraction), op.f64floor, op.f64sub, op.set(fraction),
                op.get(v), op.f64(1), op.get(s), op.f64sub, op.f64mul, op.set(p),
                op.get(i), op.i32(1), op.i32eq, op.if(VOID, color(q, op.get(v), op.get(p))),
                op.get(i), op.i32(2), op.i32eq, op.if(VOID, color(op.get(p), op.get(v), t)),
                op.get(i), op.i32(3), op.i32eq, op.if(VOID, color(op.get(p), q, op.get(v))),
                op.get(i), op.i32(4), op.i32eq, op.if(VOID, color(t, op.get(p), op.get(v))),
                op.get(i), op.i32(5), op.i32eq, op.if(VOID, color(op.get(v), op.get(p), q)),
                color(op.get(v), t, op.get(p)),
                op.unreachable
            ];
        }
    },

    // (target, 0xRRGGBB): set the color that lines get
    penSetDrawnColor: {
        params: [I32, I32], results: [],
        make: m => [16, 8, 0].map((shift, i) => [
            self,
            op.get(1), op.i32(shift), op.i32shru, op.i32(255), op.i32and, op.i32(3), op.i32shl,
            op.f64load(m.store.motion.divide255),
            op.f64store(L.PEN_COLOR4F + (i * 8))
        ])
    },

    // WasmPenState._calculate
    penCalculate: {
        params: [I32], results: [],
        make: m => [
            self, op.i32(0), op.i32store(L.PEN_IS_LAZY),
            self, op.i32load(L.PEN_SOURCE), self, op.i32(L.PEN_COLOR), op.i32add, op.call(m.use('colorToHsv')),
            self, self, op.f64load(L.PEN_BRIGHTNESS), op.f64(2), op.f64div, op.f64store(L.PEN_SHADE)
        ]
    },

    // (target, number): Scratch3PenBlocks._setPenColorToColor
    penSetColor: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const source = f.local(I32);
            const rgb = f.local(I32);
            const entry = f.local(I32);
            const drawn = f.local(I32);
            return [
                self, op.i32load(L.PEN_READY), op.i32eqz,
                // Conversion to i64 is only the same as JavaScript's conversion to int32 for numbers that fit
                op.get(1), op.f64abs, op.f64(2 ** 63), op.f64ge, op.i32or,
                op.ifUnlikely(VOID, [self, op.get(1), op.call(m.js('penSetColorSlow')), op.return]),
                op.get(1), op.i64truncs, op.i32wrap, op.set(source),

                // Projects often set the same color again
                self, op.i32load(L.PEN_SOURCE), op.get(source), op.i32eq,
                self, op.i32load(L.PEN_IS_LAZY), op.i32and,
                op.if(VOID, op.return),
                self, op.get(source), op.i32store(L.PEN_SOURCE),
                self, op.i32(1), op.i32store(L.PEN_IS_LAZY),
                addPending(L.PENDING_PEN_COLOR),

                // Scratch converts the color to HSV and back, which changes some colors a bit. The table has the result
                // for recently used colors: 0xRRGGBB + 1, and what it becomes.
                op.get(source), op.i32(0xffffff), op.i32and, op.tee(rgb),
                op.i32(0x9e3779b1 | 0), op.i32mul, op.i32(32 - Math.log2(L.PEN_COLORS)), op.i32shru,
                op.i32(3), op.i32shl, op.tee(entry),
                op.i32load(m.store.motion.penColors), op.get(rgb), op.i32(1), op.i32add, op.i32eq,
                op.if(VOID, [
                    op.get(entry), op.i32load(m.store.motion.penColors + 4), op.set(drawn)
                ], [
                    op.get(rgb), op.i32(L.HSV), op.call(m.use('colorToHsv')),
                    op.i32(L.HSV), op.call(m.use('hsvToColor')), op.set(drawn),
                    op.get(entry), op.get(rgb), op.i32(1), op.i32add, op.i32store(m.store.motion.penColors),
                    op.get(entry), op.get(drawn), op.i32store(m.store.motion.penColors + 4)
                ]),
                self, op.get(drawn), op.call(m.use('penSetDrawnColor')),

                op.get(source), op.i32(24), op.i32shru, op.tee(rgb), op.i32eqz,
                op.if(VOID, [
                    self, op.f64(0), op.f64store(L.PEN_TRANSPARENCY),
                    self, op.f64(1), op.f64store(L.PEN_COLOR4F + 24)
                ], [
                    self, op.f64(100), op.f64(1), op.get(rgb), op.f64convertu, op.f64(255), op.f64div, op.f64sub,
                    op.f64mul, op.f64store(L.PEN_TRANSPARENCY),
                    self, op.call(m.use('penUpdateAlpha'))
                ])
            ];
        }
    },

    penUpdateAlpha: {
        params: [I32], results: [],
        make: () => [
            self, op.f64(1), self, op.f64load(L.PEN_TRANSPARENCY), op.f64(100), op.f64div, op.f64sub,
            op.f64store(L.PEN_COLOR4F + 24)
        ]
    },

    // (target, value, 1 to change by value, index in PEN_PARAMS): Scratch3PenBlocks._setOrChangeColorParam
    penSetParam: {
        params: [I32, F64, I32, I32], results: [],
        make: (m, f) => {
            const at = f.local(I32);
            const slow = [self, op.get(1), op.get(2), op.get(3), op.call(m.js('penSetParamSlow')), op.return];
            return [
                self, op.i32load(L.PEN_READY), op.i32eqz, op.ifUnlikely(VOID, slow),
                self, op.i32load(L.PEN_IS_LAZY), op.if(VOID, [self, op.call(m.use('penCalculate'))]),

                self, op.get(3), op.i32(3), op.i32shl, op.i32add, op.set(at),
                op.get(1), op.get(at), op.f64load(L.PEN_COLOR), op.f64(0), op.get(2), op.select, op.f64add, op.set(1),
                op.get(3), op.i32eqz,
                op.if(VOID, [
                    // MathUtil.wrapClamp(value, 0, 100)
                    op.get(1), op.get(1), op.f64(101), op.f64div, op.f64floor, op.f64(101), op.f64mul, op.f64sub,
                    op.tee(1), op.get(1), op.f64ne,
                    // It was infinite. JavaScript does everything with NaN, because colors here are integers.
                    op.ifUnlikely(VOID, [
                        self, op.f64(Infinity), op.i32(0), op.get(3), op.call(m.js('penSetParamSlow')), op.return
                    ])
                ], [
                    op.get(1), op.f64(0), op.f64max, op.f64(100), op.f64min, op.set(1)
                ]),
                op.get(at), op.get(1), op.f64store(L.PEN_COLOR),
                addPending(L.PENDING_PEN_COLOR),

                op.get(3), op.i32(PEN_PARAMS.indexOf('transparency')), op.i32eq,
                op.if(VOID, [self, op.call(m.use('penUpdateAlpha')), op.return]),
                // The other ones can be NaN too, for example after changing the shade by 0 / 0
                self, op.f64load(L.PEN_COLOR), self, op.f64load(L.PEN_SATURATION), op.f64add,
                self, op.f64load(L.PEN_BRIGHTNESS), op.f64add, op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz,
                op.ifUnlikely(VOID, [self, op.get(1), op.i32(0), op.get(3), op.call(m.js('penSetParamSlow')), op.return]),
                self, self, op.i32(L.PEN_COLOR), op.i32add, op.call(m.use('hsvToColor')),
                op.call(m.use('penSetDrawnColor')),
                self, op.call(m.use('penUpdateAlpha'))
            ];
        }
    },

    // (target, size, 1 to change by it)
    penSetSize: {
        params: [I32, F64, I32], results: [],
        make: m => [
            self, op.i32load(L.PEN_READY), op.i32eqz,
            op.ifUnlikely(VOID, [self, op.get(1), op.get(2), op.call(m.js('penSetSizeSlow')), op.return]),
            self,
            op.get(2), op.if(F64, [self, op.f64load(L.PEN_DIAMETER), op.get(1), op.f64add], op.get(1)),
            op.i32(0), op.f64load(L.PEN_SIZE_MIN), op.f64max, op.i32(0), op.f64load(L.PEN_SIZE_MAX), op.f64min,
            op.f64store(L.PEN_DIAMETER)
        ]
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
 * Blocks that report numbers.
 * @type {Record<string, (func: any, input: any) => any>} Makes code that leaves f64. null if JavaScript has to do it.
 */
const inputs = {
    [InputOpcode.MOTION_X_GET]: ({generator}) => [
        property(L.TARGET_X), op.call(generator.use('limitPrecision'))
    ],
    [InputOpcode.MOTION_Y_GET]: ({generator}) => [
        property(L.TARGET_Y), op.call(generator.use('limitPrecision'))
    ],
    [InputOpcode.MOTION_DIRECTION_GET]: () => property(L.TARGET_DIRECTION),
    [InputOpcode.LOOKS_SIZE_GET]: ({generator}) => [property(L.TARGET_SIZE), op.call(generator.use('round'))],
    [InputOpcode.LOOKS_COSTUME_NUMBER]: () => [property(L.TARGET_COSTUME), op.f64(1), op.f64add]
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

/** @type {(name: string, isChange: number) => (func: any, block: any) => any} */
const setParam = (name, isChange) => (func, {inputs: {param, value}}) => {
    if (param.opcode !== InputOpcode.CONSTANT) return null;
    const index = PEN_PARAMS.indexOf(param.inputs.value);
    if (index === -1) return null;
    return [self, func.number(value), op.i32(isChange), op.i32(index), op.call(func.generator.use(name))];
};

/**
 * Commands.
 * @type {Record<string, (func: any, block: any) => any>} Makes code. null if JavaScript has to do it.
 */
const stacked = {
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

    [StackOpcode.PEN_DOWN]: ({generator}) => [self, op.call(generator.use('penDown'))],
    [StackOpcode.PEN_UP]: ({generator}) => [self, op.call(generator.use('penUp'))],
    [StackOpcode.PEN_COLOR_SET]: (func, {inputs: {color}}) => {
        const {generator} = func;
        const set = op.call(generator.use('penSetColor'));
        const kind = func.kind(color);
        if (kind === 'n') return [self, func.number(color), set];
        const value = func.temporary(F64);
        return [
            func.value(color), op.set(value),
            self,
            op.get(value), op.get(value), op.f64eq,
            op.if(F64, op.get(value), [storeArg(0, op.get(value)), op.call(generator.js('penColorToNumber'))]),
            set
        ];
    },
    [StackOpcode.PEN_SIZE_SET]: (func, {inputs: {size}}) => [
        self, func.number(size), op.i32(0), op.call(func.generator.use('penSetSize'))
    ],
    [StackOpcode.PEN_SIZE_CHANGE]: (func, {inputs: {size}}) => [
        self, func.number(size), op.i32(1), op.call(func.generator.use('penSetSize'))
    ],
    [StackOpcode.PEN_COLOR_PARAM_SET]: setParam('penSetParam', 0),
    [StackOpcode.PEN_COLOR_PARAM_CHANGE]: setParam('penSetParam', 1)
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
