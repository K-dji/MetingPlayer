/**
 * 首页榜单的静态元数据（id 为网易云歌单 id，Meting 直接透传）。
 *
 * 排序说明：新歌榜排第一。首页的「内容发现」从「最近发了什么」开始，
 * 比「大家一直在听什么」更有新鲜感，也顺手把新歌榜顶到首屏第一张卡片。
 *
 * 精选歌单不在这里 —— 它由 `utils/curation.ts` 交给 GLM 现编，
 * 写死的歌单号只能复用榜单，等于首页出现两遍同样的内容。
 */

export interface ChartMeta {
  id: string;
  name: string;
  desc: string;
  glyph: string;
  /** 封面渐变色 */
  from: string;
  to: string;
  count: string;
}

export const CHARTS: readonly ChartMeta[] = [
  {
    id: '3779629',
    name: '新歌榜',
    desc: '200 首 · 每天更新',
    glyph: '新',
    from: '#3f7d96',
    to: '#1d4050',
    count: '刚刚发行',
  },
  {
    id: '3778678',
    name: '热歌榜',
    desc: '200 首 · 每天更新',
    glyph: '热',
    from: '#4a9075',
    to: '#1f5745',
    count: '142.7亿',
  },
  {
    id: '19723756',
    name: '飙升榜',
    desc: '200 首 · 每天更新',
    glyph: '飙',
    from: '#43748c',
    to: '#1d4354',
    count: '4855万',
  },
] as const;

/** 首页歌曲分区，id 对应网易云榜单；顺序 = 页面上从上到下的顺序 */
export const HOME_SECTIONS: readonly { key: string; id: string; title: string; subtitle: string }[] = [
  { key: 'fresh', id: '3779629', title: '新歌榜', subtitle: '刚刚发行，先听为快' },
  { key: 'hot', id: '3778678', title: '热歌榜', subtitle: '此刻最多人听' },
] as const;
