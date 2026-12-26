/**
 * 全局常量与第三方配置。
 *
 * 注意：小程序端无法安全保存密钥，这里的内置 Key 仅用于课程演示 / 个人自用。
 * 正式发布前请把 AI 请求迁到自己的服务端，前端只保留业务接口地址。
 */
export const APP_NAME = 'Meting Player';
export const APP_VERSION = '0.8.1';
export const APP_ID = 'wxe65a408c239ad6d6';

/**
 * 云开发环境 ID。留空 = 用小程序默认环境。
 *
 * 小程序端没有「建表」权限，所以云数据库里的集合必须在云开发控制台先建好。
 * 当前这个环境还没有 favorites 集合，一请求就是 -502005，因此收藏默认走本机。
 */
export const CLOUD_ENV = 'eval-lifecycle-d1gkigv8qbd94216a';

/**
 * 收藏是否同步到云数据库（默认关闭）。
 *
 * 关闭时：收藏存在本机 storage 里，点一下立刻生效，断网 / 没建表都不受影响，
 *         也不会再出现 `-502005 database collection not exists` 那一屏报错。
 * 想开启：云开发控制台 → 数据库 → 新建集合 `favorites`（权限选「仅创建者可读写」），
 *         再把这里改成 true，收藏就会自动补传到云端，换手机也能看到。
 */
export const FAVORITES_CLOUD_SYNC = false;

/**
 * 一个 Meting 实例描述。
 *
 * 2026-12-05 逐条 curl 实测（不是猜的）：
 *
 *   api.i-meto.com       TLS 握手直接失败 / 空响应         → 全死（曾是我们的主实例）
 *   api.injahow.cn       不支持 type=search（unknown type）→ 搜索必失败；url 返回空 HTML
 *   meting.qjqq.cn       Cloudflare 522（源站挂了）
 *   api.kfjie.me         全通：search / playlist / url / pic / lrc，酷狗+网易都能出音频
 *   met.liiiu.cn         仅 netease 可用，302 直出 MP3（酷狗/酷我 回 400）
 *   api.qijieya.cn       搜索 / 歌单可用（含酷狗），但 type=url 返回空
 *   music-api.gdstudio   503 常驻，netease 的 url 返回空字符串
 *
 * 结论：能搜、能解、能出音频的，实际只剩 kfjie 一家，liiiu 做网易兜底。
 * 把每个实例的能力写进表里，比到处 if 判断可靠。
 *
 * 2026-12-06 复测（用户反馈「音源出问题」时重跑）：
 *   api.injahow.cn / api.qijieya.cn 的 type=url **又活了**，都能 302 到 m801，
 *   于是把这两家补成「仅网易云」的解析备用。多一家就多一次机会 ——
 *   这家在用户网络里连不上时，下一家能顶上。
 */
export interface ApiEndpoint {
  key: string;
  label: string;
  /** 地址模板，支持 {server} / {type} / {id} / {quality} 占位符 */
  template: string;
  /** 该实例只支持这些 server；不填表示全支持 */
  servers?: readonly string[];
  /** 是否支持 type=search */
  search: boolean;
  /** 是否支持 type=url 解析出可播地址 */
  stream: boolean;
  /**
   * type=url 是否必须带 auth 签名。
   * kfjie 不带 auth 直接回 401，所以「用 id 裸解析」这一步对它毫无意义。
   */
  needAuth: boolean;
}

export const API_ENDPOINTS: readonly ApiEndpoint[] = [
  {
    key: 'kfjie',
    label: 'kfjie',
    template: 'https://api.kfjie.me/music?server={server}&type={type}&id={id}',
    search: true,
    stream: true,
    needAuth: true,
  },
  {
    key: 'liiiu',
    label: '清羽',
    template: 'https://met.liiiu.cn/meting/api?server={server}&type={type}&id={id}',
    // 实测只认 netease；传 kugou / kuwo 直接 400「server 参数不合法」
    servers: ['netease'],
    search: true,
    stream: true,
    needAuth: false,
  },
  {
    key: 'qijieya',
    label: 'qijieya',
    template: 'https://api.qijieya.cn/meting/?server={server}&type={type}&id={id}',
    // 2026-12-06 复测：type=url 能给 302 直链了（之前记的「返回空」已过时），
    // 网易云实测 302 到 m801.music.126.net。酷狗那条会 302 到 http 的
    // fsios.tx.kugou.com，iOS 上大概率被 ATS 拦，所以这里只声明 netease。
    servers: ['netease'],
    search: true,
    stream: true,
    needAuth: false,
  },
  {
    key: 'injahow',
    label: 'injiahow',
    template: 'https://api.injahow.cn/meting/?server={server}&type={type}&id={id}',
    // 同上：搜索仍是 unknown type，但 type=url 恢复可用（网易云 302 → m801）
    servers: ['netease'],
    search: false,
    stream: true,
    needAuth: false,
  },
] as const;

