import { randomUUID } from 'node:crypto';
import { advisorSettings, advisorChangeLocks } from './advisor-state.js';
import { readModelCatalogue, usableModels, modelChoices, catalogueNotice } from './model-catalogue.js';
export const name='lead-advisor-change-tools';
export const inject=['tools','agents','subagents','llm','userQuestions'];
const output={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
async function ask(ctx,agent,question){return ctx.userQuestions.ask({agent,questions:[question],wait:{callId:'advisor-change-'+randomUUID()}});}
export function apply(ctx){
  ctx.tools.register({name:'lead_change_advisor',description:'When a direct child Lead reports advisor failure, ask the user to replace its advisor or stop using advisors. Only the user answer changes the route.',parameters:{type:'object',properties:{lead_id:{type:'string'},consult_id:{type:'string'},reason:{type:'string'},description:{type:'string'},prompt:{type:'string'}},required:['lead_id','consult_id','reason','description','prompt']},output,async execute(args,exec){
    if(exec.agent.session?.header?.agentPreset!=='coordinator-translator')throw new Error('advisor changes are only available to coordinator-translator');
    const lead=ctx.agents.get(args.lead_id);if(!lead)throw new Error('lead is not live');
    if(lead.session?.header?.parentSession!==exec.agent.id)throw new Error('lead is not a direct child of this translator');
    const current=advisorSettings.get(lead.id);if(!current?.unavailable||current.unavailable.consultId!==args.consult_id)throw new Error('advisor change requires the matching recorded failure from this direct child');
    if(advisorChangeLocks.has(lead.id))return '该 Lead 已有顾问更换问题待处理；没有重复发出新问题。';
    advisorChangeLocks.add(lead.id);
    let committed=false;
    try{
      const decision=await ask(ctx,exec.agent,{id:'advisor-action',header:'更换顾问',question:'当前顾问不可用。请选择如何处理。',options:[{label:'更换顾问',description:'另选模型并确认它支持的推理强度。'},{label:'不再使用顾问',description:'关闭此 Lead 的顾问。'}]});
      const action=decision.answers.find(a=>a.id==='advisor-action')?.selected?.[0];if(!action)return '未收到明确选择。顾问保持锁定；用户可在之后再次请求更换。';
      let settings={enabled:false,route:null};
      if(action==='更换顾问'){
        const catalogue=await readModelCatalogue(ctx.llm,exec.signal);
        const rows=usableModels(catalogue);
        const notice=catalogueNotice(catalogue);
        if(!rows.length)return '本机没有可选的顾问模型。'+notice+'顾问保持锁定，未自动恢复旧路由。';
        const answer=await ask(ctx,exec.agent,{id:'advisor-model',header:'选择新顾问',question:'为这个 Lead 选择新的顾问模型；每项会列出支持的推理强度。'+notice,options:modelChoices(rows)});
        const ids=answer.answers.find(a=>a.id==='advisor-model')?.selected??[];
        const selected=ids.length===1?rows.find(r=>r.id===ids[0]):undefined;
        if(!selected)return '未选有效模型。顾问保持锁定，未自动恢复旧路由。';
        const efforts=selected.reasoningEfforts;
        let reasoningEffort=efforts[0];
        if(efforts.length>1){
          const strength=await ask(ctx,exec.agent,{id:'advisor-effort',header:'确认顾问推理强度',question:'选择 '+selected.id+' 支持的推理强度。',options:efforts.map(id=>({label:id,description:id===selected.defaultEffort?'适配器默认强度':'可用强度'}))});
          const value=strength.answers.find(a=>a.id==='advisor-effort')?.selected??[];
          if(value.length!==1||!efforts.includes(value[0]))return '未确认有效推理强度。顾问保持锁定，未自动恢复旧路由。';
          reasoningEffort=value[0];
        }else if(efforts.length===0){
          const strength=await ask(ctx,exec.agent,{id:'advisor-effort-default',header:'确认顾问推理强度',question:'此模型未声明可选强度，是否使用适配器默认值？',options:[{label:'确认使用默认值',description:'按适配器设置继续。'},{label:'取消',description:'不更换顾问。'}]});
          const value=strength.answers.find(a=>a.id==='advisor-effort-default')?.selected??[];
          if(value.length!==1||value[0]!=='确认使用默认值')return '未确认使用默认强度，顾问保持原状。';
        }
        const route={provider:selected.provider,model:selected.model,...(reasoningEffort===undefined?{}:{reasoningEffort})};
        await ctx.llm.resolveCallConfig(route,exec.signal);
        settings={enabled:true,route};
      }else if(action!=='不再使用顾问')return '无效选择，顾问保持原状。';
      exec.signal?.throwIfAborted();
      advisorSettings.set(lead.id,settings);
      committed=true;
      await ctx.subagents.sendMessage(exec.agent,lead.id,[{type:'text',text:JSON.stringify({type:'advisor-change-approved',consult_id:args.consult_id,enabled:settings.enabled})}],{signal:exec.signal});
      return settings.enabled?'已按你的确认向 Lead 更换顾问。':'已按你的确认通知 Lead 停止使用顾问。';
    }catch(error){return (committed?'顾问设置已更新，但未确认通知送达。错误：':'更换顾问处理失败；旧设置保持不变。错误：')+String(error?.message??error);}finally{advisorChangeLocks.delete(lead.id);}
  }});
}
