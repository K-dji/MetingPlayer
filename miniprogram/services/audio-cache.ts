/**
 * 云端播放地址缓存。
 *
 * 为什么需要它：
 *   公共 Meting 实例解析一首歌要串行问好几家接口，慢的时候要好几秒，
 *   而且经常解析失败、换源换错。用户听过的歌，其实地址是稳定的 ——
 *   与其每次都重新解析，不如把「解析成功的地址」存进云数据库。
 *   下次再听同一首歌，先查数据库，命中就直接播，跳过整个解析过程。
 *
 * 存的是「播放地址」而不是音频本身：
 *   一首 4 分钟的 320kbps 歌约 10MB，转成 base64 还要再涨三分之一，
 *   存进数据库既慢又很快撑爆容量，播放器也没法直接播 base64。
 *   存地址则一条记录只有几百字节，命中后直接喂给播放器，一样快，还省空间。
 *
 * 归属：一条记录 = 一个用户缓存的一首歌，靠 _openid 隔离，
 * 用户只读写自己的缓存，和收藏用的是同一套权限规则。
 */

import { silentLogin } from './auth';
import type { Song } from '../utils/types';

const COLLECTION = 'audio_cache';
/** 本地镜像：断网 / 未登录时也能命中，且读取是同步的，不拖慢播放 */
const MIRROR_KEY = 'mp.audioCache.v1';
/** 本地镜像最多留多少条，超了丢最早的 */
const MAX_MIRROR = 200;
/** 地址缓存多久算过期（毫秒）。直链会失效，留 7 天比较稳 */
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

/**
 * 云端不可用时的冷却时长。
 *
 * 这个环境里没有 `audio_cache` 集合，每次读写都是注定失败的请求；
 * 而 `start()` 是「先等云端缓存查完，再开始解析」的串行流程，
 * 于是每播一首歌都要先白等一次网络往返（还可能等到超时），
 * 用户感受就是「点了歌要愣一下」。
 *
 * 失败一次就进冷却，这段时间只用本地镜像，10 分钟后再试一次。
 * 集合建好之后不需要改代码，冷却结束自然会恢复。
 */
const CLOUD_COOLDOWN = 10 * 60 * 1000;

let cloudBlockedUntil = 0;

/** 云端缓存这段时间还能不能问 */
function cloudUsable(): boolean {
  return Date.now() >= cloudBlockedUntil;
}

/** 云端出错了：本轮先别问了，避免每首歌都白等一次往返 */
function blockCloud(error: unknown): void {
  cloudBlockedUntil = Date.now() + CLOUD_COOLDOWN;
  console.warn('[audio-cache] 云端缓存暂不可用，10 分钟内只用本地镜像', error);
}

export interface CachedAudio {
  url: string;
  via: string;
  duration: number;
  at: number;
}

interface MirrorEntry extends CachedAudio {
  songKey: string;
}

/**
 * 云数据库实例类型。
 *
 * 新版 typings（4.x）把数据库类型放到了全局 `DB` 命名空间，
 * 不再是 `WechatMiniprogram.DB`，所以这里直接用它。
 */
type CloudDatabase = DB.Database;

function db(): CloudDatabase | null {
  if (typeof wx === 'undefined' || !wx.cloud) return null;
  try {
    return wx.cloud.database();
  } catch (error) {
    console.warn('[audio-cache] 获取数据库失败', error);
    return null;
  }
}

/** 歌曲唯一键：音源 + id，和播放器里的候选缓存用同一套规则 */
export function audioCacheKey(song: Song): string {
  return `${song.source}|${song.id}`;
}

/* ------------------------------ 本地镜像 ------------------------------ */

function readMirror(): MirrorEntry[] {
  try {
    const raw = wx.getStorageSync(MIRROR_KEY) as unknown;
    if (!Array.isArray(raw)) return [];
    const list: MirrorEntry[] = [];
    raw.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const entry = item as Record<string, unknown>;
      if (typeof entry.songKey !== 'string' || typeof entry.url !== 'string') return;
      if (!entry.url) return;
      list.push({
        songKey: entry.songKey,
        url: entry.url,
        via: typeof entry.via === 'string' ? entry.via : '',
        duration: typeof entry.duration === 'number' ? entry.duration : 0,
        at: typeof entry.at === 'number' ? entry.at : 0,
      });
    });
    return list;
  } catch (error) {
    console.warn('[audio-cache] 读取镜像失败', error);
    return [];
  }
}

function writeMirror(list: MirrorEntry[]): void {
  try {
    wx.setStorageSync(MIRROR_KEY, list.slice(0, MAX_MIRROR));
  } catch (error) {
    console.warn('[audio-cache] 写入镜像失败', error);
  }
}

function upsertMirror(song: Song, entry: CachedAudio): void {
  const key = audioCacheKey(song);
  const rest = readMirror().filter((item) => item.songKey !== key);
  writeMirror([{ songKey: key, ...entry }, ...rest]);
}

/**
 * 同步读本地镜像。
 *
 * 播放前先查它，命中就立刻用，不用等网络 —— 这是「越听越快」的关键一步。
 * 未登录 / 断网时它也是唯一的缓存来源。
 */
