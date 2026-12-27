// Fault-injection unit test for the candidate mask watcher.
import assert from 'node:assert/strict';
import { apply } from './agent-tool-mask.js';

export async function run() {
  const listeners = new Map();
  const emit = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn(payload); };
  const emitAsync = async (name, payload) => { for (const fn of listeners.get(name) ?? []) await fn(payload); };
  const live = [];
  const known = new Set(['lead_start','list_agents','pwsh']);
  const warnings = [];
  let currentRole = 'coordinator-translator';
  let failNextRestrict = false;
  let cleanup;
  const active = new Set();
  const agent = { id:'a', ctx:{ tools:{ restrict({allow}) {
    if (failNextRestrict) { failNextRestrict = false; throw new Error('injected restriction failure'); }
    const record = { allow: [...allow] }; active.add(record); emit('tools/change');
    return () => { active.delete(record); emit('tools/change'); };
  } } } };
  const ctx = {
    agents:{list:()=>live}, agentPresets:{composedPreset:()=>currentRole, acquireScope:async()=>{ throw new Error('no registry in fault unit'); }},
    tools:{setExecutor(){},view:()=>({restrictableNames:known})}, logger:{warn:(...args)=>warnings.push(args)},
    on(name, fn) { const list=listeners.get(name) ?? []; list.push(fn); listeners.set(name,list); },
    effect(fn) { cleanup=fn(); }
  };
  apply(ctx);
  live.push(agent);
  failNextRestrict = true;
  await assert.rejects(() => emitAsync('agent/created', {agent}), /injected restriction failure/, 'creation listener fails closed');
  assert.equal(active.size, 0);
  await emitAsync('agent/created', {agent});
  assert.equal(active.size, 1);
  assert.deepEqual([...active][0].allow, ['lead_start','list_agents']);
  known.add('send_message');
  const warningBaseline = warnings.length;
  failNextRestrict = true;
  emit('tools/change');
  assert(warnings.length > warningBaseline, 'failed synchronization is reported');
  assert.equal(active.size, 1, 'existing restriction survives failed replacement');
  assert(![...active][0].allow.includes('send_message'));
  emit('tools/change');
  assert.equal(active.size, 1, 'subsequent notification retries replacement');
  assert([...active][0].allow.includes('send_message'));
  currentRole = 'ordinary';
  emit('tools/change');
  assert.equal(active.size, 0, 'leaving role removes only owned restriction');
  currentRole = 'coordinator-translator';
  emit('tools/change');
  assert.equal(active.size, 1);
  cleanup();
  assert.equal(active.size, 0, 'watcher cleanup removes masks');
  emit('tools/change');
  assert.equal(active.size, 0, 'cleanup prevents reinstallation');
  return {passed:true, checks:['creation failure propagates','failed replacement retains old mask','failure warning','later notification retries','leave role cleanup','unload reentry protection']};
}
