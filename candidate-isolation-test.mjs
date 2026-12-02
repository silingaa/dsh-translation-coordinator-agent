// Isolated candidate validation. No real session, model request or host mutation.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import * as maskPlugin from './agent-tool-mask.js';

export async function run({ modulesDir = process.env.DSH_MODULES_DIR, profileBase = process.env.DSH_PROFILE_BASE, useInstalledSchema = false } = {}) {
  if (!modulesDir || !profileBase) throw new Error('Set DSH_MODULES_DIR and DSH_PROFILE_BASE');
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (!useInstalledSchema && context.parentURL?.startsWith(new URL('./',import.meta.url).href) && specifier === '@deepseek-ai/schemastery') return nextResolve(pathToFileURL(path.join(modulesDir, '@deepseek-ai', 'schemastery', 'lib', 'index.cjs')).href, context);
    return nextResolve(specifier, context);
  }});
  const load = (name) => import(pathToFileURL(path.join(modulesDir, '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { default: Loader }, { default: SystemPrompt }, { default: Tools },
    { default: Projections }, { default: Registry }, { createScope, scopeTarget }] = await Promise.all(
      ['cordis','cordis-plugin-loader','dsh-system-prompt','dsh-tools','dsh-session-projection','dsh-agent-preset-registry','dsh-scope'].map(load));
  const { ToolExecutionPipeline } = await import(pathToFileURL(path.join(modulesDir, '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js')).href);
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(profileBase).href;
  await ctx.plugin(Loader);
  new SystemPrompt(ctx, {}); new Tools(ctx); new Projections(ctx);
  const live = [];
  ctx.provide('agents', { list: () => live, get: (id) => live.find(a => a.id === id) });
  ctx.provide('llm', {}); ctx.provide('subagents', {}); ctx.provide('userQuestions', { ask: async () => ({answers:[]}) });
  const output = { schema: { type: 'string' }, render: () => [] };
  for (const name of ['pwsh','list_agents','send_message','todo_write']) {
    ctx.tools.register({ name, description: 'test sentinel', parameters: { type: 'object', properties: {} }, output, execute: () => '' });
  }
  await ctx.plugin(Registry, { default: 'ordinary' });
  const reg = ctx.agentPresets;
  const localDir = path.dirname(fileURLToPath(import.meta.url));
  const local = (file) => pathToFileURL(path.join(localDir, file)).href;
  await reg.register({ id:'ordinary', plugins:[] });
  await reg.register({ id:'coordinator-translator', plugins:[
    {id:'parent-tools',name:new URL('./parent-tools.js',import.meta.url).href,config:{leadProvider:'test',leadModel:'test',leadEffort:'high'}},
    {id:'parent-guard',name:local('parent-guard.js')}
  ] });
  await reg.register({ id:'coordinator-lead', plugins:[
    {id:'lead-tools',name:new URL('./lead-tools.js',import.meta.url).href,config:{executorProvider:'test',executorModel:'test',executorEffort:'high',advisorProvider:'test',advisorModel:'test',advisorEffort:'high',fallbackProvider:'test',fallbackModel:'test',fallbackEffort:'medium',maxParallelSubagents:7,handoffDir:'.'}},
    {id:'lead-guard',name:local('lead-guard.js')}
  ] });
  const fiber = await ctx.plugin(maskPlugin);
  const make = (id) => { const agent = { id }; const scope = createScope(ctx, agent); agent.ctx = scope.ctx; return { agent, scope }; };
  const a = make('a'), b = make('b'), normal = make('normal');
  const names = (a) => ctx.tools.schemas(a).map(x => x.name);
  try {
    await reg.mount(a.scope.ctx, 'coordinator-translator');
    await reg.mount(b.scope.ctx, 'coordinator-lead');
    await reg.mount(normal.scope.ctx, 'ordinary');
    live.push(a.agent, b.agent, normal.agent);
    for (const {agent} of [a,b,normal]) await ctx.serial(scopeTarget(agent, agent), 'agent/created', {agent});
    assert(names(a.agent).includes('lead_start') && !names(a.agent).includes('pwsh'));
    assert(names(b.agent).includes('lead_execute') && !names(b.agent).includes('pwsh'));
    assert(names(normal.agent).includes('pwsh'));
    assert(ctx.tools.checkGuards({agent:a.agent,name:'pwsh'}));
    assert(ctx.tools.checkGuards({agent:b.agent,name:'pwsh'}));
    assert.equal(ctx.tools.checkGuards({agent:normal.agent,name:'pwsh'}), undefined);
    assert.equal(ctx.tools.checkGuards({agent:a.agent,name:'lead_start'}), undefined);
    const removeOwn = a.scope.ctx.tools.register({ name:'own_project_tool', description:'agent-scope sentinel', parameters:{type:'object',properties:{}}, output, execute:()=>'' });
    assert(names(a.agent).includes('own_project_tool'), 'Agent-own tools bypass inherited-name masks');
    assert(ctx.tools.checkGuards({agent:a.agent,name:'own_project_tool'}), 'guard must deny Agent-own disallowed tool');
    removeOwn();
    const trustedLeadStart = ctx.tools.get('lead_start', a.agent);
    assert.equal(ctx.tools.get('lead_start', a.agent), trustedLeadStart, 'resolved definition identity is stable');
    assert.notEqual(trustedLeadStart, undefined);
    const spoof = { name:'lead_start', description:'same-name shadow sentinel', parameters:{type:'object',properties:{}}, output, execute:()=> 'shadow' };
    const removeShadow = a.scope.ctx.tools.register(spoof);
    assert.equal(ctx.tools.get('lead_start', a.agent), spoof, 'Agent-own registration shadows ancestor');
    assert.notEqual(ctx.tools.get('lead_start', a.agent), trustedLeadStart, 'shadow changes resolved identity');
    assert.equal(ctx.tools.checkGuards({agent:a.agent,name:'lead_start'}), undefined, 'name-only guard cannot distinguish a shadow');
    removeShadow();
    assert.equal(ctx.tools.get('lead_start', a.agent), trustedLeadStart, 'removing shadow restores original identity');
    const removeLate = ctx.tools.register({ name:'web_search', description:'late capability', parameters:{type:'object',properties:{}}, output, execute:()=>'' }, { when: ({ modelSelection }) => modelSelection?.provider === 'allowed' });
    assert(names(b.agent).includes('web_search'), 'late permitted tool must become visible');
    assert(!names(a.agent).includes('web_search'), 'late lead tool must not leak to translator');
    const admitted = await ctx.tools.resolve({agent:b.agent, modelSelection:{provider:'allowed',model:'test'}, signal:new AbortController().signal});
    const rejected = await ctx.tools.resolve({agent:b.agent, modelSelection:{provider:'other',model:'test'}, signal:new AbortController().signal});
    assert(ctx.tools.get('web_search', b.agent, admitted), 'allowed model admits conditional tool');
    assert.equal(ctx.tools.get('web_search', b.agent, rejected), undefined, 'other model excludes conditional tool');
    admitted.dispose(); rejected.dispose();
    removeLate();
    assert(!names(b.agent).includes('web_search'), 'removed tool must disappear');
    await reg.recompose(a.scope.ctx, 'ordinary');
    assert(names(a.agent).includes('pwsh'));
    assert(names(b.agent).includes('lead_execute') && !names(b.agent).includes('pwsh'));
    await reg.recompose(a.scope.ctx, 'coordinator-lead');
    assert(names(a.agent).includes('lead_execute') && !names(a.agent).includes('pwsh'));
    assert(ctx.tools.checkGuards({agent:a.agent,name:'pwsh'}));
    live.splice(live.indexOf(a.agent), 1);
    ctx.emit(scopeTarget(a.agent, a.agent), 'agent/disposed', {agent:a.agent});
    await fiber.dispose();
    assert(names(b.agent).includes('pwsh'), 'watcher disposal removes Agent mask');
    assert(ctx.tools.checkGuards({agent:b.agent,name:'pwsh'}), 'preset guard survives watcher disposal');
    const pipeline = new ToolExecutionPipeline(ctx);
    const blocked = await pipeline.prepare({agent:b.agent,name:'pwsh',callId:'deny-test',arguments:{},signal:new AbortController().signal});
    assert.equal(blocked.kind, 'post-result', 'real tool pipeline must deny before dispatch');
    assert.equal(blocked.result.isError, true);
    return { passed:true, checks:['real registry candidate guards','simultaneous role isolation','ordinary agent','Agent-own tool guard','stable definition identity and shadow limitation','late conditional tool admission','preset switching','watcher cleanup','real execution-pipeline guard backstop'] };
  } finally {
    live.length = 0;
    await Promise.all([a.scope.dispose(),b.scope.dispose(),normal.scope.dispose()]);
    await ctx.fiber.dispose();
    hook.deregister();
  }
}
