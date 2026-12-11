// Baselines for the memory test: how SillyTavern's own long-memory tools do on the same probes.
//
//   vector  — Vector Storage (chat vectorization) at its shipped defaults: messages split into
//             chunks of <=400 chars, embedded (all-MiniLM-L6-v2, ST's "transformers" source), the
//             last `query`=2 messages are the query, the top `insert`=3 chunks scoring >= 0.25
//             from messages older than `protect`=5 are injected as "Past events:". --insert N
//             tunes how many chunks.
//   membooks — STMemoryBooks-style: every 20 messages the model writes a scene summary + keywords
//             into a lorebook entry; entries fire by keyword like any other World Info.
//             A simulation of the approach with our own prompt, not the extension itself.
//
//   node harness/baselines.js --method vector|membooks --story salt|court|station --setting brandon|tight
//        [--insert 3] [--out file.json] [--transformers /path/to/node_modules/@huggingface/transformers]

import fs from 'node:fs';
import { assemble, askProbe, judge, hasNeedle, loadChat, tokens, chatCall } from './memory.js';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const STORIES = { salt: ['Isolde Marr', 'Tobin'], court: ['Narrator', 'Caelan'], station: ['Juno Achterberg', 'Sam'] };
const SETTINGS = { brandon: { context: 75000, response: 32000 }, tight: { context: 16000, response: 1000 } };
const URL = 'http://100.81.51.17:4011/v1';
const MODEL = 'claude-haiku-5-5';

const method = arg('method'), story = arg('story'), setting = arg('setting', 'brandon');
const insert = Number(arg('insert', 3));
const [charName, user] = STORIES[story];
const dir = `/tmp/ck5814/stories/${story}`;
const messages = loadChat(`/tmp/ck5814/chats/${story}.jsonl`);
const probes = JSON.parse(fs.readFileSync(`${dir}/probes-all.json`, 'utf8'));
const card = fs.readFileSync(`${dir}/bible.md`, 'utf8');
const s = { ...SETTINGS[setting], budgetPct: 25, scanDepth: 2, recursive: true, model: MODEL, url: URL, user };

