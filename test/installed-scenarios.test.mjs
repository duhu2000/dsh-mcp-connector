import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installedScenarioFields, loadBundledCatalog, mergeCatalog } from '../lib/catalog.js';
import { normalizeConnectorDescriptor } from '../lib/schema.js';
import { connectionVisibleInWorkspace } from '../lib/connection-scopes.js';

const cards = loadBundledCatalog();
function fixture(id = 'qcc-company', key = 'company') {
  const card = cards.find(c => c.id === id);
  const server = card.servers.find(s => s.serverKey === key);
  const record = { ...server, connectorId: id, key: id + '-' + key, kind: 'oauth',
    auth: { mode: 'oauth' }, enabled: true, name: 'Renamed connection' };
  const context = { includeScenarios: true, visibleInWorkspace: true, issuer: card.auth.issuer,
    authorizedResources: [server.oauthResource ?? server.url] };
  return { card, record, context };
}

test('Installed scenarios map each service row to its own templates, including same-named document tools', () => {
  const expected = {
    company: ['P01','P02','P03','P04','P05','P06','X01'],
    risk: ['P07','P08','P09','P10'],
    ipr: ['P11','P12','P13','P14'],
    operation: ['P15','P16','P17','P18'],
    history: ['P19','P20','P21','P22'],
    executive: ['P23','P24','P25','P26'],
    regulation: ['P27','P28'], case: ['P29','P30'], tender: ['P31','P32','P33'],
    document: ['P34'], 'document-local': ['P35','P36'],
  };
  for (const [key, ids] of Object.entries(expected)) {
    const c = cards.find(card => card.prompts.some(p => p.scenario && p.server === key));
    const { card, record, context } = fixture(c.id, key);
    const fields = installedScenarioFields(card, record, context);
    assert.deepEqual(Object.keys(fields).sort(), ['promptVariables', 'prompts', 'serverKey']);
    assert.equal(fields.serverKey, key);
    assert.deepEqual(fields.prompts.map(p => p.scenario.id).sort(), ids);
    assert.ok(fields.prompts.every(p => p.server === key && p.scenario.serverName === record.serverName));
    assert.deepEqual(fields.promptVariables, card.promptVariables);
  }
});

test('Installed scenarios require explicit opt-in and respect global, project and mixed scopes', () => {
  const {card, record, context} = fixture();
  for (const includeScenarios of [undefined, 'true', 1, false]) {
    assert.deepEqual(installedScenarioFields(card, record, {...context, includeScenarios}), {});
  }
  for (const [global, projects, workspace, accepted] of [
    [true, [], undefined, true], [true, ['a'], 'b', true], [false, ['a', 'b'], 'b', true],
    [false, ['a'], 'b', false], [false, ['a'], undefined, false],
  ]) {
    const visibleInWorkspace = connectionVisibleInWorkspace({connectionKey: record.key, global, projects}, workspace);
    const fields = installedScenarioFields(card, record, {...context, visibleInWorkspace});
    assert.equal(Boolean(fields.prompts), accepted);
  }
});

test('No template association for hidden, overridden, unrelated, disabled or incorrectly authorized rows', () => {
  const {card, record, context} = fixture();
  const [hidden] = mergeCatalog([[card]], new Map([[card.id, {published: false}]]));
  const override = normalizeConnectorDescriptor(card);
  for (const other of [undefined, hidden, override, cards.find(c => c.id === 'qcc-legal')]) {
    assert.deepEqual(installedScenarioFields(other, record, context), {});
  }
  for (const patch of [
    {enabled:false}, {pendingAuthorization:true}, {kind:'manual'}, {kind:'json'}, {oauthDiscovery:{}},
    {auth:{mode:'bearer'}}, {connectorId:'__custom__'}, {serverName:'qcc-risk'}, {serverKey:'risk'},
    {url:'https://example.org/mcp/company/stream'}, {transport:'sse'},
  ]) {
    assert.deepEqual(installedScenarioFields(card, {...record, ...patch}, context), {});
  }
  for (const patch of [{issuer:'https://example.org'}, {authorizedResources:[]}, {authorizedResources:[card.servers[1].url]}]) {
    assert.deepEqual(installedScenarioFields(card, record, {...context, ...patch}), {});
  }
});

test('A migrated row must match exactly one server, including the local document command', () => {
  const {card,record,context} = fixture('qcc-document', 'document-local');
  const legacy = {...record, serverKey: undefined};
  assert.equal(installedScenarioFields(card, legacy, context).serverKey, 'document-local');
  const ambiguous = {...card, servers: [...card.servers, card.servers.find(s => s.serverKey === record.serverKey)]};
  assert.deepEqual(installedScenarioFields(ambiguous, legacy, context), {});
  for (const patch of [{command:'other'}, {args:['other']}, {env:{EXAMPLE:'abc'}}, {cwd:'/other'}, {oauthTokenEnv:undefined}]) {
    assert.deepEqual(installedScenarioFields(card, {...record, ...patch}, context), {});
  }
});
