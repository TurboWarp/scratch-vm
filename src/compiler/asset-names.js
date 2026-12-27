// @ts-check

/**
 * @fileoverview Blocks treat a number and its text differently if that text is the name of a costume or sound, so the
 * compiler has to know all of those names. Projects can have thousands.
 */

/**
 * @typedef CachedNames
 * @property {any[]} all Names of everything when this was made, to find out whether something changed
 * @property {Set<string>} special
 */

/** @type {WeakMap<object, CachedNames>} By runtime */
const cache = new WeakMap();

/**
 * @param {any} runtime
 * @param {(asset: {name: string}) => boolean} callback Called with all costumes and sounds until it returns false
 */
const forEachAsset = (runtime, callback) => {
    for (const target of runtime.targets) {
        if (!target.isOriginal) continue;
        const {costumes, sounds} = target.sprite;
        for (let i = 0; i < costumes.length; i++) if (!callback(costumes[i])) return;
        for (let i = 0; i < sounds.length; i++) if (!callback(sounds[i])) return;
    }
};

/**
 * @param {any} runtime
 * @returns {Set<string>} Names of costumes and sounds that could be the text of a number, "true", or "false". The same
 * object as last time if no name has changed.
 */
const getSpecialNames = runtime => {
    const cached = cache.get(runtime);
    if (cached) {
        const {all} = cached;
        let i = 0;
        let isSame = true;
        // Usually these are the same strings, and then comparing them doesn't look at their characters.
        forEachAsset(runtime, ({name}) => (isSame = i < all.length && all[i++] === name));
        if (isSame && i === all.length) return cached.special;
    }

    /** @type {any[]} */
    const all = [];
    /** @type {Set<string>} */
    const special = new Set();
    forEachAsset(runtime, ({name}) => {
        all.push(name);
        if (/^[-0-9Itf]/.test(name)) special.add(name);
        return true;
    });
    cache.set(runtime, {all, special});
    return special;
};

module.exports = getSpecialNames;
