// Produce a version-targeted package tree. Never install both variants in one Profile.
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ROLE_TOOLS } from './isolation-policy.js';

const source=fileURLToPath(new URL('.',import.meta.url));
export function modernPatch(input) {
  const before=input.replace(/\r\n/g,'\n');
  const mask="    - id: lead-agent-tool-mask\n      name: 'dsh-lead-coordinator-mode/agent-tool-mask'\n";
  if(before.split(mask).length!==2)throw Error('Expected one legacy tool-mask declaration');
  const parts=before.replace(mask,'').split(/(?=^    - id: preset-)/m);
  const seen=new Set();
  const changed=parts.map(part=>{
    const m=/^    - id: preset-([^\n]+)/.exec(part);
    if(!m)return part;
    const role=m[1];
    const cap=ROLE_TOOLS[role];
    if(role!=='lead-executor'&&!cap)throw Error('Unexpected Lead preset: '+role);
    if(seen.has(role))throw Error('Duplicate Lead preset: '+role);
    seen.add(role);
    const native=/^          - id: (?:native-executor|tool-executor-native)\n            name: '@deepseek-ai\/dsh-tool-executor-native'\n/m;
    const row="          - id: tool-registry-native\n            name: '@deepseek-ai/dsh-tool-registry-native'\n"+(cap?"            config:\n              allow: "+JSON.stringify(cap)+"\n":'');
    if(native.test(part))return part.replace(native,row);
    if(!part.includes('        plugins:\n'))throw Error('Preset plugins are missing: '+role);
    return part.replace('        plugins:\n','        plugins:\n'+row);
  }).join('');
  if(seen.size!==Object.keys(ROLE_TOOLS).length+1||changed.includes('dsh-tool-executor-native'))throw Error('Incomplete modern preset conversion');
  return changed;
}

export async function stage(layout,destination) {
  if(!['legacy','modern'].includes(layout)||!destination)throw Error('Usage: node stage-compat.mjs <legacy|modern> <new directory>');
  const target=path.resolve(destination);
  await mkdir(target); // No overwrites, and do not mutate the checkout.
  const manifest=JSON.parse(await readFile(path.join(source,'package.json'),'utf8'));
  if(layout==='modern')manifest.engines={...manifest.engines,dsh:'0.3.0-rc.5 || 0.4.0-rc.1'};
  for(const f of manifest.files) {
    if(path.basename(f)!==f)throw Error('Unexpected non-flat package member '+f);
    const out=path.join(target,f);
    if(f==='host-layout.js')await writeFile(out,'export const hostLayout = '+JSON.stringify(layout)+';\n',{flag:'wx'});
    else if(f==='cordis.patch.yml'&&layout==='modern')await writeFile(out,modernPatch(await readFile(path.join(source,f),'utf8')),{flag:'wx'});
    else await copyFile(path.join(source,f),out);
  }
  await writeFile(path.join(target,'package.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  return target;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {console.log(await stage(process.argv[2],process.argv[3]));}
  catch(error){console.error(error.message);process.exitCode=1;}
}
