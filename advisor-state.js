// Per-lead advisor preferences and replacement locks for this DSH process.
// Symbol.for shares the state across duplicate imports/HMR in the same JS realm.
// This is still volatile across a full process restart and is not cross-process storage.
const key=Symbol.for('dsh.lead-coordinator-mode.advisor-state');
const state=globalThis[key]??(globalThis[key]={advisorSettings:new Map(),advisorChangeLocks:new Set()});
export const advisorSettings=state.advisorSettings;
export const advisorChangeLocks=state.advisorChangeLocks;
