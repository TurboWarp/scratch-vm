// @ts-check

/**
 * @fileoverview Where things are in the memory shared by JavaScript and generated WebAssembly.
 *
 * Every Scratch value is a 64 bit float. Numbers are themselves. Everything else is a NaN whose upper half is one
 * of the tags below, and whose lower half says what it is. NaNs made by calculations never look like that.
 */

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
    /** i32: iterations until loops call check() */
    BUDGET: 8,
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
    /** i32: where the space for characters ends */
    TEXT_END: 56,
    /** i32: end of the unused handles that start with FREE_HANDLE */
    FREE_HANDLES_END: 60,
    /** f64[MAX_ARGS]: arguments for JavaScript functions */
    ARGS: 64,
    MAX_ARGS: 256,
    /** f64: runtime.currentMSecs */
    NOW: 40,
    /** f64, f64, i32: the mouse */
    MOUSE_X: 2112,
    MOUSE_Y: 2120,
    MOUSE_DOWN: 2128,
    /** i32: how many random numbers are left in RANDOM_NUMBERS */
    RANDOM_LEFT: 2136,
    /** f64[RANDOM_COUNT] */
    RANDOM_NUMBERS: 3072,
    RANDOM_COUNT: 64,
    /** i32: address of the script that the scheduler is running, 0 if it is Store.currentScript */
    CURRENT: 2144,
    /** i32: not 0 if something changed that only the sequencer can deal with, see scheduler.js */
    EVENT: 2148,
    /** i32: same as runtime.redrawRequested */
    REDRAW: 2152,
    // More results of the scheduler's runPasses(), all i32
    PASSES: 2156,
    PASS_INDEX: 2160,
    PASS_STATUS: 2164,
    /** f64: NOW when the current thread should run again */
    WAKE_AT: 48,
    /** i32: 1 if the extension block that just started a branch is a loop. RESULT has the branch's number. */
    BRANCH_IS_LOOP: 2140,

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
    /** f64: PenSkin.renderQuality */
    PEN_QUALITY: 2200,
    /** f64 */
    PEN_SIZE_MIN: 2208,
    /** f64 */
    PEN_SIZE_MAX: 2216,
    /** f64: half the size of the stage */
    STAGE_RIGHT: 2248,
    STAGE_TOP: 2256,
    /** i32: 1 if the renderer doesn't round positions */
    HIGH_QUALITY: 2264,
    /** f64[3]: result of colorToHsv */
    HSV: 2224,
    /** f64[1280]: sinTable from tw-trig.js */
    SIN_TABLE: 4096,
    /** f64[POWERS * 2 + 1]: 10 to the power of -POWERS to POWERS */
    POWER_TABLE: 4096 + (1280 * 8),
    POWERS: 32,
    HEAP: 4096 + (1280 * 8) + (72 * 8),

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
    /** f64: The script has nothing to do before runtime.currentMSecs is this. */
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
    /** STRING_IS_CANONICAL is certain */
    STRING_CHECKED: 8,
    /** Exactly the text that its number is converted to. Only if STRING_CHECKED is set. */
    STRING_IS_CANONICAL: 16,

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
    LIST_SIZE: 32,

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
    /**
     * i32: 1 if color, saturation, brightness and shade are old, and have to be calculated from PEN_SOURCE. Most
     * projects never use them after setting the color.
     */
    PEN_IS_LAZY: 112,
    /** i32: 0xAARRGGBB of the last "set pen color to" if PEN_IS_LAZY */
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
    TARGET_PROPERTIES_END: 240,
    /** i32[TARGET_CHUNKS]: addresses of more variables */
    TARGET_CHUNK_POINTERS: 256,
    TARGET_CHUNKS: 16,
    /** Variables start here */
    TARGET_VARIABLES: 320,

    DIRTY_POSITION: 1,
    DIRTY_DIRECTION: 2,

    /** Each pen line is 10 f32 like in scratch-render's PenSkin */
    PEN_LINE_SIZE: 40,
    PEN_LINES: 1024,
    /** Entries of the table that remembers colors, see penSetColor */
    PEN_COLORS: 4096,

    /** Size of the first one. See chunkSize() in store.js */
    CHUNK_SIZE: 512
};
