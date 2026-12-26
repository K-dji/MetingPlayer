import type { UnknownRecord } from './types';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface RequestOptions {
  url: string;
  method?: HttpMethod;
  data?: UnknownRecord | string;
  header?: Record<string, string>;
  timeout?: number;
  /**
   * 跳过全局排队，立刻发出。
   *
   * 只给「用户主动刷新」这类场景用：刷新时如果还排在旧请求后面，
   * 用户会以为按钮没反应。跳过排队后仍然会更新 lastRequestAt，
   * 后续请求照样按间隔排队，不会把公共实例打爆。
   */
  immediate?: boolean;
}

/** 统一包装网络错误，页面只需要读取 message */
export class RequestError extends Error {
  readonly statusCode: number;
  readonly detail: string;

  constructor(message: string, statusCode: number, detail = '') {
    super(message);
    this.name = 'RequestError';
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把任意异常转成可展示的一句话 */
export function errorMessage(error: unknown, fallback = '网络异常，请稍后重试'): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** 从对象里按候选字段名取字符串 */
export function pickString(
  record: UnknownRecord,
  keys: readonly string[],
  fallback = '',
): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* 请求节流：公共 Meting 实例最怕「一瞬间打很多枪」                              */
/* -------------------------------------------------------------------------- */

/**
 * 两次请求之间至少隔多久（毫秒）。
 *
 * 公共 Meting 实例（kfjie / liiiu / qijieya）都是别人免费提供的，
 * 短时间内连发请求会被判定为刷接口，直接回 429 或干脆超时。
 * 这里给所有接口请求加一个全局最小间隔，把「连发」变成「排队」。
 */
const MIN_REQUEST_GAP = 320;

/** 上一次请求结束的时间戳 */
let lastRequestAt = 0;

/** 排队用的尾指针：保证多个请求按调用顺序依次发出 */
let queueTail: Promise<void> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 把一次请求排进全局队列。
 *
 * 为什么不用「并发 + 限流」：小程序里同时发 3 个请求，公共实例照样会限流，
 * 而且失败后重试会让情况更糟。串行排队虽然慢一点，但成功率明显更高。
 */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(async () => {
    const wait = MIN_REQUEST_GAP - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      lastRequestAt = Date.now();
    }
  });
  // 队列本身不能因为某次失败而中断
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 判断一个状态码是不是「被限流 / 服务器忙」 */
export function isThrottleStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode === 503 || statusCode === 502;
}

/** 判断一个错误是不是「被限流 / 服务器忙」，供上层决定要不要退避重试 */
export function isThrottleError(error: unknown): boolean {
  if (error instanceof RequestError) {
    if (isThrottleStatus(error.statusCode)) return true;
    const text = `${error.message} ${error.detail}`.toLowerCase();
    return (
      text.indexOf('too many') >= 0 ||
      text.indexOf('rate limit') >= 0 ||
      text.indexOf('频繁') >= 0 ||
      text.indexOf('限流') >= 0
    );
  }
  return false;
}

/** 网络请求：只负责状态码与异常，不做业务判断（内部已做全局节流） */
export function request<T>(options: RequestOptions): Promise<T> {
  const send = (): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      wx.request({
        url: options.url,
        method: options.method ?? 'GET',
        data: options.data,
        header: options.header,
        timeout: options.timeout ?? 12000,
        success(res) {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(res.data as T);
            return;
          }
          const body =
            typeof res.data === 'string'
              ? res.data.slice(0, 120)
              : JSON.stringify(res.data).slice(0, 120);
          reject(
            new RequestError(
              res.statusCode === 401
                ? '接口鉴权失败（401）'
                : res.statusCode === 429
                  ? '接口请求太频繁（429），稍后再试'
                  : `接口返回 ${res.statusCode}`,
              res.statusCode,
              body,
            ),
          );
        },
        fail(err) {
          const message = err.errMsg || '网络异常';
          reject(
            new RequestError(
              message.indexOf('timeout') >= 0
                ? '请求超时，请检查网络或接口地址'
                : '网络不可用，请检查网络与域名白名单',
              -1,
              message,
            ),
          );
        },
      });
    });

  if (options.immediate) {
    // 用户主动刷新：不排队，直接发；但仍然记下时间，让后面的请求继续按间隔走
    lastRequestAt = Date.now();
    return send();
  }
  return enqueue(send);
}

/**
 * 只探测一个地址能不能取到内容，不关心内容是音频还是重定向结果。
 *
 * 用 HEAD 而不是 GET：Meting 的 type=url 是 302，wx.request 会自动跟随，
 * 打完这一枪就能知道最终 CDN 上是 200 还是 404，而不必把整首歌下下来。
 * 服务器不支持 HEAD（405/403）时返回 -2，调用方当作「未知」，仍然尝试播放。
 */
export function probe(url: string, timeout = 4500): Promise<number> {
  return new Promise<number>((resolve) => {
    wx.request({
      url,
      method: 'HEAD',
      timeout,
      success(res) {
        resolve(res.statusCode);
      },
      fail() {
        resolve(-1);
      },
    });
  });
}
