import schema from '@deepseek-ai/schemastery';
import { assertLeadHost } from './host-compat.js';
export const name = 'lead-coordinator-mode';
export const inject = ['tools', 'subagents', 'agents', 'tokenMeter'];
export const Config = schema.object({
  reportThresholds: schema.array(schema.number().step(1).min(1)).default([200000,300000,400000,500000,600000,700000,725000,750000,775000]).volatile(),
  handoffDraftFrom: schema.number().step(1).min(1).default(600000).volatile(),
  handoffTrigger: schema.number().step(1).min(1).default(750000).volatile(),
  executorProvider: schema.string().default('').volatile(),
  executorModel: schema.string().default('').volatile(),
  executorEffort: schema.string().default('').volatile(),
  handoffDir: schema.string().default('').volatile()
});

export function apply(ctx, config) {
  assertLeadHost(ctx);
  ctx.provide('leadCoordinatorProfileSettings', {
    execution: () => ({
      provider: config.executorProvider.get().trim(),
      model: config.executorModel.get().trim(),
      reasoningEffort: config.executorEffort.get().trim()
    }),
    handoffDirectory: () => config.handoffDir.get().trim()
  });
  const sent = new WeakMap();
  const queued = new WeakSet();
  ctx.on('session/event', (session) => {
    if (session?.header?.agentPreset !== 'coordinator-lead' || queued.has(session)) return;
    queued.add(session);
    queueMicrotask(async () => {
      queued.delete(session);
      try {
        const pressure = ctx.tokenMeter.contextPressure(session).pressureTokens;
        if (typeof pressure !== 'number') return;
        const previous = sent.get(session) ?? 0;
        const configured = [...config.reportThresholds.get(), config.handoffDraftFrom.get(), config.handoffTrigger.get()];
        const crossed = Array.from(new Set(configured)).sort((a,b) => a-b).filter((n) => n > previous && n <= pressure);
        if (crossed.length === 0) return;
        const lead = ctx.agents.get(session.header.id);
        const parentId = session.header.parentSession;
        if (!lead || !parentId) return;
        const highest = Math.max(...crossed);
        const actions = [];
        if (crossed.some((n) => n >= config.handoffDraftFrom.get())) actions.push('Relay to the lead: prepare or refresh the L2 summary and call lead_capture_handoff.');
        if (highest >= config.handoffTrigger.get()) actions.push('Ask the user for confirmation; do not create a replacement lead before confirmation.');
        if (actions.length === 0) actions.push('Report these thresholds and contextWindow to the user.');
        const current = ctx.tokenMeter.contextPressure(session);
        const notice = 'LEAD_CONTEXT_THRESHOLD\npressureTokens=' + pressure + '\ncontextWindow=' + (current.contextWindow ?? 'unknown') + '\nthresholdsCrossed=' + crossed.join(',') + '\n' + actions.join('\n');
        await ctx.subagents.sendMessage(lead, parentId, [{type:'text', text:notice}], {signal:AbortSignal.timeout(15_000)});
        sent.set(session, pressure);
      } catch (error) {
        ctx.logger.warn('lead context threshold notification failed: %s', String(error?.message ?? error));
      }
    });
  });
}
