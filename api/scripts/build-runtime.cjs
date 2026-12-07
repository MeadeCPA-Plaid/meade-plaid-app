// The existing CommonJS handlers require these ESM-only packages.
// Place compatible builds beside the handlers for the VM's Node 18 runtime.
const { buildSync } = require('esbuild');
for (const name of ['archiver', 'jose']) {
    buildSync({
        entryPoints: [require.resolve(name)],
        outfile: `dist/node_modules/${name}/index.js`,
        platform: 'node',
        target: 'node18',
        format: 'cjs',
        bundle: true,
    });
}
