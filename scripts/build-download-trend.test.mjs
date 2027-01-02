import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateDays,summarize,render} from './build-download-trend.mjs';
test('reject gaps, duplicates and invalid counts without substituting zero',()=>{
 for(const rows of [[],[{day:'2026-01-01',downloads:-1}],[{day:'2026-01-01',downloads:1.5}],[{day:'2026-01-01',downloads:1},{day:'2026-01-01',downloads:2}]])assert.throws(()=>validateDays(rows,'2026-01-01','2026-01-02'));
});
test('sort dates and aggregate exact daily counts',()=>{
 const rows=validateDays([{day:'2026-01-02',downloads:3},{day:'2026-01-01',downloads:2}],'2026-01-01','2026-01-02');
 assert.equal(summarize(rows).total,5);assert.equal(summarize(rows).cumulative[1].value,5);
 assert.ok(!render(rows).includes('NaN'));
});
test('seven-day periods do not overlap',()=>{
 const rows=Array.from({length:90},(_,i)=>({day:new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10),downloads:1}));
 const s=summarize(rows);assert.equal(s.total,90);assert.equal(s.last30,30);assert.equal(s.weeks.length,12);assert.ok(s.weeks.every(w=>w.value===7));
});
test('chart shows Chinese cumulative totals and the real cutoff without a recent-period panel',()=>{
 const svg=render([{day:'2026-01-01',downloads:2},{day:'2026-01-02',downloads:3}]);
 assert.match(svg,/累计下载 5 次/);assert.match(svg,/2026-01-02/);
 assert.match(svg,/不等于独立用户数/);assert.doesNotMatch(svg,/Recent downloads|Last 30 days|近期下载/);
});

test('English and Chinese charts plot the same daily totals and UTC range', () => {
  const rows = [
    { day: '2026-12-30', downloads: 1234 },
    { day: '2026-12-31', downloads: 0 },
    { day: '2027-01-01', downloads: 11 },
  ];
  const zh = render(rows);
  const en = render(rows, 'en');
  assert.match(zh, /累计下载 1,245 次/);
  assert.match(en, /<title[^>]*>MCP Connector · Cumulative npm downloads<\/title>/);
  assert.match(en, /<desc[^>]*>[^<]*1,245[^<]*<\/desc>/);
  assert.match(en, />1,245 total downloads</);
  assert.match(en, /2026-12-30 to 2027-01-01 \(UTC\)/);
  assert.match(en, /npm Downloads API/);
  assert.match(en, /unique users, successful installations or connector calls/);
  assert.doesNotMatch(en, /\p{Script=Han}|NaN|undefined|Last 30 days/iu);
  const paths = svg => svg.match(/<path [^>]+>/g);
  assert.ok(paths(zh).length > 1);
  assert.deepEqual(paths(en), paths(zh));
});

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('both published SVGs use the same npm daily snapshot', () => {
  const { days } = JSON.parse(read('docs/metrics/npm-downloads.json'));
  assert.ok(read('docs/metrics/npm-downloads.svg') === render(days), 'Chinese chart is out of sync');
  assert.ok(read('docs/metrics/npm-downloads.en.svg') === render(days, 'en'), 'English chart is out of sync');
});

test('each README links its localized chart to the shared download data', () => {
  const repo = 'duhu2000/dsh-mcp-connector';
  const link = 'https://github.com/' + repo + '/blob/main/docs/metrics/npm-downloads.json';
  for (const [readme, alt, file] of [
    ['README.md', 'npm 累计下载趋势', 'npm-downloads.png'],
    ['README.en.md', 'Cumulative npm downloads', 'npm-downloads.en.png'],
  ]) {
    const url = 'https://raw.githubusercontent.com/' + repo + '/main/docs/metrics/' + file;
    assert.ok(read(readme).includes('[![' + alt + '](' + url + ')](' + link + ')'), readme);
  }
});

test('Chinese and English download charts have distinct PNG content', () => {
  const zh = readFileSync(new URL('../docs/metrics/npm-downloads.png', import.meta.url));
  const en = readFileSync(new URL('../docs/metrics/npm-downloads.en.png', import.meta.url));
  for (const png of [zh, en]) {
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.ok(!zh.equals(en), 'Chinese and English chart PNGs are identical');
});
