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
    async run(line, targetAgent = agent) {
      const cmd = registered.get('mcp');
      assert.ok(cmd, '/mcp command should be registered');
      const match = /^\/mcp(?=\s|$)/i.exec(line);
      assert.ok(match, 'test input should start with /mcp');
      return cmd.handler({ rawInput: line.slice(match[0].length), agent: targetAgent });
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
  assert.deepEqual(parseSlashInput(''), { action: 'list', targets: [] });
  assert.deepEqual(parseSlashInput('   '), { action: 'list', targets: [] });
  assert.deepEqual(parseSlashInput('drop'), { action: 'drop', targets: [] });
  assert.deepEqual(
    parseSlashInput('drop server:drop').targets.map((token) => token.value),
    ['server:drop'],
  );
  assert.equal(parseSlashInput('drop server:drop').action, 'drop');
  assert.deepEqual(parseSlashInput('"drop"'), {
    action: 'activate',
    targets: [{ value: 'drop', quoted: true }],
  });
  assert.equal(parseSlashInput('add drop').action, 'activate');
  assert.deepEqual(
    parseSlashInput('add drop').targets.map((token) => token.value),
    ['drop'],
  );
  // 未加引号的普通目标仍然是激活路径，保持旧写法兼容
  assert.equal(parseSlashInput('crm docs').action, 'activate');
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

test('裸名同名时按 serverName → 连接 key → 分组别名解析，显式前缀不混用', () => {
  const records = [
    { key: 'shared', serverName: 'alpha' },
    { key: 'alpha', serverName: 'shared' },
  ];
  const groups = [
    { alias: '@shared', servers: ['alpha'] },
    { alias: '@alpha', servers: ['shared'] },
  ];
  const plan = (value) => resolveSelectors([{ value }], { records, groups });

  // 裸名 shared 同时是第二条的 serverName、第一条的连接 key 和分组别名：serverName 优先
  assert.deepEqual(plan('shared').map((entry) => entry.record?.serverName ?? null), ['shared']);
  assert.equal(plan('shared').length, 1);
  // 裸名 alpha 同时是连接 serverName、另一条的 key 和分组别名：仍是 serverName 优先
  assert.deepEqual(plan('alpha').map((entry) => entry.record?.serverName ?? null), ['alpha']);
  // 显式 server:/分组前缀各自只认自己的命名空间，不会回退到其他命名空间
  assert.deepEqual(plan('server:shared').map((entry) => entry.record?.serverName ?? null), ['shared']);
  assert.deepEqual(plan('group:shared').map((entry) => entry.record?.serverName ?? null), ['alpha']);
  assert.deepEqual(plan('@SHARED').map((entry) => entry.record?.serverName ?? null), ['alpha']);

  const records2 = [
    { key: 'onlykey', serverName: 'x' },
    { key: 'k2', serverName: 'y' },
  ];
  const groups2 = [
    { alias: '@onlykey', servers: ['y'] },
    { alias: '@solo', servers: ['x'] },
  ];
  const plan2 = (value) => resolveSelectors([{ value }], { records: records2, groups: groups2 });
  // 无 serverName 命中时裸名先命中连接 key，而不是同名分组别名
  assert.deepEqual(plan2('onlykey').map((entry) => entry.record?.serverName ?? null), ['x']);
  assert.deepEqual(plan2('group:onlykey').map((entry) => entry.record?.serverName ?? null), ['y']);
  // 裸名只在 serverName 与 key 都未命中时才回退到分组别名
  assert.deepEqual(plan2('solo').map((entry) => entry.record?.serverName ?? null), ['x']);
  assert.equal(plan2('server:onlykey')[0].record, null);
  assert.equal(plan2('server:solo')[0].record, null);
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

    // Host strips exactly one command prefix. A second one is invalid, not a drop-all.
    const beforeInvalid = harness.sessionInjection.status(harness.agent);
    for (const input of ['/mcp /mcp', '/mcp /mcp drop', '/mcp /MCP DROP', '/mcp /mcp add crm']) {
      const malformed = await harness.run(input);
      assert.equal(malformed.kind, 'error', input);
      const afterInvalid = harness.sessionInjection.status(harness.agent);
      assert.equal(afterInvalid.revision, beforeInvalid.revision, input);
      assert.deepEqual(afterInvalid.active, beforeInvalid.active, input);
    }

    // drop 不带目标：撤销全部，且不会把名为 drop 的连接当成目标
    const dropAll = await harness.run('/mcp drop');
    assert.equal(dropAll.kind, 'success');
    assert.match(dropAll.text, /已撤销当前会话在此工作区可见的 MCP 工具激活（本次撤销 4 个，剩余 0 个）/);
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

test('/mcp drop 只撤销当前工作区可见的激活，切回原工作区后仍可定向撤销', async (t) => {
  let workspace = 'ws-2';
  const harness = createSlashHarness({
    records: primaryRecords(),
    toolNames: primaryToolNames,
    isRecordVisible: (record) => record.workspace === workspace,
  });
  t.after(() => harness.dispose());
  const status = () => harness.sessionInjection.status(harness.agent);
  assert.equal((await harness.run('/mcp add other_ws')).kind, 'success');
  const initial = status();
  assert.equal(initial.activeCount, 1);

  workspace = 'ws-1';
  const empty = await harness.run('/mcp drop');
  assert.equal(empty.kind, 'success');
  assert.match(empty.text, /当前会话在此工作区没有已激活的 MCP 工具/);
  assert.equal(status().revision, initial.revision);
  assert.equal((await harness.run('/mcp add docs')).kind, 'success');
  const drop = await harness.run('/mcp drop');
  assert.equal(drop.kind, 'success');
  assert.match(drop.text, /本次撤销 1 个，剩余 0 个/);
  assert.doesNotMatch(drop.text, /other_ws/);
  assert.equal(status().activeCount, 0);

  workspace = 'ws-2';
  assert.deepEqual(status().active, initial.active);
  assert.equal((await harness.run('/mcp drop other_ws')).kind, 'success');
  assert.equal(status().activeCount, 0);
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
    assert.match(dropped.text, /Deactivated session MCP tools visible in this workspace/);
    const unknown = await enHarness.run('/mcp ghost_srv');
    assert.match(unknown.text, /ghost_srv\(connection not found\)/);
  } finally {
    enHarness.dispose();
  }
});

test('空或未闭合选择器不会改变已有激活', async () => {
  const harness = createSlashHarness({ records: primaryRecords(), toolNames: primaryToolNames });
  try {
    await harness.run('/mcp crm');
    const before = harness.sessionInjection.status(harness.agent);
    for (const input of ['/mcp drop ""', '/mcp drop ,', '/mcp drop server:',
      '/mcp drop "crm', '/mcp drop crm "docs', '/mcp add "docs',
      '/mcp drop crm ,,', '/mcp drop crm,', '/mcp drop crm，',
      '/mcp drop crm, ,docs', '/mcp drop crm，,docs', '/mcp drop ,crm',
      '/mcp drop crm, ""', '/mcp add docs,,crm', '/mcp add docs,',
      '/mcp docs， ,crm', '/mcp add ,docs', '/mcp add docs ""']) {
      const result = await harness.run(input);
      assert.equal(result.kind, 'error', input);
      const after = harness.sessionInjection.status(harness.agent);
      assert.equal(after.revision, before.revision, input);
      assert.deepEqual(after.active, before.active, input);
    }
  } finally { harness.dispose(); }
});

// ---------------------------------------------------------------------------
// /mcp --sub（显式授予/撤销）：解析与流程
// ---------------------------------------------------------------------------

const subRecord = (key, serverName, extra = {}) => ({
  key,
  serverName,
  enabled: true,
  injectionMode: 'session',
  ...extra,
});

const subActive = (publicName, connectionKey, extra = {}) => ({
  publicName,
  connectionKey,
  activatedAt: 1_000,
  expiresAt: 9_999_999_999_999,
  source: 'user-confirmed',
  ...extra,
});

function createSubHarness({
  records = [],
  toolNames = [],
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  workspaceIdForAgent = (agent) => agent?.__workspace,
  locale = 'zh-CN',
} = {}) {
  const t = createTranslator(locale, { en: EN_DICTIONARY });
  const source = { id: 'parent', __workspace: 'ws-1', session: { header: { id: 'parent' } } };
  const target = {
    id: 'sub-1',
    __workspace: 'ws-1',
    session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
  };
  const states = new Map();
  const calls = { activate: [], deactivate: [] };
  const registered = new Map();

  const stateOf = (agent, create = false) => {
    let state = states.get(agent);
    if (!state && create) {
      state = { revision: 0, active: [], maskSync: 'synced' };
      states.set(agent, state);
    }
    return state;
  };
  const statusOf = (agent) => {
    const state = states.get(agent);
    return {
      agentId: agent.id,
      workspaceId: agent.__workspace ?? null,
      revision: state?.revision ?? 0,
      active: (state?.active ?? []).map((entry) => ({ ...entry })),
      activeCount: state?.active?.length ?? 0,
      maskSync: state?.maskSync ?? 'synced',
    };
  };

  const harness = {
    t,
    source,
    target,
    live: [source, target],
    states,
    calls,
    agentsUnavailable: false,
    observeThrows: false,
    recordsReads: 0,
    onStatus: null,
    setActive(agent, entries) {
      states.set(agent, {
        revision: 1,
        active: entries.map((entry) => ({ ...entry })),
        maskSync: 'synced',
      });
    },
    stateOf,
  };

  const defaultActivate = (agent, input) => {
    const state = stateOf(agent, true);
    const now = Date.now();
    for (const name of input.publicNames ?? []) {
      const entry = {
        publicName: name,
        connectionKey: input.connectionKey,
        source: 'user-confirmed',
        activatedAt: now,
        expiresAt: now + (input.ttlMinutes ?? 30) * 60_000,
      };
      const index = state.active.findIndex((item) => item.publicName === name);
      if (index >= 0) state.active[index] = entry;
      else state.active.push(entry);
    }
    if ((input.publicNames ?? []).length > 0) state.revision += 1;
    return { ...statusOf(agent), activated: [...(input.publicNames ?? [])], nextInferenceBoundary: true };
  };
  const defaultDeactivate = (agent, input) => {
    const state = stateOf(agent, true);
    const requested = new Set(Array.isArray(input.publicNames) ? input.publicNames : []);
    const before = state.active.length;
    state.active = state.active.filter((entry) => !requested.has(entry.publicName));
    const changed = state.active.length !== before;
    if (changed) state.revision += 1;
    return { ...statusOf(agent), changed };
  };
  harness.defaultActivate = defaultActivate;
  harness.defaultDeactivate = defaultDeactivate;

  const sessionInjection = {
    status(agent) {
      const result = statusOf(agent);
      if (typeof harness.onStatus === 'function') harness.onStatus(agent, result);
      return result;
    },
    activate(agent, input) {
      calls.activate.push({
        agent,
        input: { ...input, publicNames: [...(input.publicNames ?? [])] },
      });
      return (harness.activateImpl ?? defaultActivate)(agent, input);
    },
    deactivate(agent, input) {
      calls.deactivate.push({
        agent,
        input: { ...input, ...(input.publicNames ? { publicNames: [...input.publicNames] } : {}) },
      });
      return (harness.deactivateImpl ?? defaultDeactivate)(agent, input);
    },
  };

  const ctx = {
    tools: {
      definitions: () => {
        if (harness.observeThrows) throw new Error('host-tools-observer-broken');
        return toolNames.map((name) => ({ name }));
      },
      restrict: () => () => {},
      guard: () => () => {},
    },
    inject(deps, callback) {
      if (!deps.includes('commands')) return () => {};
      const scope = {
        commands: {
          register(definition) {
            registered.set(definition.name, definition);
            return () => registered.delete(definition.name);
          },
        },
        effect(fn) { fn(); },
      };
      callback(scope);
      return () => {};
    },
  };

  registerSlashMcp(ctx, {
    getRecords: () => {
      harness.recordsReads += 1;
      return records;
    },
    getDescriptors: () => [],
    sessionInjection,
    isRecordVisible,
    isToolAllowed,
    getLiveAgents: () => (harness.agentsUnavailable ? null : {
      list: () => [...harness.live],
      get: (id) => harness.live.find((agent) => agent.id === id),
    }),
    workspaceIdForAgent,
    t,
  });

  harness.records = records;
  harness.command = () => {
    const command = registered.get('mcp');
    assert.ok(command, '/mcp command should be registered');
    return command;
  };
  harness.run = async (line, agent = source) => {
    const command = harness.command();
    const match = /^\/mcp(?=\s|$)/i.exec(line);
    assert.ok(match, 'test input should start with /mcp');
    return command.handler({ rawInput: line.slice(match[0].length), agent });
  };
  return harness;
}

function makeHeldSubHarness({ records, toolNames, sourceEntries, targetEntries = [], ...options } = {}) {
  const harness = createSubHarness({ records, toolNames, ...options });
  harness.setActive(harness.source, sourceEntries);
  if (targetEntries.length > 0) harness.setActive(harness.target, targetEntries);
  return harness;
}

test('/mcp --sub 解析：旧语法保持不变，新形态带 subSessionId，非法形态拒绝', () => {
  assert.deepEqual(parseSlashInput(''), { action: 'list', targets: [] });
  assert.deepEqual(parseSlashInput('drop'), { action: 'drop', targets: [] });
  assert.deepEqual(parseSlashInput('server:a'), {
    action: 'activate',
    targets: [{ value: 'server:a', quoted: false }],
  });
  assert.deepEqual(parseSlashInput('add server:a'), {
    action: 'activate',
    targets: [{ value: 'server:a', quoted: false }],
  });
  assert.deepEqual(parseSlashInput('drop server:a'), {
    action: 'drop',
    targets: [{ value: 'server:a', quoted: false }],
  });
  assert.equal(parseSlashInput('"--sub" server:a').subSessionId, undefined);
  assert.deepEqual(parseSlashInput('--sub s1 server:a'), {
    action: 'activate',
    targets: [{ value: 'server:a', quoted: false }],
    subSessionId: 's1',
  });
  assert.deepEqual(parseSlashInput('--sub "s1" server:a'), {
    action: 'activate',
    targets: [{ value: 'server:a', quoted: false }],
    subSessionId: 's1',
  });
  assert.deepEqual(parseSlashInput('drop --sub s1'), {
    action: 'drop',
    targets: [],
    subSessionId: 's1',
  });
  assert.deepEqual(parseSlashInput('drop --sub s1 @grp'), {
    action: 'drop',
    targets: [{ value: '@grp', quoted: false }],
    subSessionId: 's1',
  });
  assert.deepEqual(parseSlashInput('--sub s1 drop'), {
    action: 'activate',
    targets: [{ value: 'drop', quoted: false }],
    subSessionId: 's1',
  });
  assert.deepEqual(parseSlashInput('"drop" server:a'), {
    action: 'activate',
    targets: [{ value: 'drop', quoted: true }, { value: 'server:a', quoted: false }],
  });

  const rejects = (input, code) => assert.throws(
    () => parseSlashInput(input),
    (error) => (code ? error.code === code : true),
    input,
  );
  rejects('--sub');
  rejects('drop --sub');
  rejects('--sub s1', 'MISSING_SUB_TARGET');
  rejects('--sub s1 --sub s2 server:a');
  rejects('--sub --sub s2 server:a');
  rejects('drop --sub s1 --sub s2');
  rejects('add --sub s1 server:a');
  rejects('server:a --sub s1');
  rejects('drop server:a --sub s1');
  rejects('--sub s1 --flag server:a');
  rejects('--sub s1 -- server:a');
  rejects('--sub s1\u0001 server:a');
  rejects('--sub "s\u0001" server:a');
  rejects('--sub " " server:a');
  assert.throws(() => parseSlashInput('--sub s1'), /missing target/);
});

test('/mcp --sub 授予：只传新增项、已有项不续期、固定 30 分钟 TTL、多连接按序逐次提交', async () => {
  const records = [subRecord('a', 'srvA'), subRecord('b', 'srvB')];
  const toolNames = ['mcp__srvA__one', 'mcp__srvA__two', 'mcp__srvB__one'];
  const harness = createSubHarness({ records, toolNames });
  harness.setActive(harness.source, [
    subActive('mcp__srvA__one', 'a'),
    subActive('mcp__srvA__two', 'a'),
    subActive('mcp__srvB__one', 'b'),
  ]);
  harness.setActive(harness.target, [
    subActive('mcp__srvA__one', 'a', { activatedAt: 111, expiresAt: 222 }),
  ]);
  const before = Date.now();
  const result = await harness.run('/mcp --sub sub-1 server:srvA server:srvB');
  const after = Date.now();

  assert.equal(result.kind, 'success', result.text);
  assert.equal(harness.calls.activate.length, 2);
  assert.equal(harness.calls.activate[0].agent, harness.target);
  assert.deepEqual(harness.calls.activate[0].input, {
    connectionKey: 'a',
    publicNames: ['mcp__srvA__two'],
    ttlMinutes: 30,
    expectedRevision: 1,
    confirmed: true,
  });
  assert.deepEqual(harness.calls.activate[1].input, {
    connectionKey: 'b',
    publicNames: ['mcp__srvB__one'],
    ttlMinutes: 30,
    expectedRevision: 2,
    confirmed: true,
  });
  const state = harness.states.get(harness.target);
  const existing = state.active.find((entry) => entry.publicName === 'mcp__srvA__one');
  assert.equal(existing.expiresAt, 222, '已有激活不得续期');
  const fresh = state.active.find((entry) => entry.publicName === 'mcp__srvA__two');
  assert.ok(fresh.expiresAt >= before + 30 * 60_000 && fresh.expiresAt <= after + 30 * 60_000, '新项 TTL 为 30 分钟');
  assert.match(result.text, /已为子会话 sub-1 激活/);
  assert.match(result.text, /子会话 sub-1 已激活（未续期）：srvA\(1工具\)/);
  assert.match(result.text, /下一次模型推理边界/);
  assert.match(result.text, /已有激活不续期/);
  assert.match(result.text, /toolFilter/);
});

test('/mcp --sub 目标资格 G0–G5：所有非法目标同一 E_TARGET，不写状态', async () => {
  const make = () => makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__one'],
    sourceEntries: [subActive('mcp__srvA__one', 'a')],
  });
  const cases = [
    ['target not live', (h) => { h.live.splice(1, 1); }, 'sub-1'],
    ['origin side', (h) => { h.target.session.header.origin = 'side'; }, 'sub-1'],
    ['origin rewind', (h) => { h.target.session.header.origin = 'rewind'; }, 'sub-1'],
    ['origin undefined', (h) => { delete h.target.session.header.origin; }, 'sub-1'],
    ['grandchild', (h) => { h.target.session.header.parentSession = 'other'; }, 'sub-1'],
    ['header id mismatch', (h) => { h.target.session.header.id = 'other'; }, 'sub-1'],
    ['missing header', (h) => { h.target.session = {}; }, 'sub-1'],
    ['cross workspace', (h) => { h.target.__workspace = 'ws-2'; }, 'sub-1'],
    ['workspace unavailable', (h) => { h.target.__workspace = undefined; }, 'sub-1'],
  ];
  for (const [name, mutate, sessionId] of cases) {
    const harness = make();
    mutate(harness);
    const result = await harness.run('/mcp --sub ' + sessionId + ' server:srvA');
    assert.equal(result.kind, 'error', name);
    assert.ok(
      result.text.includes('目标子会话不存在、不可访问或不是当前会话的直属 subagent（仅接受精确 sessionId）：' + sessionId),
      name + ' -> ' + result.text,
    );
    assert.equal(harness.calls.activate.length, 0, name);
  }

  // 自身（source 的 id 被当作目标）
  const selfHarness = make();
  const selfResult = await selfHarness.run('/mcp --sub parent server:srvA');
  assert.equal(selfResult.kind, 'error');
  assert.ok(selfResult.text.includes('：parent'));
  assert.equal(selfHarness.calls.activate.length, 0);

  // 环境不可用（live agents 服务缺失）
  const envHarness = make();
  envHarness.agentsUnavailable = true;
  const envResult = await envHarness.run('/mcp --sub sub-1 server:srvA');
  assert.equal(envResult.kind, 'error');
  assert.match(envResult.text, /当前 Host 的 Agent 会话服务不可用，无法定位子会话/);
  assert.equal(envHarness.calls.activate.length, 0);
});

