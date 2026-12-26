import { bestKnownDuration } from './duration';
import { formatDuration, initialOf } from './format';
import type { Song } from './types';

/** 列表展示用的视图模型：保留全部 Song 字段，播放器可直接复用 */
export interface SongView extends Song {
  /** 列表渲染用的唯一键：音源 + 歌曲 id */
  key: string;
  /** 默认封面缺失时用的首字 */
  initial: string;
  /** 封面缺失时的渐变背景 */
  coverStyle: string;
  durationText: string;
  /** 01 / 02 形式的序号 */
  indexLabel: string;
}

const GRADIENTS: readonly string[] = [
  'linear-gradient(150deg, #4a9075 0%, #245a48 100%)',
  'linear-gradient(150deg, #3f7d96 0%, #1d4050 100%)',
  'linear-gradient(150deg, #7d5f93 0%, #463257 100%)',
  'linear-gradient(150deg, #9a6b4a 0%, #5a3a24 100%)',
  'linear-gradient(150deg, #9c5a5a 0%, #5a2c2c 100%)',
  'linear-gradient(150deg, #4f6f9c 0%, #263a58 100%)',
  'linear-gradient(150deg, #5d8a6b 0%, #2d5240 100%)',
  'linear-gradient(150deg, #8a6b9c 0%, #4a3358 100%)',
];

/** 用名字做一个稳定的色相选择，保证封面回退色每次一致 */
export function gradientOfName(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) % 9973;
  }
  return GRADIENTS[hash % GRADIENTS.length];
}

/** 榜单/歌单封面：自定义渐变 + 单字 */
export function cardCoverStyle(from: string, to: string): string {
  return `background: linear-gradient(150deg, ${from} 0%, ${to} 100%);`;
}

export function toSongView(song: Song): SongView {
  // 接口不给时长，用播放器实测过的时长回填，列表才不会整排「--:--」
  const seconds = bestKnownDuration(song);
  return {
    ...song,
    duration: seconds,
    key: `${song.source}-${song.id}`,
    initial: initialOf(song.name),
    coverStyle: gradientOfName(song.name),
    durationText: seconds > 0 ? formatDuration(seconds) : '',
    indexLabel: '',
  };
}

export function toSongViews(songs: readonly Song[], startIndex = 0): SongView[] {
  return songs.map((song, index) => {
    const view = toSongView(song);
    const order = startIndex + index + 1;
    return { ...view, indexLabel: order < 10 ? `0${order}` : String(order) };
  });
}
