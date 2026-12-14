import { cn } from '../lib/cn';

/** Custom mark: two book spines resting on a shelf, with a terracotta bookmark ribbon. */
export function LogoGlyph({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={cn('logo-glyph', className)}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="32" height="32" rx="8.5" fill="var(--logo-tile)" />
      <rect x="7.6" y="8.2" width="2.7" height="15" rx="1.35" fill="var(--logo-ink)" />
      <rect x="11.7" y="10.2" width="2.2" height="13" rx="1.1" fill="var(--logo-ink)" opacity=".58" />
      <path d="M6.9 24.2h9" stroke="var(--logo-ink)" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M18.4 7.8h6v12.7l-3-2.2-3 2.2V7.8Z" fill="var(--logo-ribbon)" />
      <path d="M20.2 11.4h2.4" stroke="var(--logo-ribbon-ink)" strokeWidth="1.2" strokeLinecap="round" opacity=".65" />
    </svg>
  );
}

interface BrandLockupProps {
  size?: 'sm' | 'md' | 'lg';
  showChinese?: boolean;
  className?: string;
}

export function BrandLockup({ size = 'md', showChinese = true, className }: BrandLockupProps) {
  const glyphSize = size === 'lg' ? 44 : size === 'sm' ? 24 : 28;
  return (
    <div className={cn('brand-lockup', `brand-lockup--${size}`, className)}>
      <LogoGlyph size={glyphSize} />
      <span className="brand-lockup__text">
        <span className="brand-lockup__word">SkillShelf</span>
        {showChinese ? <span className="brand-lockup__tag">技能书架</span> : null}
      </span>
    </div>
  );
}
