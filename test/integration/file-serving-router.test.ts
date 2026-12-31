import { createFileServingRouter } from '@mcp-z/server';
import assert from 'assert';
import express from 'express';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { safeRmSync } from 'fs-remove-compat';
import { basename, resolve } from 'path';
import { pathToFileURL } from 'url';
import { type LoopbackServer, listenLoopback } from '../lib/listen-loopback.ts';

describe('file-serving router status and headers', () => {
  let testDir: string;
  let server: LoopbackServer;
  const bytes = Buffer.from(Array.from({ length: 256 * 40 }, (_, i) => i % 256));

  async function start(options: Parameters<typeof createFileServingRouter>[1] = { contentType: 'application/pdf' }) {
    server = await listenLoopback();
    const app = express();
    app.use('/files', createFileServingRouter({ resourceStoreUri: pathToFileURL(testDir).href }, options));
    server.mount(app);
  }
  const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init);

  beforeEach(() => {
    testDir = resolve('.tmp', `router-status-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
    writeFileSync(resolve(testDir, 'id1~data.bin'), bytes);
    writeFileSync(resolve(testDir, 'id2~my report (v2) é.pdf'), 'x');
    mkdirSync(resolve(testDir, 'adir'));
  });

  afterEach(async () => {
    await server?.close();
    if (existsSync(testDir)) safeRmSync(testDir, { recursive: true, force: true });
  });

  it('200: serves the file byte for byte', async () => {
    await start({ contentType: 'application/octet-stream' });
    const response = await get('/files/id1~data.bin');
    assert.strictEqual(response.status, 200);
    assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
    assert.strictEqual(response.headers.get('content-length'), String(bytes.length));
  });

  it('200: sets Content-Type and Content-Disposition, and no Cache-Control', async () => {
    await start({ contentType: 'application/pdf', contentDisposition: 'inline' });
    const response = await get(`/files/${encodeURIComponent('id2~my report (v2) é.pdf')}`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('content-type'), 'application/pdf');
    assert.strictEqual(response.headers.get('content-disposition'), `inline; filename="${encodeURIComponent('my report (v2) é.pdf')}"`);
    assert.strictEqual(response.headers.get('cache-control'), null);
  });

  it('200: default disposition is attachment and contentType may be a function of the stored name', async () => {
    const seen: string[] = [];
    await start({
      contentType: (name) => {
        seen.push(name);
        return 'text/csv';
      },
    });
    const response = await get('/files/id1~data.bin');
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(seen, ['id1~data.bin']);
    assert.strictEqual(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.strictEqual(response.headers.get('content-disposition'), 'attachment; filename="data.bin"');
  });

  it('403: rejects a name that resolves outside the store', async () => {
    await start();
    const response = await get('/files/..%2Foutside.txt');
    assert.strictEqual(response.status, 403);
    assert.strictEqual(await response.text(), 'Access denied');
  });

  it('404: missing file', async () => {
    await start();
    const response = await get('/files/missing.pdf');
    assert.strictEqual(response.status, 404);
    assert.strictEqual(await response.text(), 'File not found');
  });

  it('500: a directory in the store is not served', async () => {
    await start();
    const response = await get('/files/adir');
    assert.strictEqual(response.status, 500);
    assert.ok(response.headers.get('content-type')?.startsWith('text/html'), `error is sent as text, got ${response.headers.get('content-type')}`);
    assert.strictEqual(response.headers.get('content-disposition'), null);
    assert.strictEqual(await response.text(), 'Internal server error');
  });

  it('416: a Range starting beyond the end of the file', async () => {
    await start({ contentType: 'application/pdf', contentDisposition: 'inline' });
    const small = Buffer.from('twelve bytes');
    writeFileSync(resolve(testDir, 'id3~small.txt'), small);
    const response = await get('/files/id3~small.txt', { headers: { Range: 'bytes=1000-2000' } });
    const body = await response.text();
    assert.strictEqual(response.status, 416);
    assert.strictEqual(response.headers.get('content-range'), `bytes */${small.length}`);
    assert.strictEqual(response.headers.get('content-disposition'), null);
    assert.ok(response.headers.get('content-type')?.startsWith('text/html'), `error is sent as text, got ${response.headers.get('content-type')}`);
    assert.ok(!body.includes(testDir) && !body.includes('small.txt'), `body must not reveal a server path: ${body}`);
  });

  it('206: a satisfiable Range still serves the requested bytes', async () => {
    await start({ contentType: 'application/octet-stream' });
    const response = await get('/files/id1~data.bin', { headers: { Range: 'bytes=0-9' } });
    assert.strictEqual(response.status, 206);
    assert.ok(bytes.subarray(0, 10).equals(Buffer.from(await response.arrayBuffer())));
  });

  it('412: a failed If-Match precondition on an existing file', async () => {
    await start({ contentType: 'application/pdf', contentDisposition: 'inline' });
    const response = await get('/files/id1~data.bin', { headers: { 'If-Match': '"no"' } });
    const body = await response.text();
    assert.strictEqual(response.status, 412);
    assert.strictEqual(response.headers.get('content-disposition'), null);
    assert.ok(response.headers.get('content-type')?.startsWith('text/html'), `error is sent as text, got ${response.headers.get('content-type')}`);
    assert.ok(!body.includes(testDir) && !body.includes('data.bin'), `body must not reveal a server path: ${body}`);
  });

  it('200: a matching If-Match is served', async () => {
    await start({ contentType: 'application/octet-stream' });
    const first = await get('/files/id1~data.bin');
    const etag = first.headers.get('etag');
    assert.ok(etag, 'file has an ETag');
    await first.arrayBuffer();
    const response = await get('/files/id1~data.bin', { headers: { 'If-Match': etag } });
    assert.strictEqual(response.status, 200);
    assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
  });

  it('404: a file that disappears after the existence check gets a fixed text and no path', async () => {
    const vanishing = resolve(testDir, 'id4~vanishing.txt');
    writeFileSync(vanishing, 'soon gone');
    // contentType runs between the existence check and the send, so deleting the file here makes sendFile report the loss
    await start({
      contentType: () => {
        rmSync(vanishing);
        return 'text/plain';
      },
    });
    const response = await get('/files/id4~vanishing.txt');
    const body = await response.text();
    assert.strictEqual(response.status, 404);
    assert.strictEqual(body, 'File not found');
    assert.ok(!body.includes(testDir) && !body.includes('vanishing'), `body must not reveal a server path: ${body}`);
    assert.strictEqual(response.headers.get('content-disposition'), null);
  });

  it('403: a name that leaves the store and comes back in is refused, though it resolves inside the store', async () => {
    await start({ contentType: 'application/octet-stream' });
    const response = await get(`/files/..%2F${encodeURIComponent(basename(testDir))}%2Fid1~data.bin`);
    assert.strictEqual(response.status, 403);
    assert.strictEqual((await get('/files/id1~data.bin')).status, 200);
  });

  describe('malformed URLs and host app errors', () => {
    for (const env of ['development', 'production']) {
      for (const bad of ['%', '%E0%A4%A']) {
        it(`400: /files/${bad} with NODE_ENV ${env} has no path or stack in the body`, async () => {
          server = await listenLoopback();
          const app = express();
          app.set('env', env);
          app.use('/files', createFileServingRouter({ resourceStoreUri: pathToFileURL(testDir).href }, { contentType: 'application/pdf' }));
          server.mount(app);
          const response = await get(`/files/${bad}`);
          const body = await response.text();
          assert.strictEqual(response.status, 400);
          assert.ok(!body.includes(testDir) && !body.includes('node_modules') && !body.includes(' at '), `body must not reveal paths or a stack: ${body}`);
          assert.ok(body.length < 200, `short fixed text: ${body}`);
        });
      }
    }

    it("an error raised by another route of the host app reaches that app's own error handler", async () => {
      server = await listenLoopback();
      const app = express();
      app.use('/files', createFileServingRouter({ resourceStoreUri: pathToFileURL(testDir).href }, { contentType: 'application/pdf' }));
      app.get('/boom', () => {
        throw Object.assign(new Error('host failure'), { status: 400 });
      });
      app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(418).send(`host handler: ${error.message}`);
      });
      server.mount(app);
      const response = await get('/boom');
      assert.strictEqual(response.status, 418);
      assert.strictEqual(await response.text(), 'host handler: host failure');
    });

    it('a malformed URL on a host route outside the router still reaches the host error handler', async () => {
      server = await listenLoopback();
      const app = express();
      app.use('/files', createFileServingRouter({ resourceStoreUri: pathToFileURL(testDir).href }, { contentType: 'application/pdf' }));
      app.get('/other/:name', (_req, res) => {
        res.send('ok');
      });
      app.use((_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(418).send('host handler');
      });
      server.mount(app);
      const response = await get('/other/%');
      assert.strictEqual(response.status, 418);
    });
  });
});
