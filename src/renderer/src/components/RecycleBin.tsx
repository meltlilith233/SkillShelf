import { useState } from 'react';
import { Trash2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import type { TrashEntryView } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { formatExact, formatRelative } from '../lib/format';
import { useRuntime } from '../hooks/useRuntime';
import { ConfirmDialog } from './ConfirmDialog';
import { Spinner } from './ui';

type ConfirmState =
  | { kind: 'delete'; entry: TrashEntryView }
  | { kind: 'empty' };

export function RecycleBin() {
  const runtime = useRuntime();
  const { snapshot, adopt, goToView } = runtime;

  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const restore = async (entry: TrashEntryView): Promise<void> => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      const result = await api.restoreTrashEntry({ entryId: entry.id });
      adopt(result.snapshot);
      toast.success(result.message);
    } catch (cause) {
      toast.error(`无法恢复「${entry.name}」`, { description: errorMessage(cause) });
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    const current = confirm;
    if (!current || pending) return;
    setPending(true);
    setError(null);
    try {
      const result =
        current.kind === 'delete'
          ? await api.deleteTrashEntry({ entryId: current.entry.id })
          : await api.emptyTrash();
      adopt(result.snapshot);
      setConfirm(null);
      toast.success(result.message);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  };

  const entries = snapshot.trash;
  const confirmOpen = confirm !== null;
  const confirmTitle =
    confirm?.kind === 'delete'
      ? `彻底删除「${confirm.entry.name}」？`
      : `清空回收站里的 ${entries.length} 项？`;
  const confirmDescription =
    confirm?.kind === 'delete' ? (
      <>
        会从磁盘删除回收站里的技能目录 <code>{confirm.entry.trashDisplayPath}</code>
        {confirm.entry.extraCopies && confirm.entry.extraCopies.length > 0
          ? `（含同一技能的另外 ${confirm.entry.extraCopies.length} 份目录）`
          : ''}
        ，此操作无法恢复；<code>{confirm.entry.originalHomeDisplayPath}</code> 不会受影响。
      </>
    ) : (
      <>
        会从磁盘删除回收站里的 {entries.length} 个技能目录（含同一技能的其他副本目录），此操作无法恢复。原位置不会受影响；以后想再用这些技能需要重新放入本地目录。
      </>
    );

  return (
    <div className="view trash-view">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            本地技能
          </p>
          <h1 className="display-title">回收站</h1>
          <p className="page-lede">
            移除本地技能时，目录会从原位置移到这里暂存；可以放回原位置，也可以彻底删除。远端技能删除受管副本后可直接从来源重新收录，不进入回收站。
          </p>
        </div>
        {entries.length > 0 ? (
          <div className="page-head__actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setError(null);
                setConfirm({ kind: 'empty' });
              }}
              disabled={busyId !== null || pending}
            >
              <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
              清空回收站
            </button>
          </div>
        ) : null}
      </header>

      {entries.length === 0 ? (
        <section className="empty-state" aria-labelledby="trash-empty-title">
          <span className="empty-state__sigil" aria-hidden="true">
            <Trash2 size={19} strokeWidth={1.8} />
          </span>
          <h2 id="trash-empty-title" className="empty-state__title">
            回收站是空的
          </h2>
          <p className="empty-state__text">
            在技能库里移除本地技能后，它的磁盘目录会移到此处，直到你恢复或彻底删除。
          </p>
          <div className="empty-state__actions">
            <button type="button" className="btn btn--quiet" onClick={() => goToView('inventory')}>
              回到技能库
            </button>
          </div>
        </section>
      ) : (
        <>
          <div className="sources-summary">
            <span>
              {entries.length} 个已移除的本地技能
            </span>
            <span className="sources-summary__sep" aria-hidden="true">·</span>
            <span>恢复会放回原位置，之前的启用关系不会自动恢复</span>
          </div>
          <ul className="trash-list">
            {entries.map((entry) => {
              const busy = busyId === entry.id || pending;
              return (
                <li key={entry.id}>
                  <article className="trash-card" aria-labelledby={`trash-title-${entry.id}`}>
                    <header className="trash-card__head">
                      <div className="trash-card__title-wrap">
                        <h2 id={`trash-title-${entry.id}`} className="trash-card__title">
                          {entry.name}
                        </h2>
                        <p className="trash-card__desc">{entry.description?.trim() || '未填写描述'}</p>
                      </div>
                      <span className="soft-tag trash-card__owner">{entry.ownerScopeLabel}</span>
                    </header>
                    <dl className="source-facts trash-card__facts">
                      <div className="source-facts__wide">
                        <dt>原位置</dt>
                        <dd>
                          <code>{entry.originalHomeDisplayPath}</code>
                        </dd>
                      </div>
                      <div className="source-facts__wide">
                        <dt>回收站目录</dt>
                        <dd>
                          <code>{entry.trashDisplayPath}</code>
                        </dd>
                      </div>
                      {entry.extraCopies && entry.extraCopies.length > 0 ? (
                        <div className="source-facts__wide">
                          <dt>同一技能的其他目录（一起恢复或删除）</dt>
                          <dd>
                            {entry.extraCopies.map((copy) => (
                              <code key={copy.trashPath}>{copy.originalHomeDisplayPath}</code>
                            ))}
                          </dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>移除时间</dt>
                        <dd title={formatExact(entry.removedAt)}>{formatRelative(entry.removedAt)}</dd>
                      </div>
                      <div>
                        <dt>归属</dt>
                        <dd>{entry.ownerScopeLabel}</dd>
                      </div>
                    </dl>
                    <div className="trash-card__actions">
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        aria-label={`恢复「${entry.name}」`}
                        disabled={busy}
                        onClick={() => void restore(entry)}
                      >
                        {busyId === entry.id ? (
                          <Spinner size={14} />
                        ) : (
                          <Undo2 size={14} strokeWidth={2} aria-hidden="true" />
                        )}
                        恢复
                      </button>
                      <button
                        type="button"
                        className="btn btn--danger-text btn--sm"
                        aria-label={`彻底删除「${entry.name}」`}
                        disabled={busy}
                        onClick={() => {
                          setError(null);
                          setConfirm({ kind: 'delete', entry });
                        }}
                      >
                        <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                        彻底删除…
                      </button>
                    </div>
                  </article>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !pending) setConfirm(null);
        }}
        kicker={confirm?.kind === 'empty' ? '清空回收站' : '彻底删除'}
        title={confirmTitle}
        tone="danger"
        confirmLabel={confirm?.kind === 'empty' ? '清空回收站' : '彻底删除'}
        cancelLabel="先留着"
        pending={pending}
        error={error}
        onConfirm={() => void confirmDelete()}
        description={confirmDescription}
      />
    </div>
  );
}
