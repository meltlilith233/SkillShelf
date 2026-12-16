import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Checkbox from '@radix-ui/react-checkbox';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  GitBranch,
  GitCommitHorizontal,
  Info,
  Minus,
  ScanSearch,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import type { SourceCandidate, SourcePreview } from '@shared/contracts';
import {
  api,
  describeSourceError,
  isApiError,
  type ApiErrorCode,
} from '../lib/api';
import { cn } from '../lib/cn';
import { useRuntime } from '../hooks/useRuntime';
import { Modal } from './Modal';
import { Spinner } from './ui';

interface AddSourceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface ScanErrorState {
  message: string;
  hint?: string;
}

function scanErrorHint(code?: ApiErrorCode): string | undefined {
  switch (code) {
    case 'GIT_NOT_FOUND':
      return '请先安装 Git 并确保它在 PATH 中，然后重新打开 SkillShelf 再试。';
    case 'GIT_AUTH':
      return 'SkillShelf 复用本机 Git 凭据（Git Credential Manager 或 SSH key），不保存 Token；请先在终端确认 git 可以访问该仓库。';
    case 'GIT_NETWORK':
      return '网络恢复后重试即可，已有的库存与激活不受影响。';
    case 'GIT_INVALID_REF':
      return '清空“分支 / 标签 / commit”可回到仓库默认分支。';
    case 'VALIDATION':
      return '示例：owner/repo 或 https://github.com/owner/repo/tree/main/skills';
    case 'BRIDGE_UNAVAILABLE':
      return '请从 SkillShelf 桌面应用打开此界面。';
    default:
      return undefined;
  }
}

function candidateReason(candidate: SourceCandidate): string | null {
  if (candidate.alreadyInstalled) return null;
  if (!candidate.installable) return candidate.reason?.trim() || '这个技能暂时不能收录。';
  return null;
}