/** 默认 Meting-API 地址，支持 {server} / {type} / {id} / {quality} 占位符 */
export const DEFAULT_API_TEMPLATE = API_ENDPOINTS[0].template;

/**
 * 备用解析实例（顺序 = 兜底优先级）。
 *
 * 用途：主实例把某首歌解析成 404 / 401 时，换一个部署再解析一次。
 * 每个实例支持哪些 server 由 API_ENDPOINTS 里的 servers 字段决定，
 * 调用方会先过滤再用，避免拿酷狗 id 去问只认网易的实例。
 */
export const FALLBACK_API_TEMPLATES: readonly string[] = API_ENDPOINTS.slice(1).map(
  (item) => item.template,
);

/**
 * 酷狗的同源流地址。
 *
 * kfjie 给酷狗的直链会 302 到 【同一台机器】上的 /music/stream，实测 206 + audio/mpeg。
 * 直接用这个地址，音频全程不离开 api.kfjie.me：
 *   - 小程序只需要给 api.kfjie.me 配 downloadFile 白名单
 *   - 不用再为 kgimg.com / kugou.com 这些常变的 CDN 逐个备案
 * 网易云没这个待遇（stream 端点回「Invalid audio resource」），只能落到 m7xx / m8xx。
 */
export const KUGOU_SAME_HOST_STREAM =
  'https://api.kfjie.me/music/stream?server=kugou&type=url&id={id}&auth={auth}';

/**
 * 音频中转地址（可选）。
 *
 * 小程序里 InnerAudioContext 播放的音频，域名必须在后台的 downloadFile
 * 合法域名里。Meting 解析出来的直链会 302 到各平台 CDN（m801.music.126.net、
 * ws.stream.qqmusic.qq.com……），这些域名你没法逐个加白名单，加了也常变。
 *
 * 自建一个中转后，把它填进设置页，形如：
 *   https://your-domain.com/audio?url={url}
 * 此时只需要把 your-domain.com 加进 downloadFile 白名单。
 * 模板里没有 {url} 时会自动把地址拼在末尾。
 */
export const AUDIO_PROXY_TEMPLATE = '';

/**
 * 常见音频 CDN 域名后缀，用于诊断页判断「这个域名是不是要加白名单」。
 * 只做提示，不参与播放逻辑。
 */
export const AUDIO_HOST_HINTS: readonly string[] = [
  'api.kfjie.me',
  'met.liiiu.cn',
  'music.126.net',
  'music.126.com',
  'music.163.com',
  'qqmusic.qq.com',
  'stream.qqmusic.qq.com',
  'kugou.com',
  'kgimg.com',
  'kuwo.cn',
  'sycdn.kuwo.cn',
  'migu.cn',
  'nf.migu.cn',
  'audio-ssl.itunes.apple.com',
] as const;

/**
 * 需要加进 **request** 合法域名的接口域名（诊断页会把这张表直接列出来）。
 * 只留实测还活着的三家 + iTunes —— i-meto / injahow / qjqq 已经不用了，
 * 继续列在页面上只会误导你去后台白忙一趟。
 */
export const REQUEST_HOST_HINTS: readonly string[] = [
  'api.kfjie.me',
  'met.liiiu.cn',
  'api.qijieya.cn',
  'api.injahow.cn',
  'itunes.apple.com',
] as const;

/**
 * 需要加进 **downloadFile** 合法域名的音频域名。
 *
 * 网易云的直链会跳到 m701~m704 / m801~m804 这批机器上，域名轮换，
 * 小程序没有通配符可用，只能一个个加。酷狗走同源流，不需要额外域名。
 */
export const DOWNLOAD_HOST_HINTS: readonly string[] = [
  'api.kfjie.me',
  'met.liiiu.cn',
  'm701.music.126.net',
  'm702.music.126.net',
  'm703.music.126.net',
  'm704.music.126.net',
  'm801.music.126.net',
  'm802.music.126.net',
  'm803.music.126.net',
  'm804.music.126.net',
  'audio-ssl.itunes.apple.com',
] as const;

/**
 * 智谱 AI：只使用免费模型 glm-4-flash，不产生 token 费用。
 * 关闭 AI 开关后不会发起任何请求。
 */
export const AI_CONFIG = {
  endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  model: 'glm-4-flash',
  apiKey: '061e63d171464c3996301745fe41ea00.tgUFibw5IOo5IO3Z',
  timeout: 20000,
} as const;

/** 单页返回条数上限，用于判断是否还有下一页 */
export const SEARCH_PAGE_SIZE = 20;
export const SEARCH_MAX_PAGE = 5;

/** 搜索结果缓存时长（毫秒） */
export const SEARCH_CACHE_TTL = 10 * 60 * 1000;
