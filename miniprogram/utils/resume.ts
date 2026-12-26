/**
 * 上次播放进度。
 *
 * 微信小程序被关掉后，音频一定会停 —— 这是平台规定，代码改不了。
 * 所以「退出后还播」做不到，但可以做到「下次打开接着听」：
 * 把「哪首歌、播到第几秒、播放队列」存在手机本地，
 * 下次进小程序时问一句「继续上次的播放吗」，点了就跳回那一秒。
 *
 * 只存本地，不上云：这是「这台手机上次听到哪」，
 * 换设备时接着听反而会让人困惑。
 */

import { isSong } from './storage';
import type { Song } from './types';

const KEY = 'mp.resume.v1';

/** 播到 5 秒以内就退出的，不值得记（多半是刚点开就关了） */
const MIN_SECONDS = 5;
/** 距离结尾 10 秒内退出的，下次从头播，而不是卡在最后一句 */
const TAIL_SECONDS = 10;
/** 队列最多记 50 首，避免本地存储被撑大 */
const MAX_QUEUE = 50;

export interface ResumeState {
  song: Song;
  /** 秒 */
  position: number;
  /** 秒，0 表示未知 */
  duration: number;
  queue: Song[];
  index: number;
  at: number;
}

function readRaw(): unknown {
  try {
    return wx.getStorageSync(KEY) as unknown;
  } catch (error) {
    console.warn('[resume] 读取失败', error);
    return undefined;
  }
}

/** 读上次的播放进度；数据不完整或已经播完就返回 null */
export function readResume(): ResumeState | null {
  const raw = readRaw();
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  if (!isSong(entry.song)) return null;

  const position = typeof entry.position === 'number' ? entry.position : 0;
  const duration = typeof entry.duration === 'number' ? entry.duration : 0;
  if (position < MIN_SECONDS) return null;
  if (duration > 0 && position > duration - TAIL_SECONDS) return null;

  const queue: Song[] = Array.isArray(entry.queue)
    ? entry.queue.filter((item): item is Song => isSong(item)).slice(0, MAX_QUEUE)
    : [];
  const index = typeof entry.index === 'number' ? entry.index : 0;

  return {
    song: entry.song,
    position,
    duration,
    queue,
    index: Math.min(Math.max(index, 0), Math.max(queue.length - 1, 0)),
    at: typeof entry.at === 'number' ? entry.at : 0,
  };
}

/** 记下当前进度；条件不满足时顺手清掉旧记录，避免下次提示一个过期的位置 */
export function saveResume(
  song: Song | null,
  position: number,
  duration: number,
  queue: readonly Song[],
  index: number,
): void {
  if (!song) {
    clearResume();
    return;
  }
  if (!Number.isFinite(position) || position < MIN_SECONDS) {
    clearResume();
    return;
  }
  if (duration > 0 && position > duration - TAIL_SECONDS) {
    clearResume();
    return;
  }
  const state: ResumeState = {
    song,
    position: Math.floor(position),
    duration: Math.floor(duration > 0 ? duration : 0),
    queue: queue.slice(0, MAX_QUEUE),
    index,
    at: Date.now(),
  };
  try {
    wx.setStorageSync(KEY, state);
  } catch (error) {
    console.warn('[resume] 写入失败', error);
  }
}

export function clearResume(): void {
  try {
    wx.removeStorageSync(KEY);
  } catch (error) {
    console.warn('[resume] 清除失败', error);
  }
}
