import schema from '@deepseek-ai/schemastery';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { advisorSettings, advisorChangeLocks } from './advisor-state.js';
export const name = 'lead-coordination-tools';
export const inject = ['tools', 'subagents', 'agents', 'llm'];
export const Config = schema.object({
  executorProvider: schema.string().default('').volatile(), executorModel: schema.string().default('').volatile(), executorEffort: schema.string().default('').volatile(),
  maxParallelSubagents: schema.number().step(1).min(1).max(7).default(7).volatile(), handoffDir: schema.string().default('').volatile()
});
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };
const secret = /((?:api[_-]?key|token|password|secret|authorization|cookie)\s*[:=]\s*)[^\s,;]+/ig;
const scrub = (value, limit = 1200) => String(value ?? '').replace(secret, '$1[REDACTED]').slice(0, limit);
function route(ctx, config) {
  const settings=ctx.get('leadCoordinatorProfileSettings')?.execution();
  const {provider, model, reasoningEffort}=settings && (settings.provider || settings.model || settings.reasoningEffort)
    ? settings
    : {provider:config.executorProvider.get().trim(),model:config.executorModel.get().trim(),reasoningEffort:config.executorEffort.get().trim()};
  if (!provider || !model) throw new Error('尚未配置执行模型。请在当前 Profile 的 lead-mode-runtime 配置中填写 executorProvider 和 executorModel；未派发执行者。');
  return {provider, model, ...(reasoningEffort ? {reasoningEffort} : {})};
}
async function dispatch(ctx, config, args, exec, kind) {
  if(kind!=='executor') {
    const settings=advisorSettings.get(exec.agent.id);
    if(settings?.unavailable) return JSON.stringify({status:'advisor_unavailable',consultId:settings.unavailable.consultId,request:settings.unavailable.request,reason:settings.unavailable.reason,message:'This consultation has failed and is locked until the parent translator asks the user to replace or disable the advisor.'});
    if(!settings?.enabled) return JSON.stringify({status:'advisor_disabled',message:'No advisor is enabled. Report to parent; do not attempt an advisor call.'});
    if(!settings.route) return JSON.stringify({status:'advisor_unavailable',consultId:args.consult_id??exec.callId,message:'No advisor route is set. Ask the parent translator to select another advisor or disable consultation.'});
    const desired=settings.route;
    if(!desired)return JSON.stringify({status:'advisor_unavailable',consultId:args.consult_id??exec.callId,message:'Advisor route unavailable. Ask the parent translator to confirm a replacement or disable advisors.'});
    const consultId=args.consult_id??exec.callId;
    try {
      await ctx.llm.resolveCallConfig(desired,exec.signal);
      const child=await ctx.subagents.startActivation({provider:'spawn',label:args.description,request:{prompt:[{type:'text',text:args.prompt}],parent:exec.agent,agentPreset:'lead-coordinator-advisor',agentOptions:desired,maxDepth:2},signal:exec.signal,delivery:'parent'});
      return JSON.stringify({status:'dispatched',childId:child.childId,route:desired,consultId});
    } catch(error) {
      const unavailable={...settings,unavailable:{consultId,request:{description:args.description,prompt:args.prompt},reason:String(error?.message??error)}};
      advisorSettings.set(exec.agent.id,unavailable);
      return JSON.stringify({status:'advisor_unavailable',consultId,request:unavailable.unavailable.request,reason:unavailable.unavailable.reason,message:'Advisor failed and is locked. Ask parent to obtain user approval to replace or disable it.'});
    }
  }
  const children = await ctx.subagents.listChildren(exec.agent.id, exec.signal);
  const running = children.filter((child) => ctx.agents.get(child.id)?.status === 'running').length;
  if (running >= config.maxParallelSubagents.get()) throw new Error('lead parallel-subagent limit reached');
  const agentOptions = route(ctx,config);
  await ctx.llm.resolveCallConfig(agentOptions, exec.signal);
  const agentPreset = 'lead-executor';
  const child = await ctx.subagents.startActivation({
    provider: 'spawn', label: args.description,
    request: { prompt: [{ type: 'text', text: args.prompt }], parent: exec.agent, agentPreset, agentOptions, maxDepth: 2 },
    signal: exec.signal, delivery: 'parent'
  });
  return child.childId;
}
function l1(session) {
  const events = session.snapshotEvents(), records = [], calls = new Map();
  const hash = (value) => createHash('sha256').update(String(value ?? '')).digest('hex');
  for (const event of events) {
    const data = event.data ?? {}, row = { seq: event.seq, type: event.type, time: event.time };
    if (event.type === 'tool/call') {
      row.tool = data.name; row.callId = data.callId; calls.set(data.callId, data.name);
      const raw = data.arguments ?? ''; row.argumentsHash = hash(raw); row.argumentsLength = String(raw).length;
      if (['todo_write','create_goal','update_goal','schedule_create','schedule_edit','schedule_list','schedule_view'].includes(data.name)) row.arguments = scrub(raw, 8000);
      else if (['read','write','edit'].includes(data.name)) {
        try { const args = JSON.parse(raw); row.path = scrub(args.file_path || args.path || '', 800); row.operation = data.name; }
        catch { row.operation = data.name; }
      }
    } else if (event.type === 'tool/result') {
      row.callId = data.callId || data.toolCallId || data.message?.toolCallId || data.message?.source?.callId;
      row.tool = calls.get(row.callId) || 'unknown'; row.isError = data.message?.isError === true;
      const text = (data.message?.content || []).map((item) => item.text || '').join(' ');
      row.outputHash = hash(text); row.outputLength = text.length;
      if (row.isError) row.error = scrub(text, 1500);
      else if (['todo_write','create_goal','update_goal','schedule_create','schedule_edit','schedule_list','schedule_view','get_goal'].includes(row.tool)) row.result = scrub(text, 8000);
    } else if (event.type === 'subagent/catalog') {
      row.childId = data.childId; row.label = scrub(data.label, 240); row.mode = data.mode;
    } else if (event.type === 'agent-preset/selected') row.agentPreset = data.agentPreset;
    else if (event.type === 'request/header') row.route = data.header?.config;
    if (row.tool || ['subagent/catalog','agent-preset/selected','request/header'].includes(event.type)) records.push(row);
  }
  return { throughSeq: session.seq, eventCount: events.length, records };
}
function registerAdvisorTools(ctx,config){
  const add=(definition)=>ctx.tools.register(definition);
  add({name:'lead_consult',description:'Consult the current user-authorized zero-tool advisor. If unavailable, report the structured failure and ask the parent to replace or disable it.',parameters:{type:'object',properties:{description:{type:'string'},prompt:{type:'string'},consult_id:{type:'string'}},required:['description','prompt']},output,execute:(args,exec)=>dispatch(ctx,config,args,exec,'advisor')});
  add({name:'lead_request_advisor_change',description:'Notify parent translator of advisor failure and request user-confirmed replacement or disable.',parameters:{type:'object',properties:{consult_id:{type:'string'},reason:{type:'string'},description:{type:'string'},prompt:{type:'string'}},required:['consult_id','reason','description','prompt']},output,async execute(args,exec){const parent=ctx.agents.get(exec.agent.session?.header?.parentSession);if(!parent)return JSON.stringify({status:'parent_unavailable'});const settings=advisorSettings.get(exec.agent.id);if(settings)advisorSettings.set(exec.agent.id,{...settings,unavailable:{consultId:args.consult_id,request:{description:args.description,prompt:args.prompt},reason:args.reason}});advisorChangeLocks.add(exec.agent.id);await ctx.subagents.sendMessage(parent,exec.agent.id,[{type:'text',text:JSON.stringify({type:'advisor-change-request',lead_id:exec.agent.id,...args})}]);return JSON.stringify({status:'advisor_change_requested',consult_id:args.consult_id});}});
}
export function applyReaderTools(ctx,config){registerAdvisorTools(ctx,config);}
export function applyReader(ctx,config){registerAdvisorTools(ctx,config);const add=(definition)=>ctx.tools.register(definition);add({name:'lead_list_models',description:'List locally available models and advertised reasoning strengths.',parameters:{type:'object',properties:{}},output,async execute(){const providers=await ctx.llm.listProviders(),rows=[];for(const provider of providers)try{for(const model of await ctx.llm.listModels(provider.id))rows.push({provider:provider.id,model:model.id,name:model.name,reasoning:model.reasoning});}catch(error){rows.push({provider:provider.id,error:String(error?.message??error)});}return JSON.stringify(rows);}});}
export function apply(ctx,config){
  const add=(definition)=>ctx.tools.register(definition);
  add({name:'lead_execute',description:'Dispatch an execution task to the configured executor.',parameters:{type:'object',properties:{description:{type:'string'},prompt:{type:'string'}},required:['description','prompt']},output,execute:(args,exec)=>dispatch(ctx,config,args,exec,'executor')});
  registerAdvisorTools(ctx,config);
  add({name:'lead_list_models',description:'List locally available models and advertised reasoning strengths.',parameters:{type:'object',properties:{}},output,async execute(){const providers=await ctx.llm.listProviders(),rows=[];for(const provider of providers)try{for(const model of await ctx.llm.listModels(provider.id))rows.push({provider:provider.id,model:model.id,name:model.name,reasoning:model.reasoning});}catch(error){rows.push({provider:provider.id,error:String(error?.message??error)});}return JSON.stringify(rows);}});
  add({ name: 'lead_capture_handoff', description: 'Write the lead-authored handoff and deterministic L1 event manifest.', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] }, output, async execute(args, exec) {
    const dir = ctx.get('leadCoordinatorProfileSettings')?.handoffDirectory() || config.handoffDir.get().trim();
    if (!path.isAbsolute(dir)) throw new Error('交接文件未写入：请先在当前 Profile 的 lead-mode-runtime 配置中填写 handoffDir 的绝对目录。');
    const manifest = l1(exec.agent.session), now = new Date().toISOString(), stamp = now.replace(/[:.]/g, '-');
    const file = path.join(dir, 'lead-handoff-' + stamp + '-' + exec.agent.id.slice(-8) + '.md');
    const body = ['# Lead Handoff','','Old lead: ' + exec.agent.id,'Created: ' + now,'L1 event count: ' + manifest.eventCount,'L1 through seq: ' + manifest.throughSeq,'','## L2 handoff summary',scrub(args.summary,50000),'','## L1 mechanical manifest',JSON.stringify(manifest,null,2),''].join('\n');
    await mkdir(dir, { recursive: true }); await writeFile(file, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return file + '\nsha256: ' + createHash('sha256').update(body).digest('hex') + '\nL1 events: ' + manifest.eventCount + '; through seq ' + manifest.throughSeq;
  } });
}
