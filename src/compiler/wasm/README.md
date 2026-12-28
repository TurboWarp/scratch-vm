# WebAssembly backend

This folder turns scripts into WebAssembly instead of JavaScript. It is used if `vm.setCompilerOptions({wasm: true})`
was called. If the option is off, these files are loaded, but nothing in them runs.

It starts from the same intermediate representation (IR) as `jsgen.js`, after the optimizer. If a script has something
that is not possible here, `compileToWasm()` returns null and that script becomes JavaScript. Both kinds of scripts
can run in the same project, because variables, lists and sprites look the same to all JavaScript code.

Why this is faster than JavaScript:

- Numbers, text, lists and sprites are in one memory, so there are no objects to allocate, check and collect.
- Loops know which variables are whole numbers, and don't have to check that again and again.
- Moving sprites, drawing with the pen and changing costumes only writes to memory. The renderer hears about it once.
- Scripts run many times per frame without going through the sequencer each time.

## Files

| File | What it does |
| --- | --- |
| `index.js` | Entry point: compiles a script and makes its other versions when they are needed |
| `wasmgen.js` | The code generator. `WasmGenerator` makes a module, `FunctionGenerator` one function in it |
| `analysis.js`, `loops.js`, `facts.js` | What scripts do to variables, what to guess about them, and what is certain |
| `merge.js` | Makes one calculation from blocks that change the same variable one after another |
| `text-uses.js` | Finds out where a project could tell a number from its text |
| `encoder.js` | Writes the binary format. `op` has all instructions |
| `layout.js` | All addresses, offsets, tags and flags, usually imported as `L` |
| `values.js`, `target-code.js` | Small pieces of code that many functions need |
| `functions.js`, `text.js`, `trig.js` | Functions written in WebAssembly: conversions, comparisons, lists, text, sine |
| `motion-functions.js`, `pen-functions.js` | The same for sprites and the pen |
| `sensing.js`, `touching.js`, `own-shape.js` | Touching colors, touching sprites and the mouse, and the pixels of the sprite that asks |
| `blocks.js` | Blocks and small functions that are JavaScript |
| `motion.js`, `motion-helpers.js`, `target.js` | The JavaScript side of sprites: when to tell the renderer, slow cases, the class for targets |
| `store.js` | Owner of the memory: strings, variables, lists, targets, garbage collection |
| `allocator.js`, `text-memory.js`, `mark.js` | Parts of that: space for anything, space for characters, finding strings that are used |
| `list-index.js` | Where values are in long lists that are searched often |
| `variables.js`, `list-proxy.js` | What JavaScript sees when it uses variables and lists |
| `environment.js`, `sites.js` | What modules import, and blocks that can pause |
| `running-script.js`, `scheduler.js` | Running scripts one at a time, and many at once |

## From the IR to a module

1. `WasmGenerator` gets the script and all custom blocks that it uses. `Analysis` finds out what each of them reads,
   writes and whether it can pause.
2. Each one becomes a function (`FunctionGenerator`). Small custom blocks are written directly into their caller. The
   first parameter is always the address of the target, which is why all clones share one module.
3. Code is a tree of nested arrays that contain bytes and objects from `op`. `[op.get(0), op.f64load(L.TARGET_X)]`
   loads the x position of the target in the parameter 0. Nothing is written until `Module.encode()`.
4. `func.generator.use('name')` adds a function from `functions.js` and so on to the module, and `js('name')` imports
   one from `blocks.js`. Functions written in WebAssembly are only encoded once per project (`Template`).
5. `environment.js` makes the imports. `compileToWasm()` makes the instance and returns a `WasmScript`, which has the
   same interface as `CompiledScript`.

Inputs are compiled by the type that is needed: `number()` leaves an f64, `boolean()` an i32, `string()` a handle, and
`value()` anything as f64. Variables stay in local variables (`VariableState`) and are written to memory before
something else could look at them (`prepareFor()`).

`idle-compiler.js` compiles scripts and moves lists to memory in idle time after a project was loaded.

## Values

Every value is a 64 bit float (`layout.js`):

- Numbers are themselves.
- Everything else is a NaN. Its upper half is `TAG_STRING`, `TAG_BOOLEAN` or `TAG_OBJECT`. Its lower half is the
  handle of a string, 0 or 1, or the handle of something from an extension, like an object or null.
