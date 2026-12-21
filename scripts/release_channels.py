"""Advance the stable connector channel and check actual npm installations."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request


PACKAGE = 'dsh-mcp-connector'
REGISTRIES = {
    'npm': 'https://registry.npmjs.org',
    'npmmirror': 'https://registry.npmmirror.com',
    'tencent': 'https://mirrors.cloud.tencent.com/npm',
}
TAGS = ('latest', 'next')
NPM = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')


def log(message):
    print(message, flush=True)
    if summary := os.getenv('GITHUB_STEP_SUMMARY'):
        with open(summary, 'a', encoding='utf-8') as out:
            print(message, file=out)
            print(file=out)


def stable(version):
    if not isinstance(version, str) or not re.fullmatch(r'\d+\.\d+\.\d+', version, re.ASCII):
        raise ValueError('Expected a stable numeric version')
    return tuple(map(int, version.split('.')))


def observed(version):
    # Only render well-formed versions from public responses in the Actions summary.
    if isinstance(version, str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        return version
    return 'missing or invalid'


def metadata(url):
    with urllib.request.urlopen(url, timeout=15) as response:
        return json.load(response)


def tags(registry):
    return metadata(f'{registry}/-/package/{PACKAGE}/dist-tags')


def sync(version):
    target = stable(version)
    registry = REGISTRIES['npm']
    # Wait for the publish to reach the tags endpoint. Never retry a write blindly.
    for delay in (10, 20, 40, 60, 0):
        current = tags(registry)
        if current['latest'] == version:
            break
        if stable(current['latest']) > target or not delay:
            raise ValueError('Refusing to move next when npm latest differs from the verified release')
        time.sleep(delay)
    if current.get('next') == version:
        log(f'npm next already points to {version}.')
        return
    if 'next' in current and stable(current['next']) >= target:
        raise ValueError('Refusing to roll back next')
    try:
        subprocess.run([NPM, 'dist-tag', 'add', f'{PACKAGE}@{version}', 'next',
                        f'--registry={registry}', '--fetch-retries=0'], check=True, timeout=90)
    except (subprocess.SubprocessError, OSError):
        log('Check Allow npm dist-tag for the release.yml trusted publisher and inspect npm tags before recovery.')
        raise
    log(f'Requested npm next = {version}. Registry checks will confirm propagation.')


def reviewed_files(archive, version):
    integrity = 'sha512-' + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode()
    if integrity != Path(f'{archive}.integrity').read_text().strip():
        raise ValueError('Reviewed archive integrity mismatch')
    with tarfile.open(archive, 'r:gz') as tar:
        files = {m.name.removeprefix('package/'): tar.extractfile(m).read() for m in tar if m.isfile()}
    package = json.loads(files['package.json'])
    if (package['name'], package['version']) != (PACKAGE, version):
        raise ValueError('Reviewed package identity mismatch')
    return integrity, files


def install(registry, tag, version, integrity, files):
    # An empty project and cache per tag prevent a lockfile or a prior read masking mirror lag.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / 'package.json').write_text('{"name":"release-check","private":true,"version":"1.0.0"}')
        result = subprocess.run([
            NPM, 'install', f'{PACKAGE}@{tag}', f'--registry={registry}', f'--cache={root / "cache"}',
            '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--no-update-notifier',
            '--fetch-retries=0', '--fetch-timeout=30000', '--logs-max=0', '--package-lock=true',
        ], cwd=root, timeout=100, capture_output=True)
        if result.returncode:
            code = re.search(rb'npm (?:error|ERR!) code ([A-Z0-9_]+)', result.stderr)
            raise ValueError(f'npm install @{tag} failed ({code[1].decode() if code else result.returncode})')
        key = f'node_modules/{PACKAGE}'
        lock = json.loads((root / 'package-lock.json').read_bytes())['packages'][key]
        base = root / key
        package = json.loads((base / 'package.json').read_bytes())
        if (package['name'], package['version'], lock['version']) != (PACKAGE, version, version):
            raise ValueError(f'@{tag} installed a different package or version '
                             f'(disk {observed(package["version"])}, lock {observed(lock["version"])})')
        if lock['integrity'] != integrity:
            raise ValueError(f'@{tag} installed tarball SHA-512 mismatch')
        actual = {p.relative_to(base).as_posix(): p.read_bytes() for p in base.rglob('*')
                  if p.is_file() and 'node_modules' not in p.relative_to(base).parts}
        if actual != files:
            raise ValueError(f'@{tag} installed file mismatch')


def probe(registry, version, integrity, files):
    current = tags(registry)
    for tag in TAGS:
        if current.get(tag) != version:
            raise ValueError(f'@{tag} dist-tag mismatch ({observed(current.get(tag))})')
        data = metadata(f'{registry}/{PACKAGE}/{tag}')
        if (data['name'], data['version'], data['dist']['integrity']) != (PACKAGE, version, integrity):
            raise ValueError(f'@{tag} metadata or SHA-512 mismatch ({observed(data["version"])})')
    for tag in TAGS:
        install(registry, tag, version, integrity, files)


def check(version, source, archive):
    target = stable(version)
    registry = REGISTRIES[source]
    if os.getenv('RECOVERY') == 'true' and stable(tags(REGISTRIES['npm'])['latest']) > target:
        log(f'{source} skipped moving tags for superseded release {version}. Only the exact version was verified.')
        return
    integrity, files = reviewed_files(archive, version)
    log(f'Checking {registry} for {PACKAGE} {version} against {len(files)} reviewed files and {integrity}')
    deadline = time.monotonic() + 900
    max_attempts = 20
    passed = 0
    for attempt in range(1, max_attempts + 1):
        try:
            probe(registry, version, integrity, files)
        except (ValueError, KeyError, TypeError, OSError, http.client.HTTPException, subprocess.TimeoutExpired) as error:
            passed = 0
            # Keep raw HTTP bodies, npm output and untrusted registry data out of job summaries.
            detail = str(error) if type(error) is ValueError else type(error).__name__
            log(f'{source} attempt {attempt} failed ({detail}).')
        else:
            passed += 1
            log(f'{source} attempt {attempt} passed for latest and next ({passed}/2 consecutive).')
            if passed == 2:
                return
        delay = 20 if passed else 45
        if attempt == max_attempts or time.monotonic() + delay >= deadline:
            break
        time.sleep(delay)
    raise RuntimeError(f'{source} did not converge on {version}')


if __name__ == '__main__':
    if sys.argv[1] == 'sync':
        sync(sys.argv[2])
    elif sys.argv[1] == 'check':
        check(sys.argv[2], sys.argv[3], Path(sys.argv[4]))
    else:
        raise SystemExit('Expected sync or check')
