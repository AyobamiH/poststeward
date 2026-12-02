import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { requiredLockedArchives, inspectVerifiedNpmCache, npmInstallOfflineChoice, CacheIntegrityError } from '../scripts/ci-install-cache.mjs';
import { inspectNativeArtifacts, verifyNativeExecutables, runInstall } from '../scripts/ci-install-retry.mjs';

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'ps251-locked-cache-')), cache=join(cwd,'private-cache');
  const data=Buffer.from('A test-only locked package archive with immutable bytes');
  const integrity='sha512-'+createHash('sha512').update(data).digest('base64');
  const digest=createHash('sha512').update(data).digest('hex');
  const lock={name:'test',version:'1',lockfileVersion:3,packages:{
    '':{name:'test',version:'1'},
    'node_modules/needed':{version:'1',resolved:'https://registry.npmjs.org/needed/-/needed-1.tgz',integrity},
    'node_modules/other-os':{version:'1',optional:true,os:['darwin'],resolved:'https://registry.npmjs.org/other/-/other-1.tgz',integrity:'sha512-'+createHash('sha512').update('other').digest('base64')}
  }};
  writeFileSync(join(cwd,'package-lock.json'),JSON.stringify(lock));
  const path=join(cache,'_cacache','content-v2','sha512',digest.slice(0,2),digest.slice(2,4),digest.slice(4));
  return {cwd,cache,lock,path,data,seed:()=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,data)},
          clean:()=>rmSync(cwd,{recursive:true,force:true})};
}
test('exact SHA512 and platform selection are mandatory',()=>{
 const f=fixture();try{
  assert.equal(requiredLockedArchives(f.lock,{platform:'linux',arch:'x64'}).length,1);
  assert.throws(()=>requiredLockedArchives({lockfileVersion:3,packages:{'node_modules/a':{resolved:'https://registry.npmjs.org/a.tgz'}}}),/Missing SHA512/);
  assert.throws(()=>requiredLockedArchives({lockfileVersion:2}),/Unsupported/);
 }finally{f.clean()}
});
test('cold cache cannot masquerade as offline success',async()=>{
 const f=fixture();try{
  const proof=await inspectVerifiedNpmCache('npm-root',{cwd:f.cwd,env:{npm_config_cache:f.cache},platform:'linux',arch:'x64'});
  assert.deepEqual([proof.complete,proof.required,proof.verified],[false,1,0]);
  assert.equal(npmInstallOfflineChoice(proof,{}).offline,false);
  assert.throws(()=>npmInstallOfflineChoice(proof,{POSTSTEWARD_CI_OFFLINE_REQUIRED:'1'}),/Offline-only/);
  let calls=0,output='';
  const ret=await runInstall('npm-root',{env:{POSTSTEWARD_CI_OFFLINE_REQUIRED:'1'},inspectCache:async()=>proof,run:()=>{calls++;return {status:0}},stdout:{write:s=>output+=s},stderr:{write:s=>output+=s}});
  assert.equal(ret,1);assert.equal(calls,0);assert.match(output,/cache_integrity_or_offline_policy/);
 }finally{f.clean()}
});
test('verified cache opts into offline npm ci',async()=>{
 const f=fixture();try{
  f.seed();
  const proof=await inspectVerifiedNpmCache('npm-root',{cwd:f.cwd,env:{npm_config_cache:f.cache},platform:'linux',arch:'x64'});
  assert.equal(proof.complete,true);assert.equal(proof.bytes,f.data.length);
  let offline;
  const ret=await runInstall('npm-root',{env:{},inspectCache:async()=>proof,
   run:(command,args,opts)=>{offline=opts.env.npm_config_offline;return {status:0}},
   inspectNative:()=>({ok:true,missing:[]}),stdout:{write(){}},stderr:{write(){}}});
  assert.equal(offline,'true');assert.equal(ret,0);
 }finally{f.clean()}
});
test('tampered or symlink cache payload fails closed',async()=>{
 const f=fixture();try{
  f.seed();writeFileSync(f.path,'poison');
  await assert.rejects(inspectVerifiedNpmCache('npm-root',{cwd:f.cwd,env:{npm_config_cache:f.cache},platform:'linux',arch:'x64'}),CacheIntegrityError);
  rmSync(f.path);symlinkSync(join(f.cwd,'package-lock.json'),f.path);
  await assert.rejects(inspectVerifiedNpmCache('npm-root',{cwd:f.cwd,env:{npm_config_cache:f.cache},platform:'linux',arch:'x64'}),CacheIntegrityError);
 }finally{f.clean()}
});
function nativeFixture(){
 const cwd=mkdtempSync(join(tmpdir(),'ps251-native-'));
 const bins=['node_modules/@cloudflare/workerd-linux-64/bin/workerd','node_modules/@esbuild/linux-x64/bin/esbuild'];
 const paths=bins.map(x=>join(cwd,x));
 for(const path of paths)mkdirSync(dirname(path),{recursive:true});
 writeFileSync(join(cwd,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{
 'node_modules/@cloudflare/workerd-linux-64':{version:'1.20260908.1'},
 'node_modules/@esbuild/linux-x64':{version:'0.28.1'}}}));
 const write=(outputs=['workerd 2026-09-08','0.28.1'])=>paths.forEach((path,i)=>{writeFileSync(path,'#!/bin/sh\necho "'+outputs[i]+'"\n');chmodSync(path,0o755)});
 return {cwd,paths,write,clean:()=>rmSync(cwd,{recursive:true,force:true})};
}
test('native binaries reject empty, nonexecutable, directory and symlink replacements',()=>{
 const f=nativeFixture(),scan=()=>inspectNativeArtifacts('npm-root',{cwd:f.cwd,platform:'linux',arch:'x64'});
 try{
  assert.equal(scan().ok,false);
  f.paths.forEach(path=>writeFileSync(path,''));assert.equal(scan().ok,false);
  f.write();chmodSync(f.paths[1],0o644);assert.equal(scan().ok,false);
  chmodSync(f.paths[1],0o755);assert.equal(scan().ok,true);
  rmSync(f.paths[1]);mkdirSync(f.paths[1]);assert.equal(scan().ok,false);
  rmSync(f.paths[1],{recursive:true});symlinkSync(join(f.cwd,'package-lock.json'),f.paths[1]);assert.equal(scan().ok,false);
 }finally{f.clean()}
});
test('native version probes execute exact locked workerd and esbuild',async()=>{
 const f=nativeFixture();
 try{
  f.write();assert.equal((await verifyNativeExecutables('npm-root',{cwd:f.cwd,platform:'linux',arch:'x64'})).ok,true);
  f.write(['workerd 1900-01-01','0.28.1']);
  assert.equal((await verifyNativeExecutables('npm-root',{cwd:f.cwd,platform:'linux',arch:'x64'})).ok,false);
 }finally{f.clean()}
});
test('cache preflight preserves both tracked lockfiles',async()=>{
 const paths=['package-lock.json','tools/browser/package-lock.json'];
 const hashes=()=>paths.map(p=>createHash('sha256').update(readFileSync(p)).digest('hex'));
 const before=hashes();await inspectVerifiedNpmCache('npm-root');assert.deepEqual(hashes(),before);
});
