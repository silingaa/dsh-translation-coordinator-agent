import schema from '@deepseek-ai/schemastery';
import { randomUUID } from 'node:crypto';
import { advisorSettings } from './advisor-state.js';

export const name = 'lead-parent-tools';
export const inject = ['tools', 'subagents', 'agents', 'agentPresets', 'llm', 'userQuestions'];

export const Config = schema.object({
  maxLeadHops: schema.number().step(1).min(1).max(8).default(4).volatile()
});

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

const PRESET_FOR_ROLE = { executor: 'coordinator-lead', reader: 'coordinator-lead-reader' };
const LABEL_ROLE = { reader: '只读', executor: '执行' };
const STANDARD_LEAD_LABEL = /^lead-([a-z]+)\[(只读|执行)\]$/;
const leadStarts = new Map();

function nextLeadLabel(children, role) {
  // Reserve exact standard or legacy bare names; leave free-form labels alone.
  let serial = '';
  for (const {label} of children) {
    const used = (STANDARD_LEAD_LABEL.exec(label ?? '') ?? /^lead-([a-z]+)$/.exec(label ?? ''))?.[1];
    if (used && (used.length > serial.length || (used.length === serial.length && used > serial))) serial = used;
  }
  const lastNonZ = serial.search(/[^z]z*$/);
  const next = lastNonZ < 0 ? 'a'.repeat(serial.length + 1)
    : serial.slice(0, lastNonZ) + String.fromCharCode(serial.charCodeAt(lastNonZ) + 1) + 'a'.repeat(serial.length - lastNonZ - 1);
  return 'lead-' + next + '[' + LABEL_ROLE[role] + ']';
}

async function serializeLeadStart(parentId, work) {
  const turn = (leadStarts.get(parentId) ?? Promise.resolve()).then(work);
  const tail = turn.catch(() => {});
  leadStarts.set(parentId, tail);
  try { return await turn; }
  finally { if (leadStarts.get(parentId) === tail) leadStarts.delete(parentId); }
}

const ROLE_FOR_PRESET = {
  'coordinator-translator': 'translator',
  'coordinator-lead': 'executor',
  'coordinator-lead-reader': 'reader'
};
const RELAY_FOR_ROLE = { translator: new Set(['reader','executor']), reader: new Set(['executor']), executor: new Set(['translator']) };
async function chooseEffort(model,agent,ask){
  if(!model.reasoningEfforts?.length){
    const confirm=await ask({agent,questions:[{id:'advisor-effort-default',header:'顾问推理强度',question:'该模型未提供可选推理强度，将使用适配器默认值：'+(model.defaultEffort??'未声明')+'。是否继续？',options:[{label:'确认使用默认值',description:'按适配器默认设置继续。'},{label:'取消',description:'不创建 Lead 或不更换顾问。'}]}],wait:{callId:'advisor-effort-default-'+randomUUID()}});
    return confirm.answers.find(item=>item.id==='advisor-effort-default')?.selected?.[0]==='确认使用默认值'?{value:model.defaultEffort}:{cancelled:true};
  }
  const onlyOne=model.reasoningEfforts.length===1;
  const options=model.reasoningEfforts.map(effort=>({label:effort,description:onlyOne?'唯一可选强度'+(effort===model.defaultEffort?'（也是默认值）':''):effort===model.defaultEffort?'适配器默认推理强度':'可用推理强度'}));
  const answer=await ask({agent,questions:[{id:'advisor-effort',header:'确认顾问推理强度',question:'选择顾问模型 '+model.provider+'/'+model.model+' 支持的推理强度。'+(onlyOne?'该模型只有一个可选强度。':''),options}],wait:{callId:'advisor-effort-'+randomUUID()}});
  const selected=answer.answers.find(item=>item.id==='advisor-effort')?.selected??[];
  return selected.length===1&&model.reasoningEfforts.includes(selected[0])?{value:selected[0]}:{cancelled:true};
}

