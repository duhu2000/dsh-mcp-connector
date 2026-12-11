import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function section(start, end) {
  const from = script.indexOf(start);
  const to = script.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return script.slice(from, to);
}

function panel({ hidden = false, supportsEvents = true } = {}) {
  const document = Object.assign(new EventTarget(), { hidden });
  const window = new EventTarget();
  const streams = [];
  const refreshes = [];
  const lifecycleCalls = [];
  const timers = new Map();
  let now = 0;
  let nextTimer = 0;

  class MockEventSource extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    closeCount = 0;

    constructor(url) {
      super();
      assert.equal(url, '/mcp-connector/events');
      streams.push(this);
    }

    close() {
      this.closeCount++;
      this.readyState = MockEventSource.CLOSED;
    }

    emit(type, data) {
      if (type === 'ready' && this.readyState !== MockEventSource.CLOSED) this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event(type), { data }));
    }
  }

  const context = vm.createContext({
    document, window, view: 'market', nativePanelScroll: null,
    EventSource: supportsEvents ? MockEventSource : undefined,
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async loadMarket({ checkHealth, background }) { refreshes.push({ checkHealth, background }); },
    async refreshOpenToolDetail() {},
    saveViewState() { lifecycleCalls.push('save'); },
    explorerDetailSequence: 0,
    notifyDetailState(open) { lifecycleCalls.push(open); },
  });
  vm.runInContext(section('  let statusEventSource =', '  async function refreshOpenToolDetail('), context);
  vm.runInContext(section('  function scheduleStatusRefresh()', '  function refresh()'), context);
  vm.runInContext('connectStatusEvents()', context);

  return {
    streams, refreshes, lifecycleCalls,
    openStreams() { return streams.filter(source => source.readyState !== MockEventSource.CLOSED); },
    visibility(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    page(type, persisted) {
      window.dispatchEvent(Object.assign(new Event(type), { persisted }));
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        await timer.callback();
      }
      now = end;
    },
  };
}

test('a panel opened in the background connects only when visible', async () => {
  const ui = panel({ hidden: true });
  assert.equal(ui.streams.length, 0);
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 0);

  ui.visibility(false);
  const [foreground] = ui.openStreams();
  assert.ok(foreground);
  foreground.emit('ready');
  await ui.advance(2000);
  assert.deepEqual(ui.refreshes, [{ checkHealth: false, background: true }]);
});

test('hiding closes the stream and cancels already queued status work', async () => {
  const ui = panel();
  const [foreground] = ui.openStreams();
  foreground.emit('ready');

  ui.visibility(true);
  assert.equal(foreground.closeCount, 1);
  assert.equal(ui.openStreams().length, 0);
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 0);

  ui.visibility(false);
  const [resumed] = ui.openStreams();
  assert.notEqual(resumed, foreground);
  foreground.emit('ready');
  foreground.emit('status', '{"type":"catalog"}');
  foreground.emit('error');
  await ui.advance(500);
  assert.equal(ui.refreshes.length, 0);
  assert.deepEqual(ui.openStreams(), [resumed]);

  resumed.emit('ready');
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 1);
});

test('each foreground transition opens one fresh stream and refreshes once after ready', async () => {
  const ui = panel();
  ui.page('pageshow', false);
  assert.equal(ui.streams.length, 1);
  ui.streams[0].emit('ready');
  await ui.advance(200);
  assert.equal(ui.refreshes.length, 1);

  for (let cycle = 1; cycle <= 3; cycle++) {
    ui.visibility(true);
    assert.equal(ui.openStreams().length, 0);
    ui.visibility(false);
    ui.visibility(false);
    assert.equal(ui.streams.length, cycle + 1);
    assert.equal(ui.openStreams().length, 1);
    ui.streams.at(-1).emit('ready');
    await ui.advance(2000);
    assert.equal(ui.refreshes.length, cycle + 1);
  }
});

test('a stalled foreground stream falls back to a refresh, then catches up when it connects', async () => {
  const ui = panel({ hidden: true });
  ui.visibility(false);
  const [foreground] = ui.openStreams();
  await ui.advance(900);
  assert.equal(ui.refreshes.length, 0);
  await ui.advance(400);
  assert.equal(ui.refreshes.length, 1);

  foreground.emit('ready');
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 2);
  assert.equal(ui.openStreams().length, 1);
});

test('foreground refresh still runs when EventSource is unavailable', async () => {
  const ui = panel({ hidden: true, supportsEvents: false });
  ui.visibility(false);
  await ui.advance(200);
  assert.equal(ui.streams.length, 0);
  assert.equal(ui.refreshes.length, 1);
});

test('pagehide releases the stream and a cached page restore reconnects once', async () => {
  const ui = panel({ hidden: true });
  ui.visibility(false);
  const [first] = ui.openStreams();
  ui.page('pagehide', true);
  assert.deepEqual(ui.lifecycleCalls, ['save', false]);
  assert.equal(first.closeCount, 1);
  assert.equal(ui.openStreams().length, 0);
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 0);

  ui.page('pageshow', true);
  assert.equal(ui.streams.length, 2);
  ui.visibility(false);
  assert.equal(ui.streams.length, 2);
  const [restored] = ui.openStreams();
  restored.emit('ready');
  await ui.advance(2000);
  assert.equal(ui.refreshes.length, 1);

  // A native reconnect on the same EventSource still catches up on missed status.
  restored.emit('ready');
  await ui.advance(200);
  assert.equal(ui.refreshes.length, 2);
});