export function cachedAudioSync(song: Song): CachedAudio | null {
  const key = audioCacheKey(song);
  const hit = readMirror().find((item) => item.songKey === key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) return null;
  return { url: hit.url, via: hit.via, duration: hit.duration, at: hit.at };
}

/* ------------------------------ 云端读写 ------------------------------ */

interface CloudDoc {
  _id?: unknown;
  songKey?: unknown;
  url?: unknown;
  via?: unknown;
  duration?: unknown;
  updatedAt?: unknown;
}

function docToCached(doc: CloudDoc): CachedAudio | null {
  if (typeof doc.url !== 'string' || !doc.url) return null;
  let at = 0;
  if (doc.updatedAt instanceof Date) at = doc.updatedAt.getTime();
  else if (typeof doc.updatedAt === 'number') at = doc.updatedAt;
  return {
    url: doc.url,
    via: typeof doc.via === 'string' ? doc.via : '',
    duration: typeof doc.duration === 'number' ? doc.duration : 0,
    at,
  };
}

/**
 * 查云端缓存。
 *
 * 先看本地镜像（同步、快），没有再问云端。
 * 云端命中后顺手写回本地镜像，下次连网络都不用等。
 * 任何一步失败都安静地返回 null，绝不影响正常播放。
 */
export async function lookupAudio(song: Song): Promise<CachedAudio | null> {
  const local = cachedAudioSync(song);
  if (local) return local;

  // 冷却期内不问云端：查也是白查，还会把起播拖慢
  if (!cloudUsable()) return null;

  const ok = await silentLogin();
  if (!ok) return null;
  const database = db();
  if (!database) return null;

  try {
    const res = await database
      .collection(COLLECTION)
      .where({ songKey: audioCacheKey(song) })
      .limit(1)
      .get();
    const list: unknown[] = Array.isArray(res.data) ? res.data : [];
    const first = list[0] as CloudDoc | undefined;
    if (!first) return null;
    const cached = docToCached(first);
    if (!cached) return null;
    if (Date.now() - cached.at > CACHE_TTL) return null;
    upsertMirror(song, cached);
    return cached;
  } catch (error) {
    blockCloud(error);
    return null;
  }
}

/**
 * 把解析成功的地址写进缓存。
 *
 * 先查有没有同一条记录：有就更新（避免同一首歌堆出多条），
 * 没有才新增。整个过程异步、静默，失败也不打扰用户。
 */
export async function saveAudio(
  song: Song,
  url: string,
  via: string,
  duration = 0,
): Promise<void> {
  if (!url || url.indexOf('http') !== 0) return;

  const entry: CachedAudio = { url, via, duration, at: Date.now() };
  // 先落本地镜像：即使云端写失败，本机下次也能命中
  upsertMirror(song, entry);

  // 冷却期内不写云端：集合不存在时写一次就是一次注定失败的请求
  if (!cloudUsable()) return;

  const ok = await silentLogin();
  if (!ok) return;
  const database = db();
  if (!database) return;

  const key = audioCacheKey(song);
  try {
    const collection = database.collection(COLLECTION);
    const res = await collection.where({ songKey: key }).limit(1).get();
    const list: unknown[] = Array.isArray(res.data) ? res.data : [];
    const first = list[0] as CloudDoc | undefined;
    const id = first && typeof first._id === 'string' ? first._id : '';

    if (id) {
      await collection.doc(id).update({
        data: {
          url,
          via,
          duration,
          updatedAt: database.serverDate(),
        },
      });
      return;
    }

    await collection.add({
      data: {
        songKey: key,
        source: song.source,
        songId: song.id,
        url,
        via,
        duration,
        updatedAt: database.serverDate(),
      },
    });
  } catch (error) {
    blockCloud(error);
  }
}

/** 清空本地镜像（设置页「清空缓存」时用） */
export function clearAudioCacheMirror(): void {
  try {
    wx.removeStorageSync(MIRROR_KEY);
  } catch (error) {
    console.warn('[audio-cache] 清空镜像失败', error);
  }
}

/**
 * 作废某首歌的缓存。
 *
 * 用户点「重试」时调用：说明这个地址已经播不出来了，
 * 留着它下次还会命中同一个坏地址，必须清掉重新解析。
 * 本地镜像先删（同步生效），云端那条也顺手删掉。
 */
export async function invalidateAudio(song: Song): Promise<void> {
  const key = audioCacheKey(song);
  writeMirror(readMirror().filter((item) => item.songKey !== key));

  // 本地镜像已经删掉了，云端这条删不掉也不影响本次「重试」，
  // 冷却期内干脆不发这一枪
  if (!cloudUsable()) return;

  const ok = await silentLogin();
  if (!ok) return;
  const database = db();
  if (!database) return;

  try {
    const collection = database.collection(COLLECTION);
    const res = await collection.where({ songKey: key }).limit(1).get();
    const list: unknown[] = Array.isArray(res.data) ? res.data : [];
    const first = list[0] as CloudDoc | undefined;
    const id = first && typeof first._id === 'string' ? first._id : '';
    if (id) await collection.doc(id).remove();
  } catch (error) {
    blockCloud(error);
  }
}

/** 本地镜像里缓存了多少首，设置页展示用 */
export function audioCacheCount(): number {
  return readMirror().length;
}
