// The token curve: what the book costs on every turn as the chat grows.
//
// A live run leaves book-<n>.json snapshots (live-sim --snap-every). Each
// turn of the chat is scanned against the book as it stood then (the latest
// snapshot at or before it), the way SillyTavern scans World Info, and the
// injected tokens are summed per stretch of the chat.
//
//   node harness/curve.js <chat.jsonl> <snapshot dir> [--every 25] [--context 75000] [--budget-pct 25] [--scan-depth 2]

import fs from 'node:fs';
import { loadChat, activate } from './memory.js';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const [chatPath, dir] = process.argv.slice(2);
const messages = loadChat(chatPath);
const every = Number(arg('every', 25));
const context = Number(arg('context', 75000));
const budgetTokens = Math.floor((context * Number(arg('budget-pct', 25))) / 100);
const depth = Number(arg('scan-depth', 2));
const snaps = fs.readdirSync(dir).map((f) => /^book-(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
const cache = new Map();
const bookAt = (n) => {
    const s = snaps.filter((x) => x <= n).pop();
    if (s == null) return null;
    if (!cache.has(s)) cache.set(s, JSON.parse(fs.readFileSync(`${dir}/book-${s}.json`, 'utf8')));
    return cache.get(s);
};
const rows = [];
for (let from = 0; from < messages.length; from += every) {
    const t = [];
    let over = 0;
    for (let at = Math.max(1, from); at < Math.min(messages.length, from + every); at++) {
        const book = bookAt(at);
        if (!book) {
            t.push(0);
            continue;
        }
        const r = activate(book, messages.slice(Math.max(0, at - depth + 1), at + 1), { budgetTokens, recursive: true });
        t.push(r.used);
        if (r.overflow) over++;
    }
    t.sort((a, b) => a - b);
    const book = bookAt(from + every - 1);
    const size = book ? Object.values(book.entries).reduce((x, e) => x + Math.ceil((e.content ?? '').length / 3.8), 0) : 0;
    rows.push({ upTo: Math.min(messages.length, from + every), avg: Math.round(t.reduce((x, y) => x + y, 0) / (t.length || 1)), p90: t[Math.floor(t.length * 0.9)] ?? 0, max: t[t.length - 1] ?? 0, overBudget: over, bookTokens: size, entries: book ? Object.keys(book.entries).length : 0 });
}
console.log(JSON.stringify(rows));
