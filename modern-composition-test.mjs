// Tests the staged modern artifact using the target host's own loader, preset
// registry, native tool roots and execution pipeline. No paid model or GUI.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { ROLE_TOOLS } from './isolation-policy.js';
import { listLeadChildren, readLeadEvents } from './host-compat.js';

const root=fileURLToPath(new URL('.',import.meta.url));
export async function run({modulesDir,tempBase=tmpdir()}={}) {
  const anchor=path.resolve(modulesDir,'@deepseek-ai/dsh/package.json');
  const version=JSON.parse(await readFile(anchor,'utf8')).version;
  assert(['0.3.0-rc.5','0.4.0-rc.1'].includes(version),'unexpected DSH '+version);
  const req=createRequire(anchor);
  const baseReq=createRequire(req.resolve('@deepseek-ai/dsh-base/package.json'));
  const host=id=>{
    for(const r of [baseReq,req,createRequire(path.join(modulesDir,'_test.cjs'))])try{return pathToFileURL(r.resolve(id)).href;}catch{}
    // Node's require conditions do not select packages with an import-only export.
    return pathToFileURL(path.resolve(modulesDir,id,'lib/index.js')).href;
  };
  const load=id=>import(host('@deepseek-ai/'+id));
  const rootUrl=pathToFileURL(root).href;
  const nativeFixtureUrl=host('@deepseek-ai/dsh-tool-registry-native');
  const hook=registerHooks({resolve(id,context,next){
    if(id==='@deepseek-ai/schemastery'&&context.parentURL?.startsWith(rootUrl))return next(host(id),context);
    if(id==='@deepseek-ai/dsh-tool-registry-native')return next(nativeFixtureUrl,context);
    return next(id,context);
  }});
  const temp=await mkdtemp(path.join(tempBase,'dsh-lead-modern-'));
  const scopes=[]; const agents=new Map(); let ctx;
  try {
    const [boot,{Context},{default:Loader,Group},{default:SystemPrompt},{default:Tools},
      {default:Projection},{default:Registry},{createScope,scopeTarget},native,{default:SkillRegistry},
      {default:Commands},{default:LocalFileSystem},{default:LocalJobs},{SessionDataService}]=await Promise.all([
      'dsh-app-boot','cordis','cordis-plugin-loader','dsh-system-prompt','dsh-tools',
      'dsh-session-projection','dsh-agent-preset-registry','dsh-scope','dsh-tool-registry-native','dsh-skill',
      'dsh-commands','dsh-fs-local','dsh-jobs-local','dsh-session-data'
    ].map(load));
    const pkg=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
    assert.equal(boot.evaluatePluginCompatibility(pkg,{},version),undefined);
    assert.equal(boot.evaluatePluginCompatibility(pkg,{},'0.2.2-rc.1'),undefined);
    assert(boot.evaluatePluginCompatibility(pkg,{},'0.4.0-rc.2'));
    const profileModules=path.join(temp,'node_modules');
    const manifestPath=path.join(temp,'package.json');
    await mkdir(profileModules);
    await symlink(root,path.join(profileModules,pkg.name),process.platform==='win32'?'junction':'dir');
    await writeFile(manifestPath,JSON.stringify({private:true,dependencies:{[pkg.name]:'link:'+root},dsh:{profile:{bundles:[pkg.name]}}}));
    const loaded=boot.loadProfileDirectory('dsh',temp,anchor);
    assert.deepEqual(loaded.skippedBundles,[]);
    assert.equal(loaded.layers.length,1);
    const rows=boot.composeEntries([...loaded.layers.map(layer=>layer.patches),loaded.patches]);
    const configs=rows.filter(row=>row.name==='@deepseek-ai/dsh-agent-preset').map(row=>row.config);
    assert.equal(configs.length,5);
    assert(rows.some(row=>row.id==='lead-agent-tool-mask'));
    assert(!JSON.stringify(configs).includes('@deepseek-ai/dsh-tool-registry-native'));
    const convert=row=>{
      if(row.group)return {...row,config:row.config.map(convert)};
      if(row.name==='@deepseek-ai/dsh-skill-filesystem')return {...row,name:host(row.name),config:{includeDefaultRoots:false,watch:false}};
      if(row.name.startsWith('@deepseek-ai/'))return {...row,name:host(row.name)};
      const id=row.name.slice(pkg.name.length+1);
      return {...row,name:pathToFileURL(path.join(root,pkg.exports['./'+id])).href};
    };
    ctx=new Context(); ctx.baseUrl=pathToFileURL(path.join(temp,'cordis.patch.yml')).href;
    await ctx.plugin(Loader); ctx.loader.builtins.group=Group;
    new SessionDataService(ctx); new Projection(ctx);
    await ctx.plugin(SystemPrompt,{}); new Tools(ctx);
    // A restricted deployment default makes a missing worker override visible.
    await ctx.plugin(native,{allow:['outside_role_fixture']});
    await ctx.plugin(SkillRegistry);
    await ctx.plugin(Commands);
    new LocalFileSystem(ctx,{cwd:temp,diffBasisMaxBytes:1048576});
    new LocalJobs(ctx,{maxConcurrentJobsPerOwner:4,retainBytes:65536,settledRetainBytes:65536,pumpPollMs:50});
    const signal=new AbortController().signal;
    const catalogs=new Map(); const calls=[]; const deliveries=[];
    let disposeCount=0; let missing=false;
    ctx.provide('subagents',{
      async startActivation(spec){
        assert.equal(spec.signal,signal);
        assert.equal(spec.provider,'spawn');
        assert.equal(spec.delivery,'parent');
        assert(!Object.hasOwn(spec,'request'),'flat start spec required');
        assert.equal(agents.get(spec.parent.id),spec.parent);
        calls.push(spec);
        return {childId:'fixture-spawn'};
      },
      async sendMessage(sender,target,blocks,opts){
        assert.equal(agents.get(sender.id),sender);assert.equal(typeof target,'string');
        assert.equal(opts.signal,signal);deliveries.push({sender:sender.id,target,blocks});
        return 'fixture-message';
      }
    });
    ctx.provide('sessionQuery',{async observeSession(id,opts){
      assert.equal(opts.signal,signal);
      if(opts.projectionMode==='none')return {events:[{seq:1,type:'fixture'}],cursor:1,[Symbol.dispose](){disposeCount++;}};
      return {projections:{values:missing?{}:{subagentCatalog:catalogs.get(id)??[]}},[Symbol.dispose](){disposeCount++;}};
    }});
    ctx.provide('agents',{list:()=>[...agents.values()],get:id=>agents.get(id)});
    ctx.provide('workingDirectory',{ensure:async()=>temp});
    ctx.provide('llm',{
      listProviders:()=>[{id:'fixture'}],listModels:async()=>[{id:'model',name:'Fixture model'}],
      resolveModelInfo:async()=>({reasoning:{efforts:[{id:'high'}],defaultEffort:'high'}}),resolveCallConfig:async x=>x
    });
    const choices={'lead-kind':'只读查看/搜索','lead-model':'fixture/model','lead-effort':'high','advisor-mode':'不使用顾问'};
    ctx.provide('userQuestions',{ask:async request=>({answers:request.questions.map(q=>({id:q.id,selected:[choices[q.id]]}))})});
    ctx.provide('sessions',{flush:async()=>{}});
    ctx.provide('tokenMeter',{measure:()=>({nodes:[]}),contextPressure:()=>({pressureTokens:0,contextWindow:1000000})});
    ctx.provide('goals',{});ctx.provide('schedule',{deliveryLimits:()=>({newSessionIntervalSeconds:60})});
    ctx.provide('web',{searchReady:()=>true,fetchReady:()=>true});
    ctx.provide('subprocess',{spawn:async()=>{},exec:async()=>{}});
    // Stub does not execute any shell operation; admission alone is verified.
    ctx.provide('shell',{});
    ctx.provide('shellEnv',{});
    await ctx.plugin(Registry,{default:'ordinary'});
    const reg=ctx.agentPresets;
    await reg.register({id:'ordinary',plugins:[]});
    for(const config of configs){
      const plugin=config.plugins.find(row=>row.id==='lead-native-compat');
      assert.equal(plugin?.name,'dsh-lead-coordinator-mode/native-compat');
      assert.equal(plugin.config.role,config.id);
      await reg.register({...config,plugins:config.plugins.map(convert)});
    }
    for(const row of await reg.list())assert(!row.broken,row.id+': '+row.broken);
    const mount=async (preset,id,parentSession)=>{
      const agent={id,status:'idle',session:{header:{id,agentPreset:preset,parentSession}},model:{current:()=>({provider:'fixture',model:'model',reasoningEffort:'high'})}};
      const scope=createScope(ctx,agent);scopes.push(scope);agent.ctx=scope.ctx;
      await reg.mount(agent.ctx,preset);agents.set(id,agent);
      await ctx.serial(scopeTarget(agent,agent),'agent/created',{agent});
      return agent;
    };
    const parent=await mount('coordinator-translator','parent');
    const reader=await mount('coordinator-lead-reader','reader',parent.id);
    const lead=await mount('coordinator-lead','lead',parent.id);
    const advisor=await mount('lead-coordinator-advisor','advisor',lead.id);
    const worker=await mount('lead-executor','worker',lead.id);
    const ordinary=await mount('ordinary','ordinary');
    const offered=agent=>ctx.tools.getAll(agent).map(t=>t.name).sort();
    const definition=name=>({name,description:'Blocked fixture',host:'independent',parameters:{type:'object',properties:{}},output:{schema:{type:'string'},render:()=>[]},execute(){throw Error('Unexpected execution');}});
    ctx.tools.register(definition('outside_role_fixture'));
    for(const agent of [parent,reader,lead,advisor]){
      agent.ctx.tools.register(definition('own_outside_role_fixture'));
      const role=agent.session.header.agentPreset;
      assert.deepEqual(offered(agent),[...ROLE_TOOLS[role]].sort(),role);
      for(const name of ['outside_role_fixture','own_outside_role_fixture','run_code']){
        assert.equal(ctx.tools.get(name,agent),undefined);
        assert(ctx.tools.checkGuards({agent,name}));
      }
    }
    for(const [agent,name] of [[parent,'write'],[reader,'lead_execute'],[lead,'own_outside_role_fixture'],[advisor,'run_code']]){
      const denied=await ctx.tools.execute({agent,signal,calls:[{type:'tool-call',id:'denied-'+agent.id,name,arguments:'{}'}]});
      assert.equal(denied.results[0]?.result.isError,true,agent.id+' cannot dispatch '+name);
    }
    assert(offered(worker).includes('write'));
    assert(offered(ordinary).includes('outside_role_fixture'));
    catalogs.set(parent.id,[{id:reader.id,label:'lead-a[只读]'},{id:'archived',label:'lead-c[执行]'}]);
    const fromParent={agent:parent,signal};
    const listed=JSON.parse(await ctx.tools.get('lead_list',parent).execute({},fromParent));
    assert.deepEqual(listed.map(row=>row.id),[reader.id,'archived']);
    missing=true;
    await assert.rejects(()=>listLeadChildren(ctx,parent.id,signal),/projection is unavailable/);
    missing=false;
    assert.equal(disposeCount,2);
    assert.deepEqual(await readLeadEvents(ctx,lead,signal),{events:[{seq:1,type:'fixture'}],throughSeq:1});
    assert.equal(disposeCount,3);
    const choice=JSON.parse(await ctx.tools.get('lead_choose_model',parent).execute({request_summary:'fixture'},fromParent));
    const started=JSON.parse(await ctx.tools.get('lead_start',parent).execute({description:'reader',prompt:'fixture',selection_id:choice.selectionId},fromParent));
    assert.equal(started.label,'lead-d[只读]');
    assert.equal(calls[0].agentPreset,'coordinator-lead-reader');
    assert.deepEqual(calls[0].agentOptions,{provider:'fixture',model:'model',reasoningEffort:'high'});
    await ctx.tools.get('lead_send',parent).execute({lead_id:reader.id,message:'fixture content'},fromParent);
    assert.equal(deliveries[0].sender,parent.id);
    assert.equal(deliveries[0].target,reader.id);
    assert.match(deliveries[0].blocks[0].text,/fixture content/);
    await ctx.tools.get('lead_execute',lead).execute({description:'worker',prompt:'fixture'},{agent:lead,signal});
    assert.equal(calls.at(-1).agentPreset,'lead-executor');
    assert(!Object.hasOwn(calls.at(-1),'agentOptions'),'leave executor route inheritance to the host');
    return {passed:true,host:version,roles:configs.length,nativeToolBoundaries:'passed',syntheticAgentActivation:true,liveGui:'not run'};
  } finally {
    await Promise.all(scopes.map(scope=>scope.dispose()));
    try {await ctx?.fiber.dispose();}finally{hook.deregister();await rm(temp,{recursive:true,force:true});}
  }
}

if (process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {console.log(JSON.stringify(await run({modulesDir:process.argv[2]}),null,2));}
  catch(error){console.error(error);process.exitCode=1;}
}
