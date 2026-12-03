import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { buildCategoryGroups, expandTargets, registerSlashMcp } from '../lib/slash-mcp.js';
import { createTranslator } from '../lib/i18n/index.js';
import { EN_DICTIONARY } from '../lib/i18n/locales/en.js';

function createSlashHarness({
  records = [],
  descriptors = [],
  toolNames = [],
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  locale = 'zh-CN',
  withCommands = true,
} = {}) {
  const registered = new Map();
  const restrictions = new Map();
  const disposers = [];
  const t = createTranslator(locale, { en: EN_DICTIONARY });
  const agent = {
    id: 'agent-1',
    ctx: {
      tools: {
        restrict(config) {
          const id = Symbol('r');
          restrictions.set(id, config);
          return () => restrictions.delete(id);
        },
      },
    },
  };

  const ctx = {
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard: () => () => {},
      restrict: () => () => {},
    },
    inject(deps, callback) {
      if (deps.includes('commands')) {
        if (!withCommands) return () => {};
        const scope = {
          commands: {
            register(def) {
              registered.set(def.name, def);
              return () => registered.delete(def.name);
            },
          },
          effect(fn) {
            const d = fn();
            if (typeof d === 'function') disposers.push(d);
          },
        };
        const res = callback(scope);
        if (typeof res === 'function') disposers.push(res);
        return () => {
          for (const d of disposers.splice(0).reverse()) d();
        };
      }
      return () => {};
    },
  };

  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent: () => 'ws-1',
    isRecordVisible,
    isToolAllowed,
    t,
  });
  sessionInjection.mountAgents({ agents: { list: () => [agent] }, on: () => () => {} });

  const disposeSlash = registerSlashMcp(ctx, {
    getRecords: () => records,
    getDescriptors: () => descriptors,
    sessionInjection,
    isRecordVisible,
    isToolAllowed,
    t,
  });

  return {
    agent,
    registered,
    restrictions,
    sessionInjection,
    async run(rawInput, targetAgent = agent) {
      const cmd = registered.get('mcp');
      assert.ok(cmd, '/mcp command should be registered');
      return cmd.handler({ rawInput, agent: targetAgent });
    },
    dispose() {
      disposeSlash();
      sessionInjection.dispose();
    },
  };
}

test('expandTargets expands category groups and deduplicates in order', () => {
  const groups = [
    { alias: '@Research', servers: ['arxiv', 'pubmed'] },
    { alias: '@Dev', servers: ['pubmed', 'github'] },
  ];
  assert.deepEqual(
    expandTargets(['@research', 'custom', '@dev', 'arxiv'], groups),
    ['arxiv', 'pubmed', 'custom', 'github'],
  );
});

test('buildCategoryGroups groups only enabled connections by catalog category', () => {
  const groups = buildCategoryGroups([
    { key: 'a', serverName: 'alpha', connectorId: 'c1', enabled: true },
    { key: 'b', serverName: 'beta', connectorId: 'c2', enabled: false },
    { key: 'c', serverName: 'gamma', connectorId: 'c3', enabled: true },
  ], [
    { id: 'c1', category: '科研' },
    { id: 'c2', category: '科研' },
    { id: 'c3', category: '效率工具' },
  ]);
  assert.deepEqual(groups, [
    { alias: '@科研', label: '科研', servers: ['alpha'] },
    { alias: '@效率工具', label: '效率工具', servers: ['gamma'] },
  ]);
});

