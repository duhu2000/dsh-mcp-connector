import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const normalizeLineEndings = (source) => source.replace(/\r\n?/g, '\n');
const uiSource = normalizeLineEndings(await readFile(new URL('../ui/index.html', import.meta.url), 'utf8'));

function loadInstalledSource() {
  const start = uiSource.indexOf('  async function loadInstalled(');
  assert.notEqual(start, -1, 'ui/index.html 必须仍定义 loadInstalled');
  const end = uiSource.indexOf('\n  function rowHtml(', start);
  assert.notEqual(end, -1, '必须能定位 loadInstalled 的函数边界（rowHtml 之前）');
  return uiSource.slice(start, end);
}

// 浏览器行为替身：`main` 是滚动容器，innerHTML 被换成「加载中…」这类矮内容时浏览器会把
// scrollTop 夹回 0；之后只有显式赋值才能恢复。这样替身才能暴露"没有还原"这个 bug。
function createMain(initialScrollTop) {
  let scrollTop = initialScrollTop;
  let html = '';
  return {
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = Math.max(0, value); },
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      if (value.includes('加载中')) scrollTop = 0;
    },
  };
}

function createLoadInstalled({ main, status, migration = { ok: true, detail: {} } }) {
  const calls = [];
  const tabs = [];
  const call = async (method) => {
    calls.push(method);
    return method === 'status' ? (typeof status === 'function' ? status() : status) : migration;
  };
  const make = new Function(
    'syncMarketNav', 'main', 'call', 'workspaceParams', 'esc', 'updateAvailableWorkspaces', 'installedItems',
    'scopeRevision', 'scopeRollbackRevision', 'setTabCount', 'markCommunityCtaEligible', 'matchesSearch',
    'searchQuery', 'rowHtml', 'communityCtaHtml',
    'installedEmptyHtml', 't',
    `let installedRender = null, relocalizeView = null, viewRenderSequence = 0, viewStateLoading = false;
     let pendingViewScroll = null, pendingToolRestore = false, view = 'installed', workspace = 'A';
     const viewStateKey = () => workspace, saveViewState = () => {};
     ${uiSource.slice(uiSource.indexOf('  function beginViewRender('), uiSource.indexOf('  async function call('))}
     ${loadInstalledSource()}
     return { loadInstalled, setWorkspace(value) { workspace = value; } };`,
  );
  const panel = make(
    () => {}, main, call, () => ({}), (value) => String(value ?? ''), () => {}, [],
    0, null, (tab, count) => tabs.push({ tab, count }), () => {}, () => true, '',
    (item) => `<div class="row">${item.name}</div>`, () => '',
    () => '<section class="empty-action-card">empty</section>',
    // i18n 改造后 loadInstalled 的文案走 t()；默认语言中文时它是恒等函数（docs/I18N.md §7）。
    (message) => message,
  );
  return { ...panel, calls, tabs };
}

const installedStatus = (items) => ({ ok: true, detail: { items, scope: { revision: 1 } } });

test('scheduleStatusRefresh 保留滚动，其余调用点保持默认归零', () => {
  assert.match(uiSource, /else await loadInstalled\(\{ preserveScroll: true \}\);/);
  const preservedCalls = uiSource.match(/loadInstalled\(\{ preserveScroll: true \}\)/g) ?? [];
  assert.equal(preservedCalls.length, 1, '只有 SSE 状态刷新走 preserveScroll');
  const handler = name => uiSource.match(new RegExp('^    async ' + name + '\\([^]*?^    },', 'm'))[0];
  for (const action of ['submitReconfigure', 'submitLocalOverrides', 'submitRename', 'migrateLegacy', 'scanLegacy', 'confirmRecordLaunch', 'toggle']) {
    assert.match(handler(action), /await loadInstalled\(\);/, action);
  }
  // 重新连接及其 stdio 确认分支均按当前页面刷新，已安装页仍走默认归零。
  assert.match(handler('reconnect'), /else await refresh\(\);/);
  assert.match(uiSource, /function refresh\(\) \{ return view === 'tools' \? loadToolExplorer\(\) : view === 'market' \? loadMarket\(\) : loadInstalled\(\); \}/);
});

test('preserveScroll: true 时三个出口都把滚动位置还原', async () => {
  const cases = [
    ['错误出口', { ok: false, message: 'boom' }],
    ['空列表出口', installedStatus([])],
    ['正常出口', installedStatus([{ key: 'a', name: 'a' }])],
  ];
  for (const [label, status] of cases) {
    const main = createMain(137);
    const { loadInstalled } = createLoadInstalled({ main, status });
    await loadInstalled({ preserveScroll: true });
    assert.equal(main.scrollTop, 137, `${label} 应还原滚动位置`);
  }
});

test('默认调用（切 tab / refresh()）不还原，依旧被内容重写带回顶部', async () => {
  const main = createMain(137);
  const { loadInstalled } = createLoadInstalled({ main, status: installedStatus([{ key: 'a', name: 'a' }]) });
  await loadInstalled();
  assert.equal(main.scrollTop, 0, '未显式要求保留时必须维持原有归零行为');
});

test('a pending status refresh keeps visible rows and commits at the current scroll position', async () => {
  let response = installedStatus([{ name: 'old' }]);
  const main = createMain(0);
  const panel = createLoadInstalled({ main, status: () => response });
  await panel.loadInstalled();
  main.scrollTop = 310;
  let resolveStatus;
  response = new Promise(resolve => { resolveStatus = resolve; });
  const refresh = panel.loadInstalled({ preserveScroll: true });
  assert.match(main.innerHTML, />old</);
  assert.equal(main.scrollTop, 310);
  main.scrollTop = 480;
  resolveStatus(installedStatus([{ name: 'updated' }]));
  await refresh;
  assert.match(main.innerHTML, />updated</);
  assert.equal(main.scrollTop, 480);
});

test('loading another workspace clears old rows and ignores a late response', async () => {
  let response = installedStatus([{ name: 'workspace A' }]);
  const main = createMain(0);
  const panel = createLoadInstalled({ main, status: () => response });
  await panel.loadInstalled();
  let resolveOld;
  response = new Promise(resolve => { resolveOld = resolve; });
  const stale = panel.loadInstalled({ preserveScroll: true });
  panel.setWorkspace('B');
  response = installedStatus([{ name: 'workspace B' }]);
  const current = panel.loadInstalled({ preserveScroll: true });
  assert.match(main.innerHTML, /加载中/);
  await current;
  resolveOld(installedStatus([{ name: 'stale' }]));
  await stale;
  assert.match(main.innerHTML, />workspace B</);
  assert.doesNotMatch(main.innerHTML, /stale/);
});
