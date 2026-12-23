import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readHostRegisteredTools } from '../lib/host-tool-names.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { publicToolName } from '../lib/governance.js';

const anchor = process.env.DSH_SESSION_HOST_INTEGRATION_ANCHOR;
let host;
if (anchor) {
  const require = createRequire(anchor);
  assert.equal(require('@deepseek-ai/dsh-tools/package.json').version,
    process.env.DSH_SESSION_HOST_VERSION ?? '0.2.3-alpha.3');
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  host = {
    ...await load('@deepseek-ai/cordis'),
    ...await load('@deepseek-ai/dsh-tools'),
    ...await load('@deepseek-ai/dsh-tools/pipeline'),
    ...await load('@deepseek-ai/dsh-scope'),
  };
}

// Exercise the published registry, prompt projection, scope restrictions and
// dispatcher with local tools and no credentials, model, or live MCP server.
test('session tools are hidden, activated per Agent, and guarded at dispatch', {
  skip: !host, timeout: 20000,
}, async () => {
  const root = new host.Context();
  let promptTools;
  root.provide('systemPrompt', { tools(project) { promptTools = project; } });
  root.plugin(host.ToolRuntime);
  try {
    await new Promise((resolve, reject) => root.plugin({
      inject: ['tools'],
      async apply(ctx) {
        const scopes = [];
        let controller;
        try {
          assert.equal(typeof ctx.tools.view, 'undefined');
          assert.equal(typeof ctx.tools.definitions, 'undefined');
          assert.equal(typeof ctx.tools.schemas, 'undefined');
          ctx.tools.setRoot(new host.NativeToolRegistry());
          const agents = ['first', 'second'].map((id) => {
            const agent = { id };
            const scope = host.createScope(ctx, agent);
            scopes.push(scope);
            agent.ctx = scope.ctx;
            return agent;
          });
          const [first, second] = agents;
          const calls = [];
          const emptyParameters = { type: 'object', properties: {} };
          const register = (name, parameters = emptyParameters) => ctx.tools.register({
            name, description: 'Session injection fixture',
            parameters,
            output: { schema: { type: 'object' }, render: () => [] },
            async execute() { calls.push(name); return {}; },
          });
          const read = 'mcp__fixture__read';
          const write = 'mcp__fixture__write';
          const always = 'mcp__always__read';
          const serverName = 's'.repeat(32);
          const longTool = publicToolName(serverName, 'query'.repeat(20));
          assert.equal(longTool.length, 64);
          assert.ok(longTool.startsWith('mcp__' + serverName + '__'));
          const readParameters = { type: 'object', properties: {
            query: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          } };
          const removeRead = register(read, readParameters);
          register(write);
          register(always);
          register(longTool);
          const records = [
            { key: 'restricted', serverName, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } },
            { key: 'fixture', name: 'Fixture', serverName: 'fixture', injectionMode: 'session' },
            { key: 'always', name: 'Always', serverName: 'always', injectionMode: 'always' },
          ];
          let time = Date.now();
          controller = createSessionToolInjectionController(ctx, { getRecords: () => records, now: () => time });
          controller.mountAgents({ agents: { list: () => agents }, on: ctx.on.bind(ctx) });
          assert.equal(controller.capabilities().visibilityRestriction, true);
          assert.equal(controller.capabilities().executionGuard, true);
          assert.equal(controller.capabilities().unavailableReason, null);

          const projectedNames = (agent) => promptTools({ scope: agent }).schemas.map(({ name }) => name).sort();
          const dispatch = async (agent, name) => (await ctx.tools.execute({
            agent, signal: new AbortController().signal,
            calls: [{ type: 'tool-call', id: 'fixture-call', name, arguments: '{}' }],
          })).results[0].result;
          assert.deepEqual(projectedNames(first), [always]);
          assert.equal(first.ctx.tools.get(read, first), undefined);
          assert.equal(first.ctx.tools.get(longTool, first), undefined);
          assert.equal((await dispatch(first, longTool)).isError, true);
          const discovered = readHostRegisteredTools(ctx.tools, (name) => name.startsWith('mcp__fixture__'));
          assert.deepEqual(Object.fromEntries(discovered.map(({ name, parameters }) => [name, parameters])), {
            [read]: readParameters,
            [write]: emptyParameters,
          });
          assert.equal((await dispatch(first, read)).isError, true);
          assert.deepEqual(calls, []);

          const input = { connectionKey: 'fixture', publicNames: [read], ttlMinutes: 1 };
          const { baseRevision } = controller.previewActivation(first, input);
          controller.activate(first, { ...input, expectedRevision: baseRevision, confirmed: true });
          assert.deepEqual(projectedNames(first), [always, read]);
          assert.deepEqual(projectedNames(second), [always]);
          assert.equal((await dispatch(second, read)).isError, true);
          assert.equal((await dispatch(first, read)).isError, false);
          assert.equal((await dispatch(second, always)).isError, false);
          assert.deepEqual(calls, [read, always]);

          time += 60_000;
          assert.ok(projectedNames(first).includes(read), 'the visibility mask has not refreshed yet');
          const expired = await dispatch(first, read);
          assert.equal(expired.isError, true);
          assert.match(JSON.stringify(expired), /未在当前会话激活或已过期/);
          assert.deepEqual(calls, [read, always], 'the execution guard stops the tool before dispatch');
          // A status read can observe expiry before the timer runs.
          assert.equal(controller.status(first).activeCount, 0);
          assert.deepEqual(projectedNames(first), [always]);
          assert.equal(first.ctx.tools.get(read, first), undefined);

          const next = controller.previewActivation(first, input);
          controller.activate(first, { ...input, expectedRevision: next.baseRevision, confirmed: true });
          removeRead();
          register(read);
          const replaced = await dispatch(first, read);
          assert.equal(replaced.isError, true, 're-registration must not inherit the old activation');
          assert.deepEqual(calls, [read, always]);
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          controller?.dispose();
          for (const scope of scopes) await scope.dispose();
        }
      },
    }));
  } finally {
    await root.fiber.dispose();
  }
});
