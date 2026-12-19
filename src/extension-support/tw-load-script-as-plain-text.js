// Based on https://github.com/webpack-contrib/worker-loader/tree/v2.0.0

module.exports.pitch = function (request) {
    this.cacheable(false);
    const callback = this.async();
    const {EntryPlugin} = this._compiler.webpack;
    const compiler = this._compilation.createChildCompiler('extension worker', {});
    new EntryPlugin(this.context, `!!${request}`, 'extension worker').apply(compiler);
    compiler.runAsChild((err, entries, compilation) => {
        if (err) return callback(err);
        const file = Array.from(entries[0].files).find(name => name.endsWith('.js'));
        const source = `module.exports = ${JSON.stringify(compilation.assets[file].source())};`;
        return callback(null, source);
    });
};