- NaNs from calculations have another upper half, so they are numbers.

A value is a number exactly if `x === x`, or if it is a NaN without a tag. JavaScript engines can change the bits of a
NaN, so **never pass a value through JavaScript as a number**. Use `storeArg()` and `arg()`, `Store.read()` and
`Store.write()`, or integers to copy it.

## Memory

`layout.js` describes everything. There is:

- Fixed addresses below `HEAP`: settings, the mouse, the state of the scheduler, arguments (`ARGS`), the result of a
  call (`RESULT`), and small tables that remember results.
- The string table, blocks of characters, items of lists, targets, paused scripts, costumes, pen lines and stamps.
  They come from `Allocator` and can be anywhere.

A target has its properties (`TARGET_*`, `PEN_*`) at fixed offsets, followed by its variables and the headers of its
lists. All clones of a sprite have the same layout. Variables that are added later go to additional chunks.

The memory can grow whenever something is allocated. **Then all typed arrays are replaced.** Don't keep `store.F64`
and the others in a local variable while something calls `alloc()`, `string()`, `write()` or `moveListToWasm()`.

## Strings and garbage collection

A string has a handle, its index in the string table and in `store.strings`. The table entry has the length, the
number that the text stands for (filled in when it is needed for the first time), and the address of its characters.
The characters can be in memory, in JavaScript, or in both.

- Some handles are fixed: single characters below 256, the empty string, `true`, `false`, and whole numbers up to
  1023. These strings never have another handle.
- Text that grows (`set x to (join x letter)`) has space after it and is changed in place, but only if nothing else
  can have the same handle. `STRING_IN_JS` and `STRING_IS_REMEMBERED` mean that something else depends on the
  characters.
- A few tables remember things about handles or texts: the text of numbers, results of "item # of", letters in short
  text. `Store.forgetHandles()` empties them.

`Store.collect()` finds strings that nobody uses. It looks at variables, lists, saved scripts and `RESULT` (`Marker`),
frees the other handles, and moves characters if a block is nearly empty. It doesn't know what is in local variables.
So it only runs when no script is running, or when the only one has just saved its local variables. That's why loops
call `check()` from time to time, which can ask the script to pause and go on immediately (`isInternalPause`).

## Lists

A list has a header (`LIST_*`) and its items next to each other, so items are found without a call. There is space
before and after them, which makes queues fast.

JavaScript can also use them. `WasmList.value` has two ways to do that:

- Move all items to an array. The next script that needs the list moves them back. `leaveMemory()` keeps the old copy
  for some time, so only items that changed have to be written.
- Return a `Proxy` that works on the memory (`list-proxy.js`), if the list is long and the block only uses a few of
  its items. The store remembers what each block did with each list.

Use `peek()` in the VM if you only want to read a list. It never moves anything.

Lists from project files often contain text like "0.500000". It is stored as a number if no block looks at the
characters. `_original` still has the text, and JavaScript gets it from there.

## Numbers and text

Text is much slower than numbers. Most blocks can't tell "5" from 5, so `text-uses.js` finds out which variables,
lists and arguments can get to a block that can, for example "switch costume to", "letter of", or a block from an
extension. All others store numbers. If a block is added that needs text, scripts are compiled again.

## Pausing

A WebAssembly function can't stop in the middle, so functions that can pause do this (see the header of `wasmgen.js`):

1. Every place where a function can pause has a number. To pause, it saves this number and its local variables in a
   frame and returns `STATUS_PAUSED`. Its caller does the same, up to the script.
2. `RunningScript.next()` calls the function with 1 as second parameter. It loads its frame, jumps to the place, and
   calls the next function in the same way.

To make the jump possible, a stack of blocks is a list of pieces ("atoms"). At the start of each stack, a jump goes to
the piece with the right place.

`STATUS_IDLE` means that the script only found out that it still has to wait. If all scripts are idle, nothing can
happen in the rest of the frame.

Blocks that can pause for reasons only JavaScript knows (promises, `util.yield()`) are "sites", see `sites.js`. A
generator does the waiting, and the script asks it each time it is resumed.

## Guesses and versions

