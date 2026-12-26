// Re-attempt only transport-failed lockfile installs in the isolated CI runner.
// No dependency bypass, no synthetic success, and no arbitrary command execution.
// Terminal dependency/integrity errors fail on their first occurrence.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';
import { createHash } from 'node:crypto';
import { inspectVerifiedNpmCache, npmInstallOfflineChoice, CacheIntegrityError } from './ci-install-cache.mjs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const transient = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED)\b|ReadTimeoutError|Read timed out|timed out while reading|Temporary failure in name resolution|Connection (?:broken|aborted|reset)|Client network socket disconnected before secure TLS connection was established/i;
const terminal = /\b(?:ERESOLVE|EINTEGRITY|EBADENGINE|EBADPLATFORM|EINVALIDPACKAGENAME|CERT_HAS_EXPIRED|SELF_SIGNED_CERT_IN_CHAIN)\b|No matching distribution found|Could not find a version that satisfies the requirement|Invalid requirement|hashes do not match/i;

export function isRetryableInstallTransport(result) {
  const output = String(result.stdout || '') + '\n' + String(result.stderr || '');
  if (result.status === 0 || terminal.test(output)) return false;
  return transient.test(output) || ['ETIMEDOUT', 'ECONNRESET', 'ENETUNREACH', 'EAI_AGAIN'].includes(result.error?.code);
}

export function resolveInstall(mode, env = process.env) {
  if (mode === 'npm-root' || mode === 'npm-browser') {
    const args = ['ci', '--fetch-retries=1', '--fetch-timeout=35000', '--fetch-retry-mintimeout=1000', '--fetch-retry-maxtimeout=4000'];
    // A runner's inherited npm omit setting must not silently remove the
    // required native workerd/esbuild optional dependencies from the lockfile.
    if (mode === 'npm-root') args.push('--include=optional');
    if (mode === 'npm-browser') args.push('--prefix', 'tools/browser', '--ignore-scripts');
    return { command: 'npm', args, attempts: 2, timeout: 150000 };
  }
  if (mode === 'runtime-matrix' || mode === 'runtime-verify') {
    if (!env.RUNNER_TEMP || !env.RUNNER_TEMP.startsWith('/')) {
      throw new Error('Absolute RUNNER_TEMP is required for isolated Python installation');
    }
    const extra = env.POSTSTEWARD_CI_RUNTIME_EXTRA || 'dev';
    if (!['dev', 'test'].includes(extra)) throw new Error('Unsupported Python dependency extra: ' + extra);
    const folder = mode === 'runtime-matrix' ? 'poststeward-runtime-matrix' : 'poststeward-runtime-verify';
    return {
      command: join(env.RUNNER_TEMP, folder, 'bin', 'python'),
      args: ['-m', 'pip', 'install', '--retries', '1', '--timeout', '45', '-e', './runtime[' + extra + ']', 'setuptools>=68', 'wheel'],
      attempts: 3,
      timeout: 240000
    };
  }
  throw new Error('Unknown locked CI installation mode: ' + mode);
}

// npm can return zero despite silently missing an optional native platform
// archive (observed in protected #251 verify). This is mandatory runtime
// content on the trusted Linux/x64 verifier, not an optional test assertion.
// Re-run only the same bounded locked install; never claim a green receipt.
export function inspectNativeArtifacts(mode, {
  platform = process.platform, arch = process.arch, cwd = process.cwd(),
  exists = existsSync, lstat = lstatSync, realpath = realpathSync
} = {}) {
  const required = mode === 'npm-root' && platform === 'linux' && arch === 'x64'
    ? ['node_modules/@cloudflare/workerd-linux-64/bin/workerd',
       'node_modules/@esbuild/linux-x64/bin/esbuild']
    : [];
  const missing = [], invalid = [];
  for (const file of required) {
    const target = join(cwd, file);
    if (!exists(target)) { missing.push(file); continue; }
    try {
      const st = lstat(target);
      const root = realpath(cwd);
      const resolved = realpath(target);
      if (!st.isFile() || st.size < 16 || !(st.mode & 0o111) ||
          !resolved.startsWith(root + sep)) invalid.push(file);
    } catch { invalid.push(file); }
  }
  return { ok: missing.length === 0 && invalid.length === 0,
    missing: [...missing, ...invalid], invalid };
}

