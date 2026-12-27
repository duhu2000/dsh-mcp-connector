import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator } from '../lib/i18n/index.js';

const normalizeLineEndings = (source) => source.replace(/\r\n?/g, '\n');
const uiSource = normalizeLineEndings(await readFile(new URL('../ui/index.html', import.meta.url), 'utf8'));
const clientSource = normalizeLineEndings(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'));
const harnessSource = normalizeLineEndings(await readFile(new URL('../scripts/ui-harness.mjs', import.meta.url), 'utf8'));

/**
 * 面板内联脚本里的 `t()` 在默认语言（中文）下不做词典查找，但仍做 `{name}` 插值。
 * 这些测试用 `new Function` 截取面板里的函数单独执行，所以要把等价的 t 传进去
 * （见 docs/I18N.md §7）：中文原文保持不变，只有占位符被替换。
 */
const tZh = (message, params) => {
  if (typeof message !== 'string' || message === '') return '';
  if (params === undefined || params === null || typeof params !== 'object') return message;
  return message.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (token, name) => {
    const value = params[name];
    return value === undefined || value === null ? token : String(value);
  });
};
test('统计仅在已安装页展示本机卡片口径，无社区上报或热门排序入口', () => {
  assert.match(uiSource, /成功连接过的卡片数/);
  assert.match(uiSource, /近 30 天首次连接的新卡片/);
  assert.match(uiSource, /不是社区总量或独立用户数/);
  assert.doesNotMatch(uiSource, /communityAggregate|community-order|setStatisticsParticipation|openCommunityStatistics|累计热门|近期热门/);
});

test('已安装工具详情保留实际传输类型，stdio 不误标远程服务', () => {
  const start = uiSource.indexOf('    async showConnectionTools(');
  const end = uiSource.indexOf('    async showDetail(', start);
  assert.match(uiSource.slice(start, end), /servers: \[\{ transport: record\.transport \}\]/);
  const labelStart = uiSource.indexOf('  function connectionLabels(d) {');
  const labelEnd = uiSource.indexOf('  function cardHtml(', labelStart);
  // 改造后函数体里的文案走 t()；中文默认语言下 t 是恒等函数（docs/I18N.md §7）。
  const labels = new Function('t', uiSource.slice(labelStart, labelEnd) + '; return connectionLabels;')(tZh);
  assert.ok(labels({ servers: [{ transport: 'stdio' }] }).includes('运行于 DSH 主机'));
  assert.ok(labels({ servers: [{ transport: 'streamable-http' }] }).includes('远程服务'));
});

test('首次连接参数入口仅展示于无凭据 stdio；失败留在原表单重试', () => {
  const start = uiSource.indexOf('  function openConnectScope(');
  const end = uiSource.indexOf('  function openScopeManager(', start);
  let html;
  const items = {};
  const open = new Function('marketItems', 'openModal', 'esc', 'connectionLabels', 'scopeFieldHtml', 't',
    uiSource.slice(start, end) + '; return openConnectScope;')(items, (_title, body) => { html = body; }, String, () => [], () => '<scope>', tZh);
  for (const [id, authMode, server, allowed] of [
    ['local', 'none', { transport: 'stdio' }, true],
    ['remote', 'none', { transport: 'streamable-http' }, false],
    ['oauth', 'oauth2-pkce', { transport: 'stdio' }, false],
    ['key', 'api-key', { transport: 'stdio' }, false],
    ['binding', 'none', { transport: 'stdio', credentialBindings: { TOKEN: 'key' } }, false],
    ['dingtalk', 'none', { transport: 'stdio' }, false],
  ]) {
    items[id] = { id, name: id, authMode, servers: [server] };
    open(id);
    assert.equal(html.includes('id="initial-local-overrides"'), allowed, id);
  }
  const connectStart = uiSource.indexOf('    async connect(connectorId) {');
  const connectEnd = uiSource.indexOf('    confirmConnect()', connectStart);
  const connect = uiSource.slice(connectStart, connectEnd);
  assert.match(connect, /localOverrides \? \{ localOverrides \} : \{\}/);
  // 连接成功才关闭弹窗并进入后续流程；失败必须留在原表单（复审 P1-3 新增的
  // 「被门禁拦下 → 就地确认」分支会在成功重试后再关闭，语义不变）。
  const okBranch = connect.indexOf('if (r.ok) {');
  assert.ok(okBranch > 0, '连接流程必须保留 if (r.ok) 分支');
  assert.ok(connect.indexOf('closeModal();', okBranch) > okBranch, '成功分支内必须先 closeModal 再继续');
});

test('连接详情展示 Host 兼容性原因，已保存的按会话连接仍可选择始终注入', () => {
  const formatterStart = uiSource.indexOf('  function sessionInjectionIssueText(');
  const formatterEnd = uiSource.indexOf('  function guidanceFor(', formatterStart);
  const format = new Function('t', uiSource.slice(formatterStart, formatterEnd) + '; return sessionInjectionIssueText;');
  const record = {
    sessionInjectionIssue: '当前 DSH Host 无法按会话启用工具。',
    sessionInjectionMissingCapabilities: ['agentSessionService', 'executionGuard'],
  };
  const panelDictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/);
  assert.ok(panelDictionary);
  const en = new Function(`return ${panelDictionary[1]}};`)();
  const english = format(createTranslator('en', { en }));
  assert.match(english(record), /missing Agent session service \/ tools\.guard\(\)/);
  assert.doesNotMatch(english(record), /\p{Script=Han}/u);
  assert.match(format(tZh)(record), /缺少 Agent 会话服务 \/ tools\.guard\(\)/);
  const start = uiSource.indexOf('    async showConnectionTools(');
  const end = uiSource.indexOf('    async showDetail(', start);
  assert.match(uiSource.slice(start, end), /sessionInjectionIssue: sessionInjectionIssueText\(record\)/);
  assert.match(uiSource, /sessionInjectionIssue\.textContent = d\.sessionInjectionIssue \|\| ''/);
  assert.match(uiSource, /sessionInjectionIssue\.hidden = !d\.sessionInjectionIssue/);
  assert.match(uiSource, /<option value="session"[^>]+injectionUnavailable \? 'disabled' : ''/);
  assert.doesNotMatch(uiSource, /<option value="always"[^>]+disabled/);
});

test('installed rows localize pending visibility and retry only the current connection', async () => {
  const dictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/)[1];
  const en = new Function('return ' + dictionary + '};')();
  const helpers = ['esc', 'jsString', 'sessionInjectionIssueText', 'rowHtml']
    .map(name => uiSource.match(new RegExp('^  function ' + name + '\\([^]*?^  }', 'm'))[0]).join('\n');
  const method = uiSource.match(/^    async retrySessionVisibility\([^]*?^    },/m)[0];
  const panel = new Function('t', 'call', 'refresh', 'showToast', helpers + '\nreturn {rowHtml, ' + method + '};');
  for (const [t, warning, button] of [
    [tZh, /配置已保存.*可见性尚未同步/, '重试同步'],
    [createTranslator('en', { en }), /Settings saved.*out of sync/, 'Retry sync'],
  ]) {
    let refreshed = 0;
    const calls = [], results = [];
    const { rowHtml, retrySessionVisibility } = panel(t, async (action, params) => {
      calls.push({ action, params });
      return { ok: calls.length > 1, message: '配置已保存，部分活跃会话的工具可见性尚未同步。调用仍按当前权限检查，请重试同步。' };
    }, () => refreshed++, (message, ok) => results.push({ message, ok }));
    const record = { key: 'json-reports', injectionMode: 'session-allowlist', sessionVisibilityPending: true };
    const html = rowHtml(record);
    assert.match(html, warning);
    const gated = rowHtml({ ...record, stdioGateState: 'pending' });
    assert.match(gated, warning);
    for (const action of ['editSessionAllowlist', 'retrySessionVisibility', 'confirmRecordLaunch']) {
      assert.ok(gated.includes(action + '(&quot;json-reports&quot;'));
    }
    assert.ok(html.includes('retrySessionVisibility(&quot;json-reports&quot;, this)">' + button));
    assert.match(rowHtml({ ...record, injectionMode: 'always' }), warning);
    assert.doesNotMatch(rowHtml({ ...record, sessionVisibilityPending: false }), /retrySessionVisibility/);
    assert.match(rowHtml({ ...record, sessionVisibilityPending: false, sessionInjectionIssue: 'unsupported' }),
      /<option value="session"[^>]*disabled/);
    assert.doesNotMatch(rowHtml({ ...record, sessionVisibilityPending: false, sessionInjectionMissingCapabilities: [] }),
      /<option value="session-allowlist"[^>]*disabled/);
    const control = {};
    await retrySessionVisibility(record.key, control);
    assert.equal(control.disabled, false, 'failed retries can be repeated');
    assert.match(results[0].message, warning);
    assert.equal(results[0].ok, false);
    await retrySessionVisibility(record.key, control);
    assert.equal(results[1].ok, true);
    assert.equal(refreshed, 2);
    assert.deepEqual(calls, Array(2).fill({ action: 'retrySessionVisibility', params: { key: record.key } }));
  }
});

