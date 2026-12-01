// An OpenAI chat-completions stub that runs on a target, bound to the target's own loopback, so only an engine on that
// machine reaches it. Usage: node target-model-stub.cjs <port> <folder>. Each request reads <folder>/mode.json (absent: {}):
// firstByteDelayMs holds the response's headers that long; slowParts streams that many parts, one per intervalMs; requireKey
// answers 401 to any other Authorization. It appends one JSON line per request and per abort to <folder>/requests.log.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const [port, folder] = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(path.join(folder, 'requests.log'), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const mode = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, 'mode.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
};

const chunk = (id, delta, finishReason) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'host-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

function lastUserText(messages) {
  const user = [...(messages || [])].reverse().find((message) => message.role === 'user');
  if (!user || !user.content) return '';
  return typeof user.content === 'string' ? user.content : user.content.map((part) => part.text || '').join('');
}

http.createServer((req, res) => {
  const parts = [];
  req.on('data', (part) => parts.push(part));
  req.on('end', async () => {
    const current = mode();
    let body;
    try {
      body = parts.length > 0 ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
    } catch (err) {
      log({ event: 'request', method: req.method, url: req.url, badBody: err.message });
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"the body is not JSON"}}');
      return;
    }
    const prompt = lastUserText(body.messages);
    log({ event: 'request', method: req.method, url: req.url, authorization: req.headers.authorization || null, prompt });
    if (current.requireKey && req.headers.authorization !== `Bearer ${current.requireKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"bad key"}}');
      return;
    }
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'host-model', object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions') || !body.stream) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"stub serves streamed completions only"}}');
      return;
    }
    let ended = false;
    res.on('close', () => {
      if (!ended) log({ event: 'aborted', prompt });
    });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // a sub-call (a title) offers only its output tool and is answered at once
    const subCall = (body.tools || []).length === 1;
    if (!subCall && current.firstByteDelayMs) await sleep(current.firstByteDelayMs);
    if (res.destroyed) return;
    const id = `chatcmpl-target-${Date.now()}`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(chunk(id, { role: 'assistant', content: '' }, null));
    if (!subCall && current.slowParts) {
      for (let index = 1; index <= current.slowParts && !res.destroyed; index++) {
        res.write(chunk(id, { content: `Part ${index}. ` }, null));
        await sleep(current.intervalMs || 1000);
      }
    } else {
      res.write(chunk(id, { content: subCall ? 'Title' : `Echo: ${prompt}` }, null));
    }
    if (res.destroyed) return;
    res.write(chunk(id, {}, 'stop'));
    ended = true;
    res.end('data: [DONE]\n\n');
    log({ event: 'done', prompt });
  });
}).listen(Number(port), '127.0.0.1');
