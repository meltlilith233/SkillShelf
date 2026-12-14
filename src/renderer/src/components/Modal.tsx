import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { cn } from '../lib/cn';

interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  kicker?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  blockClose?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
}

/** Shared accessible dialog shell: Radix Dialog with Title, Description and Esc handling. */
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  kicker,
  size = 'md',
  blockClose = false,
  initialFocusRef,
  className,
  children,
}: ModalProps) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && blockClose) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className={cn('dialog-content', `dialog-content--${size}`, className)}
          onOpenAutoFocus={(event) => {
            if (initialFocusRef?.current) {
              event.preventDefault();
              initialFocusRef.current.focus();
            }
          }}
        >
          {kicker ? (
            <p className="dialog-kicker">
              <span className="overline__rule" aria-hidden="true" />
              {kicker}
            </p>
          ) : null}
          <Dialog.Title className="dialog-title">{title}</Dialog.Title>
          {description ? (
            <Dialog.Description className="dialog-desc">{description}</Dialog.Description>
          ) : (
            <Dialog.Description className="sr-only">对话框</Dialog.Description>
          )}
          {children}
          <Dialog.Close asChild>
            <button type="button" className="icon-btn dialog-close" aria-label="关闭对话框">
              <X size={18} strokeWidth={1.8} />
            </button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
