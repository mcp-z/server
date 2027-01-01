import assert from 'assert';
import type http from 'http';
import zlib from 'zlib';
import { createOpenAgents, createPublicOnlyAgents, DEFAULT_IDLE_TIMEOUT_MS, openHttpSource, type SourceAgents } from '../../../src/lib/http-source.ts';
import { type LoopbackServer, listenLoopback } from '../../lib/listen-loopback.ts';

async function read(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf-8');
}

// The filter is lifted for loopback here only, so the first hop of a redirect can be a server on this machine.
// Production passes createPublicOnlyAgents(), which has no allow list and no setting that adds one.
async function allowLoopbackAgents(): Promise<SourceAgents> {
  const { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } = await import('request-filtering-agent');
  const allowIPAddressList = ['127.0.0.1'];
  return { http: new RequestFilteringHttpAgent({ allowIPAddressList }), https: new RequestFilteringHttpsAgent({ allowIPAddressList }) };
}

/** Polls until the condition holds, for up to 5 s, so a slow machine only takes longer. */
async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('http-source', () => {
  const servers: LoopbackServer[] = [];
  const start = async (handler: http.RequestListener): Promise<number> => {
    const server = await listenLoopback();
    server.mount(handler);
    servers.push(server);
    return server.port;
  };

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
  });

  it('streams a body and exposes its headers', async () => {
    const port = await start((_req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end('body');
    });
    const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents());
    assert.equal(source.headers['content-type'], 'text/plain');
    assert.equal(await read(source.stream), 'body');
  });

  it('rejects non-http(s) and malformed URLs', async () => {
    await assert.rejects(openHttpSource('file:///etc/passwd', createOpenAgents()), /unsupported protocol file:/);
    await assert.rejects(openHttpSource('not a url', createOpenAgents()), /invalid URL/);
  });

  it('follows a redirect from an allowed first hop', async () => {
    const port = await start((req, res) => {
      if (req.url === '/start') {
        res.statusCode = 302;
        res.setHeader('location', '/final');
        res.end();
      } else res.end('arrived');
    });
    const source = await openHttpSource(`http://127.0.0.1:${port}/start`, await allowLoopbackAgents());
    assert.equal(await read(source.stream), 'arrived');
  });

  it('refuses a redirect from an allowed first hop to a refused address', async () => {
    for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://[::1]/', 'http://192.168.0.1/']) {
      const port = await start((_req, res) => {
        res.statusCode = 302;
        res.setHeader('location', target);
        res.end();
      });
      await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents()), /not a public one/, target);
    }
  });

  it('refuses a redirect to loopback when nothing is allowed, and the target gets no request', async () => {
    let targetRequests = 0;
    const targetPort = await start((_req, res) => {
      targetRequests++;
      res.end('internal');
    });
    // A first hop that is itself loopback is refused by the production agents, so the redirect is never reached.
    const firstPort = await start((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', `http://127.0.0.1:${targetPort}/`);
      res.end();
    });
    await assert.rejects(openHttpSource(`http://127.0.0.1:${firstPort}/`, await createPublicOnlyAgents()), /not a public one/);
    assert.equal(targetRequests, 0);
  });

  it('stops after 5 redirects', async () => {
    const port = await start((req, res) => {
      const hop = Number(req.url?.slice(1) ?? 0);
      res.statusCode = 302;
      res.setHeader('location', `/${hop + 1}`);
      res.end();
    });
    await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/0`, await allowLoopbackAgents()), /Maximum number of redirects/);
  });

  it('follows exactly 5 redirects', async () => {
    const port = await start((req, res) => {
      const hop = Number(req.url?.slice(1) ?? 0);
      if (hop < 5) {
        res.statusCode = 302;
        res.setHeader('location', `/${hop + 1}`);
        res.end();
      } else res.end('done');
    });
    const source = await openHttpSource(`http://127.0.0.1:${port}/0`, await allowLoopbackAgents());
    assert.equal(await read(source.stream), 'done');
  });

  it('fails on a non-success status', async () => {
    const port = await start((_req, res) => {
      res.statusCode = 404;
      res.statusMessage = 'Not Found';
      res.end('gone');
    });
    await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents()), /Not Found/);
  });

  it('fails the stream when the connection drops before a declared length is received', async () => {
    const port = await start((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('only a little');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents());
    await assert.rejects(read(source.stream));
  });

  it('fails the stream when a chunked body is cut off', async () => {
    const port = await start((_req, res) => {
      res.writeHead(200);
      res.write('first chunk');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents());
    await assert.rejects(read(source.stream));
  });

  describe('request headers', () => {
    it("sends the user-agent and accept that Node's fetch sends, also after a redirect", async () => {
      const seen: Record<string, http.IncomingHttpHeaders> = {};
      const port = await start((req, res) => {
        seen[req.url ?? ''] = req.headers;
        if (req.url === '/start') {
          res.statusCode = 302;
          res.setHeader('location', '/final');
          res.end();
        } else res.end('ok');
      });
      await read((await openHttpSource(`http://127.0.0.1:${port}/start`, await allowLoopbackAgents())).stream);
      for (const path of ['/start', '/final']) {
        assert.strictEqual(seen[path]?.['user-agent'], 'node', path);
        assert.strictEqual(seen[path]?.accept, '*/*', path);
      }
    });
  });

  describe('cancelling', () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** The call's outcome, or 'no answer' if it is still pending after 5 s (a request that was not ended). */
    const outcome = (call: Promise<unknown>) =>
      Promise.race([
        call.then(
          () => 'answered',
          (error: Error) => error.message
        ),
        wait(5000).then(() => 'no answer'),
      ]);

    it('ends a request the link has not answered', async () => {
      let received = false;
      let closed = false;
      const port = await start((req) => {
        received = true;
        req.socket.on('close', () => {
          closed = true;
        });
      });
      const controller = new AbortController();
      const pending = outcome(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 60_000, controller.signal));
      await until('the link to receive the request', () => received);
      controller.abort();
      assert.match(await pending, /cancelled/);
      await until('the connection to close', () => closed);
    });

    it('ends a request waiting on the next hop of a redirect', async () => {
      let received = false;
      let closed = false;
      const port = await start((req, res) => {
        if (req.url === '/start') {
          res.statusCode = 302;
          res.setHeader('location', '/silent');
          res.end();
        } else {
          received = true;
          req.socket.on('close', () => {
            closed = true;
          });
        }
      });
      const controller = new AbortController();
      const pending = outcome(openHttpSource(`http://127.0.0.1:${port}/start`, await allowLoopbackAgents(), 60_000, controller.signal));
      await until('the second hop to receive the request', () => received);
      controller.abort();
      assert.match(await pending, /cancelled/);
      await until('the connection to close', () => closed);
    });

    it('ends a body that is still arriving', async () => {
      const port = await start((_req, res) => {
        res.writeHead(200);
        const timer = setInterval(() => res.write('x'.repeat(1024)), 10);
        res.on('close', () => clearInterval(timer));
      });
      const controller = new AbortController();
      const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 60_000, controller.signal);
      const reading = outcome(read(source.stream));
      await wait(100);
      controller.abort();
      assert.match(await reading, /cancelled/);
    });

    it('still cancels a compressed body after the wire bytes have arrived', async () => {
      const bomb = zlib.brotliCompressSync(Buffer.alloc(32 * 1024 * 1024), {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      const port = await start((_req, res) => {
        res.writeHead(200, { 'content-encoding': 'br', 'content-length': String(bomb.length) });
        res.end(bomb);
      });
      const controller = new AbortController();
      const source = await openHttpSource(`http://127.0.0.1:${port}/bomb`, await allowLoopbackAgents(), 60_000, controller.signal);
      // Let the tiny compressed payload finish arriving so the underlying response emits 'end'
      await wait(100);
      controller.abort();
      await assert.rejects(read(source.stream), /cancelled/);
    });

    it('does not open a request when already cancelled', async () => {
      let requests = 0;
      const port = await start((_req, res) => {
        requests++;
        res.end();
      });
      await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 60_000, AbortSignal.abort()), /cancelled/);
      await wait(100);
      assert.strictEqual(requests, 0);
    });
  });

  it('closes the connection of an error page instead of reading it to the end', async () => {
    let closed = false;
    const port = await start((_req, res) => {
      res.writeHead(404);
      const timer = setInterval(() => res.write('x'.repeat(16 * 1024)), 5);
      res.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    });
    await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents()), /Not Found|404/);
    await until('the connection to close', () => closed);
  });

  describe('compressed links', () => {
    const text = 'name,total\nalice,10\n'.repeat(100);
    const serve = (encoding: string, data: (plain: Buffer) => Buffer) =>
      start((_req, res) => {
        const body = data(Buffer.from(text));
        res.writeHead(200, { 'content-encoding': encoding, 'content-length': String(body.length) });
        res.end(body);
      });

    it('decodes a stored gzip, x-gzip, deflate or br file, and drops the size hint', async () => {
      const cases: Array<[string, (plain: Buffer) => Buffer]> = [
        ['gzip', (b) => zlib.gzipSync(b)],
        ['x-gzip', (b) => zlib.gzipSync(b)],
        ['GZIP', (b) => zlib.gzipSync(b)],
        ['deflate', (b) => zlib.deflateSync(b)],
        ['br', (b) => zlib.brotliCompressSync(b)],
      ];
      for (const [encoding, data] of cases) {
        const port = await serve(encoding, data);
        const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents());
        assert.strictEqual(await read(source.stream), text, encoding);
        assert.strictEqual(source.headers['content-length'], undefined, `${encoding}: the compressed length is not the size of the file`);
      }
    });

    it('sends no Accept-Encoding, so only files stored compressed arrive compressed', async () => {
      let sent: string | string[] | undefined = 'unset';
      const port = await start((req, res) => {
        sent = req.headers['accept-encoding'];
        res.end('plain');
      });
      await read((await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents())).stream);
      assert.strictEqual(sent, undefined);
    });

    it('fails on data that is not compressed as announced, and on a cut-off body', async () => {
      const garbage = await serve('gzip', () => Buffer.from('not compressed at all'));
      await assert.rejects(async () => read((await openHttpSource(`http://127.0.0.1:${garbage}/`, await allowLoopbackAgents())).stream));
      for (const [encoding, data] of [
        ['gzip', (b: Buffer) => zlib.gzipSync(b)],
        ['br', (b: Buffer) => zlib.brotliCompressSync(b)],
        ['deflate', (b: Buffer) => zlib.deflateSync(b)],
      ] as const) {
        const port = await serve(encoding, (b) => data(b).subarray(0, 12));
        await assert.rejects(async () => read((await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents())).stream), Error, encoding);
      }
    });

    it('refuses any other Content-Encoding (identity passes), and more than one, naming it, and closes the connection', async () => {
      for (const encoding of ['compress', 'zstd', 'deflate-raw', 'gzip, br', 'gzip, gzip']) {
        let closed = false;
        const port = await start((_req, res) => {
          res.writeHead(200, { 'content-encoding': encoding });
          res.write('data');
          res.on('close', () => {
            closed = true;
          });
        });
        await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents()), (error: Error) => error.message.includes(`unsupported Content-Encoding "${encoding}"`), encoding);
        await until('the connection to close', () => closed);
      }
    });

    it('still applies the idle limit through the decoder', async () => {
      const port = await start((_req, res) => {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.write(zlib.gzipSync(Buffer.from(text)).subarray(0, 10));
      });
      const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 300);
      await assert.rejects(read(source.stream), /no data for 300 ms/);
    });
  });

  it('restarts the idle limit for every hop of a redirect', async () => {
    // 5 hops of 150 ms each: 750 ms in all, never more than 150 ms of silence within the 500 ms allowed
    const port = await start((req, res) => {
      const hop = Number(req.url?.split('/')[2] ?? 0);
      setTimeout(() => {
        if (hop >= 4) return void res.end('arrived');
        res.writeHead(302, { location: `/hop/${hop + 1}` });
        res.end();
      }, 150);
    });
    // 750 ms in all would exceed the 500 ms limit if it ran from the first request only
    const source = await openHttpSource(`http://127.0.0.1:${port}/hop/0`, await allowLoopbackAgents(), 500);
    assert.strictEqual(await read(source.stream), 'arrived');
  });

  describe('idle limit', () => {
    it("defaults to the 300 000 ms of Node's own fetch", () => {
      assert.strictEqual(DEFAULT_IDLE_TIMEOUT_MS, 300_000);
    });

    it('fails a link that accepts the connection and never answers', async () => {
      const port = await start(() => {});
      await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 150), /no data for 150 ms/);
    });

    it('fails the stream of a link that stops sending after its headers', async () => {
      const port = await start((_req, res) => {
        res.writeHead(200);
        res.write('some');
      });
      const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 150);
      await assert.rejects(read(source.stream), /no data for 150 ms/);
    });

    it('lets a body finish that is slow overall but never silent for the limit', async () => {
      const port = await start((_req, res) => {
        res.writeHead(200);
        let sent = 0;
        const timer = setInterval(() => {
          res.write('x');
          if (++sent === 14) {
            clearInterval(timer);
            res.end();
          }
        }, 100);
      });
      // 1.4 s in all, never silent for more than about 100 ms of the 1 s allowed
      const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 1000);
      assert.strictEqual(await read(source.stream), 'xxxxxxxxxxxxxx');
    });

    it('does not count time the consumer spends not reading', async () => {
      const port = await start((_req, res) => res.end('x'.repeat(8 * 1024 * 1024)));
      const source = await openHttpSource(`http://127.0.0.1:${port}/`, await allowLoopbackAgents(), 1000);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.strictEqual((await read(source.stream)).length, 8 * 1024 * 1024);
    });
  });

  it('reaches a loopback host through open agents (stdio) where the public-only agents refuse it', async () => {
    const port = await start((_req, res) => res.end('local'));
    assert.strictEqual(await read((await openHttpSource(`http://127.0.0.1:${port}/`, createOpenAgents())).stream), 'local');
    await assert.rejects(openHttpSource(`http://127.0.0.1:${port}/`, await createPublicOnlyAgents()), /not a public one/);
  });
});
