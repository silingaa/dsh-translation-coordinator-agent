import schema from '@deepseek-ai/schemastery';
import { applyReaderTools } from './lead-tools.js';
export const name = 'lead-reader-tools';
export const inject = ['tools', 'subagents', 'agents', 'llm'];
export const Config = schema.object({});
const output={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
export function apply(ctx,config){applyReaderTools(ctx,config);ctx.tools.register({name:'lead_list_models',description:'List locally available models and advertised reasoning strengths.',parameters:{type:'object',properties:{}},output,async execute(){const rows=[];for(const provider of await ctx.llm.listProviders())try{for(const model of await ctx.llm.listModels(provider.id))rows.push({provider:provider.id,model:model.id,name:model.name,reasoning:model.reasoning});}catch(error){rows.push({provider:provider.id,error:String(error?.message??error)});}return JSON.stringify(rows);}});}
