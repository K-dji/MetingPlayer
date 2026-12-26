/**
 * 音频文件预下载：把队列里接下来的几首整首拉到本地临时文件。
 *
 * 为什么要有它：
 *  - 切歌时 BGM 还得现从 CDN 拉流，弱网下要缓冲好几秒；
 *    文件先落地，切歌就是本地读盘，几乎立刻出声。
 *  - 也算一层「地址验证」：能下下来，说明这个地址真的能出音频。
 *
 * 0.7.6 重要修正：**背景音频对本地文件只是部分支持**。
 * 官方文档写的是「网络地址（2.2.0 起支持云文件 ID）」，本地临时路径属于
 * 灰色地带 —— 开发工具和部分安卓机型能放，iOS 真机上基本必挂。
 * 所以这里下下来的文件只当「加速」用：player 里 iOS 直接不用，安卓喂了之后
 * 有看门狗盯着，2.6 秒没出声就无声退回在线地址，不会把播放卡死。
 *
 * 注意：
 *  - `wx.downloadFile` 的域名在正式版要加入 downloadFile 合法域名；
 *    开发 / 体验版勾选「不校验合法域名」即可直接跑。
 *  - tempFilePath 只在本次启动内有效，重启后由播放器回退到在线地址。
 *  - LRU 上限 5 首，超出的旧文件用文件系统接口删掉，避免占满本地空间。
 *  - **同一时刻只跑一个下载**（串行队列），跳歌时把过期任务 abort 掉。
 */
import type { Song } from '../utils/types';

interface PreloadedFile {
  path: string;
  at: number;
}

/** 本地最多留几个音频文件（一首 320k 的 MP3 约 6-10MB，5 首可控） */
const MAX_FILES = 5;

const store = new Map<string, PreloadedFile>();
const downloading = new Set<string>();

/**
 * 预下载队列。
 *
 * 方案里的硬约束：**同时只跑 1 个下载任务**。并发下载会跟正在播的那首抢带宽，
 * 表现就是「歌放着放着卡一下」。所以攒成队列串行跑，第一首（真正的下一首）
 * 永远排在队首，先下它。
 */
interface DownloadJob {
  key: string;
  song: Song;
  url: string;
}
const queue: DownloadJob[] = [];
const queuedKeys = new Set<string>();
let active: { key: string; task: WechatMiniprogram.DownloadTask } | null = null;

function keyOf(song: Song): string {
  return `${song.source}|${song.id}`;
}

function removeFile(path: string): void {
  try {
    wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
  } catch (error) {
    // 文件可能已被系统回收，忽略
  }
}

/** LRU：超过上限时删掉最旧的本地文件 */
function evictIfNeeded(): void {
  while (store.size > MAX_FILES) {
    let oldestKey = '';
    let oldestAt = Infinity;
    store.forEach((entry, key) => {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    });
    if (!oldestKey) break;
    const entry = store.get(oldestKey);
    store.delete(oldestKey);
    if (entry) removeFile(entry.path);
  }
}

/** 这首歌有没有已下载好的本地文件，有就返回路径 */
export function peekFile(song: Song): string | null {
  const key = keyOf(song);
  const hit = store.get(key);
  if (!hit) return null;
  // 临时文件随时可能被系统回收（尤其切后台之后）。这里确认文件还在，
  // 不在就当场忘掉它 —— 否则会把一个不存在的路径喂给播放器，白白多转一次圈。
  try {
    wx.getFileSystemManager().accessSync(hit.path);
    return hit.path;
  } catch (error) {
    store.delete(key);
    return null;
  }
}

/** 后台预下载：进队列，**同时只跑 1 个任务**（并发会抢当前歌的带宽） */
export function preloadFile(song: Song, url: string): void {
  if (!url || url.indexOf('http') !== 0) return;
  const key = keyOf(song);
  if (store.has(key) || downloading.has(key) || queuedKeys.has(key)) return;
  queue.push({ key, song, url });
  queuedKeys.add(key);
  pump();
}

/** 从队列里取一个下载，跑完再取下一个 */
function pump(): void {
  if (active) return;
  const job = queue.shift();
  if (!job) return;
  queuedKeys.delete(job.key);
  downloading.add(job.key);
  console.info('[preload] start', job.song.name);
  const task = wx.downloadFile({
    url: job.url,
    timeout: 60 * 1000,
    success: (res) => {
      if (res.statusCode === 200 && res.tempFilePath) {
        store.set(job.key, { path: res.tempFilePath, at: Date.now() });
        evictIfNeeded();
        console.info('[preload] done', job.song.name, res.tempFilePath);
      } else {
        console.info('[preload] 状态码异常', job.song.name, res.statusCode);
      }
    },
    fail: (res) => {
      // 失败就放弃：切歌时走在线地址，播放器有自己的兜底链
      console.info('[preload] fail', job.song.name, res.errMsg);
    },
    complete: () => {
      downloading.delete(job.key);
      // 只有「当前正在跑的就是这个任务」才继续队列。
      // 被 abort 的任务也会走 complete，如果无脑把 active 置空并 pump，
      // 会把刚启动的下一任务当成空闲，变成两个下载并发。
      if (active && active.key === job.key) {
        active = null;
        pump();
      }
    },
  });
  active = { key: job.key, task };
}

/**
 * 只保留这几首歌的预下载，其它排队 / 进行中的全部取消。
 *
 * 用户跳歌 / 换队列时调用：旧目标的下载已经没意义，还占着带宽
 * 会把「当前这首歌的起播」拖慢（方案里反复强调的一条）。
 */
export function retainPreload(songs: readonly Song[]): void {
  const keep = new Set(songs.map(keyOf));
  // 队列里不再需要的直接清掉
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    const job = queue[i];
    if (!job || keep.has(job.key)) continue;
    queuedKeys.delete(job.key);
    queue.splice(i, 1);
  }
  // 正在下的那首如果不在新目标里，abort 掉（complete 回调会接着跑队列）
  if (active && !keep.has(active.key)) {
    const { task, key } = active;
    console.info('[preload] 取消过期任务', key);
    downloading.delete(key);
    active = null;
    try {
      task.abort();
    } catch (error) {
      // 任务可能已经结束，忽略
    }
    pump();
  }
}

/** 本地已经备好多少首（设置页展示用，能直观看出「提前下载」有没有在跑） */
export function preloadedFileCount(): number {
  return store.size;
}

/** 清空全部本地音频（设置页「清空缓存」时调用） */
export function clearPreloadFiles(): void {
  queue.length = 0;
  queuedKeys.clear();
  if (active) {
    try {
      active.task.abort();
    } catch (error) {
      // 忽略
    }
    active = null;
  }
  store.forEach((entry) => removeFile(entry.path));
  store.clear();
  downloading.clear();
}