test('/mcp --sub 授予集合严格收窄：未持有/治理拒绝/未观测/不可见/allowlist/always 均跳过', async () => {
  const records = [
    subRecord('held', 'held'),
    subRecord('notheld', 'notheld'),
    subRecord('deny', 'deny'),
    subRecord('inv', 'inv'),
    subRecord('noobs', 'noobs'),
    subRecord('alw', 'alwaysSrv', { injectionMode: 'always' }),
    subRecord('allow', 'allowSrv', { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['parent'] } }),
    subRecord('hidden', 'hiddenSrv', { enabled: false }),
  ];
  const toolNames = [
    'mcp__held__x', 'mcp__notheld__x', 'mcp__deny__x', 'mcp__inv__x',
    'mcp__alwaysSrv__x', 'mcp__allowSrv__x', 'mcp__hiddenSrv__x',
  ];
  const harness = makeHeldSubHarness({
    records,
    toolNames,
    sourceEntries: [
      subActive('mcp__held__x', 'held'),
      subActive('mcp__deny__x', 'deny'),
      subActive('mcp__inv__x', 'inv'),
      subActive('mcp__noobs__x', 'noobs'),
      subActive('mcp__alwaysSrv__x', 'alw'),
      subActive('mcp__allowSrv__x', 'allow'),
      subActive('mcp__hiddenSrv__x', 'hidden'),
    ],
    isRecordVisible: (record, agent) => !(agent.id === 'sub-1' && record.key === 'inv'),
    isToolAllowed: (name) => name !== 'mcp__deny__x',
  });
  const result = await harness.run(
    '/mcp --sub sub-1 server:held server:notheld server:deny server:inv server:noobs '
    + 'server:alwaysSrv server:allowSrv server:hiddenSrv server:missing',
  );
  assert.equal(result.kind, 'success', result.text);
  assert.equal(harness.calls.activate.length, 1);
  assert.deepEqual(harness.calls.activate[0].input.publicNames, ['mcp__held__x']);
  assert.equal(harness.calls.activate[0].input.connectionKey, 'held');
  for (const fragment of [
    '仅限指定会话使用，/mcp 无法激活：allowSrv',
    '自动注入跳过：alwaysSrv',
    'inv(目标子会话不可见)',
    'noobs(未观测到可用工具)',
    'deny(治理策略未允许)',
    'notheld(当前会话未激活该连接的工具)',
    'missing(未找到连接)',
  ]) {
    assert.ok(result.text.includes(fragment), fragment + ' not in ' + result.text);
  }
  assert.ok(result.text.includes('hiddenSrv(未找到连接)'), '停用连接与不存在同样处理：' + result.text);
  assert.ok(!result.text.includes('hiddenSrv(目标子会话不可见)'), '停用连接不得走到目标可见性分支');
  // status.active 存在但治理拒绝的项绝不进入授予
  assert.ok(!harness.calls.activate.some((call) => call.input.publicNames.includes('mcp__deny__x')));
});

