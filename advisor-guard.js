import { roleGuard } from './isolation-policy.js';
export const name = 'lead-advisor-guard';
export const inject = ['tools'];
export function apply(ctx) { roleGuard(ctx, 'lead-coordinator-advisor'); }