async function saveInjectionInPanel(t, result, mode = 'session-allowlist', previous = 'session-allowlist', sessionInjection, confirmations = []) {
  const helpers = ['esc', 'injectionModeName', 'sessionExpiryText', 'showInjectionResult', 'editSessionAllowlist']
    .map(name => uiSource.match(new RegExp('^  (?:async )?function ' + name + '\\([^]*?^  }', 'm'))[0]).join('\n');
  const change = uiSource.match(/^    async changeInjectionMode\([^]*?^    },/m)[0];
  const panel = new Function('t', '$', 'call', 'showToast', 'closeModal', 'refresh', 'installedItems', 'sessionInjection', 'confirmations', helpers + `
    const openModal = () => {}, confirmDialog = async ({ message }) => { confirmations.push(message); return true; };
    const requestSessionOptions = async () => ({ items: [{ id: 'first' }] });
    return { ${change} };`);
  const nodes = new Map();
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { isConnected: true, value: '', focus() {} });
    return nodes.get(selector);
  };
  const toasts = [], saves = [];
  let refreshed = 0, closed = false;
  const actions = panel(t, $, async (method, params) => {
    if (method === 'sessionAllowlist') return { ok: true, detail: {
      sessionIds: ['first'], injectionMode: previous, revision: 'r1', persistent: true,
    } };
    assert.equal(method, 'setInjectionMode');
    saves.push(params);
    return result;
  }, (message, ok) => toasts.push({ message, ok }), () => { closed = true; }, () => refreshed++,
    [{ key: 'reports', name: 'Reports', injectionMode: previous }], sessionInjection, confirmations);
  const select = { value: mode };
  await actions.changeInjectionMode('reports', mode, select);
  if (previous === 'session-allowlist') {
    if (mode === previous) $('#session-rows').onchange({ target: { dataset: { index: '0' }, checked: false } });
    const preview = $('#session-preview');
    assert.equal(preview.disabled, false);
    await preview.onclick();
    assert.deepEqual(saves, [{ key: 'reports', mode, expectedRevision: 'r1', sessionIds: [] }]);
    assert.equal(closed, Boolean(result.ok || result.detail?.saved));
    if (!closed) assert.equal(preview.disabled, false, 'allow retry after a failed or unconfirmed save');
  } else {
    assert.deepEqual(saves, [{ key: 'reports', mode }]);
    assert.equal(select.value, mode);
    assert.equal(select.disabled, false);
  }
  assert.equal(refreshed, 1);
  assert.equal(toasts.length, 1);
  return toasts[0];
}

test('both per-session confirmations explain the configured expiry in Chinese and English', async () => {
  const dictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/)[1];
  const en = createTranslator('en', { en: new Function('return ' + dictionary + '};')() });
  for (const previous of ['always', 'session-allowlist']) {
    for (const [t, fixed, idle] of [
      [tZh, /最长 30 分钟/, /轮次结束后.*47 分钟.*到期前.*新轮次.*重新计时/],
      [en, /up to 30 minutes/, /47-minute.*turn ends.*new turn.*before expiry.*restart/i],
    ]) {
      for (const policy of [{ maxTtlMinutes: 30 }, { expiryMode: 'turn-idle', idleMinutes: 47 }]) {
        const messages = [];
        await saveInjectionInPanel(t, { ok: true }, 'session', previous, policy, messages);
        assert.equal(messages.length, 1);
        assert.match(messages[0], policy.idleMinutes ? idle : fixed);
        if (policy.idleMinutes) assert.doesNotMatch(messages[0], fixed);
        if (t === en) assert.doesNotMatch(messages[0], /\p{Script=Han}/u);
      }
    }
  }
});

test('session allowlist editor preserves write lock warnings when saving or leaving the allowlist', async () => {
  const message = '写锁清理异常，权限已保存并生效。若后续保存受阻，请检查共享存储的 Host。';
  const result = { ok: true, message, detail: { lockCleanupFailed: true } };
  for (const mode of ['session-allowlist', 'always']) {
    assert.deepEqual(await saveInjectionInPanel(tZh, result, mode), { message, ok: false });
  }
});

test('ordinary injection mode changes display committed write lock warnings without reverting the selection', async () => {
  const message = '写锁清理异常，权限已保存并生效。若后续保存受阻，请检查共享存储的 Host。';
  const result = { ok: true, message, detail: { lockCleanupFailed: true } };
  assert.deepEqual(await saveInjectionInPanel(tZh, result, 'session', 'always'), { message, ok: false });
});

test('session allowlist editor distinguishes clean saves, pending visibility and unsuccessful saves', async () => {
  const dictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/)[1];
  const t = createTranslator('en', { en: new Function('return ' + dictionary + '};')() });
  const success = await saveInjectionInPanel(t, { ok: true, message: 'saved' });
  assert.deepEqual(success, { message: 'Session allowlist saved with 0 selected', ok: true });
  const warning = await saveInjectionInPanel(t, { ok: true, message: '清锁异常', detail: { lockCleanupFailed: true } });
  assert.equal(warning.ok, false);
  assert.match(warning.message, /saved and applied.*write lock.*other Hosts/);
  for (const lockCleanupFailed of [false, true]) {
    const detail = { saved: true, visibilityPending: true, lockCleanupFailed };
    const pending = await saveInjectionInPanel(t, { ok: false, message: '待同步', detail });
    assert.equal(pending.ok, false);
    assert.match(pending.message, /Settings saved.*out of sync.*Retry sync/);
    assert.equal(pending.message.includes('write lock'), lockCleanupFailed);
    assert.doesNotMatch(pending.message, /saved and applied/);
  }
  for (const failure of [
    { ok: false, message: 'Save failed. Original settings retained.' },
    { ok: false, message: 'Request timed out.', detail: { kind: 'timeout' } },
  ]) {
    assert.deepEqual(await saveInjectionInPanel(t, failure), { message: failure.message, ok: false });
  }
});

test('saved imports and snapshot restores surface only pending visibility and lead to Installed for retry', async () => {
  const dictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/)[1];
  const en = new Function('return ' + dictionary + '};')();
  const helpers = ['esc', 'importCanSelect', 'importSelection']
    .map(name => uiSource.match(new RegExp('^  function ' + name + '\\([^]*?^  }', 'm'))[0]).join('\n');
  const actions = ['restoreBackup', 'jsonImportAction']
    .map(name => uiSource.match(new RegExp('^    async ' + name + '\\([^]*?^    },', 'm'))[0]).join('\n');
  const panel = new Function('t', 'call', 'renderImportModal', 'showToast', 'refresh', helpers + `
    let view = 'market';
    const $ = () => ({ getAttribute: () => 'false' }), confirmDialog = async () => true;
    const setModalBusy = () => {}, closeModal = () => {}, markCommunityCtaEligible = () => {}, syncTabs = () => {};
    let importReview = {
      entries: [0, 1].map(id => ({ id, token: 'token', status: 'ready' })),
      overwrites: new Map(), skipped: new Set(), selected: new Set([0, 1]),
    };
    return { get view() { return view; }, ${actions} };`);
  for (const [t, warning, retry] of [
    [tZh, /可见性待同步/, /快照已恢复.*重试同步/],
    [createTranslator('en', { en }), /Visibility sync pending/, /Snapshot restored.*Retry sync/],
  ]) {
    const calls = [], messages = [];
    let html, refreshed = 0;
    const make = pending => panel(t, async method => {
      calls.push(method);
      if (method === 'previewSnapshot') return { ok: true, detail: { restorable: true } };
      return { ok: true, message: 'Committed', detail: {
        connections: [{ name: 'A' }, { name: 'B' }],
        ...(pending && { keys: ['first', 'second'], saved: true, visibilityPending: true, visibilityPendingKeys: ['second'] }),
      } };
    }, (_, body) => { html = body; }, (message, ok) => messages.push({ message, ok }), () => refreshed++);
    const imported = make(true);
    await imported.jsonImportAction('enable');
    await imported.jsonImportAction('enable');
    assert.equal(imported.view, 'installed');
    const rows = [...html.matchAll(/<li>(.*?)<\/li>/gs)].map(match => match[1]);
    assert.doesNotMatch(rows[0], warning);
    assert.match(rows[1], warning);
    const restored = make(true);
    await restored.restoreBackup('snapshot');
    assert.equal(restored.view, 'installed');
    assert.match(messages[0].message, retry);
    assert.equal(messages[0].ok, false);
    const healthy = make(false);
    await healthy.restoreBackup('snapshot');
    assert.equal(healthy.view, 'market');
    assert.deepEqual(messages[1], { message: 'Committed', ok: true });
    await healthy.jsonImportAction('enable');
    assert.doesNotMatch(html, warning);
    assert.equal(refreshed, 4);
    assert.deepEqual(calls, ['enableJsonImport', 'previewSnapshot', 'restoreSnapshot', 'previewSnapshot', 'restoreSnapshot', 'enableJsonImport']);
  }
});

test('已安装页说明旧授权检测的作用域，并为非健康连接提供重新连接入口', () => {
  assert.ok(uiSource.includes("${t('检测企查查旧授权')}</button>"), '按钮文案应限定为企查查旧授权');
  assert.ok(!uiSource.includes('>检测旧插件</button>'), '不应保留含义过宽的旧文案');
  assert.ok(uiSource.includes("title=\"${t('扫描企查查旧 OAuth 插件；不会删除旧插件或原凭据')}\""), '按钮应通过 title 说明扫描范围与不删除原凭据');
  assert.ok(uiSource.includes('window.__mcp.reconnect(${keyJs})'), '已安装列表应提供重新连接入口');
  assert.ok(uiSource.includes("call('reconnect', { key }"), '重新连接应调用同源 API');
  assert.ok(uiSource.includes("'🔄 重新连接'"), '状态未知且已配置的详情主按钮应改为重新连接');
});

