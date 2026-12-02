import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";

// Exercise the real installer and adopted runtime. Only HTTPS transport is
// replaced: fixtures are a Git archive of this exact head and its generated
// channel metadata. No pairing, provider writes, or user timers are started.
let fixture, revision, archive, manifest;
const installer = resolve("public/install.sh");
before(() => {
  fixture = mkdtempSync(join(tmpdir(), "poststeward-installer-fixture-"));
  revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  archive = join(fixture, "release.tar.gz");
  execFileSync("git", ["archive", "--format=tar.gz", `--prefix=poststeward-${revision}/`, "-o", archive,
    revision, "runtime", "wrangler.jsonc", "scripts/generate-runtime-release-manifest.mjs"]);
  execFileSync("tar", ["-xzf", archive, "-C", fixture]);
  const root = join(fixture, `poststeward-${revision}`);
  execFileSync(process.execPath, ["scripts/generate-runtime-release-manifest.mjs"], {
    cwd: root, env: { ...process.env, POSTSTEWARD_RELEASE_SHA: revision, POSTSTEWARD_RELEASE_CHANNEL: "stable" },
  });
  manifest = JSON.parse(readFileSync(join(root, "public/releases/stable.json"), "utf8"));
});
after(() => rmSync(fixture, { recursive: true, force: true }));

