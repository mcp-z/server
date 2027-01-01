# Changelog

## [2.7.2] - 2026-12-31

### Fixed

- `parseConfig` refuses `--port` without a value. Before, the server started over stdio without saying so.
- `parseConfig` refuses a value for `--stdio` (`--stdio=true`). Before, the flag was ignored.

## [2.7.1] - 2026-12-31

### Fixed

- `require('@mcp-z/server')` works again on Node 20.0 to 20.18 and 22.0 to 22.11. 2.7.0 failed there with `ERR_REQUIRE_ESM`: `content-disposition` 3 is ESM only, so 2.0 is used.

## [2.7.0] - 2026-12-31

### Added

- `openFileSource(uri, { allowLocalFiles?, allowPrivateAddresses?, signal? })`, with the types `FileSource` and `OpenFileSourceOptions`: opens the file a caller names, a regular `file://` file or an http(s) link, as a stream, with its name, and its content type and size when known. By default `file://` is refused and links reach only public addresses, on every redirect; the two options are independent of each other. A link fails after 5 minutes without data, on a non-2xx answer, or on an unsupported `Content-Encoding`; errors after the call returns (dropped connection, broken data, or a later cancel) arrive on `stream`. Compressed files stored as `gzip`, `x-gzip`, `deflate` or `br` are decoded (`identity` counts as not compressed). `fileName` is always a plain name, never a path. Optional: nothing else in the package uses it.
- Dependencies `content-disposition`, `follow-redirects`, and `request-filtering-agent`.

## [2.6.0] - 2026-12-31

### Added

- `expectedResource` option (`string | URL`) on `bearerAuth` in `connectHttp` and `createHttpMcpRouter` (typed via exported `McpBearerAuthOptions`), forwarded to the SDK's `requireBearerAuth` so tokens issued for a different resource or without a resource are rejected with `401 invalid_token`. When omitted, behavior is unchanged.

## [2.5.0] - 2026-12-31

### Fixed

