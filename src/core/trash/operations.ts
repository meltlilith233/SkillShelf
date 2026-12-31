import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  DeleteTrashEntryRequest,
  MutationResult,
  RestoreTrashEntryRequest,
  Snapshot,
} from '@shared/contracts';
import { AppError, errorMessage } from '../errors';
import { ensureDir, removeManagedHome } from '../fs-ops';
import {
  isSameOrInside,
  isStrictlyInside,
  localSkillId,
  samePath,
  workspaceSkillId,
} from '../paths';
import { applyRelocationPlan, type RelocationStep } from '../relocation-sequence';
import { SCOPE_GLOBAL } from '../scan/claims';
import { inspectPlainDirectory } from '../scan/inspection';
import type { ConfigState } from '../store';

export interface TrashDeps {
  state: ConfigState;
  trashDir: string;
  dataDir: string;
  libraryDir: string;
  now: () => Date;
  display: (input: string) => string;
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
  reconcile(): Promise<Snapshot>;
  currentSnapshot(): Snapshot | null;
  markPendingDirty(): void;
  rollbackRelocations(moves: RelocationStep[]): Promise<string[]>;
}

function restoredManagedLocation(
  libraryDir: string,
  real: string,
): { kind: 'local'; ownerScope: string } | { kind: 'workspace'; ownerScope: string } | null {
  if (isStrictlyInside(path.join(libraryDir, 'local'), real)) {
    return { kind: 'local', ownerScope: SCOPE_GLOBAL };
  }
  const workspaceRoot = path.join(libraryDir, 'workspaces');
  if (isStrictlyInside(workspaceRoot, real)) {
    const rel = path.relative(workspaceRoot, real).split(path.sep);
    if (rel.length >= 2 && rel[0]) return { kind: 'workspace', ownerScope: rel[0] };
  }
  return null;
}

