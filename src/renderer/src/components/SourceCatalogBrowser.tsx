import { useEffect, useMemo, useState } from 'react';
import * as Checkbox from '@radix-ui/react-checkbox';
import { Check, ChevronDown, ChevronRight, Download, Minus } from 'lucide-react';
import { toast } from 'sonner';
import type { SourceCatalogSkill, SourceView } from '@shared/contracts';
import { api, describeSourceError } from '../lib/api';
import { cn } from '../lib/cn';
import { useRuntime } from '../hooks/useRuntime';
import { Spinner } from './ui';

interface SourceCatalogBrowserProps {
  source: SourceView;
}

function stateRank(skill: SourceCatalogSkill): number {
  if (skill.state === 'available') return 0;
  if (skill.state === 'installed') return 1;
  return 2;
}

export function SourceCatalogBrowser({ source }: SourceCatalogBrowserProps) {
  const runtime = useRuntime();
  const { adopt } = runtime;
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelected(new Set());
  }, [source.id]);

  const sortedSkills = useMemo(
    () =>
      [...source.skills].sort(
        (a, b) =>
          stateRank(a) - stateRank(b) ||
          a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
      ),
    [source.skills],
  );
  const available = useMemo(() => source.skills.filter((skill) => skill.state === 'available'), [source.skills]);
  const availableNames = useMemo(() => new Set(available.map((skill) => skill.name)), [available]);
  const selectedAvailable = useMemo(
    () => [...selected].filter((name) => availableNames.has(name)),
    [selected, availableNames],
  );

  const installedCount = source.skills.filter((skill) => skill.state === 'installed').length;
  const availableCount = available.length;

  const toggleSkill = (name: string, checked: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
    setError(null);
  };

  const toggleAll = (checked: boolean): void => {
    setSelected(checked ? new Set(available.map((skill) => skill.name)) : new Set());
    setError(null);
  };

  const handleInstall = async (): Promise<void> => {
    if (installing || selectedAvailable.length === 0) return;
    setInstalling(true);
    setError(null);
    try {
      const result = await api.installSourceSkills({
        sourceId: source.id,
        selectedNames: selectedAvailable,
      });
      adopt(result.snapshot);
      setSelected(new Set());
      toast.success(result.message, {
        description: `${source.label} · 已收录到书架，可在库存中为 Agent 启用`,
      });
    } catch (err) {
      setError(describeSourceError(err));
    } finally {
      setInstalling(false);
    }
  };

  const allSelected = availableCount > 0 && selectedAvailable.length === availableCount;
  const someSelected = selectedAvailable.length > 0 && selectedAvailable.length < availableCount;

  return (
    <section className="source-catalog" aria-label={`${source.label} 的仓库目录`}>
      <button
        type="button"
        className="source-catalog__toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? (
          <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
        ) : (
          <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
        )}
        <span className="source-catalog__toggle-label">仓库目录</span>
        <span className="source-catalog__toggle-meta">
          共 {source.skills.length} 个技能 · 已在书架 {installedCount} · 未收录 {availableCount}
        </span>
      </button>

      {expanded ? (
        <div className="source-catalog__body">
          {source.skills.length === 0 ? (
            <p className="source-note">
              <span>还没有扫描到仓库目录。点击“立即刷新”读取当前提交的完整技能列表。</span>
            </p>
          ) : (
            <>
              <div className="catalog-toolbar">
                <p className="catalog-toolbar__hint">
                  来源保管整个仓库；勾选未收录的技能即可补进书架，其余保持原样。
                </p>
                {availableCount > 0 ? (
                  <div className="candidate-all">
                    <Checkbox.Root
                      id={`source-select-all-${source.id}`}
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
                    <label htmlFor={`source-select-all-${source.id}`} className="candidate-all__label">
                      {allSelected ? '取消全选' : '全选未收录'}
                    </label>
                  </div>
                ) : null}
              </div>

              <ul className="catalog-list">
                {sortedSkills.map((skill) => {
                  const checkboxId = `catalog-${source.id}-${skill.pathInSource.replace(/[^a-zA-Z0-9]+/g, '-')}`;
                  const selectable = skill.state === 'available';
                  return (
                    <li key={`${skill.name}-${skill.pathInSource}`} className={cn('catalog-item', !selectable && 'is-static')}>
                      {selectable ? (
                        <Checkbox.Root
                          id={checkboxId}
                          className="checkbox candidate__checkbox"
                          checked={selected.has(skill.name)}
                          onCheckedChange={(checked) => toggleSkill(skill.name, checked === true)}
                        >
                          <Checkbox.Indicator className="checkbox__indicator">
                            <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                          </Checkbox.Indicator>
                        </Checkbox.Root>
                      ) : (
                        <span className="catalog-item__spacer" aria-hidden="true" />
                      )}
                      <div className="catalog-item__main">
                        <div className="candidate__headline">
                          {selectable ? (
                            <label htmlFor={checkboxId} className="candidate__name">
                              {skill.name}
                            </label>
                          ) : (
                            <span className="candidate__name">{skill.name}</span>
                          )}
                          {skill.state === 'installed' ? (
                            <span className="stamp stamp--quiet">已在书架</span>
                          ) : null}
                          {skill.state === 'blocked' ? (
                            <span className="stamp stamp--warn">{skill.reason ?? '不可收录'}</span>
                          ) : null}
                        </div>
                        <p className="candidate__desc">{skill.description?.trim() || '未填写描述。'}</p>
                      </div>
                    </li>
                  );
                })}
              </ul>

              {selectedAvailable.length > 0 ? (
                <div className="catalog-actions">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={installing}
                    aria-busy={installing || undefined}
                    onClick={() => void handleInstall()}
                  >
                    {installing ? <Spinner size={13} /> : <Download size={14} strokeWidth={1.9} aria-hidden="true" />}
                    {installing ? '正在收录…' : `收录 ${selectedAvailable.length} 个技能`}
                  </button>
                </div>
              ) : null}
              {error ? (
                <p className="inline-error" role="alert">
                  {error}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
