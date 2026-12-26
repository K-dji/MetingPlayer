/**
 * 收藏服务：本机优先，云端可选同步。
 *
 * 为什么改：
 *   旧版把云端 favorites 集合当成唯一真相。但这个云环境里根本没有这个集合，
 *   云开发直接返回 -502005 DATABASE_COLLECTION_NOT_EXIST，而且**小程序端没有建表权限**
 *   —— 旧版那条「写一条探针记录让平台建表」的思路在微信云开发里是行不通的，
 *   于是每次点收藏都是同一个错，界面上还把整段 errMsg 糊了一屏。
 *
 * 现在的做法：
 *  1. 本机存储是收藏的唯一真相（mp.favorites.v3）。点一下立刻生效，
 *     没网、没建表、云环境没开通都不影响，错误不可能再冒到界面上。
 *  2. 云端同步是「可选 + 尽力而为」，由 config/env.ts 里的 FAVORITES_CLOUD_SYNC 控制，
 *     默认关闭 —— 当前环境没有 favorites 集合，开着只会一直报错。
 *  3. 开着同步时：连不上就安静降级，增删记在 mp.favorites.pending.v1 里，
 *     等云端恢复（或集合建好）后自动补传，用户不会白点。
 *  4. 集合不存在时按 5 分钟冷却重试，避免每进一次页面就发一次注定失败的请求。
 */

import { CLOUD_ENV, FAVORITES_CLOUD_SYNC } from '../config/env';
import { silentLogin, isLoggedIn } from './auth';
import { isPlatformKey } from '../utils/platforms';
import type { PlatformKey, Song } from '../utils/types';

const STORE_KEY = 'mp.favorites.v3';
const PENDING_KEY = 'mp.favorites.pending.v1';
const MIGRATED_KEY = 'mp.favorites.migrated.v1';
/** 旧版本留下的存储，迁移一次后清掉 */
const LEGACY_KEYS = ['mp.favorites.v2', 'mp.favorites.v1'];
const COLLECTION = 'favorites';
/** 小程序端一次最多返回 20 条，收藏多时按页拉 */
const PAGE_SIZE = 20;
const MAX_PAGES = 10;
/** 本机最多留多少首，避免 storage 被撑爆 */
const MAX_ITEMS = 500;
/** 集合不存在时，多久之后再试一次 */
const MISSING_COOLDOWN = 5 * 60 * 1000;
/** 待删除记录最多留多少条 */
const MAX_TOMBSTONE = 200;
/** 一次补同步最多处理多少条，避免卡住 */
const FLUSH_BATCH = 20;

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

/** 待同步到云端的增删 */
interface Pending {
  adds: StoredSong[];
  removes: string[];
}

/** 云数据库实例类型（typings 里没有 WechatMiniprogram.DB，这里从 API 推导） */
type CloudDb = ReturnType<typeof wx.cloud.database>;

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
 * 同时兼容三种写法：本机新格式（id）、云数据库记录（songId）、
 * 旧版本本机收藏（id + url/lyricUrl）。字段不合法就丢掉。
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