export function apply(ctx, config) {
  const pending = new Map();
  const seen = new Map();
  const userSelections = new Map();
  const questions = ctx.userQuestions;
  const askForChoice = async (request) => {
    if (!questions?.ask) throw new Error('当前没有可用的用户提问窗口，因此不会创建 Lead。');
    return questions.ask(request);
  }

  const routes = async () => {
    const providers = await ctx.llm.listProviders();
    const rows = [];
    for (const provider of providers) {
      let models;
      try { models = await ctx.llm.listModels(provider.id); }
      catch (error) { rows.push({ provider:provider.id, catalogueError:String(error?.message ?? error) }); continue; }
      for (const model of models) {
        const efforts = model.reasoning?.efforts ?? [];
        rows.push({
          id: provider.id + '/' + model.id,
          provider: provider.id,
          model: model.id,
          name: model.name,
          reasoningEfforts: efforts.map((effort) => effort.id),
          defaultEffort: model.reasoning?.defaultEffort
        });
      }
    }
    return rows;
  };

  const pick = async (routeId) => {
    const wanted = routeId ?? '';
    const rows = await routes();
    const parts = wanted.split('/');
    const providerId = parts.length > 1 ? parts.shift() : undefined;
    const modelId = parts.join('/');
    const selected = rows.find((route) => !route.catalogueError && (providerId === undefined ? route.model === modelId : route.provider === providerId && route.model === modelId));
    if (selected === undefined) throw new Error('未知模型路线“' + wanted + '”；请先从 lead_routes 提供的本机列表选择。');
    const reasoningEffort = selected.defaultEffort ?? selected.reasoningEfforts[0];
    return { provider: selected.provider, model: selected.model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
  };

  const applyModel = async (agentId, route) => {
    const agent = ctx.agents.get(agentId);
    if (agent === undefined) throw new Error('lead "' + agentId + '" is not live');
    await ctx.llm.resolveCallConfig(route);
    agent.model.select({ provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort });
    return route;
  };

  const applyQueuedRoute = ({ agent, status }) => {
    if (status !== 'idle' || agent === undefined || agent.status !== 'idle') return;
    const preset = agent.session?.header?.agentPreset;
    if (preset !== 'coordinator-lead' && preset !== 'coordinator-lead-reader') return;
    const queued = pending.get(agent.id);
    if (!queued) return;
    if (ctx.agents.get(agent.id)!==agent || agent.session?.header?.parentSession!==queued.parentId) {
      pending.delete(agent.id);
      return;
    }
    try {
      agent.model.select({ provider:queued.route.provider, model:queued.route.model, reasoningEffort:queued.route.reasoningEffort });
      if (pending.get(agent.id) === queued) pending.delete(agent.id);
    } catch (error) {
      ctx.logger.warn('lead route switch failed for %s: %s', agent.id, String(error));
    }
  };
  // The host emits Agent status with a scope carrier. Subscribe across scopes
  // without accessing the guarded root; Cordis owns disposal for this activation.
  ctx.on('agent/status', applyQueuedRoute, { global: true });
  ctx.on('agent/disposed', ({agent}) => { if (agent) pending.delete(agent.id); }, { global: true });

  ctx.tools.register({
    name: 'lead_routes',
    description: 'List every model advertised by configured local DSH providers as provider/model; only entries marked valid may be selected.',
    parameters: { type: 'object', properties: {}, required: [] },
    output,
    async execute() {
      const rows = [];
      for (const model of await routes()) {
        if (model.catalogueError) { rows.push({...model,valid:false}); continue; }
        let valid = true, reason;
        const reasoningEffort = model.defaultEffort ?? model.reasoningEfforts?.[0];
        try { await ctx.llm.resolveCallConfig({provider:model.provider,model:model.model,...(reasoningEffort===undefined?{}:{reasoningEffort})}); }
        catch (error) { valid = false; reason = String(error?.message ?? error); }
        rows.push({...model,valid,...(reason===undefined?{}:{reason})});
      }
      return JSON.stringify(rows, null, 2);
    }
  });

  ctx.tools.register({
    name: 'lead_choose_model',
    description: 'Open the user-facing model and role chooser. A lead cannot be started until the user explicitly chooses both.',
    parameters: { type:'object', properties:{request_summary:{type:'string',description:'用户任务简述，供翻译层说明工作内容'}}, required:['request_summary'] },
    output,
    async execute(args, exec) {
      const kindAnswer=await askForChoice({agent:exec.agent,questions:[{id:'lead-kind',header:'选择工作方式',question:'请按用户本次要求选择：只读查看/搜索，还是需要执行/修改？',options:[{label:'只读查看/搜索',description:'读取、查找、分析并汇报；不改文件、不运行命令、不派执行者。'},{label:'需要执行/修改',description:'仅当用户明确要求实施、写入、运行或配置操作时选择。'}]}],wait:{callId:'lead-kind-'+randomUUID()}});
      const kind=kindAnswer.answers.find(item=>item.id==='lead-kind')?.selected?.[0];
      const role=kind==='只读查看/搜索'?'reader':kind==='需要执行/修改'?'executor':undefined;
      if(!role)return '未收到工作方式选择，因此没有创建 Lead。';
      if(!Object.hasOwn(PRESET_FOR_ROLE,role)) throw new Error('Lead 角色无效。');
      const models=[];
      for(const model of await routes()){
        if(model.catalogueError) continue;
        const effort=model.defaultEffort??model.reasoningEfforts?.[0];
        try{await ctx.llm.resolveCallConfig({provider:model.provider,model:model.model,...(effort===undefined?{}:{reasoningEffort:effort})});models.push(model);}catch{}
      }
      const choices=models.map(model=>({label:model.provider+'/'+model.model, description:model.name+'；'+(model.reasoningEfforts?.length?'支持强度：'+model.reasoningEfforts.join('、')+(model.reasoningEfforts.length===1?'（唯一可选）':''):'未公开强度，将使用适配器默认值：'+(model.defaultEffort??'未声明'))}));
      if(choices.length===0) throw new Error('本机没有可用的模型。');
      const callId='lead-model-'+randomUUID();
      const answer=await askForChoice({agent:exec.agent,questions:[{id:'lead-model',header:'选择 Lead 模型',question:'为新建的'+(role==='reader'?'只读分析':'协调执行')+' Lead 选择模型。选项说明会列出支持的推理强度。',options:choices}],wait:{callId}});
      const selected=answer.answers.find(item=>item.id==='lead-model');
      const modelId=selected?.selected?.[0];
      if(!selected || selected.selected.length!==1) return '未收到唯一的模型选择，因此没有创建 Lead。';
      if(!modelId || !choices.some(choice=>choice.label===modelId)) return '没有收到有效模型选择，因此没有创建 Lead。';
      const selectedModel=models.find(model=>modelId===model.provider+'/'+model.model);
      const route=await pick(modelId);
      const supportedEfforts=selectedModel.reasoningEfforts??[];
      if(supportedEfforts.length===0){
        const defaults=selectedModel.defaultEffort;
        const confirm=await askForChoice({agent:exec.agent,questions:[{id:'lead-effort-default',header:'确认推理强度',question:'该模型未公开可选推理强度，将使用适配器默认值：'+(defaults??'未声明')+'。是否继续？',options:[{label:'确认使用默认值',description:'按适配器设置继续。'},{label:'取消',description:'不创建 Lead。'}]}],wait:{callId:'lead-effort-default-'+randomUUID()}});
        if(confirm.answers.find(item=>item.id==='lead-effort-default')?.selected?.[0]!=='确认使用默认值')return '未确认使用适配器默认强度，因此没有创建 Lead。';
        if(defaults!==undefined)route.reasoningEffort=defaults;
      }else{
        const onlyOne=supportedEfforts.length===1;
        const effortChoices=supportedEfforts.map(effort=>({label:effort,description:onlyOne?'唯一可选强度'+(effort===selectedModel.defaultEffort?'（也是默认值）':''):effort===selectedModel.defaultEffort?'适配器默认推理强度':'可用推理强度'}));
        const effortAnswer=await askForChoice({agent:exec.agent,questions:[{id:'lead-effort',header:'确认推理强度',question:'选择模型 '+modelId+' 支持的推理强度。'+(onlyOne?'该模型只有一个可选强度。':''),options:effortChoices}],wait:{callId:'lead-effort-'+randomUUID()}});
        const effortSelection=effortAnswer.answers.find(item=>item.id==='lead-effort');
        if(!effortSelection||effortSelection.selected.length!==1)return '未收到唯一的推理强度选择，因此没有创建 Lead。';
        const effort=effortSelection.selected[0];
        if(!supportedEfforts.includes(effort))return '所选推理强度不受该模型支持，因此没有创建 Lead。';
        route.reasoningEffort=effort;
      }
      await ctx.llm.resolveCallConfig(route,exec.signal);
      const advisorAnswer=await askForChoice({agent:exec.agent,questions:[{id:'advisor-mode',header:'顾问设置',question:'是否启用顾问？若启用，下一步还需选择顾问模型和支持的推理强度。',options:[{label:'不使用顾问',description:'此 Lead 不会调用顾问。'},{label:'使用顾问',description:'继续选择模型和推理强度。'}]}],wait:{callId:'advisor-mode-'+randomUUID()}});
      const advisorSelection=advisorAnswer.answers.find(item=>item.id==='advisor-mode');
      if(!advisorSelection||advisorSelection.selected.length!==1)return '未收到顾问设置选择，因此没有创建 Lead。';
      let advisor={enabled:false,route:null};
      if(advisorSelection.selected[0]==='使用顾问'){
        const advisorModels=models.map(model=>({label:model.provider+'/'+model.model,description:model.name+'；支持强度：'+(model.reasoningEfforts?.length?model.reasoningEfforts.join('、')+(model.reasoningEfforts.length===1?'（唯一可选）':''):'未公开，将使用适配器默认值：'+(model.defaultEffort??'未声明'))}));
        const answer=await askForChoice({agent:exec.agent,questions:[{id:'advisor-model',header:'选择顾问模型',question:'为该 Lead 选择顾问模型。每个选项会说明支持的推理强度。',options:advisorModels}],wait:{callId:'advisor-model-'+randomUUID()}});
        const chosen=answer.answers.find(item=>item.id==='advisor-model')?.selected?.[0];
        const model=models.find(item=>item.provider+'/'+item.model===chosen);
        if(!model)return '未收到有效的顾问模型选择，因此没有创建 Lead。';
        const effort=await chooseEffort(model,exec.agent,askForChoice);
        if(effort.cancelled)return '未确认顾问的推理强度，因此没有创建 Lead。';
        advisor={enabled:true,route:{provider:model.provider,model:model.model,...(effort.value===undefined?{}:{reasoningEffort:effort.value})}};
        await ctx.llm.resolveCallConfig(advisor.route,exec.signal);
      } else if(advisorSelection.selected[0]!=='不使用顾问') return '顾问设置选项无效，因此没有创建 Lead。';
      const selectionId=randomUUID();
      advisorSettings.set('selection:'+selectionId,advisor);
      userSelections.set(selectionId,{role,routeId:modelId,route,advisor,createdAt:Date.now(),parentId:exec.agent.id});
      return JSON.stringify({selectionId,role,route:modelId,reasoningEffort:route.reasoningEffort??null,advisorEnabled:advisor.enabled,message:'模型、推理强度和顾问设置已由用户确认；仅可使用此 selectionId 创建 Lead。'});
    }
  });

  ctx.tools.register({
    name: 'lead_start',
    description: 'Create a persistent lead child. role=executor may dispatch executors; role=reader is read-only analysis.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string' },
        prompt: { type: 'string' },
        selection_id: { type:'string', description:'Exact selectionId returned by lead_choose_model.' }
      },
      required: ['description', 'prompt', 'selection_id']
    },
    output,
    async execute(args, exec) {
      return serializeLeadStart(exec.agent.id, async () => {
        const selection=userSelections.get(args.selection_id);
        if(!selection || selection.parentId!==exec.agent.id) throw new Error('missing, expired, or foreign model selection; ask the user again with lead_choose_model');
        if(Date.now()-selection.createdAt>10*60*1000){userSelections.delete(args.selection_id);throw new Error('model selection expired; ask the user again');}
        const role=selection.role;
        const preset=PRESET_FOR_ROLE[role];
        const route=selection.route;
        const routeId=selection.routeId;
        await ctx.llm.resolveCallConfig(route, exec.signal);
        const children = await ctx.subagents.listChildren(exec.agent.id, exec.signal);
        exec.signal?.throwIfAborted();
        const label = nextLeadLabel(children, role);
        userSelections.delete(args.selection_id);
        const result = await ctx.subagents.startActivation({
          provider: 'spawn', label,
          request: { prompt: [{ type: 'text', text: args.prompt }], parent: exec.agent, agentPreset: preset, agentOptions: route, maxDepth: 2 },
          signal: exec.signal, delivery: 'parent'
        });
        advisorSettings.set(result.childId,advisorSettings.get('selection:'+args.selection_id)??selection.advisor);
        advisorSettings.delete('selection:'+args.selection_id);
        return JSON.stringify({ childId: result.childId, label, description:args.description, role, route: routeId, advisorEnabled:selection.advisor.enabled });
      });
    }
  });

  ctx.tools.register({
    name: 'lead_list',
    description: 'List the live lead children with their role and current model route.',
    parameters: { type: 'object', properties: {}, required: [] },
    output,
    async execute(_args, exec) {
      const children = await ctx.subagents.listChildren(exec.agent.id, exec.signal);
      const rows = children.map((child) => {
        const agent = ctx.agents.get(child.id);
        const preset = agent?.session?.header?.agentPreset;
        const savedRole = agent === undefined ? STANDARD_LEAD_LABEL.exec(child.label ?? '')?.[2] : undefined;
        const role = preset === 'coordinator-lead-reader' || savedRole === '只读' ? 'reader'
          : preset === 'coordinator-lead' || savedRole === '执行' ? 'executor' : 'unknown';
        return {
          id: child.id,
          label: child.label,
          role,
          status: agent?.status ?? 'inactive',
          model: agent === undefined ? undefined : agent.model.current()
        };
      });
      return JSON.stringify(rows, null, 2);
    }
  });

  ctx.tools.register({
    name: 'lead_set_model',
    description: 'Switch an owned Lead model route. Applies immediately if idle, otherwise at its next idle status.',
    parameters: { type: 'object', properties: { lead_id: { type: 'string' }, route: { type: 'string' } }, required: ['lead_id', 'route'] },
    output,
    async execute(args, exec) {
      const agent = ctx.agents.get(args.lead_id);
      const header=agent?.session?.header;
      if (!header || header.parentSession!==exec.agent.id || !Object.values(PRESET_FOR_ROLE).includes(header.agentPreset)) throw new Error('只能切换当前翻译层直接创建的 Lead。');
      const route = await pick(args.route);
      await ctx.llm.resolveCallConfig(route,exec.signal);
      const current=agent.session?.header;
      if (ctx.agents.get(args.lead_id)!==agent || current?.parentSession!==exec.agent.id || !Object.values(PRESET_FOR_ROLE).includes(current?.agentPreset)) throw new Error('目标 Lead 已变更，未切换模型。');
      if (agent.status === 'running') {
        pending.set(args.lead_id, { route, parentId:exec.agent.id });
        return '已排队：Lead ' + args.lead_id + ' 会在下次空闲时切换到模型 ' + args.route;
      }
      pending.delete(args.lead_id);
      agent.model.select({ provider:route.provider, model:route.model, reasoningEffort:route.reasoningEffort });
      return '已切换：Lead ' + args.lead_id + ' 现在使用模型 ' + args.route;
    }
  });



}
