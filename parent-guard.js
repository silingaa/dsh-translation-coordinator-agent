import { roleGuard } from './isolation-policy.js';

export const name = 'lead-parent-tool-guard';
export const inject = ['tools'];
export function apply(ctx) {
  roleGuard(ctx, 'coordinator-translator');
}