test('/mcp --sub 事务：冲突未写入、状态漂移、未执行与已写入同步未知可区分', async () => {
  const records = [subRecord('a', 'srvA'), subRecord('b', 'srvB'), subRecord('c', 'srvC')];
  const toolNames = ['mcp__srvA__x', 'mcp__srvB__x', 'mcp__srvC__x'];
  const sourceEntries = [
    subActive('mcp__srvA__x', 'a'),
    subActive('mcp__srvB__x', 'b'),
    subActive('mcp__srvC__x', 'c'),
  ];
  const make = () => makeHeldSubHarness({ records, toolNames, sourceEntries });

  // 第二连接预写入报错（无已提交标记）→ 冲突未写入，第三项未执行，不重试
  const conflict = make();
  let calls = 0;
  conflict.activateImpl = (agent, input) => {
    calls += 1;
    if (calls === 2) throw new Error('会话工具状态已变化（当前 revision=9），请重新预览');
    return conflict.defaultActivate(agent, input);
  };
  const conflictResult = await conflict.run('/mcp --sub sub-1 server:srvA server:srvB server:srvC');
  assert.equal(conflictResult.kind, 'error');
  assert.equal(conflict.calls.activate.length, 2, '冲突后不得继续提交后续连接');
  assert.match(conflictResult.text, /已为子会话 sub-1 激活：srvA\(1工具\)/);
  assert.match(conflictResult.text, /srvB\(状态冲突，未写入\)/);
  assert.match(conflictResult.text, /srvC\(未执行：状态已变化或前项异常\)/);

  // 预检后 revision 漂移 → 冲突未写入，不调用 activate
  const drift = make();
  let targetStatusCalls = 0;
  drift.onStatus = (agent, result) => {
    if (agent !== drift.target) return;
    targetStatusCalls += 1;
    if (targetStatusCalls === 2) result.revision = 99;
  };
  const driftResult = await drift.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(driftResult.kind, 'error');
  assert.equal(drift.calls.activate.length, 0);
  assert.match(driftResult.text, /srvA\(状态冲突，未写入\)/);
  assert.match(driftResult.text, /srvB\(未执行：状态已变化或前项异常\)/);

  // 写入后抛错带 mutationCommitted → 已写入同步未知（revision），禁止重放，后续未执行
  const committed = make();
  committed.activateImpl = (agent, input) => {
    const state = committed.stateOf(agent, true);
    state.revision += 1;
    state.active.push(...input.publicNames.map((name) => subActive(name, input.connectionKey)));
    const error = new Error('refresh failed after commit');
    error.mutationCommitted = true;
    error.revision = state.revision;
    throw error;
  };
  const committedResult = await committed.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(committedResult.kind, 'error');
  assert.equal(committed.calls.activate.length, 1, '已写入后不得重试');
  assert.match(committedResult.text, /srvA\(已写入但目标同步未知，revision=1，请勿重放\)/);
  assert.match(committedResult.text, /srvB\(未执行：状态已变化或前项异常\)/);
  assert.match(committedResult.text, /已写入逐连接明细/);
  assert.match(committedResult.text, /srvA\(1工具，revision=1，工具：mcp__srvA__x，原因：/);
  assert.match(committedResult.text, /已写入部分禁止整条重放/);
  assert.ok(!committedResult.text.includes('已为子会话 sub-1 激活'));
});

test('/mcp --sub 授予：maskSync 三态 + 缺失 fail-closed', async () => {
  const records = [subRecord('a', 'srvA'), subRecord('b', 'srvB')];
  const toolNames = ['mcp__srvA__x', 'mcp__srvB__x'];
  const sourceEntries = [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')];
  const make = () => makeHeldSubHarness({ records, toolNames, sourceEntries });

  const pending = make();
  pending.activateImpl = (agent, input) => ({ ...pending.defaultActivate(agent, input), maskSync: 'pending' });
  const pendingResult = await pending.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(pendingResult.kind, 'success', pendingResult.text);
  assert.equal(pending.calls.activate.length, 2);
  assert.match(pendingResult.text, /子会话可见性掩码同步待刷新，请勿重放/);
  assert.match(pendingResult.text, /srvA\(1工具，revision=1，工具：mcp__srvA__x\)/);
  assert.match(pendingResult.text, /srvB\(1工具，revision=2，工具：mcp__srvB__x\)/);

  for (const [label, mutate] of [
    ['failed', (agent, input, h) => ({ ...h.defaultActivate(agent, input), maskSync: 'failed' })],
    ['missing', (agent, input, h) => {
      const result = { ...h.defaultActivate(agent, input) };
      delete result.maskSync;
      return result;
    }],
  ]) {
    const harness = make();
    harness.activateImpl = (agent, input) => mutate(agent, input, harness);
    const result = await harness.run('/mcp --sub sub-1 server:srvA server:srvB');
    assert.equal(result.kind, 'error', label);
    assert.equal(harness.calls.activate.length, 1, label + ': 同步未知后不得继续写入');
    assert.match(result.text, /srvA\(已写入但目标同步未知，revision=1，请勿重放\)/, label + ' -> ' + result.text);
    assert.match(result.text, /srvB\(未执行：状态已变化或前项异常\)/, label);
  }

  // 返回结构异常（activated 缺失）也按已写入但状态复核异常处理，不重放
  const badShape = make();
  badShape.activateImpl = (agent, input) => ({ ...badShape.defaultActivate(agent, input), activated: [] });
  const badResult = await badShape.run('/mcp --sub sub-1 server:srvA');
  assert.equal(badResult.kind, 'error');
  assert.match(badResult.text, /已写入但状态复核异常/);
  assert.match(badResult.text, /禁止重放/);
});

test('/mcp drop --sub 只撤销双方交集成对激活，空集拒绝且绝不调用 deactivate', async () => {
  const records = [
    subRecord('a', 'srvA'),
    subRecord('b', 'srvB'),
    subRecord('c', 'srvC'),
    subRecord('tinv', 'tinv'),
  ];
  const toolNames = ['mcp__srvA__one', 'mcp__srvA__two', 'mcp__srvB__three', 'mcp__srvC__four', 'mcp__tinv__x'];
  const sourceEntries = [
    subActive('mcp__srvA__one', 'a'),
    subActive('mcp__srvA__two', 'a'),
    subActive('mcp__srvB__three', 'b'),
    subActive('mcp__tinv__x', 'tinv'),
  ];
  const targetEntries = [
    subActive('mcp__srvA__one', 'a'),
    subActive('mcp__srvA__two', 'a'),
    subActive('mcp__srvB__three', 'b'),
    subActive('mcp__srvC__four', 'c'),
    subActive('mcp__srvB__indep', 'b'),
    subActive('mcp__tinv__x', 'tinv'),
  ];
  const make = () => makeHeldSubHarness({
    records,
    toolNames,
    sourceEntries,
    targetEntries,
    isRecordVisible: (record, agent) => !(agent.id === 'sub-1' && record.key === 'tinv'),
  });

  const harness = make();
  const result = await harness.run('/mcp drop --sub sub-1');
  assert.equal(result.kind, 'success', result.text);
  assert.equal(harness.calls.deactivate.length, 1);
  assert.equal(harness.calls.deactivate[0].agent, harness.target);
  const input = harness.calls.deactivate[0].input;
  assert.deepEqual(input, {
    expectedRevision: 1,
    publicNames: ['mcp__srvA__one', 'mcp__srvA__two', 'mcp__srvB__three'],
  });
  assert.equal('connectionKey' in input, false, '按 publicNames 精确删除，不传 connectionKey');
  const left = harness.states.get(harness.target).active.map((entry) => entry.publicName).sort();
  assert.deepEqual(left, ['mcp__srvB__indep', 'mcp__srvC__four', 'mcp__tinv__x'], '独立/不可见/非持有的目标激活必须保留');
  assert.equal(harness.states.get(harness.source).active.length, sourceEntries.length, '不得修改 source 自身');
  assert.match(result.text, /已撤销子会话 sub-1 的激活/);
  assert.match(result.text, /srvA\(2工具\)/);
  assert.match(result.text, /下一次模型推理边界/);

  // 选择器限定：只撤销 srvB
  const scoped = make();
  const scopedResult = await scoped.run('/mcp drop --sub sub-1 server:srvB');
  assert.equal(scopedResult.kind, 'success', scopedResult.text);
  assert.deepEqual(scoped.calls.deactivate[0].input.publicNames, ['mcp__srvB__three']);
  assert.ok(scoped.states.get(scoped.target).active.some((entry) => entry.publicName === 'mcp__srvA__one'));

  // 空集：目标只有独立激活 → 拒绝且绝不调用 deactivate
  const empty = makeHeldSubHarness({
    records,
    toolNames,
    sourceEntries: [subActive('mcp__srvC__four', 'c')],
    targetEntries: [subActive('mcp__srvC__four', 'c', { source: 'independent' })],
  });
  // source 持有 c 但 target 同名激活的 connectionKey 正常；改为 source 未持有的独立项
  empty.setActive(empty.source, [subActive('mcp__srvA__one', 'a')]);
  const emptyResult = await empty.run('/mcp drop --sub sub-1');
  assert.equal(emptyResult.kind, 'error');
  assert.equal(empty.calls.deactivate.length, 0, '空集拒绝，绝不调用 deactivate');
  assert.match(emptyResult.text, /没有可撤销的授权/);

  // 成对校验：同名但 connectionKey 归属不符 → 不撤销
  const mismatch = makeHeldSubHarness({
    records,
    toolNames,
    sourceEntries: [subActive('mcp__srvA__one', 'a')],
    targetEntries: [subActive('mcp__srvA__one', 'b')],
  });
  const mismatchResult = await mismatch.run('/mcp drop --sub sub-1');
  assert.equal(mismatchResult.kind, 'error');
  assert.equal(mismatch.calls.deactivate.length, 0);

  // 选择器未命中也要走空集拒绝，不写
  const missing = make();
  const missingResult = await missing.run('/mcp drop --sub sub-1 server:missing');
  assert.equal(missingResult.kind, 'error');
  assert.equal(missing.calls.deactivate.length, 0);
  assert.ok(missingResult.text.includes('missing(未找到连接)'));
});

test('/mcp drop --sub 失败与 maskSync：未写入/已写入同步未知/待刷新/复核异常', async () => {
  const records = [subRecord('a', 'srvA'), subRecord('b', 'srvB')];
  const toolNames = ['mcp__srvA__x', 'mcp__srvB__x'];
  const sourceEntries = [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')];
  const make = () => makeHeldSubHarness({
    records,
    toolNames,
    sourceEntries,
    targetEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });

  const plain = make();
  plain.deactivateImpl = () => { throw new Error('会话工具状态已变化（当前 revision=5），请重新读取'); };
  const plainResult = await plain.run('/mcp drop --sub sub-1');
  assert.equal(plainResult.kind, 'error');
  assert.equal(plain.calls.deactivate.length, 1, '未写入也不得重试');
  assert.match(plainResult.text, /撤销子会话 sub-1 的激活失败（未写入）/);

  const committed = make();
  committed.deactivateImpl = (agent) => {
    const state = committed.stateOf(agent, true);
    state.revision += 1;
    const error = new Error('refresh failed after commit');
    error.mutationCommitted = true;
    error.revision = state.revision;
    throw error;
  };
  const committedResult = await committed.run('/mcp drop --sub sub-1');
  assert.equal(committedResult.kind, 'error');
  assert.equal(committed.calls.deactivate.length, 1);
  assert.match(committedResult.text, /撤销已写入但目标同步未确认（revision=2，请勿重放）/);
  assert.match(committedResult.text, /涉及工具：mcp__srvA__x，mcp__srvB__x/);

  const pending = make();
  pending.deactivateImpl = (agent, input) => ({ ...pending.defaultDeactivate(agent, input), maskSync: 'pending' });
  const pendingResult = await pending.run('/mcp drop --sub sub-1');
  assert.equal(pendingResult.kind, 'success', pendingResult.text);
  assert.match(pendingResult.text, /可见性掩码同步待刷新，请勿重放/);
  assert.match(pendingResult.text, /工具：mcp__srvA__x，mcp__srvB__x/);

  for (const [label, value] of [['failed', 'failed'], ['missing', undefined]]) {
    const harness = make();
    harness.deactivateImpl = (agent, input) => ({
      ...harness.defaultDeactivate(agent, input),
      maskSync: value,
    });
    const result = await harness.run('/mcp drop --sub sub-1');
    assert.equal(result.kind, 'error', label);
    assert.match(result.text, /撤销已写入但目标同步未确认（revision=2，请勿重放）/, label + ' -> ' + result.text);
  }

  const badShape = make();
  badShape.deactivateImpl = (agent, input) => ({
    ...badShape.defaultDeactivate(agent, input),
    changed: false,
  });
  const badResult = await badShape.run('/mcp drop --sub sub-1');
  assert.equal(badResult.kind, 'error');
  assert.match(badResult.text, /撤销已写入但状态复核异常/);
  assert.match(badResult.text, /禁止重放/);
});

test('/mcp --sub 提交前复核目标实例身份：同 ID 重建拒绝写入', async () => {
  const harness = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
  });
  let targetStatusCalls = 0;
  harness.onStatus = (agent) => {
    if (agent !== harness.target) return;
    targetStatusCalls += 1;
    if (targetStatusCalls === 1) {
      harness.live[1] = {
        id: 'sub-1',
        __workspace: 'ws-1',
        session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
      };
    }
  };
  const result = await harness.run('/mcp --sub sub-1 server:srvA');
  assert.equal(result.kind, 'error');
  assert.match(result.text, /目标子会话实例已重建，已停止后续写入/);
  assert.ok(!result.text.includes('请重新执行'), '重建后不得提示重新执行整条命令');
  assert.equal(harness.calls.activate.length, 0, '不得写入重建后的新实例');

  const dropHarness = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    targetEntries: [subActive('mcp__srvA__x', 'a')],
  });
  let dropStatusCalls = 0;
  dropHarness.onStatus = (agent) => {
    if (agent !== dropHarness.target) return;
    dropStatusCalls += 1;
    if (dropStatusCalls === 1) {
      dropHarness.live[1] = {
        id: 'sub-1',
        __workspace: 'ws-1',
        session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
      };
    }
  };
  const dropResult = await dropHarness.run('/mcp drop --sub sub-1');
  assert.equal(dropResult.kind, 'error');
  assert.match(dropResult.text, /目标子会话实例已重建，已停止后续写入/);
  assert.ok(!dropResult.text.includes('请重新执行'));
  assert.equal(dropHarness.calls.deactivate.length, 0);

  // 多连接：提交前的全量 status 之后紧贴写前 G6 复核发现实例替换 → 零写
  const multi = makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });
  let secondCheck = 0;
  multi.onStatus = (agent) => {
    if (agent !== multi.target) return;
    secondCheck += 1;
    // 预检为第 1 次 status；第 2 次（首项提交前复核）时替换 live 中的实例，第二项提交前 G6 必然失败
    if (secondCheck === 2) {
      multi.live[1] = {
        id: 'sub-1',
        __workspace: 'ws-1',
        session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
      };
    }
  };
  const multiResult = await multi.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(multiResult.kind, 'error');
  assert.equal(multi.calls.activate.length, 0, '最后一次 status 之后发现重建必须零写');
  assert.ok(!multiResult.text.includes('已为子会话 sub-1 激活'));
  assert.match(multiResult.text, /srvA\(未执行：状态已变化或前项异常\)/);
  assert.match(multiResult.text, /srvB\(未执行：状态已变化或前项异常\)/);
  assert.match(multiResult.text, /目标子会话实例已重建，已停止后续写入/);
  assert.ok(!multiResult.text.includes('请重新执行'));

  // 首写成功后、第二项提交前实例被替换 → 首项如实成功报告，第二项未执行，禁止整条重放
  const partial = makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });
  let partialStatusCalls = 0;
  partial.onStatus = (agent) => {
    if (agent !== partial.target) return;
    partialStatusCalls += 1;
    // 第 1 次 targetStatus 预读；第 2 次首项提交前 status；第 3 次第二次提交前 status 后替换实例
    if (partialStatusCalls === 3) {
      partial.live[1] = {
        id: 'sub-1',
        __workspace: 'ws-1',
        session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
      };
    }
  };
  const partialResult = await partial.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(partialResult.kind, 'error');
  assert.equal(partial.calls.activate.length, 1, '首项已写后不得再写第二项');
  assert.match(partialResult.text, /已为子会话 sub-1 激活：srvA\(1工具\)/);
  assert.match(partialResult.text, /srvB\(未执行：状态已变化或前项异常\)/);
  assert.match(partialResult.text, /目标子会话实例已重建，已停止后续写入/);
  assert.match(partialResult.text, /已写入逐连接明细/);
  assert.match(partialResult.text, /srvA\(1工具，revision=1，工具：mcp__srvA__x，原因：/);
  assert.match(partialResult.text, /已写入部分禁止整条重放/);
  assert.ok(!partialResult.text.includes('请重新执行'));
});

