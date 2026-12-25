const { http, crypto, PORT, GROQ, MISTRAL, ELEVEN, SERPER, EXA, MEM0, COINGECKO, PAYSTACK, STRIPE, RESEND, MAIL_FROM, MAIL_HOST, MAIL_PORT, MAIL_USER, MAIL_PASS, FAST_MODELS, SMART_MODELS, started, json, readBody, post, makeCode } = require('./core');

/* ------------------------------------------------------------------ chat */

const { readVideo } = require('./video');

async function chat(body) {
  const messages = body.messages || [];
  const wantSmart = body.quality === 'smart' || body.tools;
  const order = wantSmart ? SMART_MODELS : FAST_MODELS;
  const tools = body.tools || null;

  const payload = {
    model: null,
    messages: messages,
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.2,
    max_tokens: body.max_tokens || 700
  };
  if (tools) { payload.tools = tools; payload.tool_choice = body.tool_choice || 'auto'; }
  if (body.stream) payload.stream = true;

  let lastErr = 'no provider';
  // Groq first: fastest. Mistral as the deep fallback.
  for (const m of order) {
    payload.model = m;
    const r = await post('https://api.groq.com/openai/v1/chat/completions', payload, { Authorization: 'Bearer ' + GROQ }, 45000);
    if (r.ok && r.json) return { provider: 'groq', model: m, json: r.json };
    lastErr = 'groq ' + r.status + ' ' + r.text.slice(0, 180);
    if (r.status === 429) continue;
  }
  const mistralModels = ['mistral-small-latest', 'mistral-medium-latest'];
  for (const m of mistralModels) {
    payload.model = m;
    const r = await post('https://api.mistral.ai/v1/chat/completions', payload, { Authorization: 'Bearer ' + MISTRAL }, 45000);
    if (r.ok && r.json) return { provider: 'mistral', model: m, json: r.json };
    lastErr = 'mistral ' + r.status + ' ' + r.text.slice(0, 180);
  }
  throw new Error(lastErr);
}

/* ------------------------------------------------------------------- tts */

const ttsCache = new Map();

async function tts(text, voiceId, speed) {
  const key = crypto.createHash('sha1').update(voiceId + '|' + speed + '|' + text).digest('hex');
  if (ttsCache.has(key)) return { audio: ttsCache.get(key), cached: true };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 40000);
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voiceId + '?output_format=mp3_44100_64', {
      method: 'POST',
      headers: { 'xi-api-key': ELEVEN, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text: text,
        model_id: 'eleven_turbo_v2_5',
        voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0.15, use_speaker_boost: true, speed: speed || 1.08 }
      }),
      signal: ctl.signal
    });
    if (!r.ok) throw new Error('eleven ' + r.status + ' ' + (await r.text()).slice(0, 160));
    const buf = Buffer.from(await r.arrayBuffer());
    if (ttsCache.size > 60) ttsCache.clear();
    ttsCache.set(key, buf);
    return { audio: buf, cached: false };
  } finally { clearTimeout(timer); }
}

/* ---------------------------------------------------------------- vision */

async function vision(imageBase64, question) {
  const dataUrl = imageBase64.startsWith('data:') ? imageBase64 : 'data:image/jpeg;base64,' + imageBase64;
  const q = question || 'Describe this screen precisely, listing the tappable controls you see.';
  // Groq's qwen3.8-27b is natively multimodal and is the one live vision model on this key.
  // Mistral is only a last resort because its key currently has no billing budget.
  const attempts = [
    { url: 'https://api.groq.com/openai/v1/chat/completions', key: GROQ, model: 'qwen/qwen3.8-27b' },
    { url: 'https://api.mistral.ai/v1/chat/completions', key: MISTRAL, model: 'ministral-8b-latest' }
  ];
  let lastErr = 'no vision provider';
  for (const a of attempts) {
    if (!a.key) continue;
    const r = await post(a.url, {
      model: a.model,
      messages: [{ role: 'user', content: [
        { type: 'text', text: q },
        { type: 'image_url', image_url: { url: dataUrl } }
      ] }],
      temperature: 0.1,
      max_tokens: 500
    }, { Authorization: 'Bearer ' + a.key }, 40000);
    if (r.ok && r.json && r.json.choices && r.json.choices[0]) {
      const c = r.json.choices[0].message.content;
      const text = Array.isArray(c) ? c.map(function (x) { return x.text || ''; }).join(' ') : String(c || '');
      if (text.trim()) return text.trim();
    }
    lastErr = a.model + ' ' + r.status + ' ' + (r.text || '').slice(0, 140);
  }
  throw new Error('vision failed: ' + lastErr);
}

