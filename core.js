/**
 * Monk Cloud - the key-hiding brain behind the Monk Android app.
 *
 * Zero dependencies on purpose: Render runs it with `node server.js`, no build step,
 * no npm install to break. Every provider key lives here in environment variables,
 * never in the APK, so anyone can install Monk and use it immediately.
 */
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const GROQ = process.env.GROQ_API_KEY || '';
const MISTRAL = process.env.MISTRAL_API_KEY || '';
const ELEVEN = process.env.ELEVENLABS_API_KEY || '';
const SERPER = process.env.SERPER_API_KEY || '';
const EXA = process.env.EXA_API_KEY || '';
const MEM0 = process.env.MEM0_API_KEY || '';
const COINGECKO = process.env.COINGECKO_API_KEY || '';
const PAYSTACK = process.env.PAYSTACK_SECRET_KEY || '';
const RESEND = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || 'Monk <onboarding@resend.dev>';
const MAIL_HOST = process.env.MAIL_HOST || 'smtp.resend.com';
const MAIL_PORT = Number(process.env.MAIL_PORT || 465);
const MAIL_USER = process.env.MAIL_USER || 'resend';
const MAIL_PASS = process.env.MAIL_PASS || RESEND;
const STRIPE = process.env.STRIPE_SECRET_KEY || '';

// Fastest-first model order. gpt-oss-20b is the speed king on Groq.
const FAST_MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'];
const SMART_MODELS = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'];

const started = Date.now();

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 12e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); } });
  });
}

async function post(url, body, headers, timeout) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout || 60000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) {}
    return { ok: r.ok, status: r.status, text: text, json: j };
  } catch (e) {
    return { ok: false, status: 0, text: String(e), json: null };
  } finally {
    clearTimeout(t);
  }
}

/** A stable, human-friendly code per user: MONK-XXXX-XXXX. */
function makeCode(seed) {
  const h = crypto.createHash('sha256').update(String(seed) + (process.env.MONK_SALT || 'monk')).digest('hex');
  const a = h.slice(0, 4).toUpperCase();
  const b = h.slice(4, 8).toUpperCase();
  return 'MONK-' + a + '-' + b;
}

module.exports = { http, crypto, PORT, GROQ, MISTRAL, ELEVEN, SERPER, EXA, MEM0, COINGECKO, PAYSTACK, STRIPE, RESEND, MAIL_FROM, MAIL_HOST, MAIL_PORT, MAIL_USER, MAIL_PASS, FAST_MODELS, SMART_MODELS, started, json, readBody, post, makeCode };
