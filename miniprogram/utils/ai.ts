import { AI_CONFIG } from '../config/env';
import { isPlatformKey } from './platforms';
import { isRecord, request } from './request';
import { getSettings, readAiCache, writeAiCache } from './storage';
import type { AiIntent } from './types';

/**
 * 免费模型 glm-4-flash 的系统提示词。
 *
 * 只做「一句话 -> 搜索参数」的转换，输出严格 JSON，方便前端校验。
 *
 * 0.9.0 补全：以前只让模型吐一个 keyword，于是「适合跑步的英文歌」这种
 * 说不清的需求会被压成一个词，搜出来全是无关结果。现在让模型同时给出
 * 多个候选关键词（keywords），前端挨个搜、合并去重，AI 找歌才真的「找得到」。
 */
const SYSTEM_PROMPT = [
  '你是「Meting Player」的音乐搜索助手，负责把用户的一句话转换成一次音乐搜索请求。',
  '可选音源：netease（网易云音乐）、tencent（QQ音乐）、kugou（酷狗音乐）、kuwo（酷我音乐）、migu（咪咕音乐）。',
  '规则：',
  '1. keyword 只保留最适合直接检索的关键词（歌手、歌曲、风格、场景），去掉“帮我找”“播放”“来点”等指令词；',
  '2. keywords 给 2~4 个由具体到宽泛的候选关键词，第一个必须等于 keyword；',
  '   例如“适合跑步的英文歌”→["跑步 英文歌","运动 英文","英文 燃"]；',
  '   “想听点安静的钢琴”→["安静 钢琴","钢琴 纯音乐","轻音乐"]；',
  '   “周杰伦的情歌”→["周杰伦 情歌","周杰伦"]；',
  '3. 用户明确说了歌手名时，keywords 里必须有一个只含歌手名的候选；',
  '4. 无法判断音源时返回 netease；',
  '5. reason 用不超过 20 个汉字说明理解结果；',
  '6. 只输出 JSON，不要 markdown 代码块，不要任何多余文字。',
  '输出格式：{"keyword":"跑步 英文歌","keywords":["跑步 英文歌","运动 英文","英文 燃"],"source":"netease","reason":"按场景与语种检索"}',
].join('\n');

/** 设置页展示用的一句话描述 */
export function describeAiRuntime(): string {
  return `${AI_CONFIG.model}（免费）`;
}

function extractContent(payload: unknown): string {
  if (!isRecord(payload)) throw new Error('AI 返回格式异常');
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('AI 没有返回内容');
  }
  const first: unknown = choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new Error('AI 返回内容无法解析');
  }
  const content = first.message.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('AI 返回内容为空');
  }
  return content;
}

/** 去掉 ```json 包裹与前后闲杂文字 */
export function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced && fenced[1] ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

/**
 * 发一次对话请求，返回模型输出的文本。
 *
 * 除了「一句话找歌」，首页的精选歌单编排（`utils/curation.ts`）也走这里，
 * 所以把 system 提示词开放成参数，temperature 也交给调用方定：
 * 找歌要稳定（0.1），编歌单要有点灵气（0.8）。
 */
export async function chatText(
  system: string,
  input: string,
  temperature = 0.1,
): Promise<string> {
  const payload = await request<unknown>({
    url: AI_CONFIG.endpoint,
    method: 'POST',
    header: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${AI_CONFIG.apiKey}`,
    },
    data: {
      model: AI_CONFIG.model,
      temperature,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: input },
      ],
    },
    timeout: AI_CONFIG.timeout,
  });
  return extractContent(payload);
}

/** 发一次对话请求，返回模型输出的文本 */
async function chat(input: string): Promise<string> {
  return chatText(SYSTEM_PROMPT, input, 0.1);
}

/** 关键词清洗：去掉多余空白、限制长度、去重 */
function cleanKeywords(list: readonly string[], primary: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const text = value.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  push(primary);
  list.forEach(push);
  return out.slice(0, 4);
}

/**
 * 把自然语言转成搜索参数。
 * 使用内置免费模型 glm-4-flash。
 * 结果缓存 24 小时，重复查询不再消耗调用次数。
 */
export async function parseSearchIntent(text: string): Promise<AiIntent> {
  const input = text.trim();
  if (!input) throw new Error('请先输入想听的内容');

  const cached = readAiCache(input);
  if (cached && isPlatformKey(cached.intent.source)) {
    const keyword = cached.intent.keyword;
    return {
      keyword,
      keywords: cleanKeywords(cached.intent.keywords ?? [], keyword),
      source: cached.intent.source,
      reason: cached.intent.reason,
    };
  }

  const settings = getSettings();
  if (!settings.aiEnabled) throw new Error('AI 搜索未开启，请到设置中打开');

  const content = await chat(input);
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(content)) as unknown;
  } catch (error) {
    console.warn('[ai] parse json failed', content);
    throw new Error('AI 返回的不是有效 JSON，请重试');
  }
  if (!isRecord(parsed)) throw new Error('AI 返回结构异常');

  const keyword = typeof parsed.keyword === 'string' ? parsed.keyword.trim() : '';
  if (!keyword) throw new Error('AI 没有理解出关键词，换个说法试试');

  const rawList = Array.isArray(parsed.keywords)
    ? parsed.keywords.filter((item): item is string => typeof item === 'string')
    : [];
  const keywords = cleanKeywords(rawList, keyword);

  const source = isPlatformKey(parsed.source) ? parsed.source : 'netease';
  const reason = typeof parsed.reason === 'string' ? parsed.reason : '';

  writeAiCache(input, {
    intent: { keyword, keywords, source, reason },
    at: Date.now(),
  });

  return { keyword, keywords, source, reason };
}
