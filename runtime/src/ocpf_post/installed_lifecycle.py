"""Reviewed lifecycle of installer-managed archives, independent of Git worktrees."""
from __future__ import annotations

from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import tempfile
from typing import Any

from ocpf_post import automation_authority, local_store
from ocpf_post.product_runtime import resolved_paths

LIFECYCLE_TRANSACTION_PROTOCOL = 1
SHA = re.compile(r'^[a-f0-9]{40}$')
SKIP = {'__pycache__', '.pytest_cache', '.ruff_cache', '.mypy_cache', '.git', '.venv',
        'venv', 'dist', 'build', 'htmlcov'}


def receipt_path() -> Path:
    return Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local' / 'state') / 'poststeward' / 'install.json'


def tree_digest(root: Path) -> str:
    value = hashlib.sha256()
    for path in sorted(root.rglob('*'), key=lambda path:path.relative_to(root).as_posix()):
        relative = path.relative_to(root)
        if any(part in SKIP or part.endswith('.egg-info') for part in relative.parts):
            continue
        if path.is_symlink():
            raise ValueError('Managed runtime contains a symbolic link')
        if not path.is_file() or path.name.endswith('.pyc') or path.name in {'.coverage', 'coverage.xml', 'unittest-results.log'}:
            continue
        data = path.read_bytes()
        value.update(relative.as_posix().encode() + b'\0' + str(len(data)).encode() + b'\0'
                     + hashlib.sha256(data).hexdigest().encode() + b'\n')
    return value.hexdigest()


def legacy_shim_text(value: dict[str, Any], prefix: Path) -> str:
    """Recognise the exact historical installer shim, not just its marker."""
    origin = value.get('origin')
    revision = value.get('resolved_revision')
    if not isinstance(origin, str) or not origin.startswith('https://') or not SHA.fullmatch(str(revision)):
        raise ValueError('Installer receipt origin or revision is invalid')
    current = prefix / 'current'
    return ("#!/bin/sh\n# managed-by: poststeward-installer\nset -eu\n"
            + "export POSTSTEWARD_ORIGIN=" + shlex.quote(origin) + "\n"
            + "export POSTSTEWARD_RUNTIME_ROOT=" + shlex.quote(str(current)) + "\n"
            + "export POSTSTEWARD_RUNTIME_RELEASE_SHA=" + shlex.quote(revision) + "\n"
            + "exec /bin/sh " + shlex.quote(str(current / 'poststeward')) + ' "$@"\n')


def pending_path() -> Path:
    return receipt_path().with_name('install.pending.json')


DATA_ROOT_ENV = (
    ('config', 'POSTSTEWARD_RUNTIME_CONFIG_DIR'),
    ('state', 'POSTSTEWARD_RUNTIME_STATE_DIR'),
    ('setup', 'POSTSTEWARD_SETUP_STATE_DIR'),
    ('xdg_config_home', 'XDG_CONFIG_HOME'),
)