function machine(t, metadata = manifest) {
  const root = mkdtempSync(join(tmpdir(), "poststeward-clean-machine-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = join(root, "tools");
  mkdirSync(tools);
  const transport = join(tools, "curl");
  writeFileSync(transport, `#!/usr/bin/env python3
import json, os, shutil, sys
args = sys.argv[1:]
url = args[args.index('-o') - 1]
target = args[args.index('-o') + 1]
if not os.path.isabs(target) or not target.startswith(os.environ['FIXTURE_TMP_PREFIX']):
    sys.exit('download staging file must be in the private temporary directory')
with open(os.environ['FIXTURE_REQUESTS'], 'a') as log:
    log.write(url + '\\n')
if os.environ.get('FIXTURE_REQUIRE_WRITER_LOCK') == '1' and '/archive/' in url:
    import fcntl
    with open(os.environ['FIXTURE_INSTALL_LOCK'], 'r+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            sys.exit('installer lost the shared writer lock during archive transfer')
if os.environ.get('FIXTURE_REQUIRE_BOUNDED_TRANSPORT') == '1' and (
    '--connect-timeout' not in args or '--max-time' not in args
):
    sys.exit('Installer transport has no connect/transfer time limit')
failure = os.environ.get('FIXTURE_FETCH_FAILURE', '')
counter = os.environ['FIXTURE_FAILURE_COUNTER']
if failure:
    previous = int(open(counter).read()) if os.path.exists(counter) else 0
    with open(counter, 'w') as stream:
        stream.write(str(previous + 1))
    if failure == 'always' or failure == 'http' or previous == 0:
        with open(target, 'wb') as stream:
            stream.write(b'incomplete transit data, must be removed')
        sys.exit(22 if failure == 'http' else 28)
if url in ('https://poststeward.example/releases/stable.json', 'https://poststeward.com/releases/stable.json'):
    shutil.copyfile(os.environ['FIXTURE_MANIFEST'], target)
elif url == 'https://github.com/AyobamiH/poststeward/archive/' + os.environ['FIXTURE_REVISION'] + '.tar.gz':
    shutil.copyfile(os.environ['FIXTURE_ARCHIVE'], target)
    if os.environ.get('FIXTURE_ACTIVATE_DURING_TRANSFER'):
        with open(os.environ['FIXTURE_ACTIVATE_DURING_TRANSFER'], 'w') as marker:
            json.dump({'status': 'active'}, marker)
    if os.environ.get('FIXTURE_RETARGET_DURING_TRANSFER'):
        link = os.environ['FIXTURE_RETARGET_DURING_TRANSFER']
        os.unlink(link)
        os.symlink(os.environ['FIXTURE_RETARGET_DESTINATION'], link)

else:
    sys.exit('Unexpected network request: ' + url)
`);
  chmodSync(transport, 0o755);
  const metadataPath = join(root, "manifest.json");
  writeFileSync(metadataPath, JSON.stringify(metadata));
  const prefix = join(root, "data/poststeward");
  const bin = join(root, "bin");
  const env = { ...process.env, PATH: tools + ":" + process.env.PATH,
    XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"),
    POSTSTEWARD_INSTALL_PREFIX: prefix, POSTSTEWARD_BIN_DIR: bin, POSTSTEWARD_ORIGIN: "https://poststeward.example",
    POSTSTEWARD_DISTRIBUTION_ORIGIN: "https://poststeward.example",
    FIXTURE_MANIFEST: metadataPath, FIXTURE_REVISION: revision, FIXTURE_ARCHIVE: archive,
    FIXTURE_REQUESTS: join(root, "requests.txt"), FIXTURE_FAILURE_COUNTER: join(root, "failure-counter.txt"), FIXTURE_TMP_PREFIX: process.env.TMPDIR || "/tmp",
  };
  for (const key of Object.keys(env)) {
    if (/^(OCPF_POST_|POST_ONCE_|POSTSTEWARD_RUNTIME_|POSTSTEWARD_SETUP_|POSTSTEWARD_RELEASES_)/.test(key)) delete env[key];
  }
  const run = (...args) => spawnSync("bash", [installer, ...args, "--no-onboard"], { env, encoding: "utf8", timeout: 30000 });
  return { root, prefix, bin, env, run, receipt: join(root, "state/poststeward/install.json") };
}

function inactiveAuthority(overrides = {}) {
  return {
    schema_version: 1, status: "inactive",
    operation_id: "00000000-0000-4000-8000-000000000001",
    installation_id: "00000000-0000-4000-8000-000000000002",
    authority_generation: 1, review_sha256: "a".repeat(64),
    runtime_revision: revision,
    activated_at: "2026-11-01T12:00:00Z",
    updated_at: "2026-11-01T12:01:00Z",
    deactivated_at: "2026-11-01T12:01:00Z",
    reason: "Reviewed fixture deactivation",
    ...overrides,
  };
}

function writeInactiveAuthority(path) {
  writeFileSync(path, JSON.stringify(inactiveAuthority()), { mode: 0o600 });
  chmodSync(path, 0o600);
}

test("installer requires private, schema-valid inactive authority before metadata changes", (t) => {
  const m = machine(t);
  const first = m.run("--version", revision);
  assert.equal(first.status, 0, first.stderr);
  const state = join(m.root, "state/poststeward/runtime");
  mkdirSync(state, { recursive: true });
  const path = join(state, "automation-authority.json");
  const before = readFileSync(m.receipt, "utf8");
  const target = realpathSync(join(m.prefix, "current"));
  const shim = readFileSync(join(m.bin, "poststeward"), "utf8");
  const requests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8");
  for (const [value, mode] of [
    [{ status: "inactive" }, 0o600],
    [inactiveAuthority(), 0o644],
    [inactiveAuthority({ operation_id: "invalid" }), 0o600],
    [inactiveAuthority({ authority_generation: true }), 0o600],
    [inactiveAuthority({ review_sha256: "invalid" }), 0o600],
    [inactiveAuthority({ runtime_revision: "invalid" }), 0o600],
    [inactiveAuthority({ deactivated_at: "2026-11-01T12:01:00" }), 0o600],
    [inactiveAuthority({ reason: " " }), 0o600],
    [inactiveAuthority({ unexpected: true }), 0o600],
  ]) {
    writeFileSync(path, JSON.stringify(value), { mode });
    chmodSync(path, mode);
    const denied = m.run("--version", revision);
    assert.equal(denied.status, 2, denied.stdout + denied.stderr);
    assert.match(denied.stderr, /local publishing authority is active or cannot be verified/);
    assert.equal(readFileSync(m.receipt, "utf8"), before);
    assert.equal(realpathSync(join(m.prefix, "current")), target);
    assert.equal(readFileSync(join(m.bin, "poststeward"), "utf8"), shim);
    assert.equal(existsSync(join(m.root, "state/poststeward/install.pending.json")), false);
    assert.equal(readFileSync(m.env.FIXTURE_REQUESTS, "utf8"), requests);
  }
  writeInactiveAuthority(path);
  const accepted = m.run("--version", revision);
  assert.equal(accepted.status, 0, accepted.stderr);
});

test("inherited Cloud origin never changes the public release distribution", (t) => {
  const m = machine(t);
  delete m.env.POSTSTEWARD_DISTRIBUTION_ORIGIN;
  m.env.POSTSTEWARD_ORIGIN = "https://app.poststeward.com";
  const result = m.run("--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(revision));
  const requests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8");
  assert.match(requests, /https:\/\/poststeward\.com\/releases\/stable\.json/);
  assert.doesNotMatch(requests, /https:\/\/app\.poststeward\.com\/releases\//);
  assert.equal(existsSync(m.prefix), false);
});

// Cloud API overrides must never redirect release manifests to the OAuth host.
// The mocked transport rejects any unexpected endpoint, so this proves the
// selected distribution endpoint was actually used, not merely parsed.
for (const explicitDistribution of [true, false]) {
  test(`Cloud CLI --origin preserves ${explicitDistribution ? "explicit" : "default"} distribution`, (t) => {
    const m = machine(t);
    if (!explicitDistribution) delete m.env.POSTSTEWARD_DISTRIBUTION_ORIGIN;
    const distribution = explicitDistribution ? "https://poststeward.example" : "https://poststeward.com";
    const cloud = "https://customer-cloud.example";
    const preview = m.run("--origin", cloud, "--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim(),
      `${distribution}/releases/stable.json`);
    assert.equal(existsSync(m.prefix), false, "dry run must not write installed state");
    const install = m.run("--origin", cloud);
    assert.equal(install.status, 0, install.stderr);
    assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).origin, cloud);
    assert.match(readFileSync(join(m.bin, "poststeward"), "utf8"),
      /export POSTSTEWARD_ORIGIN=https:\/\/customer-cloud\.example/);
    const requests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8");
    assert.ok(!requests.includes("customer-cloud.example/releases/"), requests);
  });
}

test("installer dry run resolves a pinned channel without creating an installation", (t) => {
  const m = machine(t);
  const result = m.run("--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(revision));
  assert.equal(existsSync(m.prefix), false);
  assert.equal(existsSync(m.bin), false);
  assert.equal(existsSync(m.receipt), false);
});

test("fresh channel install runs the full CLI and records exact runtime provenance", (t) => {
  const m = machine(t);
  const result = m.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(readFileSync(m.receipt, "utf8"));
  assert.equal(receipt.resolved_revision, revision);
  assert.equal(receipt.runtime_tree_sha256, manifest.runtime_tree_sha256);
  assert.equal(receipt.runtime_provenance.source_revision, manifest.runtime_source_revision);
  assert.equal(receipt.runtime_provenance.original_post_once_mutation_allowed, false);
  assert.equal(statSync(m.receipt).mode & 0o777, 0o600);
  const cli = join(m.bin, "poststeward");
  const original = join(m.root, "original-post-once");
  mkdirSync(original);
  writeFileSync(join(original, "owner-state.json"), '{"untouched":true}\n');
  m.env.OCPF_POST_CONFIG_DIR = original;
  m.env.OCPF_POST_STATE_DIR = original;
  m.env.POST_ONCE_CONFIG_DIR = original;
  m.env.POST_ONCE_STATE_DIR = original;
  const help = spawnSync(cli, ["help", "--json"], { env: m.env, encoding: "utf8", timeout: 30000 });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(JSON.parse(help.stdout).commands.length);
  const doctor = spawnSync(cli, ["doctor", "--json"], { env: m.env, encoding: "utf8", timeout: 30000 });
  assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
  const diagnosis = JSON.parse(doctor.stdout);
  assert.equal(diagnosis.status, "ATTENTION");
  assert.equal(diagnosis.runtime.paths.config, join(m.root, "config/poststeward/runtime"));
  assert.equal(diagnosis.runtime.paths.state, join(m.root, "state/poststeward/runtime"));
  assert.equal(readFileSync(join(original, "owner-state.json"), "utf8"), '{"untouched":true}\n');
  assert.equal(existsSync(join(m.root, "state/poststeward/runtime/publish-receipts.jsonl")), false);
});

test("exact revision reinstall retains local state and downloads the archive only once", (t) => {
  const m = machine(t);
  assert.equal(m.run("--version", revision).status, 0);
  const state = join(m.root, "state/poststeward/owner-state.json");
  writeFileSync(state, '{"retained":true}\n');
  const result = m.run("--version", revision);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(state, "utf8"), '{"retained":true}\n');
  assert.equal(readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n").length, 1);
});

test("installer shares the lifecycle writer lock and holds it across archive transport", (t) => {
  const m = machine(t);
  const lock = m.receipt + ".lock";
  mkdirSync(join(m.root, "state/poststeward"), { recursive: true });
  const held = spawnSync("python3", ["-c", [
    "import fcntl, subprocess, sys",
    "with open(sys.argv[1], 'a+b') as lock:",
    "    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)",
    "    result = subprocess.run(['bash', sys.argv[2], '--version', sys.argv[3], '--no-onboard'])",
    "    raise SystemExit(result.returncode)",
  ].join("\n"), lock, installer, revision], { env: m.env, encoding: "utf8", timeout: 30000 });
  assert.equal(held.status, 2, held.stderr || held.stdout);
  assert.match(held.stderr, /another installation lifecycle writer holds the lock/);
  assert.equal(existsSync(m.receipt), false);
  assert.equal(existsSync(join(m.prefix, "current")), false);
  assert.equal(existsSync(m.env.FIXTURE_REQUESTS), false);
  m.env.FIXTURE_REQUIRE_WRITER_LOCK = "1";
  m.env.FIXTURE_INSTALL_LOCK = lock;
  const installed = m.run("--version", revision);
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  const released = spawnSync("python3", ["-c",
    "import fcntl,sys; f= open(sys.argv[1], 'r+b'); fcntl.flock(f, fcntl.LOCK_EX|fcntl.LOCK_NB)",
    lock], {env:m.env,encoding:"utf8",timeout:5000});
  assert.equal(released.status, 0, released.stderr);
});


test("installer refuses descriptor substitution before open and after flock", (t) => {
  const realPython = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  for (const race of ["open", "flock"]) {
    const m = machine(t);
    const lock = m.receipt + ".lock";
    const target = join(m.root, "unintended-target");
    const wrapper = join(m.root, "tools/python3");
    writeFileSync(wrapper, [
      "#!" + realPython,
      "import fcntl, os, pathlib, sys",
      "lock = os.environ['FIXTURE_INSTALL_LOCK']",
      "if len(sys.argv) < 4 or sys.argv[1] != '-c' or sys.argv[3] != lock:",
      "    os.execv(sys.executable, [sys.executable] + sys.argv[1:])",
      "script = sys.argv[2]",
      "sys.argv = ['-c'] + sys.argv[3:]",
      "original_open, original_flock = os.open, fcntl.flock",
      "def substitute(path, flags, *args, **kwargs):",
      "    if os.fspath(path) == lock:",
      "        os.symlink(os.environ['FIXTURE_UNINTENDED_TARGET'], lock)",
      "    return original_open(path, flags, *args, **kwargs)",
      "def replace(fd, operation):",
      "    result = original_flock(fd, operation)",
      "    os.rename(lock, lock + '.old')",
      "    pathlib.Path(lock).write_text('replacement')",
      "    return result",
      "if os.environ['FIXTURE_LOCK_RACE'] == 'open':",
      "    os.open = substitute",
      "else:",
      "    fcntl.flock = replace",
      "exec(compile(script, '<installer lock launcher>', 'exec'), {'__name__':'__main__'})",
    ].join("\n") + "\n");
    chmodSync(wrapper, 0o755);
    Object.assign(m.env, { FIXTURE_INSTALL_LOCK: lock, FIXTURE_UNINTENDED_TARGET: target, FIXTURE_LOCK_RACE: race });
    const denied = m.run("--version", revision);
    assert.equal(denied.status, 2, denied.stderr || denied.stdout);
    assert.match(denied.stderr, /installation writer|lifecycle writer/);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(m.receipt), false);
    assert.equal(existsSync(join(m.prefix, "current")), false);
    assert.equal(existsSync(m.env.FIXTURE_REQUESTS), false);
    if (race === "flock") assert.equal(readFileSync(lock, "utf8"), "replacement");
    else assert.equal(readlinkSync(lock), target);
    rmSync(wrapper);
    rmSync(lock);
    const installed = m.run("--version", revision);
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  }
});

test("piped installer preserves the full locked continuation", (t) => {
  const m = machine(t);
  m.env.FIXTURE_REQUIRE_WRITER_LOCK = "1";
  m.env.FIXTURE_INSTALL_LOCK = m.receipt + ".lock";
  const result = spawnSync("bash", ["-s", "--", "--version", revision, "--no-onboard"],
    { input: readFileSync(installer, "utf8"), env: m.env, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).resolved_revision, revision);
  assert.match(result.stdout, /Onboarding skipped/);
});


test("legacy pinned runtime requires quiescence and cannot reopen activation after rollback", (t) => {
  const m = machine(t);
  // Model a retained archive whose activation code does not advertise the
  // new interlock. This is an isolated archive fixture, not a production release.
  const legacyRoot = join(m.root, "legacy-archive");
  mkdirSync(legacyRoot);
  execFileSync("tar", ["-xzf", archive, "-C", legacyRoot]);
  const runtime = join(legacyRoot, "poststeward-" + revision, "runtime");
  const capability = join(runtime, "src/ocpf_post/setup_activation.py");
  const source = readFileSync(capability, "utf8");
  assert.match(source, /INSTALLATION_ACTIVATION_INTERLOCK_PROTOCOL = 1/);
  writeFileSync(capability, source.replace("INSTALLATION_ACTIVATION_INTERLOCK_PROTOCOL = 1", "# pre-interlock fixture"));
  const legacyArchive = join(m.root, "legacy.tar.gz");
  execFileSync("tar", ["-czf", legacyArchive, "-C", legacyRoot, "."]);
  // tar must have exactly one top-level revision directory.
  const legacy = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  m.env.FIXTURE_REVISION = legacy;
  m.env.FIXTURE_ARCHIVE = legacyArchive;
  const first = m.run("--version", legacy);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const command = join(m.bin, "poststeward");
  const oldShim = readFileSync(command, "utf8");
  assert.match(oldShim, /predates activation interlock/);
  const receipt = readFileSync(m.receipt, "utf8");
  const blockedActivation = spawnSync(command, ["activate", "--apply", "--expected-sha256", "a".repeat(64)], {env:m.env,encoding:"utf8"});
  assert.equal(blockedActivation.status, 2, blockedActivation.stderr);
  assert.match(blockedActivation.stderr, /predates activation interlock/);
  const blockedSetup = spawnSync(command, ["setup", "activate"], {env:m.env,encoding:"utf8"});
  assert.equal(blockedSetup.status, 2, blockedSetup.stderr);
  assert.match(blockedSetup.stderr, /predates activation interlock/);
  assert.equal(spawnSync(command, ["deactivate", "--help"], {env:m.env,encoding:"utf8"}).status, 0);
  // A previously pinned but unrestricted old shim still requires reviewed quiescence.
  const oldValue = JSON.parse(receipt);
  const oldFormatter = spawnSync("python3", ["-c",
    "import json,sys; from pathlib import Path; from ocpf_post.installed_lifecycle import pinned_shim_text; print(pinned_shim_text(json.loads(sys.argv[1]),Path(sys.argv[2]),pre_interlock=True),end='')",
    JSON.stringify(oldValue),m.prefix], {env:{...m.env,PYTHONPATH:resolve("runtime/src"),PYTHONDONTWRITEBYTECODE:"1"},encoding:"utf8"});
  assert.equal(oldFormatter.status,0,oldFormatter.stderr);
  assert.notEqual(oldFormatter.stdout,oldShim);
  writeFileSync(command,oldFormatter.stdout);
  m.env.FIXTURE_REVISION = revision;
  m.env.FIXTURE_ARCHIVE = archive;
  const denied = m.run("--version",revision);
  assert.equal(denied.status,2,denied.stderr);
  assert.match(denied.stderr,/--legacy-quiescent/);
  assert.equal(readFileSync(m.receipt,"utf8"),receipt);
  const upgraded = m.run("--version",revision,"--legacy-quiescent");
  assert.equal(upgraded.status,0,upgraded.stderr || upgraded.stdout);
  assert.doesNotMatch(readFileSync(command,"utf8"),/predates activation interlock/);
  // Exercise actual corrected product CLI rollback, with only local service
  // inspection made inert. No activation or provider calls are made.
  for (const tool of ["systemctl","launchctl"]) {
    const path=join(m.root,"tools",tool);
    writeFileSync(path,"#!/bin/sh\nexit 1\n",{mode:0o700});
  }
  const preview=spawnSync(command,["rollback","--json"],{env:m.env,encoding:"utf8",timeout:30000});
  assert.equal(preview.status,0,preview.stderr || preview.stdout);
  const rollback=spawnSync(command,["rollback","--apply","--expected-sha256",JSON.parse(preview.stdout).review_sha256,"--json"],{env:m.env,encoding:"utf8",timeout:30000});
  assert.equal(rollback.status,0,rollback.stderr || rollback.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt,"utf8")).resolved_revision,legacy);
  assert.match(readFileSync(command,"utf8"),/predates activation interlock/);
  for (const route of [["activate"],["setup","activate"],["browser"]]) {
    const blocked=spawnSync(command,route,{env:m.env,encoding:"utf8"});
    assert.equal(blocked.status,2,blocked.stderr);
    assert.match(blocked.stderr,/predates activation interlock/);
  }
  const restored=m.run("--version",revision,"--legacy-quiescent");
  assert.equal(restored.status,0,restored.stderr || restored.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt,"utf8")).resolved_revision,revision);
  assert.doesNotMatch(readFileSync(command,"utf8"),/predates activation interlock/);
});

