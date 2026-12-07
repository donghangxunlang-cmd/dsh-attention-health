/**
 * attention-health「原文留底」测试（lib/transcript.js）。
 *
 * 覆盖：
 *   1. 默认关闭：不设 DSH_ATTENTION_HEALTH_TRANSCRIPT 时不写任何文件，交接内容不变
 *   2. 开启后：写到指定目录，只留真人输入（跳过系统注入的 user/message），回复全文，不含思考过程
 *   3. 截断：普通工具结果截断，派给子代理的结果基本全留
 *   4. 边界：空事件 / 脏事件不崩，写失败返回 null
 *
 * 运行：node test/transcript-test.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { exportTranscript, transcriptNote, transcriptEnabled, renderTranscript } from '../lib/transcript.js';

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${label}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-transcript-'));
const t0 = Date.parse('2026-11-13T10:00:00+08:00');
const events = [
  { type: 'turn/start', time: t0, data: { turn: 1 } },
  { type: 'user/message', time: t0, data: { source: { kind: 'runtime-context' }, content: '系统注入，不应出现' } },
  { type: 'user/message', time: t0 + 1000, data: { source: { kind: 'user' }, content: '帮我把第 3 条改成 30 日' } },
  { type: 'assistant/message', time: t0 + 2000, data: { message: { content: [{ type: 'reasoning', text: 'REASONING-MARKER-不应出现' }, { type: 'text', text: '好的，已改为 30 日。' }] } } },
  { type: 'tool/call', time: t0 + 3000, data: { name: 'read_file', callId: 'c1', arguments: JSON.stringify({ path: '/p/a.md' }) } },
  { type: 'tool/result', time: t0 + 4000, data: { message: { toolCallId: 'c1', content: 'x'.repeat(5000) } } },
  { type: 'tool/call', time: t0 + 5000, data: { name: 'run_subagent', callId: 'c2', arguments: { task: '复核' } } },
  { type: 'tool/result', time: t0 + 6000, data: { message: { toolCallId: 'c2', content: 'y'.repeat(5000) } } },
  null,
  { type: 'turn/end', time: t0 + 7000, data: {} },
];
const header = { cwd: '/p' };

console.log('\n1. 默认关闭');
check('未设环境变量 → transcriptEnabled 为 false', transcriptEnabled({}) === false);
check('未开启 → exportTranscript 返回 null', exportTranscript({ events, header, sessionId: 'demo0001xyz', env: { DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR: tmp } }) === null);
check('未开启 → 不写文件', fs.readdirSync(tmp).length === 0);
check('未开启 → transcriptNote 为空串（交接内容不变）', transcriptNote(null) === '');

console.log('\n2. 开启后');
const env = { DSH_ATTENTION_HEALTH_TRANSCRIPT: '1', DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR: tmp };
const info = exportTranscript({ events, header, sessionId: 'demo0001xyz', env });
check('返回文件路径', info && typeof info.file === 'string');
check('写在指定目录', info && path.dirname(info.file) === path.resolve(tmp));
check('文件名含会话 id 前 8 位', info && /-demo0001\.md$/.test(info.file), info?.file);
const text = info ? fs.readFileSync(info.file, 'utf8') : '';
check('含真人输入', text.includes('帮我把第 3 条改成 30 日'));
check('不含系统注入的 user/message', !text.includes('系统注入'));
check('含回复全文', text.includes('好的，已改为 30 日。'));
check('不含思考过程', !text.includes('REASONING-MARKER'));
const note = transcriptNote(info);
check('回查指引里写了文件路径', note.includes(info?.file ?? '\0'));

console.log('\n3. 截断');
check('普通工具结果截断', !text.includes('x'.repeat(1000)) && text.includes('已截断'));
check('子代理结果基本全留', text.includes('y'.repeat(5000)));

console.log('\n4. 边界');
check('空事件 → null', exportTranscript({ events: [], header, env }) === null);
check('非数组 → null', exportTranscript({ events: null, header, env }) === null);
let threw = false;
try { renderTranscript([null, 1, 'x', { type: 'tool/result' }], {}, 's'); } catch { threw = true; }
check('脏事件不崩', !threw);
const blocker = path.join(tmp, 'not-a-dir');
fs.writeFileSync(blocker, '');
const origError = console.error;
console.error = () => {};
const bad = exportTranscript({ events, header, env: { ...env, DSH_ATTENTION_HEALTH_TRANSCRIPT_DIR: path.join(blocker, 'sub') } });
console.error = origError;
check('目录写不进 → 返回 null，不抛异常', bad === null);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n════════ 结果：${pass} 通过 / ${fail} 失败 ════════`);
process.exit(fail === 0 ? 0 : 1);
