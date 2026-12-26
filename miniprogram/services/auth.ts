/**
 * 登录态服务。
 *
 * 策略（和老师一起定的方案）：
 *  1. 打开小程序就静默登录 —— 不弹窗、不打扰，用户无感。
 *  2. 静默登录失败时，用户点「收藏」再引导一次。
 *
 * 说明：小程序端拿不到 openid，也不需要拿。
 * 云数据库在新增记录时会自动带上当前用户的 _openid，
 * 查询时由云开发权限规则保证「只能看到自己的数据」。
 * 所以这里的「登录」= 确认云开发可用 + 拿到一个稳定的本地身份标记。
 */

const LOGIN_KEY = 'mp.login.v1';

export type LoginState = 'unknown' | 'ready' | 'failed';

interface LoginRecord {
  /** 本地身份标记，仅用于界面展示与「是否登录过」的判断 */
  uid: string;
  at: number;
}

let state: LoginState = 'unknown';
let record: LoginRecord | null = null;
let pending: Promise<boolean> | null = null;
const listeners = new Set<(state: LoginState) => void>();

function readRecord(): LoginRecord | null {
  try {
    const raw = wx.getStorageSync(LOGIN_KEY) as unknown;
    if (raw && typeof raw === 'object') {
      const item = raw as Record<string, unknown>;
      if (typeof item.uid === 'string' && item.uid.length > 0) {
        return { uid: item.uid, at: typeof item.at === 'number' ? item.at : 0 };
      }
    }
  } catch (error) {
    console.warn('[auth] read failed', error);
  }
  return null;
}

function writeRecord(next: LoginRecord): void {
  try {
    wx.setStorageSync(LOGIN_KEY, next);
  } catch (error) {
    console.warn('[auth] write failed', error);
  }
}

function emit(): void {
  listeners.forEach((listener) => listener(state));
}

function setState(next: LoginState): void {
  if (state === next) return;
  state = next;
  emit();
}

/** 云开发是否可用（低版本基础库或非云环境会没有 wx.cloud） */
export function cloudAvailable(): boolean {
  return typeof wx !== 'undefined' && !!wx.cloud && typeof wx.cloud.init === 'function';
}

/**
 * 静默登录。
 *
 * 只做两件事：初始化云开发、准备一个本地身份标记。
 * 不弹授权框，用户完全感觉不到，但收藏已经可以用了。
 */
export function silentLogin(): Promise<boolean> {
  if (state === 'ready') return Promise.resolve(true);
  if (pending) return pending;

  pending = new Promise<boolean>((resolve) => {
    if (!cloudAvailable()) {
      console.warn('[auth] 当前环境不支持云开发');
      setState('failed');
      resolve(false);
      return;
    }
    try {
      // 统一使用系统默认云环境，不传任何配置
      wx.cloud.init();
    } catch (error) {
      console.warn('[auth] 云开发初始化失败', error);
      setState('failed');
      resolve(false);
      return;
    }

    const cached = readRecord();
    if (cached) {
      record = cached;
      setState('ready');
      resolve(true);
      return;
    }

    // 首次进入：生成一个本地身份标记，之后一直复用
    const next: LoginRecord = {
      uid: `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      at: Date.now(),
    };
    record = next;
    writeRecord(next);
    setState('ready');
    resolve(true);
  }).finally(() => {
    pending = null;
  });

  return pending;
}

/**
 * 需要登录才能继续的操作（比如点收藏）调用它。
 *
 * 静默登录已经成功就直接放行；失败时弹一次确认框，
 * 用户点「去登录」再试一次，避免反复打扰。
 */
export async function ensureLogin(): Promise<boolean> {
  if (state === 'ready') return true;
  const ok = await silentLogin();
  if (ok) return true;

  const confirmed = await new Promise<boolean>((resolve) => {
    wx.showModal({
      title: '需要登录',
      content: '登录后才能把喜欢的歌保存到云端，换手机也不会丢。',
      confirmText: '去登录',
      cancelText: '先不登录',
      success: (result) => resolve(!!result.confirm),
      fail: () => resolve(false),
    });
  });
  if (!confirmed) return false;

  const retry = await silentLogin();
  if (!retry) {
    wx.showToast({ title: '登录失败，请检查网络后重试', icon: 'none' });
  }
  return retry;
}

export function loginState(): LoginState {
  return state;
}

export function isLoggedIn(): boolean {
  return state === 'ready';
}

/** 本地身份标记，仅用于界面展示 */
export function loginUid(): string {
  return record ? record.uid : '';
}

export function onLoginChange(listener: (state: LoginState) => void): () => void {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}