/* ---------------------------------------------------------------- search */

async function search(q, n) {
  const out = { web: '', pages: '' };
  if (SERPER) {
    const r = await post('https://google.serper.dev/search', { q: q, num: n || 6 }, { 'X-API-KEY': SERPER }, 20000);
    if (r.ok && r.json && r.json.organic) {
      out.web = r.json.organic.slice(0, n || 6).map(function (o) {
        return '- ' + (o.title || '') + ': ' + (o.snippet || '').slice(0, 200);
      }).join('\n');
    }
  }
  // Free fallback: Bing HTML. No key needed, so web search never dies.
  if (!out.web) {
    try {
      const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(q) + '&count=' + (n || 6), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        signal: AbortSignal.timeout(15000)
      });
      const html = await r.text();
      const strip = function (x) {
        return x.replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ').replace(/&#0183;/g, '.').replace(/&#32;/g, ' ')
          .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
          .replace(/\s+/g, ' ').trim();
      };
      const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) || [];
      out.web = blocks.slice(0, n || 6).map(function (b) {
        const t = b.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
        const d = b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
        return '- ' + strip(t ? t[1] : '') + ': ' + strip(d ? d[1] : '').slice(0, 200);
      }).join('\n');
    } catch (e) {}
  }
  if (EXA) {
    const r = await post('https://api.exa.ai/search', {
      query: q, numResults: 3, contents: { text: { maxCharacters: 700 } }
    }, { 'x-api-key': EXA }, 25000);
    if (r.ok && r.json && r.json.results) {
      out.pages = r.json.results.map(function (p) {
        return '[' + (p.title || '') + '] ' + (p.text || '').slice(0, 700);
      }).join('\n\n');
    }
  }
  return out;
}

/* ---------------------------------------------------------------- memory */

async function memAdd(userId, text, kind) {
  if (!MEM0) return { ok: false };
  const r = await post('https://api.mem0.ai/v1/memories/', {
    messages: [{ role: 'user', content: text }],
    user_id: 'monk-' + userId,
    metadata: { kind: kind || 'fact' }
  }, { Authorization: 'Token ' + MEM0 }, 20000);
  return { ok: r.ok, status: r.status };
}

async function memSearch(userId, query) {
  if (!MEM0) return [];
  const r = await post('https://api.mem0.ai/v1/memories/search/', {
    query: query, user_id: 'monk-' + userId, limit: 8
  }, { Authorization: 'Token ' + MEM0 }, 20000);
  if (!r.ok || !Array.isArray(r.json)) return [];
  return r.json.map(function (m) { return m.memory || m.text || ''; }).filter(Boolean);
}

/* ------------------------------------------------------------------ http */

