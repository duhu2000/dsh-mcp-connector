import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function loadClient({
  clientDocument,
  reactApi = {},
  reactDomApi = { createPortal() {} },
  jsxRuntime = { jsx() {}, jsxs() {} },
  windowExtras = {},
  sourceTransform = (source) => source,
} = {}) {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let plugin;
  const document = clientDocument ?? {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, remove() {} }),
    head: { append() {} },
  };
  const window = {
    ...windowExtras,
    __ModuleLoader__: {
      load(definition) {
        plugin = definition.factory((id) => {
          if (id === 'react/jsx-runtime') return jsxRuntime;
          if (id === 'react') return { useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(), ...reactApi };
          if (id === 'react-dom') return reactDomApi;
          throw new Error(`unexpected client import: ${id}`);
        });
      },
    },
  };
  Function('window', 'document', sourceTransform(source))(window, document);
  return plugin;
}

function clientContext({
  workspaceId = 'workspace-1',
  workspaceItems,
  recentWorkspaceId = workspaceId ?? undefined,
  settingsScope,
  configForms,
  pluginNavigation,
  workspaceNavigation = 'legacy',
  nativeSidebar = false,
  layout,
  locale,
  localeService = locale === undefined ? undefined : { getLocale: () => ({ active: locale }) },
} = {}) {
  const registrations = new Map();
  const registrationOrder = [];
  const injectors = new Map();
  const declaredSlots = new Set([
    'shell.overlay',
    'sidebar.footer.action',
    'settings.plugin.item',
    ...(nativeSidebar ? ['main', 'sidebar.panellist'] : []),
  ]);
  const calls = [];
  const shell = {
    setDraft(prompt) {
      calls.push(['setDraft', prompt]);
    },
  };
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: workspaceItems ?? (workspaceId == null ? [] : [{ workspaceId, sessionIds: ['session-current'] }]),
        recentWorkspaceId,
      }),
    },
  };
  if (workspaceNavigation === 'legacy' || workspaceNavigation === 'both') {
    workspaces.connectWorkspace = async (id) => {
      calls.push(['connectWorkspace', id]);
      return 'session-new';
    };
  }
  const sessions = {
    list: { getSnapshot: () => ({ current: workspaceId == null ? undefined : 'session-current' }) },
    open(id) {
      calls.push(['open', id]);
    },
  };
  if (workspaceNavigation !== 'none') {
    sessions.create = async (options) => {
      calls.push(['create', options]);
      return 'session-new';
    };
  }
  const uiWorkspace = workspaceNavigation === 'ui' || workspaceNavigation === 'both'
    ? {
        async connectWorkspace(id) {
          calls.push(['uiConnectWorkspace', id]);
          return 'session-new';
        },
      }
    : undefined;
  const ctx = {
    reflect: { get() { throw new Error('Use the public ctx.get API'); } },
    effect(start) {
      start();
    },
    slots: {
      inject(name, register) {
        const record = { register, cleanup: undefined };
        let records = injectors.get(name);
        if (records === undefined) injectors.set(name, records = new Set());
        records.add(record);
        if (declaredSlots.has(name)) record.cleanup = register();
        return () => {
          if (typeof record.cleanup === 'function') record.cleanup();
          records.delete(record);
        };
      },
      register(options, component) {
        const registration = { options, component };
        registrations.set(options.name, registration);
        registrationOrder.push(options.name);
        return () => {
          if (registrations.get(options.name) === registration) registrations.delete(options.name);
        };
      },
    },
    workspaces,
    sessions,
    get(service) {
      if (service === 'locale') return localeService;
      if (service === 'pluginNavigation') return pluginNavigation;
      if (service === 'uiWorkspace') return uiWorkspace;
      if (service === 'conversation') return { input: { shell: () => shell } };
      if (service === 'layout') return layout;
      return undefined;
    },
  };
  if (layout !== undefined) ctx.layout = layout;
  const providers = { settingsScope, configForms, locale: localeService };
  const providerCleanup = new Map();
  ctx.inject = (services, callback) => {
    const name = services[0];
    if (providers[name] === undefined) return;
    const cleanups = [];
    callback({
      ...ctx, [name]: providers[name],
      effect(start) { cleanups.push(start()); },
    });
    providerCleanup.set(name, () => cleanups.reverse().forEach(dispose => dispose?.()));
  };
  const slotControls = {
    declare(name) {
      if (declaredSlots.has(name)) return;
      declaredSlots.add(name);
      for (const record of injectors.get(name) ?? []) record.cleanup = record.register();
    },
    remove(name) {
      if (!declaredSlots.delete(name)) return;
      for (const record of injectors.get(name) ?? []) {
        if (typeof record.cleanup === 'function') record.cleanup();
        record.cleanup = undefined;
      }
    },
  };
  return { ctx, registrations, registrationOrder, calls, slotControls, providerCleanup };
}

function mutableSettingsScope(initial) {
  let snapshot = initial;
  const listeners = new Set();
  const writes = [];
  const scope = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async set(field, value) {
      writes.push(['set', field, value]);
      snapshot = {
        ...snapshot,
        status: 'ready',
        value: { ...snapshot.value, [field]: value },
        user: { ...snapshot.user, [field]: value },
      };
      for (const listener of listeners) listener();
    },
    async unset(field) {
      writes.push(['unset', field]);
      const { [field]: _removed, ...user } = snapshot.user ?? {};
      snapshot = {
        ...snapshot,
        status: 'ready',
        value: { ...snapshot.value, [field]: snapshot.base?.[field] ?? true },
        user,
      };
      for (const listener of listeners) listener();
    },
    // 与真实 settingsScope 同形：一次原子变更，全部成功或全部不生效。
    async mutate(ops) {
      writes.push(['mutate', ops]);
      if (state.failNextMutate) {
        state.failNextMutate = false;
        throw new Error('simulated persistence failure');
      }
      const nextUser = { ...snapshot.user };
      const nextValue = { ...snapshot.value };
      for (const op of ops) {
        const [field] = op.path;
        if (op.op === "unset") {
          delete nextUser[field];
          nextValue[field] = snapshot.base?.[field];
          if (nextValue[field] === undefined) delete nextValue[field];
        } else {
          nextUser[field] = op.value;
          nextValue[field] = op.value;
        }
      }
      snapshot = { ...snapshot, status: "ready", value: nextValue, user: nextUser };
      for (const listener of listeners) listener();
    },
    publish(next) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
  const state = {
    failNextMutate: false,
    failNextWrite() { this.failNextMutate = true; },
  };
  return { scope, writes, state };
}

/**
 * 只暴露单字段 set/unset 的 settingsScope，复现 @deepseek-ai/dsh-client-ui-settings@0.1.1-rc.2。
 * 没有 mutate —— 直接调 mutate 会抛 "settingsScope.mutate is not a function"。
 */
function mutableLegacySettingsScope(initial) {
  let snapshot = initial;
  const listeners = new Set();
  const writes = [];
  const state = { failOn: null };
  const write = (field) => {
    if (state.failOn === field) {
      state.failOn = null;
      throw new Error(`simulated failure on ${field}`);
    }
  };
  const scope = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async set(field, value) {
      writes.push(['set', field, value]);
      write(field);
      snapshot = {
        ...snapshot,
        status: 'ready',
        value: { ...snapshot.value, [field]: value },
        user: { ...snapshot.user, [field]: value },
      };
      for (const listener of listeners) listener();
    },
    async unset(field) {
      writes.push(['unset', field]);
      write(field);
      const { [field]: _removed, ...user } = snapshot.user ?? {};
      const nextValue = { ...snapshot.value };
      if (snapshot.base?.[field] === undefined) delete nextValue[field];
      else nextValue[field] = snapshot.base[field];
      snapshot = { ...snapshot, status: 'ready', value: nextValue, user };
      for (const listener of listeners) listener();
    },
  };
  return { scope, writes, state };
}
test('客户端声明新会话所需服务', async () => {
  const plugin = await loadClient();
  assert.deepEqual(plugin.inject, ['slots', 'sessions', 'workspaces', 'conversation']);
});

test('客户端入口不依赖 Host 版本特有的 Store、Runtime 或 UI Primitives 模块', async () => {
  await assert.doesNotReject(() => loadClient());
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /require\("@deepseek-ai\/dsh-client-(?:store|runtime|ui-primitives|ui-settings)/);
});

test('内置弹框 Store 实现标准快照、订阅与动作 contract', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const handle = registrations.get('shell.overlay').options.store;
  const instance = handle.create();
  let changes = 0;
  const unsubscribe = instance.subscribe(() => { changes += 1; });

  assert.deepEqual(instance.getSnapshot(), { open: false, detailOpen: false, sidebarVisible: true });
  instance.actions.open();
  instance.actions.detailOpened();
  assert.deepEqual(instance.getSnapshot(), { open: true, detailOpen: true, sidebarVisible: true });
  instance.actions.close();
  assert.deepEqual(instance.getSnapshot(), { open: false, detailOpen: false, sidebarVisible: true });
  assert.equal(changes, 3);
  unsubscribe();
  instance.actions.open();
  assert.equal(changes, 3);
  assert.doesNotThrow(() => instance.clearPersisted());
});

test('partial optional settings services do not block the connector UI', async () => {
  const plugin = await loadClient();
  for (const settingsScope of [null, {}, { bind: false },
    { bind: () => undefined }, { bind: () => ({}) },
    { bind: () => ({ getSnapshot() {} }) },
    { bind: () => ({ subscribe() {} }) }]) {
    const { ctx, registrations } = clientContext({ settingsScope });
    assert.doesNotThrow(() => plugin.apply(ctx));
    const overlay = registrations.get('shell.overlay');
    assert.ok(overlay, 'connector overlay must remain available');
    assert.equal(overlay.options.store.create().getSnapshot().sidebarVisible, true);
    assert.equal(registrations.has('settings.plugin.item'), false);
  }
});

test('configForms follows namespace availability, slot lifetime, and the legacy provider', async () => {
  const plugin = await loadClient();
  const modern = mutableSettingsScope({ status: 'loading', writable: false });
  const legacy = mutableSettingsScope({ status: 'ready', value: { entryLocation: 'sidebar' }, writable: true });
  const { ctx, registrations, slotControls, providerCleanup } = clientContext({
    configForms: { get(entryId) { assert.equal(entryId, 'mcp-connector'); return modern.scope; } },
    settingsScope: { bind: () => legacy.scope },
    nativeSidebar: true,
  });
  slotControls.remove('settings.plugin.item');
  slotControls.declare('settings.section');
  plugin.apply(ctx);
  const section = () => registrations.get('settings.section')?.options.inject().settingsScope;
  const visible = () => registrations.has('sidebar.panellist');
  assert.equal(section(), legacy.scope);
  assert.equal(visible(), true);

  const hidden = { status: 'ready', writable: true, base: { entryLocation: 'both' },
    user: { showSidebarEntry: false }, value: { entryLocation: 'both', showSidebarEntry: false } };
  modern.scope.publish(hidden);
  assert.equal(section(), modern.scope);
  assert.equal(visible(), false);
  slotControls.remove('settings.section');
  assert.equal(visible(), true, 'hiding the final settings surface keeps the sidebar reachable');
  slotControls.declare('settings.section');
  assert.equal(section(), modern.scope);
  assert.equal(visible(), false);

  modern.scope.publish({ ...hidden, status: 'unavailable' });
  assert.equal(section(), legacy.scope);
  assert.equal(visible(), true);
  modern.scope.publish(hidden);
  providerCleanup.get('configForms')();
  assert.equal(section(), legacy.scope);
  assert.equal(visible(), true);
  modern.scope.publish(hidden);
  assert.equal(section(), legacy.scope, 'a detached provider cannot change the current registration');
  providerCleanup.get('settingsScope')();
  assert.equal(section(), undefined);
  assert.equal(visible(), true);
});

test('configForms honours explicit write refusals and resets retained inherited fields', async () => {
  const current = { status: 'ready', writable: true, value: { entryLocation: 'settings' },
    user: { entryLocation: 'settings' }, base: { showSidebarEntry: true } };
  const inherited = { ...current, value: current.base, user: current.base };
  const settings = mutableSettingsScope(current);
  const states = [true, false, false];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const plugin = await loadClient({
    jsxRuntime: { jsx, jsxs: jsx },
    reactApi: {
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
      useState() {
        const i = cursor++;
        return [states[i], value => { states[i] = value; }];
      },
    },
  });
  const { ctx, registrations, slotControls } = clientContext({ configForms: { get: () => settings.scope } });
  slotControls.remove('settings.plugin.item');
  slotControls.declare('settings.section');
  plugin.apply(ctx);
  const section = registrations.get('settings.section');
  function renderButtons() {
    cursor = 0;
    const card = section.component({ ...section.options.inject(), actions: {} }).props.children;
    const buttons = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      if (node.type === 'button') buttons.push(node.props);
      visit(node.props.children);
    }
    visit(card.type(card.props));
    return buttons;
  }
  async function click(label) {
    const button = renderButtons().find(button => button.children === label);
    assert.equal(button.disabled, false);
    button.onClick();
    await new Promise(resolve => setImmediate(resolve));
  }

  // On conflict the recovery read may already include the requested placement.
  settings.scope.set = async (field, value) => {
    assert.deepEqual([field, value], ['entryLocation', 'both']);
    settings.scope.publish(inherited);
    return false;
  };
  await click('两边显示');
  assert.equal(states[2], true);
  for (const accepted of [false, true]) {
    settings.scope.publish(current);
    settings.scope.mutate = async ops => {
      assert.deepEqual(ops.map(op => [op.op, ...op.path]), [['unset', 'entryLocation'], ['unset', 'showSidebarEntry']]);
      settings.scope.publish(inherited);
      return accepted;
    };
    await click('恢复默认');
    assert.equal(states[2], !accepted);
  }
});

test('independent settings section works without a Plugins page and survives slot remount', async () => {
  const plugin = await loadClient({
    jsxRuntime: { jsx: (type, props) => ({ type, props }) },
  });
  const settings = mutableSettingsScope({
    status: 'ready', value: { entryLocation: 'settings' },
    writable: true, user: { entryLocation: 'settings' },
  });
  const { ctx, registrations, slotControls } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  slotControls.remove('settings.plugin.item');
  plugin.apply(ctx);
  assert.equal(registrations.has('settings.plugin.item'), false);
  assert.equal(registrations.has('settings.section'), false);
  slotControls.declare('settings.section');
  const section = registrations.get('settings.section');
  assert.equal(section.options.id, 'mcp-connector');
  assert.equal(section.options.label, 'MCP连接器');
  assert.equal(section.options.inject().settingsScope, settings.scope);
  assert.equal(section.options.store, registrations.get('shell.overlay').options.store);
  const store = section.options.store.create();
  assert.equal(store.getSnapshot().sidebarVisible, false);
  store.actions.open();
  assert.equal(store.getSnapshot().open, true, 'hidden sidebar must not prevent opening');
  slotControls.remove('settings.section');
  assert.equal(registrations.has('settings.section'), false);
  slotControls.declare('settings.section');
  assert.ok(registrations.has('settings.section'));
  slotControls.declare('settings.plugin.item');
  const rendered = section.component({ settingsScope: settings.scope, actions: store.actions });
  assert.equal(rendered.type, 'ul');
  assert.equal(rendered.props.children.type, registrations.get('settings.plugin.item').component);
});