// Fault injection is confined to the real installer's transaction subprocess.
// Kill it after a durable rename (rather than simulating an exception caught
// by the transaction finally block), then exercise the normal installer retry.
function injectTransactionTermination(m, surface) {
  const realPython = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  const wrapper = join(m.root, "tools/python3");
  writeFileSync(wrapper, [
    "#!" + realPython,
    "import os, pathlib, sys",
    "if sys.argv[1:3] != ['-', 'commit']:",
    "    os.execv(sys.executable, [sys.executable] + sys.argv[1:])",
    "script = sys.stdin.read()",
    "sys.argv = sys.argv[1:]",
    "replace = os.replace",
    "def terminate(source, destination):",
    "    replace(source, destination)",
    "    if pathlib.Path(destination).name == os.environ.get('FIXTURE_TERMINATE_SURFACE'):",
    "        os._exit(91)",
    "os.replace = terminate",
    "exec(compile(script, '<installer transaction>', 'exec'), {'__name__':'__main__'})",
  ].join("\n") + "\n");
  chmodSync(wrapper, 0o755);
  m.env.FIXTURE_TERMINATE_SURFACE = surface;
  return () => { delete m.env.FIXTURE_TERMINATE_SURFACE; rmSync(wrapper); };
}

for (const surface of ["install.pending.json", "poststeward", "current", "install.json"]) {
  test("installer transaction recovers termination after " + surface, (t) => {
    const m = machine(t);
    const first = m.run("--version", revision);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const oldReceipt = readFileSync(m.receipt, "utf8");
    const sentinel = join(m.root, "state/poststeward/retained-state");
    writeFileSync(sentinel, "unchanged");
    // Same inert archive bytes under a distinct fixture revision: this tests
    // metadata ordering, not remote Git provenance or a real customer upgrade.
    const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
    m.env.FIXTURE_REVISION = next;
    const stopInjection = injectTransactionTermination(m, surface);
    const interrupted = m.run("--version", next);
    stopInjection();
    assert.notEqual(interrupted.status, 0, interrupted.stdout);
    const pending = join(m.root, "state/poststeward/install.pending.json");
    assert.equal(existsSync(pending), true, interrupted.stderr);
    const intent = JSON.parse(readFileSync(pending, "utf8"));
    assert.equal(intent.old_receipt, oldReceipt);
    assert.equal(intent.new.resolved_revision, next);
    const command = join(m.bin, "poststeward");
    const blocked = spawnSync(command, ["--version"], { env: m.env, encoding: "utf8" });
    assert.equal(blocked.status, 2, blocked.stderr || blocked.stdout);
    assert.match(blocked.stderr, /transaction is pending/);
    const wrong = m.run("--version", revision);
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /same exact revision/);
    const recovered = m.run("--version", next);
    assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
    assert.equal(existsSync(pending), false);
    const final = JSON.parse(readFileSync(m.receipt, "utf8"));
    assert.equal(final.resolved_revision, next);
    assert.equal(final.previous_revision, revision);
    assert.equal(final.previous_runtime_tree_sha256, JSON.parse(oldReceipt).runtime_tree_sha256);
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
    // Validate the generated shim against the independently implemented runtime
    // formatter, not just against installer-generated bytes.
    const verified = spawnSync("python3", ["-c",
      "from ocpf_post.installed_lifecycle import installation; print(installation()[0]['resolved_revision'])"],
      { env: { ...m.env, PYTHONPATH: resolve("runtime/src"), PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(verified.stdout.trim(), next);
  });
}

test("completed installation refuses a different authority root before promotion", (t) => {
  const m = machine(t);
  const original = join(m.root, "reviewed-state");
  const alternate = join(m.root, "wrong-state");
  mkdirSync(original);
  mkdirSync(alternate);
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = original;
  const first = m.run("--version", revision);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const receipt = readFileSync(m.receipt, "utf8");
  assert.equal(JSON.parse(receipt).data_roots.state, original);
  const shim = readFileSync(join(m.bin, "poststeward"), "utf8");
  const oldTarget = realpathSync(join(m.prefix, "current"));
  writeFileSync(join(original, "automation-authority.json"), '{"status":"active"}');
  const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  m.env.FIXTURE_REVISION = next;
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = alternate;
  const denied = m.run("--version", next, "--legacy-quiescent", "--adopt-data-roots");
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /data roots differ from the recorded installation/);
  assert.equal(readFileSync(m.receipt, "utf8"), receipt);
  assert.equal(readFileSync(join(m.bin, "poststeward"), "utf8"), shim);
  assert.equal(realpathSync(join(m.prefix, "current")), oldTarget);
  assert.equal(existsSync(join(m.root, "state/poststeward/install.pending.json")), false);
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = original;
  const active = m.run("--version", next);
  assert.notEqual(active.status, 0);
  assert.match(active.stderr, /local publishing authority is active/);
});

test("unbound legacy roots require explicit reviewed adoption and inactive original default", (t) => {
  const m = machine(t);
  const first = m.run("--version", revision);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const old = JSON.parse(readFileSync(m.receipt, "utf8"));
  delete old.data_roots;
  delete old.receipt_path;
  writeFileSync(m.receipt, JSON.stringify(old));
  const command = join(m.bin, "poststeward");
  writeFileSync(command, [
    "#!/bin/sh", "# managed-by: poststeward-installer", "set -eu",
    "export POSTSTEWARD_ORIGIN=https://poststeward.example",
    "export POSTSTEWARD_RUNTIME_ROOT=" + join(m.prefix, "current"),
    "export POSTSTEWARD_RUNTIME_RELEASE_SHA=" + revision,
    "exec /bin/sh " + join(m.prefix, "current/poststeward") + ' "$@"', ""
  ].join("\n"));
  const original = join(m.root, "state/poststeward/runtime");
  const custom = join(m.root, "reviewed-custom-state");
  mkdirSync(original, { recursive:true });
  mkdirSync(custom);
  const marker = join(original, "automation-authority.json");
  writeFileSync(marker, '{"status":"active"}');
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = custom;
  const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  m.env.FIXTURE_REVISION = next;
  const missing = m.run("--version", next, "--legacy-quiescent");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--adopt-data-roots/);
  const active = m.run("--version", next, "--legacy-quiescent", "--adopt-data-roots");
  assert.notEqual(active.status, 0);
  assert.match(active.stderr, /local publishing authority is active/);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).resolved_revision, revision);
  writeInactiveAuthority(marker);
  const adopted = m.run("--version", next, "--legacy-quiescent", "--adopt-data-roots");
  assert.equal(adopted.status, 0, adopted.stderr || adopted.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).data_roots.state, custom);
});

