import type { BearerAuthOptions, CacheHint, McpServer, ResourceMetadata } from '@modelcontextprotocol/server';
import type * as http from 'http';

export type Logger = Pick<Console, 'info' | 'error' | 'warn' | 'debug'>;

/**
 * Explicit structure instead of Parameters<> extraction, which resolves only the last
 * overload of registerResource.
 */
export type ResourceConfig = ResourceMetadata & { cacheHint?: CacheHint };

/** Transport configuration type - supports stdio or HTTP transport */
export type TransportConfig = {
  type: 'stdio' | 'http';
  port?: number;
  // path is always '/mcp' per MCP convention (hardcoded in routers)
};

/** Base server configuration interface */
export interface BaseServerConfig {
  /**
   * Transport configuration - single transport per server
   * Each server runs with exactly one transport (stdio or HTTP, not both)
   * Path is always '/mcp' per MCP convention
   */
  transport: TransportConfig;

  // Optional configuration
  logLevel?: string;
}

export type ErrorCode = 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'PERMISSION' | 'AUTH' | 'INTERNAL';

/**
 * Error branch type for discriminated union results
 */
export interface ErrorBranch {
  type: 'error';
  error: string;
  code?: ErrorCode;
  help?: string;
  debug?: Record<string, unknown>;
}

/** Create actionable error branches with guidance */
export function createActionableError(error: string, code: ErrorCode, help?: string): ErrorBranch {
  const result: ErrorBranch = {
    type: 'error',
    error,
  };
  if (code !== undefined) result.code = code;
  if (help !== undefined) result.help = help;
  return result;
}

export type ServerFactory = (transport?: TransportConfig) => McpServer;

export interface SetupHttpTransportResult {
  httpServer: http.Server;
  close: () => Promise<void>;
}

export interface SetupStdioTransportResult {
  close: () => Promise<void>;
}

/**
 * Bearer authentication options for HTTP MCP transports, extending `BearerAuthOptions`
 * with `expectedResource` for RFC 8707 audience binding.
 */
export type McpBearerAuthOptions = BearerAuthOptions & {
  expectedResource?: string | URL;
};

export interface CreateHttpMcpRouterOptions {
  /**
   * The MCP server to serve. Either a ready-made instance (shared across
   * every request - only correct for a server with no per-request state) or
   * a factory called once per request, which is what serves both protocol
   * eras without drift: `createMcpHandler` builds one instance per exchange
   * from the same factory for the modern path and the 2025-era stateless
   * fallback alike.
   */
  mcpServer: McpServer | (() => McpServer);
  logger: Logger;
  /**
   * Port the HTTP server is bound to. Used to derive the loopback Origin/Host
   * allow-list for DNS rebinding protection (see `getLoopbackOrigins` /
   * `getLoopbackHosts` in `transports/http.ts`).
   */
  port: number;
  /**
   * Extra Origin header values to accept, added to the loopback set for `port`.
   * For a server deployed behind a public hostname (an operator-configured
   * `--base-url`/`BASE_URL`), pass that origin here - it is the deployer's
   * explicit declaration of the server's public identity. Loopback access
   * (local dev tools, health checks run on the box itself) keeps working
   * either way, since these are additive, not a replacement.
   */
  allowedOrigins?: string[];
  /**
   * Extra Host header values to accept, added to the loopback set for `port`.
   * See `allowedOrigins` - same reasoning, same additive behavior.
   */
  allowedHosts?: string[];
  /**
   * Require a valid bearer token on every MCP request, through the SDK's `requireBearerAuth`.
   * A missing or refused token is answered 401 with a `WWW-Authenticate` challenge naming
   * `resourceMetadataUrl`; the verified `AuthInfo` reaches handlers as `ctx.http.authInfo`.
   */
  bearerAuth?: McpBearerAuthOptions;
}
