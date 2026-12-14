import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import type { ReactElement, ReactNode } from 'react';

interface TipProps {
  content: ReactNode;
  children: ReactElement;
  side?: 'top' | 'right' | 'bottom' | 'left';
}

/** Styled tooltip used for bookmark state, matrix cells and other compact controls. */
export function Tip({ content, children, side = 'top' }: TipProps) {
  return (
    <TooltipPrimitive.Root delayDuration={280}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          className="tip"
          side={side}
          sideOffset={7}
          collisionPadding={12}
          avoidCollisions
        >
          {content}
          <TooltipPrimitive.Arrow className="tip__arrow" width={9} height={5} />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
