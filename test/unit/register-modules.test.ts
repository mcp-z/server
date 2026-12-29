/**
 * Specs for src/register-modules.ts: registerTools(), registerResources() and
 * registerPrompts().
 *
 * Each spec registers modules on a real McpServer and observes the result through a
 * real Client connected over an in-memory transport, so what is asserted is what a
 * client sees from tools/list, resources/templates/list, prompts/list and the calls
 * that follow. Lists are compared in the order the server returned them, never sorted.
 */

import { type PromptModule, type ResourceModule, registerPrompts, registerResources, registerTools, type ToolModule } from '@mcp-z/server';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import assert from 'assert';
import { z } from 'zod';

describe('register-modules', () => {
  const open: Array<{ client: Client; server: McpServer }> = [];

  /** Builds a real server, lets the spec register modules on it, and connects a real client. */
  async function connect(register: (server: McpServer) => void): Promise<Client> {
    const server = new McpServer({ name: 'register-modules-test', version: '1.0.0' });
    register(server);
    const client = new Client({ name: 'register-modules-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    open.push({ client, server });
    return client;
  }

  afterEach(async () => {
    for (const { client, server } of open.splice(0)) {
      await client.close();
      await server.close();
    }
  });

  // Each handler returns a result carrying its own name, so a swapped handler is visible.
  const toolOutput = z.object({ from: z.string() });
  const toolModule = (name: string, description?: string): ToolModule => ({
    name,
    config: { description, inputSchema: z.object({ note: z.string().describe(`note for ${name}`) }), outputSchema: toolOutput },
    handler: async () => ({ content: [{ type: 'text', text: name }], structuredContent: { from: name } }),
  });
  const resourceModule = (name: string, config?: ResourceModule['config']): ResourceModule => ({
    name,
    template: new ResourceTemplate(`${name}://{id}`, { list: undefined }),
    ...(config ? { config } : {}),
    handler: async (uri: URL) => ({ contents: [{ uri: uri.href, text: `${name} handler` }] }),
  });
  const promptModule = (name: string, description?: string): PromptModule => ({
    name,
    config: { description, argsSchema: { topic: z.string().describe(`topic for ${name}`) } },
    handler: async () => ({ messages: [{ role: 'user', content: { type: 'text', text: `${name} handler` } }] }),
  });

  const callFrom = async (client: Client, name: string) => {
    const result = await client.callTool({ name, arguments: { note: 'x' } });
    return (result.structuredContent as { from: string }).from;
  };
  const readText = async (client: Client, uri: string) => {
    const result = await client.readResource({ uri });
    return (result.contents[0] as { text: string }).text;
  };
  const promptText = async (client: Client, name: string) => {
    const result = await client.getPrompt({ name, arguments: { topic: 'x' } });
    const message = result.messages[0];
    assert.ok(message, 'prompt returned a message');
    return (message.content as { text: string }).text;
  };

  describe('registerTools()', () => {
    it('registers single tool module', async () => {
      const client = await connect((server) => registerTools(server, [toolModule('test-tool', 'A test tool')]));

      const { tools } = await client.listTools();
      assert.deepStrictEqual(
        tools.map((t) => t.name),
        ['test-tool']
      );
      assert.strictEqual(tools[0]?.description, 'A test tool');
      const properties = tools[0]?.inputSchema.properties as Record<string, { description?: string }>;
      assert.strictEqual(properties.note?.description, 'note for test-tool');
      assert.ok(tools[0]?.outputSchema, 'output schema is advertised');
      assert.strictEqual(await callFrom(client, 'test-tool'), 'test-tool');
    });

    it('registers multiple tool modules', async () => {
      const client = await connect((server) => registerTools(server, [toolModule('tool-1'), toolModule('tool-2')]));

      const { tools } = await client.listTools();
      assert.deepStrictEqual(
        tools.map((t) => t.name),
        ['tool-1', 'tool-2']
      );
      assert.strictEqual(await callFrom(client, 'tool-1'), 'tool-1');
      assert.strictEqual(await callFrom(client, 'tool-2'), 'tool-2');
    });

    it('handles empty tools array', async () => {
      const client = await connect((server) => registerTools(server, []));

      // Nothing registered, so the real server does not advertise the tools capability;
      // the client then answers the list itself with an empty result.
      assert.strictEqual(client.getServerCapabilities()?.tools, undefined);
      assert.deepStrictEqual((await client.listTools()).tools, []);
    });
  });

  describe('registerResources()', () => {
    it('registers single resource module with config', async () => {
      const client = await connect((server) => registerResources(server, [resourceModule('test-resource', { description: 'Test resource' })]));

      const { resourceTemplates } = await client.listResourceTemplates();
      assert.deepStrictEqual(
        resourceTemplates.map((r) => r.name),
        ['test-resource']
      );
      assert.strictEqual(resourceTemplates[0]?.uriTemplate, 'test-resource://{id}');
      assert.strictEqual(resourceTemplates[0]?.description, 'Test resource');
      assert.strictEqual(await readText(client, 'test-resource://1'), 'test-resource handler');
    });

    it('registers resource module without config (defaults to empty object)', async () => {
      const client = await connect((server) => registerResources(server, [resourceModule('test-resource')]));

      const { resourceTemplates } = await client.listResourceTemplates();
      assert.deepStrictEqual(
        resourceTemplates.map((r) => r.name),
        ['test-resource']
      );
      assert.strictEqual(resourceTemplates[0]?.description, undefined);
      assert.strictEqual(await readText(client, 'test-resource://1'), 'test-resource handler');
    });

    it('registers multiple resource modules', async () => {
      const client = await connect((server) => registerResources(server, [resourceModule('resource-1', { description: 'First' }), resourceModule('resource-2')]));

      const { resourceTemplates } = await client.listResourceTemplates();
      assert.deepStrictEqual(
        resourceTemplates.map((r) => [r.name, r.description]),
        [
          ['resource-1', 'First'],
          ['resource-2', undefined],
        ]
      );
      assert.strictEqual(await readText(client, 'resource-1://1'), 'resource-1 handler');
      assert.strictEqual(await readText(client, 'resource-2://1'), 'resource-2 handler');
    });

    it('handles empty resources array', async () => {
      const client = await connect((server) => registerResources(server, []));

      assert.strictEqual(client.getServerCapabilities()?.resources, undefined);
      assert.deepStrictEqual((await client.listResourceTemplates()).resourceTemplates, []);
    });
  });

  describe('registerPrompts()', () => {
    it('registers single prompt module', async () => {
      const client = await connect((server) => registerPrompts(server, [promptModule('test-prompt', 'A test prompt')]));

      const { prompts } = await client.listPrompts();
      assert.deepStrictEqual(
        prompts.map((p) => p.name),
        ['test-prompt']
      );
      assert.strictEqual(prompts[0]?.description, 'A test prompt');
      assert.deepStrictEqual(
        prompts[0]?.arguments?.map((a) => [a.name, a.description]),
        [['topic', 'topic for test-prompt']]
      );
      assert.strictEqual(await promptText(client, 'test-prompt'), 'test-prompt handler');
    });

    it('registers multiple prompt modules', async () => {
      const client = await connect((server) => registerPrompts(server, [promptModule('prompt-1'), promptModule('prompt-2')]));

      const { prompts } = await client.listPrompts();
      assert.deepStrictEqual(
        prompts.map((p) => p.name),
        ['prompt-1', 'prompt-2']
      );
      assert.strictEqual(await promptText(client, 'prompt-1'), 'prompt-1 handler');
      assert.strictEqual(await promptText(client, 'prompt-2'), 'prompt-2 handler');
    });

    it('handles empty prompts array', async () => {
      const client = await connect((server) => registerPrompts(server, []));

      assert.strictEqual(client.getServerCapabilities()?.prompts, undefined);
      assert.deepStrictEqual((await client.listPrompts()).prompts, []);
    });
  });

  describe('deterministic ordering', () => {
    const names = (modules: Array<{ name: string }>) => modules.map((m) => m.name);

    it('registers tools in name order regardless of array order', async () => {
      const client = await connect((server) =>
        registerTools(
          server,
          ['zebra', 'alpha', 'monkey'].map((n) => toolModule(n))
        )
      );

      assert.deepStrictEqual(names((await client.listTools()).tools), ['alpha', 'monkey', 'zebra']);
    });

    it('registers resources in name order regardless of array order', async () => {
      const client = await connect((server) =>
        registerResources(
          server,
          ['zebra', 'alpha', 'monkey'].map((n) => resourceModule(n))
        )
      );

      assert.deepStrictEqual(names((await client.listResourceTemplates()).resourceTemplates), ['alpha', 'monkey', 'zebra']);
    });

    it('registers prompts in name order regardless of array order', async () => {
      const client = await connect((server) =>
        registerPrompts(
          server,
          ['zebra', 'alpha', 'monkey'].map((n) => promptModule(n))
        )
      );

      assert.deepStrictEqual(names((await client.listPrompts()).prompts), ['alpha', 'monkey', 'zebra']);
    });

    // The guarantee a 2026-07-28 client depends on: two servers built from the
    // same set of modules list them identically, so a cached tools/list stays
    // valid across a reconnect that happens to assemble the array differently.
    it('produces the same order across two separate server constructions', async () => {
      const first = await connect((server) =>
        registerTools(
          server,
          ['delta', 'alpha', 'charlie', 'bravo'].map((n) => toolModule(n))
        )
      );
      const second = await connect((server) =>
        registerTools(
          server,
          ['bravo', 'charlie', 'delta', 'alpha'].map((n) => toolModule(n))
        )
      );

      const firstNames = names((await first.listTools()).tools);
      assert.deepStrictEqual(firstNames, ['alpha', 'bravo', 'charlie', 'delta']);
      assert.deepStrictEqual(names((await second.listTools()).tools), firstNames);
    });

    it('does not mutate the caller array', async () => {
      const tools = ['zebra', 'alpha'].map((n) => toolModule(n));

      await connect((server) => registerTools(server, tools));

      assert.deepStrictEqual(names(tools), ['zebra', 'alpha']);
    });
  });
});
