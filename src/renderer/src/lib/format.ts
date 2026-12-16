function toDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** "14:32" in the user's local time. */
export function formatTime(value?: string | null): string {
  const date = toDate(value);
  if (!date) return '—';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** "12月15日 14:32", adding the year when it differs from the current year. */
export function formatDateTime(value?: string | null): string {
  const date = toDate(value);
  if (!date) return '—';
  const now = new Date();
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 ${formatTime(value)}`;
}

/** Compact relative phrasing for activity feeds and footers. */
export function formatRelative(value?: string | null): string {
  const date = toDate(value);
  if (!date) return '尚未发生';
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  if (diff < 0) return formatDateTime(value);

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (dayDiff === 0) {
    if (diff < 45_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`;
    return `${Math.max(1, Math.floor(diff / 3_600_000))} 小时前`;
  }
  if (dayDiff === 1) return `昨天 ${formatTime(value)}`;
  if (dayDiff > 1 && dayDiff < 7) return `${date.getMonth() + 1}月${date.getDate()}日 ${formatTime(value)}`;
  return formatDateTime(value);
}

/** Exact timestamp for tooltips and `<time title>`. */
export function formatExact(value?: string | null): string {
  const date = toDate(value);
  if (!date) return '未知时间';
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${formatTime(value)}:${pad2(date.getSeconds())}`;
}

export function formatRefreshInterval(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '自动刷新已关闭';
  if (minutes < 60) return `每 ${minutes} 分钟`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

export function formatDuration(start?: string | null, end?: string | null): string | null {
  const from = toDate(start);
  const to = toDate(end);
  if (!from || !to || to.getTime() < from.getTime()) return null;
  const ms = to.getTime() - from.getTime();
  if (ms < 1000) return '不到 1 秒';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
}