function disconnectPanel(locale, results, confirmed = true) {
  const dictionary = uiSource.match(/MESSAGES\.en\s*=\s*(\{[\s\S]*?)\n[ \t]*\};/)[1];
  const en = new Function('return ' + dictionary + '};')();
  const helpers = [...uiSource.matchAll(/^  function (?:esc|showDisconnectResults)\([^]*?^  }/gm)].map(match => match[0]);
  const handlers = [...uiSource.matchAll(/^    async disconnect(?:Current)?\([^]*?^    },/gm)].map(match => match[0]);
  const prompts = [], calls = [], toasts = [], modals = [];
  const panel = new Function('t', 'confirmDialog', 'call', 'showToast', 'openModal', `
    const detailConnector = { id: 'reports', name: 'Reports' };
    const workspaceParams = () => ({ workspaceId: 'project' }), closeDetail = () => {}, refresh = () => {};
    ${helpers.join('\n')}
    return { ${handlers.join('\n')} };`);
  const actions = panel(createTranslator(locale, { en }), prompt => { prompts.push(prompt.message); return confirmed; },
    (method, params) => {
      if (method === 'status') {
        assert.deepEqual(params, { workspaceId: 'project' });
        return { ok: true, detail: { items: [
          { key: 'unrelated', connectorId: 'other' },
          ...results.map((_, i) => ({ key: String(i), connectorId: 'reports' })),
        ] } };
      }
      assert.equal(method, 'disconnect');
      calls.push(params.key);
      return results[Number(params.key)];
    }, (message, ok) => toasts.push({ message, ok }), (title, body) => modals.push({ title, body }));
  return { ...actions, prompts, calls, toasts, modals };
}

for (const locale of ['zh-CN', 'en']) {
  test(`both disconnect confirmations describe conditional OAuth revocation (${locale})`, async () => {
    const panel = disconnectPanel(locale, [], false);
    await panel.disconnect('0');
    await panel.disconnectCurrent();
    assert.deepEqual(panel.calls, []);
    assert.equal(panel.prompts.length, 2);
    assert.match(panel.prompts[1], /Reports/);
    for (const prompt of panel.prompts) {
      assert.match(prompt, locale === 'en' ? /try to revoke.*OAuth.*not shared/i : /尝试撤销未共享的 OAuth 授权/);
    }
  });

  test(`single disconnect preserves warnings even when the connection was removed (${locale})`, async () => {
    for (const detail of [{ remoteRevocation: 'failed' }, { remoteRevocation: 'unknown' },
      { warning: true }, { localCleanupFailed: true, remoteRevocation: 'succeeded' }]) {
      const message = locale === 'en' ? 'Disconnected. Check authorization.' : '已断开，请检查授权。';
      const panel = disconnectPanel(locale, [{ ok: true, message, detail }]);
      await panel.disconnect('0');
      assert.deepEqual(panel.toasts, [{ message, ok: false }]);
    }
    const success = disconnectPanel(locale, [{ ok: true, message: 'OK', detail: { remoteRevocation: 'not-attempted' } }]);
    await success.disconnect('0');
    assert.deepEqual(success.toasts, [{ message: 'OK', ok: true }]);
  });

  test(`batch disconnect retains warnings and failures after later success (${locale})`, async () => {
    const panel = disconnectPanel(locale, [
      { ok: true, message: 'Warning <A>', detail: { remoteRevocation: 'failed', token: 'must-not-render' } },
      { ok: false, message: 'Failure B' },
      { ok: true, message: 'Success C' },
    ]);
    await panel.disconnectCurrent();
    assert.deepEqual(panel.calls, ['0', '1', '2']);
    assert.deepEqual(panel.toasts, []);
    assert.equal(panel.modals.length, 1);
    const { title, body } = panel.modals[0];
    assert.match(title, locale === 'en' ? /Disconnected 2 of 3/ : /已断开 2\/3/);
    assert.match(body, /Warning &lt;A&gt;/);
    assert.match(body, /Failure B/);
    assert.doesNotMatch(body, /must-not-render/);
    if (locale === 'en') assert.doesNotMatch(body, /\p{Script=Han}/u);

    const success = disconnectPanel(locale, [{ ok: true }, { ok: true }]);
    await success.disconnectCurrent();
    assert.equal(success.toasts.length, 1);
    assert.equal(success.toasts[0].ok, true);
    assert.match(success.toasts[0].message, locale === 'en' ? /Disconnected 2 of 2/ : /已断开 2\/2/);
  });
}

function reconnectPanel(view, call, confirmDialog = () => true) {
  const handlers = ['showConnectionTools', 'reconnect', 'toggle', 'confirmRecordLaunch'].map(name =>
    uiSource.match(new RegExp('^    async ' + name + '\\([^]*?^    },', 'm'))[0]);
  const helpers = ['isDetailOpenFor', 'detailTryLabel', 'refreshOpenToolDetail', 'confirmStdioLaunchFlow'].map(name =>
    uiSource.match(new RegExp('^  (?:async )?function ' + name + '\\([^]*?^  }', 'm'))[0]);
  const listener = uiSource.slice(uiSource.indexOf("  $('#detail-try-btn').addEventListener("),
    uiSource.indexOf("  $('#detail-disconnect-btn').addEventListener("));
  return new Function('view', 'call', 't', 'confirmDialog', `
    const installedItems = [{ key: 'first', connectorId: 'shared' }], marketItems = {};
    let detailConnector = { id: 'shared', connected: ['first', 'second'] }, detailLoadId = 1;
    let detailFailureState, detailNeedsReconfigure, detailReconnectKey = 'first', detailToolServers;
    const button = { addEventListener(name, callback) { this[name] = callback; } };
    const $ = selector => selector === '#detail-try-btn' ? button : { classList: { contains: () => true } };
    const workspaceParams = () => ({ workspaceId: 'workspace' });
    const renderTools = () => {}, loadInstalled = () => {}, closeModal = () => {};
    const toasts = [], showToast = (message, ok) => toasts.push({ message, ok });
    const showModalError = message => showToast(message, false);
    const sessionInjectionIssueText = () => '';
    const loadMarket = ({ checkHealth = true } = {}) => checkHealth && call('healthCheck', {});
    const refresh = () => view === 'market' && loadMarket();
    ${helpers.join('\n')}
    const window = { __mcp: {
      ${handlers.join('\n')}
      async showDetail(connectorId, descriptor, { cachedOnly = false } = {}) {
        detailConnector = descriptor ?? { id: connectorId };
        detailReconnectKey = detailConnector.connected?.[0];
        return call('toolsList', { connectorId, connectionKey: descriptor?.connectionKey, cachedOnly });
      },
    } };
    ${listener}
    return { ...window.__mcp, button, refreshOpenToolDetail, toasts };
  `)(view, call, tZh, confirmDialog);
}

test('stdio confirmation refreshes only the selected connection and keeps the open detail scope', async () => {
  const localOverrides = { argsAppend: ['--local'] };
  const launchCommands = [{ command: 'demo', serverKey: 'one', fingerprint: 'current', localOverrides }];
  const detail = { connectorId: 'shared', requiresManualConfirmation: true, launchCommands };
  const scope = { connectorId: 'shared', connectionKey: 'first', workspaceId: 'workspace' };
  for (const [action, view] of [['toggle', 'installed'], ['confirmRecordLaunch', 'installed'],
    ['reconnect', 'installed'], ['reconnect', 'market']]) {
    const calls = [];
    const api = reconnectPanel(view, async (method, params) => {
      calls.push([method, params]);
      if (['reconnect', 'setEnabled', 'stdioPendingLaunch'].includes(method)) {
        return { ok: method === 'stdioPendingLaunch', detail };
      }
      return { ok: true };
    });
    if (view === 'installed' && action === 'reconnect') await api.showConnectionTools('first');
    calls.length = 0;
    await api[action]('first', true);
    assert.deepEqual(calls[1], ['confirmStdioLaunch', {
      connectorId: 'shared', serverKey: 'one', acknowledgedFingerprint: 'current', localOverrides,
    }]);
    const probes = calls.filter(([method]) => ['healthCheck', 'toolsList'].includes(method));
    assert.deepEqual(probes, action === 'reconnect' ? [
      ['toolsList', scope],
      ['toolsList', { ...scope, connectionKey: view === 'installed' ? 'first' : undefined, cachedOnly: true }],
    ] : [['healthCheck', scope]]);
    assert.equal(api.toasts.at(-1).ok, true);
  }
});

test('cancelled or stale stdio confirmation never reports success or probes a server', async () => {
  for (const accept of [false, true]) {
    const calls = [];
    const api = reconnectPanel('market', async (method, params) => {
      if (!params.cachedOnly) calls.push(method);
      if (method === 'reconnect') return { ok: false, detail: {
        connectorId: 'shared', requiresManualConfirmation: true, launchCommands: [{ command: 'demo', serverKey: 'one' }],
      } };
      return { ok: false, message: 'stale command' };
    }, () => accept);
    await api.reconnect('first');
    assert.deepEqual(calls, accept ? ['reconnect', 'confirmStdioLaunch'] : ['reconnect']);
    assert.deepEqual(api.toasts, [{ message: accept ? 'stale command' : '尚未确认启动命令，连接保持未挂载', ok: false }]);
  }
});

