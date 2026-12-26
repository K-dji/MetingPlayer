import type { PlatformKey, Song } from './types';

interface DemoTrack {
  name: string;
  artist: string;
  album: string;
  url: string;
  duration: number;
}

/**
 * 离线演示音轨，音频来自 SoundHelix 的公开示例（CC 授权）。
 * 接口不通或开启「离线演示」时使用，保证播放、进度、队列都能走通。
 */
const DEMO_TRACKS: readonly DemoTrack[] = [
  { name: '折返', artist: '雾岛', album: '折返', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3', duration: 306 },
  { name: 'Lighthouse', artist: 'Mono Lake', album: 'Harbor Lights', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-2.mp3', duration: 342 },
  { name: '第七次日落', artist: '顾时', album: '日落以前', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-3.mp3', duration: 254 },
  { name: '一整个春天', artist: '微光乐队', album: '春日迟迟', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-4.mp3', duration: 239 },
  { name: 'Cinema Blue', artist: 'Neon Sunday', album: 'Blue Hour', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-5.mp3', duration: 271 },
  { name: '雪落无声', artist: '苏晚', album: '北方来信', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-6.mp3', duration: 228 },
  { name: '慢速日落', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-7.mp3', duration: 315 },
  { name: '银河便利店', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-8.mp3', duration: 287 },
  { name: '夏末信号', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-9.mp3', duration: 333 },
  { name: '城市潮汐', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-10.mp3', duration: 261 },
  { name: '夜行列车', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-11.mp3', duration: 298 },
  { name: '晴空航线', artist: 'Meting Demo', album: '离线演示音轨', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-12.mp3', duration: 276 },
];

export function demoSongs(source: PlatformKey): Song[] {
  return DEMO_TRACKS.map((track, index) => ({
    id: `demo-${index + 1}`,
    name: track.name,
    artist: track.artist,
    album: track.album,
    cover: '',
    url: track.url,
    lyricUrl: '',
    source,
    duration: track.duration,
  }));
}

export function demoSearch(keyword: string, source: PlatformKey): Song[] {
  const text = keyword.trim().toLowerCase();
  const all = demoSongs(source);
  if (!text) return all;
  const hit = all.filter(
    (song) =>
      song.name.toLowerCase().indexOf(text) >= 0 ||
      song.artist.toLowerCase().indexOf(text) >= 0,
  );
  return hit.length > 0 ? hit : all;
}

/** 首页演示分区：两个板块各取 6 首，互不重复 */
export function demoHome(): { fresh: Song[]; hot: Song[] } {
  const all = demoSongs('netease');
  return {
    fresh: all.slice(0, 6),
    hot: all.slice(6, 12),
  };
}