- `reserveFile` and `writeFile` no longer fail with `ENOENT` for a filename with directory parts, such as `reports/q1.pdf`. It is now stored as `q1.pdf`.
- **Security:** `reserveFile` and `writeFile` no longer let a caller-supplied filename write outside the resource store. Only the base name is kept (the text after the last `/` or `\`, on every OS), so a name such as `x/../../victim.txt` or `/etc/passwd` is stored inside the store and cannot overwrite another file. A name that reduces to nothing, `.` or `..` is stored as `file`. Ordinary names, including spaces, Unicode and the delimiter, are unchanged.
- `getFileUri` escapes the stored name in HTTP links as one URL path segment, so names containing `#`, `?`, `%` or spaces now fetch through `createFileServingRouter`. `file://` links for stdio are unchanged.
- `createFileServingRouter` answers a malformed URL such as `/files/%` with `400 Bad request` instead of Express's default error page, which shows server paths and a stack outside production. Errors from other routes of the host app still reach the host's own error handler.

### Changed

- A link whose name leaves the store with `..` and comes back in (for example `/files/..%2Fstore%2Fid~a.txt`) now answers `403`; before, it was served. `getFileUri` never produces such a link.
- `createFileServingRouter` streams files from disk instead of reading each one into memory. It now also answers `Range` requests (`206`, or `416` with `Content-Range: bytes */<size>` when the range starts beyond the end of the file), a failed `If-Match` or `If-Unmodified-Since` with `412`, and `If-Modified-Since` with `304`, and sends `Last-Modified` and `Accept-Ranges` headers. The `ETag` is now built from the file's size and modification time instead of its contents, so cached copies revalidate once after the upgrade. No `Cache-Control` header is added. `Content-Type` and `Content-Disposition` are unchanged.
- Error answers from the file router (`404`, `412`, `416`, `400`, `500`) are short fixed texts that never include a server path or the underlying error message.

## [2.4.0] - 2026-11-19

### Added

- `bearerAuth` option on `connectHttp` and `createHttpMcpRouter`. When set, every MCP request must carry a bearer token accepted by the given verifier, through the SDK's `requireBearerAuth`. A missing or refused token is answered `401` with a `WWW-Authenticate` challenge naming `resourceMetadataUrl`, and the verified `AuthInfo` reaches handlers as `ctx.http.authInfo` in both protocol revisions. CORS preflight and the Origin/Host checks are answered before the token is asked for. Without the option nothing changes.
- `AuthInfo`, `BearerAuthOptions` and `OAuthTokenVerifier` types are re-exported, and so are the `OAuthError` and `OAuthErrorCode` values: a verifier refuses an unknown token by throwing `OAuthError(OAuthErrorCode.InvalidToken, ...)`, which the gate answers `401 invalid_token`; any other error is answered `500`.

## [2.3.0] - 2026-11-15

### Added

- `loadServerEnv`, `serverEnvPaths`, `serverPrivateEnvPath` and `formatServerEnvSearch`: a server reads its private settings (OAuth client IDs and secrets) from the first file found of `<baseDir>/<server>/.env` (the `.mcp-z` folder beside the nearest `.mcp.json`, else in the home folder) and `~/.config/mcp-z/<server>/.env`. Non-empty environment values win over the file. On macOS and Linux a file readable by other accounts is refused.

## [2.2.5] - 2026-10-10

### Fixed

- `createFileServingRouter` no longer serves files from a sibling of the resource store whose path begins with the store's path (for example `/srv/data-private/` beside a `/srv/data` store), reached through an encoded separator such as `..%2F`. Such requests now return 403.

## [2.2.2] - 2026-09-08

### Fixed

- `PromptHandler` described the wrong function. It was extracted with `Parameters<McpServer['registerPrompt']>[2]`, and `Parameters<>` resolves only the **last** overload of an overloaded method — which for `registerPrompt` is the deprecated raw-shape form. It is now written out as `PromptCallback<StandardSchemaWithJSON>`, the non-deprecated signature.
- `ResourceHandler` and `ResourceConfig` are written out for the same reason. Both resolved correctly by accident — `registerResource`'s last overload is the `ResourceTemplate` one, which is the only form this package registers — but they would have flipped silently had the SDK reordered its overloads. `ResourceConfig` is unchanged in shape, so annotations like `const config: ResourceConfig = { … }` are unaffected.

## [2.2.0] - 2026-09-07

### Added

- `defaultCacheHints`, a cache policy for the 2026-07-28 revision's cacheable results, to pass as `new McpServer(info, { cacheHints: defaultCacheHints })`. Catalog operations (`tools/list`, `prompts/list`, `resources/templates/list`, `server/discover`) get a five-minute TTL and `cacheScope: 'public'`; `resources/list` and `resources/read` stay `private` with no TTL, since those vary by account. Without it the SDK defaults every cacheable result to `ttlMs: 0` / `private`, which is correct but caches nothing. Spread the object to override a single operation. 2025-era responses are unaffected.
- `CacheableResultMethod` and the SDK's `CacheHint` type are re-exported for anyone writing their own policy.

### Changed

- `registerTools`, `registerResources` and `registerPrompts` now register in name order rather than the order of the array passed to them. `tools/list` and its siblings therefore return the same order from any two servers built from the same modules, which is what a 2026-07-28 client needs to keep a cached catalog valid across a reconnect. A server whose modules were already listed alphabetically sees no change; any other server sees its list reordered once. The array passed in is not mutated.

## [2.1.1] - 2026-09-06

Documentation only; the code is identical to 2.1.0.

### Fixed

- 2.1.0's notes said a client speaking either protocol revision is "served correctly with no configuration change", and that passing an `McpServer` instance "still works unchanged". That is true only for a server speaking a single revision. The SDK caches the negotiated revision on the instance, so one shared `McpServer` pins to whichever era arrives first and answers the other with `-32601 Method not found`. **Serving both revisions requires passing a factory** (`() => McpServer`) to `connectHttp` / `connectStdio` / `createHttpMcpRouter`. An instance still compiles and still works for a single revision.

## [2.1.0] - 2026-09-06

### Added

- The HTTP and stdio transports now serve the 2026-07-28 protocol revision alongside the existing 2025 revision, from the same server definitions. A client speaking either era is served correctly with no configuration change; nothing is dropped or scheduled for removal.
- `connectHttp`, `connectStdio`, and `createHttpMcpRouter` now also accept a factory function (`() => McpServer`) wherever they previously required a ready-made `McpServer` instance. Passing an instance still works unchanged. A factory is what the stateless 2026 revision needs, since it builds a server per request/connection.
- CORS now allows the `mcp-method` and `mcp-name` request headers, required on every 2026-07-28 request.

### Changed

- The `DELETE /mcp` "method not allowed" response now uses JSON-RPC error code `-32600` instead of `-32000`.
- A `GET /mcp` request, which previously always returned `405 Method not allowed`, is now answered directly by the MCP handler; a 2026-07-28 client uses it to open a `subscriptions/listen` stream.

## [2.0.0] - 2026-09-06

### Changed

- Migrated from the v1 MCP SDK (`@modelcontextprotocol/sdk`) to the v2 SDK (`@modelcontextprotocol/server` and `@modelcontextprotocol/node`). The wire protocol served is unchanged. `McpError` and `ErrorCode` are now `ProtocolError` and `ProtocolErrorCode`; `RequestHandlerExtra` is now `ServerContext`. `ToolConfig.inputSchema`/`.outputSchema` narrow from a union to `StandardSchemaWithJSON`. `SetupStdioTransportResult.transport` is removed; it exposed an SDK internal that no caller used.
- Calling a tool that is not registered now raises an Invalid Params protocol error (`-32602`) instead of resolving with an `isError` result. This follows the spec: an unregistered tool is a protocol-level error, not a tool execution error.

### Added

- The SDK surface consumers need is now re-exported from `@mcp-z/server` — `McpServer`, `ResourceTemplate`, `ProtocolError`, `ProtocolErrorCode`, and the types `CallToolResult`, `ReadResourceResult`, `ServerContext`, `StandardSchemaWithJSON` — so consumers no longer need to import an SDK package directly.

History prior to 2.0.0 belongs to the 1.x line, maintained on `support/1.x`; see that branch's `CHANGELOG.md`.