test('设置 scope 控制侧边栏可见性并注册同一弹框的快捷入口', async () => {
  const plugin = await loadClient();
  const settings = mutableSettingsScope({
    status: 'ready',
    value: { entryLocation: 'settings' },
    base: { entryLocation: 'sidebar' },
    user: { entryLocation: 'settings' },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  let bindSpec;
  const { ctx, registrations } = clientContext({
    settingsScope: {
      bind(spec) {
        bindSpec = spec;
        return settings.scope;
      },
    },
  });

  plugin.apply(ctx);

  assert.equal(bindSpec.namespace, 'mcp-connector');
  assert.deepEqual(bindSpec.decode({ entryLocation: 'settings' }), { entryLocation: 'settings' });
  assert.equal(bindSpec.decode({}), undefined);
  const overlay = registrations.get('shell.overlay');
  const settingsCard = registrations.get('settings.plugin.item');
  assert.ok(settingsCard, '应在原生插件配置页注册 MCP连接器卡片');
  assert.equal(settingsCard.options.key, 'mcp-connector');
  assert.equal(settingsCard.options.store, overlay.options.store, '快捷按钮必须复用现有弹框 Store');

  const store = overlay.options.store.create();
  assert.equal(store.getSnapshot().sidebarVisible, false, '仅设置档应隐藏侧栏图标');
  settings.scope.publish({
    ...settings.scope.getSnapshot(),
    value: { entryLocation: 'both' },
    user: { entryLocation: 'both' },
    revision: 2,
  });
  assert.equal(store.getSnapshot().sidebarVisible, true, '两边显示档应恢复侧栏图标');
  settings.scope.publish({ status: 'unavailable', writable: false, mode: 'memory' });
  assert.equal(store.getSnapshot().sidebarVisible, true, '不可用时应 fail-open');
});

test('设置卡片可隐藏入口、恢复默认并直接打开现有弹框', async () => {
  const settings = mutableSettingsScope({
    status: 'ready',
    value: { entryLocation: 'both' },
    base: { entryLocation: 'both' },
    user: { entryLocation: 'both' },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  let stateCursor = 0;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    jsxRuntime,
    clientDocument: {
      documentElement: { lang: 'zh-CN' },
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    reactApi: {
      useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
      useState(initial) {
        const current = stateCursor === 0 ? true : initial;
        stateCursor += 1;
        return [current, () => {}];
      },
    },
  });
  const { ctx, registrations } = clientContext({ settingsScope: { bind: () => settings.scope } });
  plugin.apply(ctx);
  const registration = registrations.get('settings.plugin.item');
  let opens = 0;
  const tree = registration.component({
    ...registration.options.inject(),
    actions: { open() { opens += 1; } },
  });
  const descendants = [];
  const visit = (node) => {
    if (node == null || typeof node !== 'object') return;
    descendants.push(node);
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) visit(child);
  };
  visit(tree);

  const segments = descendants.filter((node) => node.type === 'button' && node.props?.role === 'radio');
  const reset = descendants.find((node) => node.type === 'button' && node.props?.children === '恢复默认');
  const open = descendants.find((node) => node.type === 'button' && node.props?.children === '打开 MCP连接器');
  assert.equal(segments.length, 3, '应渲染三个入口位置档位');
  assert.ok(reset);
  assert.ok(open, 'both 档应提供设置页快捷打开按钮');

  const sidebarOnly = segments.find((node) => node.props?.children === '仅侧边栏');
  assert.ok(sidebarOnly, '应有三档中的「仅侧边栏」');
  sidebarOnly.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(settings.writes[0], ['set', 'entryLocation', 'sidebar']);

  reset.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  // 恢复默认现在是一次原子 mutate：同时清掉新字段与旧的布尔覆盖。
  assert.equal(settings.writes[1][0], 'mutate');
  const cleared = settings.writes[1][1]
    .filter((op) => op.op === 'unset')
    .map((op) => op.path[0])
    .sort();
  assert.deepEqual(cleared, ['entryLocation', 'showSidebarEntry']);

  open.props.onClick();
  assert.equal(opens, 1);
});

test('隐藏状态不创建侧边栏 Portal 或观察器', async () => {
  let observers = 0;
  const plugin = await loadClient({
    jsxRuntime: {
      jsx(type, props) { return { type, props }; },
      jsxs(type, props) { return { type, props }; },
    },
    reactApi: {
      useState(initial) { return [initial, () => {}]; },
      useEffect(start) { start(); },
    },
    windowExtras: {
      MutationObserver: class {
        constructor() { observers += 1; }
        observe() {}
        disconnect() {}
      },
    },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const entry = registrations.get('sidebar.footer.action');
  const rendered = entry.component({
    wide: true,
    useStore: (select) => select({ open: false, sidebarVisible: false }),
    actions: { open() {} },
  });
  assert.equal(rendered, null);
  assert.equal(observers, 0);
});

test('侧栏入口使用公开插槽托管，并具备工作区上方 Portal 与底部降级', async () => {
  let hookState = null;
  let topMount = null;
  let portal = null;
  const workspaceSlot = { parentElement: null };
  const parent = {
    querySelector(selector) {
      return selector === '[data-mcp-connector-top-mount="true"]' ? topMount : null;
    },
    insertBefore(node, before) {
      topMount = node;
      node.nextSibling = before;
    },
  };
  workspaceSlot.parentElement = parent;
  const clientDocument = {
    querySelector(selector) {
      return selector === '[data-slot="sidebar.workspaces"]' ? workspaceSlot : null;
    },
    createElement(tag) {
      return { tag, dataset: {}, nextSibling: null, remove() {} };
    },
    head: { append() {} },
    body: {},
  };
  class MutationObserverStub {
    observe() {}
    disconnect() {}
  }
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    clientDocument,
    jsxRuntime,
    reactApi: {
      useState(initial) {
        if (hookState === null) hookState = initial;
        return [hookState, (value) => {
          hookState = typeof value === 'function' ? value(hookState) : value;
        }];
      },
      useEffect(start) { start(); },
    },
    reactDomApi: {
      createPortal(node, target) {
        portal = { node, target };
        return portal;
      },
    },
    windowExtras: { MutationObserver: MutationObserverStub },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const entry = registrations.get('sidebar.footer.action');
  assert.ok(entry, '应使用公开 footer list slot 托管入口生命周期');

  const props = {
    wide: true,
    useStore: (select) => select({ open: false }),
    actions: { open() {} },
  };
  const fallback = entry.component(props);
  assert.equal(fallback.props['aria-label'], 'MCP连接器', '首次定位前应保留 footer 降级入口');
  assert.equal(fallback.props['data-placement'], 'footer', '降级入口只应样式化自身，不能接管宿主槽位');
  assert.equal(fallback.props.children[0].props.className, 'mcpConnectorLauncherIcon');
  assert.equal(fallback.props.children[0].props['aria-hidden'], true);
  assert.equal(fallback.props.children[1].props.className, 'mcpConnectorLauncherLabel');
  assert.equal(fallback.props.children[1].props.children, 'MCP连接器');
  assert.equal(topMount.dataset.mcpConnectorTopMount, 'true');
  assert.equal(topMount.nextSibling, workspaceSlot, '挂载点应紧邻工作区 slot 之前');

  entry.component(props);
  assert.equal(portal.target, topMount, '定位成功后应 Portal 到顶部挂载点');
  assert.equal(portal.node.props.className, 'mcpConnectorTopEntry');
  assert.equal(portal.node.props.children.props['data-placement'], 'top');
  entry.component({ ...props, wide: false });
  const collapsed = portal.node.props.children;
  assert.equal(collapsed.props['aria-label'], 'MCP连接器');
  assert.equal(collapsed.props.children[1], null, '折叠侧栏仅显示图标但保留可访问名称');

  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /hHd-Xa_/, '不得依赖 DSH 构建生成的 CSS 类名');
});

test('DSH 0.2 优先注册 main 与原生 panellist，不创建 footer 降级入口', async () => {
  const plugin = await loadClient({
    jsxRuntime: {
      jsx(type, props) { return { type, props }; },
      jsxs(type, props) { return { type, props }; },
    },
  });
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
    selectPanel() {},
  };
  const { ctx, registrations, registrationOrder } = clientContext({ nativeSidebar: true, layout });
  plugin.apply(ctx);

  const main = registrations.get('main');
  const entry = registrations.get('sidebar.panellist');
  const overlay = registrations.get('shell.overlay');
  assert.ok(main, '应注册原生 main 面板');
  assert.ok(entry, '应注册原生 panellist 行');
  assert.equal(registrations.has('sidebar.footer.action'), false, '新宿主不应注册 footer 降级入口');
  assert.ok(registrationOrder.indexOf('main') < registrationOrder.indexOf('sidebar.panellist'), 'main 必须先于可点击的行注册');
  assert.equal(entry.options.id, 'mcp-connector');
  assert.equal(entry.options.order, 40);
  // label 现在传函数：槽位每次投影重新读取，语言晚于 apply 就绪也能跟上。
  assert.equal(typeof entry.options.label, 'function', 'label 应为 thunk 以跟随语言变化');
  assert.equal(entry.options.label(), 'MCP连接器', '中文（默认语言）下解析结果不变');
  assert.equal(main.options.key, 'mcp-connector');
  assert.equal(main.options.store, overlay.options.store, '原生面板与设置弹框应共用市场 Store');
  assert.equal(main.options.inject().presentation, 'panel');

  const icon = entry.component({ size: 18, active: true });
  assert.equal(icon.type, 'svg');
  assert.equal(icon.props.width, 18);
  assert.equal(icon.props.height, 18);
  assert.equal(icon.props.stroke, 'currentColor');
  assert.equal(icon.props['aria-hidden'], 'true');
});

test('原生 main 直接渲染共享市场主体，不创建模态 Portal', async () => {
  let portals = 0;
  const selections = [];
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    jsxRuntime,
    reactApi: {
      useState(initial) { return [initial, () => {}]; },
      useRef(initial) { return { current: initial }; },
      useEffect() {},
    },
    reactDomApi: {
      createPortal() { portals += 1; },
    },
    windowExtras: { location: { origin: 'http://127.0.0.1:3080' } },
  });
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: 'mcp-connector' }) },
    selectPanel(id) { selections.push(id); },
  };
  const { ctx, registrations } = clientContext({ nativeSidebar: true, layout });
  plugin.apply(ctx);
  const main = registrations.get('main');
  const tree = main.component({
    ...main.options.inject(),
    useStore: (select) => select({ open: false, detailOpen: false }),
    actions: { close() {}, detailOpened() {}, detailClosed() {} },
  });

  assert.equal(portals, 0);
  assert.equal(tree.props.role, 'region');
  assert.equal(tree.props['aria-modal'], undefined);
  assert.equal(tree.props['aria-labelledby'], 'mcp-connector-native-title');
  assert.equal(tree.props.style.width, '100%');
  assert.equal(tree.props.style.height, '100%');
  const header = tree.props.children[0];
  const close = header.props.children[1];
  assert.equal(close.props['aria-label'], '返回会话');
  close.props.onClick();
  assert.deepEqual(selections, [null]);
});

test('原生入口隐藏时先退回会话并注销行，重新开启后恢复', async () => {
  const settings = mutableSettingsScope({
    status: 'ready',
    value: { entryLocation: 'both' },
    base: { entryLocation: 'both' },
    user: { entryLocation: 'both' },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  let activePanelId = 'mcp-connector';
  const selections = [];
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId }) },
    selectPanel(id) {
      selections.push(id);
      activePanelId = id;
    },
  };
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({
    nativeSidebar: true,
    layout,
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);
  assert.ok(registrations.has('sidebar.panellist'));

  settings.scope.publish({
    ...settings.scope.getSnapshot(),
    value: { entryLocation: 'settings' },
    user: { entryLocation: 'settings' },
    revision: 2,
  });
  assert.deepEqual(selections, [null], '隐藏当前面板前应退回会话');
  assert.equal(registrations.has('sidebar.panellist'), false);
  assert.ok(registrations.has('main'), 'main 页面保留，避免席位生命周期抖动');

  settings.scope.publish({
    ...settings.scope.getSnapshot(),
    value: { entryLocation: 'sidebar' },
    user: { entryLocation: 'sidebar' },
    revision: 3,
  });
  assert.ok(registrations.has('sidebar.panellist'), '重新开启后应恢复原生行');
  assert.equal(registrations.has('sidebar.footer.action'), false);
});

test('原生席位延迟到达时原子替换 footer 降级入口', async () => {
  const plugin = await loadClient();
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
    selectPanel() {},
  };
  const { ctx, registrations, slotControls } = clientContext({ layout });
  plugin.apply(ctx);
  assert.ok(registrations.has('sidebar.footer.action'), '旧宿主起始使用降级入口');

  slotControls.declare('main');
  assert.ok(registrations.has('sidebar.footer.action'), '仅 main 到达时不能提前移除可用入口');
  slotControls.declare('sidebar.panellist');
  assert.equal(registrations.has('sidebar.footer.action'), false);
  assert.ok(registrations.has('sidebar.panellist'));

  slotControls.remove('sidebar.panellist');
  assert.equal(registrations.has('sidebar.panellist'), false);
  assert.ok(registrations.has('sidebar.footer.action'), '原生席位移除后应恢复降级入口');
});