export function AddSourceDialog({ open, onOpenChange }: AddSourceDialogProps) {
  const runtime = useRuntime();

  const [reference, setReference] = useState('');
  const [refValue, setRefValue] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<ScanErrorState | null>(null);
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const referenceInputRef = useRef<HTMLInputElement>(null);
  const reviewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setReference('');
    setRefValue('');
    setAdvancedOpen(false);
    setScanning(false);
    setScanError(null);
    setPreview(null);
    setSelected(new Set());
    setInstalling(false);
    setInstallError(null);
  }, [open]);

  useEffect(() => {
    if (!preview) return;
    const frame = requestAnimationFrame(() => reviewRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [preview]);

  const selectable = useMemo(
    () => (preview ? preview.candidates.filter((candidate) => candidate.installable && !candidate.alreadyInstalled) : []),
    [preview],
  );
  const selectedCount = useMemo(
    () => selectable.filter((candidate) => selected.has(candidate.name)).length,
    [selectable, selected],
  );
  const allSelected = selectable.length > 0 && selectedCount === selectable.length;
  const someSelected = selectedCount > 0 && selectedCount < selectable.length;
  const busy = scanning || installing;

  const orderedCandidates = useMemo(
    () =>
      preview
        ? [...preview.candidates].sort((a, b) =>
            a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
          )
        : [],
    [preview],
  );

  const resetToInput = (): void => {
    setPreview(null);
    setInstallError(null);
    setScanError(null);
    requestAnimationFrame(() => referenceInputRef.current?.focus());
  };

  const handleScan = async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
    event?.preventDefault();
    if (scanning) return;
    const trimmed = reference.trim();
    if (!trimmed) {
      setScanError({
        message: '请先填写 GitHub 仓库地址或 owner/repo。',
        hint: '例如：owner/repo 或 https://github.com/owner/repo/tree/main/skills',
      });
      referenceInputRef.current?.focus();
      return;
    }
    setScanError(null);
    setScanning(true);
    try {
      const result = await api.previewSource({
        reference: trimmed,
        ...(refValue.trim() ? { ref: refValue.trim() } : {}),
      });
      setPreview(result);
      setSelected(new Set());
      setInstallError(null);
    } catch (error) {
      const message = describeSourceError(error);
      const code = isApiError(error) ? error.code : undefined;
      setScanError({ message, hint: scanErrorHint(code) });
    } finally {
      setScanning(false);
    }
  };

  const toggleCandidate = (name: string, checked: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
    setInstallError(null);
  };

  const toggleAll = (checked: boolean): void => {
    setSelected(checked ? new Set(selectable.map((candidate) => candidate.name)) : new Set());
    setInstallError(null);
  };

  const handleInstall = async (): Promise<void> => {
    if (!preview || installing) return;
    const names = selectable
      .filter((candidate) => selected.has(candidate.name))
      .map((candidate) => candidate.name);
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await api.installSource({
        reference: reference.trim(),
        ...(refValue.trim() ? { ref: refValue.trim() } : {}),
        commit: preview.commit,
        selectedNames: names,
      });
      runtime.adopt(result.snapshot);
      toast.success(result.message || '来源已更新', {
        description: `${preview.repositoryLabel} · ${preview.refLabel}`,
        action: {
          label: '查看来源',
          onClick: () => {
            runtime.goToView('sources');
          },
        },
        duration: 8000,
      });
      onOpenChange(false);
    } catch (error) {
      setInstallError(describeSourceError(error));
    } finally {
      setInstalling(false);
    }
  };

  const showExistingSource = (): void => {
    onOpenChange(false);
    runtime.goToView('sources');
  };

  const title = preview ? '选择要收录的技能' : '添加远端来源';
  const description = preview
    ? '来源保管完整仓库；只把勾选的技能复制到书架，收录后可在库存中为 Agent 启用。'
    : '粘贴 GitHub 仓库地址或 owner/repo，扫描整个仓库中的合法技能。之后可在来源页随时补装。';

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      kicker="远端来源"
      title={title}
      description={description}
      size="lg"
      blockClose={busy}
      initialFocusRef={referenceInputRef}
    >
      {preview ? (
        <div className="source-review" ref={reviewRef} tabIndex={-1}>
          <div className="preview-summary">
            <div className="preview-summary__repo">
              <span className="preview-summary__icon" aria-hidden="true">
                <GitBranch size={17} strokeWidth={1.8} />
              </span>
              <div className="preview-summary__repo-text">
                <p className="preview-summary__label">{preview.repositoryLabel}</p>
                <p className="preview-summary__url">{preview.repoUrl}</p>
              </div>
            </div>
            <dl className="preview-facts">
              <div>
                <dt>引用</dt>
                <dd>
                  <code>{preview.refLabel}</code>
                  {preview.resolvedRef && preview.resolvedRef !== preview.refLabel ? (
                    <span className="muted-text"> → {preview.resolvedRef}</span>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>commit</dt>
                <dd>
                  <code title={preview.commit}>{preview.commitShort}</code>
                </dd>
              </div>
            </dl>

            {preview.existingSourceId ? (
              <div className="notice notice--info">
                <Info size={15} strokeWidth={1.8} aria-hidden="true" />
                <span className="notice__text">
                  这个仓库已经是一个远端来源。可以在这里补装其余技能，已有技能不会重复收录。
                </span>
                <button type="button" className="link-btn link-btn--small" onClick={showExistingSource}>
                  查看来源
                </button>
              </div>
            ) : null}

            {preview.warnings.map((warning) => (
              <div className="notice notice--warn" key={warning}>
                <TriangleAlert size={15} strokeWidth={1.8} aria-hidden="true" />
                <span className="notice__text">{warning}</span>
              </div>
            ))}
          </div>

          <hr className="preview-divider" />

          {preview.candidates.length === 0 ? (
            <div className="candidate-empty">
              <span className="candidate-empty__icon" aria-hidden="true">
                <ScanSearch size={22} strokeWidth={1.6} />
              </span>
              <h3 className="candidate-empty__title">没有找到可收录的技能</h3>
              <p className="candidate-empty__text">
                SkillShelf 只识别包含 <code>SKILL.md</code> 的目录；文件 frontmatter 中需要有{' '}
                <code>name</code> 与 <code>description</code>。请检查仓库地址或分支后返回修改。
              </p>
              <p className="candidate-empty__hint">不会在这里创建或编辑技能；技能内容始终来自仓库本身。</p>
            </div>
          ) : (
            <>
              <div className="candidate-head">
                <div>
                  <h3 className="candidate-head__title">扫描到 {preview.candidates.length} 个技能</h3>
                  <p className="candidate-head__hint">
                    仓库完整保留；勾选要收录的技能，其余保持未收录，之后可在来源页补装。
                  </p>
                </div>
                {selectable.length > 0 ? (
                  <div className="candidate-all">
                    <Checkbox.Root
                      id="select-all-candidates"
                      className="checkbox"
                      checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                      onCheckedChange={(checked) => toggleAll(checked === true)}
                    >
                      <Checkbox.Indicator className="checkbox__indicator">
                        {someSelected ? (
                          <Minus size={12} strokeWidth={2.8} aria-hidden="true" />
                        ) : (
                          <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                        )}
                      </Checkbox.Indicator>
                    </Checkbox.Root>
                    <label htmlFor="select-all-candidates" className="candidate-all__label">
                      {allSelected ? '取消全选' : '全选可收录项'}
                    </label>
                  </div>
                ) : null}
              </div>

              <ul className="candidate-list">
                {orderedCandidates.map((candidate) => {
                  const disabled = candidate.alreadyInstalled || !candidate.installable;
                  const reason = candidateReason(candidate);
                  const checkboxId = `source-candidate-${candidate.pathInSource.replace(/[^a-zA-Z0-9]+/g, '-')}`;
                  return (
                    <li key={`${candidate.name}-${candidate.pathInSource}`} className={cn('candidate', disabled && 'is-disabled')}>
                      <Checkbox.Root
                        id={checkboxId}
                        className="checkbox candidate__checkbox"
                        checked={!disabled && selected.has(candidate.name)}
                        disabled={disabled}
                        onCheckedChange={(checked) => toggleCandidate(candidate.name, checked === true)}
                      >
                        <Checkbox.Indicator className="checkbox__indicator">
                          <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                        </Checkbox.Indicator>
                      </Checkbox.Root>
                      <div className="candidate__main">
                        <div className="candidate__headline">
                          <label htmlFor={checkboxId} className="candidate__name">
                            {candidate.name}
                          </label>
                          {candidate.alreadyInstalled ? <span className="stamp stamp--quiet">已在书架</span> : null}
                          {!candidate.installable && !candidate.alreadyInstalled ? (
                            <span className="stamp stamp--warn">不可收录</span>
                          ) : null}
                        </div>
                        <p className="candidate__desc">{candidate.description?.trim() || '未填写描述。'}</p>
                        {reason ? (
                          <p className="candidate__reason">
                            <TriangleAlert size={12} strokeWidth={2} aria-hidden="true" />
                            {reason}
                          </p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {installError ? (
            <p className="inline-error" role="alert">
              <CircleAlert size={15} aria-hidden="true" />
              <span>{installError}</span>
            </p>
          ) : null}

          <div className="dialog-actions dialog-actions--split">
            <button type="button" className="btn btn--quiet" onClick={resetToInput} disabled={busy}>
              <ArrowLeft size={14} strokeWidth={1.9} aria-hidden="true" />
              返回修改
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              aria-busy={installing || undefined}
              onClick={() => void handleInstall()}
            >
              {installing ? (
                <Spinner size={14} />
              ) : (
                <GitCommitHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
              )}
              {installing
                ? selectedCount > 0
                  ? '正在收录…'
                  : '正在添加…'
                : selectedCount > 0
                  ? `收录 ${selectedCount} 个技能`
                  : '仅添加来源'}
            </button>
          </div>
        </div>
      ) : (
        <form className="source-form" onSubmit={(event) => void handleScan(event)} noValidate>
          <div className="field">
            <label htmlFor="source-reference" className="field__label">
              仓库地址
            </label>
            <input
              ref={referenceInputRef}
              id="source-reference"
              type="text"
              className="input"
              placeholder="https://github.com/owner/repo 或 owner/repo"
              value={reference}
              onChange={(event) => {
                setReference(event.target.value);
                if (scanError) setScanError(null);
              }}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={scanError ? true : undefined}
              aria-describedby="source-reference-hint"
            />
            <p id="source-reference-hint" className="field__hint">
              支持 GitHub 仓库链接、<code>owner/repo</code>，或带 <code>/tree/&lt;分支&gt;/&lt;子目录&gt;</code> 的链接。
              私有仓库会复用本机 Git 凭据，SkillShelf 不保存 Token。
            </p>
            <div className="example-row" aria-label="仓库地址示例">
              <span className="example-row__label">示例</span>
              {['owner/repo', 'https://github.com/owner/repo', 'https://github.com/owner/repo/tree/main/skills'].map(
                (example) => (
                  <button
                    key={example}
                    type="button"
                    className="example-chip"
                    onClick={() => {
                      setReference(example);
                      setScanError(null);
                      referenceInputRef.current?.focus();
                    }}
                  >
                    {example.replace('https://github.com/', 'github.com/')}
                  </button>
                ),
              )}
            </div>
          </div>

          <div className="advanced-block">
            <button
              type="button"
              className="disclosure disclosure--compact"
              aria-expanded={advancedOpen}
              aria-controls="source-advanced"
              onClick={() => setAdvancedOpen((value) => !value)}
            >
              <ChevronRight
                size={15}
                strokeWidth={2}
                aria-hidden="true"
                className={cn('disclosure__chevron', advancedOpen && 'is-open')}
              />
              <span>高级选项</span>
              <span className="disclosure__hint">分支 / 标签 / commit</span>
            </button>
            {advancedOpen ? (
              <div id="source-advanced" className="advanced-block__body">
                <div className="field">
                  <label htmlFor="source-ref" className="field__label">
                    分支 / 标签 / commit
                  </label>
                  <input
                    id="source-ref"
                    type="text"
                    className="input"
                    placeholder="留空跟随默认分支"
                    value={refValue}
                    onChange={(event) => setRefValue(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="source-ref-hint"
                  />
                  <p id="source-ref-hint" className="field__hint">
                    会覆盖链接里推断的引用；留空则使用仓库默认分支。
                  </p>
                </div>
              </div>
            ) : null}
          </div>

          {scanError ? (
            <div className="inline-error inline-error--block" role="alert">
              <CircleAlert size={16} strokeWidth={1.9} aria-hidden="true" />
              <div>
                <p className="inline-error__title">扫描没有完成</p>
                <p>{scanError.message}</p>
                {scanError.hint ? <p className="inline-error__hint">{scanError.hint}</p> : null}
              </div>
            </div>
          ) : null}

          <div className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              取消
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={scanning || undefined}>
              {scanning ? (
                <Spinner size={14} />
              ) : (
                <ScanSearch size={15} strokeWidth={1.9} aria-hidden="true" />
              )}
              {scanning ? '正在扫描仓库…' : '扫描仓库'}
            </button>
          </div>
          {scanning ? (
            <p className="form-status" role="status">
              <ChevronDown size={13} strokeWidth={1.9} aria-hidden="true" className="spin-soft" />
              正在通过本机 Git 读取仓库信息，私有仓库可能稍慢。
            </p>
          ) : null}
        </form>
      )}
    </Modal>
  );
}
