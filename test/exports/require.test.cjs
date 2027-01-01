const assert = require('assert');
const { composeMiddleware, createLoggingMiddleware, findConfigPath, openFileSource, parseConfig, registerTools } = require('@mcp-z/server');

describe('exports .cjs', () => {
  it('named exports resolve', () => {
    for (const fn of [findConfigPath, parseConfig, registerTools, composeMiddleware, createLoggingMiddleware, openFileSource]) assert.equal(typeof fn, 'function');
  });

  it('openFileSource loads the ESM-only request-filtering-agent from CJS and refuses a private address', async () => {
    await assert.rejects(openFileSource('http://127.0.0.1:9/', {}), /not a public one/);
  });
});