test('/mcp lists visible connections, activates by server or @category, respects governance/scope, and drops cleanly', async () => {
  const records = [
    { key: 'k-crm', name: 'CRM', serverName: 'crm', connectorId: 'conn-crm', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-docs', name: 'Docs', serverName: 'docs', connectorId: 'conn-docs', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-always', name: 'Always', serverName: 'always_srv', connectorId: 'conn-always', enabled: true, injectionMode: 'always', workspace: 'ws-1' },
    { key: 'k-other', name: 'OtherWS', serverName: 'other_ws', connectorId: 'conn-other', enabled: true, injectionMode: 'session', workspace: 'ws-2' },
    { key: 'k-off', name: 'Disabled', serverName: 'off_srv', connectorId: 'conn-off', enabled: false, injectionMode: 'session', workspace: 'ws-1' },
  ];
  const descriptors = [
    { id: 'conn-crm', category: '企业数据' },
    { id: 'conn-docs', category: '企业数据' },
  ];
  const harness = createSlashHarness({
    records,
    descriptors,
    toolNames: ['mcp__crm__read', 'mcp__crm__denied', 'mcp__docs__search', 'mcp__always_srv__ping', 'mcp__other_ws__secret'],
    isRecordVisible: (record) => record.workspace === 'ws-1',
    isToolAllowed: (name) => name !== 'mcp__crm__denied',
  });

  try {
    const missingAgent = await harness.run('/mcp', null);
    assert.equal(missingAgent.kind, 'error');

    const initialList = await harness.run('/mcp');
    assert.equal(initialList.kind, 'success');
    assert.match(initialList.text, /@企业数据：crm, docs/);
    assert.match(initialList.text, /\[会话·未开\] crm/);
    assert.match(initialList.text, /\[自动注入\] always_srv/);
    assert.doesNotMatch(initialList.text, /other_ws|off_srv/);

    // /mcp @企业数据 激活同一分类下所有可见且有允许工具的 session 连接，并排除治理 deny 工具
    const groupActivate = await harness.run('/mcp @企业数据');
    assert.equal(groupActivate.kind, 'success');
    assert.match(groupActivate.text, /crm\(1工具\)/);
    assert.match(groupActivate.text, /docs\(1工具\)/);

    const activeList = await harness.run('/mcp');
    assert.match(activeList.text, /\[会话·已开 1\/1\] crm/);
    assert.match(activeList.text, /\[会话·已开 1\/1\] docs/);

    const st = harness.sessionInjection.status(harness.agent);
    assert.deepEqual(st.active.map((x) => x.publicName).sort(), ['mcp__crm__read', 'mcp__docs__search']);

    // 越界 / 停用 / 自动注入 目标分别按原有边界拒绝或跳过
    const edgeTargets = await harness.run('/mcp other_ws off_srv always_srv unknown_srv');
    assert.equal(edgeTargets.kind, 'success');
    assert.match(edgeTargets.text, /自动注入跳过：always_srv/);
    assert.match(edgeTargets.text, /other_ws\(当前工作区不可见\)/);
    assert.match(edgeTargets.text, /off_srv\(已停用\)/);
    assert.match(edgeTargets.text, /unknown_srv\(未找到连接\)/);

    // /mcp drop crm 只撤销 crm，保留 docs
    const dropOne = await harness.run('/mcp drop crm');
    assert.equal(dropOne.kind, 'success');
    assert.match(dropOne.text, /已撤销当前会话 MCP 激活：crm（剩余 1 个工具）/);
    assert.deepEqual(harness.sessionInjection.status(harness.agent).active.map((x) => x.publicName), ['mcp__docs__search']);

    // /mcp drop 全部撤销并明示 always 不受影响
    const dropAll = await harness.run('/mcp drop');
    assert.equal(dropAll.kind, 'success');
    assert.match(dropAll.text, /本次撤销 1 个，剩余 0 个/);
    assert.match(dropAll.text, /未受影响：1 个自动注入（always）连接/);
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);
  } finally {
    harness.dispose();
  }
  assert.equal(harness.registered.has('mcp'), false);
});

test('/mcp supports English locale and degrades cleanly when commands service is absent', async () => {
  const noCommands = createSlashHarness({ withCommands: false });
  assert.equal(noCommands.registered.size, 0);
  noCommands.dispose();

  const enHarness = createSlashHarness({
    locale: 'en',
    records: [{ key: 'k-crm', name: 'CRM', serverName: 'crm', enabled: true, injectionMode: 'session' }],
    toolNames: ['mcp__crm__read'],
  });
  try {
    const res = await enHarness.run('/mcp crm');
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Activated for current session: crm\(1 tools\)/);
    const list = await enHarness.run('/mcp');
    assert.match(list.text, /\[session·active 1\/1\] crm/);
    const dropped = await enHarness.run('/mcp drop');
    assert.match(dropped.text, /Deactivated session MCP tools/);
  } finally {
    enHarness.dispose();
  }
});
