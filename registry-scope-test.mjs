// Run under the DSH Node runtime with DSH_MODULES_DIR and DSH_PROFILE_BASE set.
// Uses the installed plugin via DSH's Loader; all Agent scopes are in memory.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export async function run({ modulesDir = process.env.DSH_MODULES_DIR, profileBase = process.env.DSH_PROFILE_BASE } = {}) {
  if (!modulesDir || !profileBase) throw new Error('Set DSH_MODULES_DIR and DSH_PROFILE_BASE');
  const load = (name) => import(pathToFileURL(path.join(modulesDir, '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { default: Loader }, { default: SystemPrompt }, { default: Tools },
    { default: Projections }, { default: Registry }, { createScope, scopeTarget }] = await Promise.all(
      ['cordis', 'cordis-plugin-loader', 'dsh-system-prompt', 'dsh-tools',
        'dsh-session-projection', 'dsh-agent-preset-registry', 'dsh-scope'].map(load));
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(profileBase).href;
  await ctx.plugin(Loader);
  new SystemPrompt(ctx, {});
  new Tools(ctx);
  new Projections(ctx);
  const liveAgents = [];
  ctx.provide('agents', { list: () => liveAgents });
  ctx.provide('llm', {});
  ctx.provide('subagents', {});
  ctx.provide('userQuestions', { ask: async () => ({answers:[]}) });
  ctx.tools.register({
    name: 'pwsh', description: 'inherited execution sentinel',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => ''
  });
  ctx.tools.register({
    name: 'list_agents', description: 'coordination sentinel',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => ''
  });
  await ctx.plugin(Registry, { default: 'scope-test' });
  const registry = ctx.agentPresets;
  await registry.register({ id: 'scope-test', plugins: [{
    id: 'parent-tools', name: new URL('./parent-tools.js',import.meta.url).href,
    config: { leadProvider: 'test', leadModel: 'test', leadEffort: 'high' }
  }] });
  await registry.register({ id: 'scope-test-other', plugins: [] });
  await registry.register({ id: 'scope-test-original', plugins: [
    { id: 'parent-tools', name: new URL('./parent-tools.js',import.meta.url).href, config: { leadProvider: 'test', leadModel: 'test', leadEffort: 'high' } }
  ] });
  const brokenAgent = { id: 'scope-test-original-agent' };
  const brokenScope = createScope(ctx, brokenAgent);
  const agent = { id: 'scope-test-agent' };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  let listenerMask;
  let syncing = false;
  let dirty = false;
  const syncMask = () => {
    if (syncing) { dirty = true; return; }
    syncing = true;
    try {
      do {
        dirty = false;
        const enabled = registry.composedPreset(scope.ctx) === 'scope-test';
        if (enabled && !listenerMask) listenerMask = scope.ctx.tools.restrict({ allow: ['lead_start', 'list_agents'] });
        if (!enabled && listenerMask) { const remove = listenerMask; listenerMask = undefined; remove(); }
      } while (dirty);
    } finally { syncing = false; }
  };
  try {
    await registry.mount(brokenScope.ctx, 'scope-test-original');
    assert(registry.inspectCompositions(brokenScope.ctx).some(x => x.modules.some(m => m.moduleName.endsWith('/parent-tools.js'))), 'parent tools module must be active');
    assert(ctx.tools.schemas(brokenAgent).some(x => x.name === 'lead_start'), 'role tool is visible before Agent mask');
    await registry.mount(scope.ctx, 'scope-test');
    assert(registry.inspectCompositions(scope.ctx).some(x => x.modules.some(m => m.moduleName.endsWith('/parent-tools.js'))), 'real plugin must be active');
    const names = () => ctx.tools.schemas(agent).map(x => x.name);
    assert(names().includes('lead_start') && names().includes('pwsh'));
    const removeMask = scope.ctx.tools.restrict({ allow: ['lead_start', 'list_agents'] });
    assert(names().includes('lead_start') && !names().includes('pwsh'));
    assert.equal(ctx.tools.executable('pwsh', agent), undefined);
    const removeNextMask = scope.ctx.tools.restrict({ allow: ['list_agents'] });
    assert.deepEqual(names(), ['list_agents'], 'overlapping masks intersect');
    removeMask();
    assert.deepEqual(names(), ['list_agents'], 'replacement stays restricted after old mask is removed');
    await registry.recompose(scope.ctx, 'scope-test-other');
    assert(!names().includes('pwsh'), 'agent-owned restriction persists on recompose');
    removeNextMask();
    assert(names().includes('pwsh'), 'explicit disposal restores ordinary preset');
    ctx.on('agent/created', ({ agent: created }) => { if (created === agent) syncMask(); });
    ctx.on('tools/change', () => { if (liveAgents.includes(agent)) syncMask(); });
    liveAgents.push(agent);
    await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent });
    assert(names().includes('pwsh'), 'ordinary preset remains unchanged on create');
    await registry.recompose(scope.ctx, 'scope-test');
    assert(names().includes('lead_start') && !names().includes('pwsh'), 'tools/change installs mask on entry');
    await registry.recompose(scope.ctx, 'scope-test-other');
    assert(names().includes('pwsh') && !names().includes('lead_start'), 'tools/change removes only owned mask on exit');
    await registry.recompose(scope.ctx, 'scope-test');
    assert(names().includes('lead_start') && !names().includes('pwsh'), 'mask reinstalls on re-entry');
    return { passed: true, checks: ['real registry mount', 'Agent role mask', 'active plugin', 'agent-level mask', 'execution denied', 'overlapping masks intersect', 'mask persists on recompose', 'disposal restores', 'synchronous lifecycle prototype'] };
  } finally {
    liveAgents.length = 0;
    if (listenerMask) listenerMask();
    await brokenScope.dispose();
    await scope.dispose();
    await ctx.fiber.dispose();
  }
}
