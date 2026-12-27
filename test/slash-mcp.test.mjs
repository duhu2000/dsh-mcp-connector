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
  idleMinutes,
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
    idleMinutes,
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

for (const command of ['/mcp add reports', '/mcp reports']) {
  for (const idleMinutes of [undefined, 60]) {
    test(`${command} uses the controller's ${idleMinutes ? 'turn-idle' : 'fixed TTL'} policy`, async (t) => {
      const h = createSlashHarness({
        records: [{ key: 'reports', name: 'Reports', serverName: 'reports', enabled: true, injectionMode: 'session' }],
        toolNames: ['mcp__reports__read'], idleMinutes,
      });
      t.after(() => h.dispose());
      if (idleMinutes) {
        h.agent.session = { id: h.agent.id, seq: 0, firstLiveSeq: 0, isOwnSeq: () => false };
        h.sessionInjection.mountAgents({ agents: {
          list: () => [h.agent], get: () => h.agent,
          turnBoundaryOf: () => ({ lastTurn: 0, openTurnStartSeq: null }),
        }, on: () => () => {} });
      }
      const result = await h.run(command);
      assert.equal(result.kind, 'success', result.text);
      const { active } = h.sessionInjection.status(h.agent);
      assert.deepEqual(active.map(item => item.publicName), ['mcp__reports__read']);
      if (idleMinutes) {
        assert.equal(active[0].expiryMode, 'turn-idle');
        assert.equal(active[0].idleMinutes, idleMinutes);
        assert.equal(active[0].phase, 'waiting-for-turn');
        assert.equal(active[0].expiresAt, null);
      } else {
        assert.equal(active[0].expiresAt, active[0].activatedAt + 30 * 60_000);
      }
    });
  }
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
