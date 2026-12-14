import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadBundledCatalog, scenarioGuideUrl } from '../lib/catalog.js';

export function renderScenarioGuide(existing) {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const marker = '<!-- qcc-cases:start -->';
  const end = '<!-- qcc-cases:end -->';
  const lines = [marker];
  const code = value => '`' + value + '`';
  for (const card of loadBundledCatalog()) {
    const prompts = card.prompts.filter(p => p.scenario && card.auth.issuer === 'https://agent.qcc.com');
    if (!prompts.length) continue;
    lines.push('', '<a id="' + card.id + '"></a>', '## ' + card.name, '');
    for (const p of prompts) {
      const r = p.scenario;
      const url = scenarioGuideUrl(card, r, 'github');
      lines.push('<a id="' + r.id.toLowerCase() + '"></a>', '### ' + r.id + ' · ' + p.title,
        '', r.question, '', '> ' + p.text, '',
        '- **工具** ' + code(r.serverName) + ' / ' + r.tools.map(code).join(' → ') + ' · [查看企查查说明](' + url + ')',
        '- **输入** ' + r.input, '- **核验** ' + r.success, '');
    }
  }
  if (lines.length === 1 || !existing.includes(marker) || !existing.includes(end)) throw Error('Missing scenarios or section markers');
  return existing.slice(0, existing.indexOf(marker)) + lines.join(eol) + eol + existing.slice(existing.indexOf(end));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = new URL('../docs/tutorials/QCC-SCENARIOS.md', import.meta.url);
  const existing = readFileSync(target, 'utf8');
  const next = renderScenarioGuide(existing);
  if (process.argv.includes('--check')) {
    if (next !== existing) throw Error('Run node scripts/sync-qcc-scenarios.mjs to refresh the QCC guide.');
  } else if (next !== existing) writeFileSync(target, next);
}
