// Built-ins only: the isolated legacy jobs do not install repository dependencies.
export function readTap(result, required) {
  const tap = result.stdout ?? '';
  const names = [...tap.matchAll(/^\s*ok \d+ - (.+)$/gm)].map(match => match[1].trim());
  const count = key => Number(new RegExp('^# ' + key + ' (\\d+)\\r?$', 'm').exec(tap)?.[1]);
  const exited = !result.signal && !result.error && Number.isInteger(result.status);
  const finished = exited && count('cancelled') === 0;
  // Node counts a timed-out sibling separately from an assertion failure.
  if (!exited && assertionPrinted(tap)) return { names, ok: false, incomplete: true };
  if (exited && result.status !== 0 && count('fail') > 0) {
    return { names, ok: false, ...(!finished && { incomplete: true }) };
  }
  const complete = finished && result.status === 0 && ['fail', 'skipped', 'todo'].every(k => count(k) === 0) &&
    names.length > 0 && count('tests') === names.length && count('pass') === names.length && required(names);
  return { names, ok: complete ? true : null };
}

// An outer timeout may interrupt the TAP footer after a complete diagnostic.
// Only trust fields at the diagnostic indentation, never assertion message text.
function assertionPrinted(tap) {
  const lines = tap.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^( *)not ok \d+ - /.exec(lines[i]);
    if (!match || /#\s*(todo|skip)\b/i.test(lines[i])) continue;
    const indent = match[1] + '  ';
    if (lines[i + 1] !== indent + '---') continue;
    let failed = false, assertion = false;
    for (i += 2; i < lines.length && lines[i].startsWith(indent); i++) {
      const field = lines[i].slice(indent.length);
      if (field === '...') {
        if (failed && assertion) return true;
        break;
      }
      if (/^failureType: ['"]?testCodeFailure['"]?$/.test(field)) failed = true;
      if (/^code: ['"]?ERR_ASSERTION['"]?$/.test(field)) assertion = true;
    }
  }
  return false;
}

export function confirmedFailure(result) {
  return result?.ok === false && (!result.incomplete || result.failed === true);
}
