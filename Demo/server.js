// 本地服务：提供网页 + 代理大模型点评接口（API key 只放在服务端环境变量里，不进浏览器）
// 运行：node server.js        然后浏览器打开 http://localhost:8080
// 接 Claude：      ANTHROPIC_API_KEY=... [ANTHROPIC_MODEL=claude-sonnet-5-5] node server.js
// 接国内模型（OpenAI 兼容接口，如 DeepSeek、通义千问）：
//   LLM_BASE_URL=https://api.deepseek.com/v1 LLM_API_KEY=... LLM_MODEL=deepseek-chat node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8080;
const ROOT = __dirname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json' };

const SYSTEM = `你是一名多旋翼无人机培训教员，正在给学员的模拟飞行考核做点评。
要求：
- 用中文，口吻像现场教员，直接、具体，不客套。
- 先一句话说总体情况（分数、和上次比的变化）。
- 再指出最多 2 个最需要改的问题，每个问题说清：数据表现是什么、可能是什么操作习惯造成的、下次具体怎么练。
- 最后给一个下一次练习的明确目标（例如“高度标准差压到 0.2 米以内”）。
- 只依据给出的数据，不要编造数据里没有的情况。总长度 200 字以内。`;

async function callLLM(payload) {
  const user = '考核数据（JSON）：\n' + JSON.stringify(payload, null, 2);
  if (process.env.ANTHROPIC_API_KEY) {
    const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 800, system: SYSTEM, messages: [{ role: 'user', content: user }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
    return { model, text: j.content.filter(c => c.type === 'text').map(c => c.text).join('\n') };
  }
  if (process.env.LLM_BASE_URL && process.env.LLM_API_KEY) {
    const model = process.env.LLM_MODEL || 'deepseek-chat';
    const r = await fetch(process.env.LLM_BASE_URL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.LLM_API_KEY },
      body: JSON.stringify({ model, max_tokens: 800, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
    return { model, text: j.choices[0].message.content };
  }
  throw new Error('服务端没有配置大模型 API key');
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json; charset=utf-8') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
  if (req.method === 'POST' && req.url === '/api/feedback') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        send(200, JSON.stringify(await callLLM(payload)));
      } catch (e) {
        send(502, JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (req.method !== 'GET') return send(405, '{}');
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  const file = path.normalize(path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath));
  if (!file.startsWith(ROOT + path.sep) || path.basename(file) === 'server.js') return send(403, 'forbidden', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(404, 'not found', 'text/plain');
    send(200, data, TYPES[path.extname(file)] || 'application/octet-stream');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  const mode = process.env.ANTHROPIC_API_KEY ? 'Claude' : (process.env.LLM_BASE_URL ? 'OpenAI 兼容接口' : '未配置（使用本地规则点评）');
  console.log(`模拟飞行 Demo：http://localhost:${PORT}    大模型：${mode}`);
});
