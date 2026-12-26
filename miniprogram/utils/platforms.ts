import type { PlatformKey } from './types';

export interface PlatformMeta {
  key: PlatformKey;
  /** Meting 的 server 参数 */
  server: string;
  name: string;
  /** 图标里的短名，避免使用平台商标素材 */
  badge: string;
  desc: string;
  slogan: string;
  /** 主色 */
  color: string;
  /** 浅色底 */
  soft: string;
  /** 渐变起止色，用于卡片与首页头图 */
  gradient: readonly [string, string];
  /** 是否属于深色底（决定文字颜色） */
  dark: boolean;
}

export const PLATFORMS: readonly PlatformMeta[] = [
  {
    key: 'netease',
    server: 'netease',
    name: '网易云音乐',
    badge: '网',
    desc: '云村乐评',
    slogan: '音乐有态度',
    color: '#E93B3B',
    soft: '#FFF1F1',
    gradient: ['#FF7A7A', '#C81E2E'],
    dark: true,
  },
  {
    key: 'tencent',
    server: 'tencent',
    name: 'QQ 音乐',
    badge: 'QQ',
    desc: '大曲库',
    slogan: '听我想听',
    color: '#12B981',
    soft: '#EBFBF4',
    gradient: ['#45DDA2', '#0B9A6D'],
    dark: true,
  },
  {
    key: 'kugou',
    server: 'kugou',
    name: '酷狗音乐',
    badge: '酷',
    desc: '蝰蛇音效',
    slogan: '就是歌多',
    color: '#2E90FA',
    soft: '#EDF5FF',
    gradient: ['#63B4FF', '#1A6AE0'],
    dark: true,
  },
  {
    key: 'kuwo',
    server: 'kuwo',
    name: '酷我音乐',
    badge: '我',
    desc: '无损音质',
    slogan: '好音质 用酷我',
    color: '#F5A623',
    soft: '#FFF8E8',
    gradient: ['#FFCC55', '#F08A00'],
    dark: false,
  },
  {
    key: 'migu',
    server: 'migu',
    name: '咪咕音乐',
    badge: '咪',
    desc: '正版曲库',
    slogan: '放肆听',
    color: '#F4517B',
    soft: '#FFF1F5',
    gradient: ['#FF86A4', '#D9234F'],
    dark: true,
  },
] as const;

const PLATFORM_MAP: Record<PlatformKey, PlatformMeta> = PLATFORMS.reduce(
  (acc, item) => {
    acc[item.key] = item;
    return acc;
  },
  {} as Record<PlatformKey, PlatformMeta>,
);

export function isPlatformKey(value: unknown): value is PlatformKey {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(PLATFORM_MAP, value)
  );
}

/** 永远返回一个有效平台，避免脏数据导致页面崩溃 */
export function getPlatform(key: PlatformKey): PlatformMeta {
  return PLATFORM_MAP[key] ?? PLATFORMS[0];
}

/** 根据 server 字符串反查平台 */
export function platformFromServer(server: string): PlatformKey {
  const hit = PLATFORMS.find((item) => item.server === server);
  return hit ? hit.key : 'netease';
}

/** 生成卡片渐变背景 */
export function gradientOf(key: PlatformKey, angle = 150): string {
  const meta = getPlatform(key);
  return `linear-gradient(${angle}deg, ${meta.gradient[0]} 0%, ${meta.gradient[1]} 100%)`;
}
