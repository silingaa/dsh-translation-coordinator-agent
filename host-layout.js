// The tools registry and child activation protocol must agree. Do not retry an
// activation in another shape: a backend may already have admitted the child.
export function toolsLayout(tools) {
  const modern=typeof tools.setRoot==='function';
  const legacy=typeof tools.setExecutor==='function';
  if(modern===legacy)throw new Error('Unknown DSH tool registry generation');
  return modern?'modern':'legacy';
}

export function requireMatchingHost(ctx) {
  const layout=toolsLayout(ctx.tools);
  if(typeof ctx.subagents.startActivation!=='function'||(typeof ctx.subagents.listChildren==='function')!==(layout==='legacy')) {
    throw new Error('DSH tool registry and child activation generations do not match');
  }
  return layout;
}
