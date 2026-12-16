import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CircleAlert, FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import { api, errorMessage } from '../lib/api';
import { useRuntime } from '../hooks/useRuntime';
import { Modal } from './Modal';
import { Spinner } from './ui';

interface AddWorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function AddWorkspaceDialog({ open, onOpenChange }: AddWorkspaceDialogProps) {
  const runtime = useRuntime();
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setPath('');
    setName('');
    setBrowsing(false);
    setSubmitting(false);
    setError(null);
  }, [open]);

  const handleBrowse = async (): Promise<void> => {
    setBrowsing(true);
    setError(null);
    try {
      const picked = await api.pickDirectory({
        title: '选择工作区目录',
        ...(path.trim() ? { defaultPath: path.trim() } : {}),
      });
      if (picked) {
        setPath(picked);
        setError(null);
        pathInputRef.current?.focus();
      }
    } catch (browseError) {
      setError(errorMessage(browseError));
    } finally {
      setBrowsing(false);
    }
  };

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
    event?.preventDefault();
    if (submitting) return;
    const trimmed = path.trim();
    if (!trimmed) {
      setError('请填写或选择一个工作区目录。');
      pathInputRef.current?.focus();
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const result = await api.addWorkspace({
        path: trimmed,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      runtime.adopt(result.snapshot);
      onOpenChange(false);
      if (runtime.selectedSkillId) runtime.closeInspector();
      runtime.setScope(result.workspaceId);
      toast.success(result.message || '已添加工作区', {
        description: '已切到该工作区的书架；项目里的技能目录保持原样，只在这里显示和管理。',
      });
    } catch (submitError) {
      setError(errorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || browsing;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      kicker="作用域"
      title="添加工作区"
      description="把一个项目目录注册为工作区。只读取项目里的 Agent 技能目录并为其单独启用，不改动项目里的任何文件。"
      size="md"
      blockClose={submitting}
      initialFocusRef={pathInputRef}
    >
      <form className="dialog-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="field">
          <label htmlFor="workspace-path" className="field__label">
            项目目录 <span className="field__req">必填</span>
          </label>
          <div className="input-row">
            <input
              ref={pathInputRef}
              id="workspace-path"
              type="text"
              className="input"
              placeholder="例如 D:\projects\my-app 或 /Users/you/code/my-app"
              value={path}
              onChange={(event) => {
                setPath(event.target.value);
                if (error) setError(null);
              }}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error ? true : undefined}
              aria-describedby="workspace-path-hint"
            />
            <button type="button" className="btn btn--soft" onClick={() => void handleBrowse()} disabled={busy}>
              {browsing ? <Spinner size={14} /> : <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />}
              {browsing ? '选择中…' : '浏览…'}
            </button>
          </div>
          <p id="workspace-path-hint" className="field__hint">
            项目里的技能会原位显示在这个工作区的书架中，不会移入全局书库，也不会被复制或改写；只有你点击启用时才会在对应的项目 Agent 目录里添加链接。
          </p>
        </div>

        <div className="field">
          <label htmlFor="workspace-name" className="field__label">
            显示名称 <span className="field__opt">可选</span>
          </label>
          <input
            id="workspace-name"
            type="text"
            className="input"
            placeholder="留空则使用目录名"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
            maxLength={80}
          />
          <p className="field__hint">只用于界面显示，不会改动目录本身。</p>
        </div>

        {error ? (
          <p className="inline-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            <span>{error}</span>
          </p>
        ) : null}

        <div className="dialog-actions">
          <button type="button" className="btn btn--quiet" onClick={() => onOpenChange(false)} disabled={submitting}>
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={submitting || undefined}>
            {submitting ? <Spinner size={14} /> : null}
            {submitting ? '正在添加…' : '添加工作区'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
