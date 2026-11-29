#!/usr/bin/env node

import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PACKAGE_NAME = 'dsh-mcp-connector';
const REPOSITORY_URL = 'https://github.com/duhu2000/dsh-mcp-connector';
const ISSUE_MARKER = '<!-- external-directory-sync-monitor -->';
const ISSUE_TITLE = 'External directory metadata is out of sync';

export const DEFAULT_TARGETS = [
  {
    id: 'awesome-dsh-plugin',
    label: 'awesome-dsh-plugin / DSH Market upstream',
    url: 'https://awesome-dsh-plugin.com/plugins.json',
    parser: 'awesome',
  },
  {
    id: 'dshopen',
    label: 'Open Plugin Market (dshopen)',
    url: 'https://dshopen.org/index.json',
    parser: 'dshopen',
  },
  {
    id: 'dshfind',
    label: 'dshfind',
    url: 'https://api.dshfind.com/v1/plugins/duhu2000/dsh-mcp-connector',
    parser: 'dshfind',
  },
  {
    id: 'dsh-directory',
    label: 'DSH Directory',
    url: 'https://dsh.directory/plugins/duhu2000/dsh-mcp-connector',
    parser: 'json-ld',
  },
  {
    id: 'dsh-pub',
    label: 'dsh.pub',
    url: 'https://dsh.pub/en/plugins/dsh-mcp-connector/',
    parser: 'json-ld',
  },
  {
    id: 'dshbase',
    label: 'dshbase',
    url: 'https://www.dshbase.com/plugins/dsh-mcp-connector/',
    parser: 'dshbase',
  },
];

function normalizeVersion(value) {
  if (typeof value !== 'string' || value.length > 80) return null;
  const match = value.trim().match(/^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  return match?.[1] ?? null;
}

const timestamp = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

function normalizeTimestamp(value) {
  return typeof value === 'string' ? value.match(timestamp)?.[0] : undefined;
}

class HttpFailure extends Error {
  constructor(status) {
    super('HTTP request failed');
    this.status = status;
  }
}

const failureMessages = {
  timeout: 'Request timed out',
  network: 'Network request failed',
  json: 'Invalid JSON response',
  other: 'Directory check failed',
};

function requestFailure(error) {
  if (error instanceof HttpFailure && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    return `HTTP ${error.status}`;
  }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') {
    return failureMessages.timeout;
  }
  if (error instanceof SyntaxError) return failureMessages.json;
  if (error instanceof TypeError) return failureMessages.network;
  return failureMessages.other;
}

function normalizeRepository(value) {
  return String(value ?? '')
    .trim()
    .replace(/^git\+/, '')
    .replace(/\.git$/i, '')
    .replace(/\/$/, '')
    .toLowerCase();
}

export function parseAwesome(payload) {
  const plugins = Array.isArray(payload) ? payload : payload?.plugins;
  if (!Array.isArray(plugins)) return { observedVersion: null, detail: 'plugins.json has no plugins array' };
  const expectedRepository = normalizeRepository(REPOSITORY_URL);
  const plugin = plugins.find((candidate) => candidate?.name === PACKAGE_NAME
    || normalizeRepository(candidate?.url ?? candidate?.repository) === expectedRepository);
  if (!plugin) return { observedVersion: null, detail: 'connector entry is missing' };
  return {
    observedVersion: normalizeVersion(plugin.version),
    npmPublished: plugin.npm === PACKAGE_NAME,
    detail: `catalog updated ${normalizeTimestamp(payload?.updated) ?? 'unknown'}`,
  };
}

export function parseDshfind(payload) {
  const install = payload?.install ?? {};
  return {
    observedVersion: normalizeVersion(install.pkg_version),
    npmPublished: install.npm_published === true && install.pkg_name === PACKAGE_NAME,
    detail: `last synced ${normalizeTimestamp(payload?.last_synced_at ?? payload?.as_of) ?? 'unknown'}`,
  };
}

export function parseDshopen(payload) {
  if (payload?.format !== 1) {
    const format = payload?.format;
    const label = Number.isSafeInteger(format) ? format : format == null ? 'missing' : 'unknown';
    return { observedVersion: null, detail: `unsupported index format: ${label}` };
  }
  const plugins = payload?.plugins;
  if (!Array.isArray(plugins)) return { observedVersion: null, detail: 'index.json has no plugins array' };
  const plugin = plugins.find((candidate) => candidate?.name === PACKAGE_NAME);
  if (!plugin) return { observedVersion: null, detail: 'connector entry is missing' };
  const release = Array.isArray(plugin.versions) ? plugin.versions[0] : null;
  let officialRegistry = false;
  try {
    const registry = new URL(release?.source?.registry);
    officialRegistry = registry.origin === 'https://registry.npmjs.org'
      && registry.username === ''
      && registry.password === ''
      && registry.pathname === '/'
      && registry.search === ''
      && registry.hash === '';
  } catch {
    officialRegistry = false;
  }
  const npmPublished = release?.source?.type === 'npm' && officialRegistry;
  const sourceState = npmPublished ? 'present' : release?.source ? 'invalid' : 'missing';
  return {
    observedVersion: normalizeVersion(release?.version),
    npmPublished,
    detail: `format ${payload.format} index; npm source ${sourceState}`,
  };
}

