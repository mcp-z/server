import assert from 'assert';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import type http from 'http';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import zlib from 'zlib';
import { type OpenFileSourceOptions, openFileSource } from '../../../src/lib/open-file-source.ts';
import { listenLoopback } from '../../lib/listen-loopback.ts';

async function read(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf-8');
}

/** A real HTTP server on this machine that counts every request it receives. */
async function countingServer(handler: http.RequestListener = (_req, res) => res.end('internal secret')) {
  let count = 0;
  const server = await listenLoopback();
  server.mount((req, res) => {
    count++;
    handler(req, res);
  });
  return { port: server.port, close: server.close, requests: () => count };
}

describe('openFileSource', () => {
  const scratch = resolve('.tmp', `open-file-source-${process.pid}`);

  before(() => fs.mkdir(scratch, { recursive: true }));
  after(() => fs.rm(scratch, { recursive: true, force: true }));

  // With neither option on, and with only the other one on, a file:// path is refused and only public addresses are reached
  const defaults: Array<[string, OpenFileSourceOptions]> = [
    ['no options', {}],
    ['allowLocalFiles: false and allowPrivateAddresses: false', { allowLocalFiles: false, allowPrivateAddresses: false }],
  ];
  for (const [label, options] of defaults) {
    describe(`with ${label}`, () => {
      it('refuses file:// the same way whether or not the file exists', async () => {
        const existing = join(scratch, 'present.txt');
        await fs.writeFile(existing, 'present');
        const refusals: string[] = [];
        for (const uri of [`file://${existing}`, `file://${join(scratch, 'absent.txt')}`]) {
          await assert.rejects(openFileSource(uri, options), (error: Error) => {
            refusals.push(error.message);
            return true;
          });
        }
        assert.equal(refusals[0], refusals[1], 'the answer must not reveal whether the file exists');
        assert.ok(refusals[0]?.includes('file://'), refusals[0]);
        assert.ok(!/stdio|transport|allow/i.test(refusals[0] ?? ''), 'the refusal names what was refused, not an option or a transport');
        assert.ok(!refusals[0]?.includes(scratch), 'the answer must not echo the path');
      });

      for (const host of ['127.0.0.1', 'localhost']) {
        it(`refuses http://${host} and the server receives no request`, async () => {
          const internal = await countingServer();
          try {
            await assert.rejects(openFileSource(`http://${host}:${internal.port}/secret.txt`, options), /not a public one/);
            assert.equal(internal.requests(), 0, 'the internal server must receive zero requests');
          } finally {
            await internal.close();
          }
        });
      }

      it('refuses private, link-local and metadata addresses without naming the address', async () => {
        for (const address of ['10.0.0.5', '192.168.1.1', '172.16.0.9', '169.254.169.254', '0.0.0.0', '[::1]', '[fd00::1]', '[::ffff:127.0.0.1]']) {
          await assert.rejects(openFileSource(`http://${address}/latest/meta-data/`, options), (error: Error) => {
            assert.ok(/not a public one/.test(error.message), `${address}: ${error.message}`);
            assert.ok(!/DNS lookup/.test(error.message), `${address}: ${error.message}`);
            return true;
          });
        }
      });

      it('refuses a redirect to a private address', async () => {
        const start = await countingServer((_req, res) => {
          res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
          res.end();
        });
        try {
          await assert.rejects(openFileSource(`http://127.0.0.1:${start.port}/start`, options), /not a public one/);
        } finally {
          await start.close();
        }
      });

      it('rejects other schemes', async () => {
        await assert.rejects(openFileSource('ftp://example.com/file.txt', options), /Invalid file URI/);
      });
    });
  }

  describe('the two options are independent', () => {
    it('allowLocalFiles opens a file but still refuses a private address', async () => {
      const path = join(scratch, 'only-local.txt');
      await fs.writeFile(path, 'local');
      assert.equal(await read((await openFileSource(`file://${path}`, { allowLocalFiles: true })).stream), 'local');
      const internal = await countingServer();
      try {
        await assert.rejects(openFileSource(`http://127.0.0.1:${internal.port}/`, { allowLocalFiles: true }), /not a public one/);
        assert.equal(internal.requests(), 0);
      } finally {
        await internal.close();
      }
    });

    it('allowPrivateAddresses reaches a private address, and a redirect to one, but still refuses file://', async () => {
      const target = await countingServer((_req, res) => res.end('target'));
      const start = await countingServer((_req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${target.port}/final.txt` });
        res.end();
      });
      try {
        assert.equal(await read((await openFileSource(`http://127.0.0.1:${start.port}/start`, { allowPrivateAddresses: true })).stream), 'target');
        await assert.rejects(openFileSource(`file://${join(scratch, 'x.txt')}`, { allowPrivateAddresses: true }), /file:\/\/ sources are not accepted/);
      } finally {
        await start.close();
        await target.close();
      }
    });
  });

  describe('the name is a plain name', () => {
    const options = { allowPrivateAddresses: true };
    const nameFor = async (path: string, headers: Record<string, string> = {}) => {
      const internal = await countingServer((_req, res) => {
        for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
        res.end('x');
      });
      try {
        return (await openFileSource(`http://127.0.0.1:${internal.port}${path}`, options)).fileName;
      } finally {
        await internal.close();
      }
    };

    it('keeps only the last part of a Content-Disposition name, after any / or \\', async () => {
      assert.equal(await nameFor('/d', { 'content-disposition': 'attachment; filename="../../etc/passwd"' }), 'passwd');
      assert.equal(await nameFor('/d', { 'content-disposition': 'attachment; filename="..\\\\..\\\\win.ini"' }), 'win.ini');
      assert.equal(await nameFor('/d', { 'content-disposition': "attachment; filename*=UTF-8''..%5C..%5Cwin.ini" }), 'win.ini');
      assert.equal(await nameFor('/d', { 'content-disposition': 'attachment; filename=/abs/report.csv' }), 'report.csv');
      assert.equal(await nameFor('/d', { 'content-disposition': 'attachment; filename="odd name (1).csv"' }), 'odd name (1).csv');
    });

    it('keeps only the last part of a name decoded from the link path (%2F, %5C)', async () => {
      assert.equal(await nameFor('/files/..%2F..%2Fetc%2Fpasswd'), 'passwd');
      assert.equal(await nameFor('/files/..%5C..%5Cwin.ini'), 'win.ini');
      assert.equal(await nameFor('/files/report%20one.txt'), 'report one.txt');
    });

    it('falls back for an empty name, . and ..', async () => {
      assert.equal(await nameFor('/files/'), 'upload.bin');
      assert.equal(await nameFor('/files/%2E%2E'), 'upload.bin');
      assert.equal(await nameFor('/files/..%2F'), 'upload.bin');
      assert.equal(await nameFor('/files/x.txt', { 'content-disposition': 'attachment; filename=".."' }), 'x.txt');
      assert.equal(await nameFor('/files/x.txt', { 'content-disposition': 'attachment; filename="a/"' }), 'x.txt');
    });

    it('reads filename* and falls back when Content-Disposition is empty or unreadable', async () => {
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': "attachment; filename*=UTF-8''caf%C3%A9.pdf" }), 'café.pdf');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename="ascii.pdf"; filename*=UTF-8\'\'caf%C3%A9.pdf' }), 'café.pdf');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename=""' }), 'fallback.txt');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename="evil.txt' }), 'fallback.txt');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; xfilename="hijack.txt"' }), 'fallback.txt');
    });

    it('removes a leading drive letter and control characters from link names', async () => {
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename="C:evil.txt"' }), 'evil.txt');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename="c:report.csv"' }), 'report.csv');
      assert.equal(await nameFor('/fallback.txt', { 'content-disposition': 'attachment; filename="C:.."' }), 'fallback.txt');
      for (const name of ['C:D:evil.txt', ' C:evil.txt', 'C: D:evil.txt']) {
        assert.equal(await nameFor('/fallback.txt', { 'content-disposition': `attachment; filename="${name}"` }), 'evil.txt', name);
      }
      assert.equal(await nameFor('/files/C:evil.txt'), 'evil.txt');
      assert.equal(await nameFor('/files/evil%00.txt'), 'evil.txt');
      assert.equal(await nameFor('/files/a%0D%0Ab.txt'), 'ab.txt');
      assert.equal(await nameFor('/files/%00%0D%0A'), 'upload.bin');
    });
  });

  describe('with allowLocalFiles and allowPrivateAddresses', () => {
    const options = { allowLocalFiles: true, allowPrivateAddresses: true };

    it('opens a file:// path', async () => {
      const path = join(scratch, 'plain.txt');
      await fs.writeFile(path, 'plain content');
      const source = await openFileSource(`file://${path}`, options);
      assert.equal(source.fileName, 'plain.txt');
      assert.equal(source.size, 13);
      assert.equal(await read(source.stream), 'plain content');
    });

    it('opens a relative file:// path', async () => {
      await fs.writeFile(join(scratch, 'relative.txt'), 'relative content');
      const source = await openFileSource(`file://${join('.tmp', `open-file-source-${process.pid}`, 'relative.txt')}`, options);
      assert.equal(await read(source.stream), 'relative content');
    });

    it('opens a standard file URL built from a path', async () => {
      const path = join(scratch, 'café 100% #1.txt');
      await fs.writeFile(path, 'standard');
      const source = await openFileSource(pathToFileURL(path).href, options);
      assert.equal(source.fileName, 'café 100% #1.txt');
      assert.equal(await read(source.stream), 'standard');
    });

    it('opens paths with percent-encoded and Unicode characters', async () => {
      const spaced = join(scratch, 'with space.txt');
      const accented = join(scratch, 'café 日本.txt');
      await fs.writeFile(spaced, 'spaced');
      await fs.writeFile(accented, 'accented');
      const encodedSpaced = await openFileSource(`file://${scratch.split('\\').join('/')}/with%20space.txt`, options);
      assert.equal(encodedSpaced.fileName, 'with space.txt');
      assert.equal(await read(encodedSpaced.stream), 'spaced');
      const encodedAccented = await openFileSource(`file://${scratch.split('\\').join('/')}/caf%C3%A9%20%E6%97%A5%E6%9C%AC.txt`, options);
      assert.equal(await read(encodedAccented.stream), 'accented');
      assert.equal(await read((await openFileSource(`file://${accented}`, options)).stream), 'accented');
    });

    it('still opens names containing #, ? and %', async () => {
      const names = ['report #1.txt', '100%.txt', 'a%20b.txt', 'bad%zz.txt'];
      for (const name of names) {
        const path = join(scratch, name);
        await fs.writeFile(path, `content of ${name}`);
        const source = await openFileSource(`file://${path}`, options);
        assert.equal(source.fileName, name);
        assert.equal(await read(source.stream), `content of ${name}`);
      }
    });

    // Windows cannot store a name containing ?, so only the other platforms can hold this file
    (process.platform === 'win32' ? it.skip : it)('still opens a name containing ?', async () => {
      const path = join(scratch, 'what?.txt');
      await fs.writeFile(path, 'question');
      assert.equal(await read((await openFileSource(`file://${path}`, options)).stream), 'question');
    });

    it('prefers the file named exactly as written over its decoded twin', async () => {
      await fs.writeFile(join(scratch, 'twin%20name.txt'), 'literal');
      await fs.writeFile(join(scratch, 'twin name.txt'), 'decoded');
      const source = await openFileSource(`file://${scratch.split('\\').join('/')}/twin%20name.txt`, options);
      assert.equal(await read(source.stream), 'literal');
    });

    it('fails for a missing file', async () => {
      await assert.rejects(openFileSource(`file://${join(scratch, 'missing.txt')}`, options), { code: 'ENOENT' });
    });

    it('refuses a directory at once instead of opening it', async () => {
      await assert.rejects(openFileSource(`file://${scratch}`, options), /not a regular file/i);
    });

    // Windows has no mkfifo or POSIX devices, and cannot store a backslash in a file name
    (process.platform === 'win32' ? it.skip : it)('refuses a named pipe and device at once', async () => {
      await assert.rejects(openFileSource('file:///dev/null', options), /not a regular file/i);
      const fifo = join(scratch, 'named.pipe');
      execFileSync('mkfifo', [fifo]);
      await assert.rejects(openFileSource(`file://${fifo}`, options), /not a regular file/i);
    });

    (process.platform === 'win32' ? it.skip : it)('reduces a POSIX local file name containing backslashes to its base name', async () => {
      const path = join(scratch, 'foo\\..\\..\\bar.txt');
      await fs.writeFile(path, 'backslash');
      const source = await openFileSource(`file://${path}`, options);
      try {
        assert.equal(source.fileName, 'bar.txt');
      } finally {
        source.stream.destroy();
      }
    });

    it('reports a cancel that comes before the stream is read to its reader, not as an uncaught error', async () => {
      const server = await countingServer((_req, res) => res.end('small'));
      const path = join(scratch, 'unread.txt');
      await fs.writeFile(path, 'small');
      for (const uri of [`http://127.0.0.1:${server.port}/small.txt`, `file://${path}`]) {
        const controller = new AbortController();
        const { stream } = await openFileSource(uri, { ...options, signal: controller.signal });
        // the whole file arrives while the caller is busy with something else
        await new Promise((r) => setTimeout(r, 100));
        controller.abort();
        await new Promise((r) => setTimeout(r, 20));
        await assert.rejects(async () => {
          for await (const _chunk of stream);
        }, uri);
      }
      await server.close();
    });

    it('fetches a link on this machine, keeping the name, MIME type and size', async () => {
      const internal = await countingServer((_req, res) => {
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('internal secret');
      });
      try {
        const source = await openFileSource(`http://127.0.0.1:${internal.port}/report%20one.txt`, options);
        assert.equal(source.fileName, 'report one.txt');
        assert.equal(source.contentType, 'text/plain');
        assert.equal(source.size, 15);
        assert.equal(await read(source.stream), 'internal secret');
        assert.equal(internal.requests(), 1);
      } finally {
        await internal.close();
      }
    });

    it('takes the name from Content-Disposition', async () => {
      const internal = await countingServer((_req, res) => {
        res.setHeader('content-disposition', 'attachment; filename="odd name.csv"');
        res.end('a,b');
      });
      try {
        assert.equal((await openFileSource(`http://127.0.0.1:${internal.port}/download`, options)).fileName, 'odd name.csv');
      } finally {
        await internal.close();
      }
    });

    it('follows a redirect to another address on this machine', async () => {
      const target = await countingServer((_req, res) => res.end('target'));
      const start = await countingServer((_req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${target.port}/final.txt` });
        res.end();
      });
      try {
        const source = await openFileSource(`http://127.0.0.1:${start.port}/start`, options);
        assert.equal(await read(source.stream), 'target');
        assert.equal(target.requests(), 1);
      } finally {
        await start.close();
        await target.close();
      }
    });

    it('lets Content-Encoding: identity through as not compressed, keeping the size', async () => {
      const internal = await countingServer((_req, res) => {
        res.writeHead(200, { 'content-encoding': 'identity', 'content-length': '5' });
        res.end('plain');
      });
      try {
        const source = await openFileSource(`http://127.0.0.1:${internal.port}/p.txt`, options);
        assert.equal(source.size, 5);
        assert.equal(await read(source.stream), 'plain');
      } finally {
        await internal.close();
      }
    });

    it('applies the signal to a local file: an already cancelled call does not open it, and a cancel ends the read', async () => {
      const path = join(scratch, 'big.bin');
      await fs.writeFile(path, Buffer.alloc(8 * 1024 * 1024, 97));
      await assert.rejects(openFileSource(`file://${path}`, { ...options, signal: AbortSignal.abort() }), /cancelled/);
      const controller = new AbortController();
      const source = await openFileSource(`file://${path}`, { ...options, signal: controller.signal });
      controller.abort();
      await assert.rejects(read(source.stream), { code: 'ABORT_ERR' });
    });

    it('decodes a file stored as gzip, without a size, and fails on cut-off data', async () => {
      const text = 'name,total\nalice,10\n'.repeat(100);
      const whole = zlib.gzipSync(Buffer.from(text));
      const internal = await countingServer((req, res) => {
        const body = req.url === '/cut.csv' ? whole.subarray(0, whole.length - 8) : whole;
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(body.length) });
        res.end(body);
      });
      try {
        const source = await openFileSource(`http://127.0.0.1:${internal.port}/whole.csv`, options);
        assert.equal(source.size, undefined);
        assert.equal(await read(source.stream), text);
        const cut = await openFileSource(`http://127.0.0.1:${internal.port}/cut.csv`, options);
        await assert.rejects(read(cut.stream));
      } finally {
        await internal.close();
      }
    });

    it('ends the request when the signal aborts, before the link has answered', async () => {
      let closed = false;
      let received = false;
      const internal = await countingServer((req) => {
        received = true;
        req.socket.on('close', () => {
          closed = true;
        });
      });
      try {
        const controller = new AbortController();
        const pending = openFileSource(`http://127.0.0.1:${internal.port}/silent`, { ...options, signal: controller.signal });
        const outcome = pending.then(
          () => 'answered',
          (error: Error) => error.message
        );
        const deadline = Date.now() + 5000;
        while (!received && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
        controller.abort();
        assert.match(await outcome, /cancelled/);
        while (!closed && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
        assert.ok(closed, 'the connection must be closed');
      } finally {
        await internal.close();
      }
    });
  });
});
