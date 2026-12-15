import {
  effortLevels,
  isModelId,
  selectionFor,
  speedLevels,
  type Catalog,
  type Selection,
} from '../../packages/protocol/jobs.js';
export { selectionFor, preferredEffort, type Selection } from '../../packages/protocol/jobs.js';

// Refreshing the device catalog must keep any still-valid manual choices.
export function refreshSelection(catalog: Catalog, current?: Selection) {
  if (!current || !Object.hasOwn(catalog.agents, current.agent)) return selectionFor(catalog);
  const { agent, model, fromCatalog } = current;
  // Don't promote a retired Codex catalog entry into a user-entered custom ID.
  if (agent === 'codex' && fromCatalog && !catalog.agents[agent].models.includes(model))
    return selectionFor(catalog, agent, { permission: current.permission });
  return selectionFor(catalog, agent, current);
}

const sources: Record<string, string> = {
  'app-server': 'Codex 可用模型',
  installed: '本机已安装',
  aliases: '模型别名',
  environment: '本机设置',
  catalog: '客户端目录',
  acp: 'Antigravity · ACP',
  unavailable: '未获取到模型目录',
};

export function selectionDetails(activeCatalog: Catalog | undefined, activeSelection: Selection) {
  const { agent, permission } = activeSelection;
  const model = activeSelection.model.trim();
  const entry =
    activeCatalog && Object.hasOwn(activeCatalog.agents, agent)
      ? activeCatalog.agents[agent]
      : undefined;
  const modes = entry?.permission_modes ?? [];
  const permissionReady = modes.length ? !!permission && modes.includes(permission) : agent !== 'codex';
  const missingInstall = agent === 'ollama' && !entry?.models.includes(model);
  const validModel = isModelId(model) && !missingInstall;
  const values = entry && validModel ? effortLevels(agent, entry, model) : [];
  const speeds = entry && validModel ? speedLevels(entry, model) : [];
  const effort = values.includes(activeSelection.effort) ? activeSelection.effort : '';
  const sourceLabel = sources[entry?.source || ''];
  const warning =
    model && !validModel
      ? missingInstall
        ? '请选择已安装的 Ollama 模型'
        : '请填写具体的模型 ID'
      : activeSelection.effort && !effort
        ? '当前模型不支持此前的强度'
        : '';
  const notes = [entry?.supports_steer ? '支持运行中追加指令' : entry?.streaming && '支持实时流式输出']
    .filter(Boolean)
    .join(' · ');

  return {
    agent,
    permission,
    model,
    entry,
    modes,
    permissionReady,
    validModel,
    values,
    effort,
    speeds,
    speed: activeSelection.speed,
    sourceLabel,
    warning,
    notes,
    ready: !!entry && permissionReady && validModel && (!values.length || !!effort),
  };
}
