import { roleGuard } from './isolation-policy.js';

export const name = 'lead-tool-guard';
export const inject = ['tools'];
export function apply(ctx) {
  roleGuard(ctx, 'coordinator-lead');
}

export const readerName = 'lead-reader-tool-guard';
export function applyReader(ctx) {
  roleGuard(ctx, 'coordinator-lead-reader');
}
