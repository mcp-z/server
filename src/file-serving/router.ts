import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import * as fs from 'fs';
import { STATUS_CODES } from 'http';
import * as path from 'path';
import type { FileServingConfig, FileServingRouterOptions } from './types.ts';
import { parseStoredName, resolveResourceStorePath } from './utils.ts';

// Fixed texts for the client errors sendFile can report; other 4xx statuses use the standard reason phrase
const CLIENT_ERROR_TEXT: Record<number, string> = {
  404: 'File not found',
  416: 'Range not satisfiable',
};

// Default delimiter for parsing stored filenames (matches utils.ts default)
const DEFAULT_DELIMITER = '~';

/**
 * Create an Express router for serving files from a resource store
 *
 * Features:
 * - Path traversal protection
 * - File existence validation
 * - Automatic original filename extraction from ID-prefixed filenames
 * - Configurable Content-Type and Content-Disposition headers
 * - Streams the file from disk (no whole-file read into memory)
 * - Standard error responses (400 malformed URL, 403, 404, 412/416 for failed preconditions and unsatisfiable Ranges, 500)
 *
 * @param config - File serving configuration (resourceStoreUri, delimiter, generateId)
 * @param options - Router options (contentType, contentDisposition)
 * @returns Express router ready to mount on an Express app
 *
 * @example
 * // Simple PDF server
 * const router = createFileServingRouter(
 *   { resourceStoreUri: 'file:///tmp/pdfs' },
 *   { contentType: 'application/pdf', contentDisposition: 'attachment' }
 * );
 * app.use('/files', router);
 *
 * @example
 * // Multi-format server with dynamic content type and custom delimiter
 * const router = createFileServingRouter(
 *   { resourceStoreUri: 'file:///tmp/exports', delimiter: '_' },
 *   {
 *     contentType: (filename) => {
 *       if (filename.endsWith('.pdf')) return 'application/pdf';
 *       if (filename.endsWith('.csv')) return 'text/csv';
 *       if (filename.endsWith('.txt')) return 'text/plain';
 *       return 'application/octet-stream';
 *     },
 *     contentDisposition: 'inline',
 *   }
 * );
 * app.use('/exports', router);
 */
export function createFileServingRouter(config: FileServingConfig, options: FileServingRouterOptions): Router {
  const { resourceStoreUri, delimiter = DEFAULT_DELIMITER } = config;
  const { contentType, contentDisposition = 'attachment' } = options;

  const router = express.Router();
  const resolvedStorageDir = resolveResourceStorePath(resourceStoreUri);

  router.get('/:filename', (req: Request, res: Response) => {
    try {
      const { filename: rawFilename } = req.params;

      // Validate filename exists
      if (!rawFilename) {
        res.status(400).send('Bad request: filename parameter is required');
        return;
      }

      // Handle filename as string (array case only happens with wildcard routes)
      const filename = Array.isArray(rawFilename) ? rawFilename[0] : rawFilename;

      const filePath = path.join(resolvedStorageDir, filename);

      // Security: lexical containment by path segment, so a sibling sharing the root's prefix is outside
      const relative = path.relative(resolvedStorageDir, filePath);
      if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        res.status(403).send('Access denied');
        return;
      }

      // Check file existence
      if (!fs.existsSync(filePath)) {
        res.status(404).send('File not found');
        return;
      }

      // Parse original filename from ID-prefixed stored name
      // This works even if the original filename contains the delimiter
      const { filename: originalFilename } = parseStoredName(filename, delimiter);

      // Set Content-Type header
      if (typeof contentType === 'function') {
        res.contentType(contentType(filename));
      } else {
        res.contentType(contentType);
      }

      // Set Content-Disposition header with properly encoded filename
      res.setHeader('Content-Disposition', `${contentDisposition}; filename="${encodeURIComponent(originalFilename)}"`);

      // Stream the file. Names may start with a dot, so dotfiles are allowed; the containment check above is the guard.
      // cacheControl: false keeps the response free of a Cache-Control header.
      res.sendFile(filename, { root: resolvedStorageDir, dotfiles: 'allow', cacheControl: false }, (error) => {
        if (error && !res.headersSent) {
          res.removeHeader('Content-Disposition');
          res.removeHeader('Content-Type');
          // send reports client errors (416, 412, 404 ...) with a 4xx status: answer a fixed text, never the error's message (it can hold a path).
          // Anything else (a directory, an unreadable file) is a 500.
          const status = (error as { status?: unknown }).status;
          if (typeof status === 'number' && status >= 400 && status < 500) {
            res.status(status).send(CLIENT_ERROR_TEXT[status] ?? STATUS_CODES[status] ?? 'Bad request');
          } else {
            res.status(500).send('Internal server error');
          }
        }
      });
    } catch (_error) {
      // Handle unexpected errors
      res.status(500).send('Internal server error');
    }
  });

  // A malformed URL (e.g. /files/%) fails to decode the filename inside this router. Answer it here with a fixed text,
  // because Express's default error page shows server paths and a stack outside production. Any other error is passed on untouched.
  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof URIError && (error as { status?: number }).status === 400 && !res.headersSent) {
      res.status(400).send('Bad request');
      return;
    }
    next(error);
  });

  return router;
}