test('/mcp --sub 缺 Agent 上下文与缺参不落入列表；旧 drop 不联动子会话', async () => {
  const harness = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    targetEntries: [subActive('mcp__srvA__x', 'a')],
  });
  const command = harness.command();
  const noAgent = await command.handler({ rawInput: '--sub sub-1 server:srvA', agent: undefined });
  assert.equal(noAgent.kind, 'error');
  assert.match(noAgent.text, /缺少当前会话 Agent 上下文/);
  assert.equal(harness.calls.activate.length, 0);

  const noSelector = await harness.run('/mcp --sub sub-1');
  assert.equal(noSelector.kind, 'error');
  assert.match(noSelector.text, /未指定目标：请在 --sub <sessionId> 后给出/);
  const noSid = await harness.run('/mcp --sub');
  assert.equal(noSid.kind, 'error');
  assert.match(noSid.text, /无效的目标选择器/);
  const ghost = await harness.run('/mcp --sub ghost');
  assert.equal(ghost.kind, 'error');
  assert.match(ghost.text, /未指定目标/);
  assert.equal(harness.calls.activate.length, 0);

  // 旧 /mcp drop 只作用于当前会话，不触碰子会话激活
  const legacy = await harness.run('/mcp drop server:srvA');
  assert.equal(harness.calls.deactivate.length, 1);
  assert.equal(harness.calls.deactivate[0].agent, harness.source);
  assert.equal(harness.calls.deactivate[0].input.connectionKey, 'a');
  assert.equal(harness.states.get(harness.target).active.length, 1, '父 drop 不得联动子会话');
  assert.ok(legacy.text.length > 0);
});