export async function runRestoreTrashEntry(
  deps: TrashDeps,
  input: RestoreTrashEntryRequest,
): Promise<MutationResult> {
  if (!input || typeof input.entryId !== 'string' || input.entryId.trim().length === 0) {
    throw new AppError('VALIDATION', '恢复回收站项目参数不合法。');
  }
  return deps.enqueue(async () => {
    const snapshotBefore = deps.currentSnapshot();
    if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
    const entry = deps.state.trash.find((item) => item.id === input.entryId);
    if (!entry) throw new AppError('NOT_FOUND', '回收站里找不到这一项，可能已被恢复或彻底删除。');
    interface RestoreTarget {
      originalHomePath: string;
      trashPath: string;
      sourceReal?: string;
    }
    const targets: RestoreTarget[] = [
      { originalHomePath: entry.originalHomePath, trashPath: entry.trashPath },
      ...(entry.extraCopies ?? []).map((copy) => ({
        originalHomePath: copy.originalHomePath,
        trashPath: copy.trashPath,
      })),
    ];
    const trashRootReal = await fs.realpath(deps.trashDir).catch(() => path.resolve(deps.trashDir));
    for (const target of targets) {
      if (!isStrictlyInside(deps.trashDir, target.trashPath)) {
        throw new AppError('FS_ERROR', '回收站项目路径不合法，无法恢复。');
      }
      const entryStat = await fs.lstat(target.trashPath).catch(() => null);
      if (!entryStat || !entryStat.isDirectory()) {
        throw new AppError('NOT_FOUND', '回收站里的技能目录已不存在，只能彻底删除这项记录。');
      }
      const sourceReal = await fs.realpath(target.trashPath).catch(() => null);
      if (!sourceReal || !isStrictlyInside(trashRootReal, sourceReal)) {
        throw new AppError('FS_ERROR', '回收站项目目录不在回收站范围内，拒绝恢复。');
      }
      target.sourceReal = sourceReal;
    }
    if (entry.ownerScope !== SCOPE_GLOBAL && !deps.state.workspaces.some((item) => item.id === entry.ownerScope)) {
      throw new AppError('CONFLICT', '这项技能所属的工作区已移除，无法恢复到技能库；可以彻底删除。');
    }
    for (const target of targets) {
      const existingTarget = await fs.lstat(target.originalHomePath).catch(() => null);
      if (existingTarget) {
        throw new AppError(
          'CONFLICT',
          `原位置 ${deps.display(target.originalHomePath)} 已被占用，请先移走其中的内容后再恢复。`,
        );
      }
    }
    const conflict = snapshotBefore.skills.find(
      (item) => item.name === entry.name && item.ownerScope === entry.ownerScope,
    );
    if (conflict) {
      throw new AppError('CONFLICT', `技能库中已有同名技能「${entry.name}」，请先重命名或移除它后再恢复。`);
    }
    for (const target of targets) {
      const parent = path.dirname(target.originalHomePath);
      const parentStat = await fs.stat(parent).catch(() => null);
      if (!parentStat || !parentStat.isDirectory()) {
        if (isSameOrInside(deps.dataDir, target.originalHomePath)) await ensureDir(parent);
        else throw new AppError('CONFLICT', `原目录 ${deps.display(parent)} 已不存在，无法恢复；可以彻底删除。`);
      }
    }
    const relocation = await applyRelocationPlan(
      targets.map((target) => ({ sourceDir: target.sourceReal!, targetDir: target.originalHomePath })),
    );
    const moved: RestoreTarget[] = targets.slice(0, relocation.completed.length);
    if (relocation.failure) {
      const error = relocation.failure.error;
      const rollbackFailures = await deps.rollbackRelocations(
        moved.map((target) => ({ sourceDir: target.originalHomePath, targetDir: target.sourceReal! })),
      );
      if (rollbackFailures.length > 0) {
        throw new AppError(
          'FS_ERROR',
          `恢复未完成：${errorMessage(error)}；部分目录未能放回回收站（${rollbackFailures.join('；')}），请刷新回收站确认后再试。`,
        );
      }
      throw new AppError('FS_ERROR', `恢复未完成：${errorMessage(error)}`);
    }
    const nowIso = deps.now().toISOString();
    for (const [index, target] of targets.entries()) {
      const restoredReal = await fs.realpath(target.originalHomePath).catch(() => target.originalHomePath);
      const managed = restoredManagedLocation(deps.libraryDir, restoredReal);
      if (!managed) continue;
      const inspection = await inspectPlainDirectory(restoredReal);
      if (inspection.kind !== 'skill' || !inspection.definition) continue;
      const definition = inspection.definition;
      const invocation = {
        modelInvocable: definition.invocation.modelInvocable,
        userInvocable: definition.invocation.userInvocable,
        note: definition.invocation.note,
      };
      const primary = index === 0 && managed.ownerScope === entry.ownerScope;
      if (managed.kind === 'local') {
        const naturalId = localSkillId(restoredReal);
        const recordId = primary ? entry.skillId : naturalId;
        deps.state.localSkills = deps.state.localSkills.filter(
          (item) => item.id !== recordId && !samePath(item.homePath, restoredReal),
        );
        deps.state.localSkills.push({
          id: recordId,
          ...(primary ? {} : { skillId: entry.skillId }),
          name: definition.name,
          description: definition.description,
          homePath: restoredReal,
          invocation,
          createdAt: entry.removedAt,
          updatedAt: nowIso,
        });
      } else {
        const naturalId = workspaceSkillId(managed.ownerScope, restoredReal);
        const recordId = primary ? entry.skillId : naturalId;
        deps.state.managedWorkspaceSkills = deps.state.managedWorkspaceSkills.filter(
          (item) => item.id !== recordId && !samePath(item.homePath, restoredReal),
        );
        deps.state.managedWorkspaceSkills.push({
          id: recordId,
          ...(primary ? {} : { skillId: entry.skillId }),
          ownerScope: managed.ownerScope,
          name: definition.name,
          description: definition.description,
          homePath: restoredReal,
          invocation,
          createdAt: entry.removedAt,
          updatedAt: nowIso,
        });
      }
    }
    deps.state.trash = deps.state.trash.filter((item) => item.id !== entry.id);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    const restoredPaths = targets.map((target) => target.originalHomePath);
    const found = snapshot.skills.find(
      (item) =>
        item.name === entry.name &&
        item.copies.some((copy) => restoredPaths.some((p) => samePath(copy.path, p))),
    );
    const shown = deps.display(restoredPaths[0]!);
    const countNote = targets.length > 1 ? `（共 ${targets.length} 个目录）` : '';
    const message = found
      ? `已把「${entry.name}」恢复到 ${shown}${countNote}，重新纳入技能库；之前的启用关系不会自动恢复。`
      : `已把「${entry.name}」的目录恢复到 ${shown}${countNote}，但当前扫描没有在技能库中发现它；请检查后再重新扫描。`;
    return { snapshot, message };
  });
}

