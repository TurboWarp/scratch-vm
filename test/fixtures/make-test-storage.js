const fs = require('fs');
const path = require('path');
const ScratchStorage = require('@turbowarp/scratch-storage');

const ASSETS = path.join(__dirname, 'assets');

/**
 * @returns {ScratchStorage} Storage that loads assets from test/fixtures/assets.
 */
const makeTestStorage = function () {
    const storage = new ScratchStorage();
    storage.addHelper({
        load: (assetType, assetId, dataFormat) => fs.promises.readFile(path.join(ASSETS, `${assetId}.${dataFormat}`))
            .then(
                data => storage.createAsset(assetType, dataFormat, new Uint8Array(data), assetId),
                err => {
                    if (err.code === 'ENOENT') {
                        return null;
                    }
                    throw err;
                }
            )
    });
    return storage;
};

module.exports = makeTestStorage;
