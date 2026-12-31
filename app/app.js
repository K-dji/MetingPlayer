/**
 * Meting Player H5 —— 一比一移植小程序逻辑
 * 音源：Meting 协议多实例兜底（与 miniprogram/config/env.ts 相同端点）
 * 收藏：纯本机 localStorage（mp.favorites.v3，与小程序本机收藏同键同结构）
 * AI：智谱 glm-4-flash（精选歌单编排 + 一句话找歌），失败自动退回内置备选
 */
'use strict';

/* ================================ 音源端点 ================================ */

const API_ENDPOINTS = [
  { key: 'kfjie', label: 'kfjie', template: 'https://api.kfjie.me/music?server={server}&type={type}&id={id}&quality={quality}', servers: null, search: true, stream: true, playlist: true },
  { key: 'liiiu', label: '清羽', template: 'https://met.liiiu.cn/meting/api?server={server}&type={type}&id={id}', servers: ['netease'], search: true, stream: true, playlist: true },
  { key: 'qijieya', label: 'qijieya', template: 'https://api.qijieya.cn/meting/?server={server}&type={type}&id={id}', servers: ['netease'], search: true, stream: true, playlist: true },
  { key: 'injahow', label: 'injahow', template: 'https://api.injahow.cn/meting/?server={server}&type={type}&id={id}', servers: ['netease'], search: false, stream: true, playlist: false },
];

