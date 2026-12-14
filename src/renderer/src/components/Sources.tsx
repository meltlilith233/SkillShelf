import { useState } from 'react';
import {
  BookOpen,
  CircleAlert,
  CircleCheck,
  Clock,
  GitBranch,
  GitCommitHorizontal,
  Info,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import type { SourceLastStatus, SourceView } from '@shared/contracts';
import { api, describeSourceError, errorMessage, isApiError } from '../lib/api';
import { cn } from '../lib/cn';
import {
  sourceInstalledSkills,
  sourceLocalChangeSkills,
} from '../lib/derive';
import { formatExact, formatRelative } from '../lib/format';
import { SOURCE_STATUS_LABELS } from '../lib/labels';
import { receiptRefreshToast, showToneToast } from '../lib/toast';
import { useRuntime } from '../hooks/useRuntime';
import { ConfirmDialog } from './ConfirmDialog';
import { SourcesEmptyArt } from './EmptyArt';
import { Spinner } from './ui';

function SourceStatusIcon({ status }: { status: SourceLastStatus }) {
  if (status === 'ok') return <CircleCheck size={14} strokeWidth={1.9} aria-hidden="true" />;
  if (status === 'failed') return <CircleAlert size={14} strokeWidth={1.9} aria-hidden="true" />;
  if (status === 'attention') return <TriangleAlert size={14} strokeWidth={1.9} aria-hidden="true" />;
  return <Clock size={14} strokeWidth={1.9} aria-hidden="true" />;
}

interface RemoveState {
  source: SourceView;
  force: boolean;
  reason: 'initial' | 'server';
}

export function Sources() {
  const runtime = useRuntime();
  const { snapshot, adopt, openAddSource, refreshingAll } = runtime;

  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<RemoveState | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const refreshSource = async (source: SourceView): Promise<void> => {
    setRefreshingIds((prev) => new Set(prev).add(source.id));
    try {
      const result = await api.refreshSource(source.id);
      adopt(result.snapshot);
      const receipt = result.receipts.find((item) => item.sourceId === source.id) ?? result.receipts[0];
      const summary = receiptRefreshToast(receipt, source.label);
      showToneToast(summary.tone, summary.title, summary.description);
    } catch (error) {
      toast.error(`「${source.label}」刷新失败`, { description: describeSourceError(error) });
    } finally {
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.delete(source.id);
        return next;
      });
    }
  };

  const beginRemove = (source: SourceView): void => {
    const hasLocalChanges = sourceLocalChangeSkills(snapshot, source).length > 0;
    setRemoveError(null);
    setConfirm({ source, force: hasLocalChanges, reason: 'initial' });
  };

  const handleConfirmRemove = async (): Promise<void> => {
    if (!confirm) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const result = await api.removeSource({
        sourceId: confirm.source.id,
        ...(confirm.force ? { force: true } : {}),
      });
      adopt(result.snapshot);
      const label = confirm.source.label;
      setConfirm(null);
      toast.success(result.message || `已移除来源「${label}」`);
    } catch (error) {
      if (isApiError(error) && error.code === 'LOCAL_CHANGES_PRESENT' && !confirm.force) {
        setConfirm({ ...confirm, force: true, reason: 'server' });
        setRemoveError(null);
      } else {
        setRemoveError(errorMessage(error));
      }
    } finally {
      setRemoving(false);
    }
  };

  const confirmSource = confirm?.source ?? null;
  const localChanges = confirmSource ? sourceLocalChangeSkills(snapshot, confirmSource) : [];
  const installedForConfirm = confirmSource ? sourceInstalledSkills(snapshot, confirmSource) : [];
  const installedCount = confirmSource
    ? Math.max(installedForConfirm.length, confirmSource.installedSkillNames.length)
    : 0;

  return (
    <div className="view sources">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            维护契约
          </p>
          <h1 className="display-title">远端来源</h1>
          <p className="page-lede">安装一次，持续保持最新；只更新本体，所有激活自动生效。</p>
        </div>
        <div className="page-head__actions">
          <button type="button" className="btn btn--primary" onClick={openAddSource}>
            <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
            添加远端来源
          </button>
        </div>
      </header>

      {snapshot.sources.length === 0 ? (
        <section className="empty-state empty-state--sources" aria-labelledby="sources-empty-title">
          <SourcesEmptyArt className="empty-state__art" />
          <h2 id="sources-empty-title" className="empty-state__title">
            还没有远端来源
          </h2>
          <p className="empty-state__text">
            接入一个 GitHub 仓库，把技能纳入维护契约：上游有新提交时，后台只更新本体，所有激活自动生效。
          </p>
          <div className="empty-state__actions">
            <button type="button" className="btn btn--primary" onClick={openAddSource}>
              <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
              添加远端来源
            </button>
            <button type="button" className="btn btn--quiet" onClick={() => runtime.goToView('inventory')}>
              回到库存
            </button>
          </div>
          <p className="empty-state__hint">
            本地自写技能不需要来源，会自动出现在库存里。上游新增的技能不会自动安装，只会在来源卡片上提示。
          </p>
        </section>
      ) : (
        <>
          <div className="sources-summary">
            <span>
              {snapshot.sources.length} 个来源 · {snapshot.skills.filter((skill) => skill.origin === 'remote').length} 个远端技能
            </span>
            <span className="sources-summary__sep" aria-hidden="true">·</span>
            <span>刷新只更新本体，不改写本地改动</span>
          </div>
          <ul className="source-list">
            {snapshot.sources.map((source) => {
              const isRefreshing = refreshingIds.has(source.id);
              const installed = sourceInstalledSkills(snapshot, source);
              const commitShort =
                source.lastCommitShort ??
                installed.find((skill) => skill.remote)?.remote?.commitShort ??
                null;
              const skillNames =
                source.installedSkillNames.length > 0
                  ? source.installedSkillNames
                  : installed.map((skill) => skill.name);
              return (
                <li key={source.id}>
                  <article className="source-card" aria-labelledby={`source-title-${source.id}`}>
                    <header className="source-card__head">
                      <div className="source-card__title-wrap">
                        <h2 id={`source-title-${source.id}`} className="source-card__title">
                          {source.label}
                        </h2>
                        <div className="source-card__meta">
                          <span className="source-card__meta-item">
                            <GitBranch size={13} strokeWidth={1.8} aria-hidden="true" />
                            <span>{source.refLabel || '默认分支'}</span>
                          </span>
                          {source.subPath ? (
                            <span className="source-card__meta-item">
                              <span className="meta-slash" aria-hidden="true">/</span>
                              <code>{source.subPath}</code>
                            </span>
                          ) : null}
                          {commitShort ? (
                            <span className="source-card__meta-item">
                              <GitCommitHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
                              <code title={source.lastCommit ?? undefined}>{commitShort}</code>
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <span className={cn('status-pill', `status-pill--${source.lastStatus}`)}>
                        <SourceStatusIcon status={source.lastStatus} />
                        {SOURCE_STATUS_LABELS[source.lastStatus]}
                      </span>
                    </header>

                    <div className="source-card__body">
                      <dl className="source-facts">
                        <div>
                          <dt>最近检查</dt>
                          <dd title={source.lastCheckedAt ? formatExact(source.lastCheckedAt) : undefined}>
                            {source.lastCheckedAt ? formatRelative(source.lastCheckedAt) : '尚未检查'}
                          </dd>
                        </div>
                        <div>
                          <dt>最近刷新</dt>
                          <dd title={source.lastRefreshedAt ? formatExact(source.lastRefreshedAt) : undefined}>
                            {source.lastRefreshedAt ? formatRelative(source.lastRefreshedAt) : '尚未刷新'}
                          </dd>
                        </div>
                        <div className="source-facts__wide">
                          <dt>已安装技能</dt>
                          <dd>
                            {skillNames.length > 0 ? (
                              <span className="tag-row">
                                {skillNames.map((name) => (
                                  <span className="soft-tag" key={name}>
                                    <BookOpen size={11} strokeWidth={1.8} aria-hidden="true" />
                                    {name}
                                  </span>
                                ))}
                              </span>
                            ) : (
                              <span className="muted-text">还没有安装技能</span>
                            )}
                          </dd>
                        </div>
                      </dl>

                      {source.uninstalledUpstreamCount > 0 ? (
                        <p className="source-note">
                          <Info size={13} strokeWidth={1.8} aria-hidden="true" />
                          <span>
                            上游另有 {source.uninstalledUpstreamCount} 个技能未安装；SkillShelf 不会自动安装它们。
                          </span>
                        </p>
                      ) : null}

                      {source.lastError ? (
                        <p className="source-error" role="note">
                          <TriangleAlert size={14} strokeWidth={1.9} aria-hidden="true" />
                          <span>{source.lastError}</span>
                        </p>
                      ) : null}
                    </div>

                    <footer className="source-card__foot">
                      <span className="source-card__url" title={source.repoUrl}>
                        {source.repoUrl}
                      </span>
                      <div className="source-card__actions">
                        <button
                          type="button"
                          className="btn btn--soft btn--sm"
                          disabled={isRefreshing}
                          aria-busy={isRefreshing || undefined}
                          onClick={() => void refreshSource(source)}
                        >
                          {isRefreshing ? (
                            <Spinner size={13} />
                          ) : (
                            <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                          )}
                          {isRefreshing ? '刷新中…' : '立即刷新'}
                        </button>
                        <button
                          type="button"
                          className="btn btn--quiet btn--sm btn--danger-text"
                          onClick={() => beginRemove(source)}
                        >
                          <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                          移除来源…
                        </button>
                      </div>
                    </footer>
                  </article>
                </li>
              );
            })}
          </ul>
          <p className="view-foot-note">
            刷新由后台按 {((snapshot.settings.refreshIntervalMinutes ?? 30))} 分钟的间隔安静进行；退出应用后停止，下次启动补做。
            {refreshingAll ? ' 正在刷新全部来源…' : ''}
          </p>
        </>
      )}

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        kicker="移除来源"
        title={`移除来源「${confirm?.source.label ?? ''}」？`}
        tone="danger"
        confirmLabel={confirm?.force ? '移除来源并删除本地改动' : '移除来源'}
        cancelLabel="先保留"
        pending={removing}
        error={removeError}
        onConfirm={() => void handleConfirmRemove()}
        description={
          confirm?.force ? (
            <>
              将移除来源记录，并删除由它安装的 {installedCount} 个技能及其在所有 Agent 中的投影与激活记录。
              <strong>其中 {localChanges.length} 个技能包含本地改动，会连同这些改动一并删除，无法恢复。</strong>
            </>
          ) : installedCount > 0 ? (
            <>
              将移除来源记录，并删除由它安装的 {installedCount} 个技能及其在所有 Agent 中的投影与激活记录。
              <strong>这些技能的本体目录也会从本机删除；其他来源与本地技能不受影响。</strong>
            </>
          ) : (
            <>
              这个来源目前没有安装任何技能，只会移除来源记录。已有的本地技能与激活不受影响。
            </>
          )
        }
      >
        {confirm?.force && localChanges.length > 0 ? (
          <ul className="confirm__list" aria-label="包含本地改动的技能">
            {localChanges.map((skill) => (
              <li key={skill.id}>
                <span className="confirm__list-name">{skill.name}</span>
                <span className="confirm__list-meta">{skill.statusLabel || '本地有改动'}</span>
                <code>{skill.homeDisplayPath}</code>
              </li>
            ))}
          </ul>
        ) : null}
        {confirm?.force && confirm.reason === 'server' ? (
          <p className="confirm__context">
            后端检查到这些技能仍包含本地改动或待处理记录。确认后将强制移除，并连同本地改动一并删除。
          </p>
        ) : null}
        {confirm?.force && confirm.reason === 'initial' ? (
          <p className="confirm__context">
            如果更想保留这些改动，请先取消，在收件箱里选择“保留本地”或“采用上游”。
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
