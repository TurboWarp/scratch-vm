// @ts-check

const {StackOpcode, InputOpcode} = require('../enums');
const {I32, F64, VOID, op} = require('./encoder');
const {storeArg} = require('./values');
const {self, addPending, requestRedraw, drawnPosition} = require('./target-code');
const {PEN_PARAMS, EFFECTS, LEGACY_CHANGE, LEGACY_SHADE} = require('./motion');
const L = require('./layout');

/**
 * @fileoverview The WebAssembly half of drawing with the pen, see motion.js for how it works.
 *
 * The first parameter of all functions that have to do with a target is its address.
 */

/** @type {Record<string, {params: number[], results: number[], make: (m: any, f: any) => any}>} */
const functions = {
    // (target, index in EFFECTS, value): what Drawable.updateEffect does with the bits and uniforms for shaders. The
    // calculations are from ShaderManager in scratch-render.
    setStampEffect: {
        params: [I32, I32, F64], results: [],
        make: (m, f) => {
            const uniform = f.local(F64);
            const value = [op.get(2)];
            const limited = (low, high) => [value, op.f64(low), op.f64max, op.f64(high), op.f64min];
            /** Order in StampBuffer, and code for the value of the uniform */
            const converters = {
                color: [0, [
                    // Remainder of the division by 1
                    value, op.f64(200), op.f64div, op.tee(uniform),
                    op.get(uniform), op.f64trunc, op.f64sub, op.get(uniform), op.f64copysign
                ]],
                fisheye: [3, [op.f64(0), value, op.f64(100), op.f64add, op.f64(100), op.f64div, op.f64max]],
                whirl: [4, [value, op.f64neg, op.f64(Math.PI), op.f64mul, op.f64(180), op.f64div]],
                pixelate: [5, [value, op.f64abs, op.f64(10), op.f64div]],
                mosaic: [6, [
                    value, op.f64abs, op.f64(10), op.f64add, op.f64(10), op.f64div, op.call(m.use('round')),
                    op.f64(512), op.f64min, op.f64(1), op.f64max
                ]],
                brightness: [1, [limited(-100, 100), op.f64(100), op.f64div]],
                ghost: [2, [op.f64(1), limited(0, 100), op.f64(100), op.f64div, op.f64sub]]
            };
            return [
                self,
                self, op.i32load(L.TARGET_STAMP_EFFECTS), op.i32(1), op.get(1), op.i32shl, op.i32(-1), op.i32xor, op.i32and,
                // 0 and NaN switch the effect off.
                value, op.f64abs, op.f64(0), op.f64gt, op.get(1), op.i32shl, op.i32or,
                op.i32store(L.TARGET_STAMP_EFFECTS),
                EFFECTS.map((name, i) => {
                    const [place, code] = converters[name];
                    return [
                        op.get(1), op.i32(i), op.i32eq,
                        op.if(VOID, [
                            self, code, op.f32demote, op.f32store(L.TARGET_STAMP_EFFECTS + 4 + (place * 4)), op.return
                        ])
                    ];
                })
            ];
        }
    },

    // Scratch3PenBlocks._stamp
    stamp: {
        params: [I32], results: [],
        make: (m, f) => {
            const at = f.local(I32);
            const costume = f.local(I32);
            const direction = f.local(F64);
            const size = f.local(F64);
            const width = f.local(F64);
            const scale = f.local(F64);
            return [
                op.i32(0), op.i32load(L.CAN_STAMP), self, op.i32load(L.TARGET_CAN_STAMP), op.i32and,
                self, op.i32load(L.TARGET_IN_PLACE), op.i32and,
                op.if(I32, [
                    self, op.call(m.use('costume')), op.set(costume),
                    self, op.f64load(L.TARGET_SIZE), op.f64abs, op.f32demote, op.f64promote,
                    op.i32(0), op.f64load(L.PEN_QUALITY), op.f64mul, op.tee(scale),
                    op.get(costume), op.f64load(L.COSTUME_STAMP_LOW), op.f64gt,
                    op.get(scale), op.get(costume), op.f64load(L.COSTUME_STAMP_HIGH), op.f64le, op.i32and
                ], op.i32(0)),
                op.i32eqz,
                op.ifUnlikely(VOID, [
                    self, op.call(m.js('stampSlow')), op.i32eqz, op.if(VOID, op.return),
                    self, op.call(m.use('costume')), op.set(costume)
                ]),

                op.i32(0), op.i32load(L.STAMP_NEXT), op.tee(at),
                op.i32(0), op.i32load(L.STAMP_LIMIT), op.i32eq,
                op.ifUnlikely(VOID, [op.call(m.js('flushMotion')), op.i32(0), op.i32load(L.STAMP_NEXT), op.set(at)]),
                addPending(L.PENDING_CHANGES),
                requestRedraw,

                // RenderedTarget._getRenderedDirectionAndScale
                self, op.f64load(L.TARGET_DIRECTION), op.set(direction),
                self, op.f64load(L.TARGET_SIZE), op.tee(size), op.set(width),
                self, op.i32load(L.TARGET_ROTATION_STYLE),
                op.if(VOID, [
                    self, op.i32load(L.TARGET_ROTATION_STYLE), op.i32(L.ROTATION_LEFT_RIGHT), op.i32eq,
                    op.get(direction), op.f64(0), op.f64lt, op.i32and,
                    op.if(VOID, [op.get(size), op.f64neg, op.set(width)]),
                    op.f64(90), op.set(direction)
                ]),

                op.get(at), op.get(costume), op.i32load(L.COSTUME_SKIN), op.i32store(L.STAMP_SKIN),
                // In floats
                op.get(at),
                op.i32(0), op.i32load(L.PEN_NEXT), op.i32(m.store.motion.penLines), op.i32sub, op.i32(2), op.i32shru,
                op.i32store(L.STAMP_LINES_BEFORE),
                op.get(at), op.get(direction), op.f64store(L.STAMP_DIRECTION),
                op.get(at), drawnPosition(m, L.TARGET_X), op.f32demote, op.f32store(L.STAMP_X),
                op.get(at), drawnPosition(m, L.TARGET_Y), op.f32demote, op.f32store(L.STAMP_Y),
                op.get(at), op.get(width), op.f32demote, op.f32store(L.STAMP_SCALE_X),
                op.get(at), op.get(size), op.f32demote, op.f32store(L.STAMP_SCALE_Y),
                [0, 8, 16, 24].map(i => [
                    op.get(at), self, op.i64load(L.TARGET_STAMP_EFFECTS + i), op.i64store(L.STAMP_EFFECTS + i)
                ]),
                op.i32(0), op.get(at), op.i32(L.STAMP_SIZE), op.i32add, op.i32store(L.STAMP_NEXT)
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

                self, op.i32load(L.PEN_IS_LAZY), op.i32(L.PEN_LAZY_COLOR4F), op.i32eq,
                op.if(VOID, [self, op.call(m.use('penCalculateColor4f'))]),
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
        make: m => [
            op.get(1),
            [16, 8, 0].map(shift => [
                op.get(0), op.i32(shift), op.i32shru, op.i32(255), op.i32and, op.i32(3), op.i32shl,
                op.f64load(m.store.motion.divide255)
            ]),
            op.get(1), op.call(m.use('rgbToHsv')),
            op.f64(360), op.f64div, op.f64(100), op.f64mul, op.f64store(0)
        ]
    },

    // (red, green, blue from 0 to 1, address) -> hue from 0 to 360. Writes saturation and brightness to address + 8 and
    // address + 16. Color.rgbToHsv
    rgbToHsv: {
        params: [F64, F64, F64, I32], results: [F64],
        make: (m, f) => {
            const [r, g, b, address] = [0, 1, 2, 3];
            const min = f.local(F64);
            const max = f.local(F64);
            const h = f.local(F64);
            const s = f.local(F64);
            const hue = (i, a, c) => [
                op.f64(i), op.get(a), op.get(c), op.f64sub, op.get(max), op.get(min), op.f64sub, op.f64div, op.f64sub,
                op.f64(60), op.f64mul
            ];
            return [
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
                op.get(address), op.get(s), op.f64(100), op.f64mul, op.f64store(8),
                op.get(address), op.get(max), op.f64(100), op.f64mul, op.f64store(16),
                op.get(h)
            ];
        }
    },

    // (address of color, saturation, and brightness from 0 to 100) -> 0xRRGGBB. All have to be finite.
    // Color.hsvToRgb
    hsvToColor: {
        params: [I32], results: [I32],
        make: m => [
            op.get(0), op.i32(L.HSV_FACTORS), op.call(m.use('hsvFactors')),
            op.i32(L.HSV_FACTORS), op.get(0), op.f64load(16), op.call(m.use('brightnessToColor'))
        ]
    },

    // (address of color and saturation from 0 to 100, address for the result): the part of Color.hsvToRgb that does not
    // depend on the brightness. Writes how much of the brightness red, green, and blue get.
    hsvFactors: {
        params: [I32, I32], results: [],
        make: (m, f) => {
            const h = f.local(F64);
            const s = f.local(F64);
            const fraction = f.local(F64);
            const i = f.local(I32);
            const p = [op.f64(1), op.get(s), op.f64sub];
            const q = [op.f64(1), op.get(s), op.get(fraction), op.f64mul, op.f64sub];
            const t = [op.f64(1), op.get(s), op.f64(1), op.get(fraction), op.f64sub, op.f64mul, op.f64sub];
            const factors = (red, green, blue) => [
                op.get(1), red, op.f64store(0), op.get(1), green, op.f64store(8), op.get(1), blue, op.f64store(16),
                op.return
            ];
            const v = op.f64(1);
            return [
                // Grays
                op.get(0), op.f64load(8), op.f64(0), op.f64le, op.if(VOID, factors(v, v, v)),

                op.get(0), op.f64load(0), op.f64(360), op.f64mul, op.f64(100), op.f64div, op.tee(h),
                // The pen's color goes up to 101. For less than 720, this is the same as the remainder.
                op.f64(360), op.f64ge, op.get(h), op.f64(720), op.f64lt, op.i32and,
                op.if(VOID, [op.get(h), op.f64(360), op.f64sub, op.set(h)]),
                op.get(h), op.f64(0), op.f64lt, op.get(h), op.f64(360), op.f64ge, op.i32or,
                op.ifUnlikely(VOID, [
                    op.get(h), op.f64(360), op.call(m.js('fmod')), op.tee(h), op.f64(0), op.f64lt,
                    op.if(VOID, [op.get(h), op.f64(360), op.f64add, op.set(h)])
                ]),
                op.get(0), op.f64load(8), op.f64(100), op.f64div, op.f64(1), op.f64min, op.set(s),
                op.get(h), op.f64(60), op.f64div, op.tee(fraction), op.f64floor, op.i32truncs, op.set(i),
                op.get(fraction), op.get(fraction), op.f64floor, op.f64sub, op.set(fraction),
                op.get(i), op.i32(1), op.i32eq, op.if(VOID, factors(q, v, p)),
                op.get(i), op.i32(2), op.i32eq, op.if(VOID, factors(p, v, t)),
                op.get(i), op.i32(3), op.i32eq, op.if(VOID, factors(p, q, v)),
                op.get(i), op.i32(4), op.i32eq, op.if(VOID, factors(t, p, v)),
                op.get(i), op.i32(5), op.i32eq, op.if(VOID, factors(v, p, q)),
                factors(v, t, p)
            ];
        }
    },

    // (address of the result of hsvFactors, brightness from 0 to 100) -> 0xRRGGBB. The rest of Color.hsvToRgb
    brightnessToColor: {
        params: [I32, F64], results: [I32],
        make: () => {
            const component = i => [
                op.get(1), op.get(0), op.f64load(i * 8), op.f64mul, op.f64(255), op.f64mul, op.f64floor, op.i32truncs
            ];
            return [
                op.f64(0), op.get(1), op.f64(100), op.f64div, op.f64(1), op.f64min, op.f64max, op.set(1),
                component(0), op.i32(16), op.i32shl,
                component(1), op.i32(8), op.i32shl, op.i32or,
                component(2), op.i32or
            ];
        }
    },

    // (0xRRGGBB) -> address of what is known about this color, see PEN_COLOR_*
    penColorEntry: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                op.get(0), op.i32(0x9e3779b1 | 0), op.i32mul, op.i32(32 - Math.log2(L.PEN_COLORS)), op.i32shru,
                op.i32(L.PEN_COLOR_SIZE), op.i32mul, op.i32(m.store.motion.penColors), op.i32add, op.tee(entry),
                op.i32load(L.PEN_COLOR_KEY), op.get(0), op.i32(1), op.i32add, op.i32ne,
                op.if(VOID, [
                    op.get(0), op.get(entry), op.i32(L.PEN_COLOR_HSV), op.i32add, op.call(m.use('colorToHsv')),
                    op.get(entry), op.i32(L.PEN_COLOR_HSV), op.i32add,
                    op.get(entry), op.i32(L.PEN_COLOR_FACTORS), op.i32add, op.call(m.use('hsvFactors')),
                    op.get(entry),
                    op.get(entry), op.i32(L.PEN_COLOR_FACTORS), op.i32add,
                    op.get(entry), op.f64load(L.PEN_COLOR_HSV + 16), op.call(m.use('brightnessToColor')),
                    op.i32store(L.PEN_COLOR_DRAWN),
                    op.get(entry), op.get(0), op.i32(1), op.i32add, op.i32store(L.PEN_COLOR_KEY)
                ]),
                op.get(entry)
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

    // calculatePenColor in target.js
    penCalculate: {
        params: [I32], results: [I32],
        make: (m, f) => {
            const entry = f.local(I32);
            return [
                self, op.i32(0), op.i32store(L.PEN_IS_LAZY),
                self, op.i32load(L.PEN_SOURCE), op.i32(0xffffff), op.i32and, op.call(m.use('penColorEntry')), op.set(entry),
                [0, 8, 16].map(i => [
                    self, op.get(entry), op.f64load(L.PEN_COLOR_HSV + i), op.f64store(L.PEN_COLOR + i)
                ]),
                self, self, op.f64load(L.PEN_BRIGHTNESS), op.f64(2), op.f64div, op.f64store(L.PEN_SHADE),
                op.get(entry)
            ];
        }
    },

    // PEN_LAZY_COLOR4F in calculatePenColor in target.js
    penCalculateColor4f: {
        params: [I32], results: [],
        make: m => [
            self, op.i32(0), op.i32store(L.PEN_IS_LAZY),
            self, self, op.i32(L.PEN_COLOR), op.i32add, op.call(m.use('hsvToColor')),
            op.call(m.use('penSetDrawnColor')),
            self, op.call(m.use('penUpdateAlpha'))
        ]
    },

    // (target, value): Scratch3PenBlocks._setPenColorToColor
    penSetColorValue: {
        params: [I32, F64], results: [],
        make: m => [
            self, op.i32load(L.PEN_READY), op.i32eqz,
            op.ifUnlikely(VOID, [
                storeArg(0, op.get(1)), self, op.call(m.js('penSetColorValueSlow')), op.return
            ]),
            self,
            op.get(1), op.get(1), op.f64eq,
            op.if(F64, op.get(1), [op.get(1), op.call(m.use('colorToNumber'))]),
            op.call(m.use('penSetColor'))
        ]
    },

    // (target, number): Scratch3PenBlocks._setPenColorToColor
    penSetColor: {
        params: [I32, F64], results: [],
        make: (m, f) => {
            const source = f.local(I32);
            const alpha = f.local(I32);
            return [
                self, op.i32load(L.PEN_READY), op.i32eqz,
                // Conversion to i64 is only the same as JavaScript's conversion to int32 for numbers that fit
                op.get(1), op.f64abs, op.f64(2 ** 63), op.f64ge, op.i32or,
                op.ifUnlikely(VOID, [self, op.get(1), op.call(m.js('penSetColorSlow')), op.return]),
                op.get(1), op.i64truncs, op.i32wrap, op.set(source),

                // Projects often set the same color again
                self, op.i32load(L.PEN_SOURCE), op.get(source), op.i32eq,
                self, op.i32load(L.PEN_IS_LAZY), op.i32(L.PEN_LAZY_PARAMS), op.i32eq, op.i32and,
                op.if(VOID, op.return),
                self, op.get(source), op.i32store(L.PEN_SOURCE),
                self, op.i32(L.PEN_LAZY_PARAMS), op.i32store(L.PEN_IS_LAZY),
                addPending(L.PENDING_PEN_COLOR),

                self,
                op.get(source), op.i32(0xffffff), op.i32and, op.call(m.use('penColorEntry')), op.i32load(L.PEN_COLOR_DRAWN),
                op.call(m.use('penSetDrawnColor')),

                op.get(source), op.i32(24), op.i32shru, op.tee(alpha), op.i32eqz,
                op.if(VOID, [
                    self, op.f64(0), op.f64store(L.PEN_TRANSPARENCY),
                    self, op.f64(1), op.f64store(L.PEN_COLOR4F + 24)
                ], [
                    self, op.f64(100), op.f64(1), op.get(alpha), op.f64convertu, op.f64(255), op.f64div, op.f64sub,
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
            const entry = f.local(I32);
            const slow = [self, op.get(1), op.get(2), op.get(3), op.call(m.js('penSetParamSlow')), op.return];
            return [
                self, op.i32load(L.PEN_READY), op.i32eqz, op.ifUnlikely(VOID, slow),
                self, op.i32load(L.PEN_IS_LAZY), op.i32(L.PEN_LAZY_PARAMS), op.i32eq,
                op.if(VOID, [self, op.call(m.use('penCalculate')), op.set(entry)]),

                // Many 3D projects change the brightness of each pixel's color. Everything else about the color is in the
                // table then.
                op.get(entry), op.i32(0), op.i32ne,
                op.get(3), op.i32(PEN_PARAMS.indexOf('brightness')), op.i32eq, op.i32and,
                op.get(1), op.f64abs, op.f64(Infinity), op.f64lt, op.i32and,
                op.if(VOID, [
                    self,
                    op.get(1), self, op.f64load(L.PEN_BRIGHTNESS), op.f64(0), op.get(2), op.select, op.f64add,
                    op.f64(0), op.f64max, op.f64(100), op.f64min, op.tee(1),
                    op.f64store(L.PEN_BRIGHTNESS),
                    addPending(L.PENDING_PEN_COLOR),
                    self,
                    op.get(entry), op.i32(L.PEN_COLOR_FACTORS), op.i32add, op.get(1), op.call(m.use('brightnessToColor')),
                    op.call(m.use('penSetDrawnColor')),
                    self, op.call(m.use('penUpdateAlpha')),
                    op.return
                ]),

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

                // If color4f is lazy, this doesn't change that and alpha is calculated again.
                op.get(3), op.i32(PEN_PARAMS.indexOf('transparency')), op.i32eq,
                op.if(VOID, [self, op.call(m.use('penUpdateAlpha')), op.return]),
                // The other ones can be NaN too, for example after changing the shade by 0 / 0
                self, op.f64load(L.PEN_COLOR), self, op.f64load(L.PEN_SATURATION), op.f64add,
                self, op.f64load(L.PEN_BRIGHTNESS), op.f64add, op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz,
                op.ifUnlikely(VOID, [self, op.get(1), op.i32(0), op.get(3), op.call(m.js('penSetParamSlow')), op.return]),
                // Projects often change several of these before they draw something
                self, op.i32(L.PEN_LAZY_COLOR4F), op.i32store(L.PEN_IS_LAZY)
            ];
        }
    },

    // (target, value, LEGACY_* bits): the old blocks for hue and shade, which projects from Scratch 2 use.
    // _setPenHueToNumber, _changePenHueBy, _setPenShadeToNumber, _changePenShadeBy
    penSetLegacy: {
        params: [I32, F64, I32], results: [],
        make: m => {
            const slow = [self, op.get(1), op.get(2), op.call(m.js('penSetLegacySlow')), op.return];
            const isFinite = [op.get(1), op.f64abs, op.f64(Infinity), op.f64lt];
            const old = property => [
                op.get(2), op.i32(LEGACY_CHANGE), op.i32and,
                op.if(F64, [self, op.f64load(property)], op.f64(0))
            ];
            return [
                self, op.i32load(L.PEN_READY), op.i32eqz, isFinite, op.i32eqz, op.i32or, op.ifUnlikely(VOID, slow),
                self, op.i32load(L.PEN_IS_LAZY), op.i32(L.PEN_LAZY_PARAMS), op.i32eq,
                op.if(VOID, [self, op.call(m.use('penCalculate')), op.drop]),
                // This calculates all of color4f.
                self, op.i32(0), op.i32store(L.PEN_IS_LAZY),

                op.get(2), op.i32(LEGACY_SHADE), op.i32and,
                op.if(VOID, [
                    old(L.PEN_SHADE), op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz, op.ifUnlikely(VOID, slow),
                    op.get(2), op.i32(LEGACY_CHANGE), op.i32and,
                    op.if(VOID, [self, op.f64load(L.PEN_SHADE), op.get(1), op.f64add, op.set(1)]),
                    op.get(1), op.f64abs, op.f64(200), op.f64ge,
                    op.if(VOID, [op.get(1), op.f64(200), op.call(m.js('fmod')), op.set(1)]),
                    op.get(1), op.f64(0), op.f64lt, op.if(VOID, [op.get(1), op.f64(200), op.f64add, op.set(1)]),
                    self, op.get(1), op.f64store(L.PEN_SHADE)
                ], [
                    old(L.PEN_COLOR), op.f64abs, op.f64(Infinity), op.f64lt, op.i32eqz, op.ifUnlikely(VOID, slow),
                    // MathUtil.wrapClamp(value, 0, 100)
                    op.get(1), op.f64(2), op.f64div, old(L.PEN_COLOR), op.f64add, op.tee(1),
                    op.get(1), op.f64(101), op.f64div, op.f64floor, op.f64(101), op.f64mul, op.f64sub, op.set(1),
                    self, op.get(1), op.f64store(L.PEN_COLOR),
                    op.get(2), op.i32(LEGACY_CHANGE), op.i32and, op.i32eqz,
                    op.if(VOID, [self, op.f64(0), op.f64store(L.PEN_TRANSPARENCY)])
                ]),
                addPending(L.PENDING_PEN_COLOR),
                self, op.call(m.use('penUpdateLegacy'))
            ];
        }
    },

    // Scratch3PenBlocks._legacyUpdatePenColor
    penUpdateLegacy: {
        params: [I32], results: [],
        make: (m, f) => {
            const shade = f.local(F64);
            const drawn = f.local(I32);
            const other = f.local(F64);
            const amount = f.local(F64);
            // Color.mixRgb with black or white
            const component = shift => [
                op.get(drawn), op.i32(shift), op.i32shru, op.i32(255), op.i32and, op.f64convertu,
                op.get(amount), op.f64mul, op.get(other), op.f64add, op.f64(255), op.f64div
            ];
            return [
                self, op.f64load(L.PEN_SHADE), op.tee(shade), op.f64(0), op.f64ge,
                op.get(shade), op.f64(200), op.f64le, op.i32and,
                self, op.f64load(L.PEN_COLOR), op.f64abs, op.f64(Infinity), op.f64lt, op.i32and, op.i32eqz,
                op.ifUnlikely(VOID, [self, op.call(m.js('penUpdateLegacySlow')), op.return]),

                op.i32(0), self, op.f64load(L.PEN_COLOR), op.f64store(L.HSV),
                op.i32(0), op.f64(100), op.f64store(L.HSV + 8),
                op.i32(0), op.f64(100), op.f64store(L.HSV + 16),
                op.i32(L.HSV), op.call(m.use('hsvToColor')), op.set(drawn),

                op.get(shade), op.f64(100), op.f64gt,
                op.if(VOID, [op.f64(200), op.get(shade), op.f64sub, op.set(shade)]),
                op.get(shade), op.f64(50), op.f64lt,
                op.if(VOID, [
                    op.f64(10), op.get(shade), op.f64add, op.f64(60), op.f64div, op.set(amount)
                ], [
                    op.get(shade), op.f64(50), op.f64sub, op.f64(60), op.f64div, op.tee(amount),
                    op.f64(255), op.f64mul, op.set(other),
                    op.f64(1), op.get(amount), op.f64sub, op.set(amount)
                ]),
                self,
                component(16), component(8), component(0), self, op.i32(L.PEN_COLOR), op.i32add,
                op.call(m.use('rgbToHsv')),
                op.f64(100), op.f64mul, op.f64(360), op.f64div, op.f64store(L.PEN_COLOR),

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

/** @type {(isChange: number) => (func: any, block: any) => any} */
const setParam = isChange => (func, {inputs: {param, value}}) => {
    if (param.opcode !== InputOpcode.CONSTANT) return null;
    const index = PEN_PARAMS.indexOf(param.inputs.value);
    if (index === -1) return null;
    return [self, func.number(value), op.i32(isChange), op.i32(index), op.call(func.generator.use('penSetParam'))];
};

/** @type {(name: 'hue'|'shade', bits: number) => (func: any, block: any) => any} */
const setLegacy = (name, bits) => (func, {inputs}) => [
    self, func.number(inputs[name]), op.i32(bits), op.call(func.generator.use('penSetLegacy'))
];

/**
 * Commands.
 * @type {Record<string, (func: any, block: any) => any>} Makes code. null if JavaScript has to do it.
 */
const stacked = {
    [StackOpcode.PEN_DOWN]: ({generator}) => [self, op.call(generator.use('penDown'))],
    [StackOpcode.PEN_UP]: ({generator}) => [self, op.call(generator.use('penUp'))],
    [StackOpcode.PEN_STAMP]: ({generator}) => [self, op.call(generator.use('stamp'))],
    [StackOpcode.PEN_COLOR_SET]: (func, {inputs: {color}}) => (
        func.kind(color) === 'n' ?
            [self, func.number(color), op.call(func.generator.use('penSetColor'))] :
            [self, func.value(color), op.call(func.generator.use('penSetColorValue'))]
    ),
    [StackOpcode.PEN_SIZE_SET]: (func, {inputs: {size}}) => [
        self, func.number(size), op.i32(0), op.call(func.generator.use('penSetSize'))
    ],
    [StackOpcode.PEN_SIZE_CHANGE]: (func, {inputs: {size}}) => [
        self, func.number(size), op.i32(1), op.call(func.generator.use('penSetSize'))
    ],
    [StackOpcode.PEN_COLOR_PARAM_SET]: setParam(0),
    [StackOpcode.PEN_COLOR_PARAM_CHANGE]: setParam(1),
    [StackOpcode.PEN_COLOR_HUE_SET_LEGACY]: setLegacy('hue', 0),
    [StackOpcode.PEN_COLOR_HUE_CHANGE_LEGACY]: setLegacy('hue', LEGACY_CHANGE),
    [StackOpcode.PEN_COLOR_SHADE_SET_LEGACY]: setLegacy('shade', LEGACY_SHADE),
    [StackOpcode.PEN_COLOR_SHADE_CHANGE_LEGACY]: setLegacy('shade', LEGACY_SHADE | LEGACY_CHANGE)
};

module.exports = {functions, stacked};
