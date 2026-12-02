// Inspect the *actual* npm content-addressed cache against the exact locked
// archive digests. Verification never hydrates or mutates a shared cache.
// A missing cache means bounded online install (unless explicitly offline-only);
// a corrupt cache is always a terminal integrity failure.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export class CacheIntegrityError extends Error {
  constructor(message) { super(message); this.name = 'CacheIntegrityError'; }
}

function compatible(values, actual) {
  return !Array.isArray(values) || (
    !values.includes('!' + actual) &&
    (!values.some(value => !value.startsWith('!')) || values.includes(actual))
  );
}

export function requiredLockedArchives(lock, { platform = process.platform, arch = process.arch, libc = 'glibc' } = {}) {
  if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object') {
    throw new CacheIntegrityError('Unsupported or missing exact npm lockfile');
  }
  const archives = new Map();
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!name || !entry?.resolved || !/^https:\/\//.test(entry.resolved)) continue;
    if (![compatible(entry.os, platform), compatible(entry.cpu, arch), compatible(entry.libc, libc)].every(Boolean)) {
      if (entry.optional) continue;
      throw new CacheIntegrityError('Required locked package is incompatible with this platform: ' + name);
    }
    const tokens = String(entry.integrity || '').split(/\s+/);
    const sha512 = tokens.find(token => token.startsWith('sha512-'))?.slice(7);
    if (!sha512) throw new CacheIntegrityError('Missing SHA512 integrity for locked package: ' + name);
    const digest = Buffer.from(sha512, 'base64');
    if (digest.length !== 64 || digest.toString('base64') !== sha512) {
      throw new CacheIntegrityError('Invalid SHA512 integrity for locked package: ' + name);
    }
    const hex = digest.toString('hex');
    if (!archives.has(hex)) archives.set(hex, { digest: hex, name });
  }
  if (!archives.size) throw new CacheIntegrityError('Lockfile contains no verified remote package archives');
  return [...archives.values()];
}

export async function inspectVerifiedNpmCache(mode, {
  cwd = process.cwd(), env = process.env,
  platform = process.platform, arch = process.arch, libc = 'glibc'
} = {}) {
  if (!['npm-root', 'npm-browser'].includes(mode)) throw new CacheIntegrityError('Unknown npm cache mode');
  const lock = JSON.parse(readFileSync(join(cwd, mode === 'npm-root' ? 'package-lock.json' : 'tools/browser/package-lock.json'), 'utf8'));
  const archives = requiredLockedArchives(lock, { platform, arch, libc });
  const cache = resolve(env.npm_config_cache || env.NPM_CONFIG_CACHE || join(env.HOME || homedir(), '.npm'));
  const missing = [];
  let verified = 0, bytes = 0;
  let realCache;
  try { realCache = await realpath(cache); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const archive of archives) {
    if (!realCache) { missing.push(archive.name); continue; }
    const hex = archive.digest;
    const path = join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    let info;
    try { info = await lstat(path); }
    catch (error) {
      if (error.code === 'ENOENT') { missing.push(archive.name); continue; }
      throw new CacheIntegrityError('Cannot inspect locked cache entry: ' + archive.name);
    }
    if (!info.isFile() || info.size <= 0 || info.size > 512 * 1024 * 1024) {
      throw new CacheIntegrityError('Cache entry is not a valid regular package archive: ' + archive.name);
    }
    let real;
    try { real = await realpath(path); }
    catch { throw new CacheIntegrityError('Cannot resolve locked cache entry: ' + archive.name); }
    if (!real.startsWith(realCache + sep)) {
      throw new CacheIntegrityError('Cache entry escapes cache root: ' + archive.name);
    }
    const hash = createHash('sha512');
    try { for await (const part of createReadStream(path)) hash.update(part); }
    catch { throw new CacheIntegrityError('Unreadable locked cache entry: ' + archive.name); }
    if (hash.digest('hex') !== hex) {
      throw new CacheIntegrityError('SHA512 mismatch in cached package: ' + archive.name);
    }
    verified += 1;
    bytes += info.size;
  }
  return { complete: missing.length === 0, required: archives.length, verified, missing, bytes };
}

export function npmInstallOfflineChoice(result, env = process.env) {
  const strict = env.POSTSTEWARD_CI_OFFLINE_REQUIRED === '1' ||
    /^(true|1)$/i.test(String(env.npm_config_offline || env.NPM_CONFIG_OFFLINE || 'false'));
  if (strict && !result.complete) {
    throw new CacheIntegrityError('Offline-only install requires every exact locked cache archive');
  }
  return { offline: result.complete, required: result.required, verified: result.verified, missing: result.missing.length };
}