// File presence is insufficient: the exact platform executables must run,
// return zero, and identify the versions pinned by the same source lockfile.
export async function verifyNativeExecutables(mode, {
  cwd = process.cwd(), platform = process.platform, arch = process.arch,
  run = spawnBoundedInstall, env = process.env
} = {}) {
  if (mode !== 'npm-root' || platform !== 'linux' || arch !== 'x64') return { ok: true, invalid: [] };
  let locked;
  try { locked = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8')); }
  catch { return { ok: false, invalid: ['invalid_native_lockfile'] }; }
  const workerd = locked.packages?.['node_modules/@cloudflare/workerd-linux-64']?.version;
  const esbuild = locked.packages?.['node_modules/@esbuild/linux-x64']?.version;
  const date = /^1\.(\d{4})(\d{2})(\d{2})\.\d+$/.exec(workerd || '');
  if (!date || !/^\d+\.\d+\.\d+$/.test(esbuild || '')) {
    return { ok: false, invalid: ['invalid_native_lock_versions'] };
  }
  const expected = [
    { file: 'node_modules/@cloudflare/workerd-linux-64/bin/workerd',
      output: 'workerd ' + date[1] + '-' + date[2] + '-' + date[3] },
    { file: 'node_modules/@esbuild/linux-x64/bin/esbuild', output: esbuild }
  ];
  const invalid = [];
  for (const check of expected) {
    let result;
    try { result = await run(join(cwd, check.file), ['--version'], { env, timeout: 8000 }); }
    catch { invalid.push(check.file); continue; }
    if (result.status !== 0 || String(result.stdout || '').trim() !== check.output) {
      invalid.push(check.file);
    }
  }
  return { ok: invalid.length === 0, invalid };
}

// Run in a separate POSIX process group so that a timed-out npm/pip install
// cannot leave lifecycle-script or pip subprocesses running into the retry.
// spawnSync's timeout only kills its direct child and is insufficient here.
export function spawnBoundedInstall(command, args, { env = process.env, timeout = 150000 } = {}) {
  if (process.platform === 'win32') throw new Error('Isolated CI installer requires a POSIX runner');
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: null, error, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let error;
    let timedOut = false;
    let escalation;
    // Retain enough diagnostics for classification without unbounded memory use.
    const append = (previous, bytes) => (previous + bytes.toString('utf8')).slice(-8 * 1024 * 1024);
    child.stdout?.on('data', bytes => { stdout = append(stdout, bytes); });
    child.stderr?.on('data', bytes => { stderr = append(stderr, bytes); });
    child.once('error', failure => { error = failure; });
    const stopGroup = signal => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (failure) { if (failure.code !== 'ESRCH') error ||= failure; }
    };
    const watchdog = setTimeout(() => {
      timedOut = true;
      stopGroup('SIGTERM');
      escalation = setTimeout(() => stopGroup('SIGKILL'), 2000);
    }, timeout);
    child.once('close', async (status, signal) => {
      clearTimeout(watchdog);
      if (escalation) clearTimeout(escalation);
      // Fence descendants even if the parent exits zero; no background
      // installer may outlive this attempt or overlap a later CI phase.
      stopGroup('SIGKILL');
      // Signal delivery is asynchronous. Probe only this attempt's process
      // group and never re-signal a group whose numeric ID could be reused.
      if (child.pid) {
        const deadline = performance.now() + 2000;
        for (;;) {
          try { process.kill(-child.pid, 0); }
          catch (failure) {
            if (failure.code === 'ESRCH') break;
            error = failure;
          }
          if (error || performance.now() >= deadline) {
            resolve({ status: null, signal, stdout, stderr,
              error: Object.assign(new Error('Cannot confirm installer process group exit'), {
                code: 'INSTALL_GROUP_UNCONFIRMED'
              }) });
            return;
          }
          await delay(10);
        }
      }
      resolve({ status: timedOut ? null : status, signal, stdout, stderr,
        error: timedOut ? Object.assign(new Error('CI installer deadline exceeded'), { code: 'ETIMEDOUT' }) : error });
    });
  });
}

