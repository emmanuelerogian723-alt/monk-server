/**
 * video.js - turn any video link into text an AI model can read.
 *
 * Works on YouTube, Instagram, Facebook, TikTok, X and most other sites, with no
 * API key from the user. Everything runs on this server:
 *
 *   1. yt-dlp fetches metadata, chapters and captions (free, no key).
 *   2. If the video has no captions, the audio is downloaded and transcribed by
 *      Whisper on the server's own key.
 *   3. If ffmpeg is present, a few frames are sampled and described by the vision
 *      model, so the AI also knows what the video looks like.
 *
 * The output is a single "video document": a compact, plain-text-plus-JSON
 * representation any model can read.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const BIN = '/tmp/monkbin';
const WORK = '/tmp/monkvid';
const YTDLP = path.join(BIN, 'yt-dlp');
const YTDLP_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';

let ytdlpReady = null;

function sh(cmd, args, timeoutMs) {
  return new Promise(function (resolve) {
    execFile(cmd, args, { timeout: timeoutMs || 120000, maxBuffer: 64 * 1024 * 1024 }, function (err, stdout, stderr) {
      resolve({ ok: !err, code: err ? (err.code || -1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function mkdirs() {
  try { fs.mkdirSync(BIN, { recursive: true }); } catch (_) {}
  try { fs.mkdirSync(WORK, { recursive: true }); } catch (_) {}
}

/** Download the yt-dlp static binary once and keep it. */
async function ensureYtdlp() {
  if (ytdlpReady) return ytdlpReady;
  mkdirs();
  if (fs.existsSync(YTDLP) && fs.statSync(YTDLP).size > 1000000) {
    ytdlpReady = Promise.resolve(true);
    return ytdlpReady;
  }
  ytdlpReady = (async function () {
    const r = await fetch(YTDLP_URL, { redirect: 'follow' });
    if (!r.ok) throw new Error('could not download yt-dlp: ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    fs.writeFileSync(YTDLP, buf);
    fs.chmodSync(YTDLP, 0o755);
    return true;
  })();
  return ytdlpReady;
}

let ffmpegPath = null;

/** ffmpeg, from the system if present, otherwise a static build downloaded once. */
async function ensureFfmpeg() {
  if (ffmpegPath) return ffmpegPath;
  const sys = await sh('ffmpeg', ['-version'], 8000);
  if (sys.ok) { ffmpegPath = 'ffmpeg'; return ffmpegPath; }
  mkdirs();
  const local = path.join(BIN, 'ffmpeg');
  if (fs.existsSync(local)) { ffmpegPath = local; return ffmpegPath; }
  const url = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64';
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) return null;
  fs.writeFileSync(local, Buffer.from(await r.arrayBuffer()));
  fs.chmodSync(local, 0o755);
  ffmpegPath = local;
  return ffmpegPath;
}

async function hasFfmpeg() {
  return (await ensureFfmpeg()) != null;
}

/** Parse a WebVTT caption file into clean text with timestamps. */
function parseVtt(vtt) {
  const out = [];
  const blocks = vtt.replace(/\r/g, '').split('\n\n');
  for (const b of blocks) {
    const lines = b.split('\n').filter(function (l) { return l.trim() && l.indexOf('WEBVTT') < 0 && l.indexOf('NOTE') !== 0; });
    if (!lines.length) continue;
    let stamp = '';
    let textLines = lines;
    if (lines[0].indexOf('-->') > 0) {
      stamp = lines[0].split('-->')[0].trim();
      textLines = lines.slice(1);
    }
    const text = textLines
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (text) out.push({ at: stamp, text: text });
  }
  // YouTube auto-captions repeat lines; collapse duplicates.
  const seen = new Set();
  return out.filter(function (c) {
    const k = c.text.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function hhmmss(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = function (n) { return String(n).padStart(2, '0'); };
  return h ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec);
}

/** Ask the vision model to describe a frame. */
async function describeFrame(jpegBuffer, question, visionFn) {
  try {
    return await visionFn(jpegBuffer.toString('base64'), question);
  } catch (_) { return ''; }
}

/** Whisper transcription of an audio buffer. */
async function transcribe(audioBuffer, groqKey, mime) {
  if (!groqKey) throw new Error('transcription key missing on server');
  const fd = new FormData();
  const type = mime || 'audio/m4a';
  const ext = type.indexOf('webm') >= 0 ? 'webm' : (type.indexOf('mpeg') >= 0 ? 'mp3' : 'm4a');
  fd.append('file', new Blob([audioBuffer], { type: type }), 'audio.' + ext);
  fd.append('model', 'whisper-large-v3-turbo');
  fd.append('response_format', 'verbose_json');
  fd.append('temperature', '0');
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + groqKey },
    body: fd,
  });
  if (!r.ok) throw new Error('whisper ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const d = await r.json();
  const segments = (d.segments || []).map(function (s) {
    return { at: hhmmss(s.start), text: String(s.text || '').trim() };
  }).filter(function (s) { return s.text; });
  return { text: d.text || '', segments: segments, language: d.language || '' };
}

