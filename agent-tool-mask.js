import { ROLE_TOOLS } from './isolation-policy.js';
import { toolsLayout } from './host-layout.js';

export const name = 'lead-agent-tool-mask';
export const inject = ['tools', 'agents', 'agentPresets'];

// Restrict exact Agent scopes, not preset-generation scopes. The preset's
// execution guard remains the fail-closed backstop during recomposition.
export function apply(ctx) {
  if (toolsLayout(ctx.tools)==='modern') return;
  const masks = new Map();
  let syncing = false;
  let dirty = false;
  let disposed = false;

  function update(agent) {
    const role = ctx.agentPresets.composedPreset(agent.ctx);
    const allowed = Object.hasOwn(ROLE_TOOLS, role) ? ROLE_TOOLS[role] : undefined;
    const previous = masks.get(agent);
    if (!allowed) {
      if (previous) { masks.delete(agent); previous.dispose(); }
      return;
    }
    const known = ctx.tools.view(agent).restrictableNames;
    const names = allowed.filter((name) => known.has(name));
    const signature = JSON.stringify([role, names]);
    if (previous?.signature === signature) return;
    // Install before removing the old mask: intersecting restrictions leave no
    // unmasked interval while switching between coordinator roles.
    const dispose = agent.ctx.tools.restrict({ allow: names });
    masks.set(agent, { signature, dispose });
    previous?.dispose();
  }

  function sync() {
    if (disposed) return;
    if (syncing) { dirty = true; return; }
    syncing = true;
    try {
      do {
        dirty = false;
        const live = new Set(ctx.agents.list());
        for (const [agent, record] of masks) {
          if (!live.has(agent)) { masks.delete(agent); record.dispose(); }
        }
        for (const agent of live) update(agent);
      } while (dirty);
    } finally { syncing = false; }
  }

  // Creation is serial and occurs after preset binding. Throwing here rejects
  // creation rather than publishing an unrestricted coordinator Agent.
  ctx.on('agent/created', ({ agent }) => {
    const role = ctx.agentPresets.composedPreset(agent.ctx);
    if (Object.hasOwn(ROLE_TOOLS, role)) sync();
  });
  // Recomposition emits tools/change after the Agent changes preset. The
  // execution guard protects coordinator roles if a notification fails.
  ctx.on('tools/change', () => {
    try { sync(); } catch (error) {
      ctx.logger.warn('lead tool-mask synchronization failed: %s', String(error));
    }
  });
  ctx.on('agent/disposed', ({ agent }) => {
    const record = masks.get(agent);
    if (record) { masks.delete(agent); record.dispose(); }
  });
  ctx.effect(() => () => {
    disposed = true;
    for (const record of masks.values()) record.dispose();
    masks.clear();
  }, 'lead-agent-tool-mask.cleanup');
  sync();
}
