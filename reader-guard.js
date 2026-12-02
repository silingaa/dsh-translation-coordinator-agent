import { roleGuard } from './isolation-policy.js';
export const name='lead-reader-tool-guard';
export const inject=['tools'];
export function apply(ctx){roleGuard(ctx,'coordinator-lead-reader');}