test('single reconnect refreshes the selected tools and keeps the open detail scope', async () => {
  for (const view of ['market', 'installed']) {
    const calls = [];
    const api = reconnectPanel(view, async (method, args) => {
      calls.push([method, args.key ?? args.connectionKey, !!args.cachedOnly]);
      return { ok: true, detail: { connectorId: 'shared', connectionState: 'healthy', servers: [] } };
    });
    if (view === 'installed') {
      await api.showConnectionTools('first');
      calls.length = 0;
    }
    await api.button.click();
    assert.equal(api.button.textContent, 'try');
    assert.deepEqual(calls, [
      ['reconnect', 'first', false],
      ['toolsList', 'first', false],
      ['toolsList', view === 'market' ? undefined : 'first', true],
    ]);
  }
});

test('a failed reconnect keeps the same retry key across pending and unavailable detail refreshes', async () => {
  for (const view of ['market', 'installed']) {
    const calls = [];
    let pending = false;
    let connectionState = 'unknown';
    const api = reconnectPanel(view, async (method, args) => {
      calls.push([method, args.key ?? args.connectionKey, !!args.cachedOnly]);
      return { ok: false, detail: { connectorId: 'shared', connectionState, servers: [{ pending }] } };
    });
    if (view === 'installed') await api.showConnectionTools('first');
    const cached = ['toolsList', view === 'market' ? undefined : 'first', true];
    for (const state of ['unknown', 'unknown', 'unavailable']) {
      connectionState = state;
      calls.length = 0;
      await api.button.click();
      await api.refreshOpenToolDetail();
      assert.equal(api.button.textContent, '🔄 重新连接');
      assert.deepEqual(calls, [['reconnect', 'first', false], cached, cached]);
      pending = !pending;
    }
  }
});

test('an installed detail recheck never drops its connection key', async () => {
  const calls = [];
  let connectionState = 'healthy';
  const api = reconnectPanel('installed', async (method, args) => {
    calls.push([method, args.connectionKey, !!args.cachedOnly]);
    return { ok: true, detail: { connectionState, servers: [{}] } };
  });
  await api.showConnectionTools('first');
  await api.refreshOpenToolDetail();
  connectionState = 'unavailable';
  await api.refreshOpenToolDetail();
  calls.length = 0;
  await api.button.click();
  assert.deepEqual(calls, [['toolsList', 'first', false]]);
});

test('授权和本地启动错误不追加 API Key、JSON 或 URL 建议', () => {
  const start = uiSource.indexOf('  function guidanceFor(');
  const end = uiSource.indexOf('  function showModalError(', start);
  const guide = new Function('t', `${uiSource.slice(start, end)}; return guidanceFor;`)(tZh);
  for (const text of ['钉钉待授权，请等待管理员处理', 'CLI OAuth 返回无效 JSON', '本地 MCP 初始化失败', '连接失败：首次工具同步失败']) {
    assert.equal(guide(text), text);
  }
  assert.match(guide('fetch failed'), /检查网络/);
  assert.match(guide('JSON 格式错误'), /检查引号/);
  const consent = guide('更新配置失败，已保留原连接和配置: insecure private-network HTTP requires explicit confirmation: http://100.96.1.2/mcp');
  assert.match(consent, /勾选明文 HTTP 风险确认/);
  assert.match(consent, /"allowInsecurePrivateNetwork": true/);
  assert.match(guide('url protocol not allowed'), /请使用 HTTPS/);
});

test('连接说明明确区分 CLI 授权、运行位置与权限，不把 none 宣传为免授权', () => {
  const start = uiSource.indexOf('  function connectionLabels(');
  const end = uiSource.indexOf('  function cardHtml(', start);
  const labels = new Function('t', `${uiSource.slice(start, end)}; return connectionLabels;`)(tZh);
  assert.deepEqual(labels({ id: 'dingtalk', vendor: '钉钉', authMode: 'none', servers: [{ transport: 'stdio' }] }),
    ['提供方：钉钉', '官方 CLI OAuth', '运行于 DSH 主机', '当前桥接仅提供只读工具']);
  assert.ok(labels({ authMode: 'none' }).includes('按服务要求授权'));
  assert.ok(labels({ authMode: 'bearer' }).includes('Bearer 凭据'));
  assert.ok(labels({ authMode: 'oauth2-pkce' }).includes('OAuth 授权'));
  assert.match(uiSource, /if \(!r.ok\) showModalError\(r.message\)/);
});

test('市场卡片恢复紧凑信息量，运行提示为短标签，完整说明保留在详情与确认框', () => {
  const start = uiSource.indexOf('  function cardHtml(');
  const end = uiSource.indexOf('  function actionHtml(', start);
  const source = uiSource.slice(start, end);
  const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const render = new Function('esc', 'jsString', 'isImageIcon', 'actionHtml', 't',
    source + '; return cardHtml;')(escape, (value) => escape(JSON.stringify(String(value))), () => false, () => '<button>详情</button>', tZh);
  const remote = { id: 'qcc', name: '企查查', summary: '企业工商信息', vendor: '长提供方说明', servers: [{ transport: 'streamable-http' }] };
  const html = render(remote);
  assert.match(html, /class="name"/);
  assert.match(html, /class="summary"/);
  assert.match(html, /class="actions"/);
  assert.doesNotMatch(html, /class="hint"|class="runtime-tag"|长提供方说明|权限以授权页/);
  assert.match(render({ ...remote, servers: [{ transport: 'stdio' }] }), />本地运行<\/span>/);
  assert.match(render({ ...remote, id: 'dingtalk', servers: [{ transport: 'stdio' }] }), />本地 CLI<\/span>/);
  assert.match(render({ ...remote, summary: '<script>bad</script>' }), /&lt;script&gt;/);
  assert.match(uiSource, /\.card \.summary \{[^}]*-webkit-line-clamp: 2/);
  assert.match(uiSource, /connectionLabels\(connector\)\.map\(esc\)\.join/);
  assert.match(uiSource, /connectionLabels\(d\)\.join/);
});

test('已安装连接可选始终注入或按会话启用，并明确不会断开连接', () => {
  assert.match(uiSource, /class="injection-select"/);
  assert.match(uiSource, /\$\{t\('始终注入'\)\}<\/option>/);
  assert.match(uiSource, /\$\{t\('按会话启用（实验）'\)\}<\/option>/);
  assert.match(uiSource, /t\('按会话模式不会断开连接，只会默认隐藏业务工具 schema'\)/);
  assert.match(uiSource, /call\('setInjectionMode', \{ key, mode \}\)/);
  assert.match(uiSource, /sessionInjection = r\.detail\?\.sessionInjection/);
});

test('参数摘要保留必填、嵌套与约束，转义所有远端文本并对复杂结构降级', () => {
  const start = uiSource.indexOf('  function schemaSummary(');
  const end = uiSource.indexOf('  function showToolParameters(', start);
  const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const render = new Function('esc', 't', `${uiSource.slice(start, end)}; return schemaSummary;`)(escape, tZh);
  const html = render({ type: 'object', required: ['query'], properties: {
    query: { type: 'string', description: '<img src=x onerror=alert(1)>', minLength: 1 },
    filters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
    target: { oneOf: [{ type: 'string' }, { type: 'number' }] },
  } });
  assert.match(html, /必填/); assert.match(html, /minLength/); assert.match(html, /数组元素/);
  assert.match(html, /摘要不代表完整规则/); assert.doesNotMatch(html, /<img/); assert.match(html, /&lt;img/);
  let nested = { type: 'string' };
  for (let i = 0; i < 20; i++) nested = { type: 'object', properties: { nested } };
  assert.match(render(nested), /结构较大/);
});

test('工具工作台提供筛选分页和独立的检查/发现，过期响应和工作区切换有保护', () => {
  assert.match(uiSource, /data-view="tools"/);
  assert.match(uiSource, /按连接筛选/); assert.match(uiSource, /按服务筛选/);
  assert.match(uiSource, /data-explorer-page="next"/);
  assert.match(uiSource, /data-explorer-action="discover"/); assert.match(uiSource, /data-explorer-action="check"/);
  assert.match(uiSource, /sequence !== explorerSequence/);
  assert.match(uiSource, /requestId !== explorerDetailSequence/);
  assert.match(uiSource, /原始 Schema（安全缓存）/);
});

