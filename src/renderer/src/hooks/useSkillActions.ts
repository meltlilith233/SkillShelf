import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import type {
  ActivationRequest,
  ActivationResult,
  AdoptSkillRequest,
  AdoptSkillResult,
  AgentView,
  BatchRemoveSkillsResult,
  ScopeKey,
  SkillView,
  Snapshot,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import {
  activationKey,
  conflictingRelationsFor,
  getBookmarkState,
  isInPlaceNative,
  scopeLabel,
  type MatrixCellState,
} from '../lib/derive';

export type FlowDialog =
  | { kind: 'adopt-stop'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey }
  | { kind: 'adopt-enable'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey }
  | { kind: 'move'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey; fromScopes: ScopeKey[] };

interface SkillActionContext {
  snapshotRef: { current: Snapshot | null };
  adopt: (next: Snapshot) => void;
  openSkill: (skillId: string) => void;
}

/**
 * Skill mutation flows and their confirmation dialogs. App owns the snapshot
 * and navigation; this hook owns pending markers, receipts and flow state.
 */
export function useSkillActions({ snapshotRef, adopt, openSkill }: SkillActionContext) {
  const [pendingActivations, setPendingActivations] = useState<ReadonlySet<string>>(new Set());
  const [flowDialog, setFlowDialog] = useState<FlowDialog | null>(null);
  const [flowBusy, setFlowBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);

  const undoActivation = useCallback(
    async (undoToken: string): Promise<ActivationResult | null> => {
      try {
        const result = await api.undo({ undoToken });
        adopt(result.snapshot);
        if (result.verified && (result.outcome === 'active' || result.outcome === 'inactive')) {
          toast.success(result.message?.trim() || '已撤销上一步操作');
        } else if (result.outcome === 'broken' || result.outcome === 'blocked') {
          toast.error(result.message?.trim() || '撤销后状态异常');
        } else {
          toast.warning(result.message?.trim() || '已撤销，但生效状态需要留意');
        }
        return result;
      } catch (error) {
        toast.error('无法撤销', { description: errorMessage(error) });
        return null;
      }
    },
    [adopt],
  );

  const setActivation = useCallback(
    async (input: ActivationRequest): Promise<ActivationResult | null> => {
      const key = activationKey(input.skillId, input.agentId, input.scopeKey);
      setPendingActivations((prev) => new Set(prev).add(key));
      try {
        const result = await api.setActivation(input);
        adopt(result.snapshot);
        const current = snapshotRef.current;
        const agent = current?.agents.find((item) => item.id === input.agentId);
        const skill = current?.skills.find((item) => item.id === input.skillId);
        const relation = current?.activations.find(
          (item) => item.skillId === input.skillId && item.agentId === input.agentId && item.scopeKey === input.scopeKey,
        );
        const scopeName = current ? scopeLabel(current, input.scopeKey) : '工作区';
        const fallback = `${agent?.name ?? 'Agent'} · ${scopeName}：${
          input.enabled ? '启用' : '停用'
        }「${skill?.name ?? '技能'}」`;
        const title = result.message?.trim() || fallback;
        const targetPaths = [...new Set((relation?.targets ?? []).map((target) => target.displayPath))];
        const description = [
          `${skill?.name ?? '技能'} · ${agent?.name ?? 'Agent'} · ${scopeName}`,
          targetPaths.length > 0 ? `${input.enabled ? '写入' : '移除'} ${targetPaths.join('、')}` : null,
          agent?.effectiveWhen ? `生效：${agent.effectiveWhen}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 9000,
          ...(undoToken
            ? {
                action: {
                  label: '撤销',
                  onClick: () => {
                    void undoActivation(undoToken);
                  },
                },
              }
            : {}),
        };
        if (result.outcome === 'broken' || result.outcome === 'blocked') toast.error(title, options);
        else if (!result.verified || result.outcome === 'partial') toast.warning(title, options);
        else toast.success(title, options);
        return result;
      } catch (error) {
        toast.error('操作没有完成', { description: errorMessage(error) });
        return null;
      } finally {
        setPendingActivations((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [adopt, snapshotRef, undoActivation],
  );

  const adoptSkill = useCallback(
    async (input: AdoptSkillRequest): Promise<AdoptSkillResult | null> => {
      const key = `adopt:${input.skillId}`;
      setPendingActivations((prev) => new Set(prev).add(key));
      try {
        const result = await api.adoptSkill(input);
        adopt(result.snapshot);
        const moved = result.movedProjections.map((item) => `${item.agentName} ${item.displayPath}`);
        const adoptedCopies =
          result.adoptedCopies && result.adoptedCopies.length > 0
            ? result.adoptedCopies
            : [
                {
                  originDisplayPath: result.originDisplayPath,
                  managedHomeDisplayPath: result.managedHomeDisplayPath,
                },
              ];
        const description = [
          adoptedCopies.length === 1
            ? `目录 ${adoptedCopies[0]!.originDisplayPath} → ${adoptedCopies[0]!.managedHomeDisplayPath}`
            : `迁入受管库：${adoptedCopies.map((copy) => `${copy.originDisplayPath} → ${copy.managedHomeDisplayPath}`).join('；')}`,
          moved.length > 0 ? `保持启用并改指：${moved.join('、')}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 12000,
          ...(undoToken
            ? {
                action: {
                  label: '撤销',
                  onClick: () => {
                    void undoActivation(undoToken);
                  },
                },
              }
            : {}),
        };
        if (result.verified) toast.success(result.message, options);
        else if (result.outcome === 'partial') toast.warning(result.message, options);
        else toast.error(result.message, options);
        return result;
      } catch (error) {
        toast.error('停用没有完成', { description: errorMessage(error) });
        return null;
      } finally {
        setPendingActivations((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [adopt, undoActivation],
  );

  const removeSkill = useCallback(
    async (skillId: string): Promise<BatchRemoveSkillsResult | null> => {
      try {
        const result = await api.batchRemoveSkills({ skillIds: [skillId] });
        adopt(result.snapshot);
        const item = result.results[0];
        if (!item || item.outcome === 'failed') {
          toast.error(item?.message || '移除没有完成');
        } else if (item.outcome === 'skipped') {
          toast.warning(item.message);
        } else {
          toast.success(item.message);
        }
        return result;
      } catch (error) {
        toast.error('移除没有完成', { description: errorMessage(error, '请稍后重试。') });
        return null;
      }
    },
    [adopt],
  );

  const requestEnable = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey) => {
      const current = snapshotRef.current;
      if (!current) return;
      const conflicts = conflictingRelationsFor(current, skill.id, agent.id, targetScope);
      setFlowError(null);
      if (skill.placement === 'in-place' && targetScope !== skill.ownerScope) {
        if (conflicts.length > 0) {
          const oldScopes = conflicts.map((item) => `「${scopeLabel(current, item.scopeKey)}」`).join('、');
          toast.error('请先停用旧范围，再纳入管理', {
            description: `「${skill.name}」已在${oldScopes}为 ${agent.name} 启用；同一个 Agent 不能同时在全局和工作区使用。请先停用${oldScopes}的 ${agent.name}，再在「${scopeLabel(current, targetScope)}」启用。`,
          });
          return;
        }
        setFlowDialog({ kind: 'adopt-enable', skill, agent, scopeKey: targetScope });
        return;
      }
      if (conflicts.length > 0) {
        setFlowDialog({
          kind: 'move',
          skill,
          agent,
          scopeKey: targetScope,
          fromScopes: conflicts.map((item) => item.scopeKey),
        });
        return;
      }
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: true });
    },
    [setActivation, snapshotRef],
  );

  const toggleBookmarkActivation = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey) => {
      const current = snapshotRef.current;
      if (!current) return;
      const state = getBookmarkState(current, skill.id, agent.id, targetScope);
      if (state.kind === 'on') {
        void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: false });
        return;
      }
      if (state.kind === 'off' || state.kind === 'inherited') {
        requestEnable(skill, agent, targetScope);
        return;
      }
      if (state.kind === 'native') {
        if (targetScope === skill.ownerScope && isInPlaceNative(skill, state.effective)) {
          setFlowError(null);
          setFlowDialog({ kind: 'adopt-stop', skill, agent, scopeKey: targetScope });
        } else {
          openSkill(skill.id);
        }
        return;
      }
      openSkill(skill.id);
    },
    [openSkill, requestEnable, setActivation, snapshotRef],
  );

  const activateMatrixCell = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey, cell: MatrixCellState) => {
      if (cell.click === 'enable' || cell.click === 'move') {
        requestEnable(skill, agent, targetScope);
        return;
      }
      if (cell.click === 'disable') {
        void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: false });
        return;
      }
      if (cell.click === 'convert-native') {
        setFlowError(null);
        setFlowDialog({ kind: 'adopt-stop', skill, agent, scopeKey: targetScope });
        return;
      }
      if (cell.click === 'native-info') {
        const path = cell.effective?.winner?.displayPath ?? cell.effective?.shadowedBy?.displayPath;
        toast('原生可见，尚无激活记录', {
          description: `${agent.name} 在 ${path ? `${path} ` : ''}原本就可见。SkillShelf 只维护自己创建的投影，这里不提供直接停用。`,
        });
        return;
      }
      if (cell.click === 'info') {
        toast(cell.ariaLabel, { description: cell.tooltip });
      }
    },
    [requestEnable, setActivation],
  );

  const confirmFlow = useCallback(async (): Promise<void> => {
    const dialog = flowDialog;
    if (!dialog || flowBusy) return;
    setFlowBusy(true);
    setFlowError(null);
    try {
      if (dialog.kind === 'adopt-stop') {
        const result = await adoptSkill({ skillId: dialog.skill.id, agentId: dialog.agent.id });
        if (result) {
          if (result.verified) setFlowDialog(null);
          else setFlowError(result.message);
        } else {
          setFlowError('停用没有完成，请重试。');
        }
        return;
      }
      if (dialog.kind === 'move') {
        const result = await setActivation({
          skillId: dialog.skill.id,
          agentId: dialog.agent.id,
          scopeKey: dialog.scopeKey,
          enabled: true,
          replaceConflicts: true,
        });
        if (result) {
          if (result.verified || result.outcome === 'active' || result.outcome === 'partial') {
            setFlowDialog(null);
          } else {
            setFlowError(result.message);
          }
        } else {
          setFlowError('操作没有完成，请重试。');
        }
        return;
      }
      const pendingKey = `adopt:${dialog.skill.id}`;
      setPendingActivations((prev) => new Set(prev).add(pendingKey));
      try {
        let result: AdoptSkillResult;
        try {
          result = await api.adoptSkill({
            skillId: dialog.skill.id,
            enable: {
              agentId: dialog.agent.id,
              scopeKey: dialog.scopeKey,
            },
          });
        } catch (error) {
          setFlowError(errorMessage(error));
          return;
        }
        adopt(result.snapshot);
        if (!result.verified) {
          setFlowError(result.message);
          return;
        }
        setFlowDialog(null);
        const description = [
          `本体 ${result.originDisplayPath} → ${result.managedHomeDisplayPath}`,
          dialog.agent.effectiveWhen ? `生效：${dialog.agent.effectiveWhen}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 12000,
          ...(undoToken
            ? {
                action: {
                  label: '撤销',
                  onClick: () => {
                    void undoActivation(undoToken);
                  },
                },
              }
            : {}),
        };
        if (result.outcome === 'partial') toast.warning(result.message, options);
        else toast.success(result.message, options);
      } finally {
        setPendingActivations((prev) => {
          const next = new Set(prev);
          next.delete(pendingKey);
          return next;
        });
      }
    } finally {
      setFlowBusy(false);
    }
  }, [adopt, adoptSkill, flowBusy, flowDialog, setActivation, undoActivation]);

  return {
    pendingActivations,
    flowDialog,
    flowBusy,
    flowError,
    setFlowDialog,
    setFlowError,
    undoActivation,
    setActivation,
    adoptSkill,
    removeSkill,
    toggleBookmarkActivation,
    activateMatrixCell,
    confirmFlow,
  };
}