test("installer recovery cannot change the original reviewed data roots", (t) => {
  const m = machine(t);
  const originalState = join(m.root, "custom-state");
  mkdirSync(originalState);
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = originalState;
  const first = m.run("--version", revision);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  m.env.FIXTURE_REVISION = next;
  const stop = injectTransactionTermination(m, "install.pending.json");
  const interrupted = m.run("--version", next);
  stop();
  assert.notEqual(interrupted.status, 0);
  const pending = join(m.root, "state/poststeward/install.pending.json");
  const intent = readFileSync(pending, "utf8");
  const receipt = readFileSync(m.receipt, "utf8");
  const authority = join(originalState, "automation-authority.json");
  writeFileSync(authority, '{"status":"active"}');
  const alternate = join(m.root, "alternate-state");
  mkdirSync(alternate);
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = alternate;
  const wrong = m.run("--version", next);
  assert.notEqual(wrong.status, 0, "recovery must not inspect an alternate inactive state root");
  assert.match(wrong.stderr, /data roots differ/);
  assert.equal(readFileSync(pending, "utf8"), intent);
  assert.equal(readFileSync(m.receipt, "utf8"), receipt);
  m.env.POSTSTEWARD_RUNTIME_STATE_DIR = originalState;
  for (const key of ["POSTSTEWARD_RUNTIME_CONFIG_DIR", "POSTSTEWARD_SETUP_STATE_DIR"]) {
    m.env[key] = join(m.root, "alternate-" + key);
    const wrong = m.run("--version", next);
    delete m.env[key];
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /data roots differ/);
    assert.equal(readFileSync(pending, "utf8"), intent);
    assert.equal(readFileSync(m.receipt, "utf8"), receipt);
  }
  const active = m.run("--version", next);
  assert.notEqual(active.status, 0);
  assert.match(active.stderr, /local publishing authority is active/);
  writeInactiveAuthority(authority);
  const recovered = m.run("--version", next);
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  assert.equal(existsSync(pending), false);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).resolved_revision, next);
});

