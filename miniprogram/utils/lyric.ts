/**
 * 歌词工具：拉取 + 解析 LRC。
 *
 * 歌词来源有两处：
 *  1. 搜索结果里自带的 lyricUrl（Meting 的 type=lrc 地址）
 *  2. 用当前实例按 id 现拼一个 type=lrc 地址
 *
 * 拿不到就返回空数组，界面显示「暂无歌词」，不会让页面空着或报错。
 */

import { DEFAULT_API_TEMPLATE } from '../config/env';
import { getPlatform } from './platforms';
import { request } from './request';
import { getSettings } from './storage';
import type { Song } from './types';

export interface LyricLine {
  /** 这一句开始的时间，秒 */
  time: number;
  text: string;
}

/** 歌词缓存：同一首歌来回切不用重复请求 */
const lyricCache = new Map<string, LyricLine[]>();
const LYRIC_TTL = 30 * 60 * 1000;
const lyricAt = new Map<string, number>();

function cacheKeyOf(song: Song): string {
  return `${song.source}|${song.id}`;
}

/** 把 [00:12.34] 这类时间标签解析成秒 */
function parseTimeTag(tag: string): number {
  const match = tag.match(/^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/);
  if (!match) return -1;
  const min = Number(match[1] ?? 0);
  const sec = Number(match[2] ?? 0);
  const fracRaw = match[3] ?? '0';
  // 两位是百分秒，三位是毫秒
  const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw) / 100;
  if (!Number.isFinite(min) || !Number.isFinite(sec) || !Number.isFinite(frac)) return -1;
  return min * 60 + sec + frac;
}

/**
 * 解析 LRC 文本。
 *
 * 一行里可能有多个时间标签（副歌重复），每个标签都要生成一句。
 * 元信息行（[ti:] [ar:] 之类）直接跳过。
 */
export function parseLrc(text: string): LyricLine[] {
  if (!text) return [];
  const lines: LyricLine[] = [];
  const rows = text.split(/\r?\n/);

  rows.forEach((row) => {
    const trimmed = row.trim();
    if (!trimmed) return;

    const tags = trimmed.match(/\[[^\]]*\]/g);
    if (!tags || tags.length === 0) return;

    const content = trimmed.replace(/\[[^\]]*\]/g, '').trim();
    const times: number[] = [];
    tags.forEach((tag) => {
      const inner = tag.slice(1, -1);
      // [ti:xxx] / [ar:xxx] / [offset:0] 这类不是时间
      if (/^[a-zA-Z]+:/.test(inner)) return;
      const seconds = parseTimeTag(inner);
      if (seconds >= 0) times.push(seconds);
    });
    if (times.length === 0) return;

    times.forEach((time) => {
      lines.push({ time, text: content });
    });
  });

  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** 用当前实例拼一个歌词地址 */
function buildLyricUrl(song: Song): string {
  const settings = getSettings();
  const template = settings.apiTemplate || DEFAULT_API_TEMPLATE;
  const server = getPlatform(song.source).server;
  return template
    .replace(/\{server\}/g, encodeURIComponent(server))
    .replace(/\{type\}/g, 'lrc')
    .replace(/\{id\}/g, encodeURIComponent(song.id))
    .replace(/\{quality\}/g, encodeURIComponent(settings.quality));
}

/** 接口可能直接返回 LRC 文本，也可能返回 JSON 里带 lrc 字段 */
function extractLrc(payload: unknown): string {
  if (typeof payload === 'string') {
    const text = payload.trim();
    if (!text) return '';
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return extractLrc(JSON.parse(text) as unknown);
      } catch (error) {
        return text;
      }
    }
    return text;
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const keys = ['lrc', 'lyric', 'lyrics', 'text', 'data'];
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
      if (value && typeof value === 'object') {
        const nested = extractLrc(value);
        if (nested) return nested;
      }
    }
  }
  return '';
}

/**
 * 拉取并解析一首歌的歌词。
 * 失败或没有歌词时返回空数组，调用方据此显示「暂无歌词」。
 */
export async function fetchLyric(song: Song): Promise<LyricLine[]> {
  const key = cacheKeyOf(song);
  const hit = lyricCache.get(key);
  const at = lyricAt.get(key) ?? 0;
  if (hit && Date.now() - at < LYRIC_TTL) return hit;

  const urls: string[] = [];
  if (song.lyricUrl && song.lyricUrl.indexOf('http') === 0) urls.push(song.lyricUrl);
  const built = buildLyricUrl(song);
  if (built && urls.indexOf(built) < 0) urls.push(built);

  for (const url of urls) {
    try {
      const payload = await request<unknown>({ url, timeout: 10000 });
      const text = extractLrc(payload);
      const lines = parseLrc(text);
      if (lines.length > 0) {
        lyricCache.set(key, lines);
        lyricAt.set(key, Date.now());
        return lines;
      }
    } catch (error) {
      console.warn('[lyric] 拉取失败', url, error);
    }
  }

  // 没歌词也缓存一下，避免每次切歌都白打一次接口
  lyricCache.set(key, []);
  lyricAt.set(key, Date.now());
  return [];
}

/**
 * 根据播放进度找出当前应该高亮第几句。
 *
 * 返回 -1 表示还没到第一句（前奏）。
 * 用二分查找，长歌词也不会卡。
 */
export function activeLineIndex(lines: readonly LyricLine[], currentTime: number): number {
  if (lines.length === 0) return -1;
  if (currentTime < (lines[0]?.time ?? 0)) return -1;

  let low = 0;
  let high = lines.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const line = lines[mid];
    if (!line) break;
    if (line.time <= currentTime) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

/** 清掉某首歌的歌词缓存 */
export function invalidateLyric(song: Song): void {
  const key = cacheKeyOf(song);
  lyricCache.delete(key);
  lyricAt.delete(key);
}
