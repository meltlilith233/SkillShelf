import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { CircleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { Spinner } from './ui';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  pending?: boolean;
  error?: string | null;
  kicker?: string;
  onConfirm: () => void;
  children?: ReactNode;
}

/**
 * Explicit confirmation for destructive actions. The action button stays
 * controllable: the parent closes the dialog after the operation settles.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'danger',
  pending = false,
  error,
  kicker,
  onConfirm,
  children,
}: ConfirmDialogProps) {
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="dialog-overlay" />
        <AlertDialog.Content className="dialog-content dialog-content--sm confirm-dialog">
          {kicker ? (
            <p className="dialog-kicker dialog-kicker--danger">
              <span className="overline__rule" aria-hidden="true" />
              {kicker}
            </p>
          ) : null}
          <AlertDialog.Title className="dialog-title">{title}</AlertDialog.Title>
          <AlertDialog.Description asChild>
            <div className="dialog-desc confirm-dialog__desc">{description}</div>
          </AlertDialog.Description>
          {children}
          {error ? (
            <p className="inline-error" role="alert">
              <CircleAlert size={15} aria-hidden="true" />
              <span>{error}</span>
            </p>
          ) : null}
          <div className="dialog-actions">
            <AlertDialog.Cancel asChild>
              <button type="button" className="btn btn--quiet" disabled={pending}>
                {cancelLabel}
              </button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <button
                type="button"
                className={cn('btn', tone === 'danger' ? 'btn--danger' : 'btn--primary')}
                disabled={pending}
                aria-busy={pending || undefined}
                onClick={(event) => {
                  event.preventDefault();
                  onConfirm();
                }}
              >
                {pending ? <Spinner size={14} /> : null}
                {pending ? '处理中…' : confirmLabel}
              </button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
