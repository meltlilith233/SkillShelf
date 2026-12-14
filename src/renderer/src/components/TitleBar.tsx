import { useEffect, useState } from 'react';
import { Command, Minus, Search, Square, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, errorMessage } from '../lib/api';
import { cn } from '../lib/cn';
import { useRuntime } from '../hooks/useRuntime';
import { LogoGlyph } from './BrandMark';
import { Kbd } from './ui';

function maximizedByGeometry(): boolean {
  if (typeof window === 'undefined') return false;
  const screen = window.screen;
  const availWidth = screen.availWidth || screen.width;
  const availHeight = screen.availHeight || screen.height;
  return window.outerWidth >= availWidth - 2 && window.outerHeight >= availHeight - 2;
}

function RestoreGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
      <rect x="1.5" y="4.1" width="7.4" height="7.4" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M4.2 4V2.8c0-.65.52-1.2 1.2-1.2h4.9c.65 0 1.2.52 1.2 1.2v4.9c0 .65-.52 1.2-1.2 1.2H9.1"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface TitleBarProps {
  onSearch: () => void;
  onOpenCommand: () => void;
}

/**
 * Frameless, self-drawn title bar. Drag area is the bar itself; interactive
 * elements opt out with `data-no-drag`. Double-clicking blank drag area
 * toggles maximize on Windows/Linux (macOS keeps its native traffic lights).
 */
export function TitleBar({ onSearch, onOpenCommand }: TitleBarProps) {
  const { app } = useRuntime();
  const isMac = app.platform === 'darwin';
  const [maximized, setMaximized] = useState<boolean>(maximizedByGeometry);

  useEffect(() => {
    if (isMac) return;
    const onResize = (): void => setMaximized(maximizedByGeometry());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [isMac]);

  const toggleMaximize = async (): Promise<void> => {
    try {
      const next = await api.toggleMaximizeWindow();
      setMaximized(typeof next === 'boolean' ? next : maximizedByGeometry());
    } catch (error) {
      toast.error('窗口没有响应', { description: errorMessage(error) });
    }
  };

  const minimize = (): void => {
    void api.minimizeWindow().catch((error: unknown) => {
      toast.error('窗口没有响应', { description: errorMessage(error) });
    });
  };

  const close = (): void => {
    void api.closeWindow().catch((error: unknown) => {
      toast.error('窗口没有响应', { description: errorMessage(error) });
    });
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLElement>): void => {
    if (isMac || event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-no-drag], button, a, input, [role="button"]')) return;
    void toggleMaximize();
  };

  return (
    <header className={cn('titlebar', isMac && 'titlebar--mac')} onDoubleClick={handleDoubleClick}>
      <div className="titlebar__brand" aria-label="SkillShelf 技能书架">
        <LogoGlyph size={25} />
        <span className="titlebar__word">SkillShelf</span>
        <span className="titlebar__cn" aria-hidden="true">
          技能书架
        </span>
      </div>

      <div className="titlebar__drag-fill" aria-hidden="true" />

      <div className="titlebar__tools" data-no-drag>
        <button
          type="button"
          className="titlebar__tool"
          onClick={onSearch}
          aria-label="搜索技能（快捷键 /）"
        >
          <Search size={15} strokeWidth={1.8} aria-hidden="true" />
          <span className="titlebar__tool-label">搜索</span>
          <Kbd>/</Kbd>
        </button>
        <button
          type="button"
          className="titlebar__tool"
          onClick={onOpenCommand}
          aria-label={`打开命令面板（${isMac ? 'Command K' : 'Ctrl K'}）`}
        >
          <Command size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="titlebar__tool-label">命令</span>
          <Kbd>{isMac ? '⌘ K' : 'Ctrl K'}</Kbd>
        </button>
      </div>

      {!isMac ? (
        <div className="titlebar__window-controls" data-no-drag>
          <button type="button" className="win-btn" aria-label="最小化窗口" title="最小化" onClick={minimize}>
            <Minus size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="win-btn"
            aria-label={maximized ? '还原窗口' : '最大化窗口'}
            title={maximized ? '还原' : '最大化'}
            onClick={() => void toggleMaximize()}
          >
            {maximized ? <RestoreGlyph /> : <Square size={11.5} strokeWidth={1.8} aria-hidden="true" />}
          </button>
          <button type="button" className="win-btn win-btn--close" aria-label="关闭窗口" title="关闭" onClick={close}>
            <X size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </header>
  );
}
