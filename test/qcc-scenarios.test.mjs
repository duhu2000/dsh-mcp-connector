import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listCatalog, loadBundledCatalog } from '../lib/catalog.js';
import { normalizeConnectorDescriptor } from '../lib/schema.js';
import { renderScenarioGuide } from '../scripts/sync-qcc-scenarios.mjs';
import { listPromptVariables } from '../lib/prompts.js';

const bundled = loadBundledCatalog();
const cards = bundled.filter(card => card.prompts.some(p => p.scenario));
const samples = cards.flatMap(c => c.prompts);
const page = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const docs = readFileSync(new URL('../docs/tutorials/QCC-SCENARIOS.md', import.meta.url), 'utf8');
const block = (a, b) => page.slice(page.indexOf(a), page.indexOf(b, page.indexOf(a)));
const market = new Function('searchQuery', block('  function scenarioScore(', '  const CATEGORIES =') +
  '; return { matchesSearch, rankScenarios };');

test('QCC scenarios cover 36 original tasks and one independent identity check', () => {
  assert.deepEqual(cards.map(c => [c.id, c.prompts.length]),
    [['qcc-company', 27], ['qcc-legal', 4], ['qcc-tender', 3], ['qcc-document', 3]]);
  assert.deepEqual(samples.map(p => p.scenario.id).sort(),
    [...Array.from({length:36}, (_,i) => 'P' + String(i + 1).padStart(2, '0')), 'X01']);
  for (const card of cards) for (const p of card.prompts) {
    const r = p.scenario;
    assert.ok(card.servers.some(s => s.serverKey === p.server));
    assert.equal(r.serverName, card.servers.find(s => s.serverKey === p.server).serverName);
    assert.ok(r.tools.length && r.success && r.input && r.question && r.aliases.length);
    assert.match(r.path, /^\/(?:data\/qcc-[a-z]+\/get_[a-z_]+|legal\/qcc-legal-(?:case|regulation)\/get_[a-z_]+|tender\/qcc-tender\/search_[a-z_]+|doc(?:#doc-local|\/examples\/parse_document))$/);
    assert.ok(p.server.startsWith('document') || r.tools.includes(r.path.split('/').at(-1)));
    assert.ok(docs.includes('utm_content=' + r.id) && docs.includes(p.text));
    const vars = listPromptVariables(p.text);
    assert.ok(vars.length > 0);
    for (const key of vars) assert.ok([...card.promptVariables, ...(p.variables || [])].some(v => v.name === key));
    const search = market(r.question);
    assert.ok(search.matchesSearch(card));
    assert.equal(search.rankScenarios(card.prompts, r.question)[0].scenario.id, r.id);
  }
});

test('QCC tasks are discoverable by keywords and longer queries. Original order is stable', () => {
  for (const [query, id] of [
    ['追觅最近一次工商变更是什么？', 'P01'], ['变更前后', 'P01'], ['认缴出资', 'P02'],
    ['股东结构', 'P02'], ['同名公司', 'X01'], ['新闻舆情', 'P18'], ['get_key_personnel','P04'],
    ['查询失信被执行人信息','P08'], ['查询历史失信被执行人信息','P21'], ['历史失信','P21'], ['法条原文','P28'], ['权威案例','P30'], ['拟建项目','P32'],
    ['企业招投标','P33'], ['在线文档','P34'], ['对话附件','P35'], ['本机文件','P36'],
  ]) {
    const card = cards.find(c => c.prompts.some(p => p.scenario.id === id));
    const search = market(query);
    assert.ok(search.matchesSearch(card), query);
    assert.equal(search.rankScenarios(card.prompts,query)[0].scenario.id, id, query);
    assert.ok(listCatalog(bundled,{ keyword: query }).includes(card), query);
  }
  assert.equal(cards[0].prompts[0].scenario.id, 'P01');
  assert.equal(cards.some(market('三国 CPI').matchesSearch), false);
});

test('Only the bundled QCC data can expose QCC links, even if an override copies the same id', () => {
  const raw = JSON.parse(readFileSync(new URL('../catalog/catalog.json', import.meta.url))).connectors[0];
  const override = normalizeConnectorDescriptor(raw);
  assert.ok(override.prompts.every(p => !p.scenario));
  assert.equal(market('认缴出资').matchesSearch(override), false);
  const other = bundled.find(c => c.id === 'wind-stock-data');
  assert.ok(market('Wind').matchesSearch(other));
  assert.ok(other.prompts.every(p => !p.scenario));
});

test('Prompt preparation requires the actual subject, keeps original context and never sends it to a URL', () => {
  const card = cards[0];
  const ui = new Function('detailConnector','t','$','esc',block('  function promptVariableNames(', '  function renderPromptPage(') +
    block('  function renderResolvedPrompt(', '  function openPromptForm(') +
    '; return {scenarioDraft, scenarioHtml, promptNeedsInput};')(card, s => s, () => ({value:'local-note-123'}), String);
  const p = card.prompts[0];
  assert.ok(ui.promptNeedsInput(p));
  assert.throws(() => ui.scenarioDraft(p, {}));
  const draft = ui.scenarioDraft(p, {company:'Example Co'});
  assert.match(draft, /Example Co/);
  assert.match(draft, /local-note-123/);
  assert.doesNotMatch(draft, /小米|\{\{company/);
  const link = new URL(ui.scenarioHtml(p).match(/href="([^"]+)"/)[1]);
  assert.equal(link.origin, 'https://agent.qcc.com');
  assert.equal(link.searchParams.get('utm_content'), 'P01');
  assert.equal(link.searchParams.get('utm_source'), 'dsh_mcp_connector');
  assert.doesNotMatch(link.href, /local-note|Example/);
});

test('The market stays provider neutral and the chooser only renders the selected connector', () => {
  assert.deepEqual([...page.matchAll(/<button data-view="([^"]+)"/g)].map(m => m[1]), ['market', 'installed', 'tools']);
  assert.doesNotMatch(page, /qcc-shelf|tab-scenarios|data-qcc-all|企查查场景|QCC scenarios/);
  const ui = new Function('t', 'esc', block('  function scenarioScore(', '  const CATEGORIES =') +
    '; return {scenarioButton, scenarioTile, scenarioMatches};')((s, vars) => s.replace('{count}', vars?.count), String);
  const picks = (card, query = '') => ui.scenarioMatches(card.prompts, query).map(p => p.scenario.id);
  for (const c of bundled) {
    const button = ui.scenarioButton(c.id, c.prompts);
    if (cards.includes(c)) {
      assert.match(button, new RegExp('查看 ' + c.prompts.length + ' 个使用场景'));
      assert.equal(picks(c).length, c.prompts.length);
      assert.ok(c.prompts.every(p => ui.scenarioTile(p).includes('data-scenario-pick="' + p.scenario.id + '"')));
    } else {
      assert.equal(button, '');
      assert.deepEqual(picks(c), []);
    }
  }
  assert.deepEqual(picks(cards[3]), ['P34','P35','P36']);
  assert.deepEqual(picks(cards[1], '曾用名'), []);
  assert.deepEqual(picks(cards[0], '三国 CPI'), []);
  assert.equal(picks(cards[0], '查询历史失信被执行人信息')[0], 'P21');
  assert.deepEqual(picks(cards[0], '<img onerror=x>'), []);
});

test('Installed scenarios cannot switch to a different service after a workspace or connection change', () => {
  const selected = cards[0].prompts[0];
  const row = { key: 'installed-A', prompts: [selected] };
  const items = [row];
  const canUse = new Function('installedItems', block('  function installedScenarioAvailable(', '  function openScenarioBrowser(')
    + '; return installedScenarioAvailable;')(items);
  assert.ok(canUse(row.key, selected));
  assert.ok(!canUse('other-key', selected));
  assert.ok(!canUse(row.key, cards[0].prompts[1]));
  row.enabled = false;
  assert.ok(!canUse(row.key, selected));
  items.length = 0;
  assert.ok(!canUse(row.key, selected));
});

test('Document templates name the right service even for identical tool names', () => {
  const ui = new Function('t', '$', 'esc', block('  function scenarioTools(', '  function scenarioHtml(') +
    ';return scenarioTools;')(s => s, () => ({}), String);
  const names = cards.find(c => c.id === 'qcc-document').prompts.map(p => ui(p.scenario));
  assert.match(names[0], /^qcc-document \/ parse_document/);
  assert.match(names[1], /^qcc-document-mcp \/ parse_document/);
  assert.equal(names[1], names[2]);
  assert.match(docs, /原会话附件不会随草稿带入/);
});

test('The generated guide preserves LF and CRLF and still detects stale scenario content', () => {
  for (const eol of ['\n', '\r\n']) {
    const expected = docs.replace(/\r?\n/g, eol);
    const stale = expected.replace('### P01 · 企业最新工商变更', '### P01 · stale');
    assert.notEqual(stale, expected);
    assert.equal(renderScenarioGuide(expected), expected);
    assert.equal(renderScenarioGuide(stale), expected);
  }
});
