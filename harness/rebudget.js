// Re-render a ledger to a budgeted book, with no model call: the canon is the
// ledger's, only the rendering changes (src/render.js).
//
//   node harness/rebudget.js <ledger.json> <chat.jsonl> --at <n> --out <book.json>
//        [--context 32000] [--response 1000]
// A directory of ledger-<n>.json snapshots (live-sim --snap-every) and --out <dir>
// re-renders every snapshot to book-<n>.json.

import fs from 'node:fs';
import { compile, extrasOf } from '../src/compile.js';
import { toBook } from '../src/build.js';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const [src, chatPath] = process.argv.slice(2);
const chat = fs.readFileSync(chatPath, 'utf8').split('\n').filter((l) => l.trim()).slice(1).map((l, id) => {
    const m = JSON.parse(l);
    return { id, name: m.name, isUser: !!m.is_user, text: m.mes };
});
const policy = { context: Number(arg('context', 32000)), response: Number(arg('response', 1000)) };
for (const k of ['maxShare', 'floorShare', 'maxTokens', 'storyShare']) if (arg(k)) policy[k] = Number(arg(k));

function canonOf(ledger) {
    return ledger.entities.map((e) => ({
        name: e.name, keys: [...e.keys], ...extrasOf(e),
        facts: e.facts.map((f) => ({ text: f.text, messages: [...f.messages], ...(f.section ? { section: f.section } : {}), ...(f.part ? { part: f.part } : {}), ...(f.weight ? { weight: f.weight } : {}) })),
        ...(e.quotes?.length ? { quotes: structuredClone(e.quotes) } : {}),
        caseSensitive: e.caseSensitive, cascade: e.cascade, throttle: e.throttle,
    }));
}

function one(ledgerPath, at, out) {
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const messages = chat.slice(0, at);
    const uids = new Map(ledger.entities.filter((e) => e.uid != null).map((e) => [e.name.toLowerCase(), e.uid]));
    const c = compile(canonOf(ledger), messages, { uids, nextUid: ledger.nextUid, timeline: ledger.timeline, render: policy });
    fs.writeFileSync(out, JSON.stringify(toBook(c.entries), null, 1));
    return c.budget;
}

if (fs.statSync(src).isDirectory()) {
    const outDir = arg('out');
    fs.mkdirSync(outDir, { recursive: true });
    for (const f of fs.readdirSync(src).filter((f) => /^ledger-\d+\.json$/.test(f))) {
        const at = Number(/(\d+)/.exec(f)[1]);
        const r = one(`${src}/${f}`, at, `${outDir}/book-${at}.json`);
        console.log(at, JSON.stringify(r));
    }
} else {
    console.log(JSON.stringify(one(src, Number(arg('at')), arg('out'))));
}
