import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const start = script.indexOf('  const viewStateMemory =');
const end = script.indexOf('  async function call(', start);
assert.ok(start > 0 && end > start);

function create(host) {
  const context = vm.createContext({ window: { parent: host, location: { origin: 'http://localhost' } },
    CATEGORIES: [{ value: '' }, { value: 'recommended' }, { value: 'finance' }],
    currentWorkspace: null, main: { scrollTop: 0 }, searchInput: { value: '' }, syncTabs() {},
    view: 'market', searchQuery: '', marketCategory: '', expandedMarketSections: new Set(),
    explorerFilter: {}, explorerOffset: 0,
  });
  vm.runInContext(script.slice(start, end), context);
  const run = (source) => vm.runInContext(source, context);
  run('viewStateReady = true');
  return { context, run };
}
const host = () => ({ Map, location: { origin: 'http://localhost' } });

test('entire UI script parses', () => { new vm.Script(script); });

test('iframe recreation restores scoped browsing state without retaining arbitrary payloads', () => {
  const parent = host();
  const a = create(parent);
  a.run(`currentWorkspace = { workspaceId: 'A' }; view = 'installed'; searchQuery = 'draw';
    marketCategory = 'finance'; expandedMarketSections.add('finance'); main.scrollTop = 420;
    explorerFilter = { connectionKey: 'key', serverName: 'server', status: 'success', secret: 'never' };
    saveViewState();`);
  const b = create(parent);
  b.run(`currentWorkspace = { workspaceId: 'A' }; restoreViewState(); var render = beginViewRender(); main.scrollTop = 0; finishViewRender(render);`);
  assert.equal(b.context.view, 'installed');
  assert.equal(b.context.searchQuery, 'draw');
  assert.equal(b.context.main.scrollTop, 420);
  assert.equal(b.context.expandedMarketSections.has('finance'), true);
  assert.equal(JSON.stringify([...parent.__mcpConnectorViewStateV1.values()]).includes('never'), false);
  b.run(`currentWorkspace = { workspaceId: 'B' }; restoreViewState();`);
  assert.equal(b.context.view, 'market');
  assert.equal(b.context.searchQuery, '');
  assert.equal(create(host()).run('viewStateMemory.size'), 0, 'Host reload clears memory');
});

test('loading scroll collapse and stale results cannot overwrite restored state', () => {
  const a = create(host());
  a.run(`main.scrollTop = 420; saveViewState(); var old = beginViewRender(); main.scrollTop = 0; saveViewState();`);
  assert.equal(a.run('viewStateMemory.get(viewStateKey()).scroll'), 420);
  a.run('restoreViewState(); var next = beginViewRender(); finishViewRender(old);');
  assert.equal(a.run('viewStateLoading'), true);
  assert.equal(a.context.main.scrollTop, 0);
  a.run('finishViewRender(next)');
  assert.equal(a.context.main.scrollTop, 420);
  a.run(`currentWorkspace = { workspaceId: 'other' };`);
  assert.equal(a.run('isViewRenderCurrent(next)'), false);
});

test('invalid state is bounded, sanitized and memory has an LRU cap', () => {
  const a = create(host());
  const value = a.run(`normalizeViewState({ view: 'bad', category: 'bad', search: 'x'.repeat(900),
    offset: -1, scroll: Infinity, expanded: ['finance', 'finance', 'bad'], token: 'secret' })`);
  assert.equal(value.view, 'market');
  assert.equal(value.search.length, 500);
  assert.equal(value.offset, 0);
  assert.equal(value.scroll, 0);
  assert.equal(value.expanded.length, 1);
  assert.equal(value.token, undefined);
  a.run(`for (let i = 0; i < 40; i++) { currentWorkspace = { workspaceId: String(i) }; saveViewState(); }`);
  assert.equal(a.run('viewStateMemory.size'), 32);
});

test('cross-origin parent is not accessed as a persistence destination', () => {
  const parent = { get location() { throw new Error('SecurityError'); } };
  const a = create(parent);
  assert.doesNotThrow(() => a.run('saveViewState(); restoreViewState()'));
  assert.equal(parent.__mcpConnectorViewStateV1, undefined);
});

