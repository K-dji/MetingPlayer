/** 支持的音乐平台（对应 Meting 的 server 参数） */
export type PlatformKey = 'netease' | 'tencent' | 'kugou' | 'kuwo' | 'migu';

/**
 * 播放源。
 *
 * 曾经计划过「用户粘贴一条音频链接」的自定义播放源（SourceKey = PlatformKey | 'custom'），
 * 但这个功能从没落地：设置页没有入口，播放器只认 PlatformKey，
 * 于是 `Settings.defaultSource` 被声明成 SourceKey 之后，全工程 8 个文件报类型错误。
 * 现在按实际实现收敛回 PlatformKey —— 需要自定义源时再一起补。
 */
export type SourceKey = PlatformKey;

/** 音质档位，部分自建接口支持 {quality} 占位符 */
export type Quality = '128' | '320' | '999';

/** 播放模式 */
export type PlayMode = 'order' | 'loop' | 'single' | 'shuffle';

/** 外观模式 */
export type ThemeMode = 'system' | 'light' | 'dark';

/** 解析后的主题，只会是浅色或深色 */
export type ResolvedTheme = 'light' | 'dark';

/** 统一后的歌曲结构，页面与播放器只认识这个结构 */
export interface Song {
  id: string;
  name: string;
  artist: string;
  album: string;
  cover: string;
  /** 可直接播放的地址，可能为空，播放前会再次解析 */
  url: string;
  lyricUrl: string;
  source: PlatformKey;
  /** 秒，0 表示未知 */
  duration: number;
}

/** 一次搜索的结果 */
export interface SearchResult {
  keyword: string;
  source: PlatformKey;
  songs: Song[];
  page: number;
  hasMore: boolean;
}

/** 应用设置 */
export interface Settings {
  apiTemplate: string;
  /** 默认播放源（五个平台之一） */
  defaultSource: SourceKey;
  quality: Quality;
  autoNext: boolean;
  playMode: PlayMode;
  theme: ThemeMode;
  aiEnabled: boolean;
  aiApiKey: string;
  useDemoData: boolean;
  /** 音频中转模板，空表示直连 CDN；含 {url} 时替换，否则拼在末尾 */
  audioProxy: string;
  /**
   * 设置结构版本，用于一次性迁移。
   * 2 = 默认音源由网易云改为酷狗，老的「还是网易云」配置会被迁到新默认值。
   * 3 = 接口地址换成还活着的实例（旧的 i-meto / injahow / qjqq 会被自动纠正）。
   */
  sourceVersion: number;
}

/** 音源诊断的步骤结果 */
export type DiagnoseStatus = 'pending' | 'running' | 'ok' | 'fail' | 'warn';
export interface DiagnoseStep {
  key: string;
  label: string;
  status: DiagnoseStatus;
  detail: string;
}

export interface DiagnoseReport {
  steps: DiagnoseStep[];
  /** 需要加入 downloadFile 白名单的域名（已去重） */
  hosts: string[];
  /** 需要加入 request 白名单的接口域名 */
  requestHosts: string[];
  /** 需要加入 downloadFile 白名单的完整列表（含固定 CDN，可一键复制） */
  downloadHosts: string[];
  /** 最终可播放的直链 */
  audioUrl: string;
  ok: boolean;
}

/** 最近播放记录 */
export interface HistoryEntry {
  song: Song;
  playedAt: number;
}

/** 播放器快照，页面通过订阅获取 */
export interface PlayerSnapshot {
  song: Song | null;
  queue: Song[];
  index: number;
  playing: boolean;
  loading: boolean;
  /** 秒 */
  currentTime: number;
  /** 秒，0 表示未知 */
  duration: number;
  mode: PlayMode;
  error: string;
  /**
   * 实际正在播放的音源。
   *
   * 默认音源设为酷狗、而酷狗解析不出直链时会自动换到该歌曲的原音源，
   * 这时 actualSource 与 song.source 不一致，界面要如实告诉用户。
   */
  actualSource: PlatformKey | null;
  /** 时长校验提示（换源后与原版本时长不符等），空串表示无异常 */
  durationNote: string;
  /**
   * 当前播放的版本是否疑似「片段」（时长不到 40 秒）。
   *
   * 为 true 时播放页会显示一条醒目提示：
   * 「该音乐可能不是完整版，建议手动尝试切换」，
   * 引导用户点「换源」去找完整版，而不是以为这首歌就这么短。
   * 换源后如果新音源量到的是完整版，这个标记会自动变回 false。
   */
  shortMusic: boolean;
  /**
   * 音源加载失败后，用户点「检测连通」的进度与结果。
   *
   * idle     —— 还没检测（或换了首歌，状态已重置）
   * checking —— 正在检测
   * ok       —— 连通正常（那问题多半出在这首歌本身，而不是网络）
   * fail     —— 连通失败，需要重连
   */
  connectivity: 'idle' | 'checking' | 'ok' | 'fail' | 'reconnecting';
  /** 连通检测的说明文字，空串表示无 */
  connectivityNote: string;
}

/** AI 意图解析结果 */
export interface AiIntent {
  /** 主关键词，界面上显示的就是它 */
  keyword: string;
  /**
   * 候选关键词（由具体到宽泛，第一个等于 keyword）。
   *
   * 「适合跑步的英文歌」这类需求压成一个词是搜不准的，
   * 搜索页会拿这几个词挨个搜、合并去重，AI 找歌才真的找得到。
   */
  keywords: string[];
  source: PlatformKey;
  reason: string;
}

/** 通用键值对象，用于安全地读取未知 JSON */
export type UnknownRecord = Record<string, unknown>;

/**
 * InnerAudioContext 上「基础库有、新版 typings 没声明」的成员。
 *
 * mixWithOther 是 iOS 混音开关，onLoadedMetadata / onDurationChange 是
 * 个别机型才会给 duration 的回调。typings 4.x 把它们从实例类型里去掉了，
 * 但真机上仍然存在，所以统一用一个宽松类型访问，并且调用前先判空 ——
 * 老基础库上这些方法可能真的是 undefined，直接调用会抛异常。
 */
export interface AudioContextCompat {
  mixWithOther?: boolean;
  onLoadedMetadata?: (listener: () => void) => void;
  onDurationChange?: (listener: () => void) => void;
}