test('正常空格与半角全角逗号分隔仍可操作，引用内逗号不切分', async () => {
  const harness = createSlashHarness({ records: primaryRecords(), toolNames: primaryToolNames });
  try {
    for (const input of ['/mcp add crm docs', '/mcp add crm,docs', '/mcp add crm ， docs']) {
      assert.equal((await harness.run(input)).kind, 'success', input);
      assert.deepEqual(new Set(harness.sessionInjection.status(harness.agent).active.map(x => x.connectionKey)),
        new Set(['k-crm', 'k-docs']), input);
      assert.equal((await harness.run('/mcp drop crm, docs')).kind, 'success');
      assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);
    }
    assert.deepEqual(tokenizeSelectors('crm, "group:a,b"，docs').map(x => x.value),
      ['crm', 'group:a,b', 'docs']);
  } finally { harness.dispose(); }
});

test('server: 仅按 serverName 匹配，普通选择器仍支持 key', () => {
  const records = [{ key: 'key-only', serverName: 'actual' }];
  assert.equal(resolveSelectors([{ value: 'server:key-only' }], { records })[0].record, null);
  assert.equal(resolveSelectors([{ value: 'key-only' }], { records })[0].record, records[0]);
});

test('server: 不会把隐藏同名服务器误解析为可见连接的 key', async () => {
  const records = [
    { key: 'custom-crm', serverName: 'crm', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'other', serverName: 'custom-crm', enabled: true, injectionMode: 'session', workspace: 'ws-2' },
  ];
  let visible = false;
  const h = createSlashHarness({ records, toolNames: ['mcp__crm__read', 'mcp__custom-crm__read'],
    isRecordVisible: r => r.workspace === 'ws-1' || visible });
  try {
    await h.run('/mcp server:crm');
    const before = h.sessionInjection.status(h.agent);
    for (const command of ['/mcp server:custom-crm', '/mcp drop server:custom-crm']) {
      const result = await h.run(command);
      const unknown = await h.run(command.replace('custom-crm', 'unknown-server'));
      assert.equal(result.kind, 'error');
      assert.equal(result.text.replace('custom-crm', '<target>'), unknown.text.replace('unknown-server', '<target>'));
      assert.deepEqual(h.sessionInjection.status(h.agent).active, before.active);
    }
    visible = true;
    assert.equal((await h.run('/mcp server:custom-crm')).kind, 'success');
    assert.equal((await h.run('/mcp drop server:custom-crm')).kind, 'success');
    assert.deepEqual(h.sessionInjection.status(h.agent).active.map(x => x.publicName), ['mcp__crm__read']);
  } finally { h.dispose(); }
});

test('工具归属先按全部连接的最长前缀确定，再应用 workspace 可见性', async () => {
  const records = [
    { key: 'short', serverName: 'foo', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'long', serverName: 'foo__bar', enabled: true, injectionMode: 'session', workspace: 'ws-2' },
  ];
  const harness = createSlashHarness({ records, toolNames: ['mcp__foo__read', 'mcp__foo__bar__secret'],
    isRecordVisible: record => record.workspace === 'ws-1' });
  try {
    const result = await harness.run('/mcp server:foo');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /foo\(1工具\)/);
    assert.doesNotMatch(result.text, /secret|foo__bar/);
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 1);
    assert.doesNotMatch((await harness.run('/mcp')).text, /secret|foo__bar/);
  } finally { harness.dispose(); }
});

test('类别大小写不同时展示的分组与实际激活成员一致', async () => {
  const records = [
    { key: 'a', serverName: 'alpha', connectorId: 'a', enabled: true, injectionMode: 'session' },
    { key: 'b', serverName: 'beta', connectorId: 'b', enabled: true, injectionMode: 'session' },
  ];
  const harness = createSlashHarness({ records,
    descriptors: [{ id: 'a', category: 'Research' }, { id: 'b', category: 'research' }],
    toolNames: ['mcp__alpha__read', 'mcp__beta__read'] });
  try {
    const list = await harness.run('/mcp');
    const groups = displayedGroupSelectors(list.text);
    assert.equal(groups.length, 1);
    assert.match(list.text, /server:alpha, server:beta/);
    assert.equal((await harness.run('/mcp ' + groups[0])).kind, 'success');
    assert.deepEqual(harness.sessionInjection.status(harness.agent).active.map(x => x.publicName).sort(),
      ['mcp__alpha__read', 'mcp__beta__read']);
    assert.equal((await harness.run('/mcp drop ' + groups[0])).kind, 'success');
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);
  } finally { harness.dispose(); }
});

