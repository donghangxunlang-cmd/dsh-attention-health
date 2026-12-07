/**
 * 原文留底（可选，默认关闭）
 *
 * 交接文档是规则折叠出来的摘要，会丢细节。开启后，在生成交接的同时把整段会话导出成
 * 一份可读的 Markdown 原文（用户原话、回复全文、工具调用和截断后的结果；不含思考过程），
 * 交接内容标题下插一段回查指引，新会话遇到摘要里没写清的地方可以去 grep 原文。
 *
 * 配置（环境变量）：
 *   DSH_ATTENTION_HEALTH_TRANSCRIPT=1        开启（默认不导出：原文含完整对话，属于额外的本地留存）
 *   DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR=<目录> 存放目录，默认 <DSH_HOME>/attention-health/transcripts/
 *
 * 失败绝不影响交接：exportTranscript 内部吞掉所有异常，返回 null。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOOL_ARGS_MAX = 400;
const TOOL_RESULT_MAX = 800;
// 派给子代理 / 其他助手的任务单和结果是结论本身，基本全留
const AGENT_RESULT_MAX = 12000;
const AGENT_TOOL = /claude|agent|task|delegate/i;

const pad = (n) => String(n).padStart(2, '0');
const stamp = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const cut = (s, n) => (s.length > n ? s.slice(0, n) + `…（共 ${s.length} 字，已截断）` : s);

/** content 可能是字符串，也可能是 [{type:'text'|'reasoning'|…, text}] */
function textOf(content, { reasoning = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'reasoning') { if (reasoning) out.push(p.text ?? ''); continue; }
    if (typeof p.text === 'string') out.push(p.text);
    else if (p.type === 'image' || p.type === 'image_url') out.push('[图片]');
    else if (p.type === 'file') out.push(`[文件 ${p.name ?? p.filename ?? ''}]`);
  }
  return out.join('\n');
}

function toolArgs(name, raw) {
  let a = raw;
  if (typeof raw === 'string') { try { a = JSON.parse(raw); } catch { return cut(raw, TOOL_ARGS_MAX); } }
  if (!a || typeof a !== 'object') return '';
  // 常见工具挑最有信息量的字段
  const pick = a.command ?? a.file_path ?? a.path ?? a.pattern ?? a.query ?? a.url;
  const desc = a.description ? `（${a.description}）` : '';
  if (pick !== undefined) return cut(String(pick), TOOL_ARGS_MAX) + desc;
  return cut(JSON.stringify(a), TOOL_ARGS_MAX);
}

/** 把事件流渲染成 Markdown 原文 */
export function renderTranscript(events, header = {}, sessionId = '') {
  const lines = [];
  const first = events.find((e) => e && e.time)?.time ?? header.createdAt ?? Date.now();
  const last = [...events].reverse().find((e) => e && e.time)?.time ?? Date.now();
  lines.push(`# 会话原文 ${sessionId}`);
  lines.push('');
  lines.push(`> 目录：${header.cwd ?? '（未知）'}　时间：${stamp(first)} — ${stamp(last)}`);
  lines.push('> 由 attention-health 交接时导出：用户原话和回复是全文；工具参数和结果截断；不含思考过程。');
  lines.push('> 找东西用 grep（例：`grep -n "关键词" 本文件`），不要整份读进上下文。');
  lines.push('');
  let turn = 0;
  const pendingCalls = new Map();
  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    const d = e.data ?? {};
    switch (e.type) {
      case 'turn/start':
        turn = d.turn ?? turn + 1;
        lines.push(`## 第 ${turn} 轮`, '');
        break;
      case 'user/message': {
        // 只要真人输入：runtime-context / time-context / skill-catalog 等是系统自动塞的
        const kind = d.source?.kind;
        if (kind && kind !== 'user') break;
        const t = textOf(d.content ?? d.message?.content).trim();
        if (t) lines.push(`### 🧑 用户 ${stamp(e.time)}`, '', t, '');
        break;
      }
      case 'assistant/message': {
        const t = textOf(d.message?.content ?? d.content).trim();
        if (t) lines.push(`### 🤖 回复 ${stamp(e.time)}`, '', t, '');
        break;
      }
      case 'tool/call': {
        const line = `- 🔧 \`${d.name ?? '?'}\` ${AGENT_TOOL.test(d.name ?? '') ? cut(typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? ''), AGENT_RESULT_MAX) : toolArgs(d.name, d.arguments)}`;
        lines.push(line);
        if (d.callId) pendingCalls.set(d.callId, d.name ?? '');
        break;
      }
      case 'tool/result': {
        const m = d.message ?? {};
        const t = textOf(m.content ?? d.content).trim();
        const err = m.isError || d.isError ? '❌ ' : '';
        const name = pendingCalls.get(m.toolCallId ?? d.callId) ?? '';
        const max = AGENT_TOOL.test(name) ? AGENT_RESULT_MAX : TOOL_RESULT_MAX;
        if (t) lines.push(`  - ${err}结果：${cut(t, max).replace(/\n/g, '\n    ')}`);
        break;
      }
      case 'turn/end':
        lines.push('');
        break;
      default:
        break;
    }
  }
  return lines.join('\n') + '\n';
}

/** 是否开启导出 */
export function transcriptEnabled(env = process.env) {
  return env.DSH_ATTENTION_HEALTH_TRANSCRIPT === '1';
}

/** 原文放哪：DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR，默认 <DSH_HOME>/attention-health/transcripts/ */
function targetDir(env = process.env) {
  if (env.DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR) return path.resolve(env.DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR);
  return path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'attention-health', 'transcripts');
}

/**
 * 导出原文。同一会话多次交接会覆盖同一个文件（文件名按会话开始日期 + 会话 id 前 8 位）。
 * @returns {{ file: string, chars: number } | null}  未开启或失败时返回 null（失败绝不影响交接）
 */
export function exportTranscript({ events, header = {}, sessionId = '', env = process.env }) {
  try {
    if (!transcriptEnabled(env)) return null;
    if (!Array.isArray(events) || events.length === 0) return null;
    const dir = targetDir(env);
    fs.mkdirSync(dir, { recursive: true });
    const first = events.find((e) => e && e.time)?.time ?? header.createdAt ?? Date.now();
    const d = new Date(first);
    const short = String(sessionId).replace(/^session-/, '').slice(0, 8);
    const name = `dsh-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${short}.md`;
    const file = path.join(dir, name);
    const text = renderTranscript(events, header, sessionId);
    fs.writeFileSync(file, text);
    return { file, chars: text.length };
  } catch (error) {
    console.error('[attention-health] transcript export failed:', error?.message ?? error);
    return null;
  }
}

/** 放在交接文档标题下面的一段说明 */
export function transcriptNote(info) {
  if (!info) return '';
  const where = `\`${info.file}\``;
  const lines = [
    `> 📜 **原文留底**：这段会话的完整原文已存到 ${where}，同一文件夹里也有更早的原文。`,
    '> 本交接是规则折叠出来的摘要，**会漏细节**。遇到摘要里没写清的事——用户原话、具体要求、试过不行的办法、文件改到哪一步——**先用 grep 搜原文**，别猜，也别从头问用户；只取相关几段，不要整份读进来。',
  ];
  return lines.join('\n') + '\n';
}
