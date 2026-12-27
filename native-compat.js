import schema from '@deepseek-ai/schemastery';
import { ROLE_TOOLS } from './isolation-policy.js';
import { requireMatchingHost } from './host-layout.js';

export const name='lead-native-compat';
export const inject=['loader','tools','subagents'];
const worker='lead-executor';
const legacyNative=new Set(['coordinator-translator','coordinator-lead','lead-coordinator-advisor']);
export const Config=schema.object({role:schema.string().required()});

export async function apply(ctx,{role}) {
  if(role!==worker&&!Object.hasOwn(ROLE_TOOLS,role))throw new Error('Unknown Lead tool role '+role);
  const layout=requireMatchingHost(ctx);
  if(layout==='legacy'&&!legacyNative.has(role))return;
  const specifier=layout==='legacy'?'@deepseek-ai/dsh-tool-executor-native':'@deepseek-ai/dsh-tool-registry-native';
  const tree=ctx.fiber.entry?.parent.tree;
  if(!tree)throw new Error('Lead native adapter requires a preset Loader entry');
  // Resolve with this preset's host Loader, then attach beneath this fiber.
  // Never fall back to the global executor or load the other backend on error.
  const plugin=ctx.loader.unwrapExports(await tree.import(specifier));
  const config=layout==='modern'&&role!==worker?{allow:[...ROLE_TOOLS[role]]}:{};
  await ctx.plugin(plugin,config);
}
