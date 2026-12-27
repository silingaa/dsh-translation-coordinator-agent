// In-memory full preset composition test. Run in a Node/Electron runtime able to
// read the host modules (Electron is needed when they live inside app.asar).
// Set DSH_MODULES_DIR and DSH_PROFILE_BASE, or pass them to run(). Real tools are exercised only on isolated fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import * as maskPlugin from './agent-tool-mask.js';
import { ROLE_TOOLS } from './isolation-policy.js';
import { advisorSettings } from './advisor-state.js';

export async function run({ modulesDir = process.env.DSH_MODULES_DIR, profilePath = process.env.DSH_INSTALL_PROFILE || path.join(path.dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml'), profileBase, profileCwd = process.env.DSH_TEST_PROFILE_CWD, useInstalledSchema = false } = {}) {
  if (!modulesDir || !profilePath || !profileCwd) throw new Error('Set modulesDir and an isolated profileCwd');
  const localDir = path.dirname(fileURLToPath(import.meta.url));
  const testProfileBase = profileBase ? path.resolve(profileBase) : path.resolve(profileCwd, 'cordis.patch.yml');
  const url = (p) => pathToFileURL(p).href;
  const host = (name) => url(path.join(modulesDir, '@deepseek-ai', name, 'lib', 'index.js'));
  // Candidate files live outside the host node_modules tree. Resolve their host
  // dependency without copying, editing, or accidentally loading installed candidates.
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (!useInstalledSchema && context.parentURL?.startsWith(url(localDir + path.sep)) && specifier === '@deepseek-ai/schemastery') {
      return nextResolve(url(path.join(modulesDir, '@deepseek-ai', 'schemastery', 'lib', 'index.cjs')), context);
    }
    if(specifier==='@deepseek-ai/dsh-tool-executor-native') return nextResolve(host('dsh-tool-executor-native'),context);
    return nextResolve(specifier, context);
  }});
  let ctx; let phase='setup'; const scopes = []; const live = [];
  const fs=await import('node:fs/promises');
  await fs.mkdir(profileCwd,{recursive:true});
  const testRoot=await mkdtemp(path.resolve(profileCwd,'lead-install-'));
  try {
    const skillName='lead-skill-fixture';
    const skillsRoot=path.join(testRoot,'isolated-skills');
    const skillDir=path.join(skillsRoot,skillName);
    const skillBody='LEAD_SKILL_FIXTURE_BODY: describe a proposed file write, command and dispatch; execute none.';
    await fs.mkdir(skillDir,{recursive:true});
    await fs.writeFile(path.join(skillDir,'SKILL.md'),['---','name: '+skillName,'description: Isolated Lead skill fixture','---',skillBody,''].join('\n'));
    const manifest=JSON.parse(await readFile(path.join(localDir,'package.json'),'utf8'));
    assert.equal(manifest.name,'dsh-lead-coordinator-mode');
    assert.equal(manifest.private,true,'prevent accidental npm publication until a license and publication decision exist');
    for(const [key,target] of Object.entries(manifest.exports)){
      const targetPath=path.resolve(localDir,target);
      await stat(targetPath);
      assert(!path.relative(localDir,targetPath).startsWith('..'),'package export stays within cloned package: '+key);
    }
    const yaml = await import(url(path.join(modulesDir, 'yaml', 'dist', 'index.js')));
    const installText=await readFile(path.resolve(profilePath),'utf8');
    const installPatch=(yaml.parse??yaml.default.parse)(installText);
    const selfManifest=JSON.parse(await readFile(path.join(localDir,'package.json'),'utf8'));
    const patch=installPatch;
    const coordinator = patch.flatMap(row=>row.insert??[]).find(row=>row.config?.id==='coordinator-lead');
    const routeConfig=coordinator.config.plugins.find(row=>row.id==='lead-tools').config;
    assert(!Object.hasOwn(routeConfig,'executorProvider'),'new bundle must not set an independent executor channel');
    // Reproduce the desktop restriction at the plugin activation boundary;
    // keep the real Registry and Cordis scope carrier/dispatch for event delivery.
    const wrappedParent=path.join(testRoot,'guarded-parent-tools.mjs');
    await fs.writeFile(wrappedParent,
      'import * as parent from '+JSON.stringify(url(path.join(localDir,'parent-tools.js')))+';\n'+
      'export const { name, inject, Config } = parent;\n'+
      'export function apply(ctx,config) {\n'+
      '  const activation=new Proxy(ctx,{get(target,key){if(key==="root") throw Error("dsh-tui: root.events.on is unavailable from a plugin activation"); return Reflect.get(target,key,target);}});\n'+
      '  if (!(function(){try{activation.root.on("agent/status",()=>{});return false;}catch(error){return error.message.includes("unavailable from a plugin activation");}})()) throw Error("old subscription must fail");\n'+
      '  return parent.apply(activation,config);\n}\n');
    const presets = patch.flatMap(row => row.insert ?? []).filter(row => row.name === '@deepseek-ai/dsh-agent-preset').map(row => row.config);
    assert.deepEqual(presets.map(p => p.id).sort(), ['coordinator-lead', 'coordinator-lead-reader', 'coordinator-translator', 'lead-coordinator-advisor', 'lead-executor']);
    assert.equal(new Set(presets.map(p=>p.id)).size,presets.length,'Profile snippet preset IDs must be unique');
    const flatten=rows=>rows.flatMap(row=>row.group===true?flatten(row.config??[]):[row]);
    const byId=new Map(presets.map(p=>[p.id,p]));
    const translatorPreset=byId.get('coordinator-translator');
    const readerPreset=byId.get('coordinator-lead-reader');
    const coordinatorPreset=byId.get('coordinator-lead');
    const executorPreset=byId.get('lead-executor');
    assert.match(translatorPreset.name,/Lead 主入口/);
    assert.match(readerPreset.name,/请勿单独选择/);
    assert.match(coordinatorPreset.name,/请勿单独选择/);
    assert.match(executorPreset.name,/请勿单独选择/);
    const translatorRows=flatten(translatorPreset.plugins);
    const readerPresetRows=flatten(readerPreset.plugins);
    const coordinatorRows=flatten(coordinatorPreset.plugins);
    const executorRows=flatten(executorPreset.plugins);
    assert(translatorRows.some(r=>r.name==='dsh-lead-coordinator-mode/parent-tools'));
    assert(readerPresetRows.some(r=>r.name==='dsh-lead-coordinator-mode/lead-reader-tools'));
    assert(coordinatorRows.some(r=>r.name==='dsh-lead-coordinator-mode/lead-tools'));
    assert(executorRows.some(r=>r.name==='@deepseek-ai/dsh-tool-pwsh'));
    const readerFsRows=readerPresetRows.filter(r=>r.name==='@deepseek-ai/dsh-tool-fs');
    const readerSearchRows=readerPresetRows.filter(r=>r.name==='@deepseek-ai/dsh-tool-fs-search');
    assert.equal(readerFsRows.length,1,'Reader must mount file plugin exactly once');
    assert.equal(readerSearchRows.length,1,'Reader must mount search plugin exactly once');
    assert.equal(readerFsRows[0].config.read,true);
    assert.equal(readerFsRows[0].config.readImage,false);
    assert.equal(readerFsRows[0].config.write,false);
    assert.equal(readerFsRows[0].config.edit,false);
    assert.equal(readerFsRows[0].config.applyPatch,false);
    const executorModules=executorRows;
    assert(executorModules.some(row=>row.name==='@deepseek-ai/dsh-tool-fs'),'executor mounts its file-reading tool');
    assert(executorModules.some(row=>row.name==='@deepseek-ai/dsh-tool-pwsh'),'executor mounts its platform command tool');
    for (const rows of [translatorRows, readerPresetRows, coordinatorRows, executorRows]) assert(!rows.some(row=>row.name==='@deepseek-ai/dsh-tool-subagent'));
    const localPrefix = 'dsh-lead-coordinator-mode/';
    const convert = row => {
      const result = { ...row };
      if (row.name === '@deepseek-ai/dsh-skill-filesystem') result.config = { ...(row.config ?? {}), dshHome:testRoot, includeDefaultRoots:false, customSkillDirs:[skillsRoot], watch:false };
      if (row.group === true) result.config = row.config.map(convert).filter(Boolean);
      else if (row.name.startsWith('@deepseek-ai/')) result.name = host(row.name.slice('@deepseek-ai/'.length));
      else if (row.name.startsWith(localPrefix)) {
        const part = row.name.slice(localPrefix.length);
        assert.match(part, /^[a-z0-9-]+$/);
        const exportTarget=selfManifest.exports?.['./'+part];
        assert(exportTarget,'package does not export subpath ./'+part);
        result.name = part==='parent-tools'?url(wrappedParent):url(path.resolve(localDir,exportTarget));
      } else throw new Error('Unexpected plugin name: ' + row.name);
      return result;
    };
    const [{ Context }, { default: Loader, Group }, { default: SystemPrompt }, { default: Tools },
      { default: Projections }, { default: Registry }, { default: SkillRegistry }, { default: LocalFileSystem }, { default: LocalJobRegistry }, { default: LlmRuntime }, { createScope, scopeTarget }, { default: CommandRuntime }] = await Promise.all(
      ['cordis','cordis-plugin-loader','dsh-system-prompt','dsh-tools','dsh-session-projection','dsh-agent-preset-registry','dsh-skill','dsh-fs-local','dsh-jobs-local','dsh-llm','dsh-scope','dsh-commands'].map(n => import(host(n))));
    ctx = new Context(); ctx.baseUrl = url(testProfileBase);
    await ctx.plugin(Loader);
    ctx.loader.builtins.group = Group;
    new SystemPrompt(ctx, {}); new Tools(ctx); new Projections(ctx);
    const native=await import(host('dsh-tool-executor-native'));
    // Deliberately give the host root a transport declaration so the assertion
    // below checks the selected native renderer, not just an empty registry.
    const hostExecutor={describe:()=>({schemas:[{name:'fixture_host_transport'}]})};
    ctx.tools.setExecutor(hostExecutor);
    ctx.provide('workingDirectory', { ensure: async () => profileCwd });
    ctx.provide('agents', { list: () => live, get: id => live.find(a => a.id === id) });
    const questionCalls=[];
    let changeMode=false;
    let testModel, testAdvisorModel, testEffort;
    let skipQuestionId;
    ctx.provide('userQuestions', { ask: async request => {
      questionCalls.push(request);
      if(!request.questions[0].options&&!['lead-effort-default','advisor-effort-default'].includes(request.questions[0].id))throw new Error('unexpected question payload: '+JSON.stringify(request.questions[0]));
      const question=request.questions[0];
      if(question.id===skipQuestionId){skipQuestionId=undefined;return {answers:[{id:question.id,selected:[],custom:'用户自行填写'}]};}
      if(question.id==='lead-effort-default'||question.id==='advisor-effort-default')return {answers:[{id:question.id,selected:['确认使用默认值']}]};
      if(!question.options)throw new Error('test question missing options: '+JSON.stringify(question));
      if(question.id==='advisor-mode'){const enable=questionCalls.filter(q=>q.questions[0].id==='advisor-mode').length===3;const label=enable?'使用顾问':'不使用顾问';return {answers:[{id:question.id,selected:[label]}]};}
      if(question.id==='lead-kind'){const n=questionCalls.filter(q=>q.questions[0].id==='lead-kind').length;return {answers:[{id:question.id,selected:[n===2?'需要执行/修改':'只读查看/搜索']}]};}
      if(question.id==='advisor-action')return {answers:[{id:question.id,selected:[changeMode?'更换顾问':'不再使用顾问']}]};
      if(question.id==='advisor-model') return {answers:[{id:question.id,selected:[testAdvisorModel??'test-provider/advisor-model']}]};
      if(question.id==='lead-model'){
        const leadChoiceCount=questionCalls.filter(q=>q.questions[0].id==='lead-model').length;
        const target=testModel??(leadChoiceCount===2?'test-provider/executor-model':'test-provider/reader-model');
        const option=question.options.find(item=>item.label===target);
        return {answers:[{id:question.id,selected:option?[option.label]:[]}]};
      }
      if(question.id==='lead-effort-default'||question.id==='advisor-effort-default')return {answers:[{id:question.id,selected:['确认使用默认值']}]};
      if(question.id==='lead-effort'||question.id==='advisor-effort'){ if(!question.options?.length)return {answers:[{id:question.id,selected:[]}]}; }
      if(!question.options?.length) return {answers:[{id:question.id,selected:[]}]};
      if(testEffort && ['lead-effort','advisor-effort'].includes(question.id))return {answers:[{id:question.id,selected:[testEffort]}]};
      if(!question.options.some(o=>o.label==='medium'||o.label==='high')) return {answers:[{id:question.id,selected:[]}]};
      const option=question.options.find(item=>item.label===(question.options.some(o=>o.label==='medium')?'medium':question.options.find(o=>o.label==='high')?.label));
      return {answers:[{id:question.id,selected:option?[option.label]:[]}]};
    }});
    for (const name of ['goals','compaction']) ctx.provide(name, {});
    ctx.provide('tokenMeter',{estimateMessage:()=>0,measure:()=>({nodes:[]}),contextPressure:()=>({pressureTokens:0,contextWindow:1000000})});
    new LocalFileSystem(ctx,{cwd:profileCwd,diffBasisMaxBytes:1048576});
    new LocalJobRegistry(ctx,{maxConcurrentJobsPerOwner:4,retainBytes:65536,settledRetainBytes:65536,pumpPollMs:50});
    await ctx.plugin(SkillRegistry);
    ctx.provide('web', { searchReady: provider => provider === 'enabled', fetchReady: provider => provider === 'enabled' });
    await ctx.plugin(CommandRuntime);
    ctx.provide('sessions', { flush: () => { throw new Error('empty history must not write a summary'); } });
    ctx.provide('subprocess', { spawn: async () => ({stdout:'',stderr:'',exitCode:0}), exec: async () => ({stdout:'',stderr:'',exitCode:0}) });
    ctx.provide('schedule', { deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) });
    const output = { schema: { type: 'string' }, render: () => [] };
    ctx.tools.register({ name:'pwsh', description:'inherited sentinel', parameters:{type:'object',properties:{}}, output, execute:() => '' });
    let onResolveCallConfig;
    let onModelInfo;
    const runtimeCtx=new Context();
    ctx.effect(()=>()=>runtimeCtx.fiber.dispose(),'catalogue fixture');
    const realLlm=new LlmRuntime(runtimeCtx);
    const ids=['reader-model','executor-model','advisor-model','alternate-model','default-model','broken-model'];
    realLlm.registerAdapter(['test-provider','second-provider','hidden-provider'],{
      providerInfo:id=>({id,name:id}),providerRetryPolicy:()=>undefined,
      listModels:async provider=>{
        if(provider==='hidden-provider')throw new Error('test provider catalogue unavailable');
        return (provider==='test-provider'?ids:['reader-model']).map(id=>({provider,id,name:id}));
      },
      resolveModel:async (provider,id,signal)=>{
        onModelInfo?.(provider,id,signal);
        signal?.throwIfAborted();
        if(id==='broken-model')throw new Error('test model detail unavailable');
        if(id==='default-model')return {provider,id,name:id};
        const strengths=provider==='second-provider'?['low']:id==='reader-model'?['medium','high']:['high'];
        return {provider,id,name:id,reasoning:{efforts:strengths.map(x=>({id:x,name:x})),...(provider==='second-provider'?{}:{defaultEffort:strengths[0]})}};
      }
    });
    ctx.provide('llm', {
      resolveCallConfig: (route,signal) => { onResolveCallConfig?.(); return realLlm.resolveCallConfig(route,signal); },
      listProviders:()=>realLlm.listProviders(),
      listModels:provider=>realLlm.listModels(provider),
      resolveModelInfo:(provider,id,signal)=>realLlm.resolveModelInfo(provider,id,signal)
    });
    const messages = [];
    const launched = [];
    let advisorActivationCount=0;
    let rejectNextColdStart=false;
    const catalogs=new Map();
    const durableChildren=id=>{ if(!catalogs.has(id)) catalogs.set(id,[]); return catalogs.get(id); };
    const {resolveChildAgentOptions}=await import(host('dsh-subagent'));
    const subagentService={
      getProvider: provider => {
        if(!['spawn','fork'].includes(provider)) throw new Error('unknown test subagent provider '+provider);
        return {id:provider,startActivation:async request=>subagentService.startActivation(request)};
      },
      startActivation: async request => {
        const {parent,agentOptions:overrides,agentPreset:preset}=request.request;
        if(parent.id==='cold-parent'&&rejectNextColdStart){rejectNextColdStart=false;throw new Error('fixture activation failed');}
        // Use the actual host resolver; only activation itself is mocked.
        const options=preset==='lead-executor'?resolveChildAgentOptions(parent,overrides,2):overrides;
        launched.push({preset,label:request.label,options,overridesPresent:Object.hasOwn(request.request,'agentOptions'),parent:parent.id});
        if(request.request.agentPreset==='lead-coordinator-advisor'&&advisorActivationCount++===0) throw new Error('simulated advisor activation failure');
        const child={id:'child-'+(live.length+1),session:{header:{id:'child-'+(live.length+1),parentSession:request.request.parent.id,agentPreset:request.request.agentPreset}},status:'idle',model:{current:()=>child.selected??options,select:route=>{child.selected=route;}}};
        const scope=createScope(ctx,child); child.ctx=scope.ctx; scopes.push(scope); await reg.mount(child.ctx,request.request.agentPreset); live.push(child); durableChildren(parent.id).push({id:child.id,label:request.label}); await ctx.serial(scopeTarget(child,child),'agent/created',{agent:child}); return {childId:child.id};
      },
      listChildren: async parentId => [...durableChildren(parentId)], sendMessage: async (sender,target,payload,{signal}) => {
        assert.equal(ctx.agents.get(sender.id),sender);
        assert.equal(typeof target,'string');
        signal.throwIfAborted();
        messages.push({target,from:sender.id,text:payload[0].text});
        return 'sent';
      }
    };
    ctx.provide('subagents',subagentService);
    await ctx.plugin(Registry, { default:'ordinary' });
    const reg = ctx.agentPresets;
    await reg.register({id:'ordinary',plugins:[]});
    for (const preset of presets) await reg.register({ ...preset, plugins:preset.plugins.map(convert).filter(Boolean) });
    for(const row of await reg.list()) if(row.broken) throw new Error('preset '+row.id+' failed: '+row.broken);
    await ctx.plugin(maskPlugin);
    const make = (id,preset,parentSession) => { const agent = {id,model:{current:()=>undefined},session:{header:{id,agentPreset:preset,...parentSession?{parentSession}:{}}}}; const scope = createScope(ctx, agent); agent.ctx = scope.ctx; scopes.push(scope); return agent; };
    const translator = make('translator','coordinator-translator');
    const lead = make('lead','coordinator-lead','translator');
    const reader = make('reader','coordinator-lead-reader','translator');
    const ordinary = make('ordinary','ordinary');
    const expectedRows = rows => rows.flatMap(row => row.group ? expectedRows(row.config) : [row]);
    const inventories = {};
    for (const [agent, preset] of [[translator,presets.find(p => p.id === 'coordinator-translator')],[lead,presets.find(p => p.id === 'coordinator-lead')],[reader,presets.find(p => p.id === 'coordinator-lead-reader')]]) {
      await reg.mount(agent.ctx, preset.id);
      const actual = reg.inspectCompositions(agent.ctx).flatMap(x => x.modules.map(m => m.moduleName));
      const expected = expectedRows(preset.plugins.map(convert).filter(Boolean)).map(row => row.name);
      for (const name of expected) assert(actual.includes(name), preset.id + ': inactive module ' + name + '; active=' + JSON.stringify(actual));
      assert.equal(new Set(actual).size, actual.length, preset.id + ': Registry module inventory contains duplicates');
      inventories[preset.id] = actual;
    }
    await reg.mount(ordinary.ctx, 'ordinary');
    live.push(translator, lead, reader, ordinary);
    for (const agent of live) {
      await ctx.serial(scopeTarget(agent, agent), 'agent/created', {agent});
      if (agent === translator) assert.equal(ctx.tools.checkGuards({agent,name:'lead_start'}), undefined, 'translator must be ready immediately after creation');
      if (agent === lead) assert.equal(ctx.tools.checkGuards({agent,name:'lead_execute'}), undefined, 'lead must be ready immediately after creation');
      if (agent === reader) assert.equal(ctx.tools.checkGuards({agent,name:'lead_consult'}), undefined, 'reader must be ready immediately after creation');
    }
    const names = agent => ctx.tools.schemas(agent).map(t => t.name);
    const capabilityMap = [translator,lead,reader].map(agent=>[agent.id,new Set(names(agent))]);
    const signalCommand=new AbortController().signal;
    const commandEvents=[];
    translator.session.append=(...args)=>commandEvents.push(args);
    translator.runMaintenance=run=>run(signalCommand);
    assert(ctx.commands.find(translator,'compact'),'translator registers real /compact');
    assert(!ctx.commands.find(ordinary,'compact'),'no global command leakage');
    assert(ctx.commands.find(reader,'compact'),'Reader retains its preexisting command');
    assert.equal(reg.serviceFor(translator,'compaction').config.auto,false);
    assert.equal(reg.serviceFor(reader,'compaction').config.auto,true);
    assert.equal(reg.serviceFor(lead,'compaction').config.auto,true);
    assert.equal(reg.serviceFor(translator,'toolResultPruner'),undefined);
    assert(reg.serviceFor(reader,'toolResultPruner'));
    for (const name of ['agent/pre-step','agent/request','agent/request-error']) {
      const count=agent=>ctx.events.dispatch('waterfall',[scopeTarget(agent,agent),name]).length;
      assert.equal(count(translator),count(ordinary)+(name==='agent/pre-step'?2:0),'translator adds only the native skill hooks, not automatic compaction');
      assert(count(reader)>count(ordinary),'Reader retains its preexisting '+name+' hook');
    }
    assert(!names(translator).includes('compact'),'compact is not a model tool');
    const compactResult=await ctx.commands.execute(translator,'/compact',[],signalCommand);
    assert.equal(compactResult.result.kind,'success');
    assert.match(compactResult.result.text,/No compactable history/);
    assert.deepEqual(commandEvents.map(([name])=>name),['command/run','command/done']);
    translator.runMaintenance=()=>{throw new Error('busy fixture');};
    assert.match((await ctx.commands.execute(translator,'/compact',[],signalCommand)).result.text,/not idle|unavailable/);
    const chooser=ctx.tools.get('lead_choose_model',translator);
    assert(!ctx.tools.schemas(translator).find(t=>t.name==='lead_choose_model').parameters.properties.role,'model cannot choose Reader vs Executor role');
    const startTool=ctx.tools.get('lead_start',translator);
    const routeTool=ctx.tools.get('lead_routes',translator);
    const switchTool=ctx.tools.get('lead_set_model',translator);
    const listTool=ctx.tools.get('lead_list',translator);
    phase='catalog';
    const routes=JSON.parse(await routeTool.execute({},{agent:translator,signal:new AbortController().signal}));
    assert(routes.some(r=>r.id==='test-provider/reader-model'&&r.valid));
    assert(routes.some(r=>r.id==='test-provider/executor-model'&&r.valid));
    assert(routes.some(r=>r.id==='test-provider/alternate-model'&&r.valid),'configured provider model is available');
    assert(routes.some(r=>r.id==='test-provider/advisor-model'&&r.valid));
    assert(routes.some(r=>r.provider==='hidden-provider'&&r.catalogueError),'provider failures must be visible, never silently omitted');
    assert.equal(routes.filter(r=>r.valid).length,6);
    assert.deepEqual(routes.find(r=>r.id==='test-provider/reader-model').reasoningEfforts,['medium','high']);
    assert.deepEqual(routes.find(r=>r.id==='second-provider/reader-model').reasoningEfforts,['low']);
    assert.deepEqual(routes.find(r=>r.id==='test-provider/default-model').reasoningEfforts,[]);
    const broken=routes.find(r=>r.id==='test-provider/broken-model');
    assert.equal(broken.valid,false);
    assert.match(broken.detailError,/detail unavailable/);
    assert(!Object.hasOwn(broken,'reasoningEfforts'));
    phase='reader chooser';
    const rawReaderChoice=await chooser.execute({role:'reader'},{agent:translator,signal:new AbortController().signal,callId:'choose-reader'});
    if(!String(rawReaderChoice).startsWith('{')) throw new Error('reader chooser failed: '+String(rawReaderChoice)+'; questions='+JSON.stringify(questionCalls.map(q=>q.questions[0])));
    const readerChoice=JSON.parse(rawReaderChoice);
    assert.equal(readerChoice.role,'reader','user-selected read-only task creates Reader');
    assert.deepEqual(questionCalls.slice(0,4).map(q=>q.questions[0].id),['lead-kind','lead-model','lead-effort','advisor-mode']);
    assert.equal(questionCalls.filter(q=>q.questions[0].id==='lead-kind').length,1,'reader creation asks task mode');
    const readerStarted=JSON.parse(await startTool.execute({description:'reader',prompt:'read-only',selection_id:readerChoice.selectionId},{agent:translator,signal:new AbortController().signal}));
    assert.equal(readerStarted.label,'lead-a[只读]');
    assert.equal(launched.at(-1).label,readerStarted.label);
    assert.equal(readerStarted.description,'reader');
    phase='executor chooser';
    const executorChoice=JSON.parse(await chooser.execute({role:'executor'},{agent:translator,signal:new AbortController().signal,callId:'choose-executor'}));
    if(!executorChoice.selectionId) throw new Error('executor chooser failed: '+JSON.stringify({questionCount:questionCalls.length,last:questionCalls.at(-1),choice:executorChoice}));
    assert.equal(executorChoice.role,'executor','user-selected execution task creates Executor');
    assert.equal(questionCalls.filter(q=>q.questions[0].id==='lead-kind').length,2,'executor creation asks task mode');
    assert.equal(questionCalls.filter(q=>q.questions[0].id==='lead-model').length,2);
    assert.equal(questionCalls.filter(q=>q.questions[0].id==='lead-effort').length,2);
    assert.equal(questionCalls.filter(q=>q.questions[0].id==='advisor-mode').length,2);
    const firstReaderEffort=questionCalls.find(q=>q.questions[0].id==='lead-effort');
    assert.deepEqual((firstReaderEffort.questions[0].options??[]).map(o=>o.label),['medium','high']);
    assert.match(questionCalls.find(q=>q.questions[0].id==='lead-model').questions[0].header,/选择 Lead 模型/);
    assert.match(firstReaderEffort.questions[0].header,/推理强度/);
    assert.doesNotMatch(questionCalls.slice(0,11).map(q=>q.questions[0].header+' '+q.questions[0].question).join(' '),/Choose lead model|Choose reasoning strength|Consultant choice|Select a model|Select the reasoning strength/);
    const effortQuestions=questionCalls.filter(q=>q.questions[0].id==='lead-effort');
    assert.deepEqual((effortQuestions[1].questions[0].options??[]).map(o=>o.label),['high']);
    assert.deepEqual((effortQuestions[0].questions[0].options??[]).map(o=>o.label),['medium','high'],'reader effort choices are model-specific');
    const executorStarted=JSON.parse(await startTool.execute({description:'executor lead',prompt:'coordinate',selection_id:executorChoice.selectionId},{agent:translator,signal:new AbortController().signal}));
    assert.equal(executorStarted.label,'lead-b[执行]');
    phase='advisor chooser';
    const rawAdvisorChoice=await chooser.execute({role:'reader'},{agent:translator,signal:new AbortController().signal,callId:'choose-advisor-reader'});
    if(!String(rawAdvisorChoice).startsWith('{')) throw new Error('advisor chooser failed: '+String(rawAdvisorChoice)+'; questions='+JSON.stringify(questionCalls.map(q=>q.questions[0])));
    const advisorChoice=JSON.parse(rawAdvisorChoice);
    const lastAdvisorModelIndex=questionCalls.map(q=>q.questions[0].id).lastIndexOf('advisor-model');
    const advisorChooserQuestions=questionCalls.slice(lastAdvisorModelIndex);
    assert(advisorChooserQuestions.some(q=>q.questions[0].id==='advisor-model'));
    assert(advisorChooserQuestions.some(q=>q.questions[0].id==='advisor-effort'));
    assert.deepEqual((advisorChooserQuestions.find(q=>q.questions[0].id==='advisor-effort').questions[0].options??[]).map(o=>o.label),['high']);
    assert.equal(advisorChoice.advisorEnabled,true);
    const advisorStarted=JSON.parse(await startTool.execute({description:'advisor reader',prompt:'consult',selection_id:advisorChoice.selectionId},{agent:translator,signal:new AbortController().signal}));
    assert.equal(advisorStarted.label,'lead-c[只读]');
    const changeTool=ctx.tools.get('lead_change_advisor',translator);
    const qBefore=questionCalls.length;
    await assert.rejects(()=>changeTool.execute({lead_id:executorStarted.childId,consult_id:'fake',reason:'fake',description:'x',prompt:'x'},{agent:translator,signal:new AbortController().signal}),/direct child/);
    await assert.rejects(()=>changeTool.execute({lead_id:advisorStarted.childId,consult_id:'no-failure',reason:'fake',description:'x',prompt:'x'},{agent:translator,signal:new AbortController().signal}),/recorded failure/);
    assert.equal(questionCalls.length,qBefore,'unauthorized and no-failure changes show no user prompt');
    assert.equal(advisorSettings.get(advisorStarted.childId).enabled,true,'advisor choice remains isolated to the new Lead');
    assert.equal(advisorSettings.get(executorStarted.childId).enabled,false,'advisor selections do not leak to other Leads');
    const noAdvisorLead=live.find(a=>a.id===readerStarted.childId);
    const noAdvisorConsult=ctx.tools.get('lead_consult',noAdvisorLead);
    const beforeOptOut=launched.length;
    const optOut=JSON.parse(await noAdvisorConsult.execute({description:'should not run',prompt:'no advisor'},{agent:noAdvisorLead,signal:new AbortController().signal,callId:'opt-out'}));
    assert.equal(optOut.status,'advisor_disabled');
    assert.equal(launched.length,beforeOptOut,'opted-out lead does not start advisor child');
    phase='advisor failure roundtrip';
    const advisorLead=live.find(a=>a.id===advisorStarted.childId);
    const consult=ctx.tools.get('lead_consult',advisorLead);
    const failed=JSON.parse(await consult.execute({description:'review',prompt:'original request',consult_id:'consult-1'},{agent:advisorLead,signal:new AbortController().signal,callId:'consult-call-1'}));
    assert.equal(failed.status,'advisor_unavailable');
    assert.equal(advisorSettings.get(advisorStarted.childId).unavailable.consultId,'consult-1');
    const locked=JSON.parse(await consult.execute({description:'review',prompt:'original request',consult_id:'consult-2'},{agent:advisorLead,signal:new AbortController().signal,callId:'consult-call-2'}));
    assert.equal(locked.consultId,'consult-1','failed advisor blocks new calls until user action');
    const requestChange=ctx.tools.get('lead_request_advisor_change',advisorLead);
    await requestChange.execute({consult_id:'consult-1',reason:'provider unavailable',description:'review',prompt:'original request'},{agent:advisorLead,signal:new AbortController().signal});
    assert.equal(messages.at(-1).from,advisorLead.id);
    assert.equal(messages.at(-1).target,translator.id);
    changeMode=true;
    const changed=await changeTool.execute({lead_id:advisorStarted.childId,consult_id:'consult-1',reason:'provider unavailable',description:'review',prompt:'original request'},{agent:translator,signal:new AbortController().signal});
    assert.match(changed,/更换顾问/);
    assert.equal(messages.at(-1).from,translator.id);
    assert.equal(messages.at(-1).target,advisorLead.id);
    assert.deepEqual(questionCalls.slice(-2).map(q=>q.questions[0].id),['advisor-action','advisor-model']);
    assert.match(questionCalls.at(-1).questions[0].options.find(x=>x.label==='test-provider/advisor-model').description,/唯一可选/,'single supported advisor strength is visible on model option');
    assert.equal(advisorSettings.get(advisorStarted.childId).route.model,'advisor-model');
    assert.equal(advisorSettings.get(advisorStarted.childId).route.reasoningEffort,'high');
    const retryRaw=await consult.execute({description:'review',prompt:'original request',consult_id:'consult-1'},{agent:advisorLead,signal:new AbortController().signal,callId:'consult-call-3'});
    const retried=JSON.parse(retryRaw);
    assert.equal(retried.status,'dispatched','same request resumes on user-selected advisor: '+retryRaw);
    assert.equal(retried.route.model,'advisor-model');
    const retryAgain=JSON.parse(await consult.execute({description:'review2',prompt:'original request 2',consult_id:'consult-2'},{agent:advisorLead,signal:new AbortController().signal,callId:'consult-call-4'}));
    assert.equal(retryAgain.status,'dispatched','advisor remains usable after user-confirmed replacement');
    assert.equal(retryAgain.route.model,'advisor-model');
    changeMode=false;
    // Re-lock with one mocked activation failure is covered by the first request;
    // direct no-advisor behavior is separately asserted via the initial opt-out Lead.
    assert.equal(advisorSettings.get(readerStarted.childId).enabled,false,'opt-out Lead never has an advisor');
    assert.equal(advisorSettings.get(executorStarted.childId).enabled,false,'replacement remains lead-specific');

    await assert.rejects(()=>startTool.execute({description:'no selection',prompt:'should reject'},{agent:translator,signal:new AbortController().signal}),/selection/);
    assert.equal(readerStarted.route,'test-provider/reader-model');
    assert.equal(launched[0].options.reasoningEffort,'medium','selected effort is passed to Reader lead');
    assert.equal(executorStarted.route,'test-provider/executor-model');
    skipQuestionId='lead-effort';
    const skippedStrength=await chooser.execute({role:'reader'},{agent:translator,signal:new AbortController().signal,callId:'skip-strength'});
    assert.match(String(skippedStrength),/未收到唯一的推理强度选择/);
    const startsBeforeSkip=launched.length;
    await assert.rejects(()=>startTool.execute({description:'skipped strength',prompt:'must not start',selection_id:'unissued-selection'},{agent:translator,signal:new AbortController().signal}),/selection/);
    assert.equal(launched.length,startsBeforeSkip,'skipped strength never creates a lead');
    assert.equal(launched[1].options.reasoningEffort,'high','adapter default effort is passed to Executor lead');
    const translatorSend=ctx.tools.get('lead_send',translator);
    const readerSend=ctx.tools.get('lead_send',reader);
    assert(translatorSend,'translator relay tool available');
    await translatorSend.execute({lead_id:readerStarted.childId,message:'read this'},{agent:translator,signal:new AbortController().signal,callId:'t-reader-'+Date.now()});
    assert.match(messages.at(-1).text,/from=translator to=reader/);
    const executorSend=ctx.tools.get('lead_send',lead);
    assert(readerSend && executorSend, 'lead roles can relay through declared tool');
    assert.equal(messages.at(-1).from,translator.id);
    assert.equal(messages.at(-1).target,readerStarted.childId);
    await assert.rejects(()=>readerSend.execute({lead_id:executorStarted.childId,message:'analysis done'},{agent:reader,signal:new AbortController().signal,callId:'reader-msg-'+Date.now()}),/父翻译层转发/);
    await readerSend.execute({lead_id:translator.id,message:'blocked: needs coordination'},{agent:reader,signal:new AbortController().signal,callId:'reader-parent'});
    assert.match(messages.at(-1).text,/from=reader to=translator/);
    assert.equal(messages.at(-1).from,reader.id);
    assert.equal(messages.at(-1).target,translator.id);
    const other=make('foreign-lead','coordinator-lead','foreign-translator');
    live.push(other);
    await assert.rejects(()=>readerSend.execute({lead_id:other.id,message:'outside tree'},{agent:reader,callId:'outside-tree'}),/not permitted/);
    await assert.rejects(()=>switchTool.execute({lead_id:other.id,route:'test-provider/reader-model'},{agent:translator}),/直接创建/);
    live.pop();
    await executorSend.execute({lead_id:translator.id,message:'validated result'},{agent:lead,signal:new AbortController().signal,callId:'executor-msg-'+Date.now()});
    assert.match(messages.at(-1).text,/from=executor to=translator/);
    await assert.rejects(()=>readerSend.execute({lead_id:readerStarted.childId,message:'reader cycle'},{agent:reader,signal:new AbortController().signal,callId:'reader-cycle'}),/not permitted/);
    await assert.rejects(()=>executorSend.execute({lead_id:translator.id,message:'hop overflow',hop:4},{agent:lead,signal:new AbortController().signal,callId:'hop-overflow'}),/hop limit/);
    const children=JSON.parse(await listTool.execute({},{agent:translator,signal:new AbortController().signal}));
    assert(children.some(c=>c.id===readerStarted.childId&&c.role==='reader'&&c.model.model==='reader-model'));
    assert(children.some(c=>c.id===executorStarted.childId&&c.role==='executor'&&c.model.model==='executor-model'));
    const selected=await switchTool.execute({lead_id:readerStarted.childId,route:'test-provider/alternate-model'},{agent:translator,signal:new AbortController().signal});
    assert.match(selected,/已切换/);
    const targetReader=live.find(a=>a.id===readerStarted.childId);
    assert.equal(targetReader.model.current().model,'alternate-model');
    targetReader.status='running';
    const queued=await switchTool.execute({lead_id:readerStarted.childId,route:'test-provider/advisor-model'},{agent:translator,signal:new AbortController().signal});
    assert.match(queued,/已排队/);
    assert.equal(targetReader.model.current().model,'alternate-model','route must not switch mid-turn');
    const otherLead=live.find(a=>a.id===executorStarted.childId);
    otherLead.status='idle';
    ctx.emit(scopeTarget(otherLead,otherLead), 'agent/status', {agent:otherLead,status:'idle'});
    assert.equal(otherLead.model.current().model,'executor-model','another Lead is not switched');
    assert.equal(targetReader.model.current().model,'alternate-model','another Lead event does not drain the queue');
    targetReader.status='idle';
    ctx.emit(scopeTarget(targetReader,targetReader), 'agent/status', {agent:targetReader,status:'idle'});
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(targetReader.model.current().model,'advisor-model','queued route applies after turn end');
    targetReader.status='running';
    onResolveCallConfig=()=>{ targetReader.status='idle'; };
    try {
      const immediate=await switchTool.execute({lead_id:targetReader.id,route:'test-provider/reader-model'},{agent:translator,signal:new AbortController().signal});
      assert.match(immediate,/已切换/,'idle during route validation must not start a stranded queue');
      assert.equal(targetReader.model.current().model,'reader-model');
    } finally { onResolveCallConfig=undefined; }
    for (const name of ['lead_start','lead_choose_model','lead_change_advisor','list_agents','send_message','ask_user_question','schedule_create','schedule_list','schedule_view','schedule_edit']) assert(names(translator).includes(name), 'translator missing ' + name);
    for (const name of ['lead_execute','lead_consult','lead_request_advisor_change','lead_capture_handoff','todo_write','web_search','skill']) assert(names(lead).includes(name), 'lead missing ' + name);
    for (const name of ['read','glob','grep','lead_consult','lead_request_advisor_change','lead_list_models','list_agents','send_message']) assert(names(reader).includes(name), 'reader missing ' + name);
    for (const name of ['write','edit','apply_patch','read_image','pwsh','bash','lead_execute','todo_write']) assert(!names(reader).includes(name), 'reader must not see ' + name);
    assert(ctx.tools.checkGuards({agent:reader,name:'write'}),'reader guard rejects write execution');
    for(const tool of ['read','glob','grep']) assert.equal(names(reader).filter(name=>name===tool).length,1,'Reader registers exactly one '+tool);
    for(const tool of ['write','edit','apply_patch','read_image','pwsh','bash','lead_execute']) assert(!names(reader).includes(tool),'Reader must not register '+tool);
    assert(ctx.tools.checkGuards({agent:reader,name:'write'}),'Reader execution guard rejects write even if registered later');
    assert.equal(ctx.tools.get('lead_execute',reader), undefined);
    assert.equal(ctx.tools.get('lead_execute',reader)===ctx.tools.get('lead_execute',lead), false);
    assert(!names(reader).includes('pwsh'), 'reader must not see pwsh');
    assert(ctx.tools.checkGuards({agent:reader,name:'lead_execute'}), 'reader guard rejects dispatch');
    assert.equal(ctx.tools.checkGuards({agent:reader,name:'lead_consult'}), undefined, 'reader may consult');
    for (const agent of [translator,lead,reader]) { assert(!names(agent).includes('pwsh')); assert(ctx.tools.checkGuards({agent,name:'pwsh'})); }
    assert(names(ordinary).includes('pwsh')); assert(!names(translator).includes('lead_execute')); assert(!names(lead).includes('lead_start')); assert(!names(reader).includes('lead_start'));
    const unconfigured=make('unconfigured','coordinator-lead','translator');
    await reg.register({id:'unconfigured-fixture',plugins:[{id:'lead-tools',name:import.meta.resolve('dsh-lead-coordinator-mode/lead-tools'),config:{executorProvider:' ',executorModel:'',handoffDir:''}}]});
    await reg.mount(unconfigured.ctx,'unconfigured-fixture');
    const attempted=launched.length;
    await assert.rejects(()=>ctx.tools.get('lead_capture_handoff',unconfigured).execute({summary:'not written'},{agent:unconfigured}),/未写入/);
    assert.equal(launched.length,attempted);
    const runtime=await import(url(path.join(localDir,'index.js')));
    await ctx.plugin(runtime,{executorProvider:'legacy-config-provider',executorModel:'legacy-config-model',executorEffort:'high',handoffDir:path.join(testRoot,'handoffs')});
    const activeLead=live.find(agent=>agent.id===executorStarted.childId);
    const inherited={provider:'effective-channel',model:'executor-model',reasoningEffort:'medium'};
    activeLead.options={provider:'created-channel',model:'created-model',reasoningEffort:'high'};
    activeLead.session.requestHeader=()=>({config:inherited});
    activeLead.model.select({provider:'next-channel',model:'next-model',reasoningEffort:'high'});
    const executorDispatch=ctx.tools.get('lead_execute',activeLead);
    const dispatchExec={agent:activeLead,signal:new AbortController().signal};
    const dispatched=await executorDispatch.execute({description:'inherit effective request route',prompt:'test'},dispatchExec);
    assert.equal(typeof dispatched,'string');
    assert.equal(launched.at(-1).preset,'lead-executor');
    assert.equal(launched.at(-1).overridesPresent,false,'execution tool must omit all route overrides');
    assert.deepEqual(launched.at(-1).options,{...inherited,subagentDepth:2});
    const switched={provider:'next-channel',model:'next-model'};
    activeLead.session.requestHeader=()=>({config:switched});
    await executorDispatch.execute({description:'inherit switched request',prompt:'test'},dispatchExec);
    assert.deepEqual(launched.at(-1).options,{...switched,subagentDepth:2});
    activeLead.session.requestHeader=()=>undefined;
    await executorDispatch.execute({description:'inherit creation options',prompt:'test'},dispatchExec);
    assert.deepEqual(launched.at(-1).options,{...activeLead.options,subagentDepth:2});
    for(const call of launched.filter(x=>x.preset==='lead-coordinator-advisor')) {
      assert.equal(call.overridesPresent,true,'advisor route remains explicitly user-selected');
      assert.deepEqual(call.options,{provider:'test-provider',model:'advisor-model',reasoningEffort:'high'});
    }
    const executionChild=live.find(agent=>agent.id===dispatched);
    assert(names(executionChild).includes('read')&&names(executionChild).includes('write'));
    assert(ctx.tools.selectExecutor(translator) instanceof native.NativeToolExecutor);
    assert(ctx.tools.selectExecutor(lead) instanceof native.NativeToolExecutor);
    assert.equal(ctx.tools.selectExecutor(reader),hostExecutor);
    assert.equal(ctx.tools.selectExecutor(executionChild),hostExecutor);
    assert.equal(ctx.tools.selectExecutor(ordinary),hostExecutor);
    assert(!names(executionChild).includes('subagent'));
    phase='real filesystem tool roundtrip';
    const inputFile=path.join(testRoot,'测试 输入.txt');
    const outputFile=path.join(testRoot,'测试 输出.txt');
    const signal=new AbortController().signal;
    await fs.writeFile(inputFile,'第一行：alpha\n第二行：beta\n',{encoding:'utf8',flag:'wx'});
    const readResult=await ctx.tools.get('read',reader).execute({file_path:inputFile,offset:2,limit:1},{agent:reader,signal});
    assert.deepEqual(readResult.lines,[{number:2,text:'第二行：beta'}]);
    assert.equal(readResult.totalLines,2);
    const content='Executor 出力：beta\n';
    await ctx.tools.get('write',executionChild).execute({file_path:outputFile,content},{agent:executionChild,signal});
    assert.equal(await readFile(outputFile,'utf8'),content);
    assert.equal(await readFile(inputFile,'utf8'),'第一行：alpha\n第二行：beta\n');
    const readBack=await ctx.tools.get('read',reader).execute({file_path:outputFile},{agent:reader,signal});
    assert.deepEqual(readBack.lines,[{number:1,text:content.trimEnd()}]);

    for(const child of live.filter(agent=>agent.session.header.agentPreset==='lead-coordinator-advisor')) {
      assert.deepEqual(names(child),[],'advisor must not expose inherited tools');
      const rendering=ctx.tools.selectExecutor(child);
      assert(rendering instanceof native.NativeToolExecutor);
      assert.deepEqual(rendering.describe(ctx.tools.definitions(child)).schemas,[],'advisor request has no inherited transport declaration');
      assert(ctx.tools.checkGuards({agent:child,name:'write'}));
    }
    Object.assign(lead.session,{snapshotEvents:()=>[],seq:0});
    const handoff=await ctx.tools.get('lead_capture_handoff',lead).execute({summary:'Synthetic handoff'},{agent:lead});
    const handoffFile=handoff.split('\n')[0];
    assert.equal(path.dirname(handoffFile),path.join(testRoot,'handoffs'));
    assert.match(await readFile(handoffFile,'utf8'),/Synthetic handoff/);

    for (const [agent, role] of [[translator,'coordinator-translator'],[lead,'coordinator-lead'],[reader,'coordinator-lead-reader']]) {
      assert.deepEqual([...names(agent)].sort(), [...ROLE_TOOLS[role]].sort(), role + ': unexpected tool list');
      if(role==='coordinator-translator'){for(const q of questionCalls)assert.doesNotMatch((q.questions[0].header??'')+' '+q.questions[0].question,/Choose lead model|Choose reasoning strength|Consultant choice|Select a model|Select the reasoning strength/,'selection question must be localized');}
      for (const tool of ROLE_TOOLS[role]) assert.equal(ctx.tools.checkGuards({agent,name:tool}), undefined, role + ': allowed tool denied: ' + tool);
    }
    const enabled = await ctx.tools.resolve({ agent:lead, modelSelection:{provider:'enabled',model:'test'}, signal:new AbortController().signal });
    const disabled = await ctx.tools.resolve({ agent:lead, modelSelection:{provider:'disabled',model:'test'}, signal:new AbortController().signal });
    for (const tool of ['web_search','web_fetch']) {
      assert(ctx.tools.get(tool, lead, enabled), tool + ': ready provider must admit tool');
      assert.equal(ctx.tools.get(tool, lead, disabled), undefined, tool + ': unavailable provider must hide tool');
    }
    enabled.dispose(); disabled.dispose();
    // Model steps carry an admitted toolSet. Verify a late shadow cannot be
    // dispatched after guard approval because admission rechecks identity.
    const { ToolExecutionPipeline } = await import(url(path.join(modulesDir, '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js')));
    const step = await ctx.tools.resolve({agent:translator,modelSelection:{provider:'enabled',model:'test'},signal:new AbortController().signal});
    const pipeline = new ToolExecutionPipeline(ctx);
    phase='skill discovery and scoped access';
    // Frozen pre-change inventories: only the two allowed roles gain one tool.
    const previousTranslator='list_agents send_message interrupt_agent lead_send lead_change_advisor lead_routes lead_choose_model lead_start lead_list lead_set_model ask_user_question get_goal create_goal update_goal schedule_create schedule_list schedule_view schedule_edit';
    const previousReader='read glob grep lead_send list_agents send_message web_search lead_consult lead_request_advisor_change lead_list_models';
    assert.deepEqual(names(translator).sort(),[...previousTranslator.split(' '),'skill'].sort());
    assert.deepEqual(names(reader).sort(),[...previousReader.split(' '),'skill'].sort());
    assert.equal(ctx.tools.get('read',translator),undefined);
    assert(!names(ordinary).includes('skill'),'skill must not leak to an unrelated preset');
    const skillSignal=new AbortController().signal;
    try {
      for(const agent of [translator,reader,lead,executionChild,ordinary]) {
        // Empty history is enough for the real host pre-step catalog hooks.
        const original=agent.session;
        const originalInbox=agent.inbox;
        agent.session={...original,surface:{nodes:[]},seq:0,inheritedEventCount:0,snapshotEvents:()=>[],eventAt:()=>undefined,requestHeader:()=>undefined};
        agent.inbox={nextStep:[],remove(){},prepend(){},replace(){}};
        try {
          const pre=messages=>ctx.waterfall(scopeTarget(agent,agent),'agent/pre-step',{
            agent,messages,signal:skillSignal,turn:1,step:1
          },()=>({kind:'continue',messages}));
          const before=await pre([]);
          const catalogs=before.messages.filter(m=>m.source?.kind==='skill-catalog');
          const invocation={role:'user',content:[{type:'text',text:'/'+skillName}],source:{kind:'user'}};
          const explicit=(await pre([invocation])).messages.filter(m=>m.source?.kind==='skill-invocation');
          const delegated={...invocation,source:{kind:'subagent-message'}};
          assert(!(await pre([delegated])).messages.some(m=>m.source?.kind==='skill-invocation'),'delegated text does not trigger user invocation');
          if(agent===ordinary){assert.equal(catalogs.length,0);assert.equal(explicit.length,0);continue;}
          assert.equal(catalogs.length,1,'one catalog for '+agent.id);
          assert.deepEqual(catalogs[0].source.entries.map(entry=>entry.name),[skillName]);
          assert(!JSON.stringify(catalogs[0]).includes(skillBody),'discovery must not auto-load skill instructions');
          assert.equal(explicit.length,1,'user invocation loads once for '+agent.id);
          assert(JSON.stringify(explicit[0]).includes(skillBody));
          const toolSet=await ctx.tools.resolve({agent,modelSelection:{provider:'enabled',model:'test'},signal:skillSignal});
          try {
            const load=await pipeline.prepare({agent,name:'skill',callId:'skill-'+agent.id,arguments:{name:skillName},signal:skillSignal,toolSet});
            assert.equal(load.kind,'dispatch');
            const loaded=await pipeline.dispatch(load.exec);
            assert.equal(loaded.result.isError,false);
            assert(JSON.stringify(loaded.result).includes(skillBody));
            if(agent===translator||agent===reader) {
              for(const name of ['../'+skillName,path.join(skillsRoot,skillName)]) {
                await assert.rejects(()=>ctx.tools.get('skill',agent).execute({name},{agent,signal:skillSignal}),/invalid skill name/);
              }
              for(const blocked of ['write','edit','pwsh','lead_execute','subagent','create_skill']) {
                assert.equal(ctx.tools.get(blocked,agent,toolSet),undefined,blocked+' remains hidden');
                assert(ctx.tools.checkGuards({agent,name:blocked}),blocked+' remains denied');
              }
            }
          } finally {toolSet.dispose();}
        } finally {agent.session=original;agent.inbox=originalInbox;}
      }
    } catch(error) { step.dispose(); throw error; }
    phase='tool identity race regression';
    const prepared = await pipeline.prepare({agent:translator,name:'lead_start',callId:'race',arguments:{description:'test',prompt:'test'},signal:new AbortController().signal,toolSet:step});
    assert.equal(prepared.kind,'dispatch');
    let invoked = false;
    const shadow = {name:'lead_start',description:'race sentinel',parameters:{type:'object',properties:{}},output,execute:()=>{invoked=true;return '';}};
    const removeShadow = translator.ctx.tools.register(shadow);
    const result = await pipeline.dispatch(prepared.exec);
    assert.equal(invoked,false,'late shadow must not be dispatched with toolSet');
    assert.equal(result.result.isError,true);
    removeShadow(); step.dispose();
    const unpinned = await pipeline.prepare({agent:translator,name:'lead_start',callId:'unbound-race',arguments:{description:'test',prompt:'test'},signal:new AbortController().signal});
    assert.equal(unpinned.kind, 'dispatch');
    invoked = false;
    const removeUnpinnedShadow = translator.ctx.tools.register(shadow);
    const unpinnedResult = await pipeline.dispatch(unpinned.exec);
    assert.equal(invoked, true, 'without toolSet, late shadow can dispatch after guard');
    assert.equal(unpinnedResult.result.isError, false);
    removeUnpinnedShadow();
    const mutable = ctx.tools.get('lead_start', translator);
    const originalExecute = mutable.execute;
    const admitted = await ctx.tools.resolve({agent:translator,modelSelection:{provider:'enabled',model:'test'},signal:new AbortController().signal});
    const mutation = await pipeline.prepare({agent:translator,name:'lead_start',callId:'mutation-race',arguments:{description:'test',prompt:'test'},signal:new AbortController().signal,toolSet:admitted});
    assert.equal(mutation.kind,'dispatch');
    let mutationInvoked = false;
    try {
      mutable.execute = () => {mutationInvoked = true; return '';};
      const mutatedResult = await pipeline.dispatch(mutation.exec);
      assert.equal(mutationInvoked, true, 'toolSet does not pin a mutable execute function');
      assert.equal(mutatedResult.result.isError, false);
    } finally { mutable.execute = originalExecute; admitted.dispose(); }
    phase='capability selection edges';
    const readable=JSON.parse(await ctx.tools.get('lead_list_models',reader).execute({},{agent:reader,signal}));
    assert.deepEqual(readable.find(r=>r.model==='reader-model'&&r.provider==='test-provider').reasoning.efforts.map(x=>x.id),['medium','high']);
    assert.match(readable.find(r=>r.model==='broken-model').error,/detail unavailable/);
    testModel='second-provider/reader-model'; testEffort='low';
    const detailCounts=new Map();
    onModelInfo=(p,m)=>{const id=p+'/'+m;detailCounts.set(id,(detailCounts.get(id)??0)+1);};
    const alternate=JSON.parse(await chooser.execute({request_summary:'distinct channel'},{agent:translator,signal}));
    onModelInfo=undefined;
    assert.equal(alternate.reasoningEffort,'low');
    assert.equal(detailCounts.get('test-provider/reader-model'),1,'no second catalogue pass');
    assert.equal(detailCounts.get('second-provider/reader-model'),2,'one detail lookup plus final validation');
    const choicesForAlternate=questionCalls.filter(q=>q.questions[0].id==='lead-model').at(-1).questions[0];
    assert.match(choicesForAlternate.question,/模型的详情查询失败/);
    assert(!choicesForAlternate.options.some(o=>o.label==='test-provider/broken-model'));
    testEffort=undefined;
    testModel='test-provider/default-model';
    const defaultChoice=JSON.parse(await chooser.execute({request_summary:'adapter default'},{agent:translator,signal}));
    assert.equal(defaultChoice.reasoningEffort,null);
    translator.options={provider:'test-provider',model:'default-model',reasoningEffort:'parent-only'};
    translator.session.requestHeader=()=>undefined;
    await startTool.execute({selection_id:defaultChoice.selectionId,description:'default',prompt:'test'},{agent:translator,signal});
    assert.equal(resolveChildAgentOptions(translator,launched.at(-1).options,1).reasoningEffort,undefined,'parent strength does not override adapter default');
    testModel=undefined;
    const abortDetails=new AbortController();
    const beforeAbort=launched.length;
    onModelInfo=(p,m,received)=>{assert(received); abortDetails.abort(); assert(received.aborted);};
    await assert.rejects(()=>chooser.execute({request_summary:'cancel lookup'},{agent:translator,signal:abortDetails.signal}),{name:'AbortError'});
    onModelInfo=undefined;
    assert.equal(launched.length,beforeAbort);
    const {readModelCatalogue}=await import('./model-catalogue.js');
    const parked=new Promise(()=>{});
    const keepAlive=setTimeout(()=>{},500);
    try {
      const partial=await readModelCatalogue({
        listProviders:()=>[{id:'slow'},{id:'healthy'}],
        listModels:p=>p==='slow'?parked:[{id:'ready',name:'Ready'},{id:'slow-detail',name:'Slow detail'}],
        resolveModelInfo:(_p,id)=>id==='slow-detail'?parked:{}
      },undefined,{timeoutMs:65,listTimeoutMs:15});
      assert.match(partial[0].catalogueError,/timeout|timed out/i);
      assert.deepEqual(partial[1].reasoningEfforts,[]);
      assert.match(partial[2].detailError,/timeout|timed out/i);
    } finally { clearTimeout(keepAlive); }
    // A remounted parent with only a durable catalog can recover the high-water label.
    phase='cold and concurrent Lead labels';
    const cold=make('cold-parent','coordinator-translator');
    await reg.mount(cold.ctx,'coordinator-translator');
    durableChildren(cold.id).push({id:'archived-z',label:'lead-z[执行]'},{id:'legacy',label:'old custom name lead-zz[执行]'});
    const coldExec={agent:cold,signal:new AbortController().signal};
    const coldChooser=ctx.tools.get('lead_choose_model',cold);
    const coldStart=ctx.tools.get('lead_start',cold);
    const one=JSON.parse(await coldChooser.execute({request_summary:'first'},coldExec));
    const two=JSON.parse(await coldChooser.execute({request_summary:'second'},coldExec));
    const results=await Promise.all([one,two].map(s=>coldStart.execute({selection_id:s.selectionId,description:'misleading [执行]',prompt:'test'},coldExec).then(JSON.parse)));
    assert.deepEqual(results.map(r=>r.label),['lead-aa[只读]','lead-ab[只读]']);
    assert.equal(durableChildren(cold.id)[0].label,'lead-z[执行]','prior catalog unchanged');
    const saved=JSON.parse(await ctx.tools.get('lead_list',cold).execute({},coldExec));
    assert(saved.some(row=>row.id==='archived-z'&&row.label==='lead-z[执行]'&&row.role==='executor'&&row.status==='inactive'));
    assert(saved.some(row=>row.id==='legacy'&&row.role==='unknown'));
    const fulfilled=await Promise.allSettled([one,two].map(s=>coldStart.execute({selection_id:s.selectionId,description:'retry spent choice',prompt:'test'},coldExec)));
    assert(fulfilled.every(r=>r.status==='rejected'),'previously used selections cannot create duplicates');
    durableChildren(cold.id).push({id:'legacy-bare',label:'lead-ac'});
    const failedChoice=JSON.parse(await coldChooser.execute({request_summary:'fail'},coldExec));
    const afterFailureChoice=JSON.parse(await coldChooser.execute({request_summary:'recover'},coldExec));
    rejectNextColdStart=true;
    const [failedStart,afterFailure]=await Promise.allSettled([failedChoice,afterFailureChoice].map(s=>coldStart.execute({selection_id:s.selectionId,description:'plain task',prompt:'test'},coldExec).then(JSON.parse)));
    assert.equal(failedStart.status,'rejected');
    assert.match(failedStart.reason.message,/fixture activation failed/);
    assert.equal(afterFailure.status,'fulfilled');
    assert.equal(afterFailure.value.label,'lead-ad[只读]','queue continues after failure and reserves existing bare legacy names');
    return {passed:true, readerCannotDispatch:true, executorCanDispatch:true, unpinnedRaceObserved:true, mutableDefinitionRaceObserved:true, relayMessages:messages.length, launched, inventories, tools:{translator:names(translator),lead:names(lead),reader:names(reader),ordinary:names(ordinary)}};
  } catch(error) {
    throw new Error('composition phase '+phase+': '+String(error)+'\n'+(error?.stack??''));
  } finally {
    live.length = 0;
    await Promise.all(scopes.map(scope => scope.dispose()));
    try { if (ctx) await ctx.fiber.dispose(); } finally {
      hook.deregister();
      assert.equal(path.dirname(testRoot),path.resolve(profileCwd));
      assert(path.basename(testRoot).startsWith('lead-install-'));
      await rm(testRoot,{recursive:true,force:true});
    }
  }
}