In blocks that run without screen refresh, a function guesses that variables used as an index are whole numbers, and
that variables which were numbers stay numbers (`loops.js`). This is checked when the function and its loops start,
and after pauses (`settle()`). Inside of the loop they are integers.

There are up to four kinds of versions of a function, compiled when they are needed for the first time:

- The normal one, with guesses, that can pause but not resume. Being able to jump into a loop would make it slower.
- One that can resume (`resume` in the imports).
- One without guesses. If a guess is wrong, the function saves its frame like for a pause and calls this version.
- If guesses were wrong many times, `noteWrongGuesses()` finds out which, and another version without only these is
  made.

All versions have the same places and frames, so any of them can go on where another one stopped.

## Scheduler and batches

`Sequencer.stepThreads()` runs all threads, several times per frame if nothing was redrawn. `scheduler.js` has a small
module that does the same with function pointers:

- `run()` runs all threads again and again until something happens that only JavaScript can deal with (an event), a
  redraw is requested, or the time is over.
- `runBatch()` runs many threads once, for example hundreds of clones that all start.

Everything that starts, stops or changes threads has to call `store.noteEvent()`. While these are running,
`sequencer.activeThread` is old. Call `store.syncThread()` before something needs it.

## Sprites and the pen

WebAssembly writes to the target and adds it to the list of dirty targets. Pen lines and stamps go to buffers.
`motion.flush()` passes all of that on. It has to run before anything can look at the renderer. Blocks in `blocks.js`
do that automatically unless they have `ignoresMotion`.

Extensions can replace functions like `RenderedTarget.prototype.setXY`. `motion.js` has lists of all functions that
WebAssembly does the work of, and looks for replacements before each frame. **If your code does the work of another
function, add that function there.** Then `noteForeignCode()` makes all scripts use JavaScript for sprites.

## What still goes through JavaScript

- Blocks from extensions and addons, and other blocks in the compatibility layer, like most sound blocks.
- Starting and stopping scripts, clones, and broadcasts. They change lists of threads and targets that extensions can
  see.
- The first questions about pixels. The renderer has the data and good ideas for not looking at all of it. If the same
  sprite asks again after moving, that is answered here (`sensing.js`, `touching.js`). Sprites that are far away from each
  other don't need pixels.
- "go to layer", rotation styles, "if on edge, bounce", clearing the pen, backdrops, "say" and "think", showing and
  hiding monitors. They are rare, or most of their time is spent somewhere else.
- `tan`, `asin`, `ln` and so on. Browsers must agree with JavaScript on the last digit. Sine and cosine are here
  because Scratch rounds them, so only results that are close to the middle need JavaScript.
- Rare conversions: text with characters that are not ASCII, numbers with more than 18 digits, values from extensions.
- The date, username, answer, and the backdrop.

## Differences to the JavaScript backend

Projects do the same with both. These are the only known differences:

- Text that is a number can be stored as that number, if no block in the project can tell. Extensions that read
  `variable.value` and saved projects can contain 5 instead of "5". If all blocks only calculate with it, "1.50" can
  become 1.5 too.
- `list.value` can be a `Proxy`. It behaves like an array and `Array.isArray()` is true, but `structuredClone()` and
  `postMessage()` don't accept it. Copy it with `slice()`.
- `x`, `size`, `visible`, `value` and so on are accessors in the prototype, so `Object.keys()` doesn't find them.
  `JSON.stringify()` of a variable does.
- An index of 2<sup>32</sup> or more is not an item. In JavaScript it wraps around, so 4294967297 is the first item.
- If an input deletes all items of a list that the same block uses, the block uses the list as it is after that.
  JavaScript already has the old array.
- The duration of "wait" can be a custom block that waits too. In JavaScript that is an error.
- If a sprite is deleted while another one glides to it, the other one finishes gliding. In JavaScript it stops there.
- "costume name of (sprite)" is an error in JavaScript after the sprite was deleted, which stops the script. Here it can be 0.
- Each script counts by itself how often it checks whether it is stuck, so the warp timer can stop it a few iterations
  earlier or later. A loop that only deletes items from a list is done at once and never checks it.
- `Math.random()` is called 64 times at once, unless something replaced it.
- Recursion without an end stops at another depth. If an error stops a script, variables that it changed directly
  before can have their old value.