for (const drift of ["active", "retarget"]) {
  test("installer commit rechecks authority and data roots after transfer (" + drift + ")", (t) => {
    const m = machine(t);
    const original = join(m.root, "original-state");
    const alternate = join(m.root, "other-state");
    const selected = join(m.root, "selected-state");
    mkdirSync(original);
    mkdirSync(alternate);
    symlinkSync(original, selected);
    m.env.POSTSTEWARD_RUNTIME_STATE_DIR = selected;
    assert.equal(m.run("--version", revision).status, 0);
    const receipt = readFileSync(m.receipt, "utf8");
    const shim = readFileSync(join(m.bin, "poststeward"), "utf8");
    const oldTarget = realpathSync(join(m.prefix, "current"));
    const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
    m.env.FIXTURE_REVISION = next;
    if (drift === "active") {
      m.env.FIXTURE_ACTIVATE_DURING_TRANSFER = join(original, "automation-authority.json");
    } else {
      m.env.FIXTURE_RETARGET_DURING_TRANSFER = selected;
      m.env.FIXTURE_RETARGET_DESTINATION = alternate;
    }
    const denied = m.run("--version", next);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, drift === "active" ? /local publishing authority is active/ : /data roots differ from preflight/);
    assert.equal(readFileSync(m.receipt, "utf8"), receipt);
    assert.equal(readFileSync(join(m.bin, "poststeward"), "utf8"), shim);
    assert.equal(realpathSync(join(m.prefix, "current")), oldTarget);
    assert.equal(existsSync(join(m.root, "state/poststeward/install.pending.json")), false);
  });
}

