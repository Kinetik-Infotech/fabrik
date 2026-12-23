#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const ENV_FILE = process.env.ANIMATOR_ENV_FILE || path.resolve('.env');
if (ENV_FILE && existsSync(ENV_FILE) && !process.env.ASSEMBLYAI_API_KEY) {
  const m = readFileSync(ENV_FILE, 'utf8').match(/^\s*(?:export\s+)?ASSEMBLYAI_API_KEY\s*=\s*["']?([^"'\s#]+)/m);
  if (m) process.env.ASSEMBLYAI_API_KEY = m[1];
}
const URL_SPEECH = process.env.ASSEMBLYAI_TTS_URL || 'https://tts.us.assemblyai.com/v1/speech';
const KEY = process.env.ASSEMBLYAI_API_KEY;

export const SUGGESTED = [
  ['aai-nancy', 'Nancy', 'British woman, middle-aged, fairly even tone'],
  ['aai-carrie', 'Carrie', 'British woman, middle-aged, soft-spoken'],
  ['aai-yasmin', 'Yasmin', 'British woman, middle-aged, expressive'],
  ['aai-audrey', 'Audrey', 'American woman, middle-aged, even and steady'],
  ['aai-peter', 'Peter', 'American man, middle-aged, soft-spoken'],
  ['aai-gunnar', 'Gunnar', 'English, older man, fairly slow pace'],
  ['aai-steven', 'Steven', 'Australian man, middle-aged, fairly even tone'],
  ['aai-troy', 'Troy', 'Scottish man, young, soft-spoken and deep'],
];

function fail(msg) { console.error(`voice: ${msg}`); process.exit(1); }

async function speak(voiceId, text) {
  const res = await fetch(URL_SPEECH, {
    method: 'POST',
    headers: { Authorization: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice_id: voiceId, language: 'english', encoding: 'mp3', bit_rate: 128000, sample_rate: 44100, stream: false }),
  });
  if (!res.ok) fail(`AssemblyAI said ${res.status}: ${(await res.text()).slice(0, 400)}`);
  return Buffer.from(await res.arrayBuffer());
}

function seconds(file) {
  try { const m = execFileSync('afinfo', [file], { encoding: 'utf8' }).match(/estimated duration:\s*([\d.]+)/); if (m) return +(+m[1]).toFixed(2); } catch {}
  try { return +(+execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()).toFixed(2); } catch {}
  return null;
}

const [first, voiceId, only] = process.argv.slice(2);
if (first === 'voices') {
  for (const [id, name, desc] of SUGGESTED) console.log(`${id.padEnd(12)} ${name.padEnd(8)} ${desc}`);
  process.exit(0);
}
if (!first || !voiceId) fail('usage: node voice.mjs <job-dir> <voice-id> [scene,ids] | node voice.mjs voices');
if (!KEY) fail('ASSEMBLYAI_API_KEY is not set: put ASSEMBLYAI_API_KEY=<your key> in a .env file in this folder');

const script = JSON.parse(await readFile(path.join(first, 'script.json'), 'utf8'));
const ONLY = only ? new Set(only.split(',')) : null;
for (const s of script.scenes) if (!/^[A-Za-z][\w-]*$/.test(s.id || '')) fail(`scene id ${JSON.stringify(s.id)} must be a letter then letters, digits, - or _`);
if (ONLY) for (const id of ONLY) if (!script.scenes.some(s => s.id === id)) fail(`no scene ${id} in script.json`);
const out = path.join(first, 'audio');
await mkdir(out, { recursive: true });
let durations = { voice_id: voiceId, service: 'assemblyai', files: {} };
if (ONLY) {
  try { durations = JSON.parse(await readFile(path.join(out, 'durations.json'), 'utf8')); }
  catch { fail('no audio/durations.json yet: run without a scene list first'); }
}
for (const [units, field] of [['metric', 'vo'], ['us', 'voUS']]) {
  for (const s of script.scenes) {
    if (ONLY && !ONLY.has(s.id)) continue;
    const text = s[field];
    if (!text || (units === 'us' && text === s.vo)) continue;
    const name = units === 'us' ? `${s.id}-us.mp3` : `${s.id}.mp3`;
    const file = path.join(out, name);
    await writeFile(file, await speak(voiceId, text));
    durations.files[name] = seconds(file);
    if (!durations.files[name]) fail(`could not measure ${name}`);
    console.log(`${name} ${durations.files[name]} s`);
  }
}
await writeFile(path.join(out, 'durations.json'), JSON.stringify(durations, null, 1) + '\n');
console.log(`voice: ${Object.keys(durations.files).length} clips in ${out}`);
