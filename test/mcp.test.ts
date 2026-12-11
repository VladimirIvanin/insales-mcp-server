import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Headers, Response } from 'undici';
import { Api, HttpTransport } from '../src/api.js';
import { ChangeCoordinator } from '../src/changes/coordinator.js';
import { State } from '../src/infrastructure/persistence/state.js';
import { createMcpServer } from '../src/mcp/server.js';
import { Knowledge } from '../src/infrastructure/knowledge/index.js';
import { VERSION } from '../src/shared/common.js';
import { callOperation } from './code-mode-client.js';

test('MCP exposes exactly two tools and discovers all operations inside Code Mode', async () => {
  const knowledge = new Knowledge();
  const server = createMcpServer({ engine: {} as ChangeCoordinator, knowledge });
  const client = new Client({ name: 'code-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(right);
    await client.connect(left);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ['execute_read', 'execute_write'],
    );
    assert.equal(tools[0]!.annotations!.readOnlyHint, true);
    assert.equal(tools[1]!.annotations!.destructiveHint, true);
    assert.equal(tools[1]!.annotations!.idempotentHint, false);
    const result = await client.callTool({
      name: 'execute_read',
      arguments: {
        code: 'const map = await catalog.search({}); const methods = await catalog.describe({names:["get_widget_standards"]}); const standards = await insales.get_widget_standards({scenario:"edit_widget"}); return {map,methods,standards};',
      },
    });
    assert.notEqual(result.isError, true);
    const execution = JSON.parse((result.content as any)[0].text);
    assert.equal(execution.result.map.total, 123);
    assert.equal(execution.result.methods[0].name, 'get_widget_standards');
    const products = await client.callTool({
      name: 'execute_read',
      arguments: { code: 'return await catalog.search({query:"товары product"});' },
    });
    assert.ok(
      JSON.parse((products.content as any)[0].text).result.methods.some(
        (method: any) => method.name === 'read_content',
      ),
    );

    const forbidden = await client.callTool({
      name: 'execute_read',
      arguments: { code: 'return await insales.publish_theme({});' },
    });
    assert.equal(forbidden.isError, true);
    assert.equal((await client.callTool({ name: 'list_stores', arguments: {} })).isError, true);
  } finally {
    await client.close();
    await server.close();
    knowledge.close();
  }
});

test('InSales API requests identify the calling MCP client in User-Agent in both modes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'insales-mcp-client-'));
  const state = new State(directory, { id: 'one', name: 'Test', url: 'https://test.myinsales.ru' });
  const legacyClientHeaders: Array<string | null> = [];
  const transport = new HttpTransport(undefined, async (_url, init) => {
    const headers = new Headers(init?.headers);
    legacyClientHeaders.push(headers.get('X-InSales-MCP-Client'));
    return Response.json([{ id: 1, title: headers.get('User-Agent') }]);
  });
  const api = new Api(state, { key: 'key', password: 'secret' }, transport);
  const engine = new ChangeCoordinator(api);
  const knowledge = new Knowledge();
  t.after(async () => {
    await api.close();
    state.close();
    knowledge.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const baseUserAgent = `InSales-MCP/${VERSION}`;
  const cases = [
    { name: 'cursor-vscode', mode: 'code', expected: `${baseUserAgent} (mcp-client=cursor)` },
    {
      name: 'Other Client (CLI)',
      mode: 'tools',
      expected: `${baseUserAgent} (mcp-client=Other Client \\(CLI\\))`,
    },
    { name: 'invalid\r\nname', mode: 'tools', expected: baseUserAgent },
  ] as const;
  const request = {
    name: 'read_content',
    arguments: { store_id: 'one', kind: 'blog', mode: 'list' },
  };

  const results = await Promise.all(
    cases.map(async ({ name, mode }) => {
      const mcpOptions = { mode, fullApi: false, access: 'full', themeId: undefined } as const;
      const server = createMcpServer({ engine, knowledge, mcpOptions });
      const client = new Client({ name, version: '1' });
      const [left, right] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(right);
        await client.connect(left);
        if (mode === 'code') {
          return await callOperation(client, request);
        }

        return await client.callTool(request);
      } finally {
        await client.close();
        await server.close();
      }
    }),
  );

  assert.deepEqual(
    results.map((result) => result.content),
    cases.map(({ expected }) => [
      { type: 'text', text: JSON.stringify([{ id: 1, title: expected }]) },
    ]),
  );
  assert.deepEqual(await api.request('one', 'GET', '/admin/blogs.json'), [
    { id: 1, title: baseUserAgent },
  ]);
  assert.deepEqual(legacyClientHeaders, [null, null, null, null]);
});