test("legacy shim migration refuses absent explicit quiescence and preserves identity", (t) => {
  const m = machine(t);
  // Use the platform's real descriptor backend: lsof where available,
  // otherwise Linux procfs (including the minimal protected verifier).
  const installed = m.run("--version", revision);
  assert.equal(installed.status, 0, installed.stderr);
  const command = join(m.bin, "poststeward");
  const oldReceipt = readFileSync(m.receipt, "utf8");
  const legacy = [
    "#!/bin/sh", "# managed-by: poststeward-installer", "set -eu",
    "export POSTSTEWARD_ORIGIN=https://poststeward.example",
    "export POSTSTEWARD_RUNTIME_ROOT=" + join(m.prefix, "current"),
    "export POSTSTEWARD_RUNTIME_RELEASE_SHA=" + revision,
    'exec /bin/sh ' + join(m.prefix, "current/poststeward") + ' "$@"',
  ].join("\n") + "\n";
  writeFileSync(command, legacy);
  const denied = m.run("--version", revision);
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /legacy-quiescent/);
  assert.equal(readFileSync(command, "utf8"), legacy);
  assert.equal(readFileSync(m.receipt, "utf8"), oldReceipt);
  const next = revision === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  m.env.FIXTURE_REVISION = next;
  const descriptor = openSync(command, "r");
  try {
    const held = m.run("--version", next, "--legacy-quiescent");
    assert.equal(held.status, 2, held.stderr || held.stdout);
    assert.match(held.stderr, /descriptors remain open or quiescence cannot be verified/);
    assert.equal(realpathSync(join(m.prefix, "current")), join(m.prefix, "releases", revision));
    assert.equal(readFileSync(m.receipt, "utf8"), oldReceipt);
    assert.equal(existsSync(join(m.bin, ".poststeward-legacy-quarantine")), true);
    assert.equal(existsSync(join(m.root, "state/poststeward/install.pending.json")), true);
  } finally { closeSync(descriptor); }
  const migrated = m.run("--version", next, "--legacy-quiescent");
  assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout);
  assert.match(readFileSync(command, "utf8"), new RegExp("releases/" + next));
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).resolved_revision, next);
  assert.equal(existsSync(join(m.bin, ".poststeward-legacy-quarantine")), false);
  // The exact candidate archive now contains the recoverable lifecycle
  // protocol. Legacy-target fencing is tested separately by the Python suite.
  assert.doesNotMatch(readFileSync(command, "utf8"), /predates recoverable lifecycle/);
  const blocked = spawnSync(command, ["rollback", "--apply"], { env: m.env, encoding: "utf8" });
  assert.equal(blocked.status, 3, blocked.stderr || blocked.stdout);
  assert.match(blocked.stderr, /Installed lifecycle review changed/);
  assert.equal(realpathSync(join(m.prefix, "current")), join(m.prefix, "releases", next));
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).resolved_revision, next);
});

