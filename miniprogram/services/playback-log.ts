/**
 * 播放自检日志。
 *
 * 为什么需要它：**小程序在后台到底有没有连续播放，只有真机能回答**。
 * 但真机上拿日志很别扭（要开真机调试 / 抓 vConsole），所以这里把
 * 「进后台 / 回前台 / 起播 / 播完 / 失败」记成一条时间线存在本地，
 * 用户回到小程序点一下就能看到结论，不需要开发者工具。
 *
 * 只记打字级别的信息（歌名 + 时间），不涉及任何隐私内容；
 * 环形缓冲 40 条，超过就丢最旧的。
 */
const KEY = 'mp.playlog.v1';
const MAX = 40;

export type PlaybackEventKind = 'bg-on' | 'bg-off' | 'play' | 'ended' | 'error';

export interface PlaybackEvent {
  at: number;
  kind: PlaybackEventKind;
  /** 歌名或错误文案 */
  text: string;
  /** 这条事件发生时小程序是否在后台 */
  bg: boolean;
}

let cache: PlaybackEvent[] | null = null;

function load(): PlaybackEvent[] {
  if (cache) return cache;
  try {
    const raw = wx.getStorageSync(KEY) as unknown;
    if (!Array.isArray(raw)) {
      cache = [];
      return cache;
    }
    const list: PlaybackEvent[] = [];
    raw.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const entry = item as Record<string, unknown>;
      const kind = entry.kind;
      if (typeof kind !== 'string') return;
      if (kind !== 'bg-on' && kind !== 'bg-off' && kind !== 'play' && kind !== 'ended' && kind !== 'error') {
        return;
      }
      list.push({
        at: typeof entry.at === 'number' ? entry.at : 0,
        kind,
        text: typeof entry.text === 'string' ? entry.text : '',
        bg: entry.bg === true,
      });
    });
    cache = list;
    return cache;
  } catch (error) {
    console.warn('[playlog] 读取失败', error);
    cache = [];
    return cache;
  }
}

function save(list: PlaybackEvent[]): void {
  cache = list;
  try {
    wx.setStorageSync(KEY, list);
  } catch (error) {
    console.warn('[playlog] 写入失败', error);
  }
}

/** 记一笔（歌名传空串表示与歌无关的系统事件） */
export function recordPlaybackEvent(
  kind: PlaybackEventKind,
  text: string,
  bg: boolean,
): void {
  const list = load().slice();
  list.push({ at: Date.now(), kind, text, bg });
  save(list.length > MAX ? list.slice(list.length - MAX) : list);
}

/** 最近的事件，按时间正序返回 */
export function playbackEvents(): PlaybackEvent[] {
  return load().slice();
}

export function clearPlaybackEvents(): void {
  save([]);
}

export interface BackgroundCheck {
  /** 后台期间成功起播的歌曲数 */
  plays: number;
  /** 后台期间播完的次数 */
  ended: number;
  /** 后台期间报错的次数 */
  errors: number;
  /** 最近一次后台起播的歌名 */
  lastSong: string;
  hasData: boolean;
}

/** 汇总「后台连播」情况，给设置页一句话结论用（配合 Song 参数只为类型对齐） */
export function backgroundCheck(): BackgroundCheck {
  const list = load();
  let plays = 0;
  let ended = 0;
  let errors = 0;
  let lastSong = '';
  list.forEach((item) => {
    if (!item.bg) return;
    if (item.kind === 'play') {
      plays += 1;
      if (item.text) lastSong = item.text;
    } else if (item.kind === 'ended') {
      ended += 1;
    } else if (item.kind === 'error') {
      errors += 1;
    }
  });
  return { plays, ended, errors, lastSong, hasData: list.length > 0 };
}

/** 供界面展示的一行摘要 */
export function backgroundSummary(): string {
  const check = backgroundCheck();
  if (!check.hasData) return '还没有记录';
  if (check.plays === 0) return `后台起播 0 首${check.errors > 0 ? ` · 报错 ${check.errors} 次` : ''}`;
  return `后台起播 ${check.plays} 首${check.lastSong ? ` · 最近《${check.lastSong}》` : ''}`;
}

/** 补零到两位（不用 padStart：低版本 iOS 的 JSCore 没有它） */
function two(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 把事件整理成可展示的文本（最新在上） */
export function playbackLogText(limit = 8): string {
  const list = load().slice(-limit).reverse();
  if (list.length === 0) return '还没有记录。';
  return list
    .map((item) => {
      const date = new Date(item.at);
      const hh = two(date.getHours());
      const mm = two(date.getMinutes());
      const ss = two(date.getSeconds());
      const where = item.bg ? '后台' : '前台';
      let action = '';
      if (item.kind === 'play') action = `起播《${item.text}》`;
      else if (item.kind === 'ended') action = `播完《${item.text}》`;
      else if (item.kind === 'error') action = `失败：${item.text}`;
      else if (item.kind === 'bg-on') action = '切到后台';
      else action = '回到前台';
      return `${hh}:${mm}:${ss} [${where}] ${action}`;
    })
    .join('\n');
}