// ---------- vector storage ----------
function chunkMessage(text, size = 400) {
    if (text.length <= size) return [text];
    const sentences = text.match(/[^.!?\n]+[.!?]*\s*/g) ?? [text];
    const out = []; let cur = '';
    for (const sent of sentences) {
        if (cur && cur.length + sent.length > size) { out.push(cur.trim()); cur = ''; }
        cur += sent;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}
async function vectorIndex() {
    const { pipeline } = await import(arg('transformers', '/tmp/ck5814/emb/node_modules/@huggingface/transformers/src/transformers.js'));
    const embed = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    const enc = async (texts) => { const t = await embed(texts, { pooling: 'mean', normalize: true }); return t.tolist(); };
    const chunks = [];
    for (const m of messages) for (const c of chunkMessage(m.text)) chunks.push({ id: m.id, text: c });
    const vecs = [];
    for (let i = 0; i < chunks.length; i += 32) vecs.push(...(await enc(chunks.slice(i, i + 32).map((c) => c.text))));
    chunks.forEach((c, i) => (c.v = vecs[i]));
    return { chunks, enc };
}
const dot = (a, b) => a.reduce((x, y, i) => x + y * b[i], 0);
async function vectorBook(idx, at, probe) {
    const chat = [...messages.slice(0, at), { id: at, text: probe }];
    const q = chat.slice(-2).map((m) => m.text).join('\n');
    const [qv] = await idx.enc([q]);
    const pool = idx.chunks.filter((c) => c.id < chat.length - 5);
    const top = pool.map((c) => ({ c, sc: dot(c.v, qv) })).sort((a, b) => b.sc - a.sc).slice(0, insert).filter((x) => x.sc >= 0.25).sort((a, b) => a.c.id - b.c.id);
    const text = top.length ? `Past events:\n${top.map((x) => x.c.text).join('\n')}` : '';
    return { entries: text ? { 0: { constant: true, key: [], content: text, order: 100 } } : {} };
}

// ---------- stmemorybooks-style ----------
async function memBook() {
    const file = `/tmp/ck5814/emb/membooks-${story}.json`;
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const segs = [];
    for (let a = 0; a + 20 <= messages.length; a += 20) segs.push({ from: a, to: a + 20 });
    const sys = 'You write memory entries for a roleplay lorebook. Summarize the given scene so a future reader keeps every concrete detail that could matter later: names, numbers, objects, promises, decisions, secrets, changes of state. 120-250 words, past tense, no flourish. Then give 6-10 keywords that would appear in later messages when this scene becomes relevant. Reply as JSON only: {"title":"...","content":"...","keywords":["..."]}';
    const done = await Promise.all(segs.map(async (g) => {
        const text = messages.slice(g.from, g.to).map((m) => `${m.name}: ${m.text}`).join('\n\n');
        for (let t = 0; t < 3; t++) {
            const r = await chatCall(URL, MODEL, sys, [{ role: 'user', content: text }], 1600);
            try { const j = JSON.parse(r.text.match(/\{[\s\S]*\}/)[0]); return { ...g, ...j }; } catch {
                const ti = (r.text.match(/"title"\s*:\s*"([^"]*)"/) || [])[1], co = (r.text.match(/"content"\s*:\s*"([\s\S]*?)"\s*,\s*"keywords"/) || [])[1], kw = (r.text.match(/"keywords"\s*:\s*\[([\s\S]*?)\]/) || [])[1];
                if (co && kw) return { ...g, title: ti || '', content: co, keywords: kw.split(',').map((k) => k.replace(/["\s]+$|^["\s]+/g, '')).filter(Boolean) };
            }
        }
        throw new Error(`segment ${g.from} failed`);
    }));
    fs.writeFileSync(file, JSON.stringify(done));
    return done;
}
const memBookAt = (segs, at) => ({ entries: Object.fromEntries(segs.filter((g) => g.to <= at).map((g, i) => [i, { key: g.keywords, content: `[${g.title}] ${g.content}`, order: 100 }])) });

// ---------- run ----------
const idx = method === 'vector' ? await vectorIndex() : null;
const segs = method === 'membooks' ? await memBook() : null;
const results = new Array(probes.length);
let next = 0;
async function worker() {
    while (next < probes.length) {
        const i = next++; const p = probes[i];
        const book = method === 'vector' ? await vectorBook(idx, p.at, p.q) : memBookAt(segs, p.at);
        const a = assemble(messages, p.at, p.q, book, card, s);
        const inWindow = a.windowStart <= p.src;
        const wiText = a.wi.injected.map((e) => e.content).join('\n');
        const promptText = [card, wiText, ...a.history.map((m) => m.text)].join('\n');
        const reply = await askProbe(a, card, s, charName);
        const answered = (!p.judgeOnly && hasNeedle(reply.text, p.needle)) || (await judge(s, p.fact ?? p.needle.join(' / '), p.q, reply.text));
        results[i] = { at: p.at, src: p.src, q: p.q, inWindow, wiTokens: a.wi.used, inBook: hasNeedle(wiText, p.needle), available: hasNeedle(promptText, p.needle), answered, overflow: a.wi.overflow, reply: reply.text };
    }
}
await Promise.all(Array.from({ length: 6 }, worker));
const old = results.filter((r) => !r.inWindow);
const pct = (xs, f) => (xs.length ? Math.round((100 * xs.filter(f).length) / xs.length) : null);
const summary = { method, story, setting, insert, probes: results.length, outOfWindow: old.length, availableOld: pct(old, (r) => r.available), answeredOld: pct(old, (r) => r.answered), avgWiTokens: Math.round(results.reduce((x, r) => x + r.wiTokens, 0) / results.length), maxWiTokens: Math.max(...results.map((r) => r.wiTokens)), overflows: results.filter((r) => r.overflow).length };
if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify({ settings: s, summary, results }, null, 1));
console.log(JSON.stringify(summary));
