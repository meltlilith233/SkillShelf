import type { ReactNode } from 'react';
import type { AgentView } from '@shared/contracts';
import { cn } from '../lib/cn';
import { agentShortName } from '../lib/derive';

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn('spinner', className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn('kbd', className)}>{children}</kbd>;
}

function tealLetters(name: string, short: string): string {
  const capitals = name.match(/[A-Z]/g);
  if (capitals && capitals.length >= 2) return `${capitals[0]}${capitals[1]}`;
  if (/^[A-Za-z]/.test(short)) {
    return short.slice(0, 2).replace(/^./, (char) => char.toUpperCase());
  }
  return short.slice(0, 2);
}

function toneOf(agent: AgentView): number {
  let hash = 0;
  for (let i = 0; i < agent.id.length; i += 1) {
    hash = (hash * 31 + agent.id.charCodeAt(i)) % 9973;
  }
  return hash % 5;
}

/** Small monogram tile used for an agent. Never a brand logo, never a color-only signal. */
export function AgentGlyph({
  agent,
  size = 26,
  className,
}: {
  agent: AgentView;
  size?: number;
  className?: string;
}) {
  const short = agentShortName(agent);
  const letters = tealLetters(agent.name, short);
  return (
    <span
      className={cn('agent-glyph', `agent-glyph--tone-${toneOf(agent)}`, className)}
      style={{ width: size, height: size, fontSize: Math.max(9.5, Math.round(size * 0.36)) }}
      aria-hidden="true"
    >
      {letters}
    </span>
  );
}