export async function runDeleteTrashEntry(
  deps: TrashDeps,
  input: DeleteTrashEntryRequest,
): Promise<MutationResult> {
  if (!input || typeof input.entryId !== 'string' || input.entryId.trim().length === 0) {
    throw new AppError('VALIDATION', '删除回收站项目参数不合法。');
  }
  return deps.enqueue(async () => {
    const entry = deps.state.trash.find((item) => item.id === input.entryId);
    if (!entry) throw new AppError('NOT_FOUND', '回收站里找不到这一项，可能已被恢复或彻底删除。');
    const trashPaths = [
      entry.trashPath,
      ...(entry.extraCopies?.map((copy) => copy.trashPath) ?? []),
    ];
    const trashRootReal = await fs.realpath(deps.trashDir).catch(() => path.resolve(deps.trashDir));
    for (const trashPath of trashPaths) {
      if (!isStrictlyInside(deps.trashDir, trashPath)) {
        throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
      }
      const stat = await fs.lstat(trashPath).catch(() => null);
      if (stat && !stat.isDirectory()) {
        throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
      }
      if (stat) {
        const entryReal = await fs.realpath(trashPath).catch(() => null);
        if (!entryReal || !isStrictlyInside(trashRootReal, entryReal)) {
          throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
        }
      }
    }
    for (const trashPath of trashPaths) {
      const stat = await fs.lstat(trashPath).catch(() => null);
      if (stat) await removeManagedHome(deps.trashDir, trashPath);
    }
    deps.state.trash = deps.state.trash.filter((item) => item.id !== entry.id);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return { snapshot, message: `已彻底删除「${entry.name}」的回收站目录，无法恢复。` };
  });
}

export async function runEmptyTrash(deps: TrashDeps): Promise<MutationResult> {
  return deps.enqueue(async () => {
    const entries = [...deps.state.trash];
    if (entries.length === 0) {
      const snapshot = deps.currentSnapshot() ?? (await deps.reconcile());
      return { snapshot, message: '回收站已经是空的。' };
    }
    const removedIds = new Set<string>();
    const failedIds = new Set<string>();
    const failures: string[] = [];
    for (const entry of entries) {
      const trashPaths = [
        entry.trashPath,
        ...(entry.extraCopies?.map((copy) => copy.trashPath) ?? []),
      ];
      if (trashPaths.some((trashPath) => !isStrictlyInside(deps.trashDir, trashPath))) {
        failedIds.add(entry.id);
        failures.push(`${entry.name}：路径不合法`);
        continue;
      }
      try {
        const trashRootReal = await fs.realpath(deps.trashDir).catch(() => path.resolve(deps.trashDir));
        for (const trashPath of trashPaths) {
          const stat = await fs.lstat(trashPath).catch(() => null);
          if (stat && !stat.isDirectory()) {
            throw new AppError('FS_ERROR', '路径不合法');
          }
          if (stat) {
            const entryReal = await fs.realpath(trashPath).catch(() => null);
            if (!entryReal || !isStrictlyInside(trashRootReal, entryReal)) {
              throw new AppError('FS_ERROR', '路径不合法');
            }
          }
        }
        for (const trashPath of trashPaths) {
          const stat = await fs.lstat(trashPath).catch(() => null);
          if (stat) await removeManagedHome(deps.trashDir, trashPath);
        }
        removedIds.add(entry.id);
      } catch (error) {
        failedIds.add(entry.id);
        failures.push(`${entry.name}：${errorMessage(error)}`);
      }
    }
    deps.state.trash = deps.state.trash.filter((item) => !removedIds.has(item.id));
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      message:
        failedIds.size === 0
          ? `已清空回收站，彻底删除 ${removedIds.size} 项。`
          : `已彻底删除 ${removedIds.size} 项；${failedIds.size} 项未能删除：${failures.join('；')}`,
    };
  });
}