const server = http.createServer(async function (req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return json(res, 204, {});
  try {
    if (p === '/health' || p === '/') {
      return json(res, 200, {
        ok: true, name: 'monk-cloud', uptime_s: Math.round((Date.now() - started) / 1000),
        keys: {
          groq: !!GROQ, mistral: !!MISTRAL, eleven: !!ELEVEN, serper: !!SERPER,
          exa: !!EXA, mem0: !!MEM0, coingecko: !!COINGECKO,
          paystack: !!PAYSTACK, resend: !!RESEND, stripe: !!STRIPE
        }
      });
    }

    if (p === '/v1/chat' && req.method === 'POST') {
      const b = await readBody(req);
      const out = await chat(b);
      return json(res, 200, { ok: true, provider: out.provider, model: out.model, data: out.json });
    }

    // ---- Speech to text: the ears. Raw PCM/WAV in, text out. Used by duplex voice.
    if (p === '/v1/stt' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      await new Promise(function (ok) {
        req.on('data', function (c) { size += c.length; if (size < 25e6) chunks.push(c); });
        req.on('end', ok);
      });
      const audio = Buffer.concat(chunks);
      if (!audio.length) return json(res, 400, { ok: false, error: 'audio required' });
      if (!GROQ) return json(res, 503, { ok: false, error: 'stt not configured' });
      try {
        const fd = new FormData();
        const type = req.headers['content-type'] || 'audio/wav';
        const ext = type.indexOf('webm') >= 0 ? 'webm' : (type.indexOf('mp4') >= 0 ? 'm4a' : 'wav');
        fd.append('file', new Blob([audio], { type: type }), 'speech.' + ext);
        fd.append('model', 'whisper-large-v3-turbo');
        fd.append('response_format', 'json');
        fd.append('language', 'en');
        fd.append('temperature', '0');
        const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + GROQ },
          body: fd,
          signal: AbortSignal.timeout(20000)
        });
        const j = await r.json();
        if (!r.ok) return json(res, 502, { ok: false, error: 'stt failed', detail: (j.error && j.error.message) || 'unknown' });
        return json(res, 200, { ok: true, text: String(j.text || '').trim() });
      } catch (e) {
        return json(res, 502, { ok: false, error: String(e.message || e) });
      }
    }

    if (p === '/v1/tts' && req.method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').slice(0, 3000);
      if (!text) return json(res, 400, { ok: false, error: 'text required' });
      const voice = b.voice || 'JBFqnCBsd6RMkjVDRZzb';
      const out = await tts(text, voice, b.speed);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': out.audio.length,
        'Access-Control-Allow-Origin': '*',
        'X-Monk-Cached': out.cached ? '1' : '0'
      });
      return res.end(out.audio);
    }

    if (p === '/v1/vision' && req.method === 'POST') {
      const b = await readBody(req);
      const text = await vision(String(b.image || ''), b.question);
      return json(res, 200, { ok: true, text: text });
    }

    if (p === '/v1/video' && req.method === 'POST') {
      const b = await readBody(req);
      try {
        const doc = await readVideo(String(b.url || ''), {
          frames: b.frames, vision: vision, groqKey: GROQ
        });
        return json(res, 200, { ok: true, doc: doc });
      } catch (e) {
        return json(res, 200, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    }

    if (p === '/v1/search' && req.method === 'POST') {
      const b = await readBody(req);
      const out = await search(String(b.q || ''), b.n);
      return json(res, 200, { ok: true, web: out.web, pages: out.pages });
    }

    if (p === '/v1/memory/add' && req.method === 'POST') {
      const b = await readBody(req);
      const out = await memAdd(b.user || 'anon', String(b.text || ''), b.kind);
      return json(res, 200, out);
    }

    if (p === '/v1/memory/search' && req.method === 'POST') {
      const b = await readBody(req);
      const out = await memSearch(b.user || 'anon', String(b.q || ''));
      return json(res, 200, { ok: true, memories: out });
    }

    if (p === '/v1/register' && req.method === 'POST') {
      const b = await readBody(req);
      const seed = b.email || b.device || crypto.randomUUID();
      const code = makeCode(seed);
      const userId = code.replace(/-/g, '').toLowerCase();
      let mailed = { ok: false, error: 'no email given' };
      if (b.email && String(b.email).includes('@')) {
        // Never make the owner wait on mail. Answer now, deliver in the background.
      sendMail(String(b.email), 'Your Monk code is ' + code, welcomeHtml(code, b.email))
        .catch(function () { return { ok: false }; });
      }
      return json(res, 200, { ok: true, code: code, userId: userId, emailed: mailed.ok, mailError: mailed.ok ? '' : mailed.error });
    }

    if (p === '/v1/prices' && req.method === 'GET') {
      return json(res, 200, { ok: true, plans: PLANS });
    }

    if (p === '/v1/billing/checkout' && req.method === 'POST') {
      const b = await readBody(req);
      const plan = PLANS[b.plan];
      if (!plan) return json(res, 400, { ok: false, error: 'unknown plan' });
      if (!PAYSTACK) return json(res, 503, { ok: false, error: 'payments not configured yet' });
      const email = b.email || 'user@monk.app';
      const r = await post('https://api.paystack.co/transaction/initialize', {
        email: email, amount: plan.amount, currency: 'NGN',
        metadata: { plan: b.plan, user: b.user || 'anon' }
      }, { Authorization: 'Bearer ' + PAYSTACK }, 25000);
      if (!r.ok || !r.json || !r.json.status) return json(res, 502, { ok: false, error: 'paystack: ' + r.text.slice(0, 160) });
      return json(res, 200, { ok: true, url: r.json.data.authorization_url, ref: r.json.data.reference });
    }

    if (p === '/v1/welcome' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.email || !b.code) return json(res, 400, { ok: false, error: 'email and code required' });
      const out = await sendMail(String(b.email), 'Your Monk code is ' + b.code, welcomeHtml(b.code, b.email));
      return json(res, out.ok ? 200 : 502, out);
    }

    if (p === '/v1/billing/verify' && req.method === 'POST') {
      const b = await readBody(req);
      if (!PAYSTACK) return json(res, 503, { ok: false, error: 'payments not configured' });
      const r = await post('https://api.paystack.co/transaction/verify/' + encodeURIComponent(b.reference || ''), null,
        { Authorization: 'Bearer ' + PAYSTACK }, 25000);
      if (!r.ok || !r.json || !r.json.status) return json(res, 502, { ok: false, error: 'paystack: ' + r.text.slice(0, 160) });
      const d = r.json.data || {};
      return json(res, 200, { ok: d.status === 'success', status: d.status, plan: (d.metadata || {}).plan || '', amount: d.amount });
    }

    return json(res, 404, { ok: false, error: 'not found', path: p });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
  }
});


