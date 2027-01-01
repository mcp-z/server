import followRedirects from 'follow-redirects';
import http, { type IncomingMessage } from 'http';
import https from 'https';
import { PassThrough, pipeline, type Transform } from 'stream';
import zlib from 'zlib';

const MAX_REDIRECTS = 5;

/**
 * How long a download may make no progress, in milliseconds: from the request (or a redirect) to the headers, and between body chunks.
 * 300 000 is the default of Node's own fetch (undici `headersTimeout` and `bodyTimeout`, https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md).
 * Any progress resets it, so a large slow file still completes.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export type SourceAgents = { http: http.Agent; https: https.Agent };

/** The headers Node's fetch sends, which sites that refuse clients without a user agent expect. */
const REQUEST_HEADERS = { 'user-agent': 'node', accept: '*/*' };

// Keep dynamic import() intact in CJS output so ESM-only request-filtering-agent loads on Node 20.0-20.18.
const importEsm = new Function('specifier', 'return import(specifier)') as <T>(specifier: string) => Promise<T>;

/** Agents that refuse private, loopback, link-local and metadata addresses, whether given as a name, a literal or a redirect target. */
export async function createPublicOnlyAgents(): Promise<SourceAgents> {
  const { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } = await importEsm<typeof import('request-filtering-agent')>('request-filtering-agent');
  return { http: new RequestFilteringHttpAgent(), https: new RequestFilteringHttpsAgent() };
}

/** Agents that reach any host, for stdio, where the caller owns the machine. */
export function createOpenAgents(): SourceAgents {
  return { http: new http.Agent(), https: new https.Agent() };
}

/** The decoder for a Content-Encoding header. We never ask for compression, so only a file stored compressed arrives this way: one of gzip, x-gzip, deflate or br (identity means not compressed). Anything else, or several, throws. */
function createDecoder(contentEncoding: string | undefined): Transform | undefined {
  const value = contentEncoding?.trim().toLowerCase();
  // identity means not compressed
  if (!value || value === 'identity') return undefined;
  if (value === 'gzip' || value === 'x-gzip') return zlib.createGunzip();
  if (value === 'deflate') return zlib.createInflate();
  if (value === 'br') return zlib.createBrotliDecompress();
  throw new Error(`unsupported Content-Encoding "${contentEncoding?.trim()}"`);
}

export interface HttpSource {
  /** Response body, decoded as its Content-Encoding says; errors if the connection drops, or the data is cut off or not what it claims, before the body is complete */
  stream: PassThrough;
  /** Response headers; without content-length when the body was decoded, since that is the compressed size */
  headers: IncomingMessage['headers'];
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// The library's message names the resolved address, which would tell a caller what an internal name points at.
const REFUSED_ADDRESS = /is not allowed\. Because|Connecting to a Unix domain socket is not allowed/;

/** GET a URL, following at most 5 redirects, through the given agents. Over HTTP, callers pass `createPublicOnlyAgents()`. */
export function openHttpSource(url: string, agents: SourceAgents, idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS, signal?: AbortSignal): Promise<HttpSource> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`Failed to fetch file from ${url}: cancelled`));
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return reject(new Error(`Failed to fetch file from ${url}: invalid URL`));
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reject(new Error(`Failed to fetch file from ${url}: unsupported protocol ${parsed.protocol}`));
    }
    const client = parsed.protocol === 'https:' ? followRedirects.https : followRedirects.http;
    let timer: NodeJS.Timeout | undefined;
    let current: IncomingMessage | undefined;
    let output: PassThrough | undefined;
    let request: ReturnType<typeof client.get>;
    // No progress for idleTimeoutMs: end the request, or the body, with an error
    const expire = () => {
      // A body held back by a slow consumer (the upload) is not a silent source: wait again
      if (current?.isPaused()) return progress();
      const error = new Error(`Failed to fetch file from ${url}: no data for ${idleTimeoutMs} ms`);
      if (current) current.destroy(error);
      else request.destroy(error);
    };
    const progress = () => {
      clearTimeout(timer);
      timer = setTimeout(expire, idleTimeoutMs);
    };
    const stopTimer = () => clearTimeout(timer);
    // Cancelling ends the request in every phase, until the returned stream closes
    const cancel = () => {
      const error = new Error(`Failed to fetch file from ${url}: cancelled`);
      if (output) output.destroy(error);
      else if (current) current.destroy(error);
      else request.destroy(error);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const removeCancel = () => signal?.removeEventListener('abort', cancel);
    const done = () => {
      stopTimer();
      removeCancel();
    };
    request = client.get(url, { maxRedirects: MAX_REDIRECTS, agents, headers: REQUEST_HEADERS, beforeRedirect: progress }, (response) => {
      current = response;
      progress();
      response.on('data', progress);
      response.on('end', stopTimer);
      response.on('close', stopTimer);
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        // Close the connection rather than read an error page that may never end
        done();
        response.destroy();
        reject(new Error(`Failed to fetch file from ${url}: ${response.statusMessage || response.statusCode}`));
        return;
      }
      let decoder: Transform | undefined;
      try {
        decoder = createDecoder(firstHeader(response.headers['content-encoding']));
      } catch (error) {
        done();
        response.destroy();
        reject(new Error(`Failed to fetch file from ${url}: ${(error as Error).message}`));
        return;
      }
      const stream = new PassThrough();
      output = stream;
      stream.once('close', removeCancel);
      stream.on('error', () => {}); // an error before the caller reads is kept on the stream, not thrown as uncaught
      // pipeline destroys the output with the error when the connection drops mid-body, or the encoded data is cut off or broken,
      // so such a body never ends cleanly
      pipeline(decoder ? [response, decoder, stream] : [response, stream], () => {});
      const headers = { ...response.headers };
      if (decoder) delete headers['content-length'];
      resolve({ stream, headers });
    });
    progress();
    request.on('error', (error: Error) => {
      done();
      reject(REFUSED_ADDRESS.test(error.message) ? new Error(`Failed to fetch file from ${url}: the address is not a public one`) : error);
    });
  });
}
