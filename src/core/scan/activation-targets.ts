import type { RootRuntime } from '../adapters';
import { randomId, samePath } from '../paths';
import type { ConfigState } from '../store';

export interface ActivationTargetParams {
  skillId: string;
  skillName: string;
  agentId: string;
  scopeKey: string;
  targetPath: string;
  root: RootRuntime;
  createdBy: 'app' | 'existing';
  nowIso: string;
}

export function addActivationTarget(state: ConfigState, params: ActivationTargetParams): boolean {
  let record = state.activations.find(
    (item) =>
      item.skillId === params.skillId &&
      item.agentId === params.agentId &&
      item.scopeKey === params.scopeKey,
  );
  let changed = false;
  if (!record) {
    record = {
      id: randomId('act'),
      skillId: params.skillId,
      skillName: params.skillName,
      agentId: params.agentId,
      scopeKey: params.scopeKey,
      targets: [],
      createdAt: params.nowIso,
    };
    state.activations.push(record);
    changed = true;
  }
  if (record.skillName !== params.skillName) {
    record.skillName = params.skillName;
    changed = true;
  }
  if (!record.targets.some((target) => samePath(target.path, params.targetPath))) {
    record.targets.push({
      path: params.targetPath,
      rootPath: params.root.rootPath,
      rootLabel: params.root.label,
      rootScope: params.root.rootScope,
      workspaceId: params.root.workspaceId ?? (params.root.rootScope === 'workspace' ? params.scopeKey : null),
      createdBy: params.createdBy,
      addedAt: params.nowIso,
    });
    changed = true;
  }
  return changed;
}
