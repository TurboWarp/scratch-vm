// @ts-check

/**
 * @fileoverview Where things are in the memory shared by JavaScript and generated WebAssembly.
 *
 * Every Scratch value is a 64 bit float. Numbers are themselves. Everything else is a NaN whose upper half is one
 * of the tags below, and whose lower half says what it is. NaNs made by calculations never look like that.
 */

const KNOWN_NUMBERS_COUNT = 256;
const SEARCHES_COUNT = 512;
const LETTER_SETS_COUNT = 16;
const TURNS_COUNT = 256;

// Tables with a fixed address. Each one starts where the one before it ends.
const TRIG_NUMBERS = 4096;
const POWER_TABLE = TRIG_NUMBERS + (14 * 16);
const KNOWN_NUMBERS = POWER_TABLE + (72 * 8);
const SEARCHES = KNOWN_NUMBERS + (KNOWN_NUMBERS_COUNT * 16);
const LAST_SEARCHES = SEARCHES + (SEARCHES_COUNT * 16);
const LETTER_SETS = LAST_SEARCHES + 16;
const TURNS = LETTER_SETS + (LETTER_SETS_COUNT * 32);
const HEAP = TURNS + (TURNS_COUNT * 32);

module.exports = {
    /** Lower half is a string's handle: its index in store.strings */
    TAG_STRING: 0xfffc0000,
    /** Lower half is 0 or 1 */
    TAG_BOOLEAN: 0xfffa0000,
    /** Lower half is a handle like for strings, but the value is something that Scratch doesn't know (from extensions) */
    TAG_OBJECT: 0xfffb0000,

    // Fixed addresses. All of them are below HEAP.
    /** i32: another range of unused handles, 0 if there is none. Its first entry has a RANGE_END and RANGE_NEXT. */
    FREE_RANGE: 4,
    /** i32: end of the current thread's saved frames */
    SP: 12,
    /** i32: where the space for saved frames ends */
    SP_LIMIT: 16,
    /** i32: address of the string table */
    STRING_TABLE: 20,
    /** i32: next handle to use */
    FREE_HANDLE: 24,
    /** i32: end of the characters written so far, see TextMemory */
    TEXT_TOP: 28,
    /** f64: value returned by custom blocks and by blocks that may pause */
    RESULT: 32,
    /** f64: runtime.currentMSecs */
    NOW: 40,
    /** f64: NOW when the current thread should run again. In a glide block, minus the time when that started. */
    WAKE_AT: 48,
    /** i32: where the space for characters ends */
    TEXT_END: 56,
    /** i32: end of the unused handles that start with FREE_HANDLE */
    FREE_HANDLES_END: 60,
    /** f64[MAX_ARGS]: arguments for JavaScript functions */
    ARGS: 64,
    MAX_ARGS: 256,
    /** f64, f64, i32: the mouse */
    MOUSE_X: 2112,
    MOUSE_Y: 2120,
    MOUSE_DOWN: 2128,
    /** i32: how many random numbers are left in RANDOM_NUMBERS */
    RANDOM_LEFT: 2136,
    /** i32: 1 if the extension block that just started a branch is a loop. RESULT has the branch's number. */
    BRANCH_IS_LOOP: 2140,
    /**
     * i32: address of the script that the scheduler is running, 0 if it is Store.currentScript. If it never paused, it has
     * no address. Then this is 2 * its index in the scheduler's list + 1.
     */
    CURRENT: 2144,
    /** i32: not 0 if something changed that only the sequencer can deal with, see scheduler.js */
    EVENT: 2148,
    /** i32: same as runtime.redrawRequested */
    REDRAW: 2152,
    // More results of the scheduler's runPasses(), all i32
    PASSES: 2156,
    PASS_INDEX: 2160,
    PASS_STATUS: 2164,
    /** i32: scripts of the current batch that stopped, but JavaScript doesn't know that yet */
    FINISHED: 2168,

    // Sprites and the pen, see motion.js
    /** i32: PENDING_* bits. Not 0 if JavaScript has to be told about something. */
    PENDING: 2176,
    /** i32: first target with something in TARGET_DIRTY. They are connected by TARGET_NEXT_DIRTY. */
    DIRTY_TARGETS: 2180,
    /** i32: address for the next pen line */
    PEN_NEXT: 2184,
    /** i32: end of the space for pen lines */
    PEN_LIMIT: 2188,
    /** i32: 1 if interpolation is on */
    INTERPOLATION: 2192,
    /** i32: an even number that changes after monitors were shown or hidden, see monitorState() */
    MONITOR_VERSION: 2196,
    /** f64: PenSkin.renderQuality */
    PEN_QUALITY: 2200,
    /** f64 */
    PEN_SIZE_MIN: 2208,
    /** f64 */
    PEN_SIZE_MAX: 2216,
    /** f64[3]: for legacy pen blocks */
    HSV: 2224,
    /** f64: half the size of the stage */
    STAGE_RIGHT: 2248,
    STAGE_TOP: 2256,
    /** i32: 1 if the renderer doesn't round positions */
    HIGH_QUALITY: 2264,
    /** i32: runtimeOptions.fencing */
    FENCING: 2268,
    /** f64: limits for the size of sprites */
    MAX_WIDTH: 2272,
    MAX_HEIGHT: 2280,
    /** i32: a new number each time any skin changes */
    SKIN_VERSION: 2288,
    /** i32: address for the next stamp, and the end and start of the space for stamps. 0 until something is stamped. */
    STAMP_NEXT: 2296,
    STAMP_LIMIT: 2300,
    STAMP_START: 2308,
    /** i32: 1 if targets with TARGET_CAN_STAMP can be stamped */
    CAN_STAMP: 2304,
    /** f64[3]: result of hsvFactors for hsvToColor */
    HSV_FACTORS: 2312,
    /** f64: runtime.currentMSecs when the project timer was 0 */
    TIMER_START: 2400,
    /** i32: 1 if the project timer is paused */
    TIMER_PAUSED: 2408,
    // See sensing.js and own-shape.js. Only valid if TOUCHING_TARGET isn't 0, or TOUCHING_SHAPE for the ones about the shape.
    /** i32: the target that WebAssembly can check for touching colors */
    TOUCHING_TARGET: 2416,
    /** i32: address of u16 for each pixel of the stage, and the length, first column and first row of its rows */
    TOUCHING_CODES: 2420,
    TOUCHING_WIDTH: 2424,
    TOUCHING_LEFT: 2428,
    TOUCHING_BOTTOM: 2432,
    /** i32: address of u8 for each pixel of the target's silhouette, and its size */
    TOUCHING_SILHOUETTE: 2436,
    TOUCHING_COLUMNS: 2440,
    TOUCHING_ROWS: 2444,
    /** i32: 0 or 1 */
    TOUCHING_NEAREST: 2448,
    TOUCHING_HULL: 2452,
    /** i32: how many pixels WebAssembly is allowed to look at */
    TOUCHING_MAX_AREA: 2456,
    /** f64[29]: see NUMBERS in own-shape.js */
    TOUCHING_NUMBERS: 2464,
    /** i32: address of the first TOUCHING_LAYER, top first, and the end. 0 if WebAssembly can't find out colors. */
    TOUCHING_LAYERS: 2704,
    TOUCHING_LAYERS_END: 2708,
    /** i32: code of the color where nothing is */
    TOUCHING_BACKGROUND: 2712,
    // See touching.js
    /** i32: 1 if WebAssembly can answer questions about touching sprites and the mouse */
    CAN_TOUCH: 2716,
    /** f64[4]: middle and half of the size of the box that is touched if something touches the mouse */
    MOUSE_BOX: 2720,
    /** i32: 1 if that is right */
    MOUSE_BOX_READY: 2752,
    /** i32: the target whose shape WebAssembly knows, or 0 */
    TOUCHING_SHAPE: 2756,
    /** i32: another number after anything visible changed in scratch-render, never 0 */
    TOUCHING_STATE: 2760,
    /** f64: runtime.stageWidth and runtime.stageHeight */
    STAGE_WIDTH: 2768,
    STAGE_HEIGHT: 2776,
    /** f64[RANDOM_COUNT] */
    RANDOM_NUMBERS: 3072,
    RANDOM_COUNT: 64,
    /** f64[2][14]: numbers that trig.js uses */
    TRIG_NUMBERS,
    /** f64[POWERS * 2 + 1]: 10 to the power of -POWERS to POWERS */
    POWER_TABLE,
    POWERS: 32,
    /**
     * {f64 number, i32 handle, unused}[KNOWN_NUMBERS_COUNT]: text of numbers that was made since the last garbage
     * collection. The number is 0 if there is none.
     */
    KNOWN_NUMBERS,
    KNOWN_NUMBERS_COUNT,
    /**
     * {i64 value, i32 LIST_SEARCHES, i32 result}[SEARCHES_COUNT]: results of "item # of" since the last garbage collection.
     * The result starts at 1. If nothing was found, it is minus the length that the list had.
     */
    SEARCHES,
    SEARCHES_COUNT,
    /** i32: last number used as LIST_SEARCHES */
    LAST_SEARCHES,
    /**
     * {i32 handle, unused, i64[2] bits}[LETTER_SETS_COUNT]: which ASCII characters are in short text that something looks
     * for letters in, for example separators. The string with the handle n can only be at n % LETTER_SETS_COUNT. If there is
     * nothing, it is right for the handle 0.
     */
    LETTER_SETS,
    LETTER_SETS_COUNT,
    /**
     * {f64 direction, f64 cos, f64 sin, unused}[TURNS_COUNT]: what "move steps" multiplies with for some directions. The
     * direction is NaN if there is nothing.
     */
    TURNS,
    TURNS_COUNT,
    /** The allocator can use everything from here on. */
    HEAP,

    // Something that a sprite can touch
    /** f64[4]: left, right, bottom, top. Nothing is visible outside of these. */
    LAYER_OUTER: 0,
    /** f64[4]: the bounds that blocks use, which can be a bit too small */
    LAYER_BOUNDS: 32,
    /** f64[6]: inverse matrix */
    LAYER_MATRIX: 64,
    /** f64: what the ghost effect multiplies colors with */
    LAYER_GHOST: 112,
    /** i32: address of the colors, four bytes per pixel */
    LAYER_DATA: 120,
    LAYER_COLUMNS: 124,
    LAYER_ROWS: 128,
    /** i32: 0 or 1 */
    LAYER_KNOWN: 132,
    LAYER_HAS_GHOST: 136,
    LAYER_PREMULTIPLIED: 140,
    LAYER_SIZE: 144,

    // Paused scripts. What the functions of the script saved comes after this header.
    /** i32: index in Store.table */
    SCRIPT_FUNC: 0,
    /** i32: the function's first argument */
    SCRIPT_TARGET: 4,
    /** i32: how many bytes are used, including the header */
    SCRIPT_USED: 8,
    /** i32: address of the end */
    SCRIPT_LIMIT: 12,
    /** i32: index in Store.scripts */
    SCRIPT_ID: 16,
    /** f64: The script has nothing to do before runtime.currentMSecs is this. See WAKE_AT */
    SCRIPT_WAKE_AT: 24,
    SCRIPT_HEADER: 32,

    /** Targets moved or lines were drawn */
    PENDING_CHANGES: 1,
    /** A pen's color was changed without the pen extension */
    PENDING_PEN_COLOR: 2,

    // String table entries
    STRING_SHIFT: 5,
    /** f64: Scratch's conversion to number, 0 for text. Only if STRING_PARSED is set. */
    STRING_NUMBER: 0,
    /** f64: number for comparisons, NaN if it has to be compared as text */
    STRING_COMPARE: 8,
    /** i32: length */
    STRING_LENGTH: 16,
    /** i32: address of UTF-16 characters, or 0 if they are only in JavaScript (store.strings) */
    STRING_CHARS: 20,
    /** i32: address of the TEXT_BUFFER that the characters are in, or 0 */
    STRING_BUFFER: 24,
    /** i32 */
    STRING_FLAGS: 28,
    /** STRING_NUMBER and STRING_COMPARE are filled in */
    STRING_PARSED: 1,
    /** JavaScript's conversion to number is NaN */
    STRING_IS_NAN: 2,
    /** Never garbage */
    STRING_PINNED: 4,
    /**
     * This is exactly how the string's number is written, so storing the number instead only makes a difference for the
     * blocks in text-uses.js.
     */
    STRING_IS_NUMBER: 8,
    /** JavaScript has this string too (store.strings), so its characters must not change */
    STRING_IN_JS: 16,
    /** This string is in SEARCHES or LETTER_SETS, so its characters must not change */
    STRING_IS_REMEMBERED: 32,
    /**
     * The higher bits are a number from store.constantNumber() if the string is known to be equal to that constant, and 0
     * otherwise.
     */
    STRING_CONSTANT_SHIFT: 8,

    // The first string table entry of a range of unused handles
    /** i32 */
    RANGE_END: 16,
    /** i32: next range, 0 if there is none */
    RANGE_NEXT: 20,

    // Space for characters where text can grow without being copied. The characters come after this header.
    /** i32: end of the characters that some string uses */
    BUFFER_USED: 0,
    /** i32: end of the space */
    BUFFER_LIMIT: 4,
    BUFFER_CHARS: 8,

    // Strings with fixed handles. 0 to 255 are the characters. The strings that these and HANDLE_EMPTY stand for never
    // have another handle, so generated code can recognize them without looking at memory.
    HANDLE_EMPTY: 256,
    HANDLE_TRUE: 257,
    HANDLE_FALSE: 258,
    /** The text of the integer n from 10 to SMALL_INTEGERS - 1 has the handle n + HANDLE_INTEGERS. */
    HANDLE_INTEGERS: 249,
    SMALL_INTEGERS: 1024,
    FIRST_FREE_HANDLE: 249 + 1024,

    // List headers
    /** i32: address of the first item */
    LIST_DATA: 0,
    /** i32: number of items. 0 if the list is in JavaScript */
    LIST_LENGTH: 4,
    /** i32: number of items that there is space for, starting from the first item */
    LIST_CAPACITY: 8,
    /** i32: 1 if the items currently are in a JavaScript array */
    LIST_IN_JS: 12,
    /** i32: address of the allocation */
    LIST_BASE: 16,
    /** i32: index in store.lists */
    LIST_OWNER: 20,
    /** i32: 1 if text could have been put into the list since the last garbage collection, see Marker.markLists() */
    LIST_CHANGED: 24,
    /**
     * i32: a number that no other list had, for finding results in SEARCHES. Everything that changes items sets it to 0,
     * except for adding some at the end. Also see Store.getListVersion().
     */
    LIST_SEARCHES: 28,
    /**
     * i32: goes up when something searches many items, and starts again when LIST_SEARCHES changes. Negative if
     * ListIndex can't be used.
     */
    LIST_SCANS: 32,
    LIST_SIZE: 40,

    // Targets
    /** i32: index in store.targets */
    TARGET_INDEX: 0,
    /** i32: next target in the list of DIRTY_TARGETS */
    TARGET_NEXT_DIRTY: 4,
    /** The properties of WasmRenderedTarget. All f64 if nothing else is said. */
    TARGET_PROPERTIES: 8,
    TARGET_X: 8,
    TARGET_Y: 16,
    /**
     * Going to a position is quick if its absolute value is at most this: nothing has to be fenced, and nobody but the
     * pen needs to know about it. -Infinity if that isn't known.
     */
    TARGET_REACH_X: 24,
    TARGET_REACH_Y: 32,
    /** i32: DIRTY_* bits */
    TARGET_DIRTY: 40,
    /** i32: 1 if onTargetMoved is not null. If TARGET_REACH_X is not -Infinity, it is the one of the pen. */
    TARGET_LISTENER: 44,
    TARGET_DIRECTION: 48,
    /** Direction that the next two are for */
    TARGET_TURNED: 56,
    TARGET_COS: 64,
    TARGET_SIN: 72,
    TARGET_SIZE: 80,
    TARGET_COSTUME: 88,
    /** i32: 0 or 1 */
    TARGET_VISIBLE: 96,
    /** i32: 0 or 1 */
    TARGET_DRAGGING: 100,
    /** i32: 1 if everything below is valid and the pen blocks can be done in WebAssembly */
    PEN_READY: 104,
    /** i32: 0 or 1 */
    PEN_DOWN: 108,
    /** i32: 0 or one of PEN_LAZY_* */
    PEN_IS_LAZY: 112,
    /** i32: 0xAARRGGBB of the last "set pen color to" if PEN_IS_LAZY is PEN_LAZY_PARAMS */
    PEN_SOURCE: 116,
    PEN_DIAMETER: 120,
    /** f64[4]: red, green, blue, alpha from 0 to 1 */
    PEN_COLOR4F: 128,
    PEN_COLOR: 160,
    PEN_SATURATION: 168,
    PEN_BRIGHTNESS: 176,
    PEN_TRANSPARENCY: 184,
    PEN_SHADE: 192,
    /** f64[4]: from Drawable.getFenceShape */
    FENCE_WIDTH: 200,
    FENCE_HEIGHT: 208,
    FENCE_X: 216,
    FENCE_Y: 224,
    /** i32: 1 if these are valid and the Drawable is where x and y say. Then TARGET_REACH_X isn't -Infinity. */
    FENCE_READY: 232,
    /**
     * i32: 1 if WebAssembly can change this target by itself: nobody but the pen has to know about each change, and no
     * extension replaced something.
     */
    TARGET_SIMPLE: 236,
    /** i32: address of the sprite's costumes. 0 if not known or if the Drawable has another skin than the costume. */
    TARGET_COSTUMES: 240,
    /** i32: 1 if the Drawable is where x and y say, apart from what flush() still has to do */
    TARGET_IN_PLACE: 244,
    /** i32: ROTATION_* */
    TARGET_ROTATION_STYLE: 248,
    /** i32: 1 if there certainly is no text bubble that "show" and "hide" have to care about */
    TARGET_IS_SILENT: 252,
    /** Direction that the next two are for */
    TARGET_ROTATED: 256,
    /** f32: parts of the Drawable's rotation matrix */
    ROTATION_COS: 264,
    ROTATION_SIN: 268,
    /** f64[7]: in the order of EFFECTS in motion.js. Only valid if TARGET_DIRTY has the bit for it. */
    TARGET_EFFECTS: 272,
    /**
     * i32: 1 if WebAssembly can stamp this target: the Drawable has nothing unusual, its convex hull is unknown, and the
     * effects below are valid.
     */
    TARGET_CAN_STAMP: 328,
    /**
     * i32: address of {i32 how many, unused, f64[2][] points}, the convex hull that the Drawable has. 1 stands for the width
     * and height of the skin, and 0, 0 is its middle. If this is 0, only JavaScript knows whether the target touches the edge.
     */
    TARGET_HULL: 332,
    /** Same as the 8 words from EFFECTS to MOSAIC in scratch-render's StampBuffer: i32 with bits, and then f32[7] */
    TARGET_STAMP_EFFECTS: 336,
    /**
     * i32: 1 if WebAssembly knows how large this target is for touching blocks, and the Drawable is visible if this is, apart
     * from what flush() still has to do. Then TARGET_COSTUMES isn't 0.
     */
    TARGET_CAN_TOUCH: 368,
    /** i32: changes when the sprite gets another name or is deleted. See spriteExists() in motion-functions.js */
    TARGET_NAME_VERSION: 372,
    TARGET_PROPERTIES_END: 376,
    /** i32[TARGET_CHUNKS]: addresses of more variables */
    TARGET_CHUNK_POINTERS: 376,
    TARGET_CHUNKS: 16,
    /** Variables start here */
    TARGET_VARIABLES: 440,

    DIRTY_POSITION: 1,
    /** Direction or size */
    DIRTY_DIRECTION: 2,
    DIRTY_COSTUME: 4,
    /**
     * Costumes with different skins were used since the last update, or it was hidden and shown. The last state can be
     * the same as the first one.
     */
    DIRTY_SHAPE: 8,
    DIRTY_VISIBLE: 16,
    /** The bits for the other effects follow */
    DIRTY_EFFECT: 32,
    /** All effects, also those that extensions added */
    DIRTY_CLEARED: 32 << 7,

    ROTATION_ALL_AROUND: 0,
    ROTATION_NONE: 1,
    ROTATION_LEFT_RIGHT: 2,

    // The costumes of a sprite
    /** i32 */
    COSTUMES_COUNT: 0,
    /**
     * i32: address of {i32 handle, f64 index}[], and how many of them there are minus 1. This remembers which costume a text
     * switches to. The handle is 0 if there is nothing.
     */
    COSTUMES_NAMES: 4,
    COSTUMES_NAMES_MASK: 8,
    COSTUME_NAME_SIZE: 16,
    /** The costumes start here */
    COSTUMES_FIRST: 16,
    COSTUME_SIZE: 80,
    /** f64: size of the skin */
    COSTUME_WIDTH: 0,
    COSTUME_HEIGHT: 8,
    /** f64: from the middle of the skin to the rotation center */
    COSTUME_X: 16,
    COSTUME_Y: 24,
    /** i32: value of SKIN_VERSION when this was written. 0 if it never was. */
    COSTUME_VERSION: 32,
    /** i32: ID of the skin */
    COSTUME_SKIN: 36,
    /** i32: handle of the name, or 0 */
    COSTUME_NAME: 40,
    /** f64: it has a texture if the scale is above the first one and at most the second one. See getStampRange */
    COSTUME_STAMP_LOW: 48,
    COSTUME_STAMP_HIGH: 56,
    /**
     * f64: touching blocks don't make a texture for sizes above the first one and up to the second one. The first one is
     * Infinity if that isn't known.
     */
    COSTUME_TOUCH_LOW: 64,
    COSTUME_TOUCH_HIGH: 72,

    // A sprite that something asks about, see touching.js
    /** i32: how many targets it has, or -1 if that isn't known */
    TOUCHING_SPRITE_COUNT: 0,
    /** i32: address of i32[] with their addresses */
    TOUCHING_SPRITE_LIST: 4,
    /** i32: The mask is right while TOUCHING_STATE is this. 0 if there is none. */
    TOUCHING_SPRITE_STATE: 8,
    /** i32: address of u8 for the pixel 0, 0 of the stage in the mask, and how many pixels are in a row */
    TOUCHING_SPRITE_ORIGIN: 12,
    TOUCHING_SPRITE_WIDTH: 16,
    /** i32: how many questions were answered with the mask since JavaScript set this to 0 */
    TOUCHING_SPRITE_ANSWERS: 20,
    /** f64[4]: left, right, bottom, top. Nothing is touched outside of these. */
    TOUCHING_SPRITE_BOUNDS: 24,
    /** i32: the target that can use the mask. If that is one of the targets in the mask, it would find itself. */
    TOUCHING_SPRITE_ASKER: 56,
    TOUCHING_SPRITE_SIZE: 64,

    /** Each pen line is 10 f32 like in scratch-render's PenSkin */
    PEN_LINE_SIZE: 40,
    PEN_LINES: 1024,

    /** See StampBuffer in scratch-render. All other bytes are 0. */
    STAMP_SIZE: 80,
    STAMPS: 1024,
    STAMP_SKIN: 0,
    STAMP_LINES_BEFORE: 4,
    STAMP_DIRECTION: 8,
    STAMP_X: 16,
    STAMP_Y: 20,
    STAMP_SCALE_X: 24,
    STAMP_SCALE_Y: 28,
    STAMP_EFFECTS: 32,
    /** Entries of the table that remembers colors, see penColorEntry */
    PEN_COLORS: 2048,
    /**
     * Value of PEN_IS_LAZY: color, saturation, brightness and shade are old, and have to be calculated from PEN_SOURCE.
     * Most projects never use them after setting the color.
     */
    PEN_LAZY_PARAMS: 1,
    /**
     * Value of PEN_IS_LAZY: PEN_COLOR4F is old, and has to be calculated from color, saturation, brightness and
     * transparency. Many projects set all of them before they draw something.
     */
    PEN_LAZY_COLOR4F: 2,
    PEN_COLOR_SIZE: 64,
    /** i32: 0xRRGGBB + 1, or 0 if there is nothing */
    PEN_COLOR_KEY: 0,
    /** i32: the color after Scratch converted it to HSV and back, which changes some colors a bit */
    PEN_COLOR_DRAWN: 4,
    /** f64[3]: color, saturation, and brightness from 0 to 100 */
    PEN_COLOR_HSV: 8,
    /** f64[3]: result of hsvFactors */
    PEN_COLOR_FACTORS: 32,

    /** Size of the first one. See chunkSize() in store.js */
    CHUNK_SIZE: 512
};