function buildUrl(ep, server, type, id) {
  return ep.template
    .replace('{server}', encodeURIComponent(server))
    .replace('{type}', encodeURIComponent(type))
    .replace('{id}', encodeURIComponent(id))
    .replace('&quality={quality}', '');
}
function usable(server) { return API_ENDPOINTS.filter((ep) => !ep.servers || ep.servers.includes(server)); }

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 12000);
  try { return await fetch(url, { signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
async function fetchJson(url, ms) {
  const res = await fetchWithTimeout(url, ms);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* ================================ 本地存储 ================================ */

const FAV_KEY = 'mp.favorites.v3';
const HIS_KEY = 'mp.h5.history.v1';
const SEARCH_HIS_KEY = 'mp.h5.searchHistory.v1';
const QUEUE_KEY = 'mp.h5.queue.v1';
const SET_KEY = 'mp.h5.settings.v1';
const CURATION_KEY = 'mp.h5.curation.v1';
const MAX_ITEMS = 500;

function lsGet(key, fb) { try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fb; } catch (e) { return fb; } }
function lsSet(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {} }

function songKey(s) { return s.source + '|' + s.id; }
function normalizeSong(raw, source) {
  if (!raw || typeof raw !== 'object') return null;
  let id = raw.id != null ? String(raw.id) : '';
  // Meting 的 playlist / search 条目常不带 id 字段，id 藏在解析地址的参数里
  if (!id && typeof raw.url === 'string') {
    const m = raw.url.match(/[?&]id=([^&]+)/);
    if (m) { try { id = decodeURIComponent(m[1]); } catch (e) { id = m[1]; } }
  }
  if (!id) return null;
  const name = raw.name || raw.title || '未知歌曲';
  return {
    id, source: raw.source || source || 'netease',
    name, artist: raw.artist || raw.author || '未知歌手',
    album: raw.album || '',
    cover: (raw.cover || raw.pic || '').replace(/^http:\/\//, 'https://'),
    duration: typeof raw.duration === 'number' ? raw.duration : 0,
  };
}
function initial(s) { return (s && s.name ? s.name : '♪').trim().charAt(0).toUpperCase(); }

/** 封面渐变（同小程序 cardCoverStyle 的配色逻辑） */
const TONES = {
  mint: ['#4a9075', '#1f5745'], ocean: ['#3f7d96', '#1d4050'], violet: ['#7d5f93', '#463257'],
  amber: ['#9a6b4a', '#5a3a24'], rose: ['#9c5a5a', '#5a2c2c'], slate: ['#4f6f9c', '#263a58'],
};
function hashOf(text) { let h = 0; for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) % 9973; return h; }
function cardStyle(seed, tone) {
  const keys = Object.keys(TONES);
  const picked = TONES[tone] || TONES[keys[hashOf(seed) % keys.length]];
  return 'background:linear-gradient(135deg,' + picked[0] + ' 0%,' + picked[1] + ' 100%)';
}
function durationText(sec) {
  if (!sec || !isFinite(sec)) return '';
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

function getFavorites() { return lsGet(FAV_KEY, []); }
function isFavorite(song) { const k = songKey(song); return getFavorites().some((s) => songKey(s) === k); }
function toggleFavorite(song) {
  const list = getFavorites();
  const k = songKey(song);
  const idx = list.findIndex((s) => songKey(s) === k);
  if (idx >= 0) list.splice(idx, 1);
  else list.unshift(normalizeSong(song));
  lsSet(FAV_KEY, list.slice(0, MAX_ITEMS));
  return idx < 0;
}
function pushHistory(song) {
  const k = songKey(song);
  const list = lsGet(HIS_KEY, []).filter((s) => songKey(s) !== k);
  list.unshift(normalizeSong(song));
  lsSet(HIS_KEY, list.slice(0, MAX_ITEMS));
  renderStats();
}
function pushSearchHistory(w) {
  if (!w) return;
  const list = lsGet(SEARCH_HIS_KEY, []).filter((x) => x !== w);
  list.unshift(w);
  lsSet(SEARCH_HIS_KEY, list.slice(0, 12));
}
function getSettings() { return lsGet(SET_KEY, { theme: 'light', source: 'netease', mode: 'order' }); }
function saveSettings(s) { lsSet(SET_KEY, s); }

/* ================================ AI（glm-4-flash） ================================ */

const AI = {
  endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  model: 'glm-4-flash',
  apiKey: '061e63d171464c3996301745fe41ea00.tgUFibw5IOo5IO3Z',
};
async function chatText(system, user) {
  const res = await fetchWithTimeout(AI.endpoint, 20000);
  if (!res.ok) throw new Error('AI HTTP ' + res.status);
  return res.json();
}
async function aiChat(system, user) {
  const data = await chatText(system, user);
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error('AI empty');
  return text.trim();
}
function extractJson(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('no json');
  return JSON.parse(text.slice(s, e + 1));
}

/* ================================ 元数据：榜单 / 精选 ================================ */

const CHARTS = [
  { id: '3779629', name: '新歌榜', desc: '200 首 · 每天更新', glyph: '新', from: '#3f7d96', to: '#1d4050', count: '刚刚发行' },
  { id: '3778678', name: '热歌榜', desc: '200 首 · 每天更新', glyph: '热', from: '#4a9075', to: '#1f5745', count: '142.7亿' },
  { id: '19723756', name: '飙升榜', desc: '200 首 · 每天更新', glyph: '飙', from: '#43748c', to: '#1d4354', count: '4855万' },
];
const HOME_SECTIONS = [
  { key: 'fresh', id: '3779629', title: '新歌榜', subtitle: '刚刚发行，先听为快' },
  { key: 'hot', id: '3778678', title: '热歌榜', subtitle: '此刻最多人听' },
];

/** 离线演示音轨（接口全挂时保底，同小程序 demo.ts） */
const DEMO_TRACKS = [
  { name: '折返', artist: '雾岛', album: '折返', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3' },
  { name: 'Lighthouse', artist: 'Mono Lake', album: 'Harbor Lights', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-2.mp3' },
  { name: '第七次日落', artist: '顾时', album: '日落以前', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-3.mp3' },
  { name: '一整个春天', artist: '微光乐队', album: '春日迟迟', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-4.mp3' },
  { name: 'Cinema Blue', artist: 'Neon Sunday', album: 'Blue Hour', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-5.mp3' },
  { name: '雪落无声', artist: '苏晚', album: '北方来信', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-6.mp3' },
];
function demoSongs() {
  return DEMO_TRACKS.map((t, i) => ({
    id: 'demo-' + (i + 1), source: 'netease', name: t.name, artist: t.artist, album: t.album,
    cover: '', duration: 0, demoUrl: t.url,
  }));
}

const PLAYLIST_CACHE_KEY = 'mp.h5.playlistCache.v1';
const PLAYLIST_TTL = 2 * 60 * 60 * 1000;

/** Meting 拉歌单（榜单），带 2h 本地缓存，全实例失败退回演示音轨 */
async function fetchPlaylist(playlistId, server) {
  const cache = lsGet(PLAYLIST_CACHE_KEY, {});
  const hit = cache[playlistId];
  if (hit && Date.now() - hit.at < PLAYLIST_TTL && hit.list && hit.list.length) return hit.list;

  for (const ep of usable(server)) {
    if (!ep.playlist) continue;
    try {
      const data = await fetchJson(buildUrl(ep, server, 'playlist', playlistId), 20000);
      const list = (Array.isArray(data) ? data : [])
        .map((raw) => normalizeSong(raw, server))
        .filter(Boolean);
      if (list.length) {
        cache[playlistId] = { at: Date.now(), list: list.slice(0, 100) };
        lsSet(PLAYLIST_CACHE_KEY, cache);
        return list;
      }
    } catch (e) { console.warn('[playlist]', ep.key, e.message); }
  }
  return demoSongs().slice(0, 6);
}

async function searchSongs(word, server, page) {
  const eps = usable(server).filter((ep) => ep.search);
  for (const ep of eps) {
    try {
      const data = await fetchJson(buildUrl(ep, server, 'search', word));
      const list = (Array.isArray(data) ? data : []).map((raw) => normalizeSong(raw, server)).filter(Boolean);
      if (list.length) return list;
      return [];
    } catch (e) { console.warn('[search]', ep.key, e.message); }
  }
  throw new Error('所有音源都没响应');
}

/* 精选歌单：AI 编排 + 24h 缓存 + 内置兜底（同 curation.ts 三条兜底思路） */
const FALLBACK_ITEMS = [
  { name: '深夜电台', meta: '一个人听歌的时候', glyph: '夜', keyword: '深夜 华语 慢歌', tone: 'violet' },
  { name: '通勤节拍', meta: '地铁上的鼓点', glyph: '通', keyword: '通勤 电子 节奏', tone: 'ocean' },
  { name: '华语老歌', meta: '爸妈也会跟着唱', glyph: '旧', keyword: '华语 经典 老歌', tone: 'amber' },
  { name: '书房纯音乐', meta: '专注，不被打扰', glyph: '静', keyword: '纯音乐 钢琴 学习', tone: 'mint' },
];
const CURATION_TTL = 24 * 60 * 60 * 1000;
const CURATION_SYSTEM = [
  '你是「Meting Player」的首页歌单编辑，负责编排 4 个「精选歌单」。',
  '规则：1. name 中文 2~6 字；2. meta 一句话介绍不超过 12 字；3. glyph 取 name 里一个字；',
  '4. keyword 搜索关键词 2~4 个词用空格分隔，不写歌手名；',
  '5. tone 只能从 mint/ocean/violet/amber/rose/slate 选，互不重复；',
  '6. 主题互相区分；7. 只输出 JSON，不要 markdown。',
  '输出格式：{"playlists":[{"name":"深夜电台","meta":"一个人听歌的时候","glyph":"夜","keyword":"深夜 华语 慢歌","tone":"violet"}]}',
].join('\n');

function fallbackCuration() {
  return FALLBACK_ITEMS.map((item, i) => ({
    key: 'local-' + i + '-' + item.name, name: item.name, meta: item.meta,
    glyph: item.glyph.charAt(0), keyword: item.keyword, tone: item.tone, ai: false,
  }));
}
async function loadCuration(force) {
  const cached = lsGet(CURATION_KEY, null);
  if (cached && Date.now() - cached.at < CURATION_TTL && !force) {
    return { list: cached.list, ai: cached.ai };
  }
  try {
    const text = await aiChat(CURATION_SYSTEM, '给今晚 8 点的首页编排 4 个精选歌单。');
    const json = extractJson(text);
    const list = (json.playlists || []).slice(0, 4).map((raw, i) => {
      if (!raw || !raw.name || !raw.keyword) return null;
      return {
        key: 'ai-' + i + '-' + raw.name, name: String(raw.name).slice(0, 12),
        meta: String(raw.meta || 'AI 编排').slice(0, 16),
        glyph: String(raw.glyph || raw.name || '♪').charAt(0),
        keyword: String(raw.keyword).replace(/\s+/g, ' ').trim(),
        tone: raw.tone, ai: true,
      };
    }).filter(Boolean);
    if (list.length) {
      lsSet(CURATION_KEY, { at: Date.now(), list, ai: true });
      return { list, ai: true };
    }
  } catch (e) { console.warn('[curation]', e.message); }
  const fb = fallbackCuration();
  if (!force) lsSet(CURATION_KEY, { at: Date.now(), list: fb, ai: false });
  return { list: fb, ai: false };
}

/* ================================ 播放核心 ================================ */

const audio = document.getElementById('audio');
const state = {
  queue: lsGet(QUEUE_KEY, []),
  index: -1,
  current: null,
  playing: false,
  loading: false,
  error: '',
  mode: getSettings().mode,
  sourceSwitched: false,
  lyricLines: [],
  lyricActive: -1,
};

function saveQueue() { lsSet(QUEUE_KEY, state.queue.slice(0, 200)); }

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2200);
}

function fmtTime(t) {
  if (!t || !isFinite(t)) return '0:00';
  return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
}

/** 解析可播地址：结果自带端点 → 逐个换备用实例 */
async function resolveStream(song) {
  if (song.demoUrl) return song.demoUrl;
  for (const ep of usable(song.source)) {
    if (!ep.stream) continue;
    try {
      const res = await fetchWithTimeout(buildUrl(ep, song.source, 'url', song.id), 12000);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const type = res.headers.get('content-type') || '';
      if (type.includes('json')) {
        const data = await res.json();
        const item = Array.isArray(data) ? data[0] : data;
        const play = item && item.url;
        if (play) return String(play).replace(/^http:\/\//, 'https://');
        throw new Error('empty url');
      }
      if (res.url) return res.url;
      throw new Error('no redirect');
    } catch (e) { console.warn('[resolve]', ep.key, e.message); }
  }
  throw new Error('所有音源都解析失败');
}

async function playIndex(i) {
  if (i < 0 || i >= state.queue.length) return;
  state.index = i;
  state.current = state.queue[i];
  state.error = '';
  state.sourceSwitched = false;
  saveQueue();
  renderQueue();
  updateNowPlaying();
  pushHistory(state.current);

  state.loading = true;
  renderPlayerStates();
  try {
    const url = await resolveStream(state.current);
    audio.src = url;
    await audio.play();
    state.playing = true;
    loadLyric(state.current);
  } catch (e) {
    state.playing = false;
    state.error = e.message || '播放失败';
    toast('播放失败，点播放键重试或换源');
  } finally {
    state.loading = false;
    renderPlayerStates();
  }
}

function playSongFromList(song, contextList) {
  const k = songKey(song);
  let idx = state.queue.findIndex((s) => songKey(s) === k);
  if (idx < 0 && contextList) {
    const merged = contextList.map((s) => normalizeSong(s)).filter(Boolean);
    const seen = new Set();
    state.queue = merged.filter((s) => { const sk = songKey(s); if (seen.has(sk)) return false; seen.add(sk); return true; });
    idx = state.queue.findIndex((s) => songKey(s) === k);
    if (idx < 0) { state.queue.unshift(normalizeSong(song)); idx = 0; }
  } else if (idx < 0) {
    state.queue = [normalizeSong(song)];
    idx = 0;
  }
  saveQueue();
  playIndex(idx);
}

function nextSong(auto) {
  if (!state.queue.length) return;
  let i;
  if (state.mode === 'single' && auto) { i = state.index; audio.currentTime = 0; }
  else if (state.mode === 'random') { i = Math.floor(Math.random() * state.queue.length); }
  else { i = (state.index + 1) % state.queue.length; }
  playIndex(i);
}
function prevSong() {
  if (!state.queue.length) return;
  playIndex((state.index - 1 + state.queue.length) % state.queue.length);
}
function cycleMode() {
  const modes = ['order', 'single', 'random'];
  state.mode = modes[(modes.indexOf(state.mode) + 1) % modes.length];
  const s = getSettings(); s.mode = state.mode; saveSettings(s);
  toast({ order: '列表循环', single: '单曲循环', random: '随机播放' }[state.mode]);
  document.getElementById('npModeLabel').textContent = { order: '列表循环', single: '单曲循环', random: '随机播放' }[state.mode];
}

audio.addEventListener('ended', () => nextSong(true));
audio.addEventListener('play', () => { state.playing = true; renderPlayerStates(); });
audio.addEventListener('pause', () => { state.playing = false; renderPlayerStates(); });
audio.addEventListener('loadedmetadata', () => {
  document.getElementById('npDur').textContent = fmtTime(audio.duration);
});
audio.addEventListener('timeupdate', () => {
  if (!audio.duration) return;
  const pct = (audio.currentTime / audio.duration) * 100;
  document.getElementById('miniProg').style.width = pct + '%';
  document.getElementById('npSeek').value = Math.round((audio.currentTime / audio.duration) * 1000);
  document.getElementById('npCur').textContent = fmtTime(audio.currentTime);
  document.getElementById('lfTime').textContent = fmtTime(audio.currentTime) + ' / ' + fmtTime(audio.duration);
  tickLyric();
});
audio.addEventListener('error', () => {
  if (!audio.src) return;
  state.error = '音频加载失败';
  state.playing = false;
  renderPlayerStates();
});

/* ================================ 歌词 ================================ */

function parseLrc(text) {
  const lines = [];
  const reg = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  text.split(/\r?\n/).forEach((line) => {
    const plain = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!plain) return;
    let m;
    reg.lastIndex = 0;
    while ((m = reg.exec(line))) {
      lines.push({ t: parseInt(m[1], 10) * 60 + parseFloat(m[2]), text: plain });
    }
  });
  lines.sort((a, b) => a.t - b.t);
  return lines;
}

async function loadLyric(song) {
  state.lyricLines = [];
  state.lyricActive = -1;
  document.getElementById('npLyricCur').textContent = '';
  document.getElementById('npLyricNext').textContent = '';
  for (const ep of usable(song.source)) {
    try {
      const res = await fetchWithTimeout(buildUrl(ep, song.source, 'lrc', song.id), 10000);
      if (!res.ok) continue;
      const type = res.headers.get('content-type') || '';
      let text = '';
      if (type.includes('json')) {
        const data = await res.json();
        text = (data && (data.lyric || data.lrc)) || '';
      } else {
        text = await res.text();
      }
      if (text && text.indexOf('[') >= 0) {
        state.lyricLines = parseLrc(text);
        break;
      }
    } catch (e) { /* 下一家 */ }
  }
  renderFullLyric();
}

function tickLyric() {
  const lines = state.lyricLines;
  if (!lines.length) return;
  const t = audio.currentTime + 0.3;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) { if (lines[i].t <= t) idx = i; else break; }
  if (idx === state.lyricActive) return;
  state.lyricActive = idx;

  const cur = idx >= 0 ? lines[idx].text : '♪ 前奏';
  const nxt = idx + 1 < lines.length ? lines[idx + 1].text : '';
  document.getElementById('npLyricCur').textContent = cur;
  document.getElementById('npLyricNext').textContent = nxt;

  const box = document.getElementById('lfBody');
  const nodes = box.querySelectorAll('.lyric-full__line');
  nodes.forEach((n, i) => n.classList.toggle('is-active', i === idx));
  const active = nodes[idx];
  if (active && box.scrollHeight > box.clientHeight) {
    box.scrollTop = active.offsetTop - box.clientHeight * 0.35;
  }
}

function renderFullLyric() {
  const box = document.getElementById('lfBody');
  const song = state.current;
  document.getElementById('lfName').textContent = song ? song.name : '';
  document.getElementById('lfArtist').textContent = song ? song.artist : '';
  if (!state.lyricLines.length) {
    box.innerHTML = '<div class="lyric-full__line">这首歌暂时没有歌词</div>';
    return;
  }
  box.innerHTML = '<div class="lyric-full__pad"></div>' + state.lyricLines
    .map((l) => '<div class="lyric-full__line">' + esc(l.text) + '</div>').join('')
    + '<div class="lyric-full__pad"></div>';
}

/* ================================ 换源 ================================ */

const PLATFORM_META = { netease: { name: '网易云', badge: '网', color: '#c20c0c' }, kugou: { name: '酷狗', badge: '狗', color: '#2aa7e0' } };

function renderSourceSheet() {
  const box = document.getElementById('sourceList');
  const origin = state.current ? state.current.source : 'netease';
  const opts = ['netease', 'kugou'].map((key) => ({
    key, name: PLATFORM_META[key].name, badge: PLATFORM_META[key].badge, color: PLATFORM_META[key].color,
    active: key === origin && !state.sourceSwitched,
  }));
  box.innerHTML = opts.map((o) =>
    '<div class="source-row ' + (o.active ? 'is-active' : '') + '" data-source="' + o.key + '">' +
    '<div class="source-badge" style="background:' + o.color + '">' + o.badge + '</div>' +
    '<div class="source-main"><span class="source-name">' + o.name + '</span>' +
    (o.active ? '<span class="source-tip">这首歌原本的音源</span>' : '') + '</div>' +
    (o.active ? '<span class="source-check">正在用</span>' : '') + '</div>'
  ).join('');
  box.querySelectorAll('.source-row').forEach((row) => {
    row.addEventListener('click', () => switchSource(row.dataset.source));
  });
}

/** 换源：拿歌名+歌手去目标平台搜同名版本，搜到就换地址播 */
async function switchSource(target) {
  const song = state.current;
  if (!song || song.demoUrl) { toast('当前这首歌没有可换的音源'); return; }
  closeSheets();
  toast('正在换到' + PLATFORM_META[target].name + '…');
  try {
    const hits = await searchSongs(song.name + ' ' + song.artist, target);
    const hit = hits.find((s) => s.name === song.name) || hits[0];
    if (!hit) { toast(target === 'kugou' ? '酷狗没有找到这首歌' : '网易云没有找到这首歌'); return; }
    const url = await resolveStream(hit);
    state.current = Object.assign({}, hit, { name: song.name, artist: song.artist });
    state.queue[state.index] = state.current;
    saveQueue();
    state.sourceSwitched = true;
    audio.src = url;
    await audio.play();
    state.playing = true;
    state.error = '';
    loadLyric(state.current);
    toast('已换到' + PLATFORM_META[target].name);
  } catch (e) {
    toast('换源失败，再试一次或换其他平台');
  } finally {
    renderPlayerStates();
    updateNowPlaying();
  }
}

/* ================================ 渲染 ================================ */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function trackHtml(s, opts) {
  opts = opts || {};
  const active = state.current && songKey(state.current) === songKey(s);
  const fav = isFavorite(s);
  const idxLabel = opts.indexLabel != null ? String(opts.indexLabel) : '';
  let indexPart = '';
  if (opts.showIndex) {
    indexPart = '<div class="track__index">' +
      (active && state.playing ? '<div class="eq"><i class="eq__bar"></i><i class="eq__bar"></i><i class="eq__bar"></i></div>' : esc(idxLabel)) +
      '</div>';
  }
  const coverPart = '<div class="track__art" style="' + (s.cover ? '' : cardStyle(s.name)) + '">' +
    (s.cover ? '<img loading="lazy" src="' + esc(s.cover) + '" onerror="this.remove()">' : esc(initial(s))) + '</div>';
  return '<div class="track ' + (active ? 'track--on' : '') + '" data-key="' + esc(songKey(s)) + '">' +
    indexPart + coverPart +
    '<div class="track__main"><span class="track__name">' + esc(s.name) + '</span>' +
    '<div class="track__meta">' + esc(s.artist) + (s.album ? ' · ' + esc(s.album) : '') + '</div></div>' +
    (s.duration ? '<span class="track__time">' + durationText(s.duration) + '</span>' : '<div class="track__more">›</div>') +
    '</div>';
}

function bindTracks(container, list) {
  container.querySelectorAll('.track').forEach((el) => {
    el.addEventListener('click', () => {
      const song = list.find((s) => songKey(s) === el.dataset.key);
      if (song) playSongFromList(song, list);
    });
  });
}

function renderHome() {
  const rail = document.getElementById('chartRail');
  rail.innerHTML = CHARTS.map((c) =>
    '<div class="chart" data-chart="' + c.id + '" data-chart-name="' + esc(c.name) + '">' +
    '<div class="chart__cover" style="background:linear-gradient(135deg,' + c.from + ' 0%,' + c.to + ' 100%)">' +
    '<span class="chart__glyph">' + c.glyph + '</span>' +
    '<div class="chart__count">♪ ' + c.count + '</div>' +
    '<div class="chart__play"><i class="ic-play"></i></div></div>' +
    '<span class="chart__name">' + c.name + '</span>' +
    '<span class="chart__meta">' + c.desc + '</span></div>'
  ).join('');
  rail.querySelectorAll('.chart').forEach((el) => {
    el.addEventListener('click', () => openChart(el.dataset.chart, el.dataset.chartName));
  });

  const secBox = document.getElementById('homeSections');
  secBox.innerHTML = HOME_SECTIONS.map((sec) =>
    '<div class="section" id="sec-' + sec.key + '">' +
    '<div class="section-head"><div><div class="section-title">' + sec.title + '</div>' +
    '<div class="section-sub">' + sec.subtitle + '</div></div>' +
    '<div class="link-btn" data-playall="' + sec.key + '"><i class="ic-play"></i><span>播放全部</span></div></div>' +
    '<div class="tracklist"><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div></div>' +
    '</div>'
  ).join('');
  secBox.querySelectorAll('[data-playall]').forEach((el) => {
    el.addEventListener('click', () => {
      const list = sectionData[el.dataset.playall];
      if (list && list.length) playSongFromList(list[0], list);
    });
  });
  HOME_SECTIONS.forEach((sec) => loadSection(sec));

  renderCuration(lsGet(CURATION_KEY, null) ? { list: lsGet(CURATION_KEY, null).list, ai: lsGet(CURATION_KEY, null).ai } : { list: fallbackCuration(), ai: false });
}

const sectionData = {};
async function loadSection(sec) {
  const list = await fetchPlaylist(sec.id, 'netease');
  sectionData[sec.key] = list;
  const box = document.getElementById('sec-' + sec.key);
  if (!box) return;
  const tracklist = box.querySelector('.tracklist');
  tracklist.innerHTML = list.slice(0, 8).map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
  bindTracks(tracklist, list);
}

function renderCuration(result) {
  const grid = document.getElementById('playlistGrid');
  grid.innerHTML = result.list.map((p) =>
    '<div class="pl" data-keyword="' + esc(p.keyword) + '">' +
    '<div class="pl__cover" style="' + cardStyle(p.name, p.tone) + '">' +
    '<span class="pl__glyph">' + esc(p.glyph) + '</span>' +
    (p.ai ? '<div class="pl__badge">AI</div>' : '') +
    '<div class="pl__play"><i class="ic-play"></i></div></div>' +
    '<span class="pl__name">' + esc(p.name) + '</span>' +
    '<span class="pl__meta">' + esc(p.meta) + '</span></div>'
  ).join('');
  document.getElementById('curationSub').textContent = result.ai ? 'AI 现编的主题，和榜单不重样' : 'AI 暂时没应答，先用这组备选';
  grid.querySelectorAll('.pl').forEach((el) => {
    el.addEventListener('click', () => playCurated(el.dataset.keyword));
  });
}

document.getElementById('refreshCuration').addEventListener('click', async () => {
  const btn = document.getElementById('refreshCuration');
  btn.textContent = '编排中…';
  const result = await loadCuration(true);
  renderCuration(result);
  btn.textContent = '换一组';
});

/** 精选歌单：按关键词搜一组歌，直接开播 */
async function playCurated(keyword) {
  toast('正在编排「' + keyword + '」…');
  for (const server of ['netease', 'kugou']) {
    try {
      const list = await searchSongs(keyword, server);
      if (list.length) { playSongFromList(list[0], list.slice(0, 20)); return; }
    } catch (e) { /* 下一个音源 */ }
  }
  toast('没搜到合适的歌，换一组试试');
}

async function openChart(id, name) {
  toast('正在加载「' + name + '」…');
  const list = await fetchPlaylist(id, 'netease');
  if (list.length) playSongFromList(list[0], list.slice(0, 50));
}

/* ------------------------------- 播放器渲染 ------------------------------- */

function updateNowPlaying() {
  const s = state.current;
  if (!s) return;
  document.getElementById('miniBar').style.display = 'flex';
  document.getElementById('miniTitle').textContent = s.name;
  document.getElementById('miniArtist').textContent = s.artist;
  const art = document.getElementById('miniArt');
  art.innerHTML = s.cover ? '<img src="' + esc(s.cover) + '" onerror="this.remove()">' : esc(initial(s));
  art.style.cssText = s.cover ? '' : cardStyle(s.name);

  document.getElementById('npBg').style.backgroundImage = s.cover ? 'url(' + esc(s.cover) + ')' : 'none';
  if (!s.cover) document.getElementById('npBg').style.background = cardStyle(s.name).replace('background:', '');
  document.getElementById('npName').textContent = s.name;
  document.getElementById('npArtist').textContent = s.artist;
  const discArt = document.getElementById('discArt');
  discArt.innerHTML = s.cover ? '<img src="' + esc(s.cover) + '" onerror="this.remove()">' : '<span class="disc__initial">' + esc(initial(s)) + '</span>';
  document.getElementById('npHeadTitle').textContent =
    PLATFORM_META[s.source].name + (state.sourceSwitched ? ' · 已换源' : ' · 正在播放');
  document.getElementById('npSourceName').textContent = PLATFORM_META[s.source].name;
  renderHeart();
  renderQueue();
  highlightPlayingRows();
}

function highlightPlayingRows() {
  const key = state.current ? songKey(state.current) : '';
  document.querySelectorAll('.track').forEach((el) => {
    el.classList.toggle('track--on', el.dataset.key === key);
  });
}

function renderHeart() {
  const on = state.current && isFavorite(state.current);
  document.getElementById('npHeart').textContent = on ? '♥' : '♡';
  document.getElementById('npHeart').classList.toggle('is-on', !!on);
  document.getElementById('npFavText').textContent = on ? '已收藏' : '收藏';
}

function renderPlayerStates() {
  const playIc = document.getElementById('npPlayIc');
  if (state.loading) playIc.innerHTML = '<div class="spinner"></div>';
  else if (state.playing) playIc.innerHTML = '<div class="pause-big"></div>';
  else playIc.innerHTML = '<div class="play-full"></div>';
  const lfIc = document.getElementById('lfPlayIc');
  if (state.loading) lfIc.innerHTML = '<div class="spinner"></div>';
  else if (state.playing) lfIc.innerHTML = '<div class="pause-big"></div>';
  else lfIc.innerHTML = '<div class="play-full"></div>';
  const miniIc = document.getElementById('miniPlayIc');
  miniIc.className = state.playing ? 'ic-pause' : 'ic-play';
  document.getElementById('disc').classList.toggle('is-spin', state.playing);
  document.getElementById('npModeLabel').textContent = { order: '列表循环', single: '单曲循环', random: '随机播放' }[state.mode];
  document.getElementById('miniCount').style.display = state.queue.length ? 'block' : 'none';
  document.getElementById('miniCount').textContent = state.queue.length;
  document.getElementById('npQueueCount').textContent = '队列 ' + state.queue.length;
}

function renderQueue() {
  document.getElementById('qCount').textContent = state.queue.length + ' 首';
  const box = document.getElementById('queueList');
  if (!state.queue.length) {
    box.innerHTML = '<div class="queue-empty">队列是空的，去首页挑一首吧。</div>';
    return;
  }
  box.innerHTML = state.queue.map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
  bindTracks(box, state.queue);
}

/* ================================ 页面切换 ================================ */

function showPage(id) {
  document.querySelectorAll('.page-root').forEach((p) => { p.style.display = p.id === id ? 'block' : 'none'; p.scrollTop = 0; });
  document.querySelectorAll('.tabbar__item').forEach((t) => {
    t.classList.toggle('is-active', t.dataset.tab === id);
  });
  if (id === 'page-favorites') renderFavorites();
  if (id === 'page-history') renderHistory();
  if (id === 'page-me') renderStats();
}

document.querySelectorAll('[data-goto]').forEach((el) => {
  el.addEventListener('click', () => showPage(el.dataset.goto));
});
document.querySelectorAll('[data-back]').forEach((el) => {
  el.addEventListener('click', () => showPage('page-me'));
});
document.querySelectorAll('[data-menu]').forEach((el) => {
  el.addEventListener('click', () => openDrawer());
});

function openDrawer() {
  document.getElementById('drawer').style.display = 'flex';
  document.getElementById('drawerMask').style.display = 'block';
}
function closeDrawer() {
  document.getElementById('drawer').style.display = 'none';
  document.getElementById('drawerMask').style.display = 'none';
}
document.getElementById('drawerClose').addEventListener('click', closeDrawer);
document.getElementById('drawerMask').addEventListener('click', closeDrawer);

/* ------------------------------- 我的页 ------------------------------- */

function renderStats() {
  document.getElementById('statFav').textContent = getFavorites().length;
  document.getElementById('statHis').textContent = lsGet(HIS_KEY, []).length;
  document.getElementById('statSearch').textContent = lsGet(SEARCH_HIS_KEY, []).length;
  document.getElementById('favHint').textContent = getFavorites().length ? getFavorites().length + ' 首 · 本机' : '本地保存';
  document.getElementById('hisHint').textContent = lsGet(HIS_KEY, []).length ? lsGet(HIS_KEY, []).length + ' 条' : '仅本机';
}

document.getElementById('themeToggle').addEventListener('click', () => {
  const s = getSettings();
  s.theme = s.theme === 'light' ? 'dark' : 'light';
  saveSettings(s);
  applyTheme();
});
function applyTheme() {
  const s = getSettings();
  document.body.className = s.theme === 'dark' ? 'theme-dark' : 'theme-light';
  document.getElementById('themeLabel').textContent = s.theme === 'dark' ? '深色' : '浅色';
}
document.getElementById('clearAllRow').addEventListener('click', () => {
  if (confirm('清空收藏、播放历史、搜索历史和播放队列？（仅本机数据，无法恢复）')) {
    lsSet(FAV_KEY, []); lsSet(HIS_KEY, []); lsSet(SEARCH_HIS_KEY, []); lsSet(QUEUE_KEY, []);
    state.queue = []; state.index = -1; state.current = null;
    audio.pause(); audio.removeAttribute('src');
    document.getElementById('miniBar').style.display = 'none';
    renderStats(); renderFavorites(); renderHistory(); renderQueue(); renderPlayerStates();
    toast('已清空全部本地数据');
  }
});

/* ------------------------------- 收藏 / 历史页 ------------------------------- */

function renderFavorites() {
  const list = getFavorites();
  document.getElementById('favCount').textContent = '共 ' + list.length + ' 首 · 保存在本机';
  document.getElementById('favEmpty').style.display = list.length ? 'none' : 'flex';
  const box = document.getElementById('favList');
  box.innerHTML = list.map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
  bindTracks(box, list);
  renderStats();
}
document.getElementById('clearFavs').addEventListener('click', () => {
  if (getFavorites().length && confirm('清空全部收藏？（保存在本机，清掉无法恢复）')) {
    lsSet(FAV_KEY, []);
    renderFavorites(); renderHeart(); renderStats();
    toast('收藏已清空');
  }
});

function renderHistory() {
  const list = lsGet(HIS_KEY, []);
  document.getElementById('hisCount').textContent = '共 ' + list.length + ' 条 · 仅本机';
  document.getElementById('hisEmpty').style.display = list.length ? 'none' : 'flex';
  const box = document.getElementById('hisList');
  box.innerHTML = list.map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
  bindTracks(box, list);
  renderStats();
}
document.getElementById('clearHis').addEventListener('click', () => {
  lsSet(HIS_KEY, []);
  renderHistory();
  toast('播放历史已清空');
});

/* ------------------------------- 搜索页 ------------------------------- */

const HOT_WORDS = ['周杰伦', '稻香', '起风了', '晴天', 'VAS', '夜曲', '孤勇者', '向云端', '庄子', '久别重逢'];
const AI_EXAMPLES = ['适合跑步的英文歌', '深夜写代码的纯音乐', '下雨天想一个人', '健身房炸场曲目', '通勤路上放松的华语'];
const SOURCES = [
  { key: 'netease', label: '网易云' },
  { key: 'kugou', label: '酷狗' },
];
let searched = false;
let searchResults = [];
let searchPage = 0;

function renderSourceChips() {
  const box = document.getElementById('sourceChips');
  const cur = getSettings().source;
  box.innerHTML = SOURCES.map((s) =>
    '<div class="chip-btn ' + (cur === s.key ? 'chip-btn--on' : '') + '" data-source="' + s.key + '">' + s.label + '</div>'
  ).join('');
  box.querySelectorAll('.chip-btn').forEach((el) => {
    el.addEventListener('click', () => {
      const st = getSettings(); st.source = el.dataset.source; saveSettings(st);
      renderSourceChips();
      if (searched && document.getElementById('searchInput').value.trim()) doSearch(document.getElementById('searchInput').value.trim());
    });
  });
}

function renderSearchIntro() {
  document.getElementById('hotTags').innerHTML = HOT_WORDS.map((w) => '<div class="tag" data-w="' + esc(w) + '">' + esc(w) + '</div>').join('');
  document.querySelectorAll('#hotTags .tag').forEach((el) => {
    el.addEventListener('click', () => runSearch(el.dataset.w));
  });
  document.getElementById('aiExamples').innerHTML = AI_EXAMPLES.map((w) => '<div class="ai__example" data-w="' + esc(w) + '">' + esc(w) + '</div>').join('');
  document.querySelectorAll('#aiExamples .ai__example').forEach((el) => {
    el.addEventListener('click', () => { document.getElementById('aiInput').value = el.dataset.w; aiFindSong(); });
  });
  const words = lsGet(SEARCH_HIS_KEY, []);
  document.getElementById('historyBlock').style.display = words.length ? 'block' : 'none';
  document.getElementById('historyTags').innerHTML = words.map((w) => '<div class="tag" data-w="' + esc(w) + '">' + esc(w) + '</div>').join('');
  document.querySelectorAll('#historyTags .tag').forEach((el) => {
    el.addEventListener('click', () => runSearch(el.dataset.w));
  });
}

document.getElementById('clearSearchHistory').addEventListener('click', () => {
  lsSet(SEARCH_HIS_KEY, []);
  renderSearchIntro(); renderStats();
});

function runSearch(word) {
  document.getElementById('searchInput').value = word;
  doSearch(word);
}

async function doSearch(word) {
  const server = getSettings().source;
  searched = true;
  pushSearchHistory(word);
  document.getElementById('searchIntro').style.display = 'none';
  document.getElementById('searchOut').style.display = 'block';
  document.getElementById('searchClear').style.display = 'block';
  document.getElementById('resultMeta').innerHTML = '<div class="skeleton" style="width:80px;height:12px"></div>';
  document.getElementById('resultList').innerHTML = '<div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div>';
  document.getElementById('loadMore').style.display = 'none';
  try {
    searchPage = 1;
    searchResults = await searchSongs(word, server);
    document.getElementById('resultMeta').textContent = '找到 ' + searchResults.length + ' 首';
    const box = document.getElementById('resultList');
    box.innerHTML = searchResults.map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
    bindTracks(box, searchResults);
    document.getElementById('loadMore').style.display = searchResults.length >= 20 ? 'block' : 'none';
  } catch (e) {
    document.getElementById('resultList').innerHTML =
      '<div class="error-card"><div class="error-card__title">没能拿到结果</div>' +
      '<div class="error-card__text">' + esc(e.message) + '</div>' +
      '<div class="btn btn--solid" id="retrySearch">重试</div></div>';
    document.getElementById('retrySearch').addEventListener('click', () => doSearch(word));
  }
}

document.getElementById('loadMore').addEventListener('click', async () => {
  const server = getSettings().source;
  const word = document.getElementById('searchInput').value.trim();
  document.getElementById('loadMore').textContent = '正在加载…';
  searchPage += 1;
  try {
    const more = await searchSongs(word, server, searchPage);
    const seen = new Set(searchResults.map(songKey));
    const fresh = more.filter((s) => !seen.has(songKey(s)));
    searchResults = searchResults.concat(fresh);
    const box = document.getElementById('resultList');
    box.innerHTML = searchResults.map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
    bindTracks(box, searchResults);
    document.getElementById('resultMeta').textContent = '找到 ' + searchResults.length + ' 首';
    document.getElementById('loadMore').textContent = '加载更多';
    if (!fresh.length) document.getElementById('loadMore').style.display = 'none';
  } catch (e) {
    document.getElementById('loadMore').textContent = '加载更多';
    toast('加载失败');
  }
});

document.getElementById('searchSubmit').addEventListener('click', () => {
  const w = document.getElementById('searchInput').value.trim();
  if (w) doSearch(w);
});
document.getElementById('searchInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    const w = document.getElementById('searchInput').value.trim();
    if (w) doSearch(w);
  }
});
document.getElementById('searchInput').addEventListener('input', (ev) => {
  document.getElementById('searchClear').style.display = ev.target.value ? 'block' : 'none';
});
document.getElementById('searchClear').addEventListener('click', () => {
  document.getElementById('searchInput').value = '';
  document.getElementById('searchClear').style.display = 'none';
  searched = false;
  document.getElementById('searchIntro').style.display = 'block';
  document.getElementById('searchOut').style.display = 'none';
  renderSearchIntro();
});

/* AI 找歌：一句话 → 关键词 → 搜索 */
async function aiFindSong() {
  const desc = document.getElementById('aiInput').value.trim();
  if (!desc) { toast('先描述一下你想听什么'); return; }
  const go = document.getElementById('aiGo');
  go.classList.add('ai__go--busy');
  go.textContent = '思考中';
  document.getElementById('aiTitle').textContent = '正在理解你的描述…';
  try {
    const text = await aiChat(
      '把用户对音乐场景/心情/风格的描述改写成 1~3 个歌曲搜索关键词，用空格分隔，不要歌手名，不要解释，直接输出关键词。',
      desc,
    );
    const keywords = text.replace(/[。.,，!？?]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3);
    for (const kw of keywords) {
      try {
        const list = await searchSongs(kw, getSettings().source);
        if (list.length) {
          searched = true;
          document.getElementById('searchIntro').style.display = 'none';
          document.getElementById('searchOut').style.display = 'block';
          document.getElementById('resultMeta').innerHTML =
            '<b>AI</b> ' + esc(keywords.join('、'));
          const box = document.getElementById('resultList');
          box.innerHTML = list.slice(0, 20).map((s, i) => trackHtml(s, { showIndex: true, indexLabel: i + 1 })).join('');
          bindTracks(box, list);
          toast('AI 用关键词「' + kw + '」找到了歌');
          return;
        }
      } catch (e) { /* 试下一个关键词 */ }
    }
    toast('AI 没找到合适的歌，换个说法试试');
  } catch (e) {
    toast('AI 暂时没应答，直接搜关键词也可以');
  } finally {
    go.classList.remove('ai__go--busy');
    go.textContent = '帮我找';
    document.getElementById('aiTitle').textContent = '说不清想听什么？';
  }
}
document.getElementById('aiGo').addEventListener('click', aiFindSong);
document.getElementById('aiInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') aiFindSong(); });

/* ------------------------------- 播放页交互 ------------------------------- */

document.getElementById('miniBar').addEventListener('click', (ev) => {
  if (ev.target.closest('.mini__play') || ev.target.closest('.mini__queue')) return;
  openPlayer();
});
document.getElementById('miniPlay').addEventListener('click', () => togglePlay());
document.getElementById('miniQueue').addEventListener('click', () => { renderQueue(); openQueueSheet(); });

function openPlayer() {
  document.getElementById('playerPage').classList.add('visible');
}
document.getElementById('npBack').addEventListener('click', () => {
  document.getElementById('playerPage').classList.remove('visible');
});
function togglePlay() {
  if (!state.current) { toast('还没有播放，去首页挑一首'); return; }
  if (state.loading) return;
  if (audio.paused) { audio.play().catch(() => {}); }
  else audio.pause();
}
document.getElementById('npPlay').addEventListener('click', togglePlay);
document.getElementById('npPrev').addEventListener('click', prevSong);
document.getElementById('npNext').addEventListener('click', () => nextSong(false));
document.getElementById('npMode').addEventListener('click', cycleMode);
document.getElementById('npSeek').addEventListener('input', (ev) => {
  if (audio.duration) audio.currentTime = (ev.target.value / 1000) * audio.duration;
});
document.getElementById('npFav').addEventListener('click', doToggleFav);
document.getElementById('npFavChip').addEventListener('click', doToggleFav);
function doToggleFav() {
  if (!state.current) return;
  const on = toggleFavorite(state.current);
  renderHeart();
  toast(on ? '已收藏（保存在本机）' : '已取消收藏');
}

document.getElementById('disc').addEventListener('click', () => openLyricFull());
document.getElementById('npLyric').addEventListener('click', () => openLyricFull());
function openLyricFull() {
  renderFullLyric();
  document.getElementById('lyricFull').classList.add('visible');
}
document.getElementById('lyricClose').addEventListener('click', () => {
  document.getElementById('lyricFull').classList.remove('visible');
});
document.getElementById('lfPlay').addEventListener('click', togglePlay);

document.getElementById('npQueue').addEventListener('click', () => { renderQueue(); openQueueSheet(); });
document.getElementById('npSource').addEventListener('click', () => { renderSourceSheet(); openSourceSheet(); });

function openQueueSheet() { document.getElementById('queueSheet').style.display = 'flex'; document.getElementById('queueMask').style.display = 'block'; }
function openSourceSheet() { document.getElementById('sourceSheet').style.display = 'flex'; document.getElementById('sourceMask').style.display = 'block'; }
function closeSheets() {
  ['queueSheet', 'queueMask', 'sourceSheet', 'sourceMask'].forEach((id) => { document.getElementById(id).style.display = 'none'; });
}
document.getElementById('queueMask').addEventListener('click', closeSheets);
document.getElementById('sourceMask').addEventListener('click', closeSheets);

/* ================================ 启动 ================================ */

/** 安卓返回键：先关浮层，没有浮层才退出应用 */
window.__handleBack = function () {
  const vis = (id) => {
    const el = document.getElementById(id);
    if (!el) return false;
    if (el.classList.contains('visible')) { el.classList.remove('visible'); return true; }
    if (el.style.display && el.style.display !== 'none') { el.style.display = 'none'; return true; }
    return false;
  };
  if (vis('lyricFull')) return true;
  if (vis('queueSheet') || vis('queueMask') || vis('sourceSheet') || vis('sourceMask')) { closeSheets(); return true; }
  if (vis('drawerMask')) { closeDrawer(); return true; }
  if (vis('drawer')) { closeDrawer(); return true; }
  if (document.getElementById('playerPage').classList.contains('visible')) {
    document.getElementById('playerPage').classList.remove('visible');
    return true;
  }
  return false;
};

applyTheme();
renderSourceChips();
renderSearchIntro();
renderHome();
renderStats();
renderPlayerStates();
if (state.queue.length && !state.current) {
  document.getElementById('miniBar').style.display = 'flex';
}
if (getSettings().theme === 'dark') document.body.className = 'theme-dark';
