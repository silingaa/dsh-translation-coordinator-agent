// The host's listModels is a directory, not the source of model capabilities.
// End the window request even if an adapter ignores cancellation.
async function untilAbort(start, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    const stopped = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
    });
    return await Promise.race([stopped,Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return start();
    })]);
  } finally { signal.removeEventListener('abort',abort); }
}

export async function readModelCatalogue(llm, signal, {timeoutMs=15_000, listTimeoutMs=4_000}={}) {
  signal?.throwIfAborted();
  const budget = AbortSignal.timeout(timeoutMs);
  const lookup = signal ? AbortSignal.any([signal,budget]) : budget;
  const providers = await untilAbort(()=>llm.listProviders(),lookup);
  const rows = [];
  for (const {id:provider} of providers) {
    signal?.throwIfAborted();
    let models;
    try { models = await untilAbort(()=>llm.listModels(provider),AbortSignal.any([lookup,AbortSignal.timeout(listTimeoutMs)])); }
    catch (error) {
      signal?.throwIfAborted();
      rows.push({provider,catalogueError:String(error?.message ?? error)});
      continue;
    }
    for (const {id:model,name} of models) rows.push({id:provider+'/'+model,provider,model,name});
  }
  // Preserve host ordering and bound adapter work across all providers.
  let cursor = 0;
  await Promise.all(Array.from({length:Math.min(rows.length,6)}, async () => {
    while (cursor < rows.length) {
      signal?.throwIfAborted();
      const row = rows[cursor++];
      if (row.catalogueError!==undefined) continue;
      try {
        const {reasoning} = await untilAbort(()=>llm.resolveModelInfo(row.provider,row.model,lookup),lookup);
        row.reasoning = reasoning;
        row.reasoningEfforts = (reasoning?.efforts ?? []).map(e=>e.id);
        row.defaultEffort = reasoning?.defaultEffort;
      } catch (error) {
        signal?.throwIfAborted();
        row.detailError = String(error?.message ?? error);
      }
    }
  }));
  signal?.throwIfAborted();
  return rows;
}

export function usableModels(rows) {
  return rows.filter(row=>row.reasoningEfforts!==undefined);
}

export function modelChoices(models) {
  return models.map(model=>({
    label:model.id,
    description:model.name+'；'+(model.reasoningEfforts.length
      ? '支持强度：'+model.reasoningEfforts.join('、')+(model.reasoningEfforts.length===1?'（唯一可选）':'')
      : '未声明可选强度，确认后使用适配器默认值')
  }));
}

export function catalogueNotice(rows) {
  const failures = rows.filter(row=>row.detailError!==undefined).length;
  const unavailable = rows.filter(row=>row.catalogueError!==undefined).length;
  return [failures?'有 '+failures+' 个模型的详情查询失败，暂不列出。':'',unavailable?'有 '+unavailable+' 个渠道的模型列表查询失败。':''].join('');
}
