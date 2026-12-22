"""Exercise tag writes and stale mirror reads without publishing or contacting npm."""
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    'channels', Path(__file__).resolve().parents[1] / 'scripts/release_channels.py')
channels = importlib.util.module_from_spec(spec)
spec.loader.exec_module(channels)
VERSION = '1.2.3'
REGISTRY = channels.REGISTRIES['npm']
TAGS = {'latest': VERSION, 'next': VERSION}


class ChannelTests(unittest.TestCase):
    def setUp(self):
        self.run_npm = self.enterContext(patch('subprocess.run'))
        self.get = self.enterContext(patch.object(channels, 'metadata'))
        self.sleep = self.enterContext(patch('time.sleep'))
        self.log = self.enterContext(patch.object(channels, 'log'))
        self.enterContext(patch.dict(os.environ, RECOVERY='false'))

    def test_sync_waits_for_latest_then_updates_only_next(self):
        self.get.side_effect = [{'latest': '1.2.2'}, {**TAGS, 'next': '1.2.2'}]
        channels.sync(VERSION)
        self.sleep.assert_called_once_with(10)
        self.run_npm.assert_called_once_with([
            channels.NPM, 'dist-tag', 'add', f'{channels.PACKAGE}@{VERSION}', 'next',
            f'--registry={REGISTRY}', '--fetch-retries=0'], check=True, timeout=90)

    def test_synced_is_a_noop_and_missing_next_can_be_created(self):
        self.get.return_value = TAGS
        channels.sync(VERSION)
        self.run_npm.assert_not_called()
        self.get.return_value = {'latest': VERSION}
        channels.sync(VERSION)
        self.run_npm.assert_called_once()

    def test_reject_unstable_mismatched_and_rollback_targets(self):
        for version in ('1.2.3-rc.1', '1.2.3+build', 'latest'):
            with self.assertRaises(ValueError):
                channels.sync(version)
        self.get.assert_not_called()
        for tags in ({'latest': '1.2.4'}, {'latest': '1.2.2'}, {**TAGS, 'next': '1.3.0'},
                     {**TAGS, 'next': '1.3.0-rc.1'}):
            self.get.return_value = tags
            with self.assertRaises(ValueError):
                channels.sync(VERSION)
        self.run_npm.assert_not_called()

    def test_permission_error_stops_after_one_attempt(self):
        self.get.return_value = {'latest': VERSION}
        self.run_npm.side_effect = subprocess.CalledProcessError(1, 'npm')
        with self.assertRaises(subprocess.CalledProcessError):
            channels.sync(VERSION)
        self.run_npm.assert_called_once()

    def test_old_recovery_never_moves_or_requires_current_tags(self):
        self.get.return_value = {'latest': '1.3.0'}
        with patch.dict(os.environ, RECOVERY='true'):
            channels.check(VERSION, 'npm', None)
        self.run_npm.assert_not_called()
        self.assertIn('superseded', self.log.call_args.args[0])

    def test_mirror_lag_resets_consecutive_successes(self):
        with patch.object(channels, 'reviewed_files', return_value=('digest', {})), \
                patch.object(channels, 'probe', side_effect=[None, ValueError('stale'), None, None]) as probe:
            channels.check(VERSION, 'tencent', None)
        self.assertEqual(probe.call_count, 4)
        self.assertEqual(probe.call_args.args[0], 'https://mirrors.cloud.tencent.com/npm')
        self.assertEqual([c.args[0] for c in self.sleep.call_args_list], [20, 45, 20])

    def test_persistent_failure_is_bounded(self):
        with patch.object(channels, 'reviewed_files', return_value=('digest', {})), \
                patch.object(channels, 'probe', side_effect=TimeoutError) as probe, \
                self.assertRaisesRegex(RuntimeError, 'did not converge'):
            channels.check(VERSION, 'npmmirror', None)
        self.assertEqual(probe.call_count, 20)
        self.assertEqual(probe.call_args.args[0], 'https://registry.npmmirror.com')

    def test_fresh_installs_detect_stale_disk_and_modified_content(self):
        manifest = {'name': channels.PACKAGE, 'version': VERSION}
        files = {'package.json': json.dumps(manifest).encode(), 'index.js': b'original'}
        metadata = {**manifest, 'dist': {'integrity': 'digest'}}
        visits = []

        def install(args, cwd, **kwargs):
            self.assertIn('--ignore-scripts', args)
            self.assertIn('--legacy-peer-deps', args)
            self.assertIn(f'--registry={REGISTRY}', args)
            self.assertIn(f'--cache={cwd / "cache"}', args)
            self.assertFalse((cwd / 'cache').exists())
            self.assertNotIn(cwd, visits)
            visits.append(cwd)
            key = f'node_modules/{channels.PACKAGE}'
            base = cwd / key
            base.mkdir(parents=True)
            lock = {'version': VERSION, 'integrity': 'digest'}
            for name, data in files.items():
                (base / name).write_bytes(data)
            if args[2].endswith('@next'):
                if fault == 'disk':
                    (base / 'package.json').write_text(json.dumps({**manifest, 'version': '1.2.2'}))
                elif fault == 'digest':
                    lock['integrity'] = 'wrong'
                elif fault == 'content':
                    (base / 'index.js').write_bytes(b'changed')
            (cwd / 'package-lock.json').write_text(json.dumps({'packages': {key: lock}}))
            return subprocess.CompletedProcess(args, 0)

        self.run_npm.side_effect = install
        for fault, message in [('disk', 'different'), ('digest', 'SHA-512'), ('content', 'file mismatch')]:
            self.get.side_effect = [TAGS, metadata, metadata]
            with self.assertRaisesRegex(ValueError, message):
                channels.probe(REGISTRY, VERSION, 'digest', files)
        fault = None
        self.get.side_effect = [TAGS, metadata, metadata]
        channels.probe(REGISTRY, VERSION, 'digest', files)
        calls = [c.args[0][2] for c in self.run_npm.call_args_list]
        self.assertEqual(calls, [f'{channels.PACKAGE}@latest', f'{channels.PACKAGE}@next'] * 4)
        self.assertFalse(any(path.exists() for path in visits))

    def test_metadata_disagreement_prevents_install(self):
        metadata = {'name': channels.PACKAGE, 'version': VERSION, 'dist': {'integrity': 'digest'}}
        for responses in [[{**TAGS, 'next': '1.2.2'}, metadata],
                          [TAGS, metadata, {**metadata, 'version': '1.2.2'}],
                          [TAGS, metadata, {**metadata, 'dist': {'integrity': 'wrong'}}]]:
            self.get.side_effect = responses
            with self.assertRaises(ValueError):
                channels.probe(REGISTRY, VERSION, 'digest', {})
        self.run_npm.assert_not_called()

    def test_reviewed_archive_requires_original_integrity_and_identity(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        archive = root / 'reviewed.tgz'
        data = json.dumps({'name': channels.PACKAGE, 'version': VERSION}).encode()
        with tarfile.open(archive, 'w:gz') as tar:
            info = tarfile.TarInfo('package/package.json')
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        sri = Path(f'{archive}.integrity')
        sri.write_text('sha512-wrong')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            channels.reviewed_files(archive, VERSION)
        sri.write_text('sha512-' + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode())
        self.assertEqual(channels.reviewed_files(archive, VERSION)[1], {'package.json': data})
        with self.assertRaisesRegex(ValueError, 'identity'):
            channels.reviewed_files(archive, '1.2.4')


if __name__ == '__main__':
    unittest.main()
