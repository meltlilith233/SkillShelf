import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Checkbox from '@radix-ui/react-checkbox';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Folder,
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
  if (!candidate.installable) return candidate.reason?.trim() || '这个技能暂时不能安装。';
  return null;
}

export function AddSourceDialog({ open, onOpenChange }: AddSourceDialogProps) {
  const runtime = useRuntime();

  const [reference, setReference] = useState('');
  const [refValue, setRefValue] = useState('');
  const [subPath, setSubPath] = useState('');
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
    setSubPath('');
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
        ...(subPath.trim() ? { subPath: subPath.trim() } : {}),
      });
      setPreview(result);
      setSelected(
        new Set(
          result.candidates
            .filter((candidate) => candidate.installable && !candidate.alreadyInstalled)
            .map((candidate) => candidate.name),
        ),
      );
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
    const names = preview.candidates
      .filter((candidate) => selected.has(candidate.name) && candidate.installable && !candidate.alreadyInstalled)
      .map((candidate) => candidate.name);
    if (names.length === 0) {
      setInstallError('请至少选择一个要安装的技能。');
      return;
    }
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await api.installSource({
        reference: reference.trim(),
        ...(refValue.trim() ? { ref: refValue.trim() } : {}),
        ...(preview.subPath ? { subPath: preview.subPath } : {}),
        commit: preview.commit,
        selectedNames: names,
      });
      runtime.adopt(result.snapshot);
      const count = result.installedNames.length || names.length;
      toast.success(result.message || `已安装 ${count} 个技能`, {
        description: `来自 ${preview.repositoryLabel} · ${preview.refLabel}`,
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

  const title = preview ? '选择要安装的技能' : '添加远端来源';
  const description = preview
    ? '确认扫描结果，选择要安装到书架的技能。安装只写入唯一本体，激活会自动生效。'
    : '粘贴 GitHub 仓库地址或 owner/repo，扫描其中合法的技能。安装一次，之后由后台安静保持最新。';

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
              <div>
                <dt>子目录</dt>
                <dd>
                  {preview.subPath ? (
                    <code>
                      <Folder size={11} strokeWidth={1.8} aria-hidden="true" /> {preview.subPath}
                    </code>
                  ) : (
                    '仓库根目录'
                  )}
                </dd>
              </div>
            </dl>

            {preview.existingSourceId ? (
              <div className="notice notice--info">
                <Info size={15} strokeWidth={1.8} aria-hidden="true" />
                <span className="notice__text">
                  这个仓库已经是一个远端来源。可以继续安装尚未安装的技能，已有技能不会重复安装。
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
              <h3 className="candidate-empty__title">没有找到可安装的技能</h3>
              <p className="candidate-empty__text">
                SkillShelf 只识别包含 <code>SKILL.md</code> 的目录；文件 frontmatter 中需要有{' '}
                <code>name</code> 与 <code>description</code>。请检查仓库地址、分支或子目录后返回修改。
              </p>
              <p className="candidate-empty__hint">不会在这里创建或编辑技能；技能内容始终来自仓库本身。</p>
            </div>
          ) : (
            <>
              <div className="candidate-head">
                <div>
                  <h3 className="candidate-head__title">扫描到 {preview.candidates.length} 个技能</h3>
                  <p className="candidate-head__hint">只安装勾选的技能；上游之后新增的技能不会自动安装。</p>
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
                      {allSelected ? '取消全选' : '全选可安装项'}
                    </label>
                  </div>
                ) : null}
              </div>

              <ul className="candidate-list">
                {preview.candidates.map((candidate, index) => {
                  const disabled = candidate.alreadyInstalled || !candidate.installable;
                  const reason = candidateReason(candidate);
                  const checkboxId = `source-candidate-${index}`;
                  return (
                    <li
                      key={`${candidate.name}-${candidate.pathInSource}`}
                      className={cn('candidate', disabled && 'is-disabled')}
                    >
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
                          {candidate.alreadyInstalled ? <span className="stamp stamp--quiet">已安装</span> : null}
                          {!candidate.installable && !candidate.alreadyInstalled ? (
                            <span className="stamp stamp--warn">不可安装</span>
                          ) : null}
                        </div>
                        <p className="candidate__desc">{candidate.description?.trim() || '未填写描述。'}</p>
                        <p className="candidate__meta">
                          <code>{candidate.pathInSource || candidate.skillFile}</code>
                        </p>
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
            {preview.candidates.length > 0 ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || selectedCount === 0}
                aria-busy={installing || undefined}
                onClick={() => void handleInstall()}
              >
                {installing ? (
                  <Spinner size={14} />
                ) : (
                  <GitCommitHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
                )}
                {installing ? '正在安装…' : selectedCount > 0 ? `安装 ${selectedCount} 个技能` : '请选择要安装的技能'}
              </button>
            ) : null}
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
              <span className="disclosure__hint">分支 / 标签 / commit、子目录</span>
            </button>
            {advancedOpen ? (
              <div id="source-advanced" className="advanced-block__body">
                <div className="field-grid">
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
                  <div className="field">
                    <label htmlFor="source-subpath" className="field__label">
                      子目录
                    </label>
                    <input
                      id="source-subpath"
                      type="text"
                      className="input"
                      placeholder="例如 skills 或 packs/design"
                      value={subPath}
                      onChange={(event) => setSubPath(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      aria-describedby="source-subpath-hint"
                    />
                    <p id="source-subpath-hint" className="field__hint">
                      只扫描仓库中的这一段路径；会覆盖树链接里推断的子目录。
                    </p>
                  </div>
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