export function parseJsonLdPage(text) {
  const html = String(text ?? '');
  const repositoryMarker = 'duhu2000/dsh-mcp-connector';
  if (!html.toLowerCase().includes(repositoryMarker)) {
    return { observedVersion: null, detail: 'connector identity is missing from the page' };
  }
  const structuredVersion = html.match(/"version"\s*:\s*"v?([^"\s]+)"/i)?.[1];
  const fieldVersion = html.match(/<dt[^>]*>Version<\/dt>\s*<dd[^>]*>v?([^<\s]+)<\/dd>/i)?.[1];
  const hasCanonicalNpmLink = html.includes(`npmjs.com/package/${PACKAGE_NAME}`);
  return {
    observedVersion: normalizeVersion(structuredVersion ?? fieldVersion),
    npmPublished: hasCanonicalNpmLink,
    detail: hasCanonicalNpmLink
      ? 'public plugin page'
      : 'page omits the canonical npm package link',
  };
}

export function parseDshbasePage(text) {
  const html = String(text ?? '');
  const releaseVersion = html.match(/dsh-mcp-connector\/releases\/tag\/v([^"'<\s]+)/i)?.[1];
  const deniesNpm = /not published to npm/i.test(html);
  return {
    observedVersion: normalizeVersion(releaseVersion),
    npmPublished: !deniesNpm && html.includes(`npmjs.com/package/${PACKAGE_NAME}`),
    detail: deniesNpm ? 'page incorrectly says the package is not published to npm' : 'public plugin page',
  };
}

export function assessTarget({ target, canonicalVersion, parsed, error }) {
  if (error) {
    return {
      id: target.id,
      label: target.label,
      url: target.url,
      trackingUrl: target.trackingUrl,
      status: 'unavailable',
      expectedVersion: canonicalVersion,
      observedVersion: null,
      detail: requestFailure(error),
    };
  }

  if (!parsed?.observedVersion) {
    return {
      id: target.id,
      label: target.label,
      url: target.url,
      trackingUrl: target.trackingUrl,
      status: 'missing',
      expectedVersion: canonicalVersion,
      observedVersion: null,
      detail: parsed?.detail ?? 'version is not exposed',
    };
  }

  const versionMatches = parsed.observedVersion === canonicalVersion;
  const npmInvalid = parsed.npmPublished === false;
  return {
    id: target.id,
    label: target.label,
    url: target.url,
    trackingUrl: target.trackingUrl,
    status: npmInvalid ? 'invalid' : versionMatches ? 'current' : 'stale',
    expectedVersion: canonicalVersion,
    observedVersion: parsed.observedVersion,
    npmPublished: parsed.npmPublished,
    detail: parsed.detail,
  };
}

function parseTarget(target, body) {
  if (target.parser === 'awesome') return parseAwesome(JSON.parse(body));
  if (target.parser === 'dshopen') return parseDshopen(JSON.parse(body));
  if (target.parser === 'dshfind') return parseDshfind(JSON.parse(body));
  if (target.parser === 'json-ld') return parseJsonLdPage(body);
  if (target.parser === 'dshbase') return parseDshbasePage(body);
  throw new Error(`unknown parser: ${target.parser}`);
}

async function fetchText(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: '*/*', 'user-agent': 'dsh-mcp-connector-distribution-check' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new HttpFailure(response.status);
  return response.text();
}

const statusDetails = {
  current: 'Directory metadata matches npm',
  stale: 'Directory version differs from npm',
  invalid: 'Directory does not link to the canonical npm package',
  missing: 'Directory does not expose a usable version',
  unavailable: failureMessages.other,
};

function publicDetail(status, detail) {
  if (typeof detail !== 'string') return statusDetails[status];
  if (status === 'unavailable') {
    if (Object.values(failureMessages).includes(detail)) return detail;
    return detail.match(/^HTTP [1-5]\d{2}$/)?.[0] ?? statusDetails[status];
  }
  const dated = detail.match(/^(catalog updated|last synced) (.+)$/);
  if (dated && normalizeTimestamp(dated[2])) return `${dated[1]} ${normalizeTimestamp(dated[2])}`;
  return statusDetails[status];
}

function publicReport(report) {
  const canonicalVersion = normalizeVersion(report?.canonicalVersion);
  const checkedAt = normalizeTimestamp(report?.checkedAt);
  if (!canonicalVersion || !checkedAt || !Array.isArray(report?.targets) || report.targets.length !== DEFAULT_TARGETS.length) {
    return null;
  }
  const results = new Map(report.targets.map(result => [result?.id, result]));
  const targets = [];
  for (const target of DEFAULT_TARGETS) {
    const result = results.get(target.id);
    if (typeof result?.status !== 'string' || !Object.hasOwn(statusDetails, result.status)) return null;
    const observedVersion = normalizeVersion(result.observedVersion);
    if (result.status === 'current' && observedVersion !== canonicalVersion) return null;
    // Link text and destinations come from checked-in target definitions.
    targets.push({
      id: target.id,
      label: target.label,
      url: target.url,
      trackingUrl: target.trackingUrl,
      status: result.status,
      expectedVersion: canonicalVersion,
      observedVersion,
      npmPublished: typeof result.npmPublished === 'boolean' ? result.npmPublished : undefined,
      detail: publicDetail(result.status, result.detail),
    });
  }
  const converged = targets.every(target => target.status === 'current');
  if (report.ok !== converged || report.converged !== converged) return null;
  return { package: PACKAGE_NAME, canonicalVersion, checkedAt, ok: converged, converged, targets };
}

function renderPublicMarkdown(report, heading) {
  const icons = { current: '✅', stale: '⚠️', invalid: '❌', missing: '❌', unavailable: '⏳' };
  const lines = [
    `## ${heading}`,
    '',
    `Canonical npm version: \`${report.canonicalVersion}\``,
    '',
    '| Directory | Status | Observed | Tracking | Detail |',
    '|---|---|---|---|---|',
  ];
  for (const target of report.targets) {
    const tracking = target.trackingUrl ? `[follow-up](${target.trackingUrl})` : '-';
    lines.push(`| [${target.label}](${target.url}) | ${icons[target.status]} \`${target.status}\` | \`${target.observedVersion ?? '-'}\` | ${tracking} | ${target.detail} |`);
  }
  lines.push('', `Checked: ${report.checkedAt}`);
  return `${lines.join('\n')}\n`;
}

export function reportMarkdown(report) {
  const safe = publicReport(report);
  if (!safe) throw new Error('Invalid distribution report');
  return renderPublicMarkdown(safe, 'MCP Connector external directory sync');
}

export async function reconcileDistributionIssue({ github, repo, report, warn }) {
  const safe = publicReport(report);
  if (!safe) {
    warn('No valid distribution report was produced. Leaving the existing drift issue unchanged.');
    return;
  }
  const issues = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: 'open', per_page: 100 });
  const existing = issues.find(issue => !issue.pull_request
    && issue.user?.login === 'github-actions[bot]' && issue.body?.includes(ISSUE_MARKER));
  if (safe.converged && !existing) return;

  const body = `${ISSUE_MARKER}\n${renderPublicMarkdown(safe, ISSUE_TITLE)}\nThis issue is maintained automatically. It will close after every required directory is current.`;
  if (!existing) {
    await github.rest.issues.create({ ...repo, title: ISSUE_TITLE, body, labels: [] });
    return;
  }

  const issue = { ...repo, issue_number: existing.number };
  if (safe.converged) {
    await github.rest.issues.createComment({
      ...issue, body: `All monitored directories match npm \`${safe.canonicalVersion}\`. Closing automatically.`,
    });
    await github.rest.issues.update({ ...issue, body, state: 'closed' });
  } else {
    await github.rest.issues.update({ ...issue, body });
  }
}

export async function checkDistributionSync({ fetchImpl = fetch, targets = DEFAULT_TARGETS } = {}) {
  const npmUrl = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
  const npmPayload = JSON.parse(await fetchText(fetchImpl, npmUrl));
  const canonicalVersion = normalizeVersion(npmPayload.version);
  if (!canonicalVersion) throw new Error('npm latest returned an invalid version');

  const results = await Promise.all(targets.map(async (target) => {
    try {
      const body = await fetchText(fetchImpl, target.url);
      return assessTarget({ target, canonicalVersion, parsed: parseTarget(target, body) });
    } catch (error) {
      return assessTarget({ target, canonicalVersion, error });
    }
  }));

  // A failed probe is unknown, not proof of synchronization. Strict checks
  // must not pass when one (or every) directory is unreachable.
  const blockingStatuses = new Set(['stale', 'invalid', 'missing', 'unavailable']);
  return {
    package: PACKAGE_NAME,
    canonicalVersion,
    checkedAt: new Date().toISOString(),
    ok: !results.some((result) => blockingStatuses.has(result.status)),
    converged: results.every((result) => result.status === 'current'),
    targets: results,
  };
}

export async function runDistributionSyncCheck({ env = process.env, args = process.argv.slice(2), fetchImpl = fetch } = {}) {
  const report = publicReport(await checkDistributionSync({ fetchImpl }));
  if (!report) throw new Error('Invalid distribution report');
  const markdown = renderPublicMarkdown(report, 'MCP Connector external directory sync');
  console.log(JSON.stringify(report, null, 2));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
  if (env.DISTRIBUTION_REPORT_PATH) writeFileSync(env.DISTRIBUTION_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  return args.includes('--strict-sync') && !report.ok ? 1 : 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runDistributionSyncCheck()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`External directory sync check failed: ${requestFailure(error)}`);
      process.exitCode = 1;
    });
}
