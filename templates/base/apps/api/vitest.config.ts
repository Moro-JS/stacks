import { defineConfig } from 'vitest/config';

// Runs the api's own tests and the server tests of every installed module. `<pm> test` (which
// calls "morojs-stacks test") prepares the test database and sets TEST_DATABASE_URL; this
// refuses to run without it, so the tests can never clear the project's own database.
const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error('TEST_DATABASE_URL is not set. Run the tests with "npm test" or "pnpm test".');
}

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', '../../modules/*/server/tests/**/*.test.ts'],
    // Modules share one database, so their files must not interleave.
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    env: { DATABASE_URL: url, NODE_ENV: 'test' },
  },
});
