import { parse as parseContentDisposition } from 'content-disposition';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { resolve } from 'path';
import type { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { toBaseName } from './base-name.ts';
import { createOpenAgents, createPublicOnlyAgents, openHttpSource } from './http-source.ts';

/** A file the caller named, opened for reading */
export interface FileSource {
  /** Binary read stream of the file content (decoded when the link stores it compressed) */
  stream: Readable;
  /** A plain name, never a path: the file's own name, or the link's Content-Disposition or path, cut to the part after the last `/` or `\\` (decided after decoding; an empty name, `.` and `..` become `upload.bin`), so joining it to a folder cannot leave the folder */
  fileName: string;
  /** MIME type from the Content-Type header (http/https sources only) */
  contentType?: string;
  /** File size in bytes when known (file:// via stat, http/https via Content-Length; absent when the body was decoded) */
  size?: number;
}

/** Local paths a file:// URI can name: the text as written, then as a standard file URL, then percent-decoded (so %20 and Unicode escapes open). */
function localPathCandidates(fileUri: string): string[] {
  const rawPath = fileUri.slice('file://'.length);
  const candidates = [rawPath];
  try {
    // The standard form: file:///C:/dir/a%20b.txt on Windows, file:///dir/a%20b.txt elsewhere
    // (a # or ? would be cut off as a fragment or query, naming a different file)
    if (!/[#?]/.test(rawPath)) candidates.push(fileURLToPath(fileUri));
  } catch {
    // not a standard file URL (a relative path, or a name with # or ? that a URL cannot carry)
  }
  try {
    const decoded = decodeURIComponent(rawPath);
    if (decoded !== rawPath) candidates.push(decoded);
  } catch {
    // malformed escapes such as a literal "100%": only the text as written applies
  }
  return candidates.map((candidate) => (candidate.startsWith('/') ? candidate : resolve(candidate)));
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function toRemoteBaseName(raw: string, fallback: string): string {
  const base = toBaseName(raw, '');
  const clean = base
    .replace(/\p{Cc}/gu, '')
    .replace(/^(?:\s*[A-Za-z]:)+/, '')
    .trim();
  return toBaseName(clean, fallback);
}

/** A plain name for a remote source: Content-Disposition, then the decoded last part of the URL path, then upload.bin */
function getRemoteFileName(contentDisposition: string | undefined, fileUri: string): string {
  if (contentDisposition) {
    try {
      const parsed = parseContentDisposition(contentDisposition).parameters.filename;
      if (parsed) {
        const fromHeader = toRemoteBaseName(parsed, '');
        if (fromHeader) return fromHeader;
      }
    } catch {
      // unreadable Content-Disposition: fall back to the link's path
    }
  }
  try {
    // decode first, so %2F and %5C are cut like a literal / and \
    return toRemoteBaseName(decodeURIComponent(new URL(fileUri).pathname), 'upload.bin');
  } catch {
    return 'upload.bin';
  }
}

/** What `openFileSource` may reach. Both are off unless the caller turns them on, and they are independent of each other. */
export interface OpenFileSourceOptions {
  /** Open `file://` paths on this machine. Off: a `file://` URI is refused before the disk is touched. */
  allowLocalFiles?: boolean;
  /** Reach private, loopback, link-local and metadata addresses, as a name, a literal or a redirect target. Off: only public addresses are reached, on every redirect. */
  allowPrivateAddresses?: boolean;
  /** Ends the download or read, in every phase and across redirects, when it aborts: the time limit for the whole call is the caller's to set. */
  signal?: AbortSignal;
}

/**
 * Open the file a caller named, as a stream, for a tool that reads or uploads it.
 *
 * With no options, `file://` is refused (with the same message whether or not the file exists) and an http(s) link may only
 * reach public addresses, on every redirect (at most 5). `allowLocalFiles` opens regular `file://` files (percent-encoded and
 * Unicode paths open, and names containing `#`, `?` or `%` still do); `allowPrivateAddresses` lets links reach any host.
 *
 * Links send `user-agent` (`node`) and `accept` (any media type), give up after 5 minutes without data (any data resets it),
 * and decode `gzip`, `x-gzip`, `deflate` or `br` (`identity` counts as not compressed; another `Content-Encoding`, or several,
 * fails the call). A non-2xx answer fails the call and closes the connection; errors after the call returns (a dropped
 * connection, broken or cut-off data, or a later abort) arrive on `stream`. Read or destroy `stream`, as an unread one keeps
 * its connection open. There is no size limit, compressed files included, so count bytes if buffering in memory. Nothing is
 * written to disk.
 *
 * @example
 * ```ts
 * const source = await openFileSource(sourceUri, { allowLocalFiles: isStdio, allowPrivateAddresses: isStdio, signal });
 * ```
 */
export async function openFileSource(uri: string, options: OpenFileSourceOptions = {}): Promise<FileSource> {
  const { allowLocalFiles = false, allowPrivateAddresses = false, signal } = options;

  if (uri.startsWith('file://')) {
    if (!allowLocalFiles) throw new Error('file:// sources are not accepted. Use an http(s) link.');
    if (signal?.aborted) throw new Error('Failed to open file: cancelled');

    let filePath: string | undefined;
    let fileSize = 0;
    let isRegularFile = false;
    let firstError: unknown;
    for (const candidate of localPathCandidates(uri)) {
      try {
        const stats = await stat(candidate);
        isRegularFile = stats.isFile();
        fileSize = stats.size;
        filePath = candidate;
        break;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (filePath === undefined) throw firstError;
    if (!isRegularFile) throw new Error(`Failed to open file: not a regular file (${filePath})`);
    const stream = createReadStream(filePath, signal ? { signal } : undefined);
    stream.on('error', () => {}); // an error before the caller reads is kept on the stream, not thrown as uncaught
    return { stream, fileName: toBaseName(filePath, 'upload.bin'), size: fileSize };
  }

  if (uri.startsWith('http://') || uri.startsWith('https://')) {
    const source = await openHttpSource(uri, allowPrivateAddresses ? createOpenAgents() : await createPublicOnlyAgents(), undefined, signal);
    const contentType = firstHeader(source.headers['content-type'])?.split(';')[0]?.trim();
    const contentLength = firstHeader(source.headers['content-length']);
    return {
      stream: source.stream,
      fileName: getRemoteFileName(firstHeader(source.headers['content-disposition']), uri),
      ...(contentType && { contentType }),
      ...(contentLength && { size: Number.parseInt(contentLength, 10) }),
    };
  }

  throw new Error(`Invalid file URI: ${uri}. Must start with file://, http://, or https://`);
}