def _resolved_data_roots() -> dict[str, str]:
    paths = resolved_paths()
    roots = {name: str(paths[name].resolve()) for name in ('config', 'state', 'setup')}
    roots['xdg_config_home'] = str(Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config').expanduser().resolve())
    return roots


def _validate_data_roots(value: dict[str, Any]) -> None:
    if 'data_roots' not in value and 'receipt_path' not in value:
        return  # legacy receipt: inspect only; installer must review adoption before mutation
    roots = _resolved_data_roots()
    if value.get('receipt_path') != str(receipt_path().resolve()) or value.get('data_roots') != roots:
        raise ValueError('Installation data roots differ from the recorded installation')


def supports_activation_interlock(target: Path) -> bool:
    source = target / 'src' / 'ocpf_post' / 'setup_activation.py'
    lifecycle_source = target / 'src' / 'ocpf_post' / 'installed_lifecycle.py'
    return (source.is_file() and not source.is_symlink()
            and lifecycle_source.is_file() and not lifecycle_source.is_symlink()
            and 'INSTALLATION_ACTIVATION_INTERLOCK_PROTOCOL = 1' in source.read_text().splitlines()
            and 'LIFECYCLE_TRANSACTION_PROTOCOL = 1' in lifecycle_source.read_text().splitlines())


def pinned_shim_text(value: dict[str, Any], prefix: Path, *, pre_interlock: bool = False) -> str:
    """Bind code and claimed release to one immutable path, including stale readers."""
    # Reuse the exact legacy identity validation; never interpolate untrusted shell text.
    legacy_shim_text(value, prefix)
    revision = value['resolved_revision']
    target = prefix / 'releases' / revision
    if value.get('release_path') != str(target):
        raise ValueError('Installer receipt release path is invalid')
    pending = shlex.quote(str(pending_path()))
    source = target / 'src' / 'ocpf_post' / 'installed_lifecycle.py'
    supports_transaction = (source.is_file() and not source.is_symlink()
                            and 'LIFECYCLE_TRANSACTION_PROTOCOL = 1' in source.read_text().splitlines())
    legacy_guard = ''
    if not supports_transaction:
        legacy_guard = ("case \"${1:-}\" in\n"
                        + "  rollback|uninstall|update)\n"
                        + "    printf '%s\\n' 'Retained runtime predates recoverable lifecycle; use the verified installer for software changes' >&2\n"
                        + "    exit 2 ;;\nesac\n")
    # Old archives cannot serialize managed activation. Keep diagnostics and
    # risk-reducing deactivation available; deny activation-capable routes.
    if not pre_interlock and not supports_activation_interlock(target):
        legacy_guard += ("case \"${1:-}\" in\n"
                         + "  --version|-h|--help|help|doctor|status|deactivate) ;;\n"
                         + "  *) printf '%s\\n' 'Retained runtime predates activation interlock; use the verified installer before activation' >&2; exit 2 ;;\n"
                         + "esac\n")
    root_exports = ''
    if 'data_roots' in value:
        roots = value['data_roots']
        if (not isinstance(roots, dict) or set(roots) != {name for name, _ in DATA_ROOT_ENV}
                or any(not isinstance(path, str) or not Path(path).is_absolute() for path in roots.values())
                or value.get('receipt_path') != str(receipt_path().resolve())):
            raise ValueError('Installer receipt data-root identity is invalid')
        root_exports = "export XDG_STATE_HOME=" + shlex.quote(str(receipt_path().resolve().parent.parent)) + "\n"
        for name, env in DATA_ROOT_ENV:
            root_exports += "export " + env + "=" + shlex.quote(roots[name]) + "\n"
    return ("#!/bin/sh\n# managed-by: poststeward-installer\nset -eu\n"
            + "if [ -e " + pending + " ] || [ -L " + pending + " ]; then\n"
            + "  printf '%s\\n' 'PostSteward installation transaction is pending; recover before running commands. Inspect install.pending.json: retry the exact install, or use the original reviewed rollback recovery_command.' >&2\n"
            + "  exit 2\nfi\n"
            + legacy_guard
            + root_exports
            + "export POSTSTEWARD_ORIGIN=" + shlex.quote(value['origin']) + "\n"
            + "export POSTSTEWARD_RUNTIME_ROOT=" + shlex.quote(str(target)) + "\n"
            + "export POSTSTEWARD_RUNTIME_RELEASE_SHA=" + shlex.quote(revision) + "\n"
            + "exec /bin/sh " + shlex.quote(str(target / 'poststeward')) + ' "$@"\n')


def installation() -> tuple[dict[str, Any], Path, Path]:
    path = receipt_path()
    if pending_path().exists() or pending_path().is_symlink():
        raise ValueError('PostSteward installation transaction is pending; recover before lifecycle changes')
    if not path.is_file() or path.is_symlink():
        raise ValueError('Installer receipt is missing or not a plain file')
    value = json.loads(path.read_text())
    if (not isinstance(value, dict) or value.get('product') != 'poststeward'
            or not SHA.fullmatch(str(value.get('resolved_revision', '')))):
        raise ValueError('Installer receipt identity is invalid')
    _validate_data_roots(value)
    prefix = Path(value.get('install_prefix') or Path(value['release_path']).parent.parent)
    binary = Path(value.get('bin_dir') or Path.home() / '.local' / 'bin')
    current = prefix / 'current'
    if not prefix.is_absolute() or prefix.is_symlink() or not current.is_symlink():
        raise ValueError('Installation is not a managed plain prefix/current symlink')
    expected = prefix / 'releases' / value['resolved_revision']
    if (not binary.is_absolute() or value.get('release_path') != str(expected)
            or (prefix / 'releases').is_symlink() or current.resolve() != expected.resolve()
            or expected.is_symlink() or not expected.is_dir()):
        raise ValueError('Current release changed independently of its installer receipt')
    if tree_digest(expected) != value.get('runtime_tree_sha256'):
        raise ValueError('Current runtime does not match its recorded tree digest')
    shim = binary / 'poststeward'
    if shim.is_symlink() or not shim.is_file():
        raise ValueError('PostSteward command is not an installer-managed plain shim')
    if shim.read_bytes() not in {legacy_shim_text(value, prefix).encode('utf-8'),
                                 pinned_shim_text(value, prefix).encode('utf-8'),
                                 pinned_shim_text(value, prefix, pre_interlock=True).encode('utf-8')}:
        raise ValueError('PostSteward command identity differs from its installer receipt')
    return value, prefix, binary


def require_inactive() -> None:
    root = resolved_paths()['state']
    path = automation_authority.path(root)
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError('Publishing authority marker is not a plain file; deactivate/review first')
    marker = automation_authority.read(root)
    if marker.get('status') == 'active':
        raise ValueError('Deactivate with the reviewed local deactivation workflow before lifecycle changes')
    from ocpf_post.host_platform import service_controller
    try:
        services = service_controller().inspect()
    except FileNotFoundError:
        services = {'timers': []}
    if any(row.get('active') or row.get('enabled') for row in services.get('timers', [])):
        raise ValueError('PostSteward background jobs are still enabled or loaded; deactivate first')


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _stage_file(path: Path, data: bytes, mode: int) -> Path:
    fd, name = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    staged = Path(name)
    try:
        with os.fdopen(fd, 'wb') as handle:
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        return staged
    except BaseException:
        staged.unlink(missing_ok=True)
        raise


def _receipt_bytes(value: dict[str, Any]) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False) + '\n').encode()


