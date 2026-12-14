import { cn } from '../lib/cn';

interface ArtProps {
  className?: string;
}

/** Empty shelf: two upright spines, a leaning book, a sprig and a bookmark. */
export function ShelfEmptyArt({ className }: ArtProps) {
  return (
    <svg
      className={cn('empty-art', className)}
      viewBox="0 0 230 150"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d="M42 120h146" stroke="var(--line-strong)" strokeWidth="1.5" />
        <path d="M55 120v7M175 120v7" stroke="var(--line-strong)" strokeWidth="1.5" />
        <rect x="68" y="54" width="24" height="66" rx="4" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />
        <path d="M73 65h14M73 71h9" stroke="var(--ink-4)" strokeWidth="1.4" opacity=".8" />
        <path d="M82 54h6v18l-3-2.2-3 2.2V54Z" fill="var(--accent)" />
        <rect x="95" y="66" width="12" height="54" rx="2.6" fill="var(--accent-soft)" stroke="var(--accent)" strokeWidth="1.2" opacity=".9" />
        <path d="M99 73v38" stroke="var(--accent)" strokeWidth="1.3" opacity=".45" />
        <rect x="110" y="61" width="15" height="59" rx="3" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />
        <path d="M114 71h7M114 77h5" stroke="var(--ink-4)" strokeWidth="1.4" opacity=".8" />
        <g transform="rotate(13 138 120)">
          <rect x="130" y="68" width="16" height="52" rx="3" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />
          <path d="M134 78h8" stroke="var(--ink-4)" strokeWidth="1.4" opacity=".8" />
        </g>
        <path d="M153 120V93l14-6v33" fill="var(--accent-soft)" stroke="var(--accent)" strokeWidth="1.2" opacity=".9" />
        <path d="M50 63c8-5 15-6 23-5M52 64c3-8 8-12 15-14M55 63c-2-6-2-10 0-15" stroke="var(--green-ink)" strokeWidth="1.5" opacity=".7" />
        <circle cx="179" cy="40" r="2.2" fill="var(--accent)" />
        <circle cx="190" cy="53" r="1.4" fill="var(--accent)" opacity=".55" />
        <circle cx="34" cy="84" r="1.6" fill="var(--green-ink)" opacity=".5" />
      </g>
    </svg>
  );
}

/** Quiet inbox: a sealed letter with a small seal and a sprig. */
export function InboxQuietArt({ className }: ArtProps) {
  return (
    <svg
      className={cn('empty-art', className)}
      viewBox="0 0 230 150"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d="M36 117h158" stroke="var(--line-strong)" strokeWidth="1.5" />
        <rect x="65" y="65" width="92" height="52" rx="6" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />
        <path d="M67 69l44 31 44-31" stroke="var(--ink-3)" strokeWidth="1.5" />
        <circle cx="111" cy="96" r="8.5" fill="var(--accent-soft)" stroke="var(--accent)" strokeWidth="1.3" />
        <path d="M107.6 96l2.6 2.6 4.2-4.8" stroke="var(--accent)" strokeWidth="1.6" />
        <path d="M161 86c5-13 13-21 25-25M165 92c-1-11 2-20 8-27" stroke="var(--green-ink)" strokeWidth="1.5" opacity=".7" />
        <path d="M61 52c9-4 16-4 24 0" stroke="var(--ink-4)" strokeWidth="1.4" opacity=".6" />
        <circle cx="188" cy="53" r="2.2" fill="var(--accent)" />
        <circle cx="53" cy="76" r="1.6" fill="var(--accent)" opacity=".55" />
        <circle cx="180" cy="98" r="1.4" fill="var(--green-ink)" opacity=".55" />
      </g>
    </svg>
  );
}

/** Remote sources: a closed book with a ribbon and a rising branch. */
export function SourcesEmptyArt({ className }: ArtProps) {
  return (
    <svg
      className={cn('empty-art', className)}
      viewBox="0 0 230 150"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d="M40 119h150" stroke="var(--line-strong)" strokeWidth="1.5" />
        <rect x="77" y="48" width="54" height="71" rx="5" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />
        <path d="M87 48v71" stroke="var(--ink-3)" strokeWidth="1.5" opacity=".65" />
        <rect x="97" y="64" width="24" height="5" rx="2.5" fill="var(--ink-4)" opacity=".45" />
        <rect x="97" y="76" width="17" height="5" rx="2.5" fill="var(--ink-4)" opacity=".3" />
        <path d="M117 48h10v25l-5-3.8-5 3.8V48Z" fill="var(--accent)" />
        <path d="M148 80c7-12 15-19 29-23M151 88c-2-13 2-24 9-32" stroke="var(--green-ink)" strokeWidth="1.5" opacity=".7" />
        <path d="M58 72c8-5 15-6 22-5" stroke="var(--ink-4)" strokeWidth="1.4" opacity=".6" />
        <circle cx="187" cy="47" r="2.2" fill="var(--accent)" />
        <circle cx="50" cy="87" r="1.6" fill="var(--green-ink)" opacity=".55" />
        <circle cx="196" cy="60" r="1.3" fill="var(--accent)" opacity=".55" />
      </g>
    </svg>
  );
}
