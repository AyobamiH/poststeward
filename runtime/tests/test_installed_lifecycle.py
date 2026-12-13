import hashlib
import json
import os
from pathlib import Path
import tempfile
import subprocess
import unittest
from unittest.mock import patch

from ocpf_post.installed_lifecycle import installation, legacy_shim_text, lifecycle, managed_writer_lock, pending_path, pinned_shim_text, tree_digest


class InstalledLifecycleTests(unittest.TestCase):

    def test_managed_writer_lock_rejects_open_and_flock_identity_races(self):
        import fcntl
        from ocpf_post import local_store
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            receipt = root/'install.json'
            lock = Path(str(receipt) + '.lock')
            target = root/'unintended-target'
            real_open, real_flock = os.open, fcntl.flock

            def substitute_before_open(path, flags, *args, **kwargs):
                if Path(path) == lock:
                    lock.symlink_to(target)
                return real_open(path, flags, *args, **kwargs)

            with patch('ocpf_post.installed_lifecycle.os.open', side_effect=substitute_before_open):
                with self.assertRaisesRegex(ValueError, 'plain owned file'):
                    with managed_writer_lock(receipt):
                        self.fail('substituted lock admitted')
            self.assertFalse(target.exists())
            self.assertTrue(lock.is_symlink())
            lock.unlink()

            def replace_after_flock(fd, operation):
                result = real_flock(fd, operation)
                lock.rename(root/'old-lock')
                lock.write_text('replacement')
                return result

            with patch.object(fcntl, 'flock', side_effect=replace_after_flock):
                with self.assertRaisesRegex(ValueError, 'identity changed'):
                    with managed_writer_lock(receipt):
                        self.fail('replaced lock admitted')
            self.assertEqual(lock.read_text(), 'replacement')
            with managed_writer_lock(receipt):
                with self.assertRaises(BlockingIOError):
                    with local_store.locked(receipt):
                        self.fail('second writer admitted')
            with local_store.locked(receipt):
                with self.assertRaises(BlockingIOError):
                    with managed_writer_lock(receipt):
                        self.fail('second writer admitted')
            with managed_writer_lock(receipt):
                pass
            lock.unlink()
            os.mkfifo(lock)
            with self.assertRaisesRegex(ValueError, 'plain owned file'):
                with managed_writer_lock(receipt):
                    self.fail('FIFO admitted')
            lock.unlink()
            lock.mkdir()
            with self.assertRaisesRegex(ValueError, 'plain owned file'):
                with managed_writer_lock(receipt):
                    self.fail('directory admitted')

    def test_digest_matches_manifest_global_name_order(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'a').mkdir();(root/'a'/'z').write_text('one');(root/'a-b').write_text('two')
            expected=hashlib.sha256()
            for name in ['a-b','a/z']:
                data=(root/name).read_bytes()
                expected.update(name.encode()+b'\0'+str(len(data)).encode()+b'\0'+hashlib.sha256(data).hexdigest().encode()+b'\n')
            self.assertEqual(tree_digest(root),expected.hexdigest())

    def test_reviewed_uninstall_retains_data_and_refuses_changed_receipt(self):
        with tempfile.TemporaryDirectory(prefix="Owner's machine ") as temp:
            root=Path(temp);prefix=root/'data'/'poststeward';binary=root/'bin';revision='a'*40
            release=prefix/'releases'/revision;release.mkdir(parents=True);binary.mkdir();(release/'poststeward').write_text('runtime')
            (prefix/'current').symlink_to(release)
            receipt=root/'state'/'poststeward'/'install.json';receipt.parent.mkdir(parents=True)
            value={'product':'poststeward','resolved_revision':revision,'release_path':str(release),
                'install_prefix':str(prefix),'bin_dir':str(binary),'runtime_tree_sha256':tree_digest(release),
                'origin':'https://app.poststeward.com'}
            data=root/'state'/'poststeward'/'runtime';data.parent.mkdir(parents=True,exist_ok=True);data.mkdir();(data/'receipt.json').write_text('durable evidence')
            with patch.dict(os.environ,{'XDG_STATE_HOME':str(root/'state'),'XDG_CONFIG_HOME':str(root/'config')}),patch('ocpf_post.installed_lifecycle.require_inactive'):
                from ocpf_post.product_runtime import resolved_paths
                value['data_roots'] = {name:str(resolved_paths()[name].resolve()) for name in ('config','state','setup')}
                value['data_roots']['xdg_config_home'] = str(Path(os.environ['XDG_CONFIG_HOME']).resolve())
                value['receipt_path'] = str(receipt.resolve())
                receipt.write_text(json.dumps(value))
                (binary/'poststeward').write_text(pinned_shim_text(value, prefix))
                review=lifecycle('uninstall',retain_data=True)
                with self.assertRaises(ValueError):lifecycle('uninstall',retain_data=True,apply=True,expected_sha256='wrong')
                self.assertTrue((binary/'poststeward').exists())
                lock = Path(str(receipt) + '.lock')
                lock.unlink()
                missing = root/'unintended-target'
                lock.symlink_to(missing)
                with self.assertRaisesRegex(ValueError, 'plain owned file'):
                    lifecycle('uninstall',retain_data=True,apply=True,expected_sha256=review['review_sha256'])
                self.assertFalse(missing.exists())
                self.assertTrue(receipt.is_file())
                lock.unlink()
                lifecycle('uninstall',retain_data=True,apply=True,expected_sha256=review['review_sha256'])
                self.assertFalse((binary/'poststeward').exists());self.assertEqual((data/'receipt.json').read_text(),'durable evidence')

    def test_legacy_shim_identity_must_match_current_and_receipt(self):
        # Independently construct the historical shell format rather than using
        # the validator's formatter as both expected and actual.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            prefix, binary = root/'data', root/'bin'
            revision = 'a'*40
            release = prefix/'releases'/revision
            release.mkdir(parents=True)
            binary.mkdir()
            (release/'poststeward').write_text('runtime')
            (prefix/'current').symlink_to(release)
            receipt = root/'state'/'poststeward'/'install.json'
            receipt.parent.mkdir(parents=True)
            value = {'product':'poststeward', 'resolved_revision':revision,
                     'release_path':str(release), 'install_prefix':str(prefix),
                     'bin_dir':str(binary), 'runtime_tree_sha256':tree_digest(release),
                     'origin':'https://app.poststeward.com'}
            receipt.write_text(json.dumps(value))
            shim = binary/'poststeward'
            historical = ('#!/bin/sh\n# managed-by: poststeward-installer\nset -eu\n'
                          'export POSTSTEWARD_ORIGIN=https://app.poststeward.com\n'
                          f'export POSTSTEWARD_RUNTIME_ROOT={prefix}/current\n'
                          f'export POSTSTEWARD_RUNTIME_RELEASE_SHA={revision}\n'
                          f'exec /bin/sh {prefix}/current/poststeward "$@"\n')
            with patch.dict(os.environ, {'XDG_STATE_HOME':str(root/'state')}):
                shim.write_text(historical)
                self.assertEqual(installation()[0]['resolved_revision'], revision)
                with patch('ocpf_post.installed_lifecycle.require_inactive'):
                    review = lifecycle('uninstall')
                    with self.assertRaisesRegex(ValueError, 'data roots are unrecorded'):
                        lifecycle('uninstall', apply=True, expected_sha256=review['review_sha256'])
                self.assertTrue(receipt.is_file())
                for changed in (historical.replace(revision, 'b'*40),
                                historical.replace(str(prefix), str(root/'other')),
                                historical.replace('https://app.poststeward.com', 'https://other.example'),
                                '# managed-by: poststeward-installer\n'):
                    with self.subTest(shim=changed):
                        shim.write_text(changed)
                        with self.assertRaisesRegex(ValueError, 'command identity'):
                            installation()
                shim.write_text(historical)
                receipt.write_text(json.dumps({**value, 'release_path':str(root/'other')}))
                with self.assertRaisesRegex(ValueError, 'Current release'):
                    installation()

    def test_pinned_shim_stale_descriptor_cannot_report_wrong_release(self):
        with tempfile.TemporaryDirectory(prefix="Owner's machine ") as temp:
            root = Path(temp)
            prefix, binary = root/'data', root/'bin'
            binary.mkdir()
            shim = binary/'poststeward'
            receipt = root/'state'/'poststeward'/'install.json'
            receipt.parent.mkdir(parents=True)
            current = prefix/'current'
            values = []
            for revision in ('a'*40, 'b'*40):
                release = prefix/'releases'/revision
                release.mkdir(parents=True)
                # Inert runtime independently reports the code identity and supplied SHA.
                (release/'poststeward').write_text(
                    f"printf '%s:%s\\n' {revision} \"$POSTSTEWARD_RUNTIME_RELEASE_SHA\"\n")
                values.append({'product':'poststeward', 'resolved_revision':revision,
                               'release_path':str(release), 'install_prefix':str(prefix),
                               'bin_dir':str(binary), 'runtime_tree_sha256':tree_digest(release),
                               'origin':'https://app.poststeward.com'})
            with patch.dict(os.environ, {'XDG_STATE_HOME':str(root/'state')}):
                def promote(value):
                    current.unlink(missing_ok=True)
                    current.symlink_to(value['release_path'])
                    receipt.write_text(json.dumps(value))
                    replacement = binary/'replacement'
                    replacement.write_text(pinned_shim_text(value, prefix))
                    replacement.replace(shim)
                promote(values[0])
                with shim.open() as opened:
                    promote(values[1])
                    # Execute bytes from the pre-promotion descriptor after promotion.
                    stale = subprocess.run(['/bin/sh', '-s', '--', '--version'], input=opened.read(),
                                           capture_output=True, text=True, check=True)
                fresh = subprocess.run(['/bin/sh', str(shim), '--version'], capture_output=True,
                                       text=True, check=True)
                self.assertEqual(stale.stdout.strip(), 'a'*40+':'+'a'*40)
                self.assertEqual(fresh.stdout.strip(), 'b'*40+':'+'b'*40)
                self.assertEqual(installation()[0]['resolved_revision'], 'b'*40)
                pending_path().write_text('{}')
                blocked = subprocess.run(['/bin/sh', str(shim)], capture_output=True, text=True)
                self.assertEqual(blocked.returncode, 2)
                self.assertIn('transaction is pending', blocked.stderr)
                with self.assertRaisesRegex(ValueError, 'transaction is pending'):
                    installation()


    def test_bound_shim_pins_data_roots_and_direct_lifecycle_refuses_drift(self):
        from ocpf_post.product_runtime import resolved_paths
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            prefix, binary = root/'data', root/'bin'
            binary.mkdir()
            revision = 'a'*40
            release = prefix/'releases'/revision
            release.mkdir(parents=True)
            (release/'poststeward').write_text(
                'printf "%s\\n" "$POSTSTEWARD_RUNTIME_CONFIG_DIR" "$POSTSTEWARD_RUNTIME_STATE_DIR" "$POSTSTEWARD_SETUP_STATE_DIR" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME"\n')
            (prefix/'current').symlink_to(release)
            receipt = root/'state'/'poststeward'/'install.json'
            receipt.parent.mkdir(parents=True)
            env = {'HOME': str(root), 'XDG_STATE_HOME': str(root/'state'),
                   'XDG_CONFIG_HOME': str(root/'config'),
                   'POSTSTEWARD_RUNTIME_STATE_DIR': str(root/'custom-state')}
            with patch.dict(os.environ, env, clear=True), patch('ocpf_post.installed_lifecycle.require_inactive'):
                roots = {name:str(resolved_paths()[name].resolve()) for name in ('config','state','setup')}
                roots['xdg_config_home'] = str(Path(os.environ['XDG_CONFIG_HOME']).resolve())
                value = {'product':'poststeward', 'resolved_revision':revision,
                         'release_path':str(release), 'install_prefix':str(prefix),
                         'bin_dir':str(binary), 'runtime_tree_sha256':tree_digest(release),
                         'origin':'https://app.poststeward.com', 'data_roots':roots,
                         'receipt_path':str(receipt)}
                receipt.write_text(json.dumps(value))
                shim = binary/'poststeward'
                shim.write_text(pinned_shim_text(value, prefix))
                review = lifecycle('uninstall')
                with patch.dict(os.environ, {'POSTSTEWARD_RUNTIME_STATE_DIR':str(root/'wrong')}):
                    with self.assertRaisesRegex(ValueError, 'data roots differ'):
                        lifecycle('uninstall',apply=True,expected_sha256=review['review_sha256'])
                    result = subprocess.run(['/bin/sh',str(shim),'--version'],capture_output=True,text=True,check=True)
                    self.assertEqual(result.stdout.splitlines(), [roots['config'],roots['state'],roots['setup'],str(root/'state'),roots['xdg_config_home']])
                with patch.dict(os.environ, {'POSTSTEWARD_RUNTIME_CONFIG_DIR':roots['config'],
                                             'XDG_CONFIG_HOME':str(root/'wrong-client-home')}):
                    with self.assertRaisesRegex(ValueError, 'data roots differ'):
                        lifecycle('uninstall', apply=True, expected_sha256=review['review_sha256'])
                    result = subprocess.run(['/bin/sh',str(shim),'--version'],capture_output=True,text=True,check=True)
                    self.assertEqual(result.stdout.splitlines()[-1],roots['xdg_config_home'])
                self.assertTrue(receipt.is_file())
                self.assertEqual((prefix/'current').resolve(), release)

    def test_reviewed_rollback_recovers_each_interrupted_replace(self):
        from ocpf_post import installed_lifecycle, local_store
        for surface in ('poststeward', 'current', 'install.json'):
            with self.subTest(surface=surface), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                prefix, binary = root/'data', root/'bin'
                binary.mkdir()
                receipt = root/'state'/'poststeward'/'install.json'
                receipt.parent.mkdir(parents=True)
                old, previous = 'b'*40, 'a'*40
                for revision in (old, previous):
                    release = prefix/'releases'/revision
                    release.mkdir(parents=True)
                    (release/'poststeward').write_text('exit 0\n')
                    (release/'POSTSTEWARD_RUNTIME_PROVENANCE.json').write_text(
                        json.dumps({'source_revision': revision}))
                current = prefix/'current'
                current.symlink_to(prefix/'releases'/old)
                value = {'product':'poststeward', 'resolved_revision':old,
                         'release_path':str(prefix/'releases'/old), 'install_prefix':str(prefix),
                         'bin_dir':str(binary), 'origin':'https://app.poststeward.com',
                         'runtime_tree_sha256':tree_digest(prefix/'releases'/old),
                         'previous_revision':previous,
                         'previous_runtime_tree_sha256':tree_digest(prefix/'releases'/previous),
                         'runtime_provenance':{'source_revision':old}}
                receipt.write_text(json.dumps(value))
                data = root/'state'/'poststeward'/'runtime'
                data.mkdir()
                evidence = data/'durable.json'
                evidence.write_text('unchanged')
                env = {'XDG_STATE_HOME':str(root/'state'), 'XDG_CONFIG_HOME':str(root/'config'),
                       'POSTSTEWARD_RUNTIME_RELEASE_SHA':old}
                with patch.dict(os.environ, env), patch.object(installed_lifecycle,'require_inactive'):
                    from ocpf_post.product_runtime import resolved_paths
                    value['data_roots'] = {name:str(resolved_paths()[name].resolve()) for name in ('config','state','setup')}
                    value['data_roots']['xdg_config_home'] = str(Path(os.environ['XDG_CONFIG_HOME']).resolve())
                    value['receipt_path'] = str(receipt.resolve())
                    receipt.write_text(json.dumps(value))
                    shim = binary/'poststeward'
                    shim.write_text(pinned_shim_text(value, prefix))
                    review = lifecycle('rollback')
                    expected = review['review_sha256']
                    original_replace = os.replace
                    def fail_replace(source, destination):
                        if Path(destination).name == surface:
                            raise OSError('injected atomic replacement failure')
                        return original_replace(source, destination)
                    with patch.object(installed_lifecycle.os,'replace',side_effect=fail_replace):
                        with self.assertRaisesRegex(OSError,'injected atomic replacement'):
                            lifecycle('rollback',apply=True,expected_sha256=expected)
                    self.assertTrue(pending_path().is_file())
                    journal = json.loads(pending_path().read_text())
                    self.assertIn(expected, journal['recovery_command'])
                    self.assertIn(str(prefix/'releases'/old/'poststeward'), journal['recovery_command'])
                    original_journal = pending_path().read_bytes()
                    journal['old_receipt'] += ' '
                    pending_path().write_text(json.dumps(journal))
                    with self.assertRaisesRegex(ValueError, 'original receipt differs'):
                        lifecycle('rollback',apply=True,expected_sha256=expected)
                    pending_path().write_bytes(original_journal)
                    with patch.dict(os.environ, {'POSTSTEWARD_RUNTIME_STATE_DIR':str(root/'different-state')}):
                        with self.assertRaisesRegex(ValueError, 'data paths differ'):
                            lifecycle('rollback',apply=True,expected_sha256=expected)
                    self.assertEqual(pending_path().read_bytes(), original_journal)
                    blocked = subprocess.run(['/bin/sh',str(shim)],capture_output=True,text=True)
                    self.assertEqual(blocked.returncode,2)
                    with self.assertRaisesRegex(ValueError,'transaction is pending'):
                        installation()
                    with self.assertRaisesRegex(ValueError,'original exact reviewed approval'):
                        lifecycle('rollback',apply=True,expected_sha256='wrong')
                    # Writer contention is a denial, not a second transaction.
                    with local_store.locked(receipt):
                        with self.assertRaisesRegex(ValueError,'writer holds the lock'):
                            lifecycle('rollback',apply=True,expected_sha256=expected)
                    result = lifecycle('rollback',apply=True,expected_sha256=expected)
                    self.assertTrue(result['recovered'])
                    self.assertFalse(pending_path().exists())
                    final, _, _ = installation()
                    self.assertEqual(final['resolved_revision'], previous)
                    self.assertEqual(final['previous_revision'], old)
                    self.assertEqual(final['runtime_provenance'], {'source_revision':previous})
                    self.assertEqual(evidence.read_text(),'unchanged')
                    self.assertEqual(current.resolve(),prefix/'releases'/previous)
                    self.assertEqual(shim.read_text(),pinned_shim_text(final,prefix))
                    # A stale writer cannot mutate the current installation.
                    with self.assertRaisesRegex(ValueError,'release is stale'):
                        lifecycle('rollback',apply=True,expected_sha256=expected)
                    with patch.dict(os.environ, {'POSTSTEWARD_RUNTIME_RELEASE_SHA':previous}):
                        with self.assertRaisesRegex(ValueError,'review changed'):
                            lifecycle('rollback',apply=True,expected_sha256=expected)
                    legacy_block = subprocess.run(['/bin/sh',str(shim),'rollback','--apply'],capture_output=True,text=True)
                    self.assertEqual(legacy_block.returncode,2)
                    self.assertIn('predates recoverable lifecycle',legacy_block.stderr)

    def test_cli_rollback_recovers_after_process_exit(self):
        # Run the real launcher and corrected runtime from disposable release
        # trees. Service inspection is inert; no customer or provider access.
        import shlex
        import shutil
        from ocpf_post import installed_lifecycle
        runtime = Path(installed_lifecycle.__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            prefix, binary = root/'data', root/'bin'
            binary.mkdir()
            home, state, config = root/'home', root/'state', root/'config'
            home.mkdir()
            receipt = state/'poststeward'/'install.json'
            receipt.parent.mkdir(parents=True)
            old, previous = 'b'*40, 'a'*40
            for revision in (old, previous):
                release = prefix/'releases'/revision
                shutil.copytree(runtime, release, ignore=shutil.ignore_patterns(
                    '__pycache__', '.venv', 'venv', '.pytest_cache', '.git'))
                (release/'POSTSTEWARD_RUNTIME_PROVENANCE.json').write_text(
                    json.dumps({'source_revision': revision}))
            old_path, previous_path = prefix/'releases'/old, prefix/'releases'/previous
            current = prefix/'current'
            current.symlink_to(old_path)
            value = {'schema_version':1, 'product':'poststeward',
                     'resolved_revision':old, 'release_path':str(old_path),
                     'install_prefix':str(prefix), 'bin_dir':str(binary),
                     'origin':'https://app.poststeward.com',
                     'runtime_tree_sha256':tree_digest(old_path),
                     'previous_revision':previous,
                     'previous_runtime_tree_sha256':tree_digest(previous_path),
                     'runtime_provenance':{'source_revision':old}}
            env = {'PATH':str(binary)+os.pathsep+os.environ.get('PATH', os.defpath),
                   'HOME':str(home), 'XDG_STATE_HOME':str(state),
                   'XDG_CONFIG_HOME':str(config), 'XDG_DATA_HOME':str(root/'xdgdata'),
                   'POSTSTEWARD_RUNTIME_CONFIG_DIR':str(root/'custom config'),
                   'POSTSTEWARD_RUNTIME_STATE_DIR':str(root/'custom state'),
                   'POSTSTEWARD_SETUP_STATE_DIR':str(root/'custom setup'),
                   'PYTHONDONTWRITEBYTECODE':'1', 'LANG':'C.UTF-8'}
            # setup-python's shared-library CPython requires its loader path.
            # Preserve only this toolchain setting, not the ambient provider
            # credentials, application roots or other runtime environment.
            if 'LD_LIBRARY_PATH' in os.environ:
                env['LD_LIBRARY_PATH'] = os.environ['LD_LIBRARY_PATH']
            receipt.write_text(json.dumps(value))
            shim = binary/'poststeward'
            with patch.dict(os.environ, env, clear=True):
                from ocpf_post.product_runtime import resolved_paths
                value['data_roots'] = {name:str(resolved_paths()[name].resolve()) for name in ('config','state','setup')}
                value['data_roots']['xdg_config_home'] = str(Path(os.environ['XDG_CONFIG_HOME']).resolve())
                value['receipt_path'] = str(receipt.resolve())
                receipt.write_text(json.dumps(value))
                shim.write_text(pinned_shim_text(value, prefix))
            shim.chmod(0o700)
            for name in ('systemctl', 'launchctl'):
                fake = binary/name
                fake.write_text(chr(10).join(['#!/bin/sh', 'exit 1', '']))
                fake.chmod(0o700)
            evidence = Path(env['POSTSTEWARD_RUNTIME_STATE_DIR'])/'evidence.json'
            evidence.parent.mkdir()
            evidence.write_text('durable evidence')

            def invoke(args, environment=env):
                return subprocess.run(args, env=environment, capture_output=True,
                                      text=True, timeout=30, check=False)

            result = invoke(['/bin/sh', str(shim), 'rollback', '--json'])
            self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
            review = json.loads(result.stdout)
            fault = root/'fault'
            fault.mkdir()
            (fault/'sitecustomize.py').write_text(chr(10).join([
                'import os',
                'original=os.replace',
                'def stop(source,destination,*args,**kwargs):',
                '    if os.fspath(destination)==os.environ.get(' + repr('TEST_RECEIPT') + '): os._exit(71)',
                '    return original(source,destination,*args,**kwargs)',
                'os.replace=stop',
                '',
            ]))
            result = invoke(['/bin/sh', str(shim), 'rollback', '--apply',
                             '--expected-sha256', review['review_sha256'], '--json'],
                            {**env, 'PYTHONPATH':str(fault), 'TEST_RECEIPT':str(receipt)})
            self.assertEqual(result.returncode, 71, result.stdout+result.stderr)
            journal = receipt.with_name('install.pending.json')
            self.assertTrue(journal.is_file())
            self.assertEqual(current.resolve(), previous_path)
            self.assertEqual(json.loads(receipt.read_text())['resolved_revision'], old)
            blocked = invoke(['/bin/sh', str(shim), '--version'])
            self.assertEqual(blocked.returncode, 2, blocked.stderr)
            command = shlex.split(json.loads(journal.read_text())['recovery_command'])
            direct = ['env', 'POSTSTEWARD_RUNTIME_RELEASE_SHA='+old,
                      'POSTSTEWARD_ORIGIN='+value['origin'], '/bin/sh',
                      str(old_path/'poststeward'), 'rollback', '--apply',
                      '--expected-sha256', review['review_sha256'], '--json']
            original_journal = journal.read_bytes()
            wrong = invoke(direct, {**env,
                'POSTSTEWARD_RUNTIME_STATE_DIR':str(root/'different-state')})
            self.assertNotEqual(wrong.returncode, 0, wrong.stdout)
            self.assertIn('data paths differ', wrong.stdout+wrong.stderr)
            self.assertEqual(journal.read_bytes(), original_journal)
            # The journal's own command must be usable from a fresh shell
            # without reconstructing the environment of the managed shim.
            ambient = {**env,
                'XDG_STATE_HOME':str(root/'ambient-state'),
                'XDG_CONFIG_HOME':str(root/'ambient-config'),
                'POSTSTEWARD_RUNTIME_CONFIG_DIR':str(root/'ambient-runtime-config'),
                'POSTSTEWARD_RUNTIME_STATE_DIR':str(root/'ambient-runtime-state'),
                'POSTSTEWARD_SETUP_STATE_DIR':str(root/'ambient-setup')}
            # A fresh shell must not make the real authority invisible.
            # These are inert fixture records, never a provider activation.
            import uuid
            marker = evidence.parent/'automation-authority.json'
            authority = {'schema_version':1, 'status':'active',
                         'operation_id':str(uuid.uuid4()), 'installation_id':str(uuid.uuid4()),
                         'authority_generation':1, 'review_sha256':'c'*64, 'runtime_revision':old,
                         'activated_at':'2026-01-01T00:00:00Z', 'updated_at':'2026-01-01T00:00:00Z'}
            marker.write_text(json.dumps(authority))
            marker.chmod(0o600)
            denied = invoke(command+['--json'], ambient)
            self.assertNotEqual(denied.returncode, 0, denied.stdout)
            self.assertIn('Deactivate with the reviewed local deactivation workflow', denied.stdout+denied.stderr)
            self.assertEqual(journal.read_bytes(), original_journal)
            self.assertEqual(json.loads(marker.read_text()), authority)
            marker.unlink()
            result = invoke(command+['--json'], ambient)
            self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
            recovered = json.loads(result.stdout)
            self.assertTrue(recovered['recovered'])
            self.assertFalse(recovered['publishing_authority'])
            self.assertFalse(journal.exists())
            final = json.loads(receipt.read_text())
            self.assertEqual(final['resolved_revision'], previous)
            self.assertEqual(final['previous_revision'], old)
            self.assertEqual(final['runtime_tree_sha256'], tree_digest(previous_path))
            self.assertEqual(current.resolve(), previous_path)
            self.assertEqual(evidence.read_text(), 'durable evidence')
            with patch.dict(os.environ, env, clear=True):
                self.assertEqual(shim.read_text(), pinned_shim_text(final, prefix))

    def test_delete_data_refuses_symbolic_ancestor_even_with_product_named_path(self):
        from ocpf_post import installed_lifecycle
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'actual'/'poststeward'/'runtime').mkdir(parents=True)
            (root/'redirect').symlink_to(root/'actual',target_is_directory=True)
            path=root/'redirect'/'poststeward'/'runtime'
            with patch.object(installed_lifecycle,'require_inactive'),patch.object(installed_lifecycle,'installation',return_value=({'resolved_revision':'a'*40},root/'prefix',root/'bin')),patch.object(installed_lifecycle,'resolved_paths',return_value={'config':path,'state':path,'setup':path}):
                with self.assertRaisesRegex(ValueError,'Custom data root'):
                    lifecycle('uninstall',retain_data=False)
                self.assertTrue(path.exists())

    def test_uninstall_preserves_lock_against_data_and_client_root_deletion(self):
        from ocpf_post import local_store
        from ocpf_post.product_runtime import resolved_paths
        for variant in ('state-parent', 'config-parent', 'setup-parent', 'client-parent', 'separated'):
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                prefix, binary = root/'data', root/'bin'
                binary.mkdir()
                revision = 'a'*40
                release = prefix/'releases'/revision
                release.mkdir(parents=True)
                (release/'poststeward').write_text('inert')
                (prefix/'current').symlink_to(release)
                receipt = root/'state'/'poststeward'/'install.json'
                receipt.parent.mkdir(parents=True)
                env = {'HOME': str(root), 'XDG_STATE_HOME': str(root/'state'),
                       'XDG_CONFIG_HOME': str(root/'state' if variant == 'client-parent' else root/'config'),
                       'POSTSTEWARD_RUNTIME_CONFIG_DIR': str(receipt.parent if variant == 'config-parent' else root/'config'/'poststeward'/'runtime'),
                       'POSTSTEWARD_RUNTIME_STATE_DIR': str(receipt.parent if variant == 'state-parent' else receipt.parent/'runtime'),
                       'POSTSTEWARD_SETUP_STATE_DIR': str(receipt.parent if variant == 'setup-parent' else receipt.parent/'setup')}
                with patch.dict(os.environ, env, clear=True), patch('ocpf_post.installed_lifecycle.require_inactive'):
                    roots = {name: str(resolved_paths()[name].resolve()) for name in ('config', 'state', 'setup')}
                    roots['xdg_config_home'] = str(Path(env['XDG_CONFIG_HOME']).resolve())
                    value = {'product': 'poststeward', 'resolved_revision': revision,
                             'release_path': str(release), 'install_prefix': str(prefix), 'bin_dir': str(binary),
                             'runtime_tree_sha256': tree_digest(release), 'origin': 'https://app.poststeward.com',
                             'data_roots': roots, 'receipt_path': str(receipt)}
                    receipt.write_text(json.dumps(value))
                    shim = binary/'poststeward'
                    shim.write_text(pinned_shim_text(value, prefix))
                    for name in ('config', 'state', 'setup'):
                        Path(roots[name]).mkdir(parents=True, exist_ok=True)
                    with local_store.locked(receipt):
                        pass
                    lock = Path(str(receipt) + '.lock')
                    inode = lock.stat().st_ino
                    if variant == 'separated':
                        review = lifecycle('uninstall', retain_data=False)
                        result = lifecycle('uninstall', retain_data=False, apply=True, expected_sha256=review['review_sha256'])
                        self.assertEqual(result['status'], 'uninstalled')
                        self.assertFalse(receipt.exists())
                    else:
                        with self.assertRaisesRegex(ValueError, 'overlaps installation coordination'):
                            lifecycle('uninstall', retain_data=False)
                        with self.assertRaisesRegex(ValueError, 'overlaps installation coordination'):
                            lifecycle('uninstall', retain_data=False, apply=True, expected_sha256='not-approved')
                        self.assertEqual(json.loads(receipt.read_text()), value)
                        self.assertTrue(shim.is_file())
                        self.assertEqual((prefix/'current').resolve(), release)
                        # The operator can still uninstall software while retaining
                        # data, without destroying the lock or reviewing deletion.
                        review = lifecycle('uninstall', retain_data=True)
                        lifecycle('uninstall', retain_data=True, apply=True, expected_sha256=review['review_sha256'])
                        self.assertFalse(receipt.exists())
                    self.assertEqual(lock.stat().st_ino, inode)

    def test_uninstall_archive_deletion_refuses_nested_coordination_and_data(self):
        from ocpf_post import local_store
        from ocpf_post.product_runtime import resolved_paths
        for variant in ('receipt', 'config', 'state', 'setup', 'client', 'separated'):
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                prefix, binary = root/'data', root/'bin'
                binary.mkdir()
                current = prefix/'releases'/('a'*40)
                previous = prefix/'releases'/('b'*40)
                for release in (current, previous):
                    release.mkdir(parents=True)
                    (release/'poststeward').write_text('inert')
                (prefix/'current').symlink_to(current)
                state_home = previous/'state' if variant == 'receipt' else root/'state'
                config_home = previous/'client' if variant == 'client' else root/'config'
                receipt = state_home/'poststeward'/'install.json'
                receipt.parent.mkdir(parents=True)
                env = {'HOME': str(root), 'XDG_STATE_HOME': str(state_home),
                       'XDG_CONFIG_HOME': str(config_home)}
                for name in ('config', 'state', 'setup'):
                    target = previous/'custom'/'poststeward'/name if variant == name else root/'preserved'/'poststeward'/name
                    key = 'POSTSTEWARD_SETUP_STATE_DIR' if name == 'setup' else 'POSTSTEWARD_RUNTIME_'+name.upper()+'_DIR'
                    env[key] = str(target)
                with patch.dict(os.environ, env, clear=True), patch('ocpf_post.installed_lifecycle.require_inactive'):
                    roots = {name: str(resolved_paths()[name].resolve()) for name in ('config', 'state', 'setup')}
                    roots['xdg_config_home'] = str(config_home.resolve())
                    value = {'product': 'poststeward', 'resolved_revision': 'a'*40,
                             'previous_revision': 'b'*40, 'release_path': str(current),
                             'install_prefix': str(prefix), 'bin_dir': str(binary),
                             'runtime_tree_sha256': tree_digest(current), 'origin': 'https://app.poststeward.com',
                             'data_roots': roots, 'receipt_path': str(receipt)}
                    receipt.write_text(json.dumps(value))
                    shim = binary/'poststeward'
                    shim.write_text(pinned_shim_text(value, prefix))
                    evidence = []
                    for path in [Path(roots[name]) for name in ('config', 'state', 'setup')] + [config_home/'poststeward']:
                        path.mkdir(parents=True, exist_ok=True)
                        item = path/'durable-evidence.json'
                        item.write_text('preserve')
                        evidence.append(item)
                    with local_store.locked(receipt):
                        pass
                    lock = Path(str(receipt) + '.lock')
                    inode = lock.stat().st_ino
                    if variant == 'separated':
                        review = lifecycle('uninstall', retain_data=True)
                        result = lifecycle('uninstall', retain_data=True, apply=True, expected_sha256=review['review_sha256'])
                        self.assertEqual(result['status'], 'uninstalled')
                        self.assertFalse(receipt.exists())
                        self.assertFalse(previous.exists())
                        self.assertFalse(current.exists())
                    else:
                        for retain_data in (True, False):
                            with self.assertRaisesRegex(ValueError, 'Managed release deletion overlaps'):
                                lifecycle('uninstall', retain_data=retain_data)
                            with self.assertRaisesRegex(ValueError, 'Managed release deletion overlaps'):
                                lifecycle('uninstall', retain_data=retain_data, apply=True, expected_sha256='not-approved')
                        self.assertEqual(json.loads(receipt.read_text()), value)
                        self.assertTrue(shim.is_file())
                        self.assertTrue(previous.is_dir())
                        self.assertEqual((prefix/'current').resolve(), current)
                    self.assertEqual(lock.stat().st_ino, inode)
                    self.assertTrue(all(item.read_text() == 'preserve' for item in evidence))

    def test_canonical_keyring_namespace_does_not_share_original_post_once(self):
        from ocpf_post.credential_keyring import _service
        with patch.dict(os.environ,{'POSTSTEWARD_RUNTIME_LINEAGE':'poststeward-local-runtime-v1'}):
            self.assertEqual(_service(),'poststeward/local-runtime')
        with patch.dict(os.environ,{},clear=True):
            self.assertEqual(_service(),'oneclickpostfactory/post-once')


if __name__=='__main__':unittest.main()
