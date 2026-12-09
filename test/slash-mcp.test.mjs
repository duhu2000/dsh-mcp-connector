import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionToolInjectionController } from '../lib/session-injection.js';
import {
  buildCategoryGroups,
  expandTargets,
  formatSelector,
  parseSlashInput,
  registerSlashMcp,
  resolveSelectors,
  restrictGroupsToRecords,
  tokenizeSelectors,
} from '../lib/slash-mcp.js';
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

/** 从 /mcp 输出里取出展示的 server 选择器（去重，保持展示顺序）。 */
function displayedServerSelectors(text) {
  const found = String(text).match(/server:[^\s,，：()]+/g) ?? [];
  return [...new Set(found)];
}

/** 从 /mcp 输出里取出展示的分组选择器，保留引号以便原样回填。 */
function displayedGroupSelectors(text) {
  const out = [];
  for (const match of String(text).matchAll(/^ {2}("(?:[^"\\]|\\.)*"|@[^：]+)：/gm)) out.push(match[1]);
  return out;
}

const withTarget = (text, name) => String(text).split(name).join('TARGET');

test('tokenizeSelectors 按引号切分目标，formatSelector 可原样回填', () => {
  assert.deepEqual(
    tokenizeSelectors('@企业 数据, crm，"@科研 数据"').map((token) => token.value),
    ['@企业', '数据', 'crm', '@科研 数据'],
  );
  assert.deepEqual(tokenizeSelectors('a，b   c').map((token) => token.value), ['a', 'b', 'c']);
  assert.equal(tokenizeSelectors('"drop"')[0].quoted, true);
  assert.equal(tokenizeSelectors('drop')[0].quoted, false);

  for (const value of ['server:crm', '@企业 数据', 'group:效率 工具', 'a"b']) {
    const rendered = formatSelector(value);
    assert.equal(tokenizeSelectors(rendered).length, 1, rendered);
    assert.equal(tokenizeSelectors(rendered)[0].value, value, rendered);
  }
  assert.equal(formatSelector('server:crm'), 'server:crm');
  assert.equal(formatSelector('@效率 工具'), '"@效率 工具"');
});

test('parseSlashInput 区分 add/drop 子命令与带引号的同名连接', () => {
  assert.deepEqual(parseSlashInput('/mcp'), { action: 'list', targets: [] });
  assert.deepEqual(parseSlashInput('/mcp   '), { action: 'list', targets: [] });
  assert.deepEqual(parseSlashInput('/mcp drop'), { action: 'drop', targets: [] });
  assert.deepEqual(
    parseSlashInput('/mcp drop server:drop').targets.map((token) => token.value),
    ['server:drop'],
  );
  assert.equal(parseSlashInput('/mcp drop server:drop').action, 'drop');
  assert.deepEqual(parseSlashInput('/mcp "drop"'), {
    action: 'activate',
    targets: [{ value: 'drop', quoted: true }],
  });
  assert.equal(parseSlashInput('/mcp add drop').action, 'activate');
  assert.deepEqual(
    parseSlashInput('/mcp add drop').targets.map((token) => token.value),
    ['drop'],
  );
  // 未加引号的普通目标仍然是激活路径，保持旧写法兼容
  assert.equal(parseSlashInput('/mcp crm docs').action, 'activate');
});

test('expandTargets 展开分组并按顺序去重（含含空格别名的引号写法）', () => {
  const groups = [
    { alias: '@Research', servers: ['arxiv', 'pubmed'] },
    { alias: '@Dev', servers: ['pubmed', 'github'] },
    { alias: '@效率 工具', servers: ['space_cat'] },
  ];
  assert.deepEqual(
    expandTargets(['@research', 'custom', '@dev', 'arxiv'], groups),
    ['arxiv', 'pubmed', 'custom', 'github'],
  );
  assert.deepEqual(expandTargets('"@效率 工具", custom', groups), ['space_cat', 'custom']);
  assert.deepEqual(expandTargets('group:科研, ghost', [{ alias: '@科研', servers: ['paper'] }]), ['paper', 'ghost']);
});

test('resolveSelectors 只在给定可见集合内解析，server: 前缀优先', () => {
  const visible = [
    { key: 'k-drop', serverName: 'drop' },
    { key: 'k-crm', serverName: 'crm' },
  ];
  const groups = [{ alias: '@企业 数据', servers: ['crm'] }];
  const names = (tokens) => resolveSelectors(tokens, { records: visible, groups })
    .map((entry) => entry.record?.serverName ?? null);

  assert.deepEqual(names([{ value: 'server:drop' }]), ['drop']);
  assert.deepEqual(names([{ value: 'drop' }]), ['drop']);
  assert.deepEqual(names([{ value: 'k-drop' }]), ['drop']);
  assert.deepEqual(names([{ value: '"@企业 数据"'.replace(/"/g, '') }]), ['crm']);
  assert.deepEqual(names([{ value: 'server:other' }]), [null]);
  assert.deepEqual(resolveSelectors([{ value: 'server:other' }], { records: visible, groups }),
    [{ label: 'other', record: null }]);

  // 分组里出现不可见的 serverName 时不会泄漏成「已解析」
  assert.deepEqual(
    resolveSelectors([{ value: 'group:混合' }], {
      records: visible,
      groups: [{ alias: '@混合', servers: ['crm', 'hidden_srv'] }],
    }).map((entry) => entry.label),
    ['crm', 'hidden_srv'],
  );
  assert.equal(
    resolveSelectors([{ value: 'group:混合' }], {
      records: visible,
      groups: [{ alias: '@混合', servers: ['crm', 'hidden_srv'] }],
    })[1].record,
    null,
  );
});

test('restrictGroupsToRecords 把隐藏连接从分组展示里剔除', () => {
  assert.deepEqual(
    restrictGroupsToRecords(
      [{ alias: '@x', label: 'x', servers: ['crm', 'hidden_srv'] }, { alias: '@y', servers: ['hidden_srv'] }],
      [{ serverName: 'crm' }],
    ),
    [{ alias: '@x', label: 'x', servers: ['crm'] }],
  );
});

test('buildCategoryGroups 只分组已启用连接', () => {
  assert.deepEqual(buildCategoryGroups([
    { key: 'a', serverName: 'alpha', connectorId: 'c1', enabled: true },
    { key: 'b', serverName: 'beta', connectorId: 'c2', enabled: false },
    { key: 'c', serverName: 'gamma', connectorId: 'c3', enabled: true },
  ], [
    { id: 'c1', category: '科研' },
    { id: 'c2', category: '科研' },
    { id: 'c3', category: '效率 工具' },
  ]), [
    { alias: '@科研', label: '科研', servers: ['alpha'] },
    { alias: '@效率 工具', label: '效率 工具', servers: ['gamma'] },
  ]);
});

function primaryRecords() {
  return [
    { key: 'k-crm', name: 'CRM', serverName: 'crm', connectorId: 'conn-crm', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-docs', name: 'Docs', serverName: 'docs', connectorId: 'conn-docs', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-drop', name: 'Drop', serverName: 'drop', connectorId: 'conn-drop', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-space', name: 'Space', serverName: 'space_cat', connectorId: 'conn-space', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-always', name: 'Always', serverName: 'always_srv', connectorId: 'conn-always', enabled: true, injectionMode: 'always', workspace: 'ws-1' },
    { key: 'k-other', name: 'OtherWS', serverName: 'other_ws', connectorId: 'conn-other', enabled: true, injectionMode: 'session', workspace: 'ws-2' },
    { key: 'k-hidden-always', name: 'HiddenAlways', serverName: 'hidden_always', connectorId: 'conn-hidden', enabled: true, injectionMode: 'always', workspace: 'ws-2' },
    { key: 'k-off', name: 'Disabled', serverName: 'off_srv', connectorId: 'conn-off', enabled: false, injectionMode: 'session', workspace: 'ws-1' },
  ];
}

function primaryDescriptors() {
  return [
    { id: 'conn-crm', category: '企业数据' },
    { id: 'conn-docs', category: '企业数据' },
    { id: 'conn-space', category: '效率 工具' },
  ];
}

const primaryToolNames = [
  'mcp__crm__read',
  'mcp__crm__denied',
  'mcp__docs__search',
  'mcp__drop__run',
  'mcp__space_cat__ask',
  'mcp__always_srv__ping',
  'mcp__other_ws__secret',
  'mcp__hidden_always__beat',
];

test('/mcp 展示的选择器可以原样回填，drop 子命令与同名连接不冲突', async () => {
  const harness = createSlashHarness({
    records: primaryRecords(),
    descriptors: primaryDescriptors(),
    toolNames: primaryToolNames,
    isRecordVisible: (record) => record.workspace === 'ws-1',
    isToolAllowed: (name) => name !== 'mcp__crm__denied',
  });

  try {
    const missingAgent = await harness.run('/mcp', null);
    assert.equal(missingAgent.kind, 'error');

    const list = await harness.run('/mcp');
    assert.equal(list.kind, 'success');
    assert.match(list.text, /@企业数据：server:crm, server:docs/);
    assert.match(list.text, /"@效率 工具"：server:space_cat/);
    assert.match(list.text, /\[会话·未开\] server:crm \(CRM\)/);
    assert.match(list.text, /\[自动注入\] server:always_srv/);
    assert.match(list.text, /server:drop/);
    assert.match(list.text, /提示：选择器可原样输入/);
    assert.doesNotMatch(list.text, /other_ws|off_srv|hidden_always/);

    // 展示出来的每一个 server 选择器都能原样回填并命中真实连接
    const serverSelectors = displayedServerSelectors(list.text);
    assert.deepEqual(serverSelectors.sort(), [
      'server:always_srv', 'server:crm', 'server:docs', 'server:drop', 'server:space_cat',
    ]);
    for (const selector of serverSelectors) {
      const res = await harness.run('/mcp ' + selector);
      assert.equal(res.kind, 'success', selector + ' -> ' + res.text);
      assert.doesNotMatch(res.text, /未找到连接|未观测到可用工具/, selector + ' -> ' + res.text);
    }
    assert.deepEqual(
      harness.sessionInjection.status(harness.agent).active.map((item) => item.publicName).sort(),
      ['mcp__crm__read', 'mcp__docs__search', 'mcp__drop__run', 'mcp__space_cat__ask'],
    );

    // 展示出来的分组选择器（含空格别名，按展示的引号写法）也能原样回填
    const groupSelectors = displayedGroupSelectors(list.text);
    assert.deepEqual(groupSelectors, ['@企业数据', '"@效率 工具"']);
    for (const selector of groupSelectors) {
      const res = await harness.run('/mcp ' + selector);
      assert.equal(res.kind, 'success', selector + ' -> ' + res.text);
      assert.doesNotMatch(res.text, /未找到连接|未观测到可用工具/, selector + ' -> ' + res.text);
    }

    // drop 不带目标：撤销全部，且不会把名为 drop 的连接当成目标
    const dropAll = await harness.run('/mcp drop');
    assert.equal(dropAll.kind, 'success');
    assert.match(dropAll.text, /已撤销当前会话的 MCP 工具激活（本次撤销 4 个，剩余 0 个）/);
    assert.match(dropAll.text, /未受影响：1 个自动注入（always）连接/);
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);

    // 名为 drop 的连接：三种无歧义写法都能精确选中
    for (const input of ['/mcp server:drop', '/mcp "drop"', '/mcp add drop']) {
      const res = await harness.run(input);
      assert.equal(res.kind, 'success', input + ' -> ' + res.text);
      assert.match(res.text, /drop\(1工具\)/, input + ' -> ' + res.text);
      await harness.run('/mcp drop');
    }

    // 定向撤销只影响指定目标（server: 前缀 + 逗号分隔混用）
    await harness.run('/mcp crm, server:drop');
    const dropOne = await harness.run('/mcp drop server:drop');
    assert.equal(dropOne.kind, 'success');
    assert.match(dropOne.text, /已撤销当前会话 MCP 激活：drop（剩余 1 个工具）/);
    assert.deepEqual(
      harness.sessionInjection.status(harness.agent).active.map((item) => item.publicName),
      ['mcp__crm__read'],
    );

    // 分组定向撤销同样支持引号别名与 group: 前缀
    const dropInactiveGroup = await harness.run('/mcp drop "group:效率 工具"');
    assert.equal(dropInactiveGroup.kind, 'success');
    assert.match(dropInactiveGroup.text, /未激活跳过：space_cat/);

    // add 子命令缺少目标时给出用法错误
    const addNoTarget = await harness.run('/mcp add');
    assert.equal(addNoTarget.kind, 'error');
    assert.match(addNoTarget.text, /未指定目标/);
  } finally {
    harness.dispose();
  }
  assert.equal(harness.registered.has('mcp'), false);
});

test('/mcp 对隐藏/停用与不存在目标给出同一结果（激活与定向撤销都一致）', async () => {
  const harness = createSlashHarness({
    records: primaryRecords(),
    descriptors: primaryDescriptors(),
    toolNames: primaryToolNames,
    isRecordVisible: (record) => record.workspace === 'ws-1',
    isToolAllowed: (name) => name !== 'mcp__crm__denied',
  });

  try {
    // 用隐藏连接的 key 选择：既不按 key 解析，也不能回显它的 serverName 或注入模式
    const hiddenByKey = await harness.run('/mcp k-hidden-always');
    assert.equal(hiddenByKey.kind, 'error');
    assert.equal(hiddenByKey.text, '未激活/失败：k-hidden-always(未找到连接)');
    assert.doesNotMatch(hiddenByKey.text, /hidden_always|自动注入/);

    const unknownByKey = await harness.run('/mcp k-ghost');
    assert.equal(withTarget(hiddenByKey.text, 'k-hidden-always'), withTarget(unknownByKey.text, 'k-ghost'));

    // 隐藏 serverName、停用连接与完全未知的名字：同一句提示
    const hiddenServer = await harness.run('/mcp other_ws');
    const disabledServer = await harness.run('/mcp off_srv');
    const unknownServer = await harness.run('/mcp ghost_srv');
    assert.equal(hiddenServer.kind, 'error');
    assert.equal(disabledServer.kind, 'error');
    assert.equal(unknownServer.kind, 'error');
    assert.equal(withTarget(hiddenServer.text, 'other_ws'), withTarget(unknownServer.text, 'ghost_srv'));
    assert.equal(withTarget(disabledServer.text, 'off_srv'), withTarget(unknownServer.text, 'ghost_srv'));
    for (const text of [hiddenServer.text, disabledServer.text, unknownServer.text]) {
      assert.doesNotMatch(text, /当前工作区不可见|已停用|自动注入|always/);
    }

    // 定向撤销走同一个可见集合：隐藏/停用/未知同样不可区分
    const dropHiddenByKey = await harness.run('/mcp drop k-hidden-always');
    const dropUnknownByKey = await harness.run('/mcp drop k-ghost');
    assert.equal(dropHiddenByKey.kind, 'error');
    assert.equal(withTarget(dropHiddenByKey.text, 'k-hidden-always'), withTarget(dropUnknownByKey.text, 'k-ghost'));
    assert.doesNotMatch(dropHiddenByKey.text, /hidden_always|自动注入|未激活跳过/);

    const dropHiddenServer = await harness.run('/mcp drop other_ws');
    const dropDisabledServer = await harness.run('/mcp drop off_srv');
    const dropUnknownServer = await harness.run('/mcp drop ghost_srv');
    assert.equal(withTarget(dropHiddenServer.text, 'other_ws'), withTarget(dropUnknownServer.text, 'ghost_srv'));
    assert.equal(withTarget(dropDisabledServer.text, 'off_srv'), withTarget(dropUnknownServer.text, 'ghost_srv'));

    // 可见的 always 连接仍然给出明确说明（这条不涉及隐藏信息）
    const dropAlways = await harness.run('/mcp drop always_srv');
    assert.match(dropAlways.text, /自动注入（always）不受 \/mcp drop 影响：always_srv/);
  } finally {
    harness.dispose();
  }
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
    assert.match(list.text, /\[session·active 1\/1\] server:crm/);
    assert.match(list.text, /Tip: enter selectors exactly as shown/);
    const dropped = await enHarness.run('/mcp drop');
    assert.match(dropped.text, /Deactivated session MCP tools/);
    const unknown = await enHarness.run('/mcp ghost_srv');
    assert.match(unknown.text, /ghost_srv\(connection not found\)/);
  } finally {
    enHarness.dispose();
  }
});
