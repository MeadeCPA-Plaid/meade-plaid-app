const { TestEnvironment } = require('jest-environment-node');
const { PGlite } = require('@electric-sql/pglite');

// Load the PostgreSQL WebAssembly engine in Node's native module context.
module.exports = class PostgresEnvironment extends TestEnvironment {
    async setup() {
        await super.setup();
        this.global.testDb = await PGlite.create();
    }

    async teardown() {
        await this.global.testDb.close();
        await super.teardown();
    }
};