for (const view of ['installed', 'tools']) {
  for (const visible of [true, false]) {
    test(`${view} remount rechecks the selected tool and restores only a visible target (${visible})`, async () => {
      const parent = host();
      const a = create(parent);
      a.context.view = view;
      a.run(`currentWorkspace = {workspaceId: 'A'};
        rememberToolTarget({connectionKey:'key',serverName:'srv',toolName:'read',inputSchema:'private-old-schema'});`);
      assert.doesNotMatch(JSON.stringify([...parent.__mcpConnectorViewStateV1]), /private-old-schema/);
      const b = create(parent), opened = [], calls = [];
      Object.assign(b.context, {
        explorerDetailSequence: 0, installedItems: [{key:'key'}], workspaceParams: () => ({workspaceId:'A'}),
        $: () => ({}), showToolParameters: (tool) => opened.push(tool.description),
        call: async (method, params) => {
          calls.push({method, ...params});
          return visible ? {ok:true,detail:{tool:{connectionKey:'key',serverName:'srv',name:'read',description:'current'}}} : {ok:false};
        },
      });
      b.context.window.__mcp = { showConnectionTools: (key) => opened.push(key) };
      b.run(script.slice(script.indexOf('  async function openVisibleToolParameters('), script.indexOf('  function schemaSummary(')));
      b.run(`currentWorkspace = {workspaceId:'A'}; restoreViewState(); finishViewRender(beginViewRender());`);
      await new Promise(setImmediate);
      b.run('finishViewRender(beginViewRender());');
      assert.deepEqual(calls, [{method:'toolExplorerDetail',connectionKey:'key',serverName:'srv',toolName:'read',workspaceId:'A'}]);
      assert.deepEqual(opened, visible ? [...(view === 'installed' ? ['key'] : []),'current'] : []);
      assert.equal(!!b.run('viewStateMemory.get(viewStateKey()).tool'), visible);
      b.run('rememberToolTarget(null); restoreViewState();');
      assert.equal(b.run('pendingToolRestore'), false);
    });
  }
}

test('late tool lookup cannot open a detail after workspace navigation', async () => {
  const a = create(host());
  let resolve;
  Object.assign(a.context, {view: 'tools', explorerDetailSequence: 0, workspaceParams: () => ({}),
    call: () => new Promise((done) => { resolve = done; }), showToolParameters: assert.fail});
  a.run(script.slice(script.indexOf('  async function openVisibleToolParameters('), script.indexOf('  function schemaSummary(')));
  const result = a.run("openVisibleToolParameters({connectionKey:'key',serverName:'srv',toolName:'read'},true)");
  a.run("currentWorkspace = {workspaceId:'B'}");
  resolve({ok:true,detail:{tool:{connectionKey:'key',serverName:'srv',name:'read'}}});
  await result;
});


function nativePanel() {
  const fixture = create(host());
  const { context, run } = fixture;
  const masks = new Set();
  const events = [];
  Object.assign(context, {
    $: selector => ({
      classList: { contains: () => masks.has(selector) },
      replaceChildren() { events.push('clear modal'); },
    }),
    pauseStatusEvents() { events.push('pause'); },
    connectStatusEvents({ refreshOnResume }) { events.push(refreshOnResume ? 'resume' : 'connect'); },
    closeModal() { run('rememberToolTarget(null)'); events.push('close modal'); },
    closeDetail() { events.push('close detail'); },
    promptRequestId: null,
  });
  const start = script.indexOf('    suspendNativePanel()');
  const end = script.indexOf('    },', script.indexOf('    resumeNativePanel()', start));
  assert.ok(start > 0 && end > start);
  run('window.__mcp = { ' + script.slice(start, end + 5) + ' }');
  run("currentWorkspace = { workspaceId: 'A' }; view = 'installed'; main.scrollTop = 643");
  return { ...fixture, masks, events, panel: context.window.__mcp };
}

test('parking keeps scroll scoped to its confirmed workspace and resumes a single subscription', () => {
  const { panel, context, run, events } = nativePanel();
  assert.equal(panel.suspendNativePanel(), true);
  context.main.scrollTop = 0;
  run('saveViewState()');
  assert.equal(run('viewStateMemory.get(viewStateKey()).scroll'), 643);
  assert.equal(panel.canResumeNativePanel(undefined), false);
  assert.equal(panel.canResumeNativePanel('B'), false);
  assert.equal(panel.canResumeNativePanel('A'), true);
  panel.resumeNativePanel();
  assert.equal(context.main.scrollTop, 643);
  assert.deepEqual(events, ['clear modal', 'pause', 'resume']);
});

test('open forms, confirmations and unfinished requests follow the normal unload path', () => {
  const { panel, masks, events, run } = nativePanel();
  for (const selector of ['#modalMask', '#confirmMask', '#detail-overlay']) {
    masks.add(selector);
    assert.equal(panel.suspendNativePanel(), false);
    masks.delete(selector);
  }
  run('activeApiCalls++');
  assert.equal(panel.suspendNativePanel(), false);
  assert.deepEqual(events, []);
});

test('parking a parameter dialog hides it and queues its identity for fresh visibility validation', () => {
  const { panel, run, masks, events } = nativePanel();
  run("rememberToolTarget({connectionKey: 'one', serverName: 'srv', toolName: 'read'})");
  masks.add('#modalMask');
  assert.equal(panel.suspendNativePanel(), true);
  assert.deepEqual(events, ['close modal', 'close detail', 'clear modal', 'pause']);
  assert.equal(run('pendingToolRestore'), true);
  assert.equal(run('toolDetailTarget.connectionKey'), 'one');
});