test('工具页面排序与缓存搜索一致，精确工具名优先并支持中英混排', async () => {
  const start = uiSource.indexOf('  function normalizeToolSearchText(');
  const end = uiSource.indexOf('  function renderTools()', start);
  const { normalizeToolSearchText, toolSearchScore } = new Function(`${uiSource.slice(start, end)}; return { normalizeToolSearchText, toolSearchScore };`)();
  const { createToolCatalogRecord, searchToolCatalog } = await import('../lib/tool-catalog-cache.js');
  const tools = [
    { name: 'other', description: 'get_company_profile' },
    { name: 'get_company_profile_extended' },
    { name: 'get_company_profile' },
    { name: 'find', title: 'MCP连接器' },
  ];
  const record = createToolCatalogRecord({ key: 'k', connectorId: 'c', serverName: 's', transport: 'stdio' }, tools);
  for (const query of ['get_company_profile', 'MCP连接器', 'find']) {
    const normalized = normalizeToolSearchText(query);
    const uiOrder = tools.filter((tool) => toolSearchScore(tool, normalized) >= 0)
      .sort((a, b) => toolSearchScore(b, normalized) - toolSearchScore(a, normalized) || a.name.localeCompare(b.name)).map((tool) => tool.name);
    assert.deepEqual(uiOrder, searchToolCatalog([record], { query }).map((tool) => tool.name));
  }
});