test('侧栏入口与面板标题图标同为单色线性 SVG，源码中不存在任何 emoji', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  // 字面量 emoji 与转义写法都要拦截：\u{1F9E9} 这类转义不会被字面量 grep 命中。
  assert.doesNotMatch(source, /🧩/, '不得再使用彩色 emoji 作图标');
  assert.doesNotMatch(source, /\\u\{1F[0-9A-Fa-f]{3}\}/, '不得用 \\u{...} 转义 emoji 作图标');
  assert.doesNotMatch(source, /[\u{1F000}-\u{1FAFF}]/u, '客户端源码不得直接出现 emoji 字符');

  const icon = (className, span = 900) => {
    const marker = source.indexOf(`className: "${className}"`);
    assert.ok(marker > -1, `应保留 ${className} 图标容器`);
    const block = source.slice(marker, marker + span);
    assert.match(block, /viewBox: "0 0 16 16"/, `${className} 应与宿主图标一致使用 16×16 viewBox`);
    assert.match(block, /fill: "none"/, `${className} 应为描边绘制`);
    assert.match(block, /stroke: "currentColor"/, `${className} 应继承文字颜色，随明暗主题适配`);
    assert.match(block, /strokeLinejoin: "round"|strokeLinecap: "round"/, `${className} 应使用圆角端点`);
    return block;
  };
  icon('mcpConnectorLauncherIcon');
  icon('mcpConnectorMarketIcon');

  const sidebarCss = source.split('const sidebarCss = `')[1].split('`;')[0];
  const overlayCss = source.split('const overlayCss = `')[1].split('`;')[0];
  assert.match(sidebarCss, /\.mcpConnectorLauncherIcon > svg \{[\s\S]*?width: 18px;[\s\S]*?height: 18px;/, '入口图标尺寸应由样式定义');
  assert.match(overlayCss, /\.mcpConnectorMarketIcon > svg \{[\s\S]*?width: 18px;[\s\S]*?height: 18px;/, '面板标题图标尺寸应由样式定义');
  assert.doesNotMatch(sidebarCss, /font-size: 18px/, 'emoji 字号样式应移除');
  assert.doesNotMatch(source, /style: \{ fontSize: 22 \}/, '面板标题的 emoji 字号内联样式应移除');
});

test('侧栏入口悬停不描边，键盘焦点仍可见，布局不使用负边距或文本空格对齐（#86）', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const css = source.split('const sidebarCss = `')[1].split('`;')[0];
  const rule = (selector) => css.slice(css.indexOf(selector + ' {')).split('}')[0];
  assert.match(rule('.mcpConnectorLauncher:hover'), /outline: none/);
  assert.doesNotMatch(rule('.mcpConnectorLauncher:hover'), /outline: 2px/);
  assert.match(rule('.mcpConnectorLauncher:focus-visible'), /outline: 2px solid currentColor/);
  assert.match(rule('.mcpConnectorLauncher:focus-visible'), /outline-offset: -2px/);
  assert.match(rule('.mcpConnectorLauncher'), /padding: 0 var\(--dsh-sidebar-inline-padding, 12px\)/);
  assert.match(rule('.mcpConnectorLauncher'), /gap: 8px/);
  assert.doesNotMatch(css, /calc\(100% \+|margin: 4px -2px/);
  assert.match(rule('.mcpConnectorLauncherIcon'), /flex: 0 0 20px/);
});

test('侧栏样式不改写宿主 footer 槽位或其它插件的 flex 布局（#124）', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const css = source.split('const sidebarCss = `')[1].split('`;')[0];
  const rule = (selector) => css.slice(css.indexOf(selector + ' {')).split('}')[0];
  assert.doesNotMatch(css, /\[data-slot=["']sidebar\.footer\.action["']\]/, '不得覆盖宿主 display: contents 锚点');
  assert.doesNotMatch(css, /sidebar\.footer\.action[\s\S]*?>\s*\*/, '不得重置同槽位第三方插件子项');
  const fallbackRule = rule('.mcpConnectorLauncher[data-placement="footer"]');
  assert.match(fallbackRule, /flex: 1 1 0/);
  assert.match(fallbackRule, /max-width: 100%/);
  assert.doesNotMatch(fallbackRule, /!important/);
});

// 新版契约独立建模：没有 current/recentWorkspaceId、sessions.open 或 input.shell。
async function modernPromptFixture() {
  const plugin = await loadClient();
  const fixture = clientContext();
  const { ctx, calls, registrations } = fixture;
  const workspace = {
    phase: 'ready',
    items: [
      { workspaceId: 'workspace-a', title: '项目 A', sessionIds: ['session-a', 'blank-a'] },
      { workspaceId: 'workspace-b', title: '项目 B', sessionIds: ['session-b', 'blank-b'] },
    ],
  };
  const snapshot = {
    phase: 'ready', ids: ['session-a', 'blank-a', 'session-b', 'blank-b'],
    byId: {
      'session-a': { id: 'session-a', retainedBy: { mainView: 1 }, blank: false },
      'session-b': { id: 'session-b', retainedBy: {}, blank: false },
    },
  };
  const drafts = new Map([
    ['blank-a', { text: '', attachments: [] }],
    ['blank-b', { text: '', attachments: [] }],
  ]);
  const references = [];
  let nextId = 0;
  ctx.workspaces = { list: { getSnapshot: () => workspace } };
  ctx.sessions = {
    list: { getSnapshot: () => snapshot },
    async create(options) {
      assert.deepEqual(Object.keys(options), ['workspaceId'], '不得指定需要复用的身份');
      calls.push(['create', options.workspaceId]);
      const id = `fresh-${++nextId}`;
      drafts.set(id, { text: '', attachments: [] });
      return id;
    },
    retain(id, options) {
      calls.push(['retain', id, options.source]);
      const reference = {
        binding: { sessionId: id }, released: false,
        release() {
          assert.equal(this.released, false, '每个临时引用只能释放一次');
          this.released = true;
          calls.push(['release', id]);
        },
      };
      reference.ready = Promise.resolve(reference.binding);
      references.push(reference);
      return reference;
    },
  };
  const input = {
    requestDraftInitialization(binding, options) {
      assert.ok(references.some((ref) => ref.binding === binding && !ref.released), '必须持有精确 binding');
      assert.equal(options.whenDraftExists, 'keep');
      calls.push(['initialize', binding.sessionId]);
      const draft = drafts.get(binding.sessionId);
      if (draft.text || draft.attachments.length) return 'preserved';
      draft.text = options.prompt;
      return 'applied';
    },
  };
  let navigation;
  const layout = {
    beginNavigation() {
      navigation?.abort();
      navigation = new AbortController();
      return navigation.signal;
    },
  };
  const uiWorkspace = {
    async connectWorkspace(id) {
      calls.push(['connect', id]);
      return id === 'workspace-a' ? 'blank-a' : 'blank-b';
    },
    openSession(id) {
      assert.ok(references.some((ref) => ref.binding.sessionId === id && !ref.released));
      calls.push(['openSession', id]);
      // 真实 openSession 的 selectPanel 也会使本次导航 signal 失效。
      navigation.abort();
    },
  };
  ctx.get = (service) => ({ uiWorkspace, layout, conversation: { input } })[service];
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  return { ctx, calls, workspace, snapshot, drafts, references, input, uiWorkspace, layout, ...props };
}

test('新版主视图会话决定工作区，空白草稿在导航前初始化并释放临时引用', async () => {
  const f = await modernPromptFixture();
  assert.deepEqual(f.workspaceContext(), { workspaceId: 'workspace-a', title: '项目 A' });
  assert.equal(await f.startPromptSession('示例文本'), 'blank-a');
  assert.equal(f.drafts.get('blank-a').text, '示例文本');
  assert.deepEqual(f.calls, [
    ['connect', 'workspace-a'], ['retain', 'blank-a', 'controllerOperation'],
    ['initialize', 'blank-a'], ['openSession', 'blank-a'], ['release', 'blank-a'],
  ]);
  assert.ok(f.references.every((ref) => ref.released));
});

test('新版点击时重新读取工作区，异步创建期间固定目标工作区', async () => {
  const f = await modernPromptFixture();
  f.snapshot.byId['session-a'].retainedBy = {};
  f.snapshot.byId['session-b'].retainedBy = { mainView: 1 };
  assert.equal(f.workspaceContext().workspaceId, 'workspace-b');
  f.drafts.get('blank-b').text = '保留内容';
  const connect = f.uiWorkspace.connectWorkspace;
  f.uiWorkspace.connectWorkspace = async (id) => {
    const result = await connect(id);
    f.snapshot.byId['session-a'].retainedBy = { mainView: 1 };
    f.snapshot.byId['session-b'].retainedBy = {};
    return result;
  };
  assert.equal(await f.startPromptSession('示例'), 'fresh-1');
  assert.ok(f.calls.some((call) => call[0] === 'create' && call[1] === 'workspace-b'));
  assert.equal(f.drafts.get('blank-b').text, '保留内容');
});

test('新版不覆盖已有文字或仅有附件的草稿，而是在同工作区另建会话', async (t) => {
  for (const draft of [{ text: '尚未发送的文字', attachments: [] }, { text: '', attachments: ['file-1'] }]) {
    await t.test(JSON.stringify(draft), async () => {
      const f = await modernPromptFixture();
      f.drafts.set('blank-a', structuredClone(draft));
      assert.equal(await f.startPromptSession('示例'), 'fresh-1');
      assert.deepEqual(f.drafts.get('blank-a'), draft);
      assert.equal(f.drafts.get('fresh-1').text, '示例');
      assert.deepEqual(f.calls.filter((call) => call[0] === 'openSession'), [['openSession', 'fresh-1']]);
      assert.ok(f.calls.findIndex((call) => call[0] === 'release') < f.calls.findIndex((call) => call[0] === 'create'));
      assert.ok(f.references.every((ref) => ref.released));
    });
  }
});

test('新版没有 connectWorkspace 时可用 create 新建草稿会话', async () => {
  const f = await modernPromptFixture();
  delete f.uiWorkspace.connectWorkspace;
  assert.equal(await f.startPromptSession('示例'), 'fresh-1');
  assert.deepEqual(f.calls[0], ['create', 'workspace-a']);
});

test('新版未选择、加载中或无有效归属时不猜测工作区且不创建会话', async (t) => {
  for (const state of ['no-selection', 'workspace-pending', 'session-pending', 'stale-workspace', 'no-snapshot']) {
    await t.test(state, async () => {
      const f = await modernPromptFixture();
      if (state === 'no-selection') f.snapshot.byId['session-a'].retainedBy = {};
      if (state === 'workspace-pending') f.workspace.phase = 'pending';
      if (state === 'session-pending') f.snapshot.phase = 'pending';
      if (state === 'stale-workspace') f.workspace.items = [];
      if (state === 'no-snapshot') f.ctx.workspaces.list.getSnapshot = () => undefined;
      assert.equal(f.workspaceContext(), null);
      await assert.rejects(() => f.startPromptSession('示例'), /请先选择一个工作空间/);
      assert.deepEqual(f.calls, []);
    });
  }
});

test('旧版选择字段只允许引用仍存在的工作区', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({ workspaceId: null, recentWorkspaceId: 'deleted' });
  plugin.apply(ctx);
  assert.equal(registrations.get('shell.overlay').options.inject().workspaceContext(), null);
});

test('新版缺少完整能力时在创建前报错，不回退到部分旧接口', async (t) => {
  for (const service of ['create', 'retain', 'openSession', 'input']) {
    await t.test(service, async () => {
      const f = await modernPromptFixture();
      if (service === 'create' || service === 'retain') delete f.ctx.sessions[service];
      if (service === 'openSession') delete f.uiWorkspace.openSession;
      if (service === 'input') f.ctx.get = () => undefined;
      await assert.rejects(() => f.startPromptSession('示例'), /能力|尚未就绪/);
      assert.deepEqual(f.calls, []);
    });
  }
});

test('新版各阶段失败不返回成功或创建重复会话，并释放已取得的引用', async (t) => {
  for (const stage of ['connect', 'create', 'retain', 'ready', 'blocked', 'initialize', 'open', 'fresh-conflict']) {
    await t.test(stage, async () => {
      const f = await modernPromptFixture();
      const fail = () => { throw new Error(`failure:${stage}`); };
      if (stage === 'connect') f.uiWorkspace.connectWorkspace = fail;
      if (stage === 'create') {
        f.drafts.get('blank-a').text = '保留文字';
        f.ctx.sessions.create = fail;
      }
      if (stage === 'retain') f.ctx.sessions.retain = fail;
      if (stage === 'ready') {
        const retain = f.ctx.sessions.retain;
        f.ctx.sessions.retain = (...args) => {
          const ref = retain(...args);
          ref.ready = Promise.reject(new Error('failure:ready'));
          return ref;
        };
      }
      if (stage === 'blocked') f.input.requestDraftInitialization = () => 'blocked';
      if (stage === 'initialize') f.input.requestDraftInitialization = fail;
      if (stage === 'open') f.uiWorkspace.openSession = fail;
      if (stage === 'fresh-conflict') f.input.requestDraftInitialization = () => 'preserved';
      await assert.rejects(() => f.startPromptSession('示例'), /failure:|草稿暂时无法写入/);
      assert.ok(f.references.every((ref) => ref.released));
      assert.equal(f.calls.some((call) => call[0] === 'openSession'), false);
      assert.ok(f.calls.filter((call) => call[0] === 'create').length <= 1);
      if (stage === 'blocked') assert.equal(f.drafts.get('blank-a').text, '');
    });
  }
});

test('导航取消发生在创建、引用就绪或写入后时，不抢回用户页面', async (t) => {
  for (const stage of ['connect', 'ready', 'initialize']) {
    await t.test(stage, async () => {
      const f = await modernPromptFixture();
      if (stage === 'connect') {
        let complete;
        f.uiWorkspace.connectWorkspace = () => new Promise((resolve) => { complete = resolve; });
        const pending = f.startPromptSession('示例');
        f.layout.beginNavigation();
        complete('blank-a');
        await assert.rejects(() => pending, /已取消/);
      } else {
        if (stage === 'ready') {
          const retain = f.ctx.sessions.retain;
          f.ctx.sessions.retain = (...args) => {
            const ref = retain(...args);
            ref.ready = ref.ready.then(() => { f.layout.beginNavigation(); return ref.binding; });
            return ref;
          };
        } else {
          const initialize = f.input.requestDraftInitialization;
          f.input.requestDraftInitialization = (...args) => {
            const result = initialize(...args);
            f.layout.beginNavigation();
            return result;
          };
        }
        await assert.rejects(() => f.startPromptSession('示例'), /已取消/);
      }
      assert.equal(f.calls.some((call) => call[0] === 'openSession'), false);
      if (stage !== 'initialize') assert.equal(f.drafts.get('blank-a').text, '');
      assert.ok(f.references.every((ref) => ref.released));
    });
  }
});

async function hostPromptBridge(launch) {
  const effects = [];
  const listeners = new Map();
  const replies = [];
  const closes = [];
  const origin = 'http://127.0.0.1:3080';
  const frame = { postMessage: (data, target) => replies.push({ data, target }) };
  const element = (type, props) => {
    if (type === 'iframe') props.ref.current = { contentWindow: frame };
    return { type, props };
  };
  const plugin = await loadClient({
    jsxRuntime: { jsx: element, jsxs: element },
    reactApi: {
      useState: (initial) => [initial, () => {}],
      useRef: initial => ({ current: initial }),
      useEffect: (start) => effects.push(start),
    },
    windowExtras: {
      location: { origin },
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name) => listeners.delete(name),
      requestAnimationFrame: (fn) => fn(),
    },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  registrations.get('shell.overlay').component({
    wide: true, useStore: (select) => select({ open: true, detailOpen: true }),
    actions: { close: () => closes.push('close'), detailOpened() {}, detailClosed() {} },
    startPromptSession: launch,
    workspaceContext: () => null, workspaceOptions: () => [],
  });
  // Run the bridge effect, not the preceding locale-send effect.
  const disposers = [];
  for (const effect of effects) {
    disposers.push(effect());
    if (listeners.has('message')) break;
  }
  replies.length = 0;
  const dispose = () => disposers.reverse().forEach(fn => fn?.());
  const dispatch = (data, extras = {}) => listeners.get('message')({ origin, source: frame, data, ...extras });
  return { dispatch, replies, closes, dispose, origin };
}

test('Host 仅接收同源指定 iframe 请求，草稿跳转完成后才回执并关闭', async () => {
  const launched = [];
  let complete;
  const bridge = await hostPromptBridge((prompt) => {
    launched.push(prompt);
    return new Promise((resolve) => { complete = resolve; });
  });
  const request = { type: 'mcp-connector:start-session', requestId: 'request-1', prompt: '示例' };
  bridge.dispatch(request, { origin: 'https://other.example' });
  bridge.dispatch(request, { source: {} });
  await new Promise(setImmediate);
  assert.deepEqual(launched, []);
  bridge.dispatch(request);
  await new Promise(setImmediate);
  assert.deepEqual(launched, ['示例']);
  assert.deepEqual(bridge.replies, []);
  assert.deepEqual(bridge.closes, []);
  complete('new-session');
  await new Promise(setImmediate);
  assert.deepEqual(bridge.replies, [{
    data: { type: 'mcp-connector:start-session-result', requestId: 'request-1', ok: true, message: '已带入新会话' },
    target: bridge.origin,
  }]);
  assert.deepEqual(bridge.closes, ['close']);
  bridge.dispose();
});

test('Host 同步抛错或异步失败时均返回失败并保留详情页', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const launch of [() => { throw new Error('draft failed'); }, async () => { throw new Error('draft failed'); }]) {
    const bridge = await hostPromptBridge(launch);
    bridge.dispatch({ type: 'mcp-connector:start-session', requestId: 'failed', prompt: '示例' });
    await new Promise(setImmediate);
    assert.equal(bridge.replies[0].data.ok, false);
    assert.equal(bridge.replies[0].data.requestId, 'failed');
    assert.equal(bridge.replies[0].data.message, 'draft failed');
    assert.deepEqual(bridge.closes, []);
    bridge.dispose();
  }
});

test('旧版示例 Prompt 写入独立新会话草稿后再导航', async () => {
  const plugin = await loadClient();
  const { ctx, registrations, calls } = clientContext();
  plugin.apply(ctx);
  const overlay = registrations.get('shell.overlay');
  assert.ok(overlay, '应注册连接器弹框');
  const props = overlay.options.inject();
  await props.startPromptSession('查询企查查的对外投资布局');
  assert.deepEqual(calls, [
    ['create', { workspaceId: 'workspace-1' }],
    ['setDraft', '查询企查查的对外投资布局'],
    ['open', 'session-new'],
  ]);
});

test('旧输入机即使提供 uiWorkspace 也不复用可能已有草稿的会话', async () => {
  const plugin = await loadClient();
  const { ctx, registrations, calls } = clientContext({ workspaceNavigation: 'ui' });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  await props.startPromptSession('查询 SHOPLINE 商品创建接口');
  assert.deepEqual(calls, [
    ['create', { workspaceId: 'workspace-1' }],
    ['setDraft', '查询 SHOPLINE 商品创建接口'],
    ['open', 'session-new'],
  ]);
});

test('工作区导航桥均不可用时使用 sessions.create 安全降级', async () => {
  const plugin = await loadClient();
  const { ctx, registrations, calls } = clientContext({ workspaceNavigation: 'sessions' });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  await props.startPromptSession('查询 SHOPLINE GraphQL Schema');
  assert.deepEqual(calls, [
    ['create', { workspaceId: 'workspace-1' }],
    ['setDraft', '查询 SHOPLINE GraphQL Schema'],
    ['open', 'session-new'],
  ]);
});

test('所有会话创建能力均不可用时返回可操作错误', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({ workspaceNavigation: 'none' });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  await assert.rejects(
    () => props.startPromptSession('示例'),
    /没有可用的工作区会话创建能力/,
  );
});

test('市场 iframe 可读取当前 Workspace 作为项目连接作用域', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({ workspaceId: 'workspace-scope' });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  assert.deepEqual(props.workspaceContext(), {
    workspaceId: 'workspace-scope',
    title: 'workspace-scope',
  });
  assert.deepEqual(props.workspaceOptions(), [{
    workspaceId: 'workspace-scope',
    title: 'workspace-scope',
  }]);
});

test('没有当前会话时仍向市场提供全部 Workspace 供用户显式选择', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({
    workspaceId: null,
    recentWorkspaceId: undefined,
    workspaceItems: [
      { workspaceId: 'workspace-a', title: '项目 A', sessionIds: [] },
      { workspaceId: 'workspace-b', title: '项目 B', sessionIds: [] },
    ],
  });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  assert.equal(props.workspaceContext(), null);
  assert.deepEqual(props.workspaceOptions(), [
    { workspaceId: 'workspace-a', title: '项目 A' },
    { workspaceId: 'workspace-b', title: '项目 B' },
  ]);
});

test('没有工作空间时给出明确错误，不静默失败', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext({ workspaceId: null });
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  await assert.rejects(() => props.startPromptSession('示例'), /请先选择一个工作空间/);
});

