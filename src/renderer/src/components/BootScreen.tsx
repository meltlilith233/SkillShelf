import { RefreshCw } from 'lucide-react';
import { LogoGlyph } from './BrandMark';
import { Spinner } from './ui';

export function BootScreen() {
  return (
    <div className="boot-screen" role="status" aria-live="polite">
      <div className="boot-screen__inner">
        <LogoGlyph size={48} className="boot-screen__logo" />
        <p className="boot-screen__wordmark">SkillShelf</p>
        <p className="boot-screen__tag">技能书架</p>
        <div className="boot-screen__status">
          <Spinner size={13} />
          <span>正在整理书架…</span>
        </div>
      </div>
      <div className="boot-screen__shelf" aria-hidden="true" />
    </div>
  );
}

interface BootErrorScreenProps {
  message: string;
  bridgeMissing: boolean;
  onRetry: () => void;
}

export function BootErrorScreen({ message, bridgeMissing, onRetry }: BootErrorScreenProps) {
  return (
    <div className="boot-screen boot-screen--error" role="alert">
      <div className="boot-screen__inner">
        <LogoGlyph size={44} />
        <p className="boot-screen__wordmark">SkillShelf</p>
        <h1 className="boot-error__title">没能打开书架</h1>
        <p className="boot-error__message">{message}</p>
        {bridgeMissing ? (
          <p className="boot-error__hint">
            当前界面没有连接到桌面桥接（<code>window.skillshelf</code>）。请从 SkillShelf
            桌面应用启动；开发环境下请确认 preload 已注入。
          </p>
        ) : null}
        <button type="button" className="btn btn--primary boot-error__retry" onClick={onRetry}>
          <RefreshCw size={15} aria-hidden="true" />
          重试
        </button>
      </div>
    </div>
  );
}