/**
 * Main entry: read a video link and return a document an AI can consume.
 * opts: { frames: number, maxSeconds: number, vision: fn, groqKey: string }
 */
async function readVideo(url, opts) {
  const o = opts || {};
  if (!/^https?:\/\//i.test(url || '')) throw new Error('a full http(s) video link is required');
  await ensureYtdlp();
  mkdirs();
  const id = 'v' + Date.now().toString(36);
  const base = path.join(WORK, id);

  // 1. metadata + captions in one pass
  const meta = await sh(YTDLP, [
    '--dump-single-json', '--no-warnings', '--no-playlist',
    '--extractor-args', 'youtube:player_client=tv,web_safari,mweb',
    '--write-auto-subs', '--write-subs', '--sub-langs', 'en.*,en,en-US,en-GB',
    '--sub-format', 'vtt', '--skip-download',
    '-o', base + '.%(ext)s', url,
  ], 180000);

  let info = null;
  try {
    const firstBrace = meta.stdout.indexOf('{');
    if (firstBrace >= 0) info = JSON.parse(meta.stdout.slice(firstBrace));
  } catch (_) {}

  if (!info) {
    const why = (meta.stderr || '').split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 220);
    throw new Error('could not read that link. ' + (why || 'The site may need a login or the video is private.'));
  }

  const duration = Number(info.duration || 0);
  const doc = {
    source: info.extractor_key || info.extractor || 'unknown',
    url: info.webpage_url || url,
    title: info.title || '',
    author: info.uploader || info.channel || '',
    duration_seconds: duration,
    duration: hhmmss(duration),
    uploaded: info.upload_date || '',
    views: info.view_count || null,
    description: String(info.description || '').slice(0, 2000),
    chapters: (info.chapters || []).map(function (c) {
      return { at: hhmmss(c.start_time), title: c.title };
    }),
    captions: [],
    transcript_source: 'none',
    transcript: '',
    scenes: [],
    note: '',
  };

  // 2. captions, if the platform provided them
  let captionText = '';
  try {
    const files = fs.readdirSync(WORK).filter(function (f) { return f.startsWith(id) && f.endsWith('.vtt'); });
    for (const f of files) {
      const vtt = fs.readFileSync(path.join(WORK, f), 'utf8');
      const cues = parseVtt(vtt);
      if (cues.length) {
        doc.captions = cues;
        captionText = cues.map(function (c) { return c.text; }).join(' ');
        doc.transcript_source = 'platform captions';
        break;
      }
    }
  } catch (_) {}

  // 3. no captions: download audio and transcribe it
  if (!captionText) {
    const audio = await sh(YTDLP, [
      '-f', 'bestaudio[ext=m4a]/bestaudio/best',
      '--no-warnings', '--no-playlist',
      '--extractor-args', 'youtube:player_client=tv,web_safari,mweb',
      '-o', base + '.%(ext)s', url,
    ], 240000);
    if (audio.ok) {
      const files = fs.readdirSync(WORK).filter(function (f) {
        return f.startsWith(id) && /\.(m4a|mp3|webm|opus|ogg|wav|aac)$/i.test(f);
      });
      if (files.length) {
        const file = path.join(WORK, files[0]);
        let buf = fs.readFileSync(file);
        // Whisper accepts 25 MB; compress with ffmpeg when it is too big.
        if (buf.length > 24e6 && await hasFfmpeg()) {
          const small = base + '-small.mp3';
          const c = await sh(await ensureFfmpeg(), ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', small], 180000);
          if (c.ok && fs.existsSync(small)) buf = fs.readFileSync(small);
        }
        if (buf.length <= 25e6) {
          const t = await transcribe(buf, o.groqKey, 'audio/m4a');
          doc.captions = t.segments;
          doc.transcript = t.text;
          doc.transcript_source = 'whisper';
          if (t.language) doc.language = t.language;
        } else {
          doc.note = 'Audio was too large to transcribe in one piece.';
        }
        try { fs.unlinkSync(file); } catch (_) {}
      }
    } else {
      doc.note = 'No captions and the audio could not be downloaded.';
    }
  }

  if (!doc.transcript && doc.captions.length) {
    doc.transcript = doc.captions.map(function (c) { return c.text; }).join(' ');
  }

  // 4. scenes: sample frames and describe them (only when ffmpeg exists)
  const wantFrames = Math.max(0, Math.min(8, o.frames == null ? 4 : o.frames));
  if (wantFrames && o.vision && await hasFfmpeg()) {
    const video = await sh(YTDLP, [
      '-f', 'bv*[height<=480]/bv*/b',
      '--no-warnings', '--no-playlist',
      '--extractor-args', 'youtube:player_client=tv,web_safari,mweb',
      '-o', base + '-v.%(ext)s', url,
    ], 240000);
    if (video.ok) {
      const vf = fs.readdirSync(WORK).find(function (f) { return f.startsWith(id + '-v.') && /\.(mp4|webm|mkv)$/i.test(f); });
      if (vf) {
        const src = path.join(WORK, vf);
        const span = duration > 0 ? Math.max(1, Math.floor(duration / wantFrames)) : 20;
        for (let i = 0; i < wantFrames; i++) {
          const at = Math.floor(span * i + span / 2);
          const out = base + '-f' + i + '.jpg';
          const r = await sh(await ensureFfmpeg(), [
            '-y', '-ss', String(at), '-i', src, '-frames:v', '1',
            '-vf', 'scale=480:-1', out,
          ], 60000);
          if (r.ok && fs.existsSync(out)) {
            const jpg = fs.readFileSync(out);
            const d = await describeFrame(jpg, 'Describe this video frame in one short sentence: what is shown, any on-screen text, the setting.', o.vision);
            if (d) doc.scenes.push({ at: hhmmss(at), description: d.trim() });
            try { fs.unlinkSync(out); } catch (_) {}
          }
        }
        try { fs.unlinkSync(src); } catch (_) {}
      }
    }
  }

  // 5. cleanup caption files
  try {
    fs.readdirSync(WORK).filter(function (f) { return f.startsWith(id); })
      .forEach(function (f) { try { fs.unlinkSync(path.join(WORK, f)); } catch (_) {} });
  } catch (_) {}

  doc.readable = renderDoc(doc);
  return doc;
}

/** The plain-text form an AI model can read directly. */
function renderDoc(d) {
  const lines = [];
  lines.push('VIDEO: ' + (d.title || 'untitled'));
  lines.push('SOURCE: ' + d.source + ' | ' + d.duration + ' | ' + (d.author || 'unknown author') + (d.uploaded ? ' | ' + d.uploaded : ''));
  if (d.chapters && d.chapters.length) {
    lines.push('CHAPTERS: ' + d.chapters.map(function (c) { return c.at + ' ' + c.title; }).join(' / '));
  }
  if (d.description) lines.push('DESCRIPTION: ' + d.description.replace(/\s+/g, ' ').slice(0, 800));
  if (d.transcript) {
    lines.push('TRANSCRIPT (' + d.transcript_source + '):');
    if (d.captions && d.captions.length) {
      d.captions.forEach(function (c) { lines.push('[' + c.at + '] ' + c.text); });
    } else {
      lines.push(d.transcript);
    }
  }
  if (d.scenes && d.scenes.length) {
    lines.push('WHAT IS ON SCREEN:');
    d.scenes.forEach(function (s) { lines.push('[' + s.at + '] ' + s.description); });
  }
  if (d.note) lines.push('NOTE: ' + d.note);
  return lines.join('\n');
}

module.exports = { readVideo, renderDoc, ensureYtdlp, hasFfmpeg };
