import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {createRequire,registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('./',import.meta.url));
export async function run({modulesDir=process.env.DSH_MODULES_DIR,tempBase=tmpdir(),useInstalledSchema=false}={}) {
  if (!modulesDir) throw new Error('Set DSH_MODULES_DIR to the DSH Host node_modules directory');
  modulesDir=path.resolve(modulesDir);
  const hostVersion=JSON.parse(await readFile(path.join(modulesDir,'@deepseek-ai/dsh/package.json'),'utf8')).version;
  if(hostVersion==='0.3.0-rc.5'||hostVersion==='0.4.0-rc.1')return (await import('./modern-composition-test.mjs')).run({modulesDir,tempBase});
  assert.equal(hostVersion,'0.2.2-rc.1','unsupported DSH test host');
  if(!path.isAbsolute(tempBase)) throw new Error('Pass an existing absolute tempBase in a DSH tool session');
  const temp=await mkdtemp(path.join(tempBase,'dsh-lead-release-'));
  const manifestFile=path.join(root,'package.json');
  const before=await readFile(manifestFile);
  const pkg=JSON.parse(before);
  const profileBase=path.join(temp,'cordis.patch.yml');
  let hook;
  try {
    const nm=path.join(temp,'node_modules');
    await mkdir(nm);
    // Read-only link to the clone. No file is ever written through this link.
    await symlink(root,path.join(nm,pkg.name),process.platform==='win32'?'junction':'dir');
    const profileManifest=path.join(temp,'package.json');
    await writeFile(profileManifest,JSON.stringify({private:true,dependencies:{[pkg.name]:'link:../checkout'},dsh:{profile:{bundles:[pkg.name]}}}));
    const resolve=createRequire(profileManifest).resolve;
    const boot=await import(pathToFileURL(path.join(modulesDir,'@deepseek-ai','dsh-app-boot','lib','index.js')).href);
    const installAnchor=path.join(modulesDir,'@deepseek-ai','dsh','package.json');
    const loaded=boot.loadProfileDirectory('dsh',temp,installAnchor);
    assert.deepEqual(loaded.skippedBundles,[]);
    assert.equal(loaded.layers.length,1);
    assert.equal(await realpath(loaded.layers[0].packageDir),await realpath(root));
    const rows=boot.composeEntries([...loaded.layers.map(layer=>layer.patches),loaded.patches]);
    assert(Array.isArray(rows)&&rows.some(row=>row.id==='preset-coordinator-translator'));
    const example=path.join(root,'profile-settings.example.yml');
    const profileSettings=boot.loadOverlayPatches('dsh',example);
    assert.equal(profileSettings.length,1);
    const runtime=profileSettings[0];
    assert.equal(runtime.id,'lead-mode-runtime');
    Object.assign(runtime.config,{executorProvider:'fixture-provider',executorModel:'fixture-model',handoffDir:path.join(temp,'handoffs')});
    // YAML block accepts JSON (YAML 1.2). Use a real user patch file in the isolated Profile.
    await writeFile(profileBase,JSON.stringify(profileSettings));
    const layered=boot.loadProfileDirectory('dsh',temp,installAnchor);
    const composed=boot.composeEntries([...layered.layers.map(layer=>layer.patches),layered.patches]);
    assert.equal(composed.find(row=>row.id==='lead-mode-runtime').config.executorModel,'fixture-model');
    assert.equal(composed.filter(row=>row.id==='lead-mode-runtime').length,1);
    const coordinator=composed.find(row=>row.id==='preset-coordinator-lead');
    assert(!Object.hasOwn(coordinator.config.plugins.find(row=>row.id==='lead-tools').config,'executorProvider'));
    assert.equal(coordinator.config.plugins.length,rows.find(row=>row.id===coordinator.id).config.plugins.length);
    await writeFile(profileBase,'[]');
    await writeFile(profileManifest,JSON.stringify({private:true,dsh:{profile:{bundles:[]}}}));
    const rolledBack=boot.loadProfileDirectory('dsh',temp,installAnchor);
    assert.equal(rolledBack.layers.length,0,'removing the bundle unregisters all of its presets');
    assert.equal(rolledBack.skippedBundles.length,0);

    for(const [key,target] of Object.entries(pkg.exports)) {
      assert(target.startsWith('./'));
      const declared=await realpath(path.resolve(root,target));
      assert.equal(await realpath(resolve(pkg.name+(key==='.'?'':key.slice(1)))),declared);
      assert((await stat(declared)).isFile());
    }
    for(const file of pkg.files) assert((await stat(path.join(root,file))).isFile(),'missing packed file '+file);
    // The Registry tests use host modules and synthetic model services, not a live Profile.
    const packageURL=pathToFileURL(root).href;
    hook=registerHooks({resolve(specifier,context,nextResolve){
      if((!useInstalledSchema)&&context.parentURL?.startsWith(packageURL)&&specifier==='@deepseek-ai/schemastery')
        return nextResolve(pathToFileURL(path.join(modulesDir,'@deepseek-ai','schemastery','lib','index.cjs')).href,context);
      return nextResolve(specifier,context);
    }});
    const tests={};
    for(const file of ['full-composition-test.mjs','mask-failure-test.mjs','candidate-isolation-test.mjs','registry-scope-test.mjs']) {
      const result=await (await import('./'+file)).run({modulesDir,profileBase,profileCwd:temp,useInstalledSchema});
      assert.equal(result.passed,true,file);
      tests[file]='passed';
    }
    assert.deepEqual(await readFile(manifestFile),before,'test must not modify the source manifest');
    return {profileBundle:'passed',packageExports:'passed',tests,simulated:['model providers','agent activation','question answers'],liveGui:'not run'};
  } finally {
    hook?.deregister();
    assert.equal(path.dirname(temp),path.resolve(tempBase));
    assert(path.basename(temp).startsWith('dsh-lead-release-'));
    await rm(temp,{recursive:true,force:true});
  }
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  try{console.log(JSON.stringify(await run({modulesDir:process.argv[2]??process.env.DSH_MODULES_DIR}),null,2));}
  catch(error){console.error(error);process.exitCode=1;}
}