test('实时详情采用只读缓存、重连补同步与请求合并，已安装连接有工具入口', () => {
  assert.match(uiSource, /source\.addEventListener\('ready',/);
  assert.match(uiSource, /cachedOnly: true/);
  assert.match(uiSource, /if \(statusRefreshRunning\) return/);
  assert.match(uiSource, /showConnectionTools\(\$\{keyJs\}\)/);
});

test('宿主原生面板填满 main 区域，兼容弹窗和截图 harness 保持 800px 尺寸', () => {
  assert.match(clientSource, /width: presentation === "panel" \? "100%" : "min\(800px, 90%\)"/);
  assert.match(clientSource, /height: presentation === "panel" \? "100%" : "min\(800px, 85%\)"/);
  assert.match(clientSource, /if \(presentation === "panel"\) return marketPanel/);
  assert.match(harnessSource, /width: min\(800px, 90vw\)/);
  assert.match(harnessSource, /无凭据 Mock/);
  assert.match(harnessSource, /const connected = new Set\(\);/);
  assert.doesNotMatch(harnessSource, /new Set\(\['qcc-company'\]\)/);
});

test('默认界面仍是中文且直接展示双语语言切换入口', () => {
  assert.match(uiSource, /<html lang="zh-CN">/);
  assert.doesNotMatch(uiSource, /id="locale-toggle"/);
  assert.doesNotMatch(uiSource, /mcp-connector:locale/);
  assert.match(uiSource, /data-locale="zh-CN" lang="zh-CN" aria-label="简体中文" title="简体中文" aria-pressed="true">中文/);
  assert.match(uiSource, /data-locale="en" lang="en" aria-label="English" title="English" aria-pressed="false">EN/);
  assert.doesNotMatch(uiSource, /<select id="ui-language"/);
  assert.doesNotMatch(uiSource, /class="language-bar"/);
  assert.doesNotMatch(uiSource, /data-i18n/);
  assert.match(uiSource, /const LABELS = \{[\s\S]*?details: '详情'/);
  // 中文原文即 msgid：默认语言不查词典（中文词典为空表），保证中文逐字不变。
  assert.match(uiSource, /const MESSAGES = \{ 'zh-CN': \{\}, en: \{\} \};/);
  assert.match(uiSource, /MESSAGES\.en = \{/);
  // 明确的面板选择优先；没有选择时仍跟随宿主并归一化 zh*/en*。
  assert.match(uiSource, /function detectLocale\(\) \{/);
  assert.match(uiSource, /normalizeLocale\(window\.__MCP_CONNECTOR_LOCALE__\)/);
  assert.match(uiSource, /new URLSearchParams\(window\.location\.search \|\| ''\)\.get\('locale'\)/);
  assert.match(uiSource, /document\.documentElement\.lang = ACTIVE_LOCALE;/);
});

test('语言偏好优先级及禁用存储时降级', () => {
  const start = uiSource.indexOf('  function normalizeLocale(value) {');
  const end = uiSource.indexOf('  function interpolate(', start);
  const resolve = (search, saved, host, blocked = false, explicit = false) => new Function('window', 'document', 'DEFAULT_LOCALE', 'LANGUAGE_STORAGE_KEY',
    uiSource.slice(start, end) + '; return detectLocale();')({
      location: { search }, __MCP_CONNECTOR_LOCALE__: host, __MCP_CONNECTOR_LOCALE_EXPLICIT__: explicit,
      localStorage: { getItem() { if (blocked) throw Error('blocked'); return saved; } },
    }, { documentElement: { getAttribute: () => 'zh-CN' } }, 'zh-CN', 'mcp-connector.ui-language');
  assert.equal(resolve('', null, undefined), 'zh-CN');
  assert.equal(resolve('', 'en', 'zh-CN'), 'en');
  assert.equal(resolve('?uiLocale=zh-CN', 'en', 'en'), 'zh-CN');
  assert.equal(resolve('', 'invalid', 'en'), 'en');
  assert.equal(resolve('', 'en', 'zh-CN', true), 'zh-CN');
  assert.equal(resolve('?uiLocale=en', null, 'zh-CN', true), 'en');
  assert.equal(resolve('?locale=en', null, 'zh-CN'), 'en', 'fresh client default beats stale automatic startup locale');
  assert.equal(resolve('?locale=zh-CN', null, 'en'), 'zh-CN');
  assert.equal(resolve('?locale=en', null, 'zh-CN', false, true), 'zh-CN', 'explicit plugin Chinese wins');
  assert.equal(resolve('?locale=zh-CN', null, 'en', false, true), 'en', 'explicit plugin English wins');
  assert.equal(resolve('?uiLocale=zh-CN&locale=en', null, 'en', true, true), 'zh-CN');
  assert.equal(resolve('?locale=en', 'zh-CN', 'en', false, true), 'zh-CN');
});

test('目录刷新文案与插件升级明确区分', () => {
  assert.match(uiSource, /id="refresh" type="button" title="刷新连接器目录" aria-label="刷新连接器目录">↻<\/button>/);
  assert.match(uiSource, /call\('refreshCatalog', \{\}\)/);
});

test('内置 Prompt 有默认值时直接发送，无默认值才补全参数', () => {
  assert.match(uiSource, /function promptNeedsInput\(prompt\)/);
  assert.match(uiSource, /if \(!promptNeedsInput\(prompt\)\) \{\s*window\.__mcp\.sendPrompt\(renderResolvedPrompt\(prompt, \{\}\)\)/);
  assert.match(uiSource, /t\(promptNeedsInput\(prompt\) \? 'fillSend' : 'send'\)/);
});

test('参数弹框与发送提示位于详情弹框之上', () => {
  assert.match(uiSource, /\.detail-overlay \{[\s\S]*?z-index: 100;/);
  assert.match(uiSource, /\.modal-mask \{[^}]*z-index: 200;/);
  assert.match(uiSource, /\.toast \{[\s\S]*?z-index: 300;/);
});

test('JSON 导入提供缩进示例、格式化和简洁的本机安全说明', () => {
  assert.match(uiSource, /const MCP_JSON_EXAMPLE = JSON\.stringify\([\s\S]*?null, 2\)/);
  assert.match(uiSource, /formatImportJson\(silent = false\)/);
  assert.match(uiSource, /配置和凭据仅保存在 DSH 本机/);
  assert.doesNotMatch(uiSource, /JSON 导入后进入「已安装」/);
  assert.match(uiSource, /\$\{t\('市场卡片'\)\}<\/button>/);
});

test('配置备份提供脱敏导出、快照预览与原子恢复入口', () => {
  assert.match(uiSource, /id="config-backup"[^>]*>\$\{t\('配置备份'\)\}<\/button>/);
  assert.match(uiSource, /call\('exportConfig'/);
  assert.match(uiSource, /call\('listSnapshots'/);
  assert.match(uiSource, /call\('createSnapshot'/);
  assert.match(uiSource, /call\('previewSnapshot'/);
  assert.match(uiSource, /call\('restoreSnapshot'/);
  assert.match(uiSource, /Token、API Key、Header\/env 值、stdio 参数、本地路径与 OAuth Grant 均不会导出/);
  assert.match(uiSource, /恢复过程中任一 Server 失败会整体回滚/);
});

test('自定义和 JSON 连接可无中断修改显示名', () => {
  assert.match(uiSource, /const canRename = r\.canRename === true/);
  assert.match(uiSource, /\$\{t\('重命名'\)\}<\/button>/);
  assert.match(uiSource, /function openRenameConnection\(key\)/);
  assert.match(uiSource, /serverName\$\{t\('（工具前缀，不可修改）'\)\}/);
  assert.match(uiSource, /call\('renameConnection', \{ key, name \}\)/);
  assert.match(uiSource, /\$\{t\('当前连接不会中断；'\)\}/);
});

test('自定义和 JSON 连接可安全编辑完整配置并原子重连', () => {
  assert.match(uiSource, /const canEditConfiguration = r\.canEditConfiguration === true/);
  assert.match(uiSource, /\$\{t\('编辑配置'\)\}<\/button>/);
  assert.match(uiSource, /function openConnectionEditor\(key\)/);
  assert.match(uiSource, /call\('editableConnectionConfig', \{ key \}\)/);
  assert.match(uiSource, /id="edit-connection-json"/);
  assert.match(uiSource, /&lt;KEEP_EXISTING&gt;/);
  assert.match(uiSource, /serverName<\/code> \$\{t\('是连接身份，不可修改；原始排版、注释和字段别名不会被还原。'\)\}/);
  assert.match(uiSource, /call\('reconfigureConnection', \{ key, json \}\)/);
  assert.match(uiSource, /任何校验、启动或保存失败都会保留原连接/);
  assert.match(uiSource, /reconfigureConnection: 145_000/);
});

test('添加连接默认打开 JSON 且首屏操作按钮保持可见', () => {
  assert.match(uiSource, /function openAddConnection\(mode = 'json'/);
  assert.match(uiSource, /#add-connection'\)\.addEventListener\('click', \(\) => openAddConnection\('json'\)\)/);
  assert.ok(uiSource.indexOf("${t('导入 JSON')}</button>") < uiSource.indexOf("${t('手动配置')}</button>"));
  assert.match(uiSource, /id="import-json" rows="8"/);
  assert.match(uiSource, /\.modal \.m-actions \{[\s\S]*?position: sticky; bottom: 0;/);
});

test('手动配置支持 stdio 并区分 URL 与本地进程字段', () => {
  assert.match(uiSource, /<option value="stdio">\$\{t\('stdio（本地进程）'\)\}<\/option>/);
  assert.match(uiSource, /id="cfg-command"/);
  assert.match(uiSource, /id="cfg-args"/);
  assert.match(uiSource, /id="cfg-env"/);
  assert.match(uiSource, /function|syncTransportFields/);
  assert.match(uiSource, /transport === 'stdio' \? 'none' : authMode/);
  assert.match(uiSource, /Host 已完成 stdio 初始化，但该 Server 当前没有可展示的工具/);
});

test('内网和 CGNAT 明文 HTTP 需用户显式确认且告知限定范围', () => {
  assert.match(uiSource, /id="cfg-allow-insecure-lan" type="checkbox"/);
  assert.match(uiSource, /接受明文 HTTP 可能被监听或篡改的风险/);
  assert.match(uiSource, /10\/8、172\.16\/12、192\.168\/16、IPv6 ULA 和 100\.64\.0\.0\/10/);
  assert.match(uiSource, /仅凭 IP 无法确认流量经过 Tailscale/);
  assert.match(uiSource, /allowInsecurePrivateNetwork: transport !== 'stdio'/);
  assert.match(uiSource, /private-network HTTP requires explicit confirmation/);
  assert.match(uiSource, /明文 HTTP 风险已确认/);
});

test('连接、健康检查与工具加载均有有限超时和可重试提示', () => {
  assert.match(uiSource, /const API_TIMEOUTS = \{/);
  assert.match(uiSource, /connect: 145_000/);
  assert.match(uiSource, /toolsList: 20_000/);
  assert.match(uiSource, /healthCheck: 10_000/);
  assert.match(uiSource, /const controller = new AbortController\(\)/);
  assert.match(uiSource, /signal: controller\.signal/);
  assert.match(uiSource, /authMode === 'oauth2-pkce' \? 310_000/);
  assert.match(uiSource, /t\('请求超时（\{seconds\} 秒），请检查服务状态和 Host 日志后重试', \{ seconds: Math\.ceil\(timeoutMs \/ 1000\) \}\)/);
  assert.match(uiSource, /detailNeedsReconfigure = detailFailureState !== 'healthy'/);
  assert.match(uiSource, /重新检查/);
});

test('页面通过同源 SSE 实时刷新，并在实时失败时显示最后成功工具缓存与参数详情', () => {
  assert.match(uiSource, /new EventSource\('\/mcp-connector\/events'\)/);
  assert.match(uiSource, /source\.addEventListener\('status'/);
  assert.match(uiSource, /scheduleStatusRefresh/);
  assert.match(uiSource, /statusEventSource\?\.close\(\)/);
  assert.match(uiSource, /server\.cached/);
  assert.match(uiSource, /最后成功缓存/);
  assert.match(uiSource, /call\('toolDetail'/);
  assert.match(uiSource, /data-tool-detail=/);
  assert.match(uiSource, /schema 已安全裁剪/);
});

test('凭据型市场卡片提供多 Server 一次配置表单', () => {
  assert.match(uiSource, /function openCatalogCredentialForm\(preset\)/);
  assert.match(uiSource, /t\('一次配置 \{count\} 个 MCP Server', \{ count: servers\.length \}\)/);
  assert.match(uiSource, /preset\.credentialName/);
  assert.match(uiSource, /preset\.credentialPlaceholder/);
  assert.match(uiSource, /preset\.credentialDescription/);
  assert.match(uiSource, /preset\.credentialHelpLabel/);
  assert.match(uiSource, /preset\.credentialFields/);
  assert.match(uiSource, /data-credential-key=/);
  assert.match(uiSource, /field\.secret === false \? 'text' : 'password'/);
  assert.match(uiSource, /connectorId,\s*authMode,\s*credentialValues,\s*bearerToken/);
  assert.match(uiSource, /'本地 Agent · 本机文件' : '远程 Agent · 在线链接文档'/);
  assert.match(uiSource, /\$\{t\('在线链接 \+ 本机文件同时启用'\)\}/);
  assert.match(uiSource, /connectionComplete === false/);
  assert.match(uiSource, /completeSetup: '补充本地解析'/);
  assert.match(uiSource, /upgradeOauth: '升级一键授权'/);
  assert.match(uiSource, /incomplete && d\.authMode === 'oauth2-pkce'[\s\S]*?window\.__mcp\.connect/);
  assert.match(uiSource, /detailFailureState === 'incomplete' && detailConnector\?\.authMode === 'oauth2-pkce'/);
});

test('详情页的 Bearer/API Key 连接按钮直接打开凭据表单', () => {
  const trySource = uiSource.match(/\$\('#detail-try-btn'\)\.addEventListener\('click', async \(\) => \{[\s\S]*?\n  \}\);/)?.[0] ?? '';
  assert.match(trySource, /\['bearer', 'api-key'\]\.includes\(detailConnector\.authMode\)/);
  assert.match(trySource, /openAddConnection\('manual', detailConnector\)/);
  assert.ok(trySource.indexOf("openAddConnection('manual', detailConnector)") < trySource.indexOf("call('connect'"));
  assert.match(uiSource, /configureConnect: '🔑 录入凭据并连接'/);
  assert.match(uiSource, /showToast\(r\.message, true\); await completeCatalogConnection\(connectorId\)/);
  assert.match(uiSource, /正在验证凭据与连接…/);
  assert.match(uiSource, /detailNeedsReconfigure[\s\S]*?reconfigureCredential/);
  assert.match(uiSource, /detailConnector\?\.connected\?\.length > 0 && !detailNeedsReconfigure/);
  assert.match(uiSource, /当前连接异常/);
  assert.match(uiSource, /授权已失效/);
  assert.match(uiSource, /重新检查/);
});

test('连接成功后原地重载已打开的详情与工具清单', () => {
  const connectSource = uiSource.match(/async connect\(connectorId\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  const configureSource = uiSource.match(/async submitConfig\(\) \{[\s\S]*?\n    \},\n    async submitImport/)?.[0] ?? '';
  const trySource = uiSource.match(/\$\('#detail-try-btn'\)\.addEventListener\('click', async \(\) => \{[\s\S]*?\n  \}\);/)?.[0] ?? '';
  const completeSource = uiSource.match(/async function completeCatalogConnection\(connectorId,[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.match(uiSource, /async function refreshConnectionUi\(connectorId\)/);
  assert.match(uiSource, /const reloadOpenDetail = isDetailOpenFor\(connectorId\)/);
  assert.match(uiSource, /detailLoadId !== openDetailLoadId/);
  assert.match(uiSource, /await window\.__mcp\.showDetail\(connectorId\)/);
  assert.match(completeSource, /await refreshConnectionUi\(connectorId\)/);
  assert.match(connectSource, /await completeCatalogConnection\(connectorId, \{ healthCheck: true \}\)/);
  assert.match(configureSource, /await completeCatalogConnection\(connectorId\)/);
  assert.match(trySource, /await completeCatalogConnection\(id, \{ healthCheck: true \}\)/);
  assert.doesNotMatch(configureSource, /configuredFromDetail[\s\S]*?closeDetail\(\)/);
});

test('未连接且无工具快照的市场卡片不误报连接异常', () => {
  assert.match(uiSource, /if \(!d\.connected\?\.length && !d\.toolsSnapshot\?\.length\)/);
  assert.match(uiSource, /连接后查看工具/);
  assert.match(uiSource, /连接后可读取服务端工具清单/);
  assert.ok(
    uiSource.indexOf('if (!d.connected?.length && !d.toolsSnapshot?.length)') < uiSource.indexOf("call('toolsList', { connectorId, connectionKey: d.connectionKey"),
  );
});

test('详情页提供连接、Server、Tool 三层策略预览、应用和回滚', () => {
  assert.match(uiSource, /id="connection-policy"/);
  assert.match(uiSource, /data-policy-scope=/);
  assert.match(uiSource, /data-server-name=/);
  assert.match(uiSource, /data-tool-name=/);
  assert.match(uiSource, /data-public-name=/);
  assert.match(uiSource, /Tool &gt; Server &gt; Connection/);
  assert.match(uiSource, /call\('previewPolicy'/);
  assert.match(uiSource, /expectedRevision: preview\.detail\.baseRevision/);
  assert.match(uiSource, /call\('applyPolicy'/);
  assert.match(uiSource, /call\('rollbackPolicy'/);
  assert.match(uiSource, /当前 Host 未观察到该工具，不能报告为已禁用或健康/);
});

test('新连接显示 project/global 目标，范围变更先预览影响再应用且可回滚', () => {
  assert.match(uiSource, /mcp-connector:workspace-context-request/);
  assert.match(clientSource, /mcp-connector:workspace-context/);
  assert.match(clientSource, /workspaceOptions: \(\) => availableWorkspaceContexts\(ctx\)/);
  assert.match(uiSource, /let availableWorkspaces = \[\]/);
  assert.match(uiSource, /function scopeFieldHtml/);
  assert.match(uiSource, /project:\$\{workspace\.workspaceId\}/);
  assert.match(uiSource, /可选择任一 Workspace/);
  assert.match(uiSource, /所有项目（全局）/);
  assert.match(uiSource, /function openConnectScope\(connectorId\)/);
  assert.ok(uiSource.includes("call('connect', { connectorId, ...scopeParams, ...(localOverrides ? { localOverrides } : {}) }"));
  assert.match(uiSource, /call\('previewConnectionScope'/);
  assert.match(uiSource, /preview\.detail\.impact\?\.servers/);
  assert.match(uiSource, /expectedRevision: preview\.detail\.baseRevision/);
  assert.match(uiSource, /call\('applyConnectionScope'/);
  assert.match(uiSource, /call\('previewConnectionScopeRollback'/);
  assert.match(uiSource, /call\('rollbackConnectionScope'/);
  assert.match(uiSource, /范围绑定不保存或复制凭据/);
});

test('市场卡片区分状态未知、已连接、重新授权和连接异常', () => {
  const actionSource = uiSource.match(/function actionHtml\(d\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.match(actionSource, /state === 'healthy'[\s\S]*?t\('connected'\)/);
  assert.match(actionSource, /state === 'unknown'[\s\S]*?t\('unknown'\)/);
  assert.match(actionSource, /state === 'reauth'[\s\S]*?t\('reauthorize'\)/);
  assert.match(actionSource, /state === 'recovering'[\s\S]*?t\('recovering'\)/);
  assert.match(actionSource, /state === 'unavailable'[\s\S]*?t\('connectionError'\)/);
  assert.match(uiSource, /call\('healthCheck', \{\}\)/);
});

test('已安装列表和详情展示可解释诊断与最近成功时间', () => {
  assert.match(uiSource, /r\.diagnostic\.stageLabel \|\| r\.diagnostic\.stage/);
  assert.match(uiSource, /r\.diagnostic\.code/);
  assert.match(uiSource, /建议：/);
  assert.match(uiSource, /r\.lastSuccessfulAt/);
  assert.match(uiSource, /detailFailureState === 'unknown' \? '工具状态未知'/);
  assert.match(uiSource, /状态尚未确认/);
});

test('#218 工具页同时展示连接通过与发现失败，且转义服务端消息', () => {
  const start = uiSource.indexOf('  function explorerDiagnosticsHtml(');
  const end = uiSource.indexOf('  async function loadToolExplorer(', start);
  const escapeHtml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const render = new Function('t', 'esc', uiSource.slice(start, end) + '; return explorerDiagnosticsHtml;')(tZh, escapeHtml);
  const html = render({
    diagnostic: { stageLabel: '可用性确认', message: '连接通过', action: '无需操作' },
    discoveryDiagnostic: { stageLabel: '工具发现', message: '<script>失败</script>', action: '重新发现工具' },
  });
  assert.match(html, /可用性确认：连接通过/);
  assert.match(html, /工具发现：&lt;script&gt;失败&lt;\/script&gt;/);
  assert.match(html, /重新发现工具/);
  assert.doesNotMatch(html, /<script>/);
});

test('#218 实时缓存刷新保留连接健康状态，不把工具失败变成连接异常', async () => {
  const start = uiSource.indexOf('  async function refreshOpenToolDetail()');
  const end = uiSource.indexOf('  function scheduleStatusRefresh()', start);
  const nodes = {
    '#detail-overlay': { classList: { contains: () => true } },
    '#detail-vendor': {}, '#detail-try-btn': {},
  };
  let connectionState = 'healthy';
  const refresh = new Function('call', '$', 'renderTools', 'workspaceParams', 't', 'detailTryLabel', `
    let detailConnector = { id: 'review', connectionKey: 'custom-review', vendor: 'Example' };
    const installedItems = [], marketItems = {};
    let detailLoadId = 1;
    let detailToolServers = [];
    let detailFailureState, detailNeedsReconfigure, detailReconnectKey;
    ${uiSource.slice(start, end)}
    return async () => { await refreshOpenToolDetail(); return { detailFailureState, detailNeedsReconfigure }; };
  `)(async () => ({ ok: false, detail: { connectionState, servers: [{ ok: false, error: 'timeout', cached: true }] } }),
    (selector) => nodes[selector], () => {}, () => ({}), tZh, (value) => value);
  assert.deepEqual(await refresh(), { detailFailureState: 'healthy', detailNeedsReconfigure: false });
  assert.equal(nodes['#detail-vendor'].textContent, 'Example · 已连接');
  connectionState = 'reauth';
  assert.deepEqual(await refresh(), { detailFailureState: 'reauth', detailNeedsReconfigure: true });
  assert.equal(nodes['#detail-vendor'].textContent, 'Example · 凭据已失效');
});

test('市场只保留推荐与业务分类筛选', () => {
  assert.match(uiSource, /aria-label="\$\{t\('市场分类'\)\}"/);
  assert.match(uiSource, /items\.filter\(matchesMarketFilters\)/);
  assert.doesNotMatch(uiSource, /marketVendor|marketAuth|AUTH_FILTERS/);
  assert.doesNotMatch(uiSource, /market-vendor-filter|data-auth-filter|market-filter-reset/);
  assert.doesNotMatch(uiSource, /服务商<\/span>|接入方式<\/span>|全部服务商|全部接入|Key \/ Token|免密/);
});

test('市场支持分类筛选与推荐位（9 分类 + 推荐）', () => {
  assert.match(uiSource, /const CATEGORIES = \[/);
  assert.match(uiSource, /value: 'recommended', label: '推荐'/);
  for (const category of ['企业数据', '金融投资', '法律合规', '开发工具', '办公协作', '调研分析', '设计创意', '效率工具', '其他']) {
    assert.match(uiSource, new RegExp(`value: '${category}', label: '${category}'`));
  }
  assert.match(uiSource, /function normalizeCategory\(c\)/);
  assert.match(uiSource, /CATEGORY_MAP\[c\] \|\| '其他'/);
  assert.match(uiSource, /marketCategory === 'recommended' && !RECOMMENDED_CONNECTOR_IDS\.includes\(d\.id\)/);
  assert.match(uiSource, /normalizeCategory\(d\.category\) !== marketCategory/);
  assert.match(uiSource, /data-category-filter=/);
  assert.match(uiSource, /\.category-chips/);
  assert.match(uiSource, /let marketCategory = '';/);
});

test('新用户在无连接时看到推荐入口与首次使用引导', () => {
  assert.match(uiSource, /function firstUseBannerHtml\(\)/);
  assert.match(uiSource, /function installedEmptyHtml\(\)/);
  assert.match(uiSource, /data-first-use-action="recommended"/);
  assert.match(uiSource, /data-first-use-action="guide"/);
  assert.match(uiSource, /先从推荐连接器开始，查看详情并按服务商要求完成授权/);
  assert.match(uiSource, /先选择一个推荐连接器，完成授权后即可在会话中发现并使用工具/);
  assert.match(uiSource, /function showRecommendedMarket\(\)/);
  assert.match(uiSource, /view = 'market'; marketCategory = 'recommended';/);
  assert.match(uiSource, /syncTabs\(\);\s*loadMarket\(\{ checkHealth: false \}\);/);
  assert.doesNotMatch(uiSource, /无需授权|免授权/);
});

test('首次连接后提供下一步，并只记录不上传的本机引导路径', () => {
  assert.match(uiSource, /const LOCAL_CONVERSION_STORAGE_KEY = 'mcp-connector\.local-conversion-v1'/);
  assert.match(uiSource, /function recordLocalConversion\(stage, connectorId = ''\)/);
  assert.match(uiSource, /function localConversionSnapshot\(\)/);
  assert.match(uiSource, /function openPostConnectionSuccess\(connectorId\)/);
  assert.match(uiSource, /function completeCatalogConnection\(connectorId, \{ healthCheck = false \} = \{\}\)/);
  assert.match(uiSource, /检查已发现工具/);
  assert.match(uiSource, /查看示例 Prompt/);
  assert.match(uiSource, /入口次数与卡片去重数口径不同，只用于本机排查，不上传且不计算转化率/);
  assert.match(uiSource, /recordLocalConversion\('toolDiscoverySucceeded', connectorId\)/);
  assert.doesNotMatch(uiSource, /fetch\([^)]*LOCAL_CONVERSION_STORAGE_KEY|sendBeacon\([^)]*LOCAL_CONVERSION_STORAGE_KEY/);
});

test('全部市场按分类分章节，每章默认展示 4 个并可展开', () => {
  assert.match(uiSource, /const MARKET_SECTION_PREVIEW_LIMIT = 4;/);
  assert.match(uiSource, /function groupedMarketHtml\(items\)/);
  assert.match(uiSource, /value: 'recommended', label: '推荐', items:/);
  assert.match(uiSource, /items\.slice\(0, MARKET_SECTION_PREVIEW_LIMIT\)/);
  assert.match(uiSource, /data-section-toggle=/);
  assert.match(uiSource, /t\('查看全部 \{count\} 个', \{ count: items\.length \}\)/);
  assert.match(uiSource, /filtered\.map\(cardHtml\)/, '点击分类后应展示该分类全部卡片');
  assert.doesNotMatch(uiSource, /catalogRenderLimit|id="catalog-more"/);
});

test('市场分类栏位于固定头部，以独立单行箭头导航约束横向溢出', () => {
  const headerSource = uiSource.match(/<header>[\s\S]*?<\/header>/)?.[0] ?? '';
  assert.match(headerSource, /id="market-nav"/);
  assert.match(uiSource, /\.market-nav \{[^}]*flex: 0 0 100%;[^}]*order: 4;/);
  assert.match(uiSource, /\.market-filters \{[^}]*position: static;/);
  assert.doesNotMatch(uiSource, /\.market-filters \{[^}]*position: sticky;/);
  assert.match(uiSource, /#market-nav'\)\.addEventListener\('click'/);
  assert.match(uiSource, /\.category-chips \{[^}]*min-width: 0;[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;[^}]*scrollbar-width: none;/);
  assert.match(uiSource, /data-category-direction="-1"/);
  assert.match(uiSource, /data-category-direction="1"/);
  assert.match(uiSource, /new ResizeObserver\(updateCategoryArrows\)/);
  assert.doesNotMatch(uiSource, /\.category-chips \{[^}]*overflow: visible;/);
});

test('市场总数移入页签且正文不再显示冗余操作提示', () => {
  assert.match(uiSource, /id="market-tab-count"/);
  assert.match(uiSource, /id="installed-tab-count"/);
  assert.match(uiSource, /setTabCount\('market', items\.length\)/);
  assert.match(uiSource, /setTabCount\('installed', items\.length\)/);
  assert.doesNotMatch(uiSource, /点击卡片查看能力，点击「连接」完成授权/);
});

test('0 条连接时不显示社区入口', () => {
  const loadInstalledSource = uiSource.match(/async function loadInstalled\([^)]*\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  // 抽取失败必须显式失败，避免签名变化导致测试静默跳过。
  assert.notEqual(loadInstalledSource, '', '必须成功抽取 loadInstalled，不能跳过回归断言');
  const emptyState = loadInstalledSource.indexOf('if (!items.length)');
  const eligibility = loadInstalledSource.indexOf('markCommunityCtaEligible();');
  assert.ok(emptyState >= 0 && eligibility > emptyState, '空状态必须在 CTA 资格标记之前返回');
  assert.match(uiSource, /if \(!communityCtaEligible \|\| communityCtaDismissed\) return '';/);
});

test('连接、配置、导入或 URL 安装成功后显示克制的社区入口', () => {
  const connectSource = uiSource.match(/async connect\(connectorId\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  const configureSource = uiSource.match(/async submitConfig\(\) \{[\s\S]*?\n    \},\n    async submitImport/)?.[0] ?? '';
  const importSource = uiSource.match(/async submitImport\(\) \{[\s\S]*?\n    \},\n    async submitUrl/)?.[0] ?? '';
  const installFromUrlSource = uiSource.match(/async submitUrl\(\) \{[\s\S]*?\n    \},\n    async migrateLegacy/)?.[0] ?? '';
  assert.match(uiSource, /function communityCtaHtml\(\)/);
  assert.match(uiSource, /function markCommunityCtaEligible\(\)/);
  assert.match(uiSource, /连接顺利？如果 MCP连接器对你有帮助/);
  assert.match(uiSource, />Star<\/a>/);
  assert.match(uiSource, /\$\{t\('提交连接器'\)\}<\/a>/);
  assert.match(uiSource, /\$\{t\('参与贡献'\)\}<\/a>/);
  assert.match(uiSource, /\$\{communityCtaHtml\(\)\}/);
  assert.match(connectSource, /if \(r\.ok\) \{\s*markCommunityCtaEligible\(\);/);
  // 3 = 市场配置 + 自定义配置 + 市场凭据路径确认 stdio 启动命令后的重试。
  assert.equal((configureSource.match(/call\('configure'/g) || []).length, 3, '市场配置、自定义配置与确认后重试都必须受测');
  assert.equal((configureSource.match(/markCommunityCtaEligible\(\);/g) || []).length, 3, '两种配置成功以及确认后重试成功都应显示 CTA');
  assert.match(importSource, /call\('enableJsonImport'[\s\S]*?if \(!result\.ok\)[\s\S]*?markCommunityCtaEligible\(\);/);
  assert.match(installFromUrlSource, /call\('installFromUrl'[\s\S]*?if \(!r\.ok\)[\s\S]*?markCommunityCtaEligible\(\);/);
  assert.doesNotMatch(uiSource, /openModal\([^\n]*连接顺利/);
});

test('迁移旧授权后引导停用旧插件并完整重启 DSH', () => {
  assert.doesNotMatch(uiSource, /验证新连接后再手动停用旧插件/);
  assert.match(uiSource, /若旧插件仍启用，复制后需要停用它并完整重启 DSH/);
  assert.match(uiSource, /function showLegacyDisableGuide\(pending,/);
  assert.match(uiSource, /r\.detail\?\.pendingLegacyDisable\?\.restartRequired/);
  assert.match(uiSource, /result\.detail\?\.pendingLegacyDisable\?\.restartRequired/);
  assert.match(uiSource, /async copyLegacyPluginIds\(index\)/);
  assert.match(uiSource, /完全退出 DSH 并重新启动；仅刷新页面或重载插件不够。/);
});

test('关闭社区入口后在本次页面生命周期内保持隐藏', () => {
  assert.match(uiSource, /let communityCtaDismissed = false;/);
  assert.match(uiSource, /onclick="window\.__mcp\.dismissCommunityCta\(\)"/);
  assert.match(uiSource, /function dismissCommunityCta\(\) \{[\s\S]*?communityCtaDismissed = true;[\s\S]*?communityCtaEligible = false;[\s\S]*?querySelector\('\.community-cta'\)\?\.remove\(\);/);
  assert.match(uiSource, /dismissCommunityCta\(\) \{ dismissCommunityCta\(\); \}/);
});

 test('推荐按指定十张排序并完整展开，分类仍保留原四张预览', () => {
  const start = uiSource.indexOf('  const RECOMMENDED_CONNECTOR_IDS =');
  const end = uiSource.indexOf('  function matchesMarketFilters', start);
  const select = new Function(uiSource.slice(start, end) + '; return recommendedConnectors;')();
  const ids = ["qcc-company", "wind-stock-data", "amap", "patsnap", "qcc-legal", "pkulaw-legal", "tushare", "openalex-research-catalog", "pubmed-biomedical-literature", "imf-macroeconomic-statistics"];
  const input = [...ids].reverse().map((id, i) => ({id, connected: i % 2 ? [{}] : [], featured: false}));
  input.unshift({id:'qcc-document',featured:true});
  assert.deepEqual(select(input).map(x => x.id), ids);
  assert.deepEqual(select(input.filter(x => x.id !== 'patsnap')).map(x => x.id), ids.filter(x => x !== 'patsnap'));
  const sectionStart = uiSource.indexOf('  function marketSectionHtml(');
  const sectionEnd = uiSource.indexOf('  function groupedMarketHtml(', sectionStart);
  const section = new Function('expandedMarketSections','MARKET_SECTION_PREVIEW_LIMIT','esc','cardHtml','t',
    uiSource.slice(sectionStart,sectionEnd)+'; return marketSectionHtml;')(new Set(),4,String,x => `<article>${x.id}</article>`,tZh);
  const recommended = section('recommended','推荐',select(input));
  assert.equal((recommended.match(/<article>/g)||[]).length,10);
  assert.doesNotMatch(recommended,/data-section-toggle/);
  const category = section('办公协作','办公协作',input);
  assert.equal((category.match(/<article>/g)||[]).length,4);
  assert.match(category,/data-section-toggle/);
 });

test('HTTP multi-header form renders separate secret inputs without editable header overrides', () => {
  const start = uiSource.indexOf('  function openCatalogCredentialForm(preset)');
  const end = uiSource.indexOf('  function openConnectScope', start);
  let html;
  const render = new Function('t', 'esc', 'scopeFieldHtml', 'openModal', uiSource.slice(start, end) + '; return openCatalogCredentialForm;')(
    tZh, s => String(s ?? ''), () => '', (_title, body) => { html = body; });
  render({ id: 'dual', name: 'Dual', authMode: 'api-key',
    credentialFields: [{ key: 'clientId', label: 'Client ID' }, { key: 'clientSecret', label: 'Client Secret' }],
    servers: [{ serverName: 'dual', url: 'https://example.com/mcp', headerCredentialBindings: { 'X-Client-Id': 'clientId', 'X-Client-Secret': 'clientSecret' } }] });
  assert.match(html, /data-credential-key="clientId" type="password"/);
  assert.match(html, /data-credential-key="clientSecret" type="password"/);
  assert.doesNotMatch(html, /id="cfg-key-header"/);
});
