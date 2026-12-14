import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { CircleAlert, FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import { api, errorMessage } from '../lib/api';
import { useRuntime } from '../hooks/useRuntime';
import { Modal } from './Modal';
import { Spinner } from './ui';

interface AddCustomAgentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface FieldErrors {
  name?: string;
  globalDir?: string;
  projectSubdir?: string;
  form?: string;
}

function validateProjectSubdir(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return '请填写工作区内的相对项目目录，例如 .myagent/skills。';
  if (/^([a-zA-Z]:|[\\/]|~)/.test(trimmed)) {
    return '请填写相对于工作区根目录的路径，例如 .myagent/skills；不要以 /、盘符或 ~ 开头。';
  }
  if (trimmed.split(/[\\/]/).some((segment) => segment === '..')) {
    return '相对路径里不能包含 ..，它必须留在工作区根目录之内。';
  }
  return undefined;
}

export function AddCustomAgentDialog({ open, onOpenChange }: AddCustomAgentDialogProps) {
  const runtime = useRuntime();
  const [name, setName] = useState('');
  const [globalDir, setGlobalDir] = useState('');
  const [projectSubdir, setProjectSubdir] = useState('');
  const [effectiveWhen, setEffectiveWhen] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [browsing, setBrowsing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const globalRef = useRef<HTMLInputElement>(null);
  const projectRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setGlobalDir('');
    setProjectSubdir('');
    setEffectiveWhen('');
    setErrors({});
    setBrowsing(false);
    setSubmitting(false);
  }, [open]);

  const focusFirstInvalid = (next: FieldErrors): void => {
    const refs: [keyof FieldErrors, RefObject<HTMLInputElement | null>][] = [
      ['name', nameRef],
      ['globalDir', globalRef],
      ['projectSubdir', projectRef],
    ];
    const first = refs.find(([field]) => next[field]);
    first?.[1].current?.focus();
  };

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    if (!name.trim()) next.name = '给这个 Agent 起个名字，它会显示在书签与设置里。';
    if (!globalDir.trim()) next.globalDir = '请填写或选择这个 Agent 的全局技能目录。';
    const projectError = validateProjectSubdir(projectSubdir);
    if (projectError) next.projectSubdir = projectError;
    return next;
  };

  const handleBrowse = async (): Promise<void> => {
    setBrowsing(true);
    setErrors((prev) => ({ ...prev, globalDir: undefined, form: undefined }));
    try {
      const picked = await api.pickDirectory({
        title: '选择自定义 Agent 的全局目录',
        ...(globalDir.trim() ? { defaultPath: globalDir.trim() } : {}),
      });
      if (picked) {
        setGlobalDir(picked);
        setErrors((prev) => ({ ...prev, globalDir: undefined, form: undefined }));
        globalRef.current?.focus();
      }
    } catch (browseError) {
      setErrors((prev) => ({ ...prev, form: errorMessage(browseError) }));
    } finally {
      setBrowsing(false);
    }
  };

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
    event?.preventDefault();
    if (submitting) return;
    const fieldErrors = validate();
    if (Object.keys(fieldErrors).length > 0) {
      setErrors(fieldErrors);
      focusFirstInvalid(fieldErrors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      const normalizedSubdir = projectSubdir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      const result = await api.addCustomAgent({
        name: name.trim(),
        globalDir: globalDir.trim(),
        projectSubdir: normalizedSubdir,
        ...(effectiveWhen.trim() ? { effectiveWhen: effectiveWhen.trim() } : {}),
      });
      runtime.adopt(result.snapshot);
      onOpenChange(false);
      toast.success(result.message || `已添加自定义 Agent「${name.trim()}」`, {
        description: '它会以“未验证”的验证级别出现，可在库存与检查器里为它启用技能。',
      });
    } catch (submitError) {
      setErrors({ form: errorMessage(submitError) });
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || browsing;
  const previewSubdir = projectSubdir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '.myagent/skills';

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      kicker="Agent 注册表"
      title="添加自定义 Agent"
      description="为尚未内置的 Agent 声明它的技能目录。SkillShelf 会用与内置 Agent 相同的方式建立链接、验证并呈现真实状态。"
      size="md"
      blockClose={submitting}
      initialFocusRef={nameRef}
    >
      <form className="dialog-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="field">
          <label htmlFor="agent-name" className="field__label">
            名称 <span className="field__req">必填</span>
          </label>
          <input
            ref={nameRef}
            id="agent-name"
            type="text"
            className="input"
            placeholder="例如 MyAgent"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (errors.name) setErrors((prev) => ({ ...prev, name: undefined, form: undefined }));
            }}
            autoComplete="off"
            maxLength={60}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? 'agent-name-error' : 'agent-name-hint'}
          />
          {errors.name ? (
            <p id="agent-name-error" className="field__error" role="alert">
              <CircleAlert size={13} aria-hidden="true" />
              {errors.name}
            </p>
          ) : (
            <p id="agent-name-hint" className="field__hint">
              会显示在库存书签、检查器与设置里。
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="agent-global-dir" className="field__label">
            全局目录 <span className="field__req">必填</span>
          </label>
          <div className="input-row">
            <input
              ref={globalRef}
              id="agent-global-dir"
              type="text"
              className="input"
              placeholder="例如 ~/.myagent/skills"
              value={globalDir}
              onChange={(event) => {
                setGlobalDir(event.target.value);
                if (errors.globalDir) setErrors((prev) => ({ ...prev, globalDir: undefined, form: undefined }));
              }}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={errors.globalDir ? true : undefined}
              aria-describedby={errors.globalDir ? 'agent-global-error' : 'agent-global-hint'}
            />
            <button type="button" className="btn btn--soft" onClick={() => void handleBrowse()} disabled={busy}>
              {browsing ? <Spinner size={14} /> : <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />}
              {browsing ? '选择中…' : '浏览…'}
            </button>
          </div>
          {errors.globalDir ? (
            <p id="agent-global-error" className="field__error" role="alert">
              <CircleAlert size={13} aria-hidden="true" />
              {errors.globalDir}
            </p>
          ) : (
            <p id="agent-global-hint" className="field__hint">
              该 Agent 的用户级技能目录；全局启用会在这里创建链接。
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="agent-project-subdir" className="field__label">
            工作区相对项目目录 <span className="field__req">必填</span>
          </label>
          <input
            ref={projectRef}
            id="agent-project-subdir"
            type="text"
            className="input"
            placeholder=".myagent/skills"
            value={projectSubdir}
            onChange={(event) => {
              setProjectSubdir(event.target.value);
              if (errors.projectSubdir) setErrors((prev) => ({ ...prev, projectSubdir: undefined, form: undefined }));
            }}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errors.projectSubdir ? true : undefined}
            aria-describedby={errors.projectSubdir ? 'agent-project-error' : 'agent-project-hint'}
          />
          {errors.projectSubdir ? (
            <p id="agent-project-error" className="field__error" role="alert">
              <CircleAlert size={13} aria-hidden="true" />
              {errors.projectSubdir}
            </p>
          ) : (
            <p id="agent-project-hint" className="field__hint">
              相对于每个工作区根目录的路径，不要填写绝对路径。拼接方式：
              <code>&lt;工作区&gt;/{previewSubdir}</code>
              。工作区启用只在该目录下创建链接。
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="agent-effective-when" className="field__label">
            生效时机 <span className="field__opt">可选</span>
          </label>
          <input
            id="agent-effective-when"
            type="text"
            className="input"
            placeholder="例如：新会话启动时读取技能目录"
            value={effectiveWhen}
            onChange={(event) => setEffectiveWhen(event.target.value)}
            autoComplete="off"
            maxLength={120}
          />
          <p className="field__hint">
            会原样显示在检查器的“生效时机”里，帮助判断改动何时可见。留空则由 Agent 决定。
          </p>
        </div>

        {errors.form ? (
          <p className="inline-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            <span>{errors.form}</span>
          </p>
        ) : null}

        <div className="dialog-actions">
          <button type="button" className="btn btn--quiet" onClick={() => onOpenChange(false)} disabled={submitting}>
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={submitting || undefined}>
            {submitting ? <Spinner size={14} /> : null}
            {submitting ? '正在添加…' : '添加 Agent'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
