import { toast } from 'sonner';
import type { RefreshReport, RefreshResult } from '@shared/contracts';

export type ToastTone = 'success' | 'warning' | 'error' | 'info';

export interface RefreshToast {
  tone: ToastTone;
  title: string;
  description?: string;
}

export function showToneToast(tone: ToastTone, title: string, description?: string): void {
  const options = description ? { description } : undefined;
  switch (tone) {
    case 'success':
      toast.success(title, options);
      break;
    case 'warning':
      toast.warning(title, options);
      break;
    case 'error':
      toast.error(title, options);
      break;
    default:
      toast(title, options);
  }
}

/** Human summary for one source refresh, based on the report the backend verified. */
export function reportRefreshToast(report: RefreshReport | undefined, fallbackLabel: string): RefreshToast {
  const label = report?.sourceLabel || fallbackLabel;
  if (!report) {
    return { tone: 'info', title: `「${label}」已检查` };
  }
  const detail = report.summary?.trim() || report.title?.trim() || undefined;
  switch (report.outcome) {
    case 'updated':
      return { tone: 'success', title: `「${label}」已更新`, description: detail };
    case 'up-to-date':
      return { tone: 'success', title: `「${label}」已是最新`, description: detail };
    case 'attention':
      return { tone: 'warning', title: `「${label}」有需要留意的事项`, description: detail };
    case 'failed':
      return { tone: 'error', title: `「${label}」刷新失败`, description: detail };
    default:
      return { tone: 'info', title: `「${label}」已检查`, description: detail };
  }
}

/** Aggregate summary for "refresh all". */
export function refreshAllToast(result: RefreshResult): RefreshToast {
  const reports = result.reports ?? [];
  if (reports.length === 0) {
    return { tone: 'info', title: '刷新完成', description: '还没有远端来源可以刷新。' };
  }
  const updated = reports.filter((r) => r.outcome === 'updated').length;
  const clean = reports.filter((r) => r.outcome === 'up-to-date').length;
  const attention = reports.filter((r) => r.outcome === 'attention').length;
  const failed = reports.filter((r) => r.outcome === 'failed').length;

  const parts: string[] = [];
  if (updated > 0) parts.push(`更新 ${updated} 个来源`);
  if (clean > 0) parts.push(`${clean} 个已是最新`);
  if (attention > 0) parts.push(`${attention} 个需留意`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  const description = parts.length > 0 ? `${parts.join('，')}。` : undefined;

  if (failed > 0) {
    return { tone: 'error', title: '刷新完成，有来源失败', description };
  }
  if (attention > 0) {
    return { tone: 'warning', title: '刷新完成，有需要留意的事项', description };
  }
  if (updated > 0) {
    return { tone: 'success', title: '刷新完成', description };
  }
  return { tone: 'success', title: '刷新完成，一切如新', description };
}
