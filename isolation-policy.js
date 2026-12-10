// Role capability lists shared by schema masking and execution guards.
// No private scope symbols or machine-specific paths are required.
export const ROLE_TOOLS = Object.freeze({
  'lead-coordinator-advisor': Object.freeze([]),
  'coordinator-translator': Object.freeze([
    'lead_choose_model', 'lead_start', 'lead_routes', 'lead_list', 'lead_set_model', 'lead_change_advisor', 'lead_send',
    'list_agents', 'send_message', 'interrupt_agent',
    'ask_user_question', 'schedule_create', 'schedule_list', 'schedule_view',
    'schedule_edit', 'get_goal', 'create_goal', 'update_goal', 'skill'
  ]),
  'coordinator-lead': Object.freeze([
    'lead_execute', 'lead_consult', 'lead_list_models',
    'lead_capture_handoff', 'lead_request_advisor_change', 'lead_send', 'list_agents', 'send_message', 'interrupt_agent',
    'todo_write', 'web_search', 'web_fetch', 'skill'
  ]),
  'coordinator-lead-reader': Object.freeze([
    'read', 'glob', 'grep', 'lead_consult', 'lead_request_advisor_change',
    'lead_list_models', 'lead_send', 'list_agents', 'send_message', 'web_search', 'skill'
  ])
});


// This is a role capability policy, not a sandbox against code running in the
// same process. Installed DSH plugins are assumed trusted.
export function roleGuard(ctx, role) {
  const allowed = new Set(ROLE_TOOLS[role] ?? []);
  return ctx.tools.guard((exec) => allowed.has(exec.name) ? undefined : 'Tool unavailable in this coordinator role');
}
