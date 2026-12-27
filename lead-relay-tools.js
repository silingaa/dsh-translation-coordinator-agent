// Preset-local relay tool. role is bound by the registering plugin, never caller input.
export const name = 'lead-relay-tools';
export const inject = ['tools','agents','subagents'];
const seen=new Map();
const canSend={translator:new Set(['reader','executor']),reader:new Set(['executor']),executor:new Set(['translator','reader'])};
const output={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
export function apply(ctx,config={}) {
  const role=config.role;
  if(!Object.hasOwn(canSend,role))throw new Error('invalid lead relay role');
  ctx.tools.register({
    name:'lead_send',description:'Send a bounded message through the lead relay to an authorized role.',
    parameters:{type:'object',properties:{lead_id:{type:'string'},message:{type:'string'},hop:{type:'number'},msg_id:{type:'string'}},required:['lead_id','message']},output,
    async execute(args,exec){
      const target=ctx.agents.get(args.lead_id);if(!target)throw new Error('lead is not live');
      const targetPreset=target.session?.header?.agentPreset;
      const to=targetPreset==='coordinator-lead-reader'?'reader':targetPreset==='coordinator-lead'?'executor':targetPreset==='coordinator-translator'?'translator':'unknown';
      const parentId=exec.agent.session?.header?.parentSession;
      const targetParentId=target.session?.header?.parentSession;
      const related=role==='translator' ? targetParentId===exec.agent.id
        : to==='translator' ? target.id===parentId : Boolean(parentId && targetParentId===parentId);
      const toParent=role!=='translator'&&to==='translator';
      if(!related||(!canSend[role].has(to)&&!toParent))throw new Error('relay direction '+role+' -> '+to+' is not permitted');
      if (role!=='translator'&&!toParent&&typeof ctx.subagents.listChildren==='function') throw new Error('此 DSH 版本不支持直接向同级 Lead 发送消息，请由父翻译层转发。');
      const hop=args.hop??0;if(hop>=4)throw new Error('relay hop limit reached');
      const msgId=args.msg_id??exec.callId??exec.token;const now=Date.now();
      for(const [id,time] of [...seen])if(now-time>600000)seen.delete(id);
      if(msgId&&seen.has(msgId))throw new Error('duplicate relay message '+msgId);if(msgId)seen.set(msgId,now);
      const envelope='[lead relay from='+role+' to='+to+' hop='+(hop+1)+' msg_id='+(msgId??'unknown')+']\n'+args.message;
      await ctx.subagents.sendMessage(exec.agent,target.id,[{type:'text',text:envelope}],{signal:exec.signal});
      return 'relayed to '+to+' lead '+target.id+' hop='+(hop+1);
    }
  });
}
