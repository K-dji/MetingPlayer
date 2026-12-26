import {
  API_ENDPOINTS,
  AUDIO_HOST_HINTS,
  DOWNLOAD_HOST_HINTS,
  REQUEST_HOST_HINTS,
} from '../config/env';
import { resolveViaItunes } from './fallback-sources';
import { applyAudioProxy, resolveCandidates, searchSongs, testApi } from './meting';
import { getSettings } from './storage';
import type { DiagnoseReport, DiagnoseStep, Song } from './types';

/**
 * 音源诊断。
 *
 * 「拿不到音源」在小程序里分层很厉害：接口通不通、解析有没有直链、
 * 直链的域名能不能播，是三个完全不同的故障，报错信息却都长一个样。
 * 这里按顺序把三层都测一遍，直接告诉用户卡在哪一层、该把哪个域名加白名单。
 */

const TEST_KEYWORD = '晴天';

function hostOf(url: string): string {
  const match = url.match(/^https?:\/\/([^/?#]+)/i);
  return match && match[1] ? match[1].toLowerCase() : '';
}

function isKnownAudioHost(host: string): boolean {
  return AUDIO_HOST_HINTS.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

/** 用一条静音的临时播放器验证「这个地址在真机上到底能不能播」 */
function probePlayback(url: string): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const audio = wx.createInnerAudioContext({ useWebAudioImplement: false });
    audio.volume = 0;
    audio.obeyMuteSwitch = false;

    const finish = (ok: boolean, message: string): void => {
      if (settled) return;
      settled = true;
      try {
        audio.stop();
        audio.destroy();
      } catch (error) {
        console.warn('[diagnose] destroy failed', error);
      }
      resolve({ ok, message });
    };

    audio.onCanplay(() => finish(true, '可以正常解码播放'));
    audio.onPlay(() => finish(true, '可以正常解码播放'));
    audio.onError((error) => {
      const text = `${error.errMsg || ''}`.toLowerCase();
      if (text.indexOf('domain') >= 0 || text.indexOf('not in') >= 0) {
        finish(false, '被域名白名单拦截（这就是手机上放不出声的主要原因）');
        return;
      }
      finish(false, `播放器拒绝了这个地址（errCode ${error.errCode}）`);
    });

    setTimeout(() => finish(false, '6 秒内没有开始播放，可能超时或域名被拦截'), 6000);
    audio.src = url;
    audio.play();
  });
}

export async function runDiagnose(
  onStep?: (steps: DiagnoseStep[]) => void,
): Promise<DiagnoseReport> {
  const steps: DiagnoseStep[] = [
    { key: 'api', label: '接口连通', status: 'pending', detail: '' },
    { key: 'resolve', label: '解析直链', status: 'pending', detail: '' },
    { key: 'domain', label: '域名与播放', status: 'pending', detail: '' },
    { key: 'instances', label: '各实例连通性', status: 'pending', detail: '' },
    { key: 'trial', label: '备用源 iTunes 试听', status: 'pending', detail: '' },
  ];
  const report = (): DiagnoseStep[] => steps.map((item) => ({ ...item }));
  const notify = (): void => {
    if (onStep) onStep(report());
  };

  const patch = (key: string, status: DiagnoseStep['status'], detail: string): void => {
    const hit = steps.find((item) => item.key === key);
    if (hit) {
      hit.status = status;
      hit.detail = detail;
    }
    notify();
  };

  const settings = getSettings();
  const hosts = new Set<string>();

  // 1. 接口 + 搜索：能搜到歌，才谈得上解析
  notify();
  patch('api', 'running', '正在搜索…');
  let song: Song | null = null;
  let searchError = '';
  try {
    const list = await searchSongs({
      keyword: TEST_KEYWORD,
      source: settings.defaultSource,
      force: true,
    });
    song = list[0] ?? null;
    if (song) {
      patch('api', 'ok', `搜索正常，返回 ${list.length} 首（示例：${song.name}）`);
    } else {
      patch('api', 'warn', '接口通了，但没有返回结果，换个音源或关键词再试');
    }
  } catch (error) {
    searchError = error instanceof Error ? error.message : '请求失败';
    patch('api', 'fail', searchError);
  }

  // 2. 解析：这一步失败基本都是版权 / 实例问题
  patch('resolve', 'running', '正在向接口要直链…');
  let audioUrl = '';
  let via = '';
  if (!song) {
    patch('resolve', 'fail', '没有拿到可解析的歌曲');
    patch('domain', 'fail', '未执行');
  } else {
    try {
      const list = await resolveCandidates(song);
      // 候选可能是延迟型（iTunes 试听），诊断只看前面直接给地址的那几条
      const first = list.find((item) => item.url) ?? null;
      if (first) {
        via = first.via;
        audioUrl = applyAudioProxy(settings.audioProxy, first.url);
        const finalHost = hostOf(audioUrl);
        if (settings.audioProxy.trim()) {
          patch('resolve', 'ok', `已通过中转地址解析（${via}）`);
        } else {
          patch(
            'resolve',
            'ok',
            `解析成功（${via}），最终地址在 ${finalHost || '未知域名'}`,
          );
        }
      } else {
        patch('resolve', 'fail', '所有候选地址都不可用，将走备用源');
      }
    } catch (error) {
      patch(
        'resolve',
        'fail',
        error instanceof Error ? error.message : '解析失败',
      );
    }

    // 3. 域名 + 真实播放
    if (!audioUrl) {
      patch('domain', 'fail', '没有直链可试播');
    } else {
      if (!settings.audioProxy.trim()) {
        const host = hostOf(audioUrl);
        const pointerHost = hostOf(song.url || '');
        if (host) hosts.add(host);
        if (pointerHost && isKnownAudioHost(pointerHost)) hosts.add(pointerHost);
      }

      patch('domain', 'running', '正在试播…');
      const played = await probePlayback(audioUrl);
      if (played.ok) {
        patch('domain', 'ok', played.message);
      } else {
        const host = hostOf(audioUrl);
        patch(
          'domain',
          'fail',
          `${played.message}${host ? `，请把 ${host} 加入 downloadFile 白名单` : ''}`,
        );
      }
    }
  }

  /* 4/5. 备用源 —— 即使前面全挂也要测，这正是用户最需要它们的时候 */

  const testSong: Song | null =
    song ??
    ({
      id: '347230',
      name: TEST_KEYWORD,
      artist: '周杰伦',
      album: '',
      source: 'netease',
      url: '',
      cover: '',
      duration: 0,
    } as Song);

  patch('instances', 'running', '正在逐个探测实例…');
  {
    const lines: string[] = [];
    let alive = 0;
    for (const endpoint of API_ENDPOINTS) {
      try {
        const result = await testApi(endpoint.template, settings.defaultSource);
        const answered = result.template === endpoint.template;
        if (answered) alive += 1;
        lines.push(
          answered
            ? `${endpoint.label} ✓ ${result.count} 条`
            : `${endpoint.label} ✗（已切到 ${result.label}）`,
        );
      } catch (error) {
        const text = error instanceof Error ? error.message : '失败';
        lines.push(`${endpoint.label} ✗ ${text}`);
      }
    }
    patch(
      'instances',
      alive === 0 ? 'fail' : alive === API_ENDPOINTS.length ? 'ok' : 'warn',
      lines.join(' · '),
    );
  }

  patch('trial', 'running', '正在请求 iTunes…');
  try {
    const trial = await resolveViaItunes(testSong);
    if (trial) {
      const host = hostOf(trial.url);
      patch('trial', 'ok', `可用，30 秒试听直链在 ${host || '直链'}`);
      if (host) hosts.add(host);
    } else {
      patch(
        'trial',
        'warn',
        '没搜到同名的试听。iTunes 曲库偏欧美，冷门华语可能没有',
      );
    }
  } catch (error) {
    patch('trial', 'fail', error instanceof Error ? error.message : '请求失败');
  }

  return {
    steps: report(),
    hosts: Array.from(hosts).filter((item) => item.length > 0),
    requestHosts: REQUEST_HOST_HINTS.slice(),
    downloadHosts: DOWNLOAD_HOST_HINTS.slice(),
    audioUrl,
    ok: steps.every((item) => item.status === 'ok' || item.status === 'warn'),
  };
}

/** 轻量连通检测的结果 */
export interface ConnectivityResult {
  /** 网络与接口是否都通 */
  ok: boolean;
  /** 给用户看的一句话说明 */
  message: string;
}

/**
 * 轻量连通检测：音源加载失败时，用户点「检测连通」走的就是这里。
 *
 * 和设置页那套完整诊断不同，这里只回答一个问题 ——「现在到底有没有网、
 * 接口能不能连上」。所以只做两步：
 *   1. 先看设备有没有网络（没网就不用再测接口了，直接让用户重连）
 *   2. 再向接口发一次最小请求，确认接口本身是通的
 *
 * 这样既快，又能把「网络断了」和「这首歌没音源」两种情况区分开：
 * 前者提示重连，后者说明是歌本身的问题。
 */
export async function checkConnectivity(): Promise<ConnectivityResult> {
  // 1. 设备网络
  const network = await new Promise<{ connected: boolean; type: string }>((resolve) => {
    try {
      wx.getNetworkType({
        success: (res) => {
          const type = res.networkType || 'unknown';
          resolve({ connected: type !== 'none', type });
        },
        fail: () => resolve({ connected: true, type: 'unknown' }),
      });
    } catch (error) {
      console.warn('[diagnose] 读取网络状态失败', error);
      resolve({ connected: true, type: 'unknown' });
    }
  });

  if (!network.connected) {
    return { ok: false, message: '设备当前没有网络，请检查 Wi-Fi 或流量后重连' };
  }

  // 2. 接口连通：发一次最小搜索请求，能应答就说明接口是通的
  const settings = getSettings();
  try {
    const result = await testApi(settings.apiTemplate, settings.defaultSource);
    return {
      ok: true,
      message: `网络与接口都正常（${result.label} 应答 ${result.count} 条），问题可能出在这首歌本身`,
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : '接口无响应';
    return { ok: false, message: `接口连不上：${text}，请重连后再试` };
  }
}
