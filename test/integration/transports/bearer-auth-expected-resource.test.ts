/**
 * Integration tests for `bearerAuth.expectedResource` audience binding on HTTP MCP transports.
 */

import { createHttpMcpRouter, type Logger, type McpBearerAuthOptions, OAuthError, OAuthErrorCode } from '@mcp-z/server';
import { McpServer } from '@modelcontextprotocol/server';
import assert from 'assert';
import express from 'express';
import { listenLoopback } from '../../lib/listen-loopback.ts';

describe('transports/http bearerAuth expectedResource', () => {
  const silentLogger: Logger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

  const TOKEN_FOR_A = 'token-for-server-a';
  const TOKEN_NO_RESOURCE = 'token-without-resource';
  const RESOURCE_A = 'https://server-a.example/mcp';
  const RESOURCE_B = 'https://server-b.example/mcp';

  const verifier: McpBearerAuthOptions['verifier'] = {
    async verifyAccessToken(token: string) {
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      if (token === TOKEN_FOR_A) {
        return { token, clientId: 'client-1', scopes: ['read'], expiresAt, resource: new URL(RESOURCE_A) };
      }
      if (token === TOKEN_NO_RESOURCE) {
        return { token, clientId: 'client-1', scopes: ['read'], expiresAt };
      }
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown token');
    },
  };

  const startServer = async (expectedResource?: string | URL) => {
    const { port, mount, close } = await listenLoopback();
    const app = express();
    const mcpServer = () => new McpServer({ name: 'expected-resource-test', version: '1.0.0' });
    app.use('/mcp', createHttpMcpRouter({ mcpServer, logger: silentLogger, port, bearerAuth: { verifier, expectedResource } }));
    mount(app);
    return { url: `http://127.0.0.1:${port}/mcp`, close };
  };

  const initialize = (url: string, token: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      }),
    });

  it('accepts a token issued for Server A on Server A and rejects it on Server B with 401 invalid_token', async () => {
    const serverA = await startServer(RESOURCE_A);
    const serverB = await startServer(RESOURCE_B);
    try {
      const resA = await initialize(serverA.url, TOKEN_FOR_A);
      assert.strictEqual(resA.status, 200);

      const resB = await initialize(serverB.url, TOKEN_FOR_A);
      assert.strictEqual(resB.status, 401);
      assert.match(resB.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });

  it('rejects a token with no resource when expectedResource is set', async () => {
    const serverA = await startServer(RESOURCE_A);
    try {
      const res = await initialize(serverA.url, TOKEN_NO_RESOURCE);
      assert.strictEqual(res.status, 401);
      assert.match(res.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    } finally {
      await serverA.close();
    }
  });

  it('accepts a URL instance for expectedResource as well as a string', async () => {
    const serverA = await startServer(new URL(RESOURCE_A));
    try {
      const res = await initialize(serverA.url, TOKEN_FOR_A);
      assert.strictEqual(res.status, 200);
    } finally {
      await serverA.close();
    }
  });
});