export async function runInstall(mode, {
  env = process.env, run = spawnBoundedInstall, sleep = delay, stdout = process.stdout,
  stderr = process.stderr, inspectNative = inspectNativeArtifacts,
  verifyNative = verifyNativeExecutables, inspectCache = inspectVerifiedNpmCache
} = {}) {
  const spec = resolveInstall(mode, env);
  const npm = mode === 'npm-root' || mode === 'npm-browser';
  let installEnv = env;
  let strictOffline = false, usingOffline = false;
  let beforeLock = null, lockPath = null;
  const actualRunner = run === spawnBoundedInstall;
  if (npm && (actualRunner || inspectCache !== inspectVerifiedNpmCache)) {
    try {
      lockPath = join(process.cwd(), mode === 'npm-root' ? 'package-lock.json' : 'tools/browser/package-lock.json');
      beforeLock = createHash('sha256').update(readFileSync(lockPath)).digest('hex');
      const proof = await inspectCache(mode, { env, cwd: process.cwd() });
      const choice = npmInstallOfflineChoice(proof, env);
      strictOffline = env.POSTSTEWARD_CI_OFFLINE_REQUIRED === '1' ||
        /^(true|1)$/i.test(String(env.npm_config_offline || env.NPM_CONFIG_OFFLINE || 'false'));
      usingOffline = choice.offline;
      installEnv = { ...env, npm_config_offline: usingOffline ? 'true' : 'false' };
      stdout.write('POSTSTEWARD_CI_CACHE_PREFLIGHT mode=' + mode +
        ' archives=' + choice.verified + '/' + choice.required +
        ' mode=' + (usingOffline ? 'verified_offline' : 'bounded_online_fallback') + '\n');
    } catch (error) {
      stderr.write('POSTSTEWARD_CI_INSTALL_FAILED mode=' + mode +
        ' attempts=0 classification=cache_integrity_or_offline_policy detail=' +
        (error instanceof CacheIntegrityError ? error.message : 'unreadable_cache_or_lock') + '\n');
      return 1;
    }
  }
  for (let attempt = 1; attempt <= spec.attempts; attempt++) {
    const result = await run(spec.command, spec.args, {
      encoding: 'utf8', timeout: spec.timeout, maxBuffer: 8 * 1024 * 1024, env: installEnv
    });
    stdout.write(String(result.stdout || ''));
    stderr.write(String(result.stderr || ''));
    if (result.error?.code === 'INSTALL_GROUP_UNCONFIRMED') {
      stderr.write('POSTSTEWARD_CI_INSTALL_FAILED mode=' + mode + ' attempts=' + attempt +
        ' classification=installer_group_unconfirmed\n');
      return 1;
    }
    if (result.status === 0) {
      if (beforeLock && createHash('sha256').update(readFileSync(lockPath)).digest('hex') !== beforeLock) {
        stderr.write('POSTSTEWARD_CI_INSTALL_FAILED mode=' + mode +
          ' classification=lockfile_modified\n');
        return 1;
      }
      const native = inspectNative(mode);
      if (native.ok) {
        const executable = actualRunner ? await verifyNative(mode, { env: installEnv }) : { ok: true, invalid: [] };
        if (executable.ok) {
          stdout.write('POSTSTEWARD_CI_INSTALL_OK mode=' + mode + ' attempts=' + attempt + '\n');
          return 0;
        }
        native.ok = false;
        native.missing = executable.invalid;
      }
      stderr.write('POSTSTEWARD_CI_NATIVE_INVALID mode=' + mode +
        ' paths=' + native.missing.join(',') + '\n');
      if (attempt === spec.attempts) {
        stderr.write('POSTSTEWARD_CI_INSTALL_FAILED mode=' + mode + ' attempts=' + attempt +
          ' classification=missing_or_invalid_native_artifact\n');
        return 1;
      }
      stderr.write('POSTSTEWARD_CI_INSTALL_TRANSIENT mode=' + mode + ' attempt=' + attempt +
        ' retrying same locked install after missing or invalid native artifact\n');
      await sleep(1000 * attempt);
      continue;
    }
    const cacheIndexMiss = npm && usingOffline && /(?:\bENOTCACHED\b|cache mode is 'only-if-cached')/i.test(
      String(result.stdout || '') + String(result.stderr || '')
    );
    if (cacheIndexMiss && !strictOffline && attempt < spec.attempts) {
      // The content store was verified, but npm's own URL index can still be
      // incomplete. Recover online once; never claim the offline path passed.
      usingOffline = false;
      installEnv = { ...env, npm_config_offline: 'false' };
      stderr.write('POSTSTEWARD_CI_CACHE_INDEX_MISS mode=' + mode +
        ' retrying bounded locked online installation\n');
      await sleep(1000 * attempt);
      continue;
    }
    const network = isRetryableInstallTransport(result);
    if (!network || attempt === spec.attempts) {
      stderr.write('POSTSTEWARD_CI_INSTALL_FAILED mode=' + mode + ' attempts=' + attempt +
        ' classification=' + (network ? 'transport_exhausted' : 'permanent_or_unknown') + '\n');
      return 1;
    }
    stderr.write('POSTSTEWARD_CI_INSTALL_TRANSIENT mode=' + mode + ' attempt=' + attempt +
      ' retrying unchanged locked dependencies\n');
    await sleep(1000 * attempt);
  }
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/ci-install-retry.mjs npm-root|npm-browser|runtime-matrix|runtime-verify');
    process.exitCode = 2;
  } else {
    try { process.exitCode = await runInstall(process.argv[2]); }
    catch (error) { console.error('POSTSTEWARD_CI_INSTALL_INVALID ' + error.message); process.exitCode = 2; }
  }
}