function allowlistRecords() {
  return [
    { key: 'k-allow-yes', name: 'AllowYes', serverName: 'allow_yes', connectorId: 'conn-allow-yes',
      enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['agent-1'] }, workspace: 'ws-1' },
    { key: 'k-allow-no', name: 'AllowNo', serverName: 'allow_no', connectorId: 'conn-allow-no',
      enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['agent-2'] }, workspace: 'ws-1' },
    { key: 'k-allow-empty', name: 'AllowEmpty', serverName: 'allow_empty', connectorId: 'conn-allow-empty',
      enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] }, workspace: 'ws-1' },
    { key: 'k-sess', name: 'Sess', serverName: 'sess', connectorId: 'conn-sess',
      enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-always', name: 'Always', serverName: 'always_srv', connectorId: 'conn-always',
      enabled: true, injectionMode: 'always', workspace: 'ws-1' },
  ];
}

const allowlistToolNames = [
  'mcp__allow_yes__read',
  'mcp__allow_no__read',
  'mcp__allow_empty__read',
  'mcp__sess__read',
  'mcp__always_srv__ping',
];

test('session-allowlist 连接不按自动注入分类，/mcp 不能激活或放宽其授权', async () => {
  const harness = createSlashHarness({ records: allowlistRecords(), toolNames: allowlistToolNames });
  try {
    const list = await harness.run('/mcp');
    assert.equal(list.kind, 'success');
    for (const name of ['allow_yes', 'allow_no', 'allow_empty']) {
      const line = list.text.split('\n').find((row) => row.includes('server:' + name));
      assert.ok(line, name);
      assert.match(line, /^  \[指定会话可用\] server:/, name + ' -> ' + line);
      assert.doesNotMatch(line, /\[自动注入\]|\[会话·/, name + ' -> ' + line);
    }
    assert.match(list.text, /\[自动注入\] server:always_srv/);
    assert.match(list.text, /\[会话·未开\] server:sess/);
    assert.match(list.text, /指定会话可用连接由“已安装”面板管理会话名单，\/mcp 不能激活或修改名单/);

    // allowlist 仍按精确名单执行：名单内会话不被拒绝，名单外与空名单被拒绝
    const denied = [...harness.restrictions.values()].flatMap((entry) => entry.deny ?? []);
    assert.ok(!denied.includes('mcp__allow_yes__read'));
    assert.ok(denied.includes('mcp__allow_no__read'));
    assert.ok(denied.includes('mcp__allow_empty__read'));

    for (const input of ['/mcp add allow_yes', '/mcp allow_yes', '/mcp add server:allow_yes']) {
      const res = await harness.run(input);
      assert.equal(res.kind, 'error', input + ' -> ' + res.text);
      assert.equal(res.text, '仅限指定会话使用，/mcp 无法激活：allow_yes', input);
      assert.doesNotMatch(res.text, /自动注入|已为当前会话激活|已激活/, input);
    }
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);
    assert.throws(() => harness.sessionInjection.activate(harness.agent, {
      connectionKey: 'k-allow-no', publicNames: ['mcp__allow_no__read'], confirmed: true,
      expectedRevision: 0, ttlMinutes: 5,
    }), /未设为“按会话启用”/);

    const drop = await harness.run('/mcp drop allow_yes');
    assert.equal(drop.kind, 'success');
    assert.match(drop.text, /指定会话可用连接不受 \/mcp drop 影响：allow_yes/);
    assert.doesNotMatch(drop.text, /未激活跳过|自动注入/);
    const deniedAfter = [...harness.restrictions.values()].flatMap((entry) => entry.deny ?? []);
    assert.deepEqual(deniedAfter.sort(), denied.sort());
  } finally { harness.dispose(); }
});

test('混合分组与 drop 全量：只激活 session 连接，不改动 allowlist 连接', async () => {
  const harness = createSlashHarness({
    records: allowlistRecords(),
    descriptors: [
      { id: 'conn-sess', category: '混合' },
      { id: 'conn-allow-yes', category: '混合' },
    ],
    toolNames: allowlistToolNames,
  });
  try {
    const added = await harness.run('/mcp add @混合');
    assert.equal(added.kind, 'success', added.text);
    assert.match(added.text, /已为当前会话激活：sess\(1工具\)/);
    assert.match(added.text, /仅限指定会话使用，\/mcp 无法激活：allow_yes/);
    assert.doesNotMatch(added.text, /自动注入跳过/);
    assert.deepEqual(harness.sessionInjection.status(harness.agent).active.map((item) => item.publicName),
      ['mcp__sess__read']);

    const always = await harness.run('/mcp add always_srv');
    assert.equal(always.kind, 'success');
    assert.equal(always.text, '自动注入跳过：always_srv');

    const dropAll = await harness.run('/mcp drop');
    assert.equal(dropAll.kind, 'success');
    assert.match(dropAll.text, /已撤销当前会话在此工作区可见的 MCP 工具激活（本次撤销 1 个，剩余 0 个）/);
    assert.match(dropAll.text, /未受影响：1 个自动注入（always）连接/);
    assert.match(dropAll.text, /未受影响：3 个指定会话可用连接（名单由“已安装”面板管理）/);
    assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0);
  } finally { harness.dispose(); }
});

test('session-allowlist 的 /mcp 文案支持英文语言包', async () => {
  const harness = createSlashHarness({ records: allowlistRecords(), toolNames: allowlistToolNames, locale: 'en' });
  try {
    const list = await harness.run('/mcp');
    assert.match(list.text, /\[selected sessions\] server:allow_yes/);
    assert.match(list.text, /Selected-session connections use the session list managed in the Installed panel; \/mcp cannot activate them or edit the list/);
    const added = await harness.run('/mcp add allow_yes');
    assert.equal(added.kind, 'error');
    assert.equal(added.text, 'Restricted to selected sessions; /mcp cannot activate: allow_yes');
    const dropped = await harness.run('/mcp drop allow_yes');
    assert.match(dropped.text, /Selected-session connections are unaffected by \/mcp drop: allow_yes/);
    assert.equal((await harness.run('/mcp add sess')).kind, 'success');
    const dropAll = await harness.run('/mcp drop');
    assert.match(dropAll.text, /Unaffected: 3 selected-session connection\(s\)/);
  } finally { harness.dispose(); }
});

test('显式 server/group 整组授权策略允许工具，同名裸名只命中连接', async () => {
  const records = [
    { key: 'shared', serverName: 'crm', connectorId: 'conn-a', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
    { key: 'k-docs', serverName: 'docs', connectorId: 'conn-b', enabled: true, injectionMode: 'session', workspace: 'ws-1' },
  ];
  const harness = createSlashHarness({
    records,
    descriptors: [
      { id: 'conn-a', category: 'crm' },
      { id: 'conn-b', category: 'crm' },
    ],
    toolNames: ['mcp__crm__read', 'mcp__crm__denied', 'mcp__docs__read', 'mcp__docs__denied'],
    isRecordVisible: (record) => record.workspace === 'ws-1',
    isToolAllowed: (name) => !name.endsWith('__denied'),
  });
  const activeNames = () => harness.sessionInjection.status(harness.agent).active
    .map((item) => item.publicName).sort();
  try {
    assert.match(harness.registered.get('mcp').description, /裸名依次按 serverName、连接 key、分组别名解析/);
    assert.match(harness.registered.get('mcp').description, /不同于模型按精确 publicName 激活/);
    const list = await harness.run('/mcp');
    assert.match(list.text, /@crm：server:crm, server:docs/);
    assert.match(list.text, /裸名依次按 serverName、连接 key、分组别名解析/);

    // 裸名 crm 与分组别名同名时只激活 serverName 命中的那条连接，且只含策略允许工具
    assert.equal((await harness.run('/mcp add crm')).kind, 'success');
    assert.deepEqual(activeNames(), ['mcp__crm__read']);
    assert.equal((await harness.run('/mcp drop')).kind, 'success');

    // 显式 server: 只激活该连接下已观测且策略允许的工具
    assert.equal((await harness.run('/mcp add server:crm')).kind, 'success');
    assert.deepEqual(activeNames(), ['mcp__crm__read']);
    assert.equal((await harness.run('/mcp drop')).kind, 'success');

    // 显式 @ / group: 授权整组中策略允许的工具，拒绝项不会进入激活集合
    for (const selector of ['@crm', 'group:crm']) {
      const added = await harness.run('/mcp add ' + selector);
      assert.equal(added.kind, 'success', selector + ' -> ' + added.text);
      assert.deepEqual(activeNames(), ['mcp__crm__read', 'mcp__docs__read'], selector);
      assert.equal((await harness.run('/mcp drop ' + selector)).kind, 'success', selector);
      assert.equal(harness.sessionInjection.status(harness.agent).activeCount, 0, selector);
    }
  } finally { harness.dispose(); }
});

test('/mcp --sub 严格 ID：引号内首尾空白/全角空白/制表符/控制符拒绝，且解析先于读 records/可见性', async () => {
  const visibilityCalls = [];
  const harness = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    isRecordVisible: (...args) => {
      visibilityCalls.push(args);
      return true;
    },
  });
  for (const sid of ['\u3000s ', ' s', 's ', '\ts\t', 's\u0001', '\u0000s']) {
    const result = await harness.run(`/mcp --sub "${sid}" server:srvA`);
    assert.equal(result.kind, 'error', JSON.stringify(sid));
    assert.match(result.text, /无效的目标选择器/, JSON.stringify(sid));
  }
  for (const sid of ['\u3000s ', 's ', '\ts\t', 's\u0001']) {
    const result = await harness.run(`/mcp drop --sub "${sid}"`);
    assert.equal(result.kind, 'error', JSON.stringify(sid));
    assert.match(result.text, /无效的目标选择器/, JSON.stringify(sid));
  }
  assert.equal(harness.recordsReads, 0, '非法 --sub ID 必须在读取 records 之前拒绝');
  assert.equal(visibilityCalls.length, 0, '非法 --sub ID 不得触发可见性读取');
  assert.equal(harness.calls.activate.length, 0);
  assert.equal(harness.calls.deactivate.length, 0);
  // 引号合法 ID 仍可解析
  assert.equal(parseSlashInput('--sub "sub-1" server:a').subSessionId, 'sub-1');
  assert.equal(parseSlashInput('drop --sub "sub-1"').subSessionId, 'sub-1');
});

