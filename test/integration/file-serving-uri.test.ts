import { createFileServingRouter, getFileUri, reserveFile, writeFile } from '@mcp-z/server';
import assert from 'assert';
import express from 'express';
import { existsSync, mkdirSync, readdirSync } from 'fs';
import { safeRmSync } from 'fs-remove-compat';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { type LoopbackServer, listenLoopback } from '../lib/listen-loopback.ts';

describe('getFileUri http round-trip', () => {
  let testDir: string;
  let server: LoopbackServer;

  beforeEach(async () => {
    testDir = resolve('.tmp', `uri-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
    server = await listenLoopback();
    const app = express();
    app.use('/files', createFileServingRouter({ resourceStoreUri: pathToFileURL(testDir).href }, { contentType: 'application/octet-stream' }));
    server.mount(app);
  });

  afterEach(async () => {
    await server.close();
    if (existsSync(testDir)) safeRmSync(testDir, { recursive: true, force: true });
  });

  const names = ['plain.txt', 'with space.txt', 'hash#tag.txt', 'what?.txt', '100%.txt', 'percent%20literal.txt', 'ünï 日本.txt', 'all of # ? % é.txt', "q'(1)!*.txt"];

  const windowsForbidden = /[<>:"|?*]/;
  const transport = () => ({ type: 'http' as const, port: server.port });

  for (const name of names) {
    it(`fetches ${JSON.stringify(name)} with the URI from getFileUri`, async function () {
      const config = { resourceStoreUri: pathToFileURL(testDir).href };
      const uriConfig = { ...config, baseUrl: `http://127.0.0.1:${server.port}`, endpoint: '/files' };

      const { storedName } = await reserveFile(name, config);
      const segments = new URL(getFileUri(storedName, transport(), uriConfig)).pathname.split('/');
      assert.strictEqual(segments.length, 3, 'stored name is a single path segment');
      assert.strictEqual(decodeURIComponent(segments[2]), storedName);

      // Windows cannot store these names, so only the write and fetch below is skipped there
      if (process.platform === 'win32' && windowsForbidden.test(name)) this.skip();

      const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
      const written = await writeFile(bytes, name, config);
      const uri = getFileUri(written.storedName, transport(), uriConfig);
      const response = await fetch(uri);
      assert.strictEqual(response.status, 200, uri);
      assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
    });
  }

  // An unpaired surrogate cannot be written to disk or escaped in a URL: it is stored as U+FFFD, so the stored name, the file and the link agree
  const surrogates: Array<[string, string]> = [
    ['\ud800.txt', '\ufffd.txt'],
    ['\udc00.txt', '\ufffd.txt'],
    ['a\ud800b.txt', 'a\ufffdb.txt'],
    ['a\udc00b.txt', 'a\ufffdb.txt'],
    ['a\udc00\ud800b.txt', 'a\ufffd\ufffdb.txt'],
    ['x\ud800', 'x\ufffd'],
    ['\ud83d\ude00 smile.txt', '\ud83d\ude00 smile.txt'],
    ['a\ud83dz.txt', 'a\ufffdz.txt'],
  ];
  for (const [name, expected] of surrogates) {
    it(`stores, links and fetches ${JSON.stringify(name)} as ${JSON.stringify(expected)}`, async () => {
      const config = { resourceStoreUri: pathToFileURL(testDir).href };
      const bytes = Buffer.from('surrogate bytes');
      const { id, storedName } = await writeFile(bytes, name, config);
      assert.strictEqual(storedName, `${id}~${expected}`);
      assert.ok(readdirSync(testDir).includes(storedName), 'the file on disk has the stored name');
      const uri = getFileUri(storedName, transport(), { ...config, baseUrl: `http://127.0.0.1:${server.port}`, endpoint: '/files' });
      const response = await fetch(uri);
      assert.strictEqual(response.status, 200, uri);
      assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
    });
  }

  it('leaves the stdio branch unchanged', () => {
    const uri = getFileUri('a b#c.txt', { type: 'stdio' }, { resourceStoreUri: pathToFileURL(testDir).href });
    assert.strictEqual(uri, pathToFileURL(resolve(testDir, 'a b#c.txt')).href);
  });
});
