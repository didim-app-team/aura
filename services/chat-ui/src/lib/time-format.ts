/** Chat time labels: sidebar "N분 전" and message header timestamp. */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function dateLabel(d: Date): string {
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}

/** ISO → "방금 전" · "N분 전" · "N시간 전" · "N일 전" · (≥7d) "YYYY. M. D." */
export function formatRelativeTime(
  iso: string | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = nowMs - t;
  if (diff < MIN) return '방금 전';
  if (diff < HOUR) return `${Math.floor(diff / MIN)}분 전`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}시간 전`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}일 전`;
  return dateLabel(new Date(t));
}

/** epoch ms → "2026. 12. 11. 오후 05:04" (local time). */
export function formatMessageTime(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  const ampm = h < 12 ? '오전' : '오후';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const hh = String(h12).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${dateLabel(d)} ${ampm} ${hh}:${mm}`;
}
