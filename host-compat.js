import { hostLayout } from './host-layout.js';

export function assertLeadHost(ctx) {
  const isLegacy = typeof ctx.subagents.listChildren === 'function';
  if (isLegacy !== (hostLayout === 'legacy')) throw new Error('Lead package does not match this DSH host. Install the matching archive.');
  if (!isLegacy && typeof ctx.get?.('sessionQuery')?.observeSession !== 'function') throw new Error('DSH sessionQuery is unavailable');
}

export async function listLeadChildren(ctx, parentId, signal) {
  signal?.throwIfAborted();
  assertLeadHost(ctx);
  if (hostLayout === 'legacy') {
    const rows = await ctx.subagents.listChildren(parentId, signal);
    if (!Array.isArray(rows)) throw new Error('DSH child catalog is unavailable');
    signal?.throwIfAborted();
    return rows;
  }
  const observation = await ctx.get('sessionQuery').observeSession(parentId, {signal});
  try {
    const rows = observation.projections?.values?.subagentCatalog;
    if (!Array.isArray(rows)) throw new Error('DSH child catalog projection is unavailable');
    signal?.throwIfAborted();
    return rows;
  } finally { observation[Symbol.dispose](); }
}

export function startLeadChild(ctx, label, request, signal) {
  signal.throwIfAborted();
  assertLeadHost(ctx);
  const args = {provider:'spawn',label,signal,delivery:'parent'};
  return ctx.subagents.startActivation(hostLayout === 'legacy' ? {...args,request} : {...request,...args});
}

export async function readLeadEvents(ctx, agent, signal) {
  signal?.throwIfAborted();
  if (hostLayout === 'legacy') return {events:agent.session.snapshotEvents(),throughSeq:agent.session.seq};
  assertLeadHost(ctx);
  const observation=await ctx.get('sessionQuery').observeSession(agent.id,{signal,projectionMode:'none'});
  try {
    signal?.throwIfAborted();
    if (!Array.isArray(observation.events)) throw new Error('DSH handoff event history is unavailable');
    // Copy the immutable snapshot while its observation lease is still held.
    return {events:[...observation.events],throughSeq:observation.cursor};
  } finally { observation[Symbol.dispose](); }
}
