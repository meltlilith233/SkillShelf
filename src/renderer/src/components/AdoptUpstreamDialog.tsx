import type { InboxIssue } from '@shared/contracts';
import { ConfirmDialog } from './ConfirmDialog';

interface AdoptUpstreamDialogProps {
  issue: InboxIssue | null;
  onClose: () => void;
  onConfirm: (issue: InboxIssue) => void;
}

/** Shared confirmation before overwriting local edits with the upstream version. */
export function AdoptUpstreamDialog({ issue, onClose, onConfirm }: AdoptUpstreamDialogProps) {
  const skillLabel = issue?.skillName ? `「${issue.skillName}」` : '这个技能';
  const sourceLabel = issue?.sourceLabel ? `来自 ${issue.sourceLabel} 的` : '';
  return (
    <ConfirmDialog
      open={issue !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      kicker="覆盖本地改动"
      title="采用上游版本？"
      tone="danger"
      confirmLabel="采用上游并覆盖"
      cancelLabel="先保留本地"
      description={
        <>
          将用{sourceLabel}上游版本覆盖{skillLabel}在本机的改动，并恢复自动更新。
          <strong>覆盖后，本地改动无法找回。</strong>
        </>
      }
      onConfirm={() => {
        if (issue) onConfirm(issue);
      }}
    >
      {issue?.body ? <p className="confirm__context">{issue.body}</p> : null}
    </ConfirmDialog>
  );
}
