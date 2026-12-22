import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function section(start, end) {
  const from = script.indexOf(start);
  const to = script.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return script.slice(from, to);
}

function marketPanel({ category = '', search = '' } = {}) {
  let content = '';
  const main = {
    scrollTop: 0,
    get innerHTML() { return content; },
    set innerHTML(value) {
      content = value;
      if (!value.includes('<article>')) this.scrollTop = 0;
    },
    insertAdjacentHTML(position, value) {
      assert.equal(position, 'afterbegin');
      content = value + content;
    },
  };
  const requests = [];
  const counts = {};
  const notices = [];
  let scheduledRefresh;
  const window = { Map, location: { origin: 'http://localhost' } };
  window.parent = window;
  const context = vm.createContext({
    window, main, document: { hidden: false }, searchInput: { value: '' }, CATEGORIES: [{ value: '' }],
    t: value => value, esc: String, syncTabs() {}, syncMarketNav() {},
    showToast(message, ok) { notices.push({ message, ok }); },
    setTimeout(callback) { scheduledRefresh = callback; return 1; },
    clearTimeout() {}, refreshOpenToolDetail: async () => {},
    setTabCount(tab, count) { counts[tab] = count; },
    matchesMarketFilters: () => true,
    cardHtml: item => `<article>${item.name}</article>`,
    groupedMarketHtml: items => items.map(item => `<article>${item.name}</article>`).join(''),
    firstUseBannerHtml: () => '<aside>first-use</aside>',
    call: (method, params) => new Promise(resolve => requests.push({ method, params, resolve })),
  });
  for (const [start, end] of [
    ["  let view = 'market';", '  async function call('],
    ['  function normalizeWorkspaceOptions(', "  window.addEventListener('message',"],
    ['  function workspaceParams(', '  function notifyDetailState('],
    ['  async function loadMarket(', '  function connectionLabels('],
    ['  let statusRefreshTimer =', '  async function refreshOpenToolDetail('],
    ['  function scheduleStatusRefresh()', '  function connectStatusEvents('],
  ]) vm.runInContext(section(start, end), context);
  vm.runInContext('(category, search) => { marketCategory = category; searchQuery = search; }', context)(category, search);

  function captureMarketRequests(start) {
    const offset = requests.length;
    const done = start();
    const issued = requests.slice(offset);
    assert.deepEqual(issued.map(({ method }) => method).sort(), ['catalog', 'status']);
    return { done, ...Object.fromEntries(issued.map(request => [request.method, request])) };
  }

  return {
    main, counts, notices,
    workspace(workspaceId) { vm.runInContext('id => { currentWorkspace = { workspaceId: id }; }', context)(workspaceId); },
    load(options = {}) {
      return captureMarketRequests(() => context.loadMarket({ checkHealth: false, ...options }));
    },
    refresh() {
      context.scheduleStatusRefresh();
      return captureMarketRequests(scheduledRefresh);
    },
  };
}

const catalogResult = name => ({ ok: true, detail: { items: [{ id: name, name }] } });
const statusResult = count => ({ ok: true, detail: { items: Array(count).fill({}) } });
const catalogTimeout = { ok: false, message: '请求超时（30 秒）', detail: { kind: 'timeout' } };

test('market keeps its cards and scroll position during a background refresh and after a catalog timeout', async () => {
  const panel = marketPanel();
  const first = panel.load();
  first.catalog.resolve(catalogResult('existing'));
  first.status.resolve(statusResult(1));
  await first.done;
  panel.main.scrollTop = 480;

  const refresh = panel.refresh();
  assert.match(panel.main.innerHTML, /<article>existing<\/article>/);
  assert.equal(panel.main.scrollTop, 480);
  panel.main.scrollTop = 510;

  refresh.catalog.resolve(catalogTimeout);
  refresh.status.resolve(statusResult(2));
  await refresh.done;
  assert.match(panel.main.innerHTML, /<article>existing<\/article>/);
  assert.equal(panel.main.scrollTop, 510);
  assert.deepEqual(panel.counts, { market: 1, installed: 2 });
  assert.deepEqual(panel.notices, [{ message: catalogTimeout.message, ok: false }]);
});

test('market renders the catalog before a slow status response and applies status when it arrives', async () => {
  const panel = marketPanel();
  const first = panel.load();
  assert.match(panel.main.innerHTML, /加载中/);
  first.catalog.resolve(catalogResult('available'));
  await setImmediate();
  assert.match(panel.main.innerHTML, /<article>available<\/article>/);
  assert.doesNotMatch(panel.main.innerHTML, /first-use/);
  assert.deepEqual(panel.counts, { market: 1 });

  first.status.resolve(statusResult(0));
  await first.done;
  assert.match(panel.main.innerHTML, /<article>available<\/article>/);
  assert.match(panel.main.innerHTML, /first-use/);
  assert.deepEqual(panel.counts, { market: 1, installed: 0 });
});

test('a first catalog timeout still shows the error when no market cards are available', async () => {
  const panel = marketPanel();
  const first = panel.load();
  first.catalog.resolve(catalogTimeout);
  first.status.resolve(statusResult(0));
  await first.done;
  assert.match(panel.main.innerHTML, /请求超时/);
  assert.doesNotMatch(panel.main.innerHTML, /first-use/);
});

test('first-use guidance appears only in an unfiltered market with confirmed zero installations', async () => {
  const cases = [
    { options: {}, status: statusResult(0), showsGuide: true },
    { options: {}, status: statusResult(1), showsGuide: false },
    { options: { search: 'available' }, status: statusResult(0), showsGuide: false },
    { options: { category: '开发工具' }, status: statusResult(0), showsGuide: false },
    { options: {}, status: { ok: false }, showsGuide: false },
  ];
  for (const { options, status, showsGuide } of cases) {
    const panel = marketPanel(options);
    const first = panel.load();
    first.status.resolve(status);
    await setImmediate();
    first.catalog.resolve(catalogResult('available'));
    await first.done;
    assert.match(panel.main.innerHTML, /<article>available<\/article>/);
    assert.equal(panel.main.innerHTML.includes('<aside>first-use</aside>'), showsGuide);
  }
});

test('a late status response cannot change a newer workspace market', async () => {
  const panel = marketPanel();
  panel.workspace('previous');
  const previous = panel.load();
  previous.catalog.resolve(catalogResult('previous'));
  await setImmediate();

  panel.workspace('current');
  const current = panel.load({ background: true });
  assert.doesNotMatch(panel.main.innerHTML, /<article>previous<\/article>/);
  assert.equal(current.catalog.params.workspaceId, 'current');
  current.catalog.resolve(catalogResult('current'));
  current.status.resolve(statusResult(3));
  await current.done;

  previous.status.resolve(statusResult(0));
  await previous.done;
  assert.match(panel.main.innerHTML, /<article>current<\/article>/);
  assert.doesNotMatch(panel.main.innerHTML, /first-use/);
  assert.equal(panel.counts.installed, 3);
});
