import { agyVariant, effortLevels, initialPermission, isModelId } from '../../packages/protocol/jobs.js';
import type { Catalog, Job } from './types';

export type Selection = {
  agent: string;
  model: string;
  effort: string;
  permission?: string;
  fromCatalog?: boolean;
};

export function preferredEffort(levels: string[]) {
  return (
    ['high', 'medium', 'low', 'on'].find((level) => levels.includes(level)) ??
    levels.find((level) => !['none', 'off', 'persistent'].includes(level)) ??
    levels[0] ??
    ''
  );
}

export function selectionFor(
  catalog?: Catalog,
  agent = Object.keys(catalog?.agents ?? {})[0] ?? '',
  selected?: Pick<Job, 'model' | 'effort' | 'permission'>,
): Selection {
  const entry = catalog?.agents[agent];
  const id = selected?.model || entry?.models.find(isModelId) || '';
  const variant = agent === 'agy' ? agyVariant(id, entry?.model_efforts) : undefined;
  const model = variant?.model ?? id;
  const effort = variant?.effort ?? selected?.effort ?? '';
  const modes = entry?.permission_modes ?? [];
  const permission =
    selected?.permission && modes.includes(selected.permission)
      ? selected.permission
      : initialPermission(modes);
  if (!entry || !isModelId(model)) return { agent, model, effort, permission };
  const levels = effortLevels(agent, entry, model);
  return {
    agent,
    model,
    permission,
    effort: levels.includes(effort) ? effort : preferredEffort(levels),
    fromCatalog: entry.models.includes(model),
  };
}

// Refreshing the device catalog must keep any still-valid manual choices.
export function refreshSelection(catalog: Catalog, current?: Selection) {
  if (!current || !Object.hasOwn(catalog.agents, current.agent)) return selectionFor(catalog);
  const { agent, model, fromCatalog } = current;
  // Don't promote a retired Codex catalog entry into a user-entered custom ID.
  if (agent === 'codex' && fromCatalog && !catalog.agents[agent].models.includes(model))
    return selectionFor(catalog, agent, { permission: current.permission });
  return selectionFor(catalog, agent, current);
}