test('/mcp --sub 来源与目标严格身份：缺失 id/parentSession、多跳、异常 getter、空白工作区统一 E_TARGET', async () => {
  const make = (extra = {}) => makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    targetEntries: [subActive('mcp__srvA__x', 'a')],
    ...extra,
  });
  const expectGrantRejected = async (label, mutate) => {
    const harness = make();
    mutate(harness);
    const result = await harness.run('/mcp --sub sub-1 server:srvA');
    assert.equal(result.kind, 'error', label);
    assert.ok(result.text.includes('：sub-1'), label + ' -> ' + result.text);
    assert.equal(harness.calls.activate.length, 0, label);
    assert.ok(!/secret-/.test(result.text), label + ' 不得泄漏异常 getter 内容');
    return { harness, result };
  };

  // 来源 id 缺失 + 目标 parentSession 缺失：不得因 undefined === undefined 而放行
  await expectGrantRejected('missing source id + parentSession', (h) => {
    delete h.source.id;
    delete h.target.session.header.parentSession;
  });
  await expectGrantRejected('target parentSession missing', (h) => {
    delete h.target.session.header.parentSession;
  });
  await expectGrantRejected('source session.id mismatch', (h) => {
    h.source.session.id = 'other';
  });
  await expectGrantRejected('source header missing', (h) => {
    delete h.source.session.header;
  });
  // 主会话限定：子代理不得把收到的工具再转授给孙代理（多跳转授）
  await expectGrantRejected('source subagent origin', (h) => {
    h.source.session.header.origin = 'subagent';
  });
  await expectGrantRejected('source has parentSession', (h) => {
    h.source.session.header.parentSession = 'root';
  });
  const dropHarness = make();
  dropHarness.source.session.header.origin = 'subagent';
  const dropResult = await dropHarness.run('/mcp drop --sub sub-1');
  assert.equal(dropResult.kind, 'error');
  assert.ok(dropResult.text.includes('：sub-1'));
  assert.equal(dropHarness.calls.deactivate.length, 0, '多跳子会话也不得发起撤销');

  // 异常 getter：统一 fail-closed 为 E_TARGET，且不泄漏异常内容
  await expectGrantRejected('source id getter throws', (h) => {
    Object.defineProperty(h.source, 'id', { get() { throw new Error('secret-source-id'); } });
  });
  await expectGrantRejected('source session getter throws', (h) => {
    Object.defineProperty(h.source, 'session', { get() { throw new Error('secret-source-session'); } });
  });
  await expectGrantRejected('target origin getter throws', (h) => {
    Object.defineProperty(h.target.session.header, 'origin', { get() { throw new Error('secret-origin'); } });
  });
  await expectGrantRejected('target parentSession getter throws', (h) => {
    Object.defineProperty(h.target.session.header, 'parentSession', { get() { throw new Error('secret-parent'); } });
  });
  await expectGrantRejected('target workspace getter throws', (h) => {
    Object.defineProperty(h.target, '__workspace', { get() { throw new Error('secret-workspace'); } });
  });

  // 纯空白 workspace ID 一律拒绝（半角/全角空白）
  for (const ws of ['   ', '\u3000\u3000', ' ws-1 ']) {
    await expectGrantRejected('whitespace workspace target ' + JSON.stringify(ws), (h) => {
      h.target.__workspace = ws;
    });
    await expectGrantRejected('whitespace workspace source ' + JSON.stringify(ws), (h) => {
      h.source.__workspace = ws;
    });
  }
});

test('/mcp --sub 每次写前重检来源资格：A 提交后推进时钟使来源 B 过期，B 不授予且禁止整条重放', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const baseNow = now;
    const harness = makeHeldSubHarness({
      records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
      toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
      sourceEntries: [
        subActive('mcp__srvA__x', 'a', { expiresAt: baseNow + 60_000 }),
        subActive('mcp__srvB__x', 'b', { expiresAt: baseNow + 60_000 }),
      ],
    });
    let writes = 0;
    harness.activateImpl = (agent, input) => {
      const result = harness.defaultActivate(agent, input);
      writes += 1;
      if (writes === 1) now += 60_001;
      return result;
    };
    const result = await harness.run('/mcp --sub sub-1 server:srvA server:srvB');
    assert.equal(result.kind, 'error', result.text);
    assert.equal(harness.calls.activate.length, 1, '来源 B 已过期，不得继续写入');
    assert.deepEqual(harness.calls.activate[0].input.publicNames, ['mcp__srvA__x']);
    assert.ok(!harness.states.get(harness.target).active.some((entry) => entry.connectionKey === 'b'));
    assert.match(result.text, /已为子会话 sub-1 激活：srvA\(1工具\)/);
    assert.match(result.text, /srvB\(来源资格已变化，未执行：来源会话授权已过期\)/);
    assert.match(result.text, /已写入逐连接明细/);
    assert.match(result.text, /srvA\(1工具，revision=1，工具：mcp__srvA__x，原因：/);
    assert.match(result.text, /已写入部分禁止整条重放/);
  } finally {
    Date.now = realNow;
  }
});

test('/mcp --sub 每次写前重检来源资格：治理/持有漂移均停止后续写入', async () => {
  const make = () => makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });

  const revoked = make();
  let writes = 0;
  revoked.activateImpl = (agent, input) => {
    const result = revoked.defaultActivate(agent, input);
    writes += 1;
    if (writes === 1) {
      const state = revoked.stateOf(revoked.source);
      state.active = state.active.filter((entry) => entry.publicName !== 'mcp__srvB__x');
    }
    return result;
  };
  const revokedResult = await revoked.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(revokedResult.kind, 'error');
  assert.equal(revoked.calls.activate.length, 1);
  assert.match(revokedResult.text, /srvB\(来源资格已变化，未执行：来源会话已不再持有该工具授权\)/);
  assert.match(revokedResult.text, /已写入部分禁止整条重放/);

  const denied = makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
    isToolAllowed: (name) => {
      if (name === 'mcp__srvB__x' && denied.writes > 0) return false;
      return true;
    },
  });
  denied.writes = 0;
  denied.activateImpl = (agent, input) => {
    const result = denied.defaultActivate(agent, input);
    denied.writes += 1;
    return result;
  };
  const deniedResult = await denied.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(deniedResult.kind, 'error');
  assert.equal(denied.calls.activate.length, 1);
  assert.match(deniedResult.text, /srvB\(来源资格已变化，未执行：治理策略已拒绝该工具\)/);
  assert.match(deniedResult.text, /已写入部分禁止整条重放/);
});

test('/mcp --sub 仅已有项无需写入也复核实例身份；缺失 active 列表 fail-closed', async () => {
  const already = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    targetEntries: [subActive('mcp__srvA__x', 'a')],
  });
  let alreadyStatus = 0;
  already.onStatus = (agent) => {
    if (agent !== already.target) return;
    alreadyStatus += 1;
    if (alreadyStatus === 1) {
      already.live[1] = {
        id: 'sub-1',
        __workspace: 'ws-1',
        session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'parent' } },
      };
    }
  };
  const alreadyResult = await already.run('/mcp --sub sub-1 server:srvA');
  assert.equal(alreadyResult.kind, 'error', alreadyResult.text);
  assert.equal(already.calls.activate.length, 0);
  assert.match(alreadyResult.text, /目标子会话实例已重建，已停止后续写入/);
  assert.match(alreadyResult.text, /子会话 sub-1 已激活（未续期）：srvA\(1工具\)/);

  const missingActive = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
  });
  missingActive.onStatus = (agent, result) => {
    if (agent === missingActive.source) delete result.active;
  };
  const missingResult = await missingActive.run('/mcp --sub sub-1 server:srvA');
  assert.equal(missingResult.kind, 'error');
  assert.equal(missingActive.calls.activate.length, 0, '来源状态缺 active 不得授予');
  assert.match(missingResult.text, /缺少 active 列表/);
});