def _rollback_value(value: dict[str, Any], target: Path) -> dict[str, Any]:
    result = {**value, 'resolved_revision': value['previous_revision'],
              'release_path': str(target), 'runtime_tree_sha256': value['previous_runtime_tree_sha256'],
              'previous_revision': value['resolved_revision'],
              'previous_runtime_tree_sha256': value['runtime_tree_sha256']}
    # The retained release carries its own provenance, not the outgoing release's.
    if 'runtime_provenance' in value:
        provenance = target / 'POSTSTEWARD_RUNTIME_PROVENANCE.json'
        if provenance.is_symlink() or not provenance.is_file():
            raise ValueError('Retained runtime provenance is missing or invalid')
        result['runtime_provenance'] = json.loads(provenance.read_text())
        if not isinstance(result['runtime_provenance'], dict):
            raise ValueError('Retained runtime provenance is invalid')
    return result


def _validate_rollback_intent(intent: dict[str, Any], expected_sha256: str | None) -> tuple[Path, Path, dict[str, Any]]:
    """Check the reviewed transition and all actual surfaces before any recovery write."""
    if not isinstance(intent, dict) or intent.get('schema_version') != 1 or intent.get('action') != 'rollback':
        raise ValueError('Unrecognised pending installation transaction')
    review = intent.get('review')
    old = intent.get('old')
    new = intent.get('new')
    if not all(isinstance(x, dict) for x in (review, old, new)):
        raise ValueError('Invalid pending installation transaction')
    old_receipt = intent.get('old_receipt')
    if (not isinstance(old_receipt, str) or json.loads(old_receipt) != old
            or hashlib.sha256(old_receipt.encode()).hexdigest() != review.get('receipt_sha256')):
        raise ValueError('Pending rollback original receipt differs from the reviewed identity')
    review_hash = hashlib.sha256(json.dumps(review, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if review_hash != expected_sha256 or review_hash != intent.get('review_sha256'):
        raise ValueError('Pending rollback requires the original exact reviewed approval')
    if review.get('action') != 'rollback':
        raise ValueError('Pending rollback review is invalid')
    # Recovery must use the same reviewed state and configuration roots.
    # Otherwise the inactive check could inspect a different installation.
    if review.get('data_paths') != [str(resolved_paths()[name].resolve()) for name in ('config', 'state', 'setup')]:
        raise ValueError('Pending rollback data paths differ from the original review')
    prefix, binary = Path(review['install_prefix']), Path(review['bin_dir'])
    if (not prefix.is_absolute() or not binary.is_absolute()
            or prefix.resolve() != prefix or binary.resolve() != binary
            or (prefix / 'releases').is_symlink()):
        raise ValueError('Pending rollback has unsafe installation paths')
    for value in (old, new):
        _validate_data_roots(value)
        revision = value.get('resolved_revision')
        if (value.get('product') != 'poststeward' or not SHA.fullmatch(str(revision))
                or value.get('install_prefix', str(prefix)) != str(prefix)
                or value.get('bin_dir', str(binary)) != str(binary)):
            raise ValueError('Pending rollback release identity is invalid')
        target = prefix / 'releases' / revision
        if (value.get('release_path') != str(target) or target.is_symlink()
                or not target.is_dir() or tree_digest(target) != value.get('runtime_tree_sha256')):
            raise ValueError('Pending rollback release tree does not match its receipt')
    if (review.get('current_revision') != old['resolved_revision']
            or review.get('previous_revision') != new['resolved_revision']
            or old.get('previous_revision') != new['resolved_revision']
            or new != _rollback_value(old, Path(new['release_path']))):
        raise ValueError('Pending rollback is not the reviewed exact retained release')
    current, shim, receipt = prefix / 'current', binary / 'poststeward', receipt_path()
    if (not current.is_symlink() or current.resolve() not in
            {Path(old['release_path']), Path(new['release_path'])}
            or shim.is_symlink() or not shim.is_file()
            or receipt.is_symlink() or not receipt.is_file()):
        raise ValueError('Pending rollback surfaces are not managed old/new identities')
    # Only the exact previously recorded receipt or the exact prepared replacement is allowed.
    receipt_data = receipt.read_bytes()
    if not ((hashlib.sha256(receipt_data).hexdigest() == review.get('receipt_sha256')
             and json.loads(receipt_data) == old) or receipt_data == _receipt_bytes(new)):
        raise ValueError('Pending rollback receipt changed independently')
    if shim.read_bytes() not in {pinned_shim_text(old, prefix).encode(), pinned_shim_text(new, prefix).encode()}:
        raise ValueError('Pending rollback command changed independently')
    return prefix, binary, new


def _commit_rollback(intent: dict[str, Any], expected_sha256: str | None, *, recovering: bool = False) -> None:
    """Called only with the installation writer lock held; journal survives partial replacement."""
    prefix, binary, value = _validate_rollback_intent(intent, expected_sha256)
    pending, receipt, shim, current = pending_path(), receipt_path(), binary/'poststeward', prefix/'current'
    staged: list[Path] = []
    try:
        # Stage every artifact on its own destination filesystem before writing intent.
        fd, name = tempfile.mkstemp(prefix='.current-', dir=prefix)
        os.close(fd)
        staged_current = Path(name)
        staged.append(staged_current)
        staged_current.unlink()
        staged_current.symlink_to(value['release_path'])
        staged_receipt = _stage_file(receipt, _receipt_bytes(value), 0o600)
        staged.append(staged_receipt)
        staged_shim = _stage_file(shim, pinned_shim_text(value, prefix).encode(), 0o755)
        staged.append(staged_shim)
        for directory in {prefix, receipt.parent, binary}:
            _sync_directory(directory)
        _validate_data_roots(value)
        require_inactive()
        if not recovering:
            if pending.exists() or pending.is_symlink():
                raise ValueError('Another installation transaction is pending')
            local_store.write(pending, intent)
        # Any crash from here until journal removal must leave a recoverable intent.
        for temporary, destination in ((staged_shim, shim), (staged_current, current), (staged_receipt, receipt)):
            os.replace(temporary, destination)
            _sync_directory(destination.parent)
        pending.unlink()
        _sync_directory(pending.parent)
    finally:
        for temporary in staged:
            temporary.unlink(missing_ok=True)


def _recover_rollback(expected_sha256: str | None) -> dict[str, Any]:
    pending = pending_path()
    if pending.is_symlink() or not pending.is_file():
        raise ValueError('Pending installation transaction is not a plain file')
    intent = json.loads(pending.read_text())
    running = os.environ.get('POSTSTEWARD_RUNTIME_RELEASE_SHA')
    if running and (not isinstance(intent, dict) or running != (intent.get('old') or {}).get('resolved_revision')):
        raise ValueError('Recovery requires the original reviewed runtime release')
    _commit_rollback(intent, expected_sha256, recovering=True)
    return {'status': 'rolled_back', **intent['review'], 'review_sha256': expected_sha256,
            'publishing_authority': False, 'recovered': True}



@contextmanager
def managed_writer_lock(path: Path):
    """Own one verified receipt-sibling descriptor, never follow a lock symlink."""
    import fcntl
    local_store.ensure_private_dir(path.parent)
    lock = Path(str(path) + '.lock')

    def validate(opened=None):
        try:
            named = lock.lstat()
        except FileNotFoundError as exc:
            if opened is not None:
                raise ValueError('Installation writer lock identity changed') from exc
            raise
        if not stat.S_ISREG(named.st_mode) or named.st_uid != os.getuid():
            raise ValueError('Installation writer lock is not a plain owned file')
        if opened is not None and (not stat.S_ISREG(opened.st_mode)
                or opened.st_uid != os.getuid()
                or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)):
            raise ValueError('Installation writer lock identity changed')

    try:
        validate()
    except FileNotFoundError:
        pass
    try:
        fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EISDIR):
            raise ValueError('Installation writer lock is not a plain owned file') from exc
        raise
    try:
        opened = os.fstat(fd)
        validate(opened)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        validate(opened)
        yield
    finally:
        os.close(fd)