- `thread.generator` is a `RunningScript`. It has `next()`, but is not a generator.

## Finding mistakes

**Read the generated code.** `WASM_FUNCTIONS=. node --require ./test/fixtures/wasm-disassemble.js something.js` prints
all functions while something runs. WASM_FUNCTIONS is a regular expression for their names, which are like `script0`
and `block1_jump`. Browsers show these names in profiles and errors. The number in `f64load(16)` is an offset from
`layout.js`.

**Look at the log** for `wasm: compiling to JavaScript instead because of`. A mistake in the generator looks like this
too, and the project still works, only slower.

**Make rare things happen.** These properties of the store are only for tests:

- `loopBudget = 1` and `restartAlways = true`: loops pause and go on in each iteration.
- `shouldCollect = () => store.stringsMade > 0`: garbage is collected all the time.
- `maxWrongGuesses = 1`: another version is made after the first wrong guess.
- `maximumBudget = 0` and `moveBudget = 0`: extensions always get a proxy for a list.

If something only goes wrong with garbage collection, a handle is probably in a place that `Marker` doesn't look at,
or a table that remembers handles isn't emptied.

**Tests:**

- `test/fixtures/wasm-compare.js` runs a small project with both backends and compares everything after each frame.
  `test/integration/tw_wasm.js` has many of them, and does each one also with most of these properties set.
- `node test/fixtures/wasm-fuzz.js 1 1000` does the same with random projects. Run this after each change.
- `test/unit/tw_wasm_*.js` compares single functions with their JavaScript equivalent.
- `npm run test:wasm` runs all normal integration tests with this backend.

## Adding a block

Blocks that have no opcode in the IR run in the compatibility layer, and nothing has to be done here. For others,
"move steps" is a complete example. A block works after the steps 1 and 2. The rest makes it faster.

1. **JavaScript.** Add it to `stacked` (or `inputs`) in `blocks.js`:

   ```js
   [StackOpcode.MOTION_STEP]: {
       args: [['steps', 'n']],
       make: ({runtime, target}) => (T, steps) => runtime.ext_scratch3_motion._moveSteps(steps, target(T))
   }
   ```

   `args` are the names of the inputs in the IR and their types. If the block can read or change variables, or run
   other scripts, `touches` has to say so. For this one, that is only the case if an extension listens for moving
   sprites, and blocks whose name starts with "motion" get `moves` for that.

2. **Text.** If the block can tell 5 from "5", add its input to `SENSITIVE_INPUTS` in `text-uses.js`. **Without this,
   results are wrong.** If it only uses the number, add it to `NUMBER_INPUTS` (`'motion_movesteps STEPS'`). Without
   this, lists and variables used for it keep their text and are slower.

3. **WebAssembly.** Write a function in `motion-functions.js`. If it can't do something, it calls a function whose
   name ends with `Slow`, and stops if that did everything:

   ```js
   moveSteps: {
       params: [I32, F64], results: [],
       make: m => [
           self, op.i32load(L.TARGET_SIMPLE), op.i32eqz,
           op.ifUnlikely(VOID, [
               self, op.get(1), op.call(m.js('moveStepsSlow')), op.i32eqz, op.if(VOID, op.return)
           ]),
           // ... calculate the new position
           op.call(m.use('setXY'))
       ]
   }
   ```

4. **Slow cases.** Add `moveStepsSlow` to `motion-helpers.js`. It prepares what is missing and returns 1, or runs the
   normal implementation and returns 0.

5. **Use it.** Add the block to `stacked` in `motion-functions.js`. If this returns null, `blocks.js` is used.

   ```js
   [StackOpcode.MOTION_STEP]: (func, {inputs: {steps}}) => [
       self, func.number(steps), op.call(func.generator.use('moveSteps'))
   ]
   ```

   Blocks that have nothing to do with sprites go to `stacked()`, `numberCode()`, `booleanCode()`, `string()` or
   `value()` in `wasmgen.js`.

6. **Extensions.** The function does the work of `_moveSteps`, so that is in `MOTION_FUNCTIONS` in `motion.js`.

7. **Tests.** Compare the function with the JavaScript version in `test/unit/tw_wasm_motion.js`, including NaN, -0,
   Infinity and odd text. Add the block to `test/fixtures/wasm-fuzz.js`, and run it.