/** 从 `source|id` 还原出一首「只知道身份」的歌，用于删除云端记录 */
function songFromKey(key: string): StoredSong | null {
  const index = key.indexOf('|');
  if (index <= 0) return null;
  const source = key.slice(0, index);
  const id = key.slice(index + 1);
  if (!id || !isPlatformKey(source)) return null;
  return { id, source, name: '', artist: '', album: '', cover: '', duration: 0 };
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

function readPending(): Pending {
  try {
    const raw = wx.getStorageSync(PENDING_KEY) as unknown;
    if (!raw || typeof raw !== 'object') return { adds: [], removes: [] };
    const data = raw as Record<string, unknown>;
    return {
      adds: normalizeList(data.adds),
      removes: Array.isArray(data.removes)
        ? data.removes.filter((item): item is string => typeof item === 'string').slice(0, MAX_TOMBSTONE)
        : [],
    };
  } catch (error) {
    console.warn('[favorites] 读取待同步记录失败', error);
    return { adds: [], removes: [] };
  }
}

function writePending(pending: Pending): void {
  try {
    wx.setStorageSync(PENDING_KEY, pending);
  } catch (error) {
    console.warn('[favorites] 写入待同步记录失败', error);
  }
}

function markPendingAdd(song: StoredSong): void {
  const pending = readPending();
  const key = keyOf(song);
  writePending({
    adds: [song, ...pending.adds.filter((item) => keyOf(item) !== key)],
    removes: pending.removes.filter((item) => item !== key),
  });
}

function markPendingRemove(key: string): void {
  const pending = readPending();
  writePending({
    adds: pending.adds.filter((item) => keyOf(item) !== key),
    removes: [key, ...pending.removes.filter((item) => item !== key)].slice(0, MAX_TOMBSTONE),
  });
}

/** 某一首歌的待同步记录已经落定，清掉 */
function clearPending(key: string): void {
  const pending = readPending();
  const adds = pending.adds.filter((item) => keyOf(item) !== key);
  const removes = pending.removes.filter((item) => item !== key);
  if (adds.length === pending.adds.length && removes.length === pending.removes.length) return;
  writePending({ adds, removes });
}

/* ------------------------------ 云端状态 ------------------------------ */

export type CloudStatus = 'unknown' | 'ready' | 'preparing' | 'offline';

let status: CloudStatus = 'unknown';
let database: CloudDb | null = null;
/** 上次发现「集合不存在」的时间，用来做冷却 */
let missingAt = 0;

/** 是否开启了云同步（关闭时一切都在本机，永远不会报云端错误） */
export function favoritesCloudEnabled(): boolean {
  return FAVORITES_CLOUD_SYNC;
}

export function favoritesCloudStatus(): CloudStatus {
  if (!FAVORITES_CLOUD_SYNC) return 'ready';
  return status;
}

/* ------------------------------ 云端连接 ------------------------------ */

function cloudSupported(): boolean {
  return typeof wx !== 'undefined' && !!wx.cloud && typeof wx.cloud.init === 'function';
}

function getDb(): CloudDb | null {
  if (database) return database;
  if (!cloudSupported()) return null;
  try {
    try {
      if (CLOUD_ENV) wx.cloud.init({ env: CLOUD_ENV, traceUser: false });
      else wx.cloud.init({ traceUser: false });
    } catch (error) {
      // 已经初始化过、或指定的环境不可用时，退回默认环境再试一次
      console.warn('[favorites] 云环境初始化异常，改用默认环境', error);
      wx.cloud.init();
    }
    database = wx.cloud.database();
    return database;
  } catch (error) {
    console.warn('[favorites] 云开发初始化失败，收藏只保存在本机', error);
    database = null;
    return null;
  }
}

/**
 * 判断错误是不是「集合还没建好」。
 *
 * 云开发在集合不存在时返回 -502005 / ResourceNotFound。
 * 不同版本把错误码放在不同位置（errCode / code / errno / 嵌套在 cause 里），
 * 所以这里把能拿到的地方都看一遍。
 */
function isCollectionMissing(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const raw = error as Record<string, unknown>;

  const codes = [raw.errCode, raw.code, raw.errno];
  if (codes.some((code) => code === -502005 || code === 502005)) return true;

  const texts = [raw.errMsg, raw.message, raw.msg];
  const joined = texts.filter((text): text is string => typeof text === 'string').join(' ');
  if (
    /collection not exist|ResourceNotFound|Db or Table not exist|DATABASE_COLLECTION_NOT_EXIST/i.test(
      joined,
    )
  ) {
    return true;
  }

  if (raw.cause && raw.cause !== error) return isCollectionMissing(raw.cause);
  return false;
}

/** 网络 / 连接层面的问题：这种才值得把连接丢掉重来 */
function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const raw = error as Record<string, unknown>;
  const texts = [raw.errMsg, raw.message, raw.msg];
  const joined = texts.filter((text): text is string => typeof text === 'string').join(' ');
  return /network|timeout|fail|ECONN|request:fail|连接/i.test(joined);
}