test("installer refuses to replace an unrelated command", (t) => {
  const m = machine(t);
  mkdirSync(m.bin);
  const command = join(m.bin, "poststeward");
  writeFileSync(command, "unrelated command\n");
  const result = m.run("--version", revision);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /refusing to overwrite unrelated command/);
  assert.equal(readFileSync(command, "utf8"), "unrelated command\n");
  assert.equal(existsSync(m.receipt), false);
});

test("installer rejects expired channel metadata before staging a release", (t) => {
  const m = machine(t, { ...manifest, expires_at: "2000-01-01T00:00:00Z" });
  const result = m.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /release manifest expired/);
  assert.equal(existsSync(m.prefix), false);
});

test("installer rejects a runtime digest mismatch before promoting a release", (t) => {
  const m = machine(t, { ...manifest, runtime_tree_sha256: "0".repeat(64) });
  const result = m.run();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /does not match/);
  assert.equal(existsSync(join(m.prefix, "current")), false);
  assert.equal(existsSync(m.receipt), false);
});

test("channel reinstall detects alteration of a retained runtime", (t) => {
  const m = machine(t);
  assert.equal(m.run().status, 0);
  writeFileSync(join(m.prefix, "releases", revision, "src/ocpf_post/__init__.py"), "altered\n");
  const result = m.run();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /existing embedded runtime does not match/);
});

test("channel reinstall preserves identity after local analyzer caches are created", (t) => {
  const m = machine(t);
  assert.equal(m.run().status, 0);
  for (const name of [".ruff_cache", ".mypy_cache"]) {
    const cache = join(m.prefix, "releases", revision, name);
    mkdirSync(cache);
    writeFileSync(join(cache, "generated-cache"), "local analyzer output\n");
  }
  const result = m.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).runtime_tree_sha256, manifest.runtime_tree_sha256);
});

test("release manifest digest is independent of local analyzer caches", (t) => {
  const root = join(fixture, `poststeward-${revision}`);
  for (const name of [".ruff_cache", ".mypy_cache"]) {
    const cache = join(root, "runtime", name);
    mkdirSync(cache);
    writeFileSync(join(cache, "generated-cache"), "local analyzer output\n");
    t.after(() => rmSync(cache, { recursive: true, force: true }));
  }
  execFileSync(process.execPath, ["scripts/generate-runtime-release-manifest.mjs"], {
    cwd: root, env: { ...process.env, POSTSTEWARD_RELEASE_SHA: revision, POSTSTEWARD_RELEASE_CHANNEL: "stable" },
  });
  const regenerated = JSON.parse(readFileSync(join(root, "public/releases/stable.json"), "utf8"));
  assert.equal(regenerated.runtime_tree_sha256, manifest.runtime_tree_sha256);
});

for (const marker of ['{"status":"active"}', '{"status":"unknown"}', 'broken json']) {
  test(`release change refuses active or unverified local authority (${marker})`, (t) => {
    const m = machine(t);
    assert.equal(m.run("--version", revision).status, 0);
    const state = join(m.root, "state/poststeward/runtime");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "automation-authority.json"), marker);
    const before = readFileSync(m.receipt, "utf8");
    const result = m.run("--version", "a".repeat(40));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /local publishing authority is active or cannot be verified/);
    assert.equal(readFileSync(m.receipt, "utf8"), before);
    assert.equal(readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n").length, 1);
  });
}


test("transient download failure retries with bounded transport and never consumes partial bytes", (t) => {
  const m = machine(t);
  m.env.FIXTURE_FETCH_FAILURE = "once";
  m.env.FIXTURE_REQUIRE_BOUNDED_TRANSPORT = "1";
  const result = m.run("--dry-run");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(readFileSync(m.env.FIXTURE_FAILURE_COUNTER, "utf8"), "2");
  const requests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n");
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.equal(existsSync(m.prefix), false);
  assert.equal(existsSync(m.receipt), false);
});

test("exhausted retry budget preserves previously installed revision and user state", (t) => {
  const m = machine(t);
  assert.equal(m.run().status, 0);
  const receipt = readFileSync(m.receipt, "utf8");
  const before = readFileSync(join(m.prefix, "current", "poststeward"), "utf8");
  const sentinel = join(m.root, "state", "poststeward", "customer-preserve.txt");
  writeFileSync(sentinel, "do-not-lose\n");
  const existingRequests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n").length;
  m.env.FIXTURE_FETCH_FAILURE = "always";
  m.env.FIXTURE_REQUIRE_BOUNDED_TRANSPORT = "1";
  const result = m.run("--version", "f".repeat(40));
  assert.notEqual(result.status, 0, "failed download must not promote anything");
  const requests = readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n");
  assert.equal(requests.length - existingRequests, 3, "retry budget must be finite");
  assert.equal(readFileSync(m.receipt, "utf8"), receipt);
  assert.equal(readFileSync(join(m.prefix, "current", "poststeward"), "utf8"), before);
  assert.equal(readFileSync(sentinel, "utf8"), "do-not-lose\n");
  assert.equal(existsSync(join(m.prefix, "releases", "f".repeat(40))), false);
});


