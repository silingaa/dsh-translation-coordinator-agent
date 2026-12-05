import schema from '@deepseek-ai/schemastery';
import { applyReaderTools } from './lead-tools.js';
import { readModelCatalogue } from './model-catalogue.js';
export const name = 'lead-reader-tools';
export const inject = ['tools', 'subagents', 'agents', 'llm'];
export const Config = schema.object({});
const output={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
export function apply(ctx,config){applyReaderTools(ctx,config);ctx.tools.register({name:'lead_list_models',description:'List locally available models and advertised reasoning strengths.',parameters:{type:'object',properties:{}},output,async execute(_args,exec){const rows=await readModelCatalogue(ctx.llm,exec?.signal);return JSON.stringify(rows.map(({provider,model,name,reasoning,catalogueError,detailError})=>({provider,model,name,reasoning,error:catalogueError??detailError})));}});}