/** Send an email through Resend. Returns {ok, id|error}. */
async function sendMail(to, subject, html) {
  // Open-source path first: Nodemailer over plain SMTP. Any mail server works.
  try {
    const nodemailer = require('nodemailer');
    const tx = nodemailer.createTransport({
      host: MAIL_HOST,
      port: MAIL_PORT,
      secure: MAIL_PORT === 465,
      auth: { user: MAIL_USER, pass: MAIL_PASS },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000
    });
    const info = await tx.sendMail({ from: MAIL_FROM, to: to, subject: subject, html: html });
    return { ok: true, via: 'smtp', id: info.messageId };
  } catch (e) {
    // Fallback: the provider HTTP API, so mail still leaves if SMTP is blocked.
    try {
      const r = await post('https://api.resend.com/emails', {
        from: MAIL_FROM, to: [to], subject: subject, html: html
      }, { Authorization: 'Bearer ' + RESEND }, 20000);
      if (r.ok && r.json && r.json.id) return { ok: true, via: 'api', id: r.json.id };
      return { ok: false, error: r.text.slice(0, 240) };
    } catch (e2) { return { ok: false, error: String(e && e.message || e) }; }
  }
}

function welcomeHtml(code, email) {
  return '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0B0F14;padding:32px">'
    + '<div style="max-width:520px;margin:0 auto;background:linear-gradient(160deg,#121A22,#0B0F14);border:1px solid #24303C;border-radius:22px;padding:28px">'
    + '<div style="font-size:26px;font-weight:800;color:#B6FF2E;letter-spacing:-.5px">Monk</div>'
    + '<p style="color:#93A1B1;font-size:15px;line-height:1.6;margin:14px 0 0">Welcome. Monk is your AI agent for Android: it talks, sees your screen and does the work.</p>'
    + '<p style="color:#93A1B1;font-size:14px;margin:22px 0 8px">Your personal code</p>'
    + '<div style="background:#05070A;border:1px solid #B6FF2E33;border-radius:14px;padding:16px;text-align:center">'
    + '<span style="font-family:ui-monospace,Menlo,monospace;font-size:22px;letter-spacing:2px;color:#F2F6FA">' + code + '</span></div>'
    + '<p style="color:#93A1B1;font-size:13px;line-height:1.6;margin:18px 0 0">Open Monk, go to Manager, tap "Your Monk code" and paste it. Your memory, voice and preferences stay yours.</p>'
    + '<p style="margin:22px 0 0"><a href="https://github.com/emmanuelerogian723-alt/monk-releases/releases/latest/download/monk-v5.9.apk" '
    + 'style="background:#B6FF2E;color:#05070A;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:12px;display:inline-block">Download Monk</a></p>'
    + '<p style="color:#5C6B7A;font-size:11px;margin:24px 0 0">Sent to ' + email + '</p>'
    + '</div></div>';
}

const PLANS = {
  free: { amount: 0, tasks: 60, label: 'Free' },
  plus: { amount: 250000, tasks: 1500, label: 'Monk Plus' },
  pro: { amount: 600000, tasks: 6000, label: 'Monk Pro' }
};

server.listen(PORT, function () {
  console.log('monk-cloud listening on ' + PORT);
});
