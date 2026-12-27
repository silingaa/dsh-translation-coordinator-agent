import { requireMatchingHost } from './host-layout.js';

export const assertLeadHost=requireMatchingHost;

function sessionQuery(ctx) {
  const query=ctx.get?.('sessionQuery');
  if(typeof query?.observeSession!=='function')throw new Error('DSH sessionQuery is unavailable');
  return query;
}

export async function listLeadChildren(ctx, parentId, signal) {
  signal?.throwIfAborted();
  if (assertLeadHost(ctx)==='legacy') {
    const rows = await ctx.subagents.listChildren(parentId, signal);
    if (!Array.isArray(rows)) throw new Error('DSH child catalog is unavailable');
    signal?.throwIfAborted();
    return rows;
  }
  const observation = await sessionQuery(ctx).observeSession(parentId, {signal});
  try {
    const rows = observation.projections?.values?.subagentCatalog;
    if (!Array.isArray(rows)) throw new Error('DSH child catalog projection is unavailable');
    signal?.throwIfAborted();
    return rows;
  } finally { observation[Symbol.dispose](); }
}

export function startLeadChild(ctx, label, request, signal) {
  signal.throwIfAborted();
  const layout=assertLeadHost(ctx);
  const args = {provider:'spawn',label,signal,delivery:'parent'};
  return ctx.subagents.startActivation(layout === 'legacy' ? {...args,request} : {...request,...args});
}

export async function readLeadEvents(ctx, agent, signal) {
  signal?.throwIfAborted();
  if (assertLeadHost(ctx)==='legacy') return {events:agent.session.snapshotEvents(),throughSeq:agent.session.seq};
  const observation=await sessionQuery(ctx).observeSession(agent.id,{signal,projectionMode:'none'});
  try {
    signal?.throwIfAborted();
    if (!Array.isArray(observation.events)) throw new Error('DSH handoff event history is unavailable');
    // Copy the immutable snapshot while its observation lease is still held.
    return {events:[...observation.events],throughSeq:observation.cursor};
  } finally { observation[Symbol.dispose](); }
}
