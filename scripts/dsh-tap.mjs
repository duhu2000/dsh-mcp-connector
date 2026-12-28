// Built-ins only: the isolated legacy jobs do not install repository dependencies.
export function readTap(result, required) {
  const tap = result.stdout ?? '';
  const names = [...tap.matchAll(/^\s*ok \d+ - (.+)$/gm)].map(match => match[1].trim());
  const count = key => Number(new RegExp('^# ' + key + ' (\\d+)\\r?$', 'm').exec(tap)?.[1]);
  const exited = !result.signal && !result.error && Number.isInteger(result.status);
  const finished = exited && count('cancelled') === 0;
  // Node counts a timed-out sibling separately from an assertion failure.
  if (exited && result.status !== 0 && count('fail') > 0) {
    return { names, ok: false, ...(!finished && { incomplete: true }) };
  }
  const complete = finished && result.status === 0 && ['fail', 'skipped', 'todo'].every(k => count(k) === 0) &&
    names.length > 0 && count('tests') === names.length && count('pass') === names.length && required(names);
  return { names, ok: complete ? true : null };
}

export function confirmedFailure(result) {
  return result?.ok === false && (!result.incomplete || result.failed === true);
}
