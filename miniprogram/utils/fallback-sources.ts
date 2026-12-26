import { normalizeArtist, normalizeTitle } from './duration';
import { isRecord, pickString, request } from './request';
import type { Song } from './types';

/**
 * Meting 之外的备用音源。
 *
 * 为什么需要这一层：Meting 的公共实例对 VIP 歌（尤其是网易云的版权歌）
 * 会返回 404 / 空响应。只有一条解析链时，这些歌就是「永远放不出来」。
 *
 * 目前这里只剩 iTunes 一家，原因写清楚免得后来者再踩一遍：
 *
 *  - GD 音乐台（music-api.gdstudio.xyz）
 *    2026-12-05 连续实测：search 10 次里 9 次 503，偶尔 200 时
 *    types=url 返回 {"url":"","br":0,"size":0}——直链恒为空。
 *    它已经不能提供任何音频，留在链里只是让用户多等 3 次退避重试，故整块删除。
 *
 *  - iTunes Search API
 *    不需要 Key，稳定可用，但只给 30 秒试听。定位是「最后一层」：
 *    所有音源都拿不到时，至少让用户听到这首歌是什么样。
 */

const ITUNES_BASE = 'https://itunes.apple.com/search';
/**
 * 中国区商店不返回 previewUrl（实测 resultCount=1 但字段为空），
 * 中国香港区有完整试听地址，所以固定用 hk。
 */
const ITUNES_COUNTRY = 'hk';

interface ItunesTrack {
  trackName: string;
  artistName: string;
  previewUrl: string;
}

function itunesNormalize(payload: unknown): ItunesTrack[] {
  if (!isRecord(payload)) return [];
  const results = payload.results;
  if (!Array.isArray(results)) return [];
  const out: ItunesTrack[] = [];
  results.forEach((item) => {
    if (!isRecord(item)) return;
    const previewUrl = pickString(item, ['previewUrl']);
    if (previewUrl.indexOf('http') !== 0) return;
    out.push({
      trackName: pickString(item, ['trackName']),
      artistName: pickString(item, ['artistName']),
      previewUrl,
    });
  });
  return out;
}

function firstArtist(artist: string): string {
  const first = String(artist || '').split(/[/、,，&]/)[0];
  return first ? first.trim() : '';
}

export interface TrialAudio {
  url: string;
  /** 给界面用的一句话，例如「iTunes 30 秒试听」 */
  note: string;
}

/**
 * 拿一段 30 秒试听。
 *
 * 只在「所有音源都拿不到」时才调，所以匹配宁可严一点：
 * 歌名归一化必须完全相同，否则宁可什么都不放，也不要放错歌。
 */
export async function resolveViaItunes(song: Song): Promise<TrialAudio | null> {
  const term = [song.name, firstArtist(song.artist)]
    .filter((item) => item && item.trim())
    .join(' ');
  if (!term) return null;

  let payload: unknown = null;
  try {
    payload = await request<unknown>({
      url: `${ITUNES_BASE}?term=${encodeURIComponent(term)}&country=${
        ITUNES_COUNTRY
      }&media=music&limit=10`,
      timeout: 8000,
    });
  } catch (error) {
    console.warn('[itunes] 搜索失败', error);
    return null;
  }

  const list = itunesNormalize(payload);
  if (list.length === 0) return null;

  const title = normalizeTitle(song.name);
  const artist = normalizeArtist(song.artist);
  const sameTitle = list.filter((item) => normalizeTitle(item.trackName) === title);
  if (sameTitle.length === 0) return null;

  const exact =
    sameTitle.find((item) => {
      if (!artist) return false;
      const other = normalizeArtist(item.artistName);
      return other.indexOf(artist) >= 0 || artist.indexOf(other) >= 0;
    }) || sameTitle[0];

  return { url: exact.previewUrl, note: 'iTunes 30 秒试听' };
}
