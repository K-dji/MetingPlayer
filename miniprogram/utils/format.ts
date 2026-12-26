/** 秒 -> mm:ss，未知时长返回 --:-- */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
  const total = Math.floor(seconds);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
}

/** 秒 -> mm:ss，0 显示 00:00（用于播放进度） */
export function formatPosition(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
}

/** 播放量等大数字 -> 1.2万 / 3.4亿 */
export function formatCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  if (count >= 100000000) return `${(count / 100000000).toFixed(1)}亿`;
  if (count >= 10000) return `${(count / 10000).toFixed(1)}万`;
  return String(Math.floor(count));
}

/** Meting 的歌手字段常是 "A / B" 或数组拼接，这里统一拆分 */
export function splitArtists(artist: string): string[] {
  return artist
    .split(/\s*\/\s*|\s*、\s*|&/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 取第一个字做封面占位 */
export function initialOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '♪';
  return trimmed.slice(0, 1).toUpperCase();
}

/** 时间戳 -> 相对时间 */
export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!timestamp) return '';
  const diff = now - timestamp;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)} 天前`;
  const date = new Date(timestamp);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 0~1 -> 百分比整数，避免出现 NaN */
export function toPercent(current: number, total: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((current / total) * 100)));
}

/** 截断过长文本 */
export function ellipsis(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}