test('市场弹框具备主题与键盘可访问性样式', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(source, /\.mcpConnectorMarketPanel\s*\{\s*background: light-dark\(/);
  assert.match(source, /aria-modal/);
  assert.match(source, /event\.key !== "Escape"/);
  assert.match(source, /mcpConnectorMarketClose:focus-visible/);
  assert.match(source, /const opener = document\.activeElement/);
  assert.match(source, /opener\?\.focus\?\.\(\)/);
  assert.match(source, /event\.stopPropagation\(\)/);
  assert.match(source, /addEventListener\("keydown", onKeyDown, true\)/);
});

test('从设置快捷打开时弹框 Portal 到 body 并高于 DSH 设置层', async () => {
  const body = {};
  let portal;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    clientDocument: {
      body,
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    jsxRuntime,
    reactApi: {
      useState(initial) { return [initial, () => {}]; },
      useRef(initial) { return { current: initial }; },
      useEffect() {},
    },
    reactDomApi: {
      createPortal(node, target) {
        portal = { node, target };
        return portal;
      },
    },
    windowExtras: { location: { origin: 'http://127.0.0.1:3080' } },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const component = registrations.get('shell.overlay').component;
  const rendered = component({
    wide: true,
    useStore: (select) => select({ open: true, detailOpen: false }),
    actions: { close() {}, detailOpened() {}, detailClosed() {} },
    startPromptSession() {},
  });

  assert.equal(rendered, portal);
  assert.equal(portal.target, body, '必须逃出 shell.overlay 的 z-index:20 堆叠上下文');
  assert.ok(portal.node.props.style.zIndex > 1000, '必须高于 DSH Settings 的 z-index:1000');
  const iframe = portal.node.props.children.props.children.find(child => child?.type === 'iframe');
  assert.equal(iframe.props.style.colorScheme, 'inherit');
});

test('版本检查支持强制刷新且不会被旧缓存隐藏 Provider 更新', async () => {
  for (const failed of [false, true]) {
    const ui = await upgradeHarness({
      desktopBridge: true,
      providerUpdate: { name: 'dsh-mcp-connector', installedVersion: '0.2.54', latestVersion: '0.2.56', updateAvailable: true },
      readVersion: detail => Response.json({ ok: true, detail: {
        ...detail, installedVersion: '0.2.54', latestVersion: '0.2.54', updateAvailable: false,
        checkedAt: '2026-09-22T00:00:00Z', sources: { npm: { ok: !failed } },
      } }),
    });
    assert.ok(ui.button('一键更新到 v0.2.56'));
    const button = ui.button('检查更新');
    assert.equal(button.props.disabled, false);
    assert.match(button.props.title, /上次检查/);
    button.props.onClick();
    await ui.settle();
    assert.deepEqual(ui.requests.filter(r => r.url === '/mcp-connector/api').map(r => r.force), [true, true]);
    const providerLookups = ui.requests.filter(r => r.url.startsWith('/provider/updates?'));
    assert.equal(providerLookups.length, 2);
    assert.ok(providerLookups.every(r => new URL(r.url, 'http://localhost').searchParams.get('force') === '1'));
    assert.equal(ui.nodes().some(node => node.props?.children === '暂时无法确认 npm 最新版本，请重试'), failed);
  }
});

test('市场标题展示安装版本，并通过 Provider 适配层一键更新', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(source, /method: "versionStatus"/);
  assert.match(source, /VERSION_CHECK_INTERVAL_MS = 6 \* 60 \* 60 \* 1e3/);
  assert.match(source, /VERSION_CHECK_RETRY_MS = 5 \* 60 \* 1e3/);
  assert.match(source, /Date\.parse\(status\.nextCheckAt/);
  assert.match(source, /mcpConnectorVersion/);
	assert.match(source, /UPDATE_PROVIDER_ADAPTERS = Object\.freeze/);
	assert.match(source, /createHttpUpdateProviderAdapter/);
	assert.match(source, /discoverUpdateProvider/);
	assert.match(source, /sameOriginProviderEndpoint/);
	assert.match(source, /url\.origin !== window\.location\.origin/);
	assert.match(source, /schema: "dsh-market\/update-api\/v1"/);
	assert.match(source, /capabilitiesUrl: "\/dsh-market\/api\/v1\/capabilities"/);
	assert.match(source, /provider\.start\(capabilities, PLUGIN_PACKAGE_NAME/);
	assert.match(source, /provider\.operation\(capabilities, operationId\)/);
	assert.match(source, /provider\.rollback\(capabilities, updateOperation\.operationId\)/);
	assert.match(source, /completedUpdateIntegrityFailure\(operation, expectedUpdateVersion\)/);
	assert.match(source, /provider\.rollback\(capabilities, operationId\)/);
	assert.match(source, /DOWNGRADE_DETECTED/);
	assert.match(source, /RESOLVED_VERSION_MISMATCH/);
	assert.match(source, /provider\.restart\(capabilities\)/);
  assert.match(source, /一键更新到 v/);
  assert.match(source, /正在更新/);
  assert.match(source, /failure\?\.retryable/);
	assert.match(source, /capabilities\?\.restart\?\.supported === true/);
  assert.match(source, /请重启 DSH Desktop/);
  assert.match(source, /window\.location\.reload\(\)/);
	assert.doesNotMatch(source, /"\/dsh-market\/update"/, '不得调用 Market 未版本化的私有更新接口');
	assert.doesNotMatch(source, /const MARKET_(?:UPDATES|OPERATIONS|ROLLBACK|RESTART)_URL/, 'UI 不应硬编码 Provider 操作端点');
  assert.match(source, /新版本处于发布安全等待期（约 24 小时）/);
  assert.match(source, /立即更新（跳过等待）/);
  assert.match(source, /manualUpgradeCommand/);
  assert.match(source, /--config\.minimumReleaseAge=0/);
  assert.match(source, /复制升级命令/);
  assert.match(source, /\[data-slot="sidebar\.settings"\]/);
  assert.match(source, /\^\(\\u63d2\\u4ef6\\u5e02\\u573a\|Plugin Market\|Plugin Marketplace\)\$/);
  assert.match(source, /window\.open\(NPM_PACKAGE_URL, "_blank", "noopener,noreferrer"\)/);
  assert.doesNotMatch(source, /registry\.npmjs\.org/, '客户端不应跨域请求版本源');
});

test('DSH Desktop 设置中没有插件市场时回退到 npm 更新说明', async () => {
  let settingsClicks = 0;
  const opened = [];
  const settingsTrigger = { click() { settingsClicks += 1; } };
  const plugin = await loadClient({
    clientDocument: {
      querySelector(selector) {
        if (selector !== '[data-slot="sidebar.settings"]') return null;
        return { querySelector: () => settingsTrigger };
      },
      querySelectorAll: () => [],
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    windowExtras: {
      setTimeout(callback) { callback(); return 1; },
      requestAnimationFrame(callback) { callback(); return 1; },
      open(...args) { opened.push(args); },
    },
    sourceTransform(source) {
      return source.replace(
        '\t\texports.apply = apply;',
        '\t\texports.__testOpenDshPluginMarket = openDshPluginMarket;\n\t\texports.apply = apply;',
      );
    },
  });
  let closes = 0;
  plugin.__testOpenDshPluginMarket({ close() { closes += 1; } });
  assert.equal(closes, 1);
  assert.equal(settingsClicks, 1);
  assert.deepEqual(opened, [[
    'https://www.npmjs.com/package/dsh-mcp-connector', '_blank', 'noopener,noreferrer',
  ]]);
});

test('客户端独立拒绝 Provider 降级、错误目标和无效成功结果', async () => {
  const plugin = await loadClient({
    sourceTransform(source) {
      return source.replace(
        '\t\texports.apply = apply;',
        '\t\texports.__testCompletedUpdateIntegrityFailure = completedUpdateIntegrityFailure;\n\t\texports.apply = apply;',
      );
    },
  });
  const verify = plugin.__testCompletedUpdateIntegrityFailure;
  assert.equal(typeof verify, 'function');
  assert.equal(verify({ state: 'running' }, '0.2.25'), null);
  assert.equal(verify({
    state: 'succeeded', beforeVersion: '0.2.24', installedVersion: '0.2.25',
  }, '0.2.25'), null);
  assert.deepEqual(verify({
    state: 'succeeded', beforeVersion: '0.2.24', installedVersion: '0.2.23',
  }, '0.2.25'), {
    code: 'DOWNGRADE_DETECTED',
    message: '更新服务将插件从 v0.2.24 降级到 v0.2.23',
    retryable: false,
  });
  assert.deepEqual(verify({
    state: 'succeeded', beforeVersion: '0.2.24', installedVersion: '0.2.26',
  }, '0.2.25'), {
    code: 'RESOLVED_VERSION_MISMATCH',
    message: '预期安装 v0.2.25，更新服务实际安装了 v0.2.26',
    retryable: true,
  });
  assert.equal(verify({
    state: 'succeeded', beforeVersion: '1.0.0-beta.2', installedVersion: '1.0.0-beta.1',
  }, '1.0.0-beta.3').code, 'DOWNGRADE_DETECTED');
  assert.equal(verify({ state: 'succeeded', beforeVersion: '0.2.24' }, '0.2.25').code, 'INVALID_UPDATE_RESULT');
});

test('更新失败文案区分发布安全等待和镜像同步', async () => {
  const plugin = await loadClient({
    sourceTransform(source) {
      return source.replace(
        '\t\texports.apply = apply;',
        '\t\texports.__testUpdateFailureLabel = updateFailureLabel;\n\t\texports.apply = apply;',
      );
    },
  });
  const label = plugin.__testUpdateFailureLabel;
  assert.equal(label({ code: 'RELEASE_TOO_FRESH' }), '新版本处于发布安全等待期（约 24 小时）');
  assert.equal(label({ code: 'MIRROR_SYNC_PENDING' }), '镜像尚未同步完整安装包');
  assert.equal(label({ code: 'UNKNOWN', message: '镜像返回的安装包尚不可用' }), '镜像返回的安装包尚不可用');
});

test('磁盘版本高于运行版本时识别为等待重启，不重复提示安装', async () => {
  const plugin = await loadClient({
    sourceTransform(source) {
      return source.replace(
        '\t\texports.apply = apply;',
        '\t\texports.__testPendingActivationVersion = pendingActivationVersion;\n\t\texports.apply = apply;',
      );
    },
  });
  const pending = plugin.__testPendingActivationVersion;
  assert.equal(pending(
    { installedVersion: '0.2.30', latestVersion: '0.2.31', updateAvailable: true },
    { installedVersion: '0.2.31', latestVersion: '0.2.31', updateAvailable: false },
  ), '0.2.31');
  assert.equal(pending(
    { installedVersion: '0.2.31' },
    { installedVersion: '0.2.31', latestVersion: '0.2.31', updateAvailable: false },
  ), null);
  assert.equal(pending(
    { installedVersion: '0.2.30' },
    { installedVersion: '0.2.31', latestVersion: '0.2.32', updateAvailable: true },
  ), null, '仍有更高版本时应继续展示一键更新');
  assert.equal(pending(
    { installedVersion: 'invalid' },
    { installedVersion: '0.2.31', updateAvailable: false },
  ), null);

  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(source, /t\(\"v\{version\} 已安装，重启后生效\", \{ version: activationPendingVersion \}\)/);
  assert.match(source, /pendingActivationVersion\(versionStatus, providerUpdateCheck\)/);
});

test('已安装的新版本在旧进程中渲染重启提示而非升级命令', async () => {
  const state = [
    { installedVersion: '0.2.30', latestVersion: '0.2.31', updateAvailable: true },
    'ready',
    {
      provider: { id: 'market-v1', label: 'DSH 插件市场' },
      capabilities: {
        runtime: 'web',
        restart: { supported: false, managedBy: 'operator' },
      },
    },
    { installedVersion: '0.2.31', latestVersion: '0.2.31', updateAvailable: false },
    null,
    null,
    null,
    false,
    false,
    false,
    false,
  ];
  let stateCursor = 0;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    jsxRuntime,
    windowExtras: { location: { origin: 'http://127.0.0.1:3080' } },
    reactApi: {
      useState(initial) {
        const index = stateCursor++;
        return [index in state ? state[index] : initial, () => {}];
      },
      useRef(initial) { return { current: initial }; },
      useEffect() {},
    },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const component = registrations.get('shell.overlay').component;
  const tree = component({
    wide: true,
    useStore: (select) => select({ open: true, detailOpen: false }),
    actions: { close() {}, detailOpened() {}, detailClosed() {} },
    startPromptSession() {},
  });
  const descendants = [];
  const visit = (node) => {
    if (node == null || node === false || typeof node !== 'object') return;
    descendants.push(node);
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) visit(child);
  };
  visit(tree);
  assert.ok(descendants.some((node) => node.props?.children === 'v0.2.31 已安装，重启后生效'));
  assert.ok(descendants.some((node) => node.props?.children === '请重启 DSH'));
  assert.equal(descendants.some((node) => node.type === 'code'), false);
  assert.equal(descendants.some((node) => node.props?.children === '复制升级命令'), false);
});

test('能力探测通过后渲染一键更新，并使用 Provider 广告的同源端点', async () => {
  const requests = [];
  const effects = [];
  const state = [];
  let stateCursor = 0;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const reactApi = {
    useState(initial) {
      const index = stateCursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => {
        state[index] = typeof value === 'function' ? value(state[index]) : value;
      }];
    },
    useRef(initial) { return { current: initial }; },
    useEffect(start) { effects.push(start); },
  };
  const fetch = async (url, options = {}) => {
    requests.push([String(url), options.method ?? 'GET', options.body]);
    if (url === '/mcp-connector/api') {
      return new Response(JSON.stringify({
        ok: true,
        detail: {
          installedVersion: '0.2.24',
          latestVersion: '0.2.25',
          updateAvailable: true,
          checking: false,
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        },
      }), { status: 200 });
    }
	if (url === '/dsh-market/api/v1/capabilities') {
		return new Response(JSON.stringify({
			schema: 'dsh-market/update-api/v1',
			apiVersion: 1,
			runtime: 'web',
			features: { update: true, progress: true, rollback: true, restart: true },
			restart: { supported: true, managedBy: 'market' },
			endpoints: {
				updates: '/test-update-provider/v1/updates',
				operations: '/test-update-provider/v1/operations',
				rollback: '/test-update-provider/v1/rollback',
				restart: '/test-update-provider/v1/restart',
			},
		}), { status: 200 });
	}
	if (String(url).startsWith('/test-update-provider/v1/updates?')) {
      return new Response(JSON.stringify({
        schema: 'dsh-market/update-api/v1',
        package: {
          name: 'dsh-mcp-connector',
          installedVersion: '0.2.24',
          latestVersion: '0.2.25',
          updateAvailable: true,
        },
      }), { status: 200 });
    }
	if (url === '/test-update-provider/v1/updates' && options.method === 'POST') {
      return new Response(JSON.stringify({
        schema: 'dsh-market/update-api/v1',
        operation: {
          operationId: 'boot-update-1',
          state: 'running',
          progress: { percent: 25 },
          outcome: { rollback: { available: false, state: 'unavailable' } },
        },
      }), { status: 202 });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const plugin = await loadClient({
    jsxRuntime,
    reactApi,
    windowExtras: {
      fetch,
      location: { origin: 'http://127.0.0.1:3080', reload() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      requestAnimationFrame(callback) { callback(); },
      open() {},
    },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const component = registrations.get('shell.overlay').component;
  const props = {
    wide: true,
    useStore: (select) => select({ open: true, detailOpen: false }),
    actions: { close() {}, detailOpened() {}, detailClosed() {} },
    startPromptSession() {},
  };
  const render = () => {
    stateCursor = 0;
    return component(props);
  };
  const descendants = (root) => {
    const result = [];
    const visit = (node) => {
      if (node == null || node === false || typeof node !== 'object') return;
      result.push(node);
      const children = node.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) visit(child);
    };
    visit(root);
    return result;
  };

  render();
  for (const start of effects.splice(0)) start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  effects.length = 0;
  let tree = render();
  const update = descendants(tree).find((node) => node.type === 'button'
    && node.props?.children === '更新到 v0.2.25');
  assert.ok(update, '探测到 v1 后应在当前页面提供一键更新');
  update.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));

  effects.length = 0;
  tree = render();
  assert.ok(descendants(tree).some((node) => node.props?.children === '正在更新 25%'));
	const mutation = requests.find(([url, method]) => url === '/test-update-provider/v1/updates' && method === 'POST');
  assert.ok(mutation, '点击后应调用 Provider 广告的更新入口');
  assert.deepEqual(JSON.parse(mutation[2]), { packageName: 'dsh-mcp-connector' });
});

test('Provider 广告跨源端点时拒绝一键更新并安全降级', async () => {
  const requests = [];
  const copied = [];
  const effects = [];
  const state = [];
  let stateCursor = 0;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const reactApi = {
    useState(initial) {
      const index = stateCursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => {
        state[index] = typeof value === 'function' ? value(state[index]) : value;
      }];
    },
    useRef(initial) { return { current: initial }; },
    useEffect(start) { effects.push(start); },
  };
  const fetch = async (url) => {
    requests.push(String(url));
    if (url === '/mcp-connector/api') {
      return new Response(JSON.stringify({
        ok: true,
        detail: {
          profileName: 'web',
          installedVersion: '0.2.24',
          latestVersion: '0.2.25',
          updateAvailable: true,
          checking: false,
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        },
      }), { status: 200 });
    }
    if (url === '/dsh-market/api/v1/capabilities') {
      return new Response(JSON.stringify({
        schema: 'dsh-market/update-api/v1',
        apiVersion: 1,
        features: { update: true },
        restart: { supported: false, managedBy: 'operator' },
        endpoints: {
          updates: 'https://evil.example/updates',
          operations: '/safe-looking/operations',
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const plugin = await loadClient({
    jsxRuntime,
    reactApi,
    windowExtras: {
      fetch,
      location: { origin: 'http://127.0.0.1:3080', reload() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      requestAnimationFrame(callback) { callback(); },
      open() {},
      navigator: { clipboard: { async writeText(value) { copied.push(value); } } },
    },
  });
  const { ctx, registrations } = clientContext();
  plugin.apply(ctx);
  const component = registrations.get('shell.overlay').component;
  const props = {
    wide: true,
    useStore: (select) => select({ open: true, detailOpen: false }),
    actions: { close() {}, detailOpened() {}, detailClosed() {} },
    startPromptSession() {},
  };
  const render = () => {
    stateCursor = 0;
    return component(props);
  };
  const descendants = (root) => {
    const result = [];
    const visit = (node) => {
      if (node == null || node === false || typeof node !== 'object') return;
      result.push(node);
      const children = node.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) visit(child);
    };
    visit(root);
    return result;
  };

  render();
  for (const start of effects.splice(0)) start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  effects.length = 0;
  let tree = render();
  const command = 'dsh plugin --profile web add --config.minimumReleaseAge=0 dsh-mcp-connector@0.2.25';
  assert.equal(descendants(tree).some(node => node.type === 'code'), false);
  assert.ok(descendants(tree).some(node => node.type === 'button' && node.props?.children === '重试'));
  descendants(tree).find(node => node.props?.children === '手动升级方式').props.onClick();
  tree = render();
  assert.ok(descendants(tree).some((node) => node.type === 'code'
    && node.props?.children === command));
  const copyButton = descendants(tree).find((node) => node.type === 'button'
    && node.props?.children === '复制升级命令');
  assert.ok(copyButton, '无可信 Provider 时应提供升级命令复制按钮');
  copyButton.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(copied, [command]);

  effects.length = 0;
  tree = render();
  assert.ok(descendants(tree).some((node) => node.type === 'button'
    && node.props?.children === '已复制'));
  assert.equal(requests.some((url) => url.startsWith('https://evil.example/')), false);
});

async function upgradeHarness({
  profileName, profileInfo, latestVersion = '0.2.25', locale = 'zh-CN', localeService, writeText,
  desktopPlatform, desktopBridge = desktopPlatform !== undefined, pluginNavigation, providerUpdate, readProviderUpdate, readCapabilities, nativeSidebar = false, readVersion,
  sessionStorage, reload, providerResponse,
} = {}) {
  const hooks = [], effects = [], opened = [], copied = [];
  const messages = [], messageListeners = new Map();
  const frameWindow = { postMessage: (data, origin) => messages.push({ data, origin }) };
  const requests = [], closed = [], timers = new Map();
  let nextTimer = 0;
  const delays = new Map();
  let cursor = 0, dirty = true, tree, modalOpen = true;
  let detail = {
    profileName, profileInfo, installedVersion: '0.2.24', latestVersion, updateAvailable: true,
    checking: false, sources: { npm: { ok: true } }, nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const plugin = await loadClient({
    clientDocument: {
      documentElement: { dataset: { platform: desktopPlatform } },
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    jsxRuntime: { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    reactApi: {
      useState(initial) {
        const index = cursor++;
        if (!(index in hooks)) hooks[index] = initial;
        return [hooks[index], (value) => {
          const next = typeof value === 'function' ? value(hooks[index]) : value;
          if (!Object.is(next, hooks[index])) { hooks[index] = next; dirty = true; }
        }];
      },
      useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
      useSyncExternalStore(subscribe, getSnapshot) {
        const index = cursor++;
        if (!hooks[index]) hooks[index] = { cleanup: subscribe(() => { dirty = true; }) };
        return getSnapshot();
      },
      useEffect(start, deps) {
        const index = cursor++, previous = hooks[index];
        if (previous && deps?.every((value, i) => Object.is(value, previous.deps?.[i]))) return;
        const hook = hooks[index] = { deps };
        effects.push(() => { previous?.cleanup?.(); hook.cleanup = start(); });
      },
    },
    windowExtras: {
      fetch: async (url, options = {}) => {
        const request = { url, method: options.method ?? 'GET' };
        requests.push(request);
        if (providerResponse) {
          const response = await providerResponse(url, options);
          if (response) return response;
        }
        if (url === '/mcp-connector/api') {
          request.force = JSON.parse(options.body).params.force;
          return readVersion ? readVersion(detail) : Response.json({ ok: true, detail });
        }
        if (readCapabilities && url === '/dsh-market/api/v1/capabilities') return readCapabilities();
        if (providerUpdate && url === '/dsh-market/api/v1/capabilities') return Response.json({
          schema: 'dsh-market/update-api/v1', apiVersion: 1, runtime: desktopBridge ? 'desktop' : 'web',
          features: { update: true }, restart: { supported: false },
          endpoints: { updates: '/provider/updates', operations: '/provider/operations' },
        });
        if (providerUpdate && String(url).startsWith('/provider/updates?')) {
          return Response.json({ schema: 'dsh-market/update-api/v1', package: readProviderUpdate ? await readProviderUpdate() : providerUpdate });
        }
        if (providerUpdate && url === '/provider/updates' && options.method === 'POST') {
          return Response.json({ schema: 'dsh-market/update-api/v1', operation: { operationId: 'update-1', state: 'queued' } });
        }
        return new Response('', { status: 404 });
      },
      ...(desktopBridge ? { dshDesktop: { protocolVersion: 1 } } : {}),
      sessionStorage, location: { origin: 'http://127.0.0.1:3080', reload },
      addEventListener(name, listener) { messageListeners.set(name, listener); },
      removeEventListener(name) { messageListeners.delete(name); },
      setTimeout(fn, delay) { timers.set(++nextTimer, fn); delays.set(nextTimer, delay); return nextTimer; }, clearTimeout(id) { timers.delete(id); },
      open(...args) { opened.push(args); },
      navigator: { clipboard: { async writeText(value) { copied.push(value); await writeText?.(value); } } },
    },
  });
  const { ctx, registrations } = clientContext({
    locale, localeService, pluginNavigation, nativeSidebar, layout: { selectPanel: (id) => closed.push(['selectPanel', id]) },
  });
  plugin.apply(ctx);
  const entry = registrations.get(nativeSidebar ? 'main' : 'shell.overlay');
  const props = {
    wide: true, useStore: (select) => select({ open: modalOpen, detailOpen: false }),
    actions: { close() { closed.push(['close']); modalOpen = false; dirty = true; }, detailOpened() {}, detailClosed() {} },
    ...entry.options.inject(),
  };
  const nodes = () => {
    const result = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      result.push(node);
      const children = node.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) visit(child);
    };
    visit(tree);
    return result;
  };
  async function settle() {
    for (let i = 0; i < 20; i += 1) {
      if (dirty) {
        dirty = false; cursor = 0;
        tree = entry.component(props);
        const frame = nodes().find(node => node.type === 'iframe');
        if (frame) frame.props.ref.current = { contentWindow: frameWindow };
      }
      for (const effect of effects.splice(0)) effect();
      await new Promise((resolve) => setImmediate(resolve));
      if (!dirty && effects.length === 0) return;
    }
    throw new Error('upgrade UI did not settle');
  }
  const button = (text) => nodes().find((node) => node.type === 'button' && node.props?.children === text);
  await settle();
  return {
    nodes, button, opened, copied, requests, closed, settle, messages,
    requestLocale(extras = {}) {
      messageListeners.get('message')({ source: frameWindow, origin: 'http://127.0.0.1:3080',
        data: { type: 'mcp-connector:host-locale-request' }, ...extras });
    },
    async fireTimer(delay) {
      const entry = [...timers].find(([id]) => delays.get(id) === delay);
      assert.ok(entry, `No pending timer for ${delay} ms`);
      timers.delete(entry[0]);
      await entry[1]();
      await settle();
    },
    async remountSidebar() {
      assert.ok(nativeSidebar);
      for (const hook of hooks) hook?.cleanup?.();
      hooks.length = 0;
      Object.assign(props, entry.options.inject());
      dirty = false;
      cursor = 0;
      tree = entry.component(props);
      const firstRender = nodes();
      await settle();
      return firstRender;
    },
    async selectProfile(value) {
      nodes().find((node) => node.type === 'select').props.onChange({ target: { value } });
      await settle();
    },
    async setOpen(value) {
      modalOpen = value;
      dirty = true;
      await settle();
    },
    async refresh(patch) {
      detail = { ...detail, ...patch };
      const [id, poll] = timers.entries().next().value;
      timers.delete(id);
      poll();
      await settle();
    },
  };
}

async function verifyOpenAndRetry(options) {
  for (const failure of ['npm', 'transport']) {
    let responseCount = 0, finishFirstCheck;
    const ui = await upgradeHarness({
      ...options, profileName: 'custom',
      readVersion(detail) {
        if (++responseCount === 1) return new Promise(resolve => { finishFirstCheck = resolve; });
        return Response.json({ ok: true, detail });
      },
    });
    assert.ok(ui.nodes().some(node => node.props?.children === '正在检查更新…'));
    const requests = () => ui.requests.filter(request => request.url === '/mcp-connector/api');
    assert.deepEqual(requests().map(request => request.force), [true]);
    finishFirstCheck(failure === 'transport' ? new Response('', { status: 503 }) : Response.json({
      ok: true, detail: { installedVersion: '0.2.24', checking: false, updateAvailable: false, sources: { npm: { ok: false } } },
    }));
    await ui.settle();
    assert.ok(ui.nodes().some(node => node.props?.children === '暂时无法确认 MCP 连接器是否有新版本。'));
    ui.button('重新检查').props.onClick();
    await ui.settle();
    assert.deepEqual(requests().map(request => request.force), [true, true]);
    assert.equal(ui.button('重新检查'), undefined);
    assert.ok(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.25'));
  }
}

test('Desktop opens with an automatic version check and recovers from either first-check failure', async () => {
  for (const desktopPlatform of ['win32', 'darwin']) await verifyOpenAndRetry({ desktopPlatform });
});

const desktopUpdateHint = '进入插件页后，点右上角的『更新到…』。如果暂时没看到，请稍候。';

test('Desktop sidebar keeps a usable update link while rechecking and follows the new npm result', async () => {
  for (const desktopPlatform of ['win32', 'darwin']) {
    let respond;
    const opened = [];
    const ui = await upgradeHarness({
      desktopPlatform, nativeSidebar: true,
      pluginNavigation: { openBundle(name) { opened.push(name); } },
      readVersion: detail => new Promise(resolve => {
        respond = patch => resolve(Response.json({ ok: true, detail: { ...detail, ...patch } }));
      }),
    });
    const hasText = text => ui.nodes().some(node => node.props?.children === text);
    const button = () => ui.button('去插件页更新');
    assert.ok(hasText('正在检查更新…'));
    assert.equal(hasText(desktopUpdateHint), false);
    respond({});
    await ui.settle();
    for (const target of ['0.2.25', '0.2.26']) {
      await ui.remountSidebar();
      assert.ok(hasText('v0.2.24 → v0.2.25'));
      assert.ok(button() && !button().props.disabled);
      assert.ok(hasText(desktopUpdateHint));
      assert.equal(hasText('正在检查更新…'), false);
      await button().props.onClick();
      respond({ latestVersion: target });
      await ui.settle();
      assert.ok(hasText('v0.2.24 → v' + target));
    }
    assert.deepEqual(opened, ['dsh-mcp-connector', 'dsh-mcp-connector']);
    await ui.remountSidebar();
    assert.ok(hasText('v0.2.24 → v0.2.26'));
    respond({ latestVersion: null, sources: { npm: { ok: false } }, updateAvailable: false });
    await ui.settle();
    assert.ok(hasText('重新检查失败，显示上次发现的版本。'));
    assert.ok(button());
    ui.button('重新检查').props.onClick();
    await ui.settle();
    respond({ latestVersion: '0.2.24', updateAvailable: false });
    await ui.settle();
    assert.equal(button(), undefined);
    assert.equal(hasText(desktopUpdateHint), false);
    await ui.remountSidebar();
    assert.equal(button(), undefined);
    assert.equal(hasText('正在检查更新…'), false);
  }
});

test('Desktop shows a provider-only offer during npm lookup and keeps it on remount until withdrawn', async () => {
  const offer = { installedVersion: '0.2.24', latestVersion: '0.2.26', updateAvailable: true };
  let finishNpm, finishProvider, checks = 0;
  const ui = await upgradeHarness({
    desktopPlatform: 'win32', nativeSidebar: true, pluginNavigation: { openBundle() {} },
    providerUpdate: offer,
    readVersion: detail => new Promise(resolve => {
      finishNpm = () => resolve(Response.json({ ok: true, detail: { ...detail, updateAvailable: false, latestVersion: '0.2.24' } }));
    }),
    readProviderUpdate: () => ++checks === 1 ? offer : new Promise(resolve => { finishProvider = resolve; }),
  });
  const showsNavigationOnly = () => {
    assert.ok(ui.button('去插件页更新') && !ui.button('去插件页更新').props.disabled);
    assert.ok(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.26'));
    assert.equal(ui.nodes().some(node => node.props?.children === '正在检查更新…'), false);
  };
  showsNavigationOnly();
  finishNpm();
  await ui.settle();
  await ui.remountSidebar();
  showsNavigationOnly();
  finishNpm();
  await ui.settle();
  showsNavigationOnly();
  finishProvider({ ...offer, latestVersion: '0.2.24', updateAvailable: false });
  await ui.settle();
  assert.equal(ui.button('去插件页更新'), undefined);
  await ui.remountSidebar();
  assert.equal(ui.button('去插件页更新'), undefined);
});

test('Desktop restores the higher npm target without offering a cached manual command', async () => {
  let npmChecks = 0;
  const providerUpdate = { installedVersion: '0.2.24', latestVersion: '0.2.25', updateAvailable: true };
  const ui = await upgradeHarness({
    desktopPlatform: 'win32', nativeSidebar: true, profileName: 'desktop', latestVersion: '0.2.26', providerUpdate,
    readVersion: detail => ++npmChecks === 1 ? Response.json({ ok: true, detail }) : new Promise(() => {}),
  });
  await ui.remountSidebar();
  assert.ok(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.26'));
  ui.button('查看手动升级命令').props.onClick();
  await ui.settle();
  assert.equal(ui.nodes().some(node => node.type === 'code'), false);
});

test('Desktop preserves the last known offer across failed polling and clears it on a successful no-update response', async () => {
  const opened = [];
  const ui = await upgradeHarness({
    desktopPlatform: 'darwin', nativeSidebar: true, profileName: 'desktop',
    pluginNavigation: { openBundle(name) { opened.push(name); throw new Error('navigation failed'); } },
  });
  await ui.refresh({ latestVersion: null, updateAvailable: false, sources: { npm: { ok: false } } });
  assert.ok(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.25'));
  assert.ok(ui.nodes().some(node => node.props?.children === '重新检查失败，显示上次发现的版本。'));
  await ui.button('去插件页更新').props.onClick();
  await ui.settle();
  assert.deepEqual(opened, ['dsh-mcp-connector']);
  assert.equal(ui.button('去插件页更新'), undefined);
  assert.ok(ui.button('重新检查'));
  ui.button('查看手动升级命令').props.onClick();
  await ui.settle();
  assert.ok(ui.nodes().some(node => node.props?.children === 'npm 尚未确认此版本，暂时无法提供升级命令。'));
  assert.equal(ui.button('复制升级命令'), undefined);
  assert.equal(ui.nodes().some(node => node.type === 'code'), false);
  await ui.refresh({ latestVersion: '0.2.24', updateAvailable: false, sources: { npm: { ok: true } } });
  assert.equal(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.25'), false);
  assert.equal(ui.button('去插件页更新'), undefined);
});

test('Windows and macOS desktop update opens the installed bundle in its native details page', async () => {
  for (const [desktopPlatform, nativeSidebar, locale, go, more] of [
    ['win32', true, 'zh-CN', '去插件页更新', '其他更新方式'],
    ['darwin', false, 'en', 'Update on plugin page', 'Other update methods'],
  ]) {
    const calls = [];
    const ui = await upgradeHarness({
      desktopPlatform, nativeSidebar, locale, profileName: 'research',
      pluginNavigation: { openBundle(...args) { calls.push(args); } },
    });
    assert.ok(ui.button(go));
    const hint = ui.nodes().find(node => node.props?.id === ui.button(go).props['aria-describedby']);
    assert.equal(hint?.props.children, locale === 'en'
      ? 'On the plugin page, select “Update to…” in the upper right. If you don’t see it yet, wait a moment.'
      : desktopUpdateHint);
    assert.equal(ui.button(more), undefined);
    assert.ok(ui.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.25'));
    assert.equal(ui.button('检查更新'), undefined);
    assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
    assert.deepEqual(calls, [], 'checking versions must not navigate');
    await ui.button(go).props.onClick();
    await ui.settle();
    assert.deepEqual(calls, [['dsh-mcp-connector']]);
    assert.deepEqual(ui.closed, nativeSidebar ? [] : [['close']], 'closing the old native panel would dismiss the new destination');
    assert.deepEqual(ui.opened, []);
    assert.equal(ui.requests.some(({ method, url }) => method === 'POST' && url !== '/mcp-connector/api'), false);
  }
});

test('desktop navigation failure leaves the official path accessible and manual controls available on demand', async () => {
  for (const pluginNavigation of [
    undefined, {}, { openBundle() { throw new Error('unavailable'); } },
    { async openBundle() { throw new Error('unavailable'); } },
  ]) {
    const ui = await upgradeHarness({ desktopPlatform: 'win32', profileName: 'research', pluginNavigation });
    assert.equal(ui.button('复制升级命令'), undefined);
    assert.equal(ui.button('查看 npm'), undefined);
    if (typeof pluginNavigation?.openBundle === 'function') await ui.button('去插件页更新').props.onClick();
    await ui.settle();
    assert.equal(ui.button('去插件页更新'), undefined);
    assert.equal(ui.nodes().some(node => node.props?.children === desktopUpdateHint), false);
    assert.deepEqual(ui.closed, []);
    assert.deepEqual(ui.opened, []);
    assert.ok(ui.nodes().some((node) => typeof node.props?.children === 'string'
      && /插件.*已安装.*dsh-mcp-connector.*更新/.test(node.props.children)));
    ui.button('查看手动升级命令').props.onClick();
    await ui.settle();
    assert.equal(ui.button('查看手动升级命令').props['aria-expanded'], true);
    const command = 'dsh plugin --profile research add --config.minimumReleaseAge=0 dsh-mcp-connector@0.2.25';
    assert.deepEqual(ui.nodes().filter((node) => node.type === 'code').map((node) => node.props.children), [command]);
    ui.button('复制升级命令').props.onClick();
    await ui.settle();
    assert.deepEqual(ui.copied, [command]);
    assert.ok(ui.button('查看 npm'));
    await ui.refresh({ latestVersion: '0.2.26' });
    assert.equal(ui.button('去插件页更新'), undefined, 'polling another version must not restore broken bundle navigation');
    assert.equal(ui.button('查看手动升级命令').props['aria-expanded'], false);
  }
  const ui = await upgradeHarness({ desktopPlatform: 'darwin', profileName: 'desktop' });
  const toggle = async () => {
    ui.button('查看手动升级命令').props.onClick();
    await ui.settle();
  };
  await toggle();
  await toggle();
  assert.equal(ui.button('查看手动升级命令').props['aria-expanded'], false);
  assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
  assert.equal(ui.button('复制升级命令'), undefined);
  await toggle();
  await ui.refresh({ latestVersion: '0.2.27' });
  assert.equal(ui.button('查看手动升级命令').props['aria-expanded'], false, 'changing the target collapses the previous command');
  assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
  await toggle();
  assert.ok(ui.nodes().some((node) => node.type === 'code' && node.props.children.endsWith('dsh-mcp-connector@0.2.27')));
  await ui.refresh({ latestVersion: '0.2.24', updateAvailable: false });
  assert.equal(ui.button('去插件页更新'), undefined);
  assert.equal(ui.button('查看手动升级命令'), undefined);
  assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
});

test('a desktop-named profile, host navigation, or OS marker alone does not change the Web update UI', async () => {
  for (const [desktopPlatform, desktopBridge] of [
    [undefined, false], ['win32', false], ['darwin', false], [undefined, true], ['linux', true],
  ]) {
    const ui = await upgradeHarness({
      desktopPlatform, desktopBridge, profileName: 'desktop',
      pluginNavigation: { openBundle() { assert.fail('Web must keep its original update flow'); } },
    });
    assert.equal(ui.button('去插件页更新'), undefined);
    assert.equal(ui.nodes().some(node => node.props?.children === desktopUpdateHint), false);
    assert.equal(ui.button('其他更新方式'), undefined);
    assert.ok(ui.button(desktopBridge ? '复制升级命令' : '查看升级方式'));
  }
});

test('desktop uses the native update entry with a provider and prioritizes an installed update waiting for restart', async () => {
  const available = { name: 'dsh-mcp-connector', installedVersion: '0.2.24', latestVersion: '0.2.25', updateAvailable: true };
  const desktop = await upgradeHarness({ desktopPlatform: 'win32', providerUpdate: available, pluginNavigation: { openBundle() {} } });
  assert.ok(desktop.button('去插件页更新'));
  assert.equal(desktop.button('一键更新到 v0.2.25'), undefined);
  assert.equal(desktop.button('复制升级命令'), undefined);

  const providerOnly = await upgradeHarness({
    desktopPlatform: 'win32', profileName: 'desktop', providerUpdate: { ...available, latestVersion: '0.2.26' },
  });
  await providerOnly.refresh({ latestVersion: '0.2.24', updateAvailable: false });
  assert.equal(providerOnly.button('去插件页更新'), undefined);
  assert.ok(providerOnly.nodes().some((node) => node.props?.children === 'v0.2.24 → v0.2.26'));
  providerOnly.button('查看手动升级命令').props.onClick();
  await providerOnly.settle();
  assert.equal(providerOnly.button('查看手动升级命令').props['aria-expanded'], true);
  assert.equal(providerOnly.button('复制升级命令'), undefined);
  assert.equal(providerOnly.nodes().some((node) => node.type === 'code'), false, 'a CLI target requires npm confirmation');

  const pending = await upgradeHarness({
    desktopPlatform: 'darwin',
    providerUpdate: { ...available, installedVersion: '0.2.25', updateAvailable: false },
  });
  assert.ok(pending.nodes().some((node) => node.props?.children === 'v0.2.25 已安装，重启后生效'));
  assert.ok(pending.nodes().some((node) => node.props?.children === '请重启 DSH Desktop'));
  assert.equal(pending.button('去插件页更新'), undefined);
  assert.equal(pending.button('其他更新方式'), undefined);

  const web = await upgradeHarness({ profileName: 'desktop', providerUpdate: available, pluginNavigation: {} });
  assert.ok(web.button('更新到 v0.2.25'));
  assert.equal(web.button('去插件页更新'), undefined);
});

// Exercise the profile and clipboard contracts through the actual Web disclosure.
async function manualUpgradeHarness(options) {
  const ui = await upgradeHarness(options);
  async function expand() {
    const button = ui.button('查看升级方式') ?? ui.button('View upgrade methods');
    if (button) {
      button.props.onClick();
      await ui.settle();
    }
  }
  await expand();
  return {
    ...ui,
    async refresh(patch) { await ui.refresh(patch); await expand(); },
    async setOpen(open) { await ui.setOpen(open); if (open) await expand(); },
  };
}

const webOffer = { name: 'dsh-mcp-connector', installedVersion: '0.2.24', latestVersion: '0.2.25', updateAvailable: true };
const checkingDirectUpdate = '正在确认能否直接更新…';
const hasText = (nodes, text) => nodes.some(node => node.props?.children === text);
const installPosts = ui => ui.requests.filter(({ method, url }) => method === 'POST' && url === '/provider/updates');

test('Web restores the in-flight install, restarts once and returns only when the replacement serves the target', async () => {
  const data = new Map();
  const sessionStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  let boot = 'first', running = webOffer.installedVersion, reloads = 0, restartPosts = 0;
  const schema = 'dsh-market/update-api/v1';
  const opts = {
    nativeSidebar: true, sessionStorage, providerUpdate: webOffer, reload() { reloads++; },
    readVersion(detail) { return Response.json({ ok: true, detail: { ...detail, installedVersion: running } }); },
    readCapabilities() { return Response.json({ schema, apiVersion: 1, bootId: boot, features: { update: true },
      restart: { supported: true }, endpoints: { updates: '/provider/updates', operations: '/provider/operations', restart: '/provider/restart' } }); },
    providerResponse(url) {
      if (url.startsWith('/provider/operations?')) return Response.json({ schema, operation: {
        operationId: 'update-1', state: 'succeeded', beforeVersion: webOffer.installedVersion,
        installedVersion: webOffer.latestVersion, outcome: { restartRequired: true },
      } });
      if (url === '/provider/restart') { restartPosts++; throw new TypeError('connection closed'); }
    },
  };
  const start = await upgradeHarness(opts);
  await start.button('更新到 v0.2.25').props.onClick();
  assert.equal(installPosts(start).length, 1);
  const replaced = await upgradeHarness(opts);
  assert.deepEqual(replaced.closed, [['selectPanel', 'mcp-connector']]);
  await replaced.fireTimer(1000);
  const restart = replaced.button('立即重启');
  assert.ok(restart);
  restart.props.onClick();
  restart.props.onClick();
  await replaced.settle();
  assert.equal(restartPosts, 1);
  const reconnecting = await upgradeHarness(opts);
  running = webOffer.latestVersion;
  await reconnecting.fireTimer(1000);
  assert.equal(reloads, 0, 'the old process can still answer');
  boot = 'replacement';
  running = webOffer.installedVersion;
  await reconnecting.fireTimer(1000);
  assert.equal(reloads, 0, 'a replacement serving the wrong version is not ready');
  await reconnecting.fireTimer(60000);
  assert.ok(reconnecting.button('重新连接'));
  running = webOffer.latestVersion;
  reconnecting.button('重新连接').props.onClick();
  await reconnecting.settle();
  assert.equal(reloads, 1);
  assert.equal(restartPosts, 1);
  assert.equal(installPosts(replaced).length + installPosts(reconnecting).length, 0);
  const restored = await upgradeHarness(opts);
  assert.deepEqual(restored.closed, [['selectPanel', 'mcp-connector']]);
  assert.equal(restored.button('立即重启'), undefined);
  assert.equal(data.size, 0);
  assert.deepEqual((await upgradeHarness(opts)).closed, [], 'later visits open normally');
});

test('Web retains an immediately actionable fresh offer and shows just one status while rechecking an expired offer', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const nativeSidebar of [true, false]) {
    let queries = 0, finish;
    const ui = await upgradeHarness({
      nativeSidebar, providerUpdate: webOffer,
      readProviderUpdate: () => ++queries === 1 ? webOffer : new Promise(resolve => { finish = resolve; }),
      // This offer is known only to the market; the version source cannot supply its badge.
      readVersion: detail => Response.json({ ok: true, detail: { ...detail, latestVersion: '0.2.24', updateAvailable: false } }),
    });
    const reopen = async () => {
      if (nativeSidebar) return ui.remountSidebar();
      await ui.setOpen(false);
      await ui.setOpen(true);
      return ui.nodes();
    };
    now += 59_000;
    const recent = await reopen();
    const action = recent.find(node => node.type === 'button' && node.props.children === '更新到 v0.2.25');
    assert.ok(action && !action.props.disabled, 'the first frame of a fresh return is already actionable');
    assert.equal(hasText(recent, '正在检查更新…'), false);
    assert.equal(hasText(recent, checkingDirectUpdate), false);
    assert.equal(queries, 1, 'returning to a fresh offer must not trigger another market lookup');

    now += 2_000;
    const expired = await reopen();
    assert.equal(queries, 2, 'using a cached result must not renew its expiry');
    assert.equal(expired.some(node => node.type === 'button' && node.props.children === '更新到 v0.2.25'), false,
      'a stale button must not flash before the mount effect');
    assert.equal(ui.button('更新到 v0.2.25'), undefined);
    assert.ok(hasText(ui.nodes(), 'v0.2.24 → v0.2.25'));
    assert.equal(ui.nodes().filter(node => node.props?.children === checkingDirectUpdate).length, 1);
    assert.equal(hasText(ui.nodes(), '正在检查更新…'), false);
    assert.equal(ui.button('查看升级方式'), undefined);
    finish({ ...webOffer, latestVersion: '0.2.26' });
    await ui.settle();
    assert.ok(ui.button('更新到 v0.2.26'));
    assert.equal(hasText(ui.nodes(), checkingDirectUpdate), false);
    assert.equal(installPosts(ui).length, 0);
  }
});

test('Web invalidates a recent market offer once the host runs that version or newer', async () => {
  for (const nativeSidebar of [true, false]) {
    for (const newRunning of [webOffer.latestVersion, '0.2.26']) {
      let running = webOffer.installedVersion, queries = 0, offered = webOffer;
      const ui = await upgradeHarness({
        nativeSidebar, providerUpdate: webOffer,
        readVersion: detail => Response.json({ ok: true, detail: { ...detail, installedVersion: running, latestVersion: running, updateAvailable: false } }),
        readProviderUpdate() { queries++; return offered; },
      });
      assert.ok(ui.button('更新到 v0.2.25'));
      const reopen = async () => {
        if (nativeSidebar) return ui.remountSidebar();
        await ui.setOpen(false);
        await ui.setOpen(true);
      };
      running = newRunning;
      await reopen();
      assert.equal(queries, 1, 'the refreshed running version can invalidate an otherwise fresh cache');
      assert.equal(ui.button('更新到 v0.2.25'), undefined);
      assert.ok(hasText(ui.nodes(), 'v' + running));
      assert.equal(hasText(ui.nodes(), 'v' + running + ' → v0.2.25'), false);
      await reopen();
      assert.equal(queries, 2, 'the stale selection is no longer reusable');
      assert.equal(ui.button('更新到 v0.2.25'), undefined, 'a late market response cannot restore an obsolete offer');
      offered = { ...webOffer, installedVersion: running, latestVersion: '0.2.27' };
      await reopen();
      assert.ok(ui.button('更新到 v0.2.27'), 'a new provider-only target still works');
    }
  }
});

test('Web skips a pending install when the host reaches the target during preflight', async () => {
  let finish, queries = 0;
  const ui = await upgradeHarness({
    providerUpdate: webOffer,
    readProviderUpdate: () => ++queries === 1 ? webOffer : new Promise(resolve => { finish = resolve; }),
  });
  ui.button('更新到 v0.2.25').props.onClick();
  await ui.settle();
  await ui.refresh({ installedVersion: webOffer.latestVersion, updateAvailable: false });
  finish(webOffer);
  await ui.settle();
  assert.equal(installPosts(ui).length, 0);
  assert.equal(ui.button('更新到 v0.2.25'), undefined);
  assert.ok(hasText(ui.nodes(), 'v0.2.25'));
});

test('Web retries an inconclusive lookup without installing or promoting manual instructions', async () => {
  const unknown = { ...webOffer, latestVersion: null, updateAvailable: false };
  let attempts = 0, finish;
  const ui = await upgradeHarness({
    nativeSidebar: true, profileName: 'web', providerUpdate: webOffer,
    readProviderUpdate() {
      attempts += 1;
      if (attempts === 1) return unknown; // The market also reports individual lookup failures in a successful HTTP response.
      if (attempts === 2) throw new Error('temporary provider failure');
      return new Promise(resolve => { finish = resolve; });
    },
  });
  function assertRetriable() {
    assert.ok(ui.button('重试'));
    assert.ok(ui.button('手动升级方式'));
    assert.equal(ui.button('查看升级方式'), undefined);
    assert.equal(ui.button('更新到 v0.2.25'), undefined);
    assert.ok(hasText(ui.nodes(), 'v0.2.24 → v0.2.25'));
  }
  assertRetriable();
  assert.ok(hasText(ui.nodes(), '暂时无法确认能否直接更新'));
  ui.button('手动升级方式').props.onClick();
  await ui.settle();
  assert.ok(ui.nodes().some(node => node.type === 'code' && node.props.children.endsWith('dsh-mcp-connector@0.2.25')));
  ui.button('重试').props.onClick();
  await ui.settle();
  assertRetriable();
  assert.ok(hasText(ui.nodes(), '仍未能确认能否直接更新'));
  ui.button('重试').props.onClick();
  await ui.settle();
  assert.equal(ui.button('重试'), undefined);
  assert.equal(ui.button('手动升级方式'), undefined);
  assert.ok(hasText(ui.nodes(), checkingDirectUpdate));
  finish(webOffer);
  await ui.settle();
  assert.ok(ui.button('更新到 v0.2.25'));
  assert.equal(ui.button('重试'), undefined);
  assert.equal(attempts, 3);
  assert.equal(ui.requests.filter(({url}) => url === '/mcp-connector/api').length, 1, 'CTA retries only the inconclusive lookup');
  assert.equal(installPosts(ui).length, 0);
});

test('Web offers manual instructions as the primary action only on confirmed unsupported capabilities', async () => {
  const manual = await upgradeHarness({ profileName: 'web', readCapabilities: () => Response.json({
    schema: 'dsh-market/update-api/v1', apiVersion: 1, features: { update: false },
  }) });
  assert.ok(manual.button('查看升级方式'));
  assert.equal(manual.button('重试'), undefined);
  const newerOnNpm = await upgradeHarness({ providerUpdate: { ...webOffer, latestVersion: '0.2.24', updateAvailable: false } });
  assert.ok(newerOnNpm.button('重试'), 'a market with no matching offer has not classified the host as manual-only');
  assert.equal(newerOnNpm.button('查看升级方式'), undefined);
});

test('Web directs locally managed sources to their owner without replacing the install with an npm package', async () => {
  for (const [source, latest, help] of [
    ['linked', null, '请在原来的插件目录更新文件，然后重启 DSH 加载新版本。'],
    ['linked', webOffer.latestVersion, '请在原来的插件目录更新文件，然后重启 DSH 加载新版本。'],
    ['generation', webOffer.latestVersion, '请通过宿主的插件管理器更新此插件。'],
  ]) {
    const local = { ...webOffer, source, latestVersion: latest, updateAvailable: source === 'linked' && latest !== null };
    const ui = await upgradeHarness({ profileName: 'web', providerUpdate: local });
    assert.equal(ui.button('更新到 v0.2.25'), undefined);
    assert.equal(ui.button('重试'), undefined);
    ui.button('查看升级方式').props.onClick();
    await ui.settle();
    assert.ok(hasText(ui.nodes(), help));
    assert.equal(ui.button('复制升级命令'), undefined);
    assert.equal(ui.nodes().some(node => node.type === 'code'), false);
  }
  let checks = 0;
  const changed = await upgradeHarness({
    providerUpdate: webOffer,
    readProviderUpdate: () => ++checks === 1 ? webOffer : { ...webOffer, source: 'linked' },
  });
  await changed.button('更新到 v0.2.25').props.onClick();
  await changed.settle();
  assert.equal(installPosts(changed).length, 0, 'do not submit if the installation became a checkout before preflight');
  assert.ok(changed.button('查看升级方式'));
});

test('Web remembers a provider-only version after a transient failure without offering an unconfirmed CLI target', async (t) => {
  let now = Date.now(), attempts = 0;
  t.mock.method(Date, 'now', () => now);
  const ui = await upgradeHarness({
    nativeSidebar: true, profileName: 'web', providerUpdate: webOffer,
    readVersion: detail => Response.json({ ok: true, detail: { ...detail, latestVersion: '0.2.24', updateAvailable: false } }),
    readProviderUpdate: () => ++attempts === 1 ? webOffer : { ...webOffer, latestVersion: null, updateAvailable: false },
  });
  now += 61_000;
  await ui.remountSidebar();
  assert.ok(hasText(ui.nodes(), 'v0.2.24 → v0.2.25'));
  assert.ok(hasText(ui.nodes(), '上次检查时，v0.2.25 可以直接更新。'));
  assert.ok(ui.button('重试'));
  ui.button('手动升级方式').props.onClick();
  await ui.settle();
  assert.equal(ui.nodes().some(node => node.type === 'code'), false);
  assert.equal(ui.button('复制升级命令'), undefined);
});

test('Web rechecks the clicked target, prevents double starts, and discards a check after leaving the page', async () => {
  for (const outcome of ['confirmed', 'changed', 'withdrawn', 'unknown', 'closed']) {
    let finish, checks = 0;
    const ui = await upgradeHarness({
      providerUpdate: webOffer,
      readProviderUpdate: () => ++checks === 1 ? webOffer : new Promise(resolve => { finish = resolve; }),
    });
    const update = ui.button('更新到 v0.2.25');
    update.props.onClick();
    update.props.onClick();
    await ui.settle();
    assert.equal(checks, 2);
    const lookups = ui.requests.filter(({url}) => url.startsWith('/provider/updates?'));
    assert.ok(lookups.every(({url}) => new URL(url, 'http://localhost').searchParams.get('force') === '1'));
    assert.ok(hasText(ui.nodes(), '正在校验安装条件…'));
    assert.equal(installPosts(ui).length, 0);
    if (outcome === 'closed') await ui.setOpen(false);
    if (outcome === 'changed') finish({ ...webOffer, latestVersion: '0.2.26' });
    else if (outcome === 'withdrawn' || outcome === 'unknown') finish({ ...webOffer, latestVersion: outcome === 'unknown' ? null : '0.2.24', updateAvailable: false });
    else finish(webOffer);
    await ui.settle();
    assert.equal(installPosts(ui).length, outcome === 'confirmed' ? 1 : 0, outcome);
    if (outcome === 'changed') assert.ok(ui.button('更新到 v0.2.26'));
    if (outcome === 'unknown') assert.ok(ui.button('重试'));
  }
});

test('Web recognizes Git-source offers and verifies the full commit before starting an update', async () => {
  const commit = 'abcd1234' + '1'.repeat(32);
  // The shown prefix can stay the same even when the offered revision changes.
  const replacement = 'abcd1234' + '2'.repeat(32);
  const offer = { ...webOffer, source: 'github', installedVersion: '0'.repeat(40), latestVersion: commit };
  let queries = 0;
  const ui = await upgradeHarness({
    nativeSidebar: true, providerUpdate: offer,
    readProviderUpdate: () => ++queries === 1 ? offer : { ...offer, latestVersion: replacement },
  });
  const action = () => ui.button('更新到提交 abcd1234');
  assert.equal(action().props.title, '更新到提交 ' + commit);
  assert.ok(hasText(ui.nodes(), 'v0.2.24 → v0.2.25'), 'version badge comes from the independent package-version check');
  await ui.remountSidebar();
  assert.equal(queries, 1);
  await action().props.onClick();
  await ui.settle();
  assert.equal(installPosts(ui).length, 0, 'the full commit changed after the click');
  assert.equal(action().props.title, '更新到提交 ' + replacement);
  await action().props.onClick();
  await ui.settle();
  assert.equal(installPosts(ui).length, 1);
  for (const invalid of [{ ...offer, source: 'npm' }, { ...offer, latestVersion: 'abcd1234' }]) {
    const other = await upgradeHarness({ providerUpdate: invalid });
    assert.ok(other.button('重试'));
    assert.equal(other.button('更新到提交 abcd1234'), undefined);
  }
});

test('Web automatically checks, retries the first failure, and uses only the applicable update action', async () => {
  await verifyOpenAndRetry({});
  const ui = await upgradeHarness({ profileName: 'web' });
  assert.equal(ui.button('检查更新'), undefined);
  assert.equal(ui.button('更新选项'), undefined);
  assert.equal(ui.button('查看升级方式').props['aria-expanded'], false);
  assert.equal(ui.button('复制升级命令'), undefined);
  ui.button('查看升级方式').props.onClick();
  await ui.settle();
  assert.ok(ui.button('复制升级命令'));
  ui.button('收起升级方式').props.onClick();
  await ui.settle();
  assert.equal(ui.button('复制升级命令'), undefined);
  await ui.refresh({ updateAvailable: false, latestVersion: '0.2.24' });
  assert.equal(ui.button('查看升级方式'), undefined);
  assert.equal(ui.button('重新检查'), undefined);
  const provider = await upgradeHarness({ providerUpdate: {
    name: 'dsh-mcp-connector', installedVersion: '0.2.24', latestVersion: '0.2.26', updateAvailable: true,
  } });
  assert.ok(provider.button('更新到 v0.2.26'));
  assert.ok(provider.nodes().some(node => node.props?.children === 'v0.2.24 → v0.2.26'));
  assert.equal(provider.button('查看升级方式'), undefined);
});

test('manual upgrade UI targets and copies Desktop, Web and custom profiles with old and new APIs', async () => {
  for (const profileName of ['desktop', 'web', 'team-dev_2.1']) {
    for (const profileInfo of [undefined, { detectedName: profileName, status: 'ready' }]) {
      const ui = await manualUpgradeHarness({ profileName, profileInfo });
      const command = `dsh plugin --profile ${profileName} add --config.minimumReleaseAge=0 dsh-mcp-connector@0.2.25`;
      assert.ok(ui.nodes().some((node) => node.type === 'code' && node.props.children === command));
      const hint = ui.nodes().some((node) => String(node.props?.children).includes('Desktop 配套 CLI'));
      assert.equal(hint, false, 'valid profiles show the command without Desktop CLI guidance');
      assert.equal(ui.nodes().some((node) => node.type === 'select' || node.props?.className === 'mcpConnectorUpdateHint'), false);
      ui.button('复制升级命令').props.onClick();
      await ui.settle();
      assert.deepEqual(ui.copied, [command]);
      assert.ok(ui.button('已复制'));
    }
  }
});

test('unknown profiles explain the cause and require an explicit default installation choice', async () => {
  for (const [profileName, profileInfo, reason] of [
    [undefined, undefined, '宿主未提供 profile 信息'],
    [null, undefined, '宿主未提供 profile 信息'],
    [42, undefined, '宿主未返回有效的 profile 名称'],
    ['', undefined, '宿主未返回有效的 profile 名称'],
    [null, { detectedName: null, status: 'unavailable' }, '宿主未提供 profile 信息'],
    [null, { detectedName: null, status: 'read-error' }, '读取当前 profile 失败'],
    [null, { detectedName: '', status: 'invalid-value' }, '宿主未返回有效的 profile 名称'],
  ]) {
    const ui = await manualUpgradeHarness({ profileName, profileInfo });
    assert.equal(ui.nodes().find((node) => node.type === 'select').props.value, '');
    assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
    assert.equal(ui.button('复制升级命令'), undefined);
    assert.ok(ui.nodes().some((node) => node.props?.children === reason));
    ui.button('查看更新说明').props.onClick();
    ui.button('查看 npm').props.onClick();
    assert.deepEqual(ui.opened, [
      ['https://github.com/duhu2000/dsh-mcp-connector/blob/main/docs/PLUGIN-UPDATE.md', '_blank', 'noopener,noreferrer'],
      ['https://www.npmjs.com/package/dsh-mcp-connector', '_blank', 'noopener,noreferrer'],
    ]);
    for (const candidate of ['web', 'desktop']) {
      await ui.selectProfile(candidate);
      const command = `dsh plugin --profile ${candidate} add --config.minimumReleaseAge=0 dsh-mcp-connector@0.2.25`;
      assert.deepEqual(ui.nodes().filter((node) => node.type === 'code').map((node) => node.props.children), [command]);
      assert.ok(ui.nodes().some((node) => node.props?.children === '仅适用于默认安装；自定义部署请使用实际 profile'));
      assert.equal(ui.button('已复制'), undefined);
      ui.button('复制升级命令').props.onClick();
      await ui.settle();
      assert.equal(ui.copied.at(-1), command);
      assert.ok(ui.button('已复制'));
    }
    await ui.selectProfile('web;whoami');
    assert.equal(ui.nodes().some((node) => node.type === 'code'), false);
    assert.equal(ui.nodes().find((node) => node.type === 'select').props.value, '');
  }
});

test('known unsafe profile names are shown as text without default choices or commands', async () => {
  for (const profileName of ['node_modules', '--help', '.', '..', 'a/b', 'a\\b',
    'web;whoami', 'web&whoami', '$(whoami)', '`whoami`', '%DSH_HOME%', 'web\n', 'web\r\n', '自定义']) {
    for (const profileInfo of [undefined, { detectedName: profileName, status: 'unsupported-name' },
      { detectedName: profileName, status: 'ready' }]) {
      const ui = await manualUpgradeHarness({ profileName, profileInfo });
      assert.equal(ui.nodes().some((node) => node.type === 'code'), false, String(profileName));
      assert.equal(ui.nodes().some((node) => node.type === 'select'), false);
      assert.equal(ui.button('复制升级命令'), undefined);
      assert.ok(ui.nodes().some((node) => String(node.props?.children).startsWith('已读取的 profile：')));
      assert.ok(ui.button('查看更新说明'));
    }
  }
  for (const [name, displayed, reason] of [
    ['node_modules', '"node_modules"', '该 profile 名称为保留名称，不能自动生成升级命令'],
    [' web ', '"\\u0020web\\u0020"', '该 profile 名称含首尾空白，不能自动生成升级命令'],
    ['web\n\t', '"web\\n\\t"', '该 profile 名称含首尾空白，不能自动生成升级命令'],
    ['web\0\x7f', '"web\\u0000\\u007f"', null],
    ['<img src=x onerror=alert(1)>', '"<img\\u0020src=x\\u0020onerror=alert(1)>"', null],
  ]) {
    const ui = await manualUpgradeHarness({ profileName: null, profileInfo: { detectedName: name, status: 'unsupported-name' } });
    assert.ok(ui.nodes().some((node) => node.type === 'span' && node.props?.children === `已读取的 profile：${displayed}`));
    if (reason) assert.ok(ui.nodes().some((node) => node.props?.children === reason));
    assert.equal(ui.nodes().some((node) => ['code', 'select', 'img'].includes(node.type) || node.props?.dangerouslySetInnerHTML), false);
  }
});

test('manual update controls render in English without Desktop CLI guidance', async () => {
  const desktop = await manualUpgradeHarness({ profileName: 'desktop', locale: 'en' });
  assert.equal(desktop.nodes().some((node) => String(node.props?.children).includes('Manage dsh Command')), false);
  assert.ok(desktop.button('Copy upgrade command'));
  const unknown = await manualUpgradeHarness({ locale: 'en' });
  assert.ok(unknown.nodes().some((node) => node.props?.children === 'The host did not provide profile information.'));
  assert.ok(unknown.nodes().some((node) => node.type === 'option' && node.props?.children === 'Default Desktop (desktop)'));
  assert.equal(unknown.button('Copy upgrade command'), undefined);
  await unknown.selectProfile('desktop');
  assert.ok(unknown.button('Copy upgrade command'));
  assert.ok(unknown.nodes().some((node) => node.props?.children === 'For default installations only; custom deployments must use their actual profile.'));
  assert.ok(unknown.button('View update instructions'));
  assert.ok(unknown.button('View on npm'));
  const failed = await manualUpgradeHarness({ locale: 'en', profileInfo: { detectedName: null, status: 'read-error' } });
  assert.ok(failed.nodes().some((node) => node.props?.children === 'Could not read the current profile.'));
  const unsupported = await manualUpgradeHarness({ locale: 'en', profileInfo: { detectedName: 'node_modules', status: 'unsupported-name' } });
  assert.ok(unsupported.nodes().some((node) => node.props?.children === 'Detected profile: "node_modules"'));
  assert.ok(unsupported.nodes().some((node) => node.props?.children === 'This profile name is reserved, so an upgrade command cannot be generated automatically.'));
});

test('invalid target versions explain the version problem without commands or profile choices', async () => {
  for (const latestVersion of [null, '', 'latest', '0.2.25;whoami', 42]) {
    for (const profileName of [undefined, 'desktop', 'unsafe name']) {
      const ui = await manualUpgradeHarness({ profileName, latestVersion });
      assert.ok(ui.nodes().some((node) => node.props?.children === '暂时无法确认 MCP 连接器是否有新版本。'));
      assert.equal(ui.nodes().some((node) => ['code', 'select'].includes(node.type)), false);
      assert.equal(ui.nodes().some((node) => String(node.props?.children).includes('宿主未提供')
        || String(node.props?.children).includes('该 profile 名称')), false);
      assert.equal(ui.button('复制升级命令'), undefined);
      assert.ok(ui.button('重新检查'));
    }
  }
  const english = await manualUpgradeHarness({ locale: 'en', latestVersion: null });
  assert.ok(english.nodes().some((node) => node.props?.children === 'Could not check whether a new MCP Connector version is available.'));
});

test('default installation choices reset on version, diagnosis and panel changes', async () => {
  let clipboardFailure = false;
  const ui = await manualUpgradeHarness({ writeText: async () => {
    if (clipboardFailure) throw new Error('clipboard unavailable');
  } });
  const hasCommand = () => ui.nodes().some((node) => node.type === 'code');
  const hasFailure = () => ui.nodes().some((node) => node.props?.children === '无法写入剪贴板，请点击上方命令全选后手动复制');
  await ui.selectProfile('web');
  clipboardFailure = true;
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  assert.equal(hasFailure(), true);
  await ui.selectProfile('desktop');
  assert.equal(hasFailure(), false);
  await ui.refresh({ latestVersion: '0.2.26' });
  assert.equal(hasCommand(), false);
  assert.equal(ui.nodes().find((node) => node.type === 'select').props.value, '');
  await ui.selectProfile('web');
  await ui.refresh({ profileInfo: { detectedName: null, status: 'read-error' } });
  assert.equal(hasCommand(), false);
  await ui.selectProfile('desktop');
  await ui.refresh({ profileInfo: { detectedName: 'unsafe name', status: 'unsupported-name' } });
  assert.equal(hasCommand(), false);
  assert.equal(ui.nodes().some((node) => node.type === 'select'), false);
  await ui.refresh({ profileInfo: { detectedName: null, status: 'unavailable' } });
  await ui.selectProfile('web');
  await ui.setOpen(false);
  await ui.setOpen(true);
  assert.equal(hasCommand(), false);
  assert.equal(ui.nodes().find((node) => node.type === 'select').props.value, '');
});

test('late clipboard results cannot mark a reselected candidate or reopened panel copied', async () => {
  let completeCopy;
  const ui = await manualUpgradeHarness({ writeText: () => new Promise((resolve) => { completeCopy = resolve; }) });
  await ui.selectProfile('web');
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  await ui.selectProfile('desktop');
  await ui.selectProfile('web');
  completeCopy();
  await ui.settle();
  assert.equal(ui.button('已复制'), undefined);
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  await ui.setOpen(false);
  await ui.setOpen(true);
  await ui.selectProfile('web');
  completeCopy();
  await ui.settle();
  assert.equal(ui.button('已复制'), undefined);
});

test('profile and target changes reset copy success, clipboard failure and late copy results', async () => {
  let clipboardFailure = false, completeCopy;
  const ui = await manualUpgradeHarness({ profileName: 'desktop', writeText: async () => {
    if (clipboardFailure) throw new Error('clipboard unavailable');
    if (completeCopy === null) await new Promise((resolve) => { completeCopy = resolve; });
  } });
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  assert.ok(ui.button('已复制'));
  await ui.refresh({ profileName: 'web' });
  assert.equal(ui.button('已复制'), undefined);
  clipboardFailure = true;
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  const hasFailure = () => ui.nodes().some((node) => node.props?.children === '无法写入剪贴板，请点击上方命令全选后手动复制');
  assert.equal(hasFailure(), true);
  await ui.refresh({ profileName: 'team-dev' });
  assert.equal(hasFailure(), false);
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  assert.equal(hasFailure(), true);
  await ui.refresh({ latestVersion: '0.2.26' });
  assert.equal(hasFailure(), false);
  clipboardFailure = false;
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  assert.ok(ui.button('已复制'));
  await ui.refresh({ latestVersion: '0.2.27' });
  assert.equal(ui.button('已复制'), undefined);
  completeCopy = null;
  ui.button('复制升级命令').props.onClick();
  await ui.settle();
  await ui.refresh({ profileName: 'desktop' });
  completeCopy();
  await ui.settle();
  assert.equal(ui.button('已复制'), undefined, 'old profile copy must not mark the new command copied');
});

function mutableLocale(active = 'zh') {
  let snapshot = { active, locales: [], revision: 0 };
  const listeners = new Set();
  return {
    getSnapshot() { return snapshot; },
    getLocale() { return snapshot; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(value) {
      snapshot = { ...snapshot, active: value, revision: snapshot.revision + 1 };
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size,
  };
}

test('live host locale updates open panel chrome without navigating its iframe', async () => {
  for (const nativeSidebar of [false, true]) {
    const localeService = mutableLocale();
    const ui = await upgradeHarness({ localeService, nativeSidebar });
    const frame = () => ui.nodes().find(node => node.type === 'iframe');
    const initialSrc = frame().props.src;
    assert.match(initialSrc, /\?locale=zh-CN$/);
    assert.deepEqual(ui.messages.at(-1), { data: { type: 'mcp-connector:host-locale', locale: 'zh-CN' }, origin: 'http://127.0.0.1:3080' });
    assert.equal(frame().props.title, 'MCP连接器');
    localeService.publish('en-US');
    await ui.settle();
    assert.equal(frame().props.title, 'MCP Connector');
    assert.deepEqual(ui.messages.at(-1), { data: { type: 'mcp-connector:host-locale', locale: 'en' }, origin: 'http://127.0.0.1:3080' });
    const count = ui.messages.length;
    ui.requestLocale({ source: {} });
    ui.requestLocale({ origin: 'https://other.example' });
    assert.equal(ui.messages.length, count);
    ui.requestLocale();
    assert.equal(ui.messages.length, count + 1);
    frame().props.onLoad();
    assert.equal(ui.messages.at(-2).data.locale, 'en', 'load handshake carries latest language');
    assert.equal(frame().props.src, initialSrc, 'a host switch must not reload unsaved iframe forms');
    localeService.publish('zh-CN');
    await ui.settle();
    assert.equal(frame().props.title, 'MCP连接器');
    assert.equal(frame().props.src, initialSrc);
    localeService.publish('en');
    await ui.settle();
    if (nativeSidebar) await ui.remountSidebar();
    else { await ui.setOpen(false); await ui.setOpen(true); }
    assert.match(frame().props.src, /\?locale=en$/);
  }
});

test('live host locale updates mounted settings and legacy sidebar without resetting state', async () => {
  const localeService = mutableLocale();
  const settings = mutableSettingsScope({ status: 'ready', writable: true, value: {}, user: {}, base: {} });
  const subscriptions = new Map();
  const states = new Map();
  const trees = new Map();
  const dirty = new Set();
  let current, cursor;
  const jsx = (type, props) => ({ type, props });
  const plugin = await loadClient({
    jsxRuntime: { jsx, jsxs: jsx },
    reactApi: {
      useSyncExternalStore(subscribe, getSnapshot) {
        const key = `${current}:${cursor++}`;
        if (!subscriptions.has(key)) {
          const owner = current;
          subscriptions.set(key, subscribe(() => dirty.add(owner)));
        }
        return getSnapshot();
      },
      useState(initial) {
        const key = `${current}:${cursor++}`;
        if (!states.has(key)) states.set(key, initial);
        const owner = current;
        return [states.get(key), value => { states.set(key, value); dirty.add(owner); }];
      },
      useEffect() {},
    },
  });
  const host = clientContext({ localeService, settingsScope: { bind: () => settings.scope } });
  plugin.apply(host.ctx);
  const entries = ['settings.plugin.item', 'sidebar.footer.action'];
  function flush() {
    for (const name of [...dirty]) {
      dirty.delete(name); current = name; cursor = 0;
      const entry = host.registrations.get(name);
      trees.set(name, entry.component({ ...entry.options.inject?.(), wide: true,
        useStore: select => select({ open: false, sidebarVisible: true }), actions: { open() {} } }));
    }
  }
  entries.forEach(name => dirty.add(name));
  flush();
  const card = trees.get(entries[0]);
  card.props.children[0].props.onClick();
  flush();
  assert.match(JSON.stringify(trees.get(entries[0])), /入口展示位置/);
  localeService.publish('en');
  assert.deepEqual([...dirty].sort(), [...entries].sort());
  flush();
  assert.match(JSON.stringify(trees.get(entries[0])), /Entry placement/, 'expanded card remains expanded');
  assert.match(JSON.stringify(trees.get(entries[1])), /MCP Connector/);
  localeService.publish('zh');
  flush();
  assert.match(JSON.stringify(trees.get(entries[0])), /入口展示位置/);
  assert.match(JSON.stringify(trees.get(entries[1])), /MCP连接器/);
  for (const unsubscribe of subscriptions.values()) unsubscribe();
  host.providerCleanup.get('locale')();
});

test('live host locale subscription is released with the optional provider', async () => {
  const localeService = mutableLocale();
  const plugin = await loadClient();
  const host = clientContext({ localeService, nativeSidebar: true });
  plugin.apply(host.ctx);
  const label = () => host.registrations.get('sidebar.panellist').options.label();
  assert.equal(localeService.listenerCount(), 1);
  localeService.publish('en');
  assert.equal(label(), 'MCP Connector');
  host.providerCleanup.get('locale')();
  assert.equal(localeService.listenerCount(), 0);
  localeService.publish('zh');
  assert.equal(label(), 'MCP连接器', 'removed provider falls back and cannot update client copy');
});

test('optional locale arrives late, is replaced, and ignores disposed callbacks', async () => {
  const plugin = await loadClient();
  const host = clientContext({ nativeSidebar: true });
  let provider, mount, cleanup;
  const originalGet = host.ctx.get;
  host.ctx.get = name => name === 'locale' ? provider : originalGet(name);
  const originalInject = host.ctx.inject;
  host.ctx.inject = (names, callback) => {
    if (names[0] === 'locale') mount = callback;
    else originalInject(names, callback);
  };
  plugin.apply(host.ctx);
  const label = () => host.registrations.get('sidebar.panellist').options.label();
  assert.equal(label(), 'MCP连接器');
  const first = mutableLocale('en-US');
  let staleCallback;
  const firstSubscribe = first.subscribe;
  first.subscribe = callback => { staleCallback = callback; return firstSubscribe(callback); };
  provider = first;
  mount({ ...host.ctx, effect(start) { cleanup = start(); } });
  assert.equal(label(), 'MCP Connector');
  assert.equal(first.listenerCount(), 1);
  cleanup();
  assert.equal(first.listenerCount(), 0);
  const second = mutableLocale('zh');
  provider = second;
  mount({ ...host.ctx, effect(start) { cleanup = start(); } });
  staleCallback();
  first.publish('en');
  assert.equal(label(), 'MCP连接器');
  second.publish('en');
  assert.equal(label(), 'MCP Connector');
  second.publish('fr');
  assert.equal(label(), 'MCP连接器', 'unsupported Host locales retain the Chinese fallback');
  cleanup();
  assert.equal(second.listenerCount(), 0);
});

test('locale works without optional inject and tolerates unavailable services', async () => {
  for (const throws of [false, true]) {
    const plugin = await loadClient();
    const locale = mutableLocale('en');
    const host = clientContext({ localeService: locale, nativeSidebar: true });
    delete host.ctx.inject;
    const cleanups = [];
    host.ctx.effect = start => { cleanups.push(start()); };
    if (throws) {
      const get = host.ctx.get;
      host.ctx.get = name => { if (name === 'locale') throw Error('unavailable'); return get(name); };
    }
    plugin.apply(host.ctx);
    assert.equal(host.registrations.get('sidebar.panellist').options.label(), throws ? 'MCP连接器' : 'MCP Connector');
    for (const cleanup of cleanups.reverse()) cleanup?.();
    assert.equal(locale.listenerCount(), 0);
  }
});

test('用户选了英文时，侧边栏文案为英文', async () => {
  // 端到端回归：locale 服务存在且 active=en 时，客户端必须真正显示英文。
  // 旧实现的 ctx.locale 读取会抛错并被 try/catch 吞掉 → activeLocale 永远是中文，
  // 用户在 DSH 里选了 English，侧边栏仍显示「MCP连接器」。
  const plugin = await loadClient({
    jsxRuntime: { jsx(type, props) { return { type, props }; }, jsxs(type, props) { return { type, props }; } },
  });

  const english = clientContext({
    nativeSidebar: true,
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }) }, selectPanel() {} },
    locale: 'en',
  });
  plugin.apply(english.ctx);
  const enEntry = english.registrations.get('sidebar.panellist');
  assert.ok(enEntry, '英文用户应注册侧边栏入口');
  assert.equal(enEntry.options.label(), 'MCP Connector', '英文用户应看到英文侧边栏文案');

  // 中文用户保持原样（逐字不变）。
  const chinese = clientContext({
    nativeSidebar: true,
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }) }, selectPanel() {} },
    locale: 'zh',
  });
  plugin.apply(chinese.ctx);
  assert.equal(chinese.registrations.get('sidebar.panellist').options.label(), 'MCP连接器');

  // 宿主没有 locale 服务时也必须照常加载并回退中文（§6.6 可选依赖）。
  const bare = clientContext({
    nativeSidebar: true,
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }) }, selectPanel() {} },
  });
  plugin.apply(bare.ctx);
  assert.equal(bare.registrations.get('sidebar.panellist').options.label(), 'MCP连接器');
});

test('legacy showSidebarEntry:false keeps the sidebar hidden after upgrade', async () => {
  // 升级场景：设置文档里只有旧的布尔开关，没有 entryLocation。
  // 若只认新字段，这里会回退到 sidebar 并让侧栏重新出现。
  const plugin = await loadClient();
  const settings = mutableSettingsScope({
    status: 'ready',
    value: { showSidebarEntry: false },
    base: { showSidebarEntry: true },
    user: { showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  const { ctx, registrations } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);

  const store = registrations.get('shell.overlay').options.store.create();
  assert.equal(store.getSnapshot().sidebarVisible, false, '旧偏好隐藏时侧栏必须保持隐藏');

  // 切到新字段后行为仍由新字段主导。
  settings.scope.publish({
    ...settings.scope.getSnapshot(),
    value: { showSidebarEntry: false, entryLocation: 'both' },
    user: { showSidebarEntry: false, entryLocation: 'both' },
    revision: 2,
  });
  assert.equal(store.getSnapshot().sidebarVisible, true, '显式选择 both 后应显示侧栏');
});

test('legacy showSidebarEntry:true keeps the sidebar visible after upgrade', async () => {
  const plugin = await loadClient();
  const settings = mutableSettingsScope({
    status: 'ready',
    value: { showSidebarEntry: true },
    base: { showSidebarEntry: true },
    user: { showSidebarEntry: true },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  const { ctx, registrations } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);

  const store = registrations.get('shell.overlay').options.store.create();
  assert.equal(store.getSnapshot().sidebarVisible, true, '旧偏好显示时侧栏应保留');
});

test('placement helpers keep the three placements distinct', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');

  const grab = (name) => {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`missing ${name}`);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error(`unbalanced ${name}`);
  };

  const factory = new Function([
    'const ENTRY_LOCATIONS = Object.freeze(["both", "sidebar", "settings"]);',
    'const DEFAULT_ENTRY_LOCATION = "both";',
    'const ENTRY_LOCATION_FIELD = "entryLocation";',
    'const SHOW_SIDEBAR_ENTRY_FIELD = "showSidebarEntry";',
    grab('normalizeEntryLocation'),
    grab('entryLocationFromLegacyFlag'),
    grab('readLegacyFlag'),
    grab('readEntryLocation'),
    grab('resolveEntryLocation'),
    grab('resolveSidebarVisible'),
    grab('resolveSettingsQuickOpen'),
    'return { resolveEntryLocation, resolveSidebarVisible, resolveSettingsQuickOpen };',
  ].join('\n'));
  const helpers = factory();

  const layers = (value, base, user) => ({ status: 'ready', value, base, user });

  // ── 三档本身的差异 ──
  const both = layers({ entryLocation: 'both' }, { entryLocation: 'both' }, {});
  assert.equal(helpers.resolveSidebarVisible(both), true, 'both 档侧栏可见');
  assert.equal(helpers.resolveSettingsQuickOpen('both'), true, 'both 档设置页可快捷打开');

  const sidebarOnly = layers({ entryLocation: 'sidebar' }, { entryLocation: 'sidebar' }, {});
  assert.equal(helpers.resolveSidebarVisible(sidebarOnly), true, 'sidebar 档侧栏可见');
  assert.equal(helpers.resolveSettingsQuickOpen('sidebar'), false, 'sidebar 档设置页不得提供快捷入口');

  const settingsOnly = layers({ entryLocation: 'settings' }, { entryLocation: 'settings' }, {});
  assert.equal(helpers.resolveSidebarVisible(settingsOnly), false, 'settings 档侧栏隐藏');
  assert.equal(helpers.resolveSettingsQuickOpen('settings'), true, 'settings 档必须能从设置页打开');

  // both 与 sidebar 侧栏一致，但设置页入口不同 —— 这是维护者要求的差异。
  assert.equal(helpers.resolveSidebarVisible(both), helpers.resolveSidebarVisible(sidebarOnly));
  assert.notEqual(helpers.resolveSettingsQuickOpen('both'), helpers.resolveSettingsQuickOpen('sidebar'));
});

test('layered resolution keeps legacy user overrides winning over synthesized base', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const grab = (name) => {
    const start = source.indexOf(`function ${name}(`);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
  };
  const factory = new Function([
    'const ENTRY_LOCATIONS = Object.freeze(["both", "sidebar", "settings"]);',
    'const DEFAULT_ENTRY_LOCATION = "both";',
    'const ENTRY_LOCATION_FIELD = "entryLocation";',
    'const SHOW_SIDEBAR_ENTRY_FIELD = "showSidebarEntry";',
    grab('normalizeEntryLocation'),
    grab('entryLocationFromLegacyFlag'),
    grab('readLegacyFlag'),
    grab('readEntryLocation'),
    grab('resolveEntryLocation'),
    'return { resolveEntryLocation };',
  ].join('\n'));
  const { resolveEntryLocation } = factory();

  // 维护者复现 (1)：config true + 用户旧覆盖 false → 侧栏必须保持隐藏。
  // base 已被合成为 both，但用户显式选过 false，旧覆盖优先。
  assert.equal(
    resolveEntryLocation({
      status: 'ready',
      value: { showSidebarEntry: false, entryLocation: 'both' },
      base: { showSidebarEntry: true, entryLocation: 'both' },
      user: { showSidebarEntry: false },
    }),
    'settings',
    '用户旧覆盖 false 必须压过基线合成的 both',
  );

  // 维护者复现 (2)：config false + 用户旧覆盖 true → 侧栏必须可见。
  assert.equal(
    resolveEntryLocation({
      status: 'ready',
      value: { showSidebarEntry: true, entryLocation: 'settings' },
      base: { showSidebarEntry: false, entryLocation: 'settings' },
      user: { showSidebarEntry: true },
    }),
    'both',
    '用户旧覆盖 true 必须压过基线合成的 settings',
  );

  // 用户显式选了新字段 → 新字段优先，旧布尔不再参与。
  assert.equal(
    resolveEntryLocation({
      status: 'ready',
      value: { entryLocation: 'sidebar' },
      base: { entryLocation: 'both' },
      user: { entryLocation: 'sidebar', showSidebarEntry: false },
    }),
    'sidebar',
    '用户显式新选择优先级最高',
  );

  // 只有基线信息（新装/未覆盖）→ 用基线档位。
  assert.equal(
    resolveEntryLocation({ status: 'ready', value: { entryLocation: 'sidebar' }, base: { entryLocation: 'sidebar' }, user: {} }),
    'sidebar',
  );

  // 基线只有旧布尔 → 翻译成等价档位（true→both，false→settings）。
  assert.equal(
    resolveEntryLocation({ status: 'ready', value: { showSidebarEntry: true }, base: { showSidebarEntry: true }, user: {} }),
    'both',
  );
  assert.equal(
    resolveEntryLocation({ status: 'ready', value: { showSidebarEntry: false }, base: { showSidebarEntry: false }, user: {} }),
    'settings',
  );

  // 全新安装（三层都没有该字段）→ 默认 both。
  assert.equal(
    resolveEntryLocation({ status: 'ready', value: {}, base: {}, user: {} }),
    'both',
    '全新安装默认 both，与旧 showSidebarEntry=true 行为一致',
  );

  // 设置不可用 → fail-open。
  assert.equal(resolveEntryLocation({ status: 'loading' }), 'both', '未就绪时 fail-open');
});
test('ready snapshot with only the legacy boolean keeps the sidebar hidden', async () => {
  // 维护者复现：{ status:"ready", value:{ showSidebarEntry:false } } 且无 user/base。
  // 旧实现的 value 兜底只找 entryLocation，找不到就回退 both，侧栏错误显示。
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const grab = (name) => {
    const start = source.indexOf(`function ${name}(`);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
  };
  const helpers = new Function([
    'const ENTRY_LOCATIONS = Object.freeze(["both", "sidebar", "settings"]);',
    'const DEFAULT_ENTRY_LOCATION = "both";',
    'const ENTRY_LOCATION_FIELD = "entryLocation";',
    'const SHOW_SIDEBAR_ENTRY_FIELD = "showSidebarEntry";',
    grab('normalizeEntryLocation'),
    grab('entryLocationFromLegacyFlag'),
    grab('readLegacyFlag'),
    grab('readEntryLocation'),
    grab('resolveEntryLocation'),
    grab('resolveSidebarVisible'),
    grab('resolveSettingsQuickOpen'),
    'return { resolveEntryLocation, resolveSidebarVisible, resolveSettingsQuickOpen };',
  ].join('\n'))();

  // 只有 value 里的旧 false，没有任何分层信息。
  const legacyHidden = { status: 'ready', value: { showSidebarEntry: false } };
  assert.equal(helpers.resolveEntryLocation(legacyHidden), 'settings', '旧 false 应翻译成 settings');
  assert.equal(helpers.resolveSidebarVisible(legacyHidden), false, '侧栏必须保持隐藏');
  assert.equal(helpers.resolveSettingsQuickOpen('settings'), true, '设置页仍要能打开');

  // 旧 true → both，两个入口都在。
  const legacyVisible = { status: 'ready', value: { showSidebarEntry: true } };
  assert.equal(helpers.resolveEntryLocation(legacyVisible), 'both');
  assert.equal(helpers.resolveSidebarVisible(legacyVisible), true);

  // 完全空的 ready 快照才用默认档位。
  assert.equal(helpers.resolveEntryLocation({ status: 'ready', value: {} }), 'both');
  // 不可用快照仍 fail-open。
  assert.equal(helpers.resolveEntryLocation({ status: 'loading' }), 'both');
});

test('Restore defaults clears both preference keys in one atomic write', async () => {
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };

  const settings = mutableSettingsScope({
    status: 'ready',
    value: { entryLocation: 'sidebar', showSidebarEntry: false },
    base: { entryLocation: 'both', showSidebarEntry: true },
    user: { entryLocation: 'sidebar', showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  let openCalls = 0;

  const plugin = await loadClient({
    jsxRuntime,
    clientDocument: {
      documentElement: { lang: 'zh-CN' },
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    reactApi: {
      useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
      // 每次渲染都让第一个 useState（卡片 open 开关）返回 true，
      // 保证多次渲染后卡片始终是展开态；其余状态用初始值。
      useState(initial, init) {
        openCalls += 1;
        if (openCalls % 3 === 1) return [true, () => {}];
        return [typeof init === "function" ? init() : initial, () => {}];
      },
    },
  });
  const { ctx, registrations } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);

  const registration = registrations.get('settings.plugin.item');
  // 卡片默认折叠，先展开再取内部控件。
  const renderExpanded = () => {
    const props = { ...registration.options.inject(), actions: { open() {} } };
    const root = registration.component(props);
    const flat = [];
    const visit = (node) => {
      if (node == null || typeof node !== "object") return;
      flat.push(node);
      const children = node.props?.children;
      for (const child of Array.isArray(children) ? children : [children]) visit(child);
      return flat;
    };
    visit(root);
    return flat;
  };

  const expanded = renderExpanded();
  const reset = expanded.find((node) => node.type === "button" && node.props?.children === "恢复默认");
  assert.ok(reset, "展开后应有「恢复默认」按钮");

  await reset.props.onClick();

  // 必须是一次原子写，而不是两次 unset。
  const mutations = settings.writes.filter(([kind]) => kind === "mutate");
  assert.equal(mutations.length, 1, "应只发生一次 mutate");
  const ops = mutations[0][1];
  assert.equal(ops.length, 2, "一次 mutate 里应清两个键");
  const cleared = ops.filter((op) => op.op === "unset").map((op) => op.path[0]).sort();
  assert.deepEqual(cleared, ["entryLocation", "showSidebarEntry"], "两个键都要清");

  // 成功后两个覆盖都消失，回到部署基线 both。
  const after = settings.scope.getSnapshot();
  assert.equal(Object.hasOwn(after.user ?? {}, "entryLocation"), false);
  assert.equal(Object.hasOwn(after.user ?? {}, "showSidebarEntry"), false);

  const flatAfter = renderExpanded();
  const seg = flatAfter.filter((node) => node.type === "button" && node.props?.role === "radio");
  assert.equal(seg.length, 3);
});

test('Restore defaults leaves both keys untouched when the atomic write fails', async () => {
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };

  const settings = mutableSettingsScope({
    status: 'ready',
    value: { entryLocation: 'sidebar', showSidebarEntry: false },
    base: { entryLocation: 'both', showSidebarEntry: true },
    user: { entryLocation: 'sidebar', showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });
  let openCalls = 0;

  const plugin = await loadClient({
    jsxRuntime,
    clientDocument: {
      documentElement: { lang: 'zh-CN' },
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    reactApi: {
      useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
      // 每次渲染都让第一个 useState（卡片 open 开关）返回 true，
      // 保证多次渲染后卡片始终是展开态；其余状态用初始值。
      useState(initial, init) {
        openCalls += 1;
        if (openCalls % 3 === 1) return [true, () => {}];
        return [typeof init === "function" ? init() : initial, () => {}];
      },
    },
  });
  const { ctx, registrations } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);

  const registration = registrations.get('settings.plugin.item');
  const flat = [];
  const visit = (node) => {
    if (node == null || typeof node !== "object") return;
    flat.push(node);
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) visit(child);
    return flat;
  };
  const render = () => {
    flat.length = 0;
    visit(registration.component({ ...registration.options.inject(), actions: { open() {} } }));
    return flat;
  };

  // 让下一次原子写失败。
  settings.state.failNextWrite();
  const reset = render().find((n) => n.type === "button" && n.props?.children === "恢复默认");
  await reset.props.onClick();

  // 两个键都还在 —— 不能出现「清掉一个、另一个残留」的半成品状态。
  const after = settings.scope.getSnapshot();
  assert.equal(after.user?.entryLocation, "sidebar", "失败时 entryLocation 保持不变");
  assert.equal(after.user?.showSidebarEntry, false, "失败时 showSidebarEntry 保持不变");
});

/**
 * 渲染设置卡片并返回可搜索的节点平面表。
 * 用 useState 让第一个状态（卡片 open 开关）恒为 true，避免依赖点击展开。
 */
async function renderSettingsCard(settings) {
  let openCalls = 0;
  const jsxRuntime = {
    jsx(type, props) { return { type, props }; },
    jsxs(type, props) { return { type, props }; },
  };
  const plugin = await loadClient({
    jsxRuntime,
    clientDocument: {
      documentElement: { lang: 'zh-CN' },
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
    },
    reactApi: {
      useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
      useState(initial, init) {
        openCalls += 1;
        if (openCalls % 3 === 1) return [true, () => {}];
        return [typeof init === "function" ? init() : initial, () => {}];
      },
    },
  });
  const { ctx, registrations } = clientContext({
    settingsScope: { bind: () => settings.scope },
  });
  plugin.apply(ctx);

  const registration = registrations.get('settings.plugin.item');
  const flat = [];
  const visit = (node) => {
    if (node == null || typeof node !== "object") return;
    flat.push(node);
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) visit(child);
    return flat;
  };
  visit(registration.component({ ...registration.options.inject(), actions: { open() {} } }));
  return flat;
}

test('legacy scope without mutate resets a legacy-only override', async () => {
  // 复现 @deepseek-ai/dsh-client-ui-settings@0.1.1-rc.2：只有 set/unset。
  const settings = mutableLegacySettingsScope({
    status: 'ready',
    value: { showSidebarEntry: false },
    base: { showSidebarEntry: true },
    user: { showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });

  const nodes = await renderSettingsCard(settings);
  const reset = nodes.find((n) => n.type === "button" && n.props?.children === "恢复默认");
  assert.ok(reset, "应有「恢复默认」按钮");

  await reset.props.onClick();

  // 只有 showSidebarEntry 一个覆盖：必须恰好写一次，且不能顺手多清 entryLocation。
  assert.deepEqual(settings.writes, [["unset", "showSidebarEntry"]], "只清实际存在的那个键");

  // 覆盖清空，解析回到部署基线（base.showSidebarEntry=true → both）。
  const after = settings.scope.getSnapshot();
  assert.equal(Object.hasOwn(after.user ?? {}, "showSidebarEntry"), false, "旧布尔覆盖应被清掉");
});

test('legacy scope without mutate clears both keys and restores the deployment base', async () => {
  const settings = mutableLegacySettingsScope({
    status: 'ready',
    value: { entryLocation: 'sidebar', showSidebarEntry: false },
    base: { entryLocation: 'both', showSidebarEntry: true },
    user: { entryLocation: 'sidebar', showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });

  const nodes = await renderSettingsCard(settings);
  const reset = nodes.find((n) => n.type === "button" && n.props?.children === "恢复默认");
  await reset.props.onClick();

  const unsettled = settings.writes.filter(([k]) => k === "unset").map(([, f]) => f);
  assert.deepEqual(
    [...unsettled].sort(),
    ["entryLocation", "showSidebarEntry"],
    "两个键都要清",
  );

  // 顺序：先清旧布尔，再清新字段 —— 避免中间态让旧值重新生效。
  assert.equal(unsettled[0], "showSidebarEntry", "应先清 showSidebarEntry");
  assert.equal(unsettled[1], "entryLocation", "再清 entryLocation");

  const after = settings.scope.getSnapshot();
  assert.equal(Object.hasOwn(after.user ?? {}, "entryLocation"), false);
  assert.equal(Object.hasOwn(after.user ?? {}, "showSidebarEntry"), false);
});

test('legacy scope keeps the original placement when a reset write fails', async () => {
  const settings = mutableLegacySettingsScope({
    status: 'ready',
    value: { entryLocation: 'sidebar', showSidebarEntry: false },
    base: { entryLocation: 'both', showSidebarEntry: true },
    user: { entryLocation: 'sidebar', showSidebarEntry: false },
    writable: true,
    mode: 'host',
    revision: 1,
  });

  const nodes = await renderSettingsCard(settings);
  const reset = nodes.find((n) => n.type === "button" && n.props?.children === "恢复默认");

  // 让第一次 unset（showSidebarEntry）失败。
  settings.state.failOn = "showSidebarEntry";
  await reset.props.onClick();

  // 失败发生在第一笔，用户文档应原样保留。
  const after = settings.scope.getSnapshot();
  assert.equal(after.user?.entryLocation, "sidebar", "失败时 entryLocation 不变");
  assert.equal(after.user?.showSidebarEntry, false, "失败时 showSidebarEntry 不变");
});

test('会话选择器只投影 Host ids 中的元数据，主视图不唯一时不推测当前会话', async () => {
  const plugin = await loadClient();
  const { ctx, registrations } = clientContext();
  let snapshot;
  ctx.sessions.list.getSnapshot = () => snapshot;
  plugin.apply(ctx);
  const props = registrations.get('shell.overlay').options.inject();
  for (const missing of [undefined, { phase: 'pending', ids: [] }, { phase: 'ready', byId: {} }]) {
    snapshot = missing;
    assert.equal(props.sessionOptions(), null);
  }
  const a = {
    id: 'a', title: 'Same', updatedAt: 42, retainedBy: { mainView: 1 }, cwd: '/private',
    get projectionValues() { throw new Error('no projections'); },
  };
  const b = { id: 'b', title: 'Same', origin: 'subagent', parentId: 'a' };
  snapshot = {
    phase: 'ready', ids: ['a', 'b', 'a', 'unknown', 'mismatch'],
    byId: { a, b, mismatch: { id: 'unexpected' }, retained: { ...b, id: 'retained' } },
    get projectionsBySession() { throw new Error('no session content'); },
  };
  assert.deepEqual(props.sessionOptions(), { current: 'a', items: [
    { id: 'a', title: 'Same', updatedAt: 42, origin: null },
    { id: 'b', title: 'Same', updatedAt: null, origin: 'subagent' },
  ] });
  b.retainedBy = { mainView: 1 };
  assert.equal(props.sessionOptions().current, null);
  snapshot.ids = [];
  assert.deepEqual(props.sessionOptions(), { current: null, items: [] });
});