/** 集合不存在：进入冷却期，期间不再发注定失败的请求 */
function markMissing(): void {
  status = 'preparing';
  missingAt = Date.now();
}

function isCoolingDown(): boolean {
  return status === 'preparing' && Date.now() - missingAt < MISSING_COOLDOWN;
}

/* ------------------------------ 云端读写 ------------------------------ */

type SyncResult = 'ok' | 'missing' | 'offline';

/** 拉取当前用户的全部收藏（按收藏时间倒序） */
async function pullCloud(db: CloudDb): Promise<StoredSong[]> {
  const all: StoredSong[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await db
      .collection(COLLECTION)
      .orderBy('createdAt', 'desc')
      .skip(page * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .get();
    const list: unknown[] = Array.isArray(res.data) ? res.data : [];
    list.forEach((doc) => {
      const song = normalizeItem(doc);
      if (song) all.push(song);
    });
    if (list.length < PAGE_SIZE) break;
  }
  return all;
}

/**
 * 同步单条收藏：新增或删除。
 *
 * 先查这首歌在云端的记录 id 再动手，避免同一首歌堆出多条，
 * 也避免「本地以为收藏了、云端其实没有」时点取消反而报错。
 */
async function pushOne(
  db: CloudDb,
  song: StoredSong,
  adding: boolean,
): Promise<SyncResult> {
  try {
    const found = await db
      .collection(COLLECTION)
      .where({ songId: song.id, source: song.source })
      .limit(1)
      .get();
    const list: unknown[] = Array.isArray(found.data) ? found.data : [];
    const first = list[0] as Record<string, unknown> | undefined;
    const docId = first && typeof first._id === 'string' ? first._id : '';

    if (adding) {
      if (docId) return 'ok';
      await db.collection(COLLECTION).add({
        data: {
          songId: song.id,
          source: song.source,
          name: song.name,
          artist: song.artist,
          album: song.album,
          cover: song.cover,
          duration: song.duration,
          createdAt: db.serverDate(),
        },
      });
      return 'ok';
    }

    if (!docId) return 'ok';
    await db.collection(COLLECTION).doc(docId).remove();
    return 'ok';
  } catch (error) {
    if (isCollectionMissing(error)) return 'missing';
    console.warn('[favorites] 云端同步失败（不影响本机收藏）', error);
    if (isNetworkError(error)) database = null;
    return 'offline';
  }
}

/** 合并本机与云端：本机在前，云端补进来，墓碑里的（本机已删）丢掉 */
function mergeLists(local: StoredSong[], remote: StoredSong[], tombstones: string[]): StoredSong[] {
  const removed = new Set(tombstones);
  const seen = new Set<string>();
  const merged: StoredSong[] = [];
  const push = (song: StoredSong): void => {
    const key = keyOf(song);
    if (removed.has(key) || seen.has(key)) return;
    seen.add(key);
    merged.push(song);
  };
  local.forEach(push);
  remote.forEach(push);
  return merged.slice(0, MAX_ITEMS);
}

/** 把待同步的增删补到云端；失败就留着，下次再来 */
async function flushPending(db: CloudDb, remote: StoredSong[]): Promise<void> {
  const pending = readPending();
  const remoteKeys = new Set(remote.map(keyOf));

  for (const key of pending.removes.slice(0, FLUSH_BATCH)) {
    if (!remoteKeys.has(key)) {
      clearPending(key);
      continue;
    }
    const song = songFromKey(key);
    if (!song) {
      clearPending(key);
      continue;
    }
    const result = await pushOne(db, song, false);
    if (result === 'ok') {
      clearPending(key);
      remoteKeys.delete(key);
      continue;
    }
    if (result === 'missing') markMissing();
    return;
  }

  for (const song of pending.adds.slice(0, FLUSH_BATCH)) {
    const key = keyOf(song);
    if (remoteKeys.has(key)) {
      clearPending(key);
      continue;
    }
    const result = await pushOne(db, song, true);
    if (result === 'ok') {
      clearPending(key);
      remoteKeys.add(key);
      continue;
    }
    if (result === 'missing') markMissing();
    return;
  }
}

/* ------------------------------ 对外接口 ------------------------------ */

/** 同步读取本机收藏，页面首屏直接用它渲染，不用等网络 */
export function cachedFavorites(): Song[] {
  return readStore().map(toSong);
}

/**
 * 拉取收藏。
 *
 * 关闭云同步（默认）时直接返回本机数据；开启时先拉云端做一次合并，
 * 但无论云端成不成功，返回的都是「可以立刻展示的列表」，不会抛错。
 */
export async function fetchFavorites(): Promise<Song[]> {
  const local = readStore();

  if (!FAVORITES_CLOUD_SYNC) {
    status = 'ready';
    return local.map(toSong);
  }

  if (!cloudSupported() || isCoolingDown()) return local.map(toSong);

  const db = getDb();
  if (!db) {
    status = 'offline';
    return local.map(toSong);
  }

  if (!(await silentLogin())) {
    status = 'offline';
    return local.map(toSong);
  }

  let remote: StoredSong[];
  try {
    remote = await pullCloud(db);
  } catch (error) {
    if (isCollectionMissing(error)) {
      // 集合没建好：本机照常用，5 分钟内不再试
      markMissing();
      return local.map(toSong);
    }
    console.warn('[favorites] 云端收藏拉取失败，先用本机数据', error);
    if (isNetworkError(error)) database = null;
    status = 'offline';
    return local.map(toSong);
  }

  status = 'ready';
  missingAt = 0;

  const pending = readPending();
  const merged = mergeLists(local, remote, pending.removes);
  writeStore(merged);
  // 补传不阻塞页面渲染
  void flushPending(db, remote);
  return merged.map(toSong);
}

/** 这首歌是否已收藏（读本机，同步返回，界面用） */
export function isFavoriteCached(song: Song | null): boolean {
  if (!song) return false;
  const key = `${song.source}|${song.id}`;
  return readStore().some((item) => keyOf(item) === key);
}

/**
 * 收藏 / 取消收藏。
 *
 * 返回收藏后的状态：true = 已收藏，false = 已取消。
 * 本机写入是同步完成的，所以界面永远立刻有反应；
 * 云端同步放到后台，失败也不影响结果，更不会把错误抛给调用方。
 */
export async function toggleFavoriteCloud(song: Song): Promise<boolean> {
  const stored = toStored(song);
  const key = keyOf(stored);
  const local = readStore();
  const exists = local.some((item) => keyOf(item) === key);
  writeStore(exists ? local.filter((item) => keyOf(item) !== key) : [stored, ...local]);

  if (!FAVORITES_CLOUD_SYNC) {
    status = 'ready';
    return !exists;
  }

  if (exists) markPendingRemove(key);
  else markPendingAdd(stored);

  void syncOne(stored, !exists);
  return !exists;
}

/** 后台同步一条收藏，不抛错、不弹窗 */
async function syncOne(song: StoredSong, adding: boolean): Promise<void> {
  if (isCoolingDown()) return;
  const db = getDb();
  if (!db) {
    status = 'offline';
    return;
  }
  if (!(await silentLogin())) {
    status = 'offline';
    return;
  }
  const result = await pushOne(db, song, adding);
  if (result === 'ok') {
    status = 'ready';
    clearPending(keyOf(song));
    return;
  }
  if (result === 'missing') {
    markMissing();
    return;
  }
  status = 'offline';
}

/** 清空本机收藏（退出登录或设置页「清空收藏」用） */
export function clearFavoriteMirror(): void {
  try {
    wx.removeStorageSync(STORE_KEY);
    wx.removeStorageSync(PENDING_KEY);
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

export function favoritesLoggedIn(): boolean {
  return isLoggedIn();
}