test('/mcp drop --sub 复核前后 active 列表与 after.maskSync，禁止重放', async () => {
  const make = () => makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
    targetEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });

  const missingBefore = make();
  let beforeTargetCalls = 0;
  missingBefore.onStatus = (agent, result) => {
    if (agent !== missingBefore.target) return;
    beforeTargetCalls += 1;
    if (beforeTargetCalls === 1) delete result.active;
  };
  const missingBeforeResult = await missingBefore.run('/mcp drop --sub sub-1');
  assert.equal(missingBeforeResult.kind, 'error');
  assert.equal(missingBefore.calls.deactivate.length, 0, '写前 active 缺失必须 fail-closed');
  assert.match(missingBeforeResult.text, /会话状态缺少 active 列表/);

  const missingResult = make();
  missingResult.deactivateImpl = (agent, input) => {
    const result = missingResult.defaultDeactivate(agent, input);
    delete result.active;
    return result;
  };
  const missingResultOut = await missingResult.run('/mcp drop --sub sub-1');
  assert.equal(missingResultOut.kind, 'error');
  assert.match(missingResultOut.text, /撤销已写入但状态复核异常/);
  assert.match(missingResultOut.text, /禁止重放/);

  const missingAfter = make();
  let afterTargetCalls = 0;
  missingAfter.onStatus = (agent, result) => {
    if (agent !== missingAfter.target) return;
    afterTargetCalls += 1;
    if (afterTargetCalls === 3) delete result.active;
  };
  const missingAfterResult = await missingAfter.run('/mcp drop --sub sub-1');
  assert.equal(missingAfterResult.kind, 'error');
  assert.match(missingAfterResult.text, /撤销已写入但状态复核异常/);
  assert.match(missingAfterResult.text, /复读状态缺少 active 列表/);
  assert.match(missingAfterResult.text, /禁止重放/);

  // 返回 synced 但复读 after.maskSync 为 failed → 失败且禁重放
  const rereadFailed = make();
  let rereadTargetCalls = 0;
  rereadFailed.onStatus = (agent, result) => {
    if (agent !== rereadFailed.target) return;
    rereadTargetCalls += 1;
    if (rereadTargetCalls === 3) result.maskSync = 'failed';
  };
  const rereadFailedResult = await rereadFailed.run('/mcp drop --sub sub-1');
  assert.equal(rereadFailedResult.kind, 'error', rereadFailedResult.text);
  assert.match(rereadFailedResult.text, /撤销已写入但目标同步未确认/);
  assert.match(rereadFailedResult.text, /可见性掩码同步失败/);
  assert.match(rereadFailedResult.text, /请勿重放/);

  // 来源在写前已撤销/过期 → 未写入，绝不调用 deactivate
  for (const [label, mutate] of [
    ['revoked', (result) => { result.active = result.active.filter((entry) => entry.publicName !== 'mcp__srvA__x'); }],
    ['expired', (result) => { result.active = result.active.map((entry) => ({ ...entry, expiresAt: 0 })); }],
  ]) {
    const drift = make();
    let sourceCalls = 0;
    drift.onStatus = (agent, result) => {
      if (agent !== drift.source) return;
      sourceCalls += 1;
      if (sourceCalls === 2) mutate(result);
    };
    const driftResult = await drift.run('/mcp drop --sub sub-1');
    assert.equal(driftResult.kind, 'error', label);
    assert.equal(drift.calls.deactivate.length, 0, label + ': 写前复核失败不得 deactivate');
    assert.match(driftResult.text, /撤销条件已变化，未写入/);
    assert.match(driftResult.text, label === 'revoked' ? /来源会话已不再持有该工具授权/ : /来源会话授权已过期/);
  }

  // 目标归属在写前漂移
  const targetDrift = make();
  let targetCalls = 0;
  targetDrift.onStatus = (agent, result) => {
    if (agent !== targetDrift.target) return;
    targetCalls += 1;
    if (targetCalls === 2) {
      result.active = result.active.map((entry) => ({ ...entry, connectionKey: 'other' }));
    }
  };
  const targetDriftResult = await targetDrift.run('/mcp drop --sub sub-1');
  assert.equal(targetDriftResult.kind, 'error');
  assert.equal(targetDrift.calls.deactivate.length, 0);
  assert.match(targetDriftResult.text, /撤销条件已变化，未写入：目标子会话激活已变化/);
});

test('/mcp --sub 写前异常区分冲突并脱敏，部分成功逐连接报告已写版本/工具/原因', async () => {
  const make = () => makeHeldSubHarness({
    records: [subRecord('a', 'srvA'), subRecord('b', 'srvB')],
    toolNames: ['mcp__srvA__x', 'mcp__srvB__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a'), subActive('mcp__srvB__x', 'b')],
  });

  const sanitized = make();
  let writes = 0;
  sanitized.activateImpl = (agent, input) => {
    writes += 1;
    if (writes === 2) {
      throw new Error('policy denied token=abc123 at /secret/path/private/file.js');
    }
    return sanitized.defaultActivate(agent, input);
  };
  const sanitizedResult = await sanitized.run('/mcp --sub sub-1 server:srvA server:srvB');
  assert.equal(sanitizedResult.kind, 'error');
  assert.equal(sanitized.calls.activate.length, 2);
  assert.match(sanitizedResult.text, /srvB\(写前失败，未写入：/);
  assert.match(sanitizedResult.text, /token=\[已脱敏\]/);
  assert.match(sanitizedResult.text, /\[路径已脱敏\]/);
  assert.ok(!sanitizedResult.text.includes('abc123'), '不得泄漏 token');
  assert.ok(!sanitizedResult.text.includes('/secret/path'), '不得泄漏绝对路径');
  assert.ok(!sanitizedResult.text.includes('srvB(状态冲突'), '非版本冲突不得归类为状态冲突');
  assert.match(sanitizedResult.text, /已为子会话 sub-1 激活：srvA\(1工具\)/);
  assert.match(sanitizedResult.text, /已写入逐连接明细/);
  assert.match(sanitizedResult.text, /srvA\(1工具，revision=1，工具：mcp__srvA__x，原因：/);
  assert.match(sanitizedResult.text, /已写入部分禁止整条重放/);

  // 写前 status 异常也不得被吞成版本冲突；无任何写入时报告脱敏原因
  const statusFailed = make();
  let targetCalls = 0;
  statusFailed.onStatus = (agent) => {
    if (agent !== statusFailed.target) return;
    targetCalls += 1;
    if (targetCalls === 2) throw new Error('status read boom /secret/status');
  };
  const statusFailedResult = await statusFailed.run('/mcp --sub sub-1 server:srvA');
  assert.equal(statusFailedResult.kind, 'error');
  assert.equal(statusFailed.calls.activate.length, 0);
  assert.match(statusFailedResult.text, /srvA\(写前失败，未写入：读取会话 MCP 状态失败：/);
  assert.match(statusFailedResult.text, /\[路径已脱敏\]/);
  assert.ok(!statusFailedResult.text.includes('状态冲突'));
  assert.ok(!statusFailedResult.text.includes('/secret/status'));
});

test('/mcp --sub / drop --sub 候选为空时直接返回未命中提示，不读 observed/status', async () => {
  const grant = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
  });
  grant.observeThrows = true;
  let grantStatusCalls = 0;
  grant.onStatus = () => { grantStatusCalls += 1; };
  const grantResult = await grant.run('/mcp --sub sub-1 server:missing');
  assert.equal(grantResult.kind, 'error');
  assert.match(grantResult.text, /missing\(未找到连接\)/);
  assert.ok(!grantResult.text.includes('读取宿主工具失败'));
  assert.equal(grantStatusCalls, 0, '空候选不得读 status');
  assert.equal(grant.calls.activate.length, 0);

  const skipped = makeHeldSubHarness({
    records: [
      subRecord('alw', 'alwaysSrv', { injectionMode: 'always' }),
      subRecord('allow', 'allowSrv', { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['parent'] } }),
    ],
    toolNames: ['mcp__alwaysSrv__x', 'mcp__allowSrv__x'],
    sourceEntries: [],
  });
  skipped.observeThrows = true;
  let skippedStatusCalls = 0;
  skipped.onStatus = () => { skippedStatusCalls += 1; };
  const skippedResult = await skipped.run('/mcp --sub sub-1 server:alwaysSrv server:allowSrv');
  assert.equal(skippedResult.kind, 'error');
  assert.match(skippedResult.text, /仅限指定会话使用，\/mcp 无法激活：allowSrv/);
  assert.match(skippedResult.text, /自动注入跳过：alwaysSrv/);
  assert.equal(skippedStatusCalls, 0);
  assert.ok(!skippedResult.text.includes('读取宿主工具失败'));

  const drop = makeHeldSubHarness({
    records: [subRecord('a', 'srvA')],
    toolNames: ['mcp__srvA__x'],
    sourceEntries: [subActive('mcp__srvA__x', 'a')],
    targetEntries: [subActive('mcp__srvA__x', 'a')],
  });
  drop.observeThrows = true;
  let dropStatusCalls = 0;
  drop.onStatus = () => { dropStatusCalls += 1; };
  const dropResult = await drop.run('/mcp drop --sub sub-1 server:missing');
  assert.equal(dropResult.kind, 'error');
  assert.match(dropResult.text, /missing\(未找到连接\)/);
  assert.match(dropResult.text, /没有可撤销的授权/);
  assert.ok(!dropResult.text.includes('读取宿主工具失败'));
  assert.equal(dropStatusCalls, 0, '空候选不得读 status');
  assert.equal(drop.calls.deactivate.length, 0);
});
