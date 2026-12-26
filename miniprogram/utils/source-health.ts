/**
 * 音源健康度。
 *
 * 背景：公共 Meting 实例对各平台的支持是「时好时坏」的。
 * 2026-12-05 实测（主实例 api.kfjie.me）：
 *   - 酷狗：搜索正常，普通歌 302 出真音频（12 首里 11 首可播），VIP 歌 404
 *   - 网易：搜索正常，但版权歌只给翻唱；直链必须带 auth，否则 401
 *   - 腾讯：搜索返回空数组
 *   - 酷我：搜索返回 id=关键词 的脏数据
 *   - 咪咕：实例不支持
 *
 * 用户仍然可以指定任意「默认音源」，但如果不做处理，每播一首歌都要
 * 先在坏音源上失败一次再回落，每次都白等 2-4 秒。所以这里记一笔账：
 * 同一音源连续失败 2 次就短暂拉黑，冷却结束自动重新纳入候选，
 * 音源恢复了（或用户换了接口实例）能自己回到队首。
 */
import type { PlatformKey } from './types';

const STORAGE_KEY = 'mp.sourceHealth.v1';
/** 连续失败多少次开始拉黑 */
const FAIL_THRESHOLD = 2;
/** 拉黑时长：10 分钟后再试 */
const COOLDOWN = 10 * 60 * 1000;

interface HealthRecord {
  ok: number;
  fail: number;
  lastFailAt: number;
  lastOkAt: number;
}

type HealthStore = Partial<Record<PlatformKey, HealthRecord>>;

const SOURCES: readonly PlatformKey[] = ['netease', 'tencent', 'kugou', 'kuwo', 'migu'];

function readStore(): HealthStore {
  try {
    const raw = wx.getStorageSync(STORAGE_KEY) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as HealthStore;
    }
  } catch (error) {
    console.warn('[health] 读取失败', error);
  }
  return {};
}

function writeStore(store: HealthStore): void {
  try {
    wx.setStorageSync(STORAGE_KEY, store);
  } catch (error) {
    console.warn('[health] 写入失败', error);
  }
}

function blank(): HealthRecord {
  return { ok: 0, fail: 0, lastFailAt: 0, lastOkAt: 0 };
}

/**
 * 这个音源现在值不值得试。
 *
 * 判定：失败次数达到阈值、且最后一次失败还在冷却期内 → 不值得。
 * 只要期间成功过一次（fail 被清零），立刻恢复正常。
 */
export function isSourceHealthy(source: PlatformKey, now = Date.now()): boolean {
  const record = readStore()[source];
  if (!record) return true;
  if (record.fail < FAIL_THRESHOLD) return true;
  return now - record.lastFailAt > COOLDOWN;
}

/** 解析成功：清零失败计数 */
export function markSourceOk(source: PlatformKey): void {
  const store = readStore();
  const record = store[source] ?? blank();
  if (record.fail === 0 && record.ok > 0) {
    // 已经是健康状态，只更新时间戳，避免频繁写存储
    record.lastOkAt = Date.now();
    store[source] = record;
    return;
  }
  store[source] = { ...record, fail: 0, ok: record.ok + 1, lastOkAt: Date.now() };
  writeStore(store);
}

/** 解析失败：累计失败次数 */
export function markSourceFail(source: PlatformKey): void {
  const store = readStore();
  const record = store[source] ?? blank();
  store[source] = { ...record, fail: record.fail + 1, lastFailAt: Date.now() };
  writeStore(store);
}

export interface SourceHealthView {
  source: PlatformKey;
  healthy: boolean;
  ok: number;
  fail: number;
  /** 冷却还剩多少秒，0 表示没被拉黑 */
  cooldownLeft: number;
}

/** 给诊断 / 设置页展示用 */
export function getHealthReport(now = Date.now()): SourceHealthView[] {
  const store = readStore();
  return SOURCES.map((source) => {
    const record = store[source];
    const fail = record?.fail ?? 0;
    const lastFailAt = record?.lastFailAt ?? 0;
    const blocked = fail >= FAIL_THRESHOLD && now - lastFailAt <= COOLDOWN;
    return {
      source,
      healthy: !blocked,
      ok: record?.ok ?? 0,
      fail,
      cooldownLeft: blocked ? Math.max(0, Math.ceil((COOLDOWN - (now - lastFailAt)) / 1000)) : 0,
    };
  });
}

/** 手动恢复全部音源（设置页「重新检测」用） */
export function resetHealth(): void {
  try {
    wx.removeStorageSync(STORAGE_KEY);
  } catch (error) {
    console.warn('[health] 重置失败', error);
  }
}

/**
 * 按「首选优先、其余按健康度」排出一份解析顺序。
 *
 * 首选音源即使刚失败过，只要没进冷却就仍然排第一，
 * 尊重用户在设置里的选择，只有真被拉黑了才让位。
 */
export function orderSources(preferred: PlatformKey): PlatformKey[] {
  const rest = SOURCES.filter((item) => item !== preferred);
  const healthy = rest.filter((item) => isSourceHealthy(item));
  const blocked = rest.filter((item) => !isSourceHealthy(item));
  return [preferred, ...healthy, ...blocked];
}
