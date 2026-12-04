#!/usr/bin/env node
// Capability entrypoint for push.notify. Contract: node entrypoint.mjs INPUT.json OUTPUT.json
// INPUT: {"topic":"...","message":"...","title"?:"...","priority"?:"1-5","tags"?:"a,b"}
// OUTPUT: {"ok":true,"topic":"...","http_status":200,"message_id":"...","error":""}
//
// One HTTP POST to ntfy's publish API, nothing else: no retries, no queue, no state. The topic and the message are
// the caller's; this program invents neither. NEXUS_NTFY_BASE exists so tests can point it at a loopback stub and
// never publish anything to a real server.
import fs from 'node:fs';

const BASE = (process.env.NEXUS_NTFY_BASE || 'https://ntfy.sh').replace(/\/+$/, '');
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/; // ntfy's own topic rule
const MAX_MESSAGE = 4096;
const MAX_TITLE = 250;

const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: entrypoint.mjs INPUT.json OUTPUT.json'); process.exit(2); }

const fail = (code, message) => { console.error(`${code}: ${message}`); process.exit(3); };

let input;
try { input = JSON.parse(fs.readFileSync(inp, 'utf8')); } catch (e) { fail('BAD_INPUT', `input is not readable JSON: ${e.message}`); }

if (typeof input.topic !== 'string' || !TOPIC.test(input.topic)) fail('BAD_TOPIC', 'topic must match [A-Za-z0-9_-]{1,64}');
if (typeof input.message !== 'string' || input.message.length === 0) fail('BAD_MESSAGE', 'message must be a non-empty string');
if (input.message.length > MAX_MESSAGE) fail('MESSAGE_TOO_LONG', `message is ${input.message.length} chars, limit ${MAX_MESSAGE}`);
if (input.title != null && (typeof input.title !== 'string' || input.title.length > MAX_TITLE)) fail('BAD_TITLE', `title must be a string up to ${MAX_TITLE} chars`);
if (input.priority != null && !/^[1-5]$/.test(String(input.priority))) fail('BAD_PRIORITY', 'priority must be 1-5');
if (input.tags != null && (typeof input.tags !== 'string' || !/^[A-Za-z0-9_,-]{1,100}$/.test(input.tags))) fail('BAD_TAGS', 'tags must be comma-separated [A-Za-z0-9_-]');

const headers = { 'content-type': 'text/plain; charset=utf-8' };
if (input.title != null) headers['X-Title'] = input.title;
if (input.priority != null) headers['X-Priority'] = String(input.priority);
if (input.tags != null) headers['X-Tags'] = input.tags;

let res;
try {
  res = await fetch(`${BASE}/${input.topic}`, { method: 'POST', headers, body: input.message, signal: AbortSignal.timeout(15000) });
} catch (e) {
  fail('PUBLISH_FAILED', `POST ${BASE}/<topic> did not complete: ${e.message}`);
}

const text = await res.text();
let body = null;
try { body = text ? JSON.parse(text) : null; } catch { body = null; }

const out = {
  ok: res.ok,
  topic: input.topic,
  http_status: res.status,
  // the core's schema subset has one type per field, so "absent" is an empty string, not null
  message_id: typeof body?.id === 'string' ? body.id : '',
  error: res.ok ? '' : String(body?.error ?? text.slice(0, 200) ?? `HTTP ${res.status}`).slice(0, 400),
};
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
// A refused publish is a failure, not a result: nobody should read "sent" out of a 4xx.
process.exit(res.ok ? 0 : 1);