test("permanent HTTP failure does not retry or leave an installation", (t) => {
  const m = machine(t);
  m.env.FIXTURE_FETCH_FAILURE = "http";
  const result = m.run("--dry-run");
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(m.env.FIXTURE_FAILURE_COUNTER, "utf8"), "1");
  assert.equal(readFileSync(m.env.FIXTURE_REQUESTS, "utf8").trim().split("\n").length, 1);
  assert.equal(existsSync(m.receipt), false);
  assert.equal(existsSync(m.prefix), false);
});


test("wget-only fallback retries transient transport errors with private staging", (t) => {
  const m = machine(t);
  const toolDir = join(m.root, "wget-only");
  mkdirSync(toolDir);
  // Present only utilities required for a dry-run, with no curl.
  for (const name of ["bash", "python3", "tar", "mktemp", "rm", "sed", "tr", "grep", "dirname", "basename", "cat", "sleep", "mv", "cp", "mkdir", "find", "ln", "chmod", "date", "id", "readlink", "touch"]) {
    const found = execFileSync("which", [name], { encoding: "utf8" }).trim();
    symlinkSync(found, join(toolDir, name));
  }
  const wget = join(toolDir, "wget");
  writeFileSync(wget, [
    "#!/usr/bin/env python3",
    "import os, shutil, sys",
    "args = sys.argv[1:]",
    "assert '--https-only' in args and '--timeout=60' in args and '--tries=1' in args",
    "target = args[args.index('-O') + 1]",
    "url = args[-1]",
    "assert url == 'https://poststeward.example/releases/stable.json'",
    "assert os.path.isabs(target) and target.startswith(os.environ['FIXTURE_TMP_PREFIX'])",
    "counter = os.environ['FIXTURE_FAILURE_COUNTER']",
    "count = int(open(counter).read()) if os.path.exists(counter) else 0",
    "with open(counter, 'w') as out: out.write(str(count + 1))",
    "if count == 0:",
    "    with open(target, 'wb') as out: out.write(b'corrupt partial')",
    "    sys.exit(4)",
    "shutil.copyfile(os.environ['FIXTURE_MANIFEST'], target)",
  ].join("\n") + "\n");
  chmodSync(wget, 0o755);
  m.env.PATH = toolDir;
  const result = m.run("--dry-run");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(readFileSync(m.env.FIXTURE_FAILURE_COUNTER, "utf8"), "2");
  assert.equal(existsSync(m.receipt), false);
});

test("installer refuses data inside managed archive storage", (t) => {
  for (const layout of ["config-descendant", "state-equal", "setup-ancestor",
    "client-descendant", "coordination-descendant", "command-descendant"]) {
    const m = machine(t);
    const storage = join(m.prefix, "releases");
    const target = join(storage, revision);
    if (layout === "config-descendant") {
      m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR = join(target, "customer-config");
    } else if (layout === "state-equal") {
      m.env.POSTSTEWARD_RUNTIME_STATE_DIR = storage;
    } else if (layout === "setup-ancestor") {
      m.env.POSTSTEWARD_SETUP_STATE_DIR = m.prefix;
    } else if (layout === "client-descendant") {
      m.env.XDG_CONFIG_HOME = join(target, "customer-config-home");
      m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR = join(m.root, "separate-config");
    } else if (layout === "coordination-descendant") {
      m.env.XDG_STATE_HOME = join(target, "customer-state-home");
      m.env.POSTSTEWARD_RUNTIME_STATE_DIR = join(m.root, "separate-state");
      m.env.POSTSTEWARD_SETUP_STATE_DIR = join(m.root, "separate-setup");
    } else {
      m.env.POSTSTEWARD_BIN_DIR = join(target, "customer-bin");
    }
    const result = m.run("--version", revision);
    assert.equal(result.status, 2, layout + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /Managed release storage overlaps/);
    assert.equal(existsSync(m.prefix), false, layout);
    assert.equal(existsSync(m.receipt), false, layout);
    assert.equal(existsSync(m.env.FIXTURE_REQUESTS), false, layout);
  }
  const m = machine(t);
  m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR = join(m.root, "separate-config");
  const accepted = m.run("--version", revision);
  assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).data_roots.config,
    m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR);
});

test("installer refuses customer roots containing coordination files", (t) => {
  for (const layout of ["state-parent", "config-ancestor", "setup-parent",
    "client-parent", "state-pending", "config-lock"]) {
    const m = machine(t);
    const coord = join(m.root, "state/poststeward");
    if (layout === "state-parent") {
      m.env.POSTSTEWARD_RUNTIME_STATE_DIR = coord;
    } else if (layout === "config-ancestor") {
      m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR = join(m.root, "state");
    } else if (layout === "setup-parent") {
      m.env.POSTSTEWARD_SETUP_STATE_DIR = coord;
    } else if (layout === "client-parent") {
      m.env.XDG_CONFIG_HOME = join(m.root, "state");
    } else if (layout === "state-pending") {
      m.env.POSTSTEWARD_RUNTIME_STATE_DIR = join(coord, "install.pending.json");
    } else {
      m.env.POSTSTEWARD_RUNTIME_CONFIG_DIR = m.receipt + ".lock";
    }
    const result = m.run("--version", revision);
    assert.equal(result.status, 2, layout + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /Customer data roots overlap installation coordination/);
    assert.equal(existsSync(m.prefix), false, layout);
    assert.equal(existsSync(m.receipt), false, layout);
    assert.equal(existsSync(m.receipt + ".lock"), false, layout);
    assert.equal(existsSync(m.env.FIXTURE_REQUESTS), false, layout);
  }
  const m = machine(t);
  const accepted = m.run("--version", revision);
  assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  assert.equal(JSON.parse(readFileSync(m.receipt, "utf8")).data_roots.state,
    join(m.root, "state/poststeward/runtime"));
});
