/**
 * 收藏服务：纯本机存储。
 *
 * 2026-12-31 改版：彻底移除云端同步。
 *   收藏是本机 storage（mp.favorites.v3）里的唯一真相：点一下立刻生效，
 *   没网、没登录、云环境没开通都不影响，任何情况下不会再冒云端错误。
 *   对外接口保持不变（favoritesCloudEnabled / toggleFavoriteCloud 等名字保留），
 *   页面代码无需改动。
 */

import { isPlatformKey } from '../utils/platforms';
import type { PlatformKey, Song } from '../utils/types';

const STORE_KEY = 'mp.favorites.v3';
const MIGRATED_KEY = 'mp.favorites.migrated.v1';
/** 旧版本留下的存储，迁移一次后清掉 */
const LEGACY_KEYS = ['mp.favorites.v2', 'mp.favorites.v1', 'mp.favorites.pending.v1'];
/** 本机最多留多少首，避免 storage 被撑爆 */
const MAX_ITEMS = 500;

/* ------------------------------ 数据结构 ------------------------------ */

/** 存进本机的收藏，只保留展示需要的字段（播放地址会过期，不存） */
interface StoredSong {
  id: string;
  source: PlatformKey;
  name: string;
  artist: string;
  album: string;
  cover: string;
  duration: number;
}

function keyOf(song: StoredSong): string {
  return `${song.source}|${song.id}`;
}

function toStored(song: Song): StoredSong {
  return {
    id: song.id,
    source: song.source,
    name: song.name || '未知歌曲',
    artist: song.artist || '未知歌手',
    album: song.album || '',
    cover: song.cover || '',
    duration: typeof song.duration === 'number' ? song.duration : 0,
  };
}

function toSong(song: StoredSong): Song {
  return {
    id: song.id,
    name: song.name,
    artist: song.artist,
    album: song.album,
    cover: song.cover,
    url: '',
    lyricUrl: '',
    source: song.source,
    duration: song.duration,
  };
}

/**
 * 把任意来源的原始记录转成 StoredSong。
 *
 * 同时兼容两种写法：本机新格式（id）、旧云数据库导出记录（songId）。
 * 字段不合法就丢掉。
 */
function normalizeItem(raw: unknown): StoredSong | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;

  const id = typeof item.id === 'string' ? item.id : typeof item.songId === 'string' ? item.songId : '';
  const source = item.source;
  if (!id || !isPlatformKey(source)) return null;

  return {
    id,
    source,
    name: typeof item.name === 'string' && item.name ? item.name : '未知歌曲',
    artist: typeof item.artist === 'string' ? item.artist : '未知歌手',
    album: typeof item.album === 'string' ? item.album : '',
    cover: typeof item.cover === 'string' ? item.cover : '',
    duration: typeof item.duration === 'number' ? item.duration : 0,
  };
}

function normalizeList(raw: unknown): StoredSong[] {
  if (!Array.isArray(raw)) return [];
  const list: StoredSong[] = [];
  const seen = new Set<string>();
  raw.forEach((item) => {
    const song = normalizeItem(item);
    if (!song) return;
    const key = keyOf(song);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(song);
  });
  return list;
}

/* ------------------------------ 本机存储 ------------------------------ */

/** 旧数据只迁移一次，避免每次读收藏都扫一遍旧键 */
let migrated = false;

/**
 * 一次性迁移旧版本的收藏。
 *
 * 旧版把收藏存在 mp.favorites.v1 / v2 里，这里合并进 v3 后清掉旧键，
 * 老用户升级上来收藏不会丢。迁移只跑一次（靠 mp.favorites.migrated.v1 标记），
 * 否则「用户主动清空收藏」会被旧数据又灌回来。
 */
function migrateOnce(): void {
  if (migrated) return;
  try {
    if (wx.getStorageSync(MIGRATED_KEY)) {
      migrated = true;
      return;
    }

    let merged = normalizeList(wx.getStorageSync(STORE_KEY) as unknown);
    LEGACY_KEYS.forEach((key) => {
      normalizeList(wx.getStorageSync(key) as unknown).forEach((song) => {
        if (merged.some((exist) => keyOf(exist) === keyOf(song))) return;
        merged.push(song);
      });
      try {
        wx.removeStorageSync(key);
      } catch (error) {
        console.warn('[favorites] 清理旧存储失败', key, error);
      }
    });

    if (merged.length > 0) writeStore(merged);
    wx.setStorageSync(MIGRATED_KEY, 1);
  } catch (error) {
    console.warn('[favorites] 迁移旧收藏失败', error);
  }
}

function readStore(): StoredSong[] {
  migrateOnce();
  try {
    return normalizeList(wx.getStorageSync(STORE_KEY) as unknown);
  } catch (error) {
    console.warn('[favorites] 读取本机收藏失败', error);
    return [];
  }
}

function writeStore(list: StoredSong[]): void {
  try {
    wx.setStorageSync(STORE_KEY, list.slice(0, MAX_ITEMS));
  } catch (error) {
    console.warn('[favorites] 写入本机收藏失败', error);
  }
}

/* ------------------------------ 对外接口 ------------------------------ */

/** 云同步已彻底移除：永远返回 false，页面会显示「保存在本机」 */
export function favoritesCloudEnabled(): boolean {
  return false;
}

/** 云同步已移除，状态永远是 ready */
export function favoritesCloudStatus(): 'ready' {
  return 'ready';
}

/** 同步读取本机收藏，页面首屏直接用它渲染，不用等网络 */
export function cachedFavorites(): Song[] {
  return readStore().map(toSong);
}

/**
 * 拉取收藏：直接返回本机数据，永不抛错。
 * 接口保持 async，页面代码无需改动。
 */
export async function fetchFavorites(): Promise<Song[]> {
  return readStore().map(toSong);
}

/** 这首歌是否已收藏（读本机，同步返回，界面用） */
export function isFavoriteCached(song: Song | null): boolean {
  if (!song) return false;
  const key = `${song.source}|${song.id}`;
  return readStore().some((item) => keyOf(item) === key);
}

/**
 * 收藏 / 取消收藏（只写本机）。
 *
 * 返回收藏后的状态：true = 已收藏，false = 已取消。
 * 本机写入是同步完成的，界面永远立刻有反应。
 */
export async function toggleFavoriteCloud(song: Song): Promise<boolean> {
  const stored = toStored(song);
  const key = keyOf(stored);
  const local = readStore();
  const exists = local.some((item) => keyOf(item) === key);
  writeStore(exists ? local.filter((item) => keyOf(item) !== key) : [stored, ...local]);
  return !exists;
}

/** 清空本机收藏（设置页「清空收藏」用） */
export function clearFavoriteMirror(): void {
  try {
    wx.removeStorageSync(STORE_KEY);
    LEGACY_KEYS.forEach((key) => {
      try {
        wx.removeStorageSync(key);
      } catch (error) {
        console.warn('[favorites] 清理旧存储失败', key, error);
      }
    });
  } catch (error) {
    console.warn('[favorites] 清空本机收藏失败', error);
  }
}
