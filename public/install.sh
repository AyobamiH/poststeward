#!/usr/bin/env bash
set -euo pipefail

VERSION="${POSTSTEWARD_INSTALL_VERSION:-stable}"
PREFIX="${POSTSTEWARD_INSTALL_PREFIX:-${XDG_DATA_HOME:-$HOME/.local/share}/poststeward}"
BIN_DIR="${POSTSTEWARD_BIN_DIR:-$HOME/.local/bin}"
ORIGIN="${POSTSTEWARD_ORIGIN:-https://app.poststeward.com}"
DISTRIBUTION_ORIGIN="${POSTSTEWARD_DISTRIBUTION_ORIGIN:-https://poststeward.com}"
REPOSITORY="${POSTSTEWARD_INSTALL_REPOSITORY:-AyobamiH/poststeward}"
NO_ONBOARD=0
DRY_RUN=0
VERIFY=1
LEGACY_QUIESCENT=0
ADOPT_DATA_ROOTS=0

usage() {
  cat <<'EOF'
PostSteward installer

Usage:
  curl -fsSL --proto '=https' --tlsv1.2 https://poststeward.com/install.sh | bash
  curl -fsSL --proto '=https' --tlsv1.2 https://poststeward.com/install.sh | bash -s -- [options]

Options:
  --version <channel|ref|sha> Release channel/ref/SHA (default: stable)
  --beta                    Install the beta ref
  --prefix <absolute-path>  Product data prefix (default: ~/.local/share/poststeward)
  --bin-dir <absolute-path> Command directory (default: ~/.local/bin)
  --origin <https-origin>   Hosted PostSteward origin (default: https://app.poststeward.com)
  --no-onboard              Install and verify without starting machine pairing
  --legacy-quiescent        Confirm all legacy commands and services are stopped before migration
  --adopt-data-roots         Confirm reviewed original config/state/setup roots for an unbound legacy receipt
  --no-verify               Skip candidate runtime smoke verification
  --dry-run                 Resolve and print the plan without changing files
  -h, --help                Show this help
EOF
}

fail() {
  printf 'PostSteward install blocked: %s\n' "$*" >&2
  exit 2
}

while (($#)); do
  case "$1" in
    --version) (($# >= 2)) || fail "--version requires a value"; VERSION="$2"; shift 2 ;;
    --beta) VERSION="beta"; shift ;;
    --prefix) (($# >= 2)) || fail "--prefix requires a value"; PREFIX="$2"; shift 2 ;;
    --bin-dir) (($# >= 2)) || fail "--bin-dir requires a value"; BIN_DIR="$2"; shift 2 ;;
    --origin) (($# >= 2)) || fail "--origin requires a value"; ORIGIN="$2"; shift 2 ;;
    --no-onboard) NO_ONBOARD=1; shift ;;
    --legacy-quiescent) LEGACY_QUIESCENT=1; shift ;;
    --adopt-data-roots) ADOPT_DATA_ROOTS=1; shift ;;
    --no-verify) VERIFY=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
done

case "$PREFIX" in /*) ;; *) fail "--prefix must be absolute" ;; esac
case "$BIN_DIR" in /*) ;; *) fail "--bin-dir must be absolute" ;; esac
case "$ORIGIN" in https://*) ;; *) fail "--origin must be HTTPS" ;; esac
case "$VERSION" in
  *[!A-Za-z0-9._-]*) fail "--version accepts a tag/ref name or exact 40-character SHA" ;;
esac

command -v python3 >/dev/null 2>&1 || fail "Python 3.10+ is required. macOS: install Python from python.org or an existing Homebrew (brew install python). Ubuntu/WSL: sudo apt install python3. Then rerun; no installation files changed."
command -v tar >/dev/null 2>&1 || fail "tar is required"
python3 - <<'PY' || fail "Python 3.10 or newer is required"
import sys
raise SystemExit(0 if sys.version_info >= (3, 10) else 1)
PY

# Bound each network transfer; retry only transient transport errors. Never
# parse or extract a partially downloaded archive, and never alter the current
# installed release/receipt until the candidate passes verification.
if command -v curl >/dev/null 2>&1; then
  fetch_file() {
    local url="$1" destination="$2" part attempt code
    part="$destination.partial.$$"
    for attempt in 1 2 3; do
      rm -f -- "$part"
      if curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 \
          --connect-timeout 10 --max-time 60 "$url" -o "$part"; then
        mv -f -- "$part" "$destination"
        return 0
      else
        code=$?
        rm -f -- "$part"
        # Do not retry permanent HTTP (curl 22), TLS trust or local-file errors.
        case "$code" in
          5|6|7|18|28|35|52|55|56|92) ;;
          *) return "$code" ;;
        esac
        if (( attempt < 3 )); then sleep 1; fi
      fi
    done
    return "$code"
  }
elif command -v wget >/dev/null 2>&1; then
  fetch_file() {
    local url="$1" destination="$2" part attempt code
    part="$destination.partial.$$"
    for attempt in 1 2 3; do
      rm -f -- "$part"
      # wget --timeout is an inactivity deadline, not a total transfer limit.
      # Python is already a required dependency; supervise the entire process.
      if python3 - "$url" "$part" <<'PY_WGET'
import subprocess, sys
try:
    result = subprocess.run(
        ["wget", "-q", "--https-only", "--timeout=60", "--tries=1",
         "-O", sys.argv[2], sys.argv[1]],
        timeout=60, check=False,
    )
except subprocess.TimeoutExpired:
    raise SystemExit(124)
raise SystemExit(result.returncode)
PY_WGET
      then
        mv -f -- "$part" "$destination"
        return 0
      else
        code=$?
        rm -f -- "$part"
        # wget status 4 is network failure; don't retry HTTP/SSL/auth failures.
        case "$code" in 4|124) ;; *) return "$code" ;; esac
        if (( attempt < 3 )); then sleep 1; fi
      fi
    done
    return "$code"
  }
else
  fail "curl or wget is required"
fi

TMP="$(mktemp -d)"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

EXPECTED_RUNTIME_TREE_SHA=""
if [[ "$VERSION" = "stable" || "$VERSION" = "beta" ]]; then
  META="$TMP/release.json"
  fetch_file "$DISTRIBUTION_ORIGIN/releases/$VERSION.json" "$META"
  MANIFEST_VALUES="$(python3 - "$META" "$VERSION" <<'PY'
from datetime import datetime, timezone
import json, re, sys
value=json.load(open(sys.argv[1],encoding="utf-8"))
channel=sys.argv[2]
required={"schema_version":1,"product":"poststeward","channel":channel}
if any(value.get(k) != v for k,v in required.items()):
    raise SystemExit("release manifest identity mismatch")
sha=str(value.get("revision") or "").lower()
tree=str(value.get("runtime_tree_sha256") or "").lower()
if not re.fullmatch(r"[0-9a-f]{40}",sha) or not re.fullmatch(r"[0-9a-f]{64}",tree):
    raise SystemExit("release manifest digest/revision invalid")
try:
    expiry=datetime.fromisoformat(str(value["expires_at"]).replace("Z","+00:00"))
except Exception:
    raise SystemExit("release manifest expiry invalid")
if expiry <= datetime.now(timezone.utc):
    raise SystemExit("release manifest expired")
print(sha)
print(tree)
PY
  )" || fail "release channel metadata is invalid, stale or unavailable"
  RESOLVED_SHA="$(printf '%s\n' "$MANIFEST_VALUES" | sed -n '1p')"
  EXPECTED_RUNTIME_TREE_SHA="$(printf '%s\n' "$MANIFEST_VALUES" | sed -n '2p')"
elif [[ "$VERSION" =~ ^[0-9a-fA-F]{40}$ ]]; then
  RESOLVED_SHA="$(printf '%s' "$VERSION" | tr 'A-F' 'a-f')"
else
  META="$TMP/commit.json"
  fetch_file "https://api.github.com/repos/$REPOSITORY/commits/$VERSION" "$META"
  RESOLVED_SHA="$(python3 - "$META" <<'PY'
import json, re, sys
value=json.load(open(sys.argv[1],encoding="utf-8"))
sha=str(value.get("sha") or "")
if not re.fullmatch(r"[0-9a-f]{40}", sha):
    raise SystemExit(2)
print(sha)
PY
  )" || fail "could not resolve requested PostSteward ref"
fi

RELEASES="$PREFIX/releases"
RELEASE="$RELEASES/$RESOLVED_SHA"
CURRENT="$PREFIX/current"
SHIM="$BIN_DIR/poststeward"
RECEIPT="${XDG_STATE_HOME:-$HOME/.local/state}/poststeward/install.json"
ARCHIVE="$TMP/poststeward.tar.gz"
EXTRACTED="$TMP/extracted"
CANDIDATE="$TMP/candidate"

printf '%s\n' "PostSteward install plan"
printf '  requested: %s\n' "$VERSION"
printf '  revision:  %s\n' "$RESOLVED_SHA"
printf '  repository:%s\n' " $REPOSITORY"
printf '  origin:    %s\n' "$ORIGIN"
printf '  release:   %s\n' "$RELEASE"
printf '  command:   %s\n' "$SHIM"
printf '  config:    %s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/poststeward"
printf '  state:     %s\n' "${XDG_STATE_HOME:-$HOME/.local/state}/poststeward"

if ((DRY_RUN)); then
  printf '%s\n' "Dry run only; no files changed."
  exit 0
fi

# The standalone installer cannot import lifecycle code from a legacy runtime.
# Keep its journal and pinned shim format compatible with installed_lifecycle.py.
installation_transaction() {
  python3 - "$1" "$PREFIX" "$BIN_DIR" "$RECEIPT" "$RESOLVED_SHA" "$ORIGIN" "$REPOSITORY" "$VERSION" "$LEGACY_QUIESCENT" "$ADOPT_DATA_ROOTS" "$EXPECTED_RUNTIME_TREE_SHA" "${ACTUAL_RUNTIME_TREE_SHA:-}" "${TRANSACTION_ROOTS:-}" <<'PY_TRANSACTION'
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
import json, os, re, shlex, shutil, subprocess, sys, tempfile

mode, prefix, binary, receipt, revision, origin, repository, requested, quiescent, adopt_roots, expected_digest, actual_digest, preflight_roots = sys.argv[1:]
prefix, binary, receipt = map(Path, (prefix, binary, receipt))
current, shim = prefix / "current", binary / "poststeward"
pending = receipt.with_name("install.pending.json")
quarantine = binary / ".poststeward-legacy-quarantine"
release = prefix / "releases" / revision

# Match the product entrypoint's path resolution, including public overrides.
# Bind the actual roots, not only the release and receipt path, to the intent.
home = Path.home()
config_home = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config").expanduser()
state_home = Path(os.environ.get("XDG_STATE_HOME") or home / ".local" / "state").expanduser()
root_settings = (
    ("config", "POSTSTEWARD_RUNTIME_CONFIG_DIR", config_home / "poststeward" / "runtime"),
    ("state", "POSTSTEWARD_RUNTIME_STATE_DIR", state_home / "poststeward" / "runtime"),
    ("setup", "POSTSTEWARD_SETUP_STATE_DIR", state_home / "poststeward" / "setup"),
    ("xdg_config_home", "XDG_CONFIG_HOME", config_home),
)

def resolve_data_roots():
    return {name: str(Path(os.environ.get(env) or default).expanduser().resolve())
            for name, env, default in root_settings}

data_roots = resolve_data_roots()

def exists(path):
    return path.exists() or path.is_symlink()

def plain(path):
    return path.is_file() and not path.is_symlink()

def check(condition, message):
    if not condition:
        raise SystemExit(message)

def digest(root):
    result = sha256()
    skip = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".git",
            ".venv", "venv", "dist", "build", "htmlcov"}
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        rel = path.relative_to(root)
        if any(p in skip or p.endswith(".egg-info") for p in rel.parts):
            continue
        check(not path.is_symlink(), "Managed runtime contains a symbolic link")
        if not path.is_file() or path.name.endswith(".pyc") or path.name in {".coverage", "coverage.xml", "unittest-results.log"}:
            continue
        data = path.read_bytes()
        result.update(rel.as_posix().encode() + b"\0" + str(len(data)).encode() + b"\0"
                      + sha256(data).hexdigest().encode() + b"\n")
    return result.hexdigest()

def receipt_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()

def validate(value):
    check(isinstance(value, dict) and value.get("schema_version") == 1
          and value.get("product") == "poststeward"
          and re.fullmatch(r"[a-f0-9]{40}", str(value.get("resolved_revision")))
          and isinstance(value.get("origin"), str) and value["origin"].startswith("https://")
          and value.get("install_prefix", str(prefix)) == str(prefix)
          and value.get("bin_dir", str(binary)) == str(binary),
          "Installer receipt identity is invalid")
    if "data_roots" in value or "receipt_path" in value:
        check(value.get("receipt_path") == str(receipt) and value.get("data_roots") == data_roots,
              "Installation data roots differ from the recorded installation; restore the original environment")
    target = prefix / "releases" / value["resolved_revision"]
    check(value.get("release_path") == str(target) and target.is_dir() and not target.is_symlink()
          and plain(target / "poststeward")
          and digest(target) == value.get("runtime_tree_sha256"),
          "existing embedded runtime does not match its recorded tree digest")
    return target

def supports_activation_interlock(target):
    source = target / "src" / "ocpf_post" / "setup_activation.py"
    lifecycle_source = target / "src" / "ocpf_post" / "installed_lifecycle.py"
    return (source.is_file() and not source.is_symlink()
            and lifecycle_source.is_file() and not lifecycle_source.is_symlink()
            and "INSTALLATION_ACTIVATION_INTERLOCK_PROTOCOL = 1" in source.read_text().splitlines()
            and "LIFECYCLE_TRANSACTION_PROTOCOL = 1" in lifecycle_source.read_text().splitlines())

def shim_bytes(value, legacy=False, pre_interlock=False):
    target = current if legacy else prefix / "releases" / value["resolved_revision"]
    text = "#!/bin/sh\n# managed-by: poststeward-installer\nset -eu\n"
    if not legacy:
        marker = shlex.quote(str(pending))
        text += ("if [ -e " + marker + " ] || [ -L " + marker + " ]; then\n"
                 + "  printf '%s\\n' 'PostSteward installation transaction is pending; recover before running commands. Inspect install.pending.json: retry the exact install, or use the original reviewed rollback recovery_command.' >&2\n"
                 + "  exit 2\nfi\n")
        source = target / "src" / "ocpf_post" / "installed_lifecycle.py"
        if not (source.is_file() and not source.is_symlink()
                and "LIFECYCLE_TRANSACTION_PROTOCOL = 1" in source.read_text().splitlines()):
            text += ("case \"${1:-}\" in\n"
                     + "  rollback|uninstall|update)\n"
                     + "    printf '%s\\n' 'Retained runtime predates recoverable lifecycle; use the verified installer for software changes' >&2\n"
                     + "    exit 2 ;;\nesac\n")
        if not pre_interlock and not supports_activation_interlock(target):
            text += ("case \"${1:-}\" in\n"
                         + "  --version|-h|--help|help|doctor|status|deactivate) ;;\n"
                         + "  *) printf '%s\\n' 'Retained runtime predates activation interlock; use the verified installer before activation' >&2; exit 2 ;;\n"
                         + "esac\n")
        if "data_roots" in value:
            text += "export XDG_STATE_HOME=" + shlex.quote(str(receipt.parent.parent)) + "\n"
            for name, env, _ in root_settings:
                text += "export " + env + "=" + shlex.quote(value["data_roots"][name]) + "\n"
    return (text + "export POSTSTEWARD_ORIGIN=" + shlex.quote(value["origin"]) + "\n"
            + "export POSTSTEWARD_RUNTIME_ROOT=" + shlex.quote(str(target)) + "\n"
            + "export POSTSTEWARD_RUNTIME_RELEASE_SHA=" + shlex.quote(value["resolved_revision"]) + "\n"
            + "exec /bin/sh " + shlex.quote(str(target / "poststeward")) + ' "$@"\n').encode()

def legacy_descriptor_clear(path):
    # Explicit maintenance quiescence remains required across users/namespaces.
    # This additionally fences visible descriptors of the installation account.
    if shutil.which("lsof") is not None:
        readers = subprocess.run(["lsof", "-t", str(path)], capture_output=True, text=True, timeout=10)
        return readers.returncode == 1 and not readers.stdout.strip() and not readers.stderr.strip()
    if sys.platform != "linux":
        return False
    try:
        proc = Path("/proc")
        if not (proc / "self" / "fd").is_dir():
            return False
        info = path.stat()
        identity = (info.st_dev, info.st_ino)
        uid = os.geteuid()
        for process in proc.iterdir():
            if not process.name.isdecimal():
                continue
            try:
                status = (process / "status").read_text()
                uids = next(line.split()[1:] for line in status.splitlines() if line.startswith("Uid:"))
                if uid not in map(int, uids):
                    continue
                for thread in (process / "task").iterdir():
                    try:
                        for descriptor in (thread / "fd").iterdir():
                            try:
                                opened = descriptor.stat()
                            except (FileNotFoundError, ProcessLookupError):
                                continue
                            if (opened.st_dev, opened.st_ino) == identity:
                                return False
                    except (FileNotFoundError, ProcessLookupError):
                        continue
            except (FileNotFoundError, ProcessLookupError):
                continue
        return True
    except (OSError, StopIteration, ValueError):
        return False

def sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def stage(path, data, mode):
    fd, name = tempfile.mkstemp(prefix="." + path.name + "-", dir=path.parent)
    with os.fdopen(fd, "wb") as out:
        os.fchmod(out.fileno(), mode)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    return Path(name)

def replace(path, staged):
    os.replace(staged, path)
    sync_dir(path.parent)

check(all(p.is_absolute() and p.resolve() == p for p in (prefix, binary, receipt.parent))
      and not (prefix / "releases").is_symlink(), "Unsafe installation paths")
# Runtime archives must remain immutable and independently removable. A
# custom data directory inside an archive would be lost at uninstall; a
# replacement root containing archive storage can invalidate the running code.
# Reject before creating the lock or directories, and again under the lock
# before transport and metadata promotion.
archives = (prefix / "releases").resolve()
client = (Path(data_roots["xdg_config_home"]) / "poststeward").resolve()
for root in [client, *(Path(data_roots[name]) for name in ("config", "state", "setup"))]:
    check(root != archives and root not in archives.parents and archives not in root.parents,
          "Managed release storage overlaps customer data roots; migrate roots before installing")
for root in (receipt.parent, binary):
    check(root != archives and archives not in root.parents,
          "Managed release storage overlaps installation coordination or command directory")
# Restore may replace a configuration or state directory; uninstall may
# remove a customer data directory. Neither may replace or delete the
# coordination inode or turn a coordination file into a directory.
# Ordinary runtime/setup children of the receipt directory remain valid.
coordination = (receipt, receipt.with_name(receipt.name + ".lock"), pending)
for root in [client, *(Path(data_roots[name]) for name in ("config", "state", "setup"))]:
    check(all(root != path and root not in path.parents and path not in root.parents
              for path in coordination),
          "Customer data roots overlap installation coordination; migrate roots before installing")
if mode == "paths":
    raise SystemExit(0)
if mode == "commit":
    check(json.loads(preflight_roots) == data_roots,
          "Installation data roots differ from preflight; retry after restoring the original environment")
old_text = None
old = None
legacy = False
recovering = exists(pending)
if recovering:
    check(plain(pending), "Pending installation transaction is not a plain file")
    intent = json.loads(pending.read_text())
    check(isinstance(intent, dict) and intent.get("schema_version") == 1 and intent.get("action") == "install",
          "Pending rollback requires the original reviewed rollback recovery, not installation")
    check(intent.get("data_roots") == data_roots,
          "Pending install data roots differ; restore the original transaction environment")
    old_text, new, legacy = intent["old_receipt"], intent["new"], intent["legacy"]
    check(isinstance(legacy, bool) and (old_text is None or isinstance(old_text, str)),
          "Invalid pending installation intent")
    old = json.loads(old_text) if old_text is not None else None
    check(not legacy or old is not None, "Invalid legacy migration intent")
    new_target = validate(new)
    check(new.get("data_roots") == data_roots and new.get("receipt_path") == str(receipt),
          "Pending install does not contain the reviewed installation data roots")
    check(new_target == release and new.get("origin") == origin and new.get("repository") == repository
          and (not expected_digest or new.get("runtime_tree_sha256") == expected_digest),
          "Pending install requires the same exact revision, origin and repository")
    targets = {new_target}
    shims = {shim_bytes(new), shim_bytes(new, pre_interlock=True)}
    receipts = {receipt_bytes(new)}
    if old is not None:
        targets.add(validate(old))
        check(old["origin"] == new["origin"], "Pending installation changes paired Cloud origin")
        changed = old["resolved_revision"] != new["resolved_revision"]
        check(new.get("previous_revision") == (old["resolved_revision"] if changed else old.get("previous_revision"))
              and new.get("previous_runtime_tree_sha256") == (old["runtime_tree_sha256"] if changed else old.get("previous_runtime_tree_sha256")),
              "Pending installation retained release provenance differs")
        shims.update({shim_bytes(old, legacy), shim_bytes(old, legacy, pre_interlock=True)})
        receipts.add(old_text.encode())
    check((not exists(current) and old is None) or (current.is_symlink() and current.resolve() in targets),
          "Pending installation current target changed independently")
    check((not exists(shim) and old is None) or (plain(shim) and shim.read_bytes() in shims),
          "Pending installation command changed independently")
    check((not exists(receipt) and old is None) or (plain(receipt) and receipt.read_bytes() in receipts),
          "Pending installation receipt changed independently")
else:
    if any(exists(p) for p in (receipt, current, shim)):
        check(plain(receipt), "refusing to overwrite unrelated command or incomplete installation receipt")
        old_text = receipt.read_bytes().decode("utf-8")
        old = json.loads(old_text)
        target = validate(old)
        running = os.environ.get("POSTSTEWARD_RUNTIME_RELEASE_SHA")
        check(not running or running == old["resolved_revision"], "Running command release is stale; obtain a new lifecycle review")
        check(old["origin"] == origin, "Existing installation Cloud origin differs; preserve pairing origin")
        check(current.is_symlink() and current.resolve() == target, "Current release differs from installation receipt")
        check(plain(shim), "refusing to overwrite unrelated command")
        legacy = shim.read_bytes() == shim_bytes(old, True)
        check(legacy or shim.read_bytes() in {shim_bytes(old), shim_bytes(old, pre_interlock=True)},
              "refusing to overwrite unrelated command or mixed release identity")
unbound_old = old is not None and "data_roots" not in old
if unbound_old:
    check(quiescent == "1" and adopt_roots == "1",
          "Legacy installation data roots are unrecorded; verify original config/state/setup roots and stop all commands/services, then use --legacy-quiescent --adopt-data-roots")
# A pinned shim is not proof of the runtime's activation-interlock capability.
# Require reviewed quiescence and fence the old inode for either legacy form.
fence_old = old is not None and (legacy or not supports_activation_interlock(
    prefix / "releases" / old["resolved_revision"]))
old_shims = {shim_bytes(old, legacy), shim_bytes(old, legacy, pre_interlock=True)} if old is not None else set()
if fence_old:
    check(quiescent == "1", "Legacy command migration requires --legacy-quiescent after all commands and services are stopped (runtime activation interlock required)")
    check(shutil.which("lsof") is not None or (sys.platform == "linux" and Path("/proc/self/fd").is_dir()),
          "Legacy migration requires lsof or Linux procfs to verify old shim descriptors are closed")
    if recovering:
        identity = intent.get("legacy_inode")
        check(isinstance(identity, list) and len(identity) == 2 and all(isinstance(x, int) for x in identity),
              "Pending legacy migration inode is invalid")
    else:
        info = shim.stat()
        identity = [info.st_dev, info.st_ino]
    if exists(quarantine):
        check(recovering and plain(quarantine)
              and quarantine.read_bytes() in old_shims
              and [quarantine.stat().st_dev, quarantine.stat().st_ino] == identity,
              "Legacy shim quarantine changed independently")
else:
    check(not exists(quarantine), "Unexpected legacy shim quarantine; inspect before lifecycle changes")
def verified_inactive_authority(marker):
    # Match the runtime's schema-v1 inactive authority contract. A status string
    # alone is not evidence of reviewed deactivation. The standalone installer
    # cannot import the runtime before it has validated the installation.
    import stat, uuid
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(marker, flags), "r", encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
                return False
            authority = json.load(stream)
        required = {"schema_version", "status", "operation_id", "installation_id",
                    "authority_generation", "review_sha256", "runtime_revision",
                    "activated_at", "updated_at", "deactivated_at", "reason"}
        if (not isinstance(authority, dict) or set(authority) != required
                or authority["schema_version"] != 1 or authority["status"] != "inactive"):
            return False
        for name in ("operation_id", "installation_id"):
            value = authority[name]
            parsed = uuid.UUID(str(value))
            if parsed.version != 4 or str(parsed) != str(value):
                return False
        generation = authority["authority_generation"]
        if type(generation) is not int or generation < 1:
            return False
        for name, length in (("review_sha256", 64), ("runtime_revision", 40)):
            value = authority[name]
            if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{" + str(length) + "}", value):
                return False
        for name in ("activated_at", "updated_at", "deactivated_at"):
            value = authority[name]
            if not isinstance(value, str) or not value:
                return False
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                return False
            parsed.astimezone(timezone.utc)
        reason = authority["reason"]
        return isinstance(reason, str) and bool(reason.strip()) and len(reason) <= 500
    except (OSError, ValueError, TypeError, AttributeError, OverflowError):
        return False

# Check the recorded installation root on every attempt, including recovery.
# An unbound legacy receipt cannot establish custom-root provenance by itself.
# Require explicit reviewed adoption and also check its receipt-relative default.
def check_authority():
    check(resolve_data_roots() == data_roots,
          "Installation data roots changed during the transaction; restore the original environment")
    roots = {Path(data_roots["state"])}
    if unbound_old:
        roots.add(receipt.parent / "runtime")
    for root in roots:
        marker = root / "automation-authority.json"
        if exists(marker):
            message = "local publishing authority is active or cannot be verified; deactivate/review the runtime before changing releases"
            check(verified_inactive_authority(marker), message)

check_authority()
if mode == "preflight":
    print("recovering" if recovering else ("legacy" if legacy else "ready"))
    print(json.dumps(data_roots, sort_keys=True, separators=(",", ":")))
    raise SystemExit(0)

if not recovering:
    provenance_path = release / "POSTSTEWARD_RUNTIME_PROVENANCE.json"
    check(plain(provenance_path), "Candidate runtime provenance is missing")
    changed = old is not None and old["resolved_revision"] != revision
    new = {"schema_version": 1, "product": "poststeward", "repository": repository,
           "requested_ref": requested, "resolved_revision": revision,
           "runtime_tree_sha256": actual_digest, "runtime_provenance": json.loads(provenance_path.read_text()),
           "release_path": str(release), "install_prefix": str(prefix), "bin_dir": str(binary),
           "data_roots": data_roots, "receipt_path": str(receipt),
           "previous_revision": (old["resolved_revision"] if changed else (old or {}).get("previous_revision")),
           "previous_runtime_tree_sha256": (old["runtime_tree_sha256"] if changed else (old or {}).get("previous_runtime_tree_sha256")),
           "origin": origin, "installed_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")}
    validate(new)
    check(isinstance(new["runtime_provenance"], dict), "Candidate provenance is invalid")
    intent = {"schema_version": 1, "action": "install", "old_receipt": old_text, "new": new, "legacy": legacy, "data_roots": data_roots}
    if fence_old:
        intent["legacy_inode"] = identity
else:
    check(new["runtime_tree_sha256"] == actual_digest, "Pending install candidate digest changed")

# Stage on each destination filesystem; make intent durable before replacing any
# live metadata. The pinned shim refuses commands while the journal exists.
staged = []
try:
    fd, name = tempfile.mkstemp(prefix=".current-", dir=prefix)
    os.close(fd)
    staged_current = Path(name)
    staged.append(staged_current)
    staged_current.unlink()
    staged_current.symlink_to(release)
    staged_shim = stage(shim, shim_bytes(new), 0o755)
    staged.append(staged_shim)
    staged_receipt = stage(receipt, receipt_bytes(new), 0o600)
    staged.append(staged_receipt)
    for directory in {prefix, binary, receipt.parent}:
        sync_dir(directory)
    check_authority()
    if not recovering:
        staged_pending = stage(pending, receipt_bytes(intent), 0o600)
        staged.append(staged_pending)
        replace(pending, staged_pending)
    if fence_old:
        # Preserve the old inode while replacing its canonical name. New
        # invocations see the pending fence; descriptor inspection can still
        # find readers of the old inode through its quarantine hardlink.
        complete = (plain(shim) and shim.read_bytes() == shim_bytes(new)
                    and current.is_symlink() and current.resolve() == release
                    and plain(receipt) and receipt.read_bytes() == receipt_bytes(new))
        if not exists(quarantine) and not complete:
            check(plain(shim) and shim.read_bytes() in old_shims
                  and [shim.stat().st_dev, shim.stat().st_ino] == identity,
                  "Legacy migration lost its original shim quarantine")
            os.link(shim, quarantine, follow_symlinks=False)
            sync_dir(binary)
        replace(shim, staged_shim)
        if exists(quarantine):
            check(legacy_descriptor_clear(quarantine),
                  "Legacy command descriptors remain open or quiescence cannot be verified; close them and retry")
    else:
        replace(shim, staged_shim)
    check_authority()
    for destination, temporary in ((current, staged_current), (receipt, staged_receipt)):
        replace(destination, temporary)
    if fence_old and exists(quarantine):
        quarantine.unlink()
        sync_dir(binary)
    pending.unlink()
    sync_dir(pending.parent)
finally:
    for path in staged:
        path.unlink(missing_ok=True)
PY_TRANSACTION
}

installation_transaction paths || fail "installation path validation failed"

umask 077
mkdir -p "$RELEASES" "$BIN_DIR" "$(dirname "$RECEIPT")"

install_locked() {
TRANSACTION_PREFLIGHT="$(installation_transaction preflight)" || fail "installation metadata validation failed"
TRANSACTION_STATE="${TRANSACTION_PREFLIGHT%%$'\n'*}"
TRANSACTION_ROOTS="${TRANSACTION_PREFLIGHT#*$'\n'}"
if [[ "$TRANSACTION_STATE" = "recovering" ]]; then
  # A retry resumes the exact metadata transaction, never onboarding.
  NO_ONBOARD=1
fi

if [[ -L "$CURRENT" || "$TRANSACTION_STATE" = "recovering" ]]; then
  # Even a same-revision retry can replace a legacy shim or complete metadata.
  # Publishing authority is checked inside installation_transaction.
    if command -v launchctl >/dev/null 2>&1; then
      for label in com.poststeward.run-due com.poststeward.portfolio-refill com.poststeward.collection com.poststeward.replies; do
        if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
          fail "PostSteward launch agent $label is loaded; deactivate before changing releases"
        fi
      done
    fi
    if command -v systemctl >/dev/null 2>&1; then
      for unit in         poststeward-run-due.timer         poststeward-portfolio-refill.timer         poststeward-collection.timer         poststeward-replies.timer
      do
        if systemctl --user is-active --quiet "$unit" 2>/dev/null || systemctl --user is-enabled --quiet "$unit" 2>/dev/null; then
          fail "PostSteward automation timer $unit is active; close runtime authority before changing releases"
        fi
      done
    fi
fi

[[ ! -L "$RELEASE" ]] || fail "release target must not be a symlink"
if [[ ! -d "$RELEASE" ]]; then
  fetch_file "https://github.com/$REPOSITORY/archive/$RESOLVED_SHA.tar.gz" "$ARCHIVE"
  mkdir -p "$EXTRACTED"
  tar -xzf "$ARCHIVE" -C "$EXTRACTED"
  ROOT_ENTRY="$(find "$EXTRACTED" -mindepth 1 -maxdepth 1 -type d -print -quit)"
  [[ -n "$ROOT_ENTRY" && -d "$ROOT_ENTRY/runtime" ]] ||
    fail "downloaded revision does not contain the PostSteward runtime"
  if find "$ROOT_ENTRY/runtime" -type l -print -quit | grep -q .; then
    fail "runtime archive contains symbolic links; refusing install"
  fi
  cp -R "$ROOT_ENTRY/runtime" "$CANDIDATE"
  [[ -f "$CANDIDATE/poststeward" ]] || fail "candidate has no canonical poststeward entrypoint"
  [[ -f "$CANDIDATE/src/ocpf_post/product_entry.py" ]] || fail "candidate runtime is incomplete"
  [[ -f "$CANDIDATE/POSTSTEWARD_RUNTIME_PROVENANCE.json" ]] || fail "candidate provenance is missing"

  ACTUAL_RUNTIME_TREE_SHA="$(python3 - "$CANDIDATE" <<'PY'
from hashlib import sha256
from pathlib import Path
import sys
root=Path(sys.argv[1])
digest=sha256()
rows=[]
for path in root.rglob("*"):
    if not path.is_file() or path.is_symlink():
        continue
    rel=path.relative_to(root)
    if any(
        part in {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".git", ".venv", "venv", "dist", "build", "htmlcov"}
        or part.endswith(".egg-info")
        for part in rel.parts
    ):
        continue
    if path.name.endswith(".pyc") or path.name in {".coverage", "coverage.xml", "unittest-results.log"}:
        continue
    rows.append((rel.as_posix(),path))
for name,path in sorted(rows):
    content=path.read_bytes()
    digest.update(name.encode())
    digest.update(b"\0")
    digest.update(str(len(content)).encode())
    digest.update(b"\0")
    digest.update(sha256(content).hexdigest().encode())
    digest.update(b"\n")
print(digest.hexdigest())
PY
  )"
  if [[ -n "$EXPECTED_RUNTIME_TREE_SHA" ]]; then
    [[ "$ACTUAL_RUNTIME_TREE_SHA" = "$EXPECTED_RUNTIME_TREE_SHA" ]] ||
      fail "downloaded embedded runtime does not match the signed-off channel manifest digest"
  fi

  if ((VERIFY)); then
    VERIFY_ROOT="$TMP/verify"
    mkdir -p "$VERIFY_ROOT/config" "$VERIFY_ROOT/state" "$VERIFY_ROOT/setup" "$VERIFY_ROOT/releases"
    POSTSTEWARD_RUNTIME_ROOT="$CANDIDATE" \
    POSTSTEWARD_RUNTIME_CONFIG_DIR="$VERIFY_ROOT/config" \
    POSTSTEWARD_RUNTIME_STATE_DIR="$VERIFY_ROOT/state" \
    POSTSTEWARD_SETUP_STATE_DIR="$VERIFY_ROOT/setup" \
    POSTSTEWARD_RELEASES_DIR="$VERIFY_ROOT/releases" \
      /bin/sh "$CANDIDATE/poststeward" --version >/dev/null
    POSTSTEWARD_RUNTIME_ROOT="$CANDIDATE" \
    POSTSTEWARD_RUNTIME_CONFIG_DIR="$VERIFY_ROOT/config" \
    POSTSTEWARD_RUNTIME_STATE_DIR="$VERIFY_ROOT/state" \
    POSTSTEWARD_SETUP_STATE_DIR="$VERIFY_ROOT/setup" \
    POSTSTEWARD_RELEASES_DIR="$VERIFY_ROOT/releases" \
      /bin/sh "$CANDIDATE/poststeward" help --json >/dev/null
  fi

  # Never expose a partially copied release, including across filesystems.
  python3 - "$CANDIDATE" "$RELEASE" <<'PY_RELEASE'
import os, shutil, sys, tempfile
from pathlib import Path
source, release = map(Path, sys.argv[1:])
def sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
staging = Path(tempfile.mkdtemp(prefix=".release-", dir=release.parent))
try:
    shutil.copytree(source, staging / "runtime", symlinks=True)
    target = staging / "runtime"
    for path in target.rglob("*"):
        if path.is_symlink():
            raise ValueError("Candidate runtime contains a symbolic link")
        path.chmod(path.stat().st_mode & 0o700)
        if path.is_file():
            sync(path)
    for directory in sorted((p for p in target.rglob("*") if p.is_dir()), key=lambda p: -len(p.parts)):
        sync(directory)
    sync(target)
    sync(staging)
    if release.exists() or release.is_symlink():
        raise ValueError("Release target appeared independently")
    os.replace(target, release)
    sync(release.parent)
finally:
    shutil.rmtree(staging)
PY_RELEASE
fi

if [[ -z "${ACTUAL_RUNTIME_TREE_SHA:-}" ]]; then
  ACTUAL_RUNTIME_TREE_SHA="$(python3 - "$RELEASE" <<'PY'
from hashlib import sha256
from pathlib import Path
import sys
root=Path(sys.argv[1])
digest=sha256()
rows=[]
for path in root.rglob("*"):
    if not path.is_file() or path.is_symlink():
        continue
    rel=path.relative_to(root)
    if any(
        part in {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".git", ".venv", "venv", "dist", "build", "htmlcov"}
        or part.endswith(".egg-info")
        for part in rel.parts
    ):
        continue
    if path.name.endswith(".pyc") or path.name in {".coverage", "coverage.xml", "unittest-results.log"}:
        continue
    rows.append((rel.as_posix(),path))
for name,path in sorted(rows):
    content=path.read_bytes()
    digest.update(name.encode()); digest.update(b"\0")
    digest.update(str(len(content)).encode()); digest.update(b"\0")
    digest.update(sha256(content).hexdigest().encode()); digest.update(b"\n")
print(digest.hexdigest())
PY
  )"
fi
if [[ -n "$EXPECTED_RUNTIME_TREE_SHA" && "$ACTUAL_RUNTIME_TREE_SHA" != "$EXPECTED_RUNTIME_TREE_SHA" ]]; then
  fail "existing embedded runtime does not match the channel manifest digest"
fi

installation_transaction commit || fail "installation transaction failed; retry the exact revision to recover"

exec 9>&-
"$SHIM" --version
printf '%s\n' "Installed PostSteward runtime: $RESOLVED_SHA"
printf '%s\n' "Command: $SHIM"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  printf '%s\n' "PATH note: add $BIN_DIR to PATH."
fi

if ((NO_ONBOARD)); then
  printf '%s\n' "Onboarding skipped. Run: poststeward onboard"
  exit 0
fi

if [[ -r /dev/tty && -w /dev/tty ]]; then
  "$SHIM" onboard </dev/tty >/dev/tty 2>&1 || {
    printf '%s\n' "Runtime installed. Onboarding did not finish; resume with: poststeward onboard" >&2
    exit 3
  }
else
  printf '%s\n' "No interactive terminal detected. Run later: poststeward onboard"
fi
}

# Acquire the same receipt-sibling lock as the managed Python lifecycle
# writer without following a substituted symlink. The new Bash process
# inherits only the acquired descriptor; closing FD 9 releases admission
# before the installed command or onboarding is invoked.
LOCK="$RECEIPT.lock"
PAYLOAD="$(declare -p LOCK PREFIX BIN_DIR RECEIPT RESOLVED_SHA ORIGIN REPOSITORY VERSION LEGACY_QUIESCENT ADOPT_DATA_ROOTS EXPECTED_RUNTIME_TREE_SHA RELEASES RELEASE CURRENT SHIM ARCHIVE EXTRACTED CANDIDATE TMP NO_ONBOARD VERIFY
declare -f fail fetch_file installation_transaction install_locked
printf '\nset -euo pipefail\ninstall_locked\n')"
python3 -c '
import fcntl, os, stat, sys
path, bash, payload = sys.argv[1:]

def check(opened=None):
    named = os.stat(path, follow_symlinks=False)
    if not stat.S_ISREG(named.st_mode) or named.st_uid != os.getuid():
        raise ValueError("installation writer lock is not a plain owned file")
    if opened is not None and (not stat.S_ISREG(opened.st_mode)
            or opened.st_uid != os.getuid()
            or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)):
        raise ValueError("installation writer lock identity changed")

try:
    try:
        check()
    except FileNotFoundError:
        pass
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        opened = os.fstat(fd)
        check(opened)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check(opened)
        if fd != 9:
            os.dup2(fd, 9, inheritable=True)
            os.close(fd)
        else:
            os.set_inheritable(9, True)
    except BaseException:
        os.close(fd)
        raise
    env = dict(os.environ)
    env.pop("BASH_ENV", None)
    env.pop("ENV", None)
    os.execve(bash, [bash, "-c", payload, "poststeward-installer"], env)
except (OSError, ValueError):
    print("PostSteward install blocked: another installation lifecycle writer holds the lock or lock is invalid", file=sys.stderr)
    raise SystemExit(2) from None
' "$LOCK" "$BASH" "$PAYLOAD"
