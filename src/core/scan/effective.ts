import fs from 'node:fs/promises';
import type {
  ActivationView,
  EffectiveCell,
  EffectiveIndex,
  EffectivePresence,
  EffectiveStatus,
  EffectiveVia,
} from '@shared/contracts';
import { getRootsForContext, type AgentRuntime } from '../adapters';
import { pathKey, samePath } from '../paths';
import type { WorkspaceRecord } from '../store';
import { SCOPE_GLOBAL, type Claim } from './claims';
import {
  inspectLinkedDirectory,
  inspectPlainDirectory,
  loadRootEntries,
  type DirInspection,
  type RootEntryInfo,
} from './inspection';

export interface EffectiveContext {
  display: (input: string) => string;
}

export async function computeEffective(
  claims: Claim[],
  adapters: AgentRuntime[],
  workspaces: WorkspaceRecord[],
  activationViews: ActivationView[],
  rootCache: Map<string, Map<string, RootEntryInfo>>,
  context: EffectiveContext,
): Promise<EffectiveIndex> {
  const { display } = context;
  const effective: EffectiveIndex = {};
  const scopeKeys = [SCOPE_GLOBAL, ...workspaces.map((workspace) => workspace.id)];
  const directoryInspectionCache = new Map<string, DirInspection>();
  const linkedInspectionCache = new Map<string, DirInspection>();
  const activationBySkillAgent = new Map<string, ActivationView[]>();
  for (const view of activationViews) {
    const key = `${view.skillId}\u0000${view.agentId}`;
    const list = activationBySkillAgent.get(key);
    if (list) list.push(view);
    else activationBySkillAgent.set(key, [view]);
  }

  const inspectDirectory = async (dir: string): Promise<DirInspection> => {
    const cached = directoryInspectionCache.get(pathKey(dir));
    if (cached) return cached;
    const result = await inspectPlainDirectory(dir);
    directoryInspectionCache.set(pathKey(dir), result);
    return result;
  };
  const inspectLinked = async (targetPath: string): Promise<DirInspection> => {
    const cached = linkedInspectionCache.get(pathKey(targetPath));
    if (cached) return cached;
    const result = await inspectLinkedDirectory(targetPath);
    linkedInspectionCache.set(pathKey(targetPath), result);
    return result;
  };

  for (const claim of claims) {
    const copies = claim.copies;
    const skillCells: Record<string, Record<string, EffectiveCell>> = {};
    effective[claim.id] = skillCells;
    for (const agent of adapters) {
      const agentCells: Record<string, EffectiveCell> = {};
      skillCells[agent.id] = agentCells;
      const relationViews = activationBySkillAgent.get(`${claim.id}\u0000${agent.id}`) ?? [];
      for (const scopeKey of scopeKeys) {
        const roots = getRootsForContext(agent, scopeKey, workspaces);
        const presences: EffectivePresence[] = [];
        for (const root of roots) {
          const entries = await loadRootEntries(root.rootPath, rootCache);
          const entry = entries.get(claim.name);
          if (!entry) continue;
          const base = {
            path: entry.path,
            displayPath: display(entry.path),
            rootPath: root.rootPath,
            rootTemplate: root.template,
            rootLabel: root.label,
            rootScope: root.rootScope,
            workspaceId: root.workspaceId,
            rank: root.rank,
            matchesHome: false,
          } as const;
          if (entry.isSymbolicLink) {
            let real: string | null = null;
            try {
              real = await fs.realpath(entry.path);
            } catch {
              real = null;
            }
            if (!real) {
              presences.push({ ...base, kind: 'broken-link', detail: '链接目标不存在。' });
              continue;
            }
            const matchedCopy = copies.find((copy) => samePath(real, copy.homeRealPath));
            if (matchedCopy) {
              presences.push({
                ...base,
                kind: 'projection',
                matchesHome: true,
                matchedCopyPath: matchedCopy.homePath,
              });
              continue;
            }
            let targetStat;
            try {
              targetStat = await fs.stat(real);
            } catch {
              targetStat = null;
            }
            if (!targetStat || !targetStat.isDirectory()) {
              presences.push({ ...base, kind: 'blocker', detail: '同名链接指向的不是目录。' });
              continue;
            }
            const inspection = await inspectLinked(entry.path);
            if (inspection.kind === 'skill') {
              presences.push({
                ...base,
                kind: 'unmanaged-skill',
                occupantName: inspection.definition?.name,
                detail: `同名链接指向其他位置：${display(real)}`,
              });
            } else if (inspection.kind === 'invalid') {
              presences.push({
                ...base,
                kind: 'blocker',
                detail: `同名链接指向无效技能：${inspection.reason ?? 'SKILL.md 不合法'}`,
              });
            } else {
              presences.push({
                ...base,
                kind: 'blocker',
                detail: inspection.reason ?? '同名链接指向不可用的目录。',
              });
            }
          } else if (entry.isDirectory) {
            const matchedCopy = copies.find(
              (copy) => samePath(entry.path, copy.homeRealPath) || samePath(entry.path, copy.homePath),
            );
            if (matchedCopy) {
              presences.push({
                ...base,
                kind: 'native',
                matchesHome: true,
                matchedCopyPath: matchedCopy.homePath,
              });
              continue;
            }
            const inspection = await inspectDirectory(entry.path);
            if (inspection.kind === 'skill') {
              presences.push({
                ...base,
                kind: 'unmanaged-skill',
                occupantName: inspection.definition?.name,
                detail: `同名目录（未纳管）：${display(entry.path)}`,
              });
            } else if (inspection.kind === 'invalid') {
              presences.push({
                ...base,
                kind: 'blocker',
                detail: `同名目录不是合法技能：${inspection.reason ?? 'SKILL.md 不合法'}`,
              });
            } else {
              presences.push({ ...base, kind: 'blocker', detail: '同名目录不含 SKILL.md，占用了启用位置。' });
            }
          } else {
            presences.push({ ...base, kind: 'blocker', detail: '同名文件占用了启用位置。' });
          }
        }
        const winner = presences.find(
          (presence) =>
            presence.kind === 'projection' ||
            presence.kind === 'native' ||
            presence.kind === 'unmanaged-skill',
        );
        const blockers = presences.filter(
          (presence) => presence.kind === 'blocker' || presence.kind === 'broken-link',
        );
        let visible = false;
        let status: EffectiveStatus = 'not-visible';
        let via: EffectiveVia = 'none';
        let note = '';
        let shadowedBy: EffectivePresence | undefined;

        if (winner?.matchesHome) {
          visible = true;
          status = 'available';
          via = winner.kind === 'native' ? 'native' : winner.rootScope === 'global' ? 'global' : 'workspace';
          if (via === 'global') {
            note = scopeKey === SCOPE_GLOBAL ? '全局投影已验证，对所有工作区生效。' : '由全局投影生效，作用于所有工作区。';
          } else if (via === 'workspace') {
            note = '由本工作区的项目级投影生效。';
          } else {
            note = '技能本体直接位于该 Agent 的扫描根目录中（原生可见）。';
          }
        } else if (winner) {
          status = 'shadowed';
          via = 'other';
          shadowedBy = winner;
          note = `${agent.name} 会先读取自己目录里的同名技能 ${claim.name}（${winner.displayPath}）。SkillShelf 里的 ${claim.name}（${display(claim.homePath)}）在 ${agent.name} 里不会生效。要让 SkillShelf 里的 ${claim.name} 生效，请先把 ${winner.displayPath} 改名或移走。`;
        } else {
          const relevant = relationViews.filter((view) =>
            scopeKey === SCOPE_GLOBAL
              ? view.scopeKey === SCOPE_GLOBAL
              : view.scopeKey === scopeKey || view.scopeKey === SCOPE_GLOBAL,
          );
          const unhealthy = relevant.some((view) => view.status !== 'active');
          if (unhealthy) {
            status = 'inconsistent';
            note = '已记录的启用链接被占用或被替换；可以点“重试投影”重新建立。';
          } else if (blockers.length > 0) {
            status = 'blocked';
            note = `无法启用：${blockers[0]!.displayPath} 已被占用（${blockers[0]!.detail ?? '同名项占位'}）。要让 SkillShelf 里的 ${claim.name}（${display(claim.homePath)}）生效，请先把 ${blockers[0]!.displayPath} 改名或移走。`;
          } else {
            status = 'not-visible';
            note = scopeKey === SCOPE_GLOBAL ? '未在全局启用。' : '未在此工作区启用。';
          }
        }
        agentCells[scopeKey] = {
          visible,
          status,
          via,
          ...(winner ? { winner } : {}),
          ...(shadowedBy ? { shadowedBy } : {}),
          presences,
          note,
        };
      }
    }
  }
  return effective;
}