def lifecycle(action: str, *, retain_data: bool = True, apply: bool = False,
              expected_sha256: str | None = None) -> dict[str, Any]:
    if action not in {'rollback', 'uninstall'}:
        raise ValueError('Unknown installed lifecycle action')
    if not apply:
        return _lifecycle(action, retain_data=retain_data, apply=False, expected_sha256=expected_sha256)
    # Preview is not an admission: revalidate the reviewed mutation under a single writer lock.
    try:
        with managed_writer_lock(receipt_path()):
            require_inactive()
            if pending_path().exists() or pending_path().is_symlink():
                if action != 'rollback':
                    raise ValueError('Recover the pending installation transaction before uninstall')
                return _recover_rollback(expected_sha256)
            return _lifecycle(action, retain_data=retain_data, apply=True, expected_sha256=expected_sha256)
    except BlockingIOError as exc:
        raise ValueError('Another installation lifecycle writer holds the lock') from exc


def _lifecycle(action: str, *, retain_data: bool, apply: bool,
               expected_sha256: str | None) -> dict[str, Any]:
    require_inactive()
    value, prefix, binary = installation()
    if apply and 'data_roots' not in value:
        raise ValueError('Legacy installation data roots are unrecorded; use the verified installer to review and adopt original roots before lifecycle changes')
    running = os.environ.get('POSTSTEWARD_RUNTIME_RELEASE_SHA')
    if running and running != value['resolved_revision']:
        raise ValueError('Running command release is stale; obtain a new lifecycle review')
    if apply:
        running_target = Path(value['release_path'])
        activation_source = running_target / 'src' / 'ocpf_post' / 'setup_activation.py'
        if (activation_source.exists() or activation_source.is_symlink()) and not supports_activation_interlock(running_target):
            raise ValueError('Current runtime predates activation interlock; use the verified installer with --legacy-quiescent')
    previous = value.get('previous_revision')
    target = prefix / 'releases' / str(previous)
    if action == 'rollback':
        if not SHA.fullmatch(str(previous)) or not target.is_dir() or target.is_symlink():
            raise ValueError('No retained previous exact release is available')
        if tree_digest(target) != value.get('previous_runtime_tree_sha256'):
            raise ValueError('Previous release no longer matches its saved tree digest')
        env = dict(os.environ, POSTSTEWARD_RUNTIME_RELEASE_SHA=previous)
        for route in (['--version'], ['help', '--json']):
            result = subprocess.run(['/bin/sh', str(target / 'poststeward'), *route], env=env,
                                    capture_output=True, timeout=30, check=False)
            if result.returncode:
                raise ValueError('Previous release does not pass CLI proof; current release preserved')
    data_paths = list(resolved_paths()[name] for name in ('config', 'state', 'setup'))
    client_dir = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'poststeward'
    if action == 'uninstall' and not retain_data:
        # Never interpret custom owner/reference paths as implicitly removable.
        for path in data_paths:
            if 'poststeward' not in path.parts or path.is_symlink() or path.absolute() != path.resolve():
                raise ValueError('Custom data root cannot be safely deleted; retain data and remove it manually after review')
        # A recursive deletion must not unlink the receipt-sibling lock while
        # its writer still holds that inode. Keep coordination outside every
        # data directory this operation can remove, including the client store.
        coordination = receipt_path().parent.resolve()
        for path in (*data_paths, client_dir):
            root = path.resolve()
            if root == coordination or root in coordination.parents:
                raise ValueError('Data deletion overlaps installation coordination; retain data and remove it manually after review')
    releases_to_delete = []
    if action == 'uninstall':
        # Even retain-data uninstall removes archives. Custom roots may be
        # nested under a retained archive, including the held receipt lock.
        # Validate every archive deletion before unlinking any metadata.
        protected_roots = [receipt_path().parent.resolve(), client_dir.resolve(),
                           *(path.resolve() for path in data_paths)]
        for release in (prefix / 'releases').iterdir():
            if (release.name in {value['resolved_revision'], previous}
                    and release.is_dir() and not release.is_symlink()):
                archive = release.resolve()
                if any(archive == path or archive in path.parents for path in protected_roots):
                    raise ValueError('Managed release deletion overlaps installation coordination or data; migrate roots before uninstall')
                releases_to_delete.append(release)
    review = {'action': action, 'install_prefix': str(prefix), 'bin_dir': str(binary),
              'current_revision': value['resolved_revision'], 'previous_revision': previous,
              'retain_data': retain_data, 'data_paths': [str(x.resolve()) if action == 'rollback' else str(x) for x in data_paths],
              'receipt_sha256': hashlib.sha256(receipt_path().read_bytes()).hexdigest()}
    review_hash = hashlib.sha256(json.dumps(review, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if not apply:
        return {'status': 'preview', **review, 'review_sha256': review_hash,
                'boundary': 'Software-only change while inactive. Durable publication evidence is never rolled back. Re-activation requires new review.'}
    if expected_sha256 != review_hash:
        raise ValueError('Installed lifecycle review changed')
    if action == 'rollback':
        # A legacy descriptor cannot observe the transaction marker. Do not mutate
        # it through this path; the installer migration must establish quiescence.
        shim = binary / 'poststeward'
        if shim.read_bytes() != pinned_shim_text(value, prefix).encode():
            raise ValueError('Legacy command shim requires a quiescent installer migration before rollback')
        old_receipt = receipt_path().read_bytes().decode('utf-8')
        # Recovery bypasses the pending shim, so it must restore the same
        # recorded environment that the shim would have supplied.
        recovery_env = ['XDG_STATE_HOME=' + str(receipt_path().resolve().parent.parent)]
        recovery_env.extend(env + '=' + value['data_roots'][name] for name, env in DATA_ROOT_ENV)
        recovery_command = shlex.join(['env', *recovery_env,
                                      'POSTSTEWARD_RUNTIME_RELEASE_SHA=' + value['resolved_revision'],
                                      'POSTSTEWARD_ORIGIN=' + value['origin'], '/bin/sh',
                                      str(Path(value['release_path']) / 'poststeward'), 'rollback',
                                      '--apply', '--expected-sha256', review_hash])
        intent = {'schema_version': 1, 'action': 'rollback', 'review': review,
                  'review_sha256': review_hash, 'old': value, 'old_receipt': old_receipt,
                  'new': _rollback_value(value, target), 'recovery_command': recovery_command}
        _commit_rollback(intent, expected_sha256)
    else:
        (binary / 'poststeward').unlink()
        (prefix / 'current').unlink()
        # Delete only exact managed archive directories; unrelated prefix files stay.
        for release in releases_to_delete:
            shutil.rmtree(release)
        receipt_path().unlink()
        if not retain_data:
            for path in data_paths:
                if path.exists():
                    shutil.rmtree(path)
            if client_dir.exists() and not client_dir.is_symlink():
                shutil.rmtree(client_dir)
    return {'status': 'rolled_back' if action == 'rollback' else 'uninstalled', **review,
            'review_sha256': review_hash, 'publishing_authority': False,
            'cloud_installation_revocation': 'Owner may revoke the inactive installation in the workspace.'}
