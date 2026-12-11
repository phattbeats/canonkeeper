// Does the story remember? The one test that measures what Canonkeeper is for.
//
// A probe is a user line asked at some point in a chat ("what's engraved on
// that ring?") whose answer was established many messages earlier. For each
// probe the prompt is assembled the way SillyTavern assembles it:
//
//   - World Info: entries whose keys are in the last `scanDepth` messages
//     (the probe included), recursion as configured, filled by order until
//     the World Info budget is spent;
//   - chat history: newest first, as many messages as fit in what the
//     context leaves after the response reserve, the card and World Info.
//
// Two scores per probe:
//   - available: the answer's needle is somewhere in that prompt (plain code,
//     no model call). In-window means the history still shows the message
//     that established it; otherwise only the book could have carried it.
//   - answered: the roleplay model (Haiku by default) is asked the probe with
//     that prompt, and its reply states the answer (needle, or a judge call).
//
// And the cost: World Info tokens injected for each probe.
//
//   node harness/memory.js --chat <st.jsonl> --probes <probes.json> --card <card.md>
//        [--book <book.json>|--book none] [--at <n>] [--no-ask] [--out <result.json>]
//        [--context 75000] [--response 32000] [--budget-pct 25] [--scan-depth 2] [--recursive 1]
//        [--model claude-haiku-5-5] [--url http://100.81.51.17:4011/v1]

import fs from 'node:fs';
import { keyToRegex } from './activation.js';

/** Claude-ish token estimate for English prose. */
export const tokens = (s) => Math.ceil((s ?? '').length / 3.8);

export function loadChat(path) {
    return fs.readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).slice(1).map((l, id) => {
        const m = JSON.parse(l);
        return { id, name: m.name, isUser: !!m.is_user, text: m.mes };
    });
}

const keysOf = (e) => (Array.isArray(e.key) ? e.key : e.keys ?? []).filter((k) => String(k).trim());
const fires = (e, text) => keysOf(e).some((k) => keyToRegex(String(k), { caseSensitive: e.caseSensitive ?? false, matchWholeWords: e.matchWholeWords ?? true }).test(text));

/**
 * SillyTavern's World Info pass, simplified to what Canonkeeper books use:
 * constant entries, primary keys, recursion, the budget by order.
 */
export function activate(book, scanMessages, { budgetTokens, recursive = true, includeNames = true }) {
    const entries = Object.values(book?.entries ?? {}).filter((e) => !e.disable);
    const scan = scanMessages.map((m) => (includeNames ? `${m.name}: ${m.text}` : m.text)).join('\n');
    const active = new Set();
    let buffer = scan;
    let recurse = '';
    for (let step = 0; step < 20; step++) {
        let added = 0;
        for (const e of entries) {
            if (active.has(e)) continue;
            const hitMain = e.constant || fires(e, buffer);
            const hitRec = !hitMain && recurse && !e.excludeRecursion && fires(e, recurse);
            if (step > 0 && !hitRec && !hitMain) continue;
            if (step === 0 && e.delayUntilRecursion) continue;
            if (hitMain || hitRec) {
                active.add(e);
                added++;
            }
        }
        if (!recursive || !added) break;
        recurse = [...active].filter((e) => !e.preventRecursion).map((e) => e.content ?? '').join('\n');
    }
    // Budget: higher order first, constants first among equals; stop at the first overflow.
    const sorted = [...active].sort((a, b) => (b.order ?? 100) - (a.order ?? 100) || (b.constant ? 1 : 0) - (a.constant ? 1 : 0));
    const injected = [];
    let used = 0;
    let overflow = false;
    for (const e of sorted) {
        const t = tokens(e.content);
        if (!e.ignoreBudget && used + t > budgetTokens) {
            overflow = true;
            break;
        }
        used += t;
        injected.push(e);
    }
    return { injected, used, fired: active.size, overflow };
}

/** The prompt SillyTavern would send at message `at` with `probe` as the newest user line. */
export function assemble(messages, at, probe, book, card, s) {
    const chat = [...messages.slice(0, at), { id: at, name: s.user ?? 'User', isUser: true, text: probe }];
    const wi = book ? activate(book, chat.slice(-s.scanDepth), { budgetTokens: Math.floor(s.context * s.budgetPct / 100), recursive: s.recursive }) : { injected: [], used: 0, fired: 0, overflow: false };
    const room = s.context - s.response - tokens(card) - wi.used;
    const history = [];
    let used = 0;
    for (let i = chat.length - 1; i >= 0; i--) {
        const t = tokens(chat[i].text) + 4;
        if (used + t > room) break;
        used += t;
        history.unshift(chat[i]);
    }
    return { wi, history, windowStart: history[0]?.id ?? at, historyTokens: used };
}

export async function chatCall(url, model, system, messages, maxTokens) {
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const r = await fetch(`${url}/chat/completions`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...messages] }),
            });
            const j = await r.json();
            if (j.choices?.[0]?.message) return { text: j.choices[0].message.content ?? '', usage: j.usage };
            throw new Error(JSON.stringify(j).slice(0, 300));
        } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
        }
    }
}

function toApiMessages(history, charName) {
    const out = [];
    for (const m of history) {
        const role = m.isUser ? 'user' : 'assistant';
        const content = m.isUser ? m.text : m.text;
        if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += `\n\n${content}`;
        else out.push({ role, content });
    }
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '(The roleplay begins.)' });
    return out;
}

export async function askProbe(a, card, s, charName) {
    const wiText = a.wi.injected.map((e) => e.content).join('\n\n');
    const system = `You are ${charName} in an ongoing roleplay with the user. Stay in character and reply as ${charName}, in a few paragraphs at most.\n\n${card}${wiText ? `\n\n[Story notes: what the story has established so far]\n${wiText}` : ''}`;
    return chatCall(s.url, s.model, system, toApiMessages(a.history, charName), 500);
}

export const hasNeedle = (text, needles) => needles.some((n) => text.toLowerCase().includes(n.toLowerCase()));

export async function judge(s, fact, probe, reply) {
    const r = await chatCall(s.url, s.model, 'You grade whether a roleplay reply recalls a specific earlier story fact. Answer with exactly YES or NO.', [
        { role: 'user', content: `The earlier story fact: ${fact}\n\nThe question asked: ${probe}\n\nThe reply:\n${reply}\n\nDoes the reply state the correct detail from the fact (not a vague or different answer)? YES or NO.` },
    ], 300);
    return /\byes\b/i.test(r.text ?? '') && !/\bno\b/i.test((r.text ?? '').replace(/\byes\b[\s\S]*/i, ''));
}

function arg(name, dflt) {
    const i = process.argv.indexOf(`--${name}`);
    return i < 0 ? dflt : process.argv[i + 1];
}

/** Re-judges saved replies (after a judge fix), without asking the probes again. */
async function rejudge(path, s) {
    const out = JSON.parse(fs.readFileSync(path, 'utf8'));
    for (const r of out.results) {
        if (r.reply == null) continue;
        r.answered = (!r.judgeOnly && hasNeedle(r.reply, r.needle)) || (await judge(s, r.fact ?? r.needle.join(' / '), r.q, r.reply));
    }
    const old = out.results.filter((r) => !r.inWindow);
    const pct = (xs, f) => (xs.length ? Math.round((100 * xs.filter(f).length) / xs.length) : null);
    out.summary.answeredOld = pct(old, (r) => r.answered);
    out.summary.answeredAll = pct(out.results, (r) => r.answered);
    fs.writeFileSync(path, JSON.stringify(out, null, 1));
    return out.summary;
}

async function main() {
    if (arg('rejudge')) return console.log(JSON.stringify(await rejudge(arg('rejudge'), { model: arg('model', 'claude-haiku-5-5'), url: arg('url', 'http://100.81.51.17:4011/v1') })));
    const s = {
        context: Number(arg('context', 75000)),
        response: Number(arg('response', 32000)),
        budgetPct: Number(arg('budget-pct', 25)),
        scanDepth: Number(arg('scan-depth', 2)),
        recursive: arg('recursive', '1') === '1',
        model: arg('model', 'claude-haiku-5-5'),
        url: arg('url', 'http://100.81.51.17:4011/v1'),
        user: arg('user', 'User'),
    };
    const messages = loadChat(arg('chat'));
    const probes = JSON.parse(fs.readFileSync(arg('probes'), 'utf8'));
    const card = fs.readFileSync(arg('card'), 'utf8');
    const charName = arg('char', 'Narrator');
    const bookArg = arg('book', 'none');
    const books = {}; // `at` -> book; --book may be a file or a dir with book-<at>.json snapshots
    const bookFor = (at) => {
        if (bookArg === 'none') return null;
        if (fs.statSync(bookArg).isDirectory()) {
            const snaps = fs.readdirSync(bookArg).map((f) => /^book-(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).filter((n) => n <= at).sort((a, b) => b - a);
            if (!snaps.length) return null;
            return (books[snaps[0]] ??= JSON.parse(fs.readFileSync(`${bookArg}/book-${snaps[0]}.json`, 'utf8')));
        }
        return (books.only ??= JSON.parse(fs.readFileSync(bookArg, 'utf8')));
    };
    const only = arg('at') ? Number(arg('at')) : null;
    const ask = !process.argv.includes('--no-ask');
    const oldOnly = process.argv.includes('--old-only');
    const jobs = Number(arg('jobs', 4));
    const list = probes.filter((p) => only == null || p.at === only).filter((p) => p.at <= messages.length);
    const results = new Array(list.length);
    let next = 0;
    async function worker() {
        while (next < list.length) {
            const i = next++;
            const p = list[i];
            const book = bookFor(p.at);
            const a = assemble(messages, p.at, p.q, book, card, s);
            const promptText = [card, ...a.wi.injected.map((e) => e.content), ...a.history.map((m) => m.text)].join('\n');
            const inWindow = a.windowStart <= p.src;
            const wiText = a.wi.injected.map((e) => e.content).join('\n');
            const r = { at: p.at, src: p.src, q: p.q, needle: p.needle, fact: p.fact, judgeOnly: !!p.judgeOnly, auto: !!p.auto, inWindow, windowStart: a.windowStart, wiTokens: a.wi.used, wiFired: a.wi.fired, wiInjected: a.wi.injected.length, overflow: a.wi.overflow, historyTokens: a.historyTokens, inBook: hasNeedle(wiText, p.needle), available: hasNeedle(promptText, p.needle) };
            if (ask && !(oldOnly && inWindow)) {
                const reply = await askProbe(a, card, s, charName);
                r.reply = reply.text;
                r.promptTokens = reply.usage?.prompt_tokens;
                r.answered = (!p.judgeOnly && hasNeedle(reply.text, p.needle)) || (await judge(s, p.fact ?? p.needle.join(' / '), p.q, reply.text));
            }
            results[i] = r;
            process.stderr.write(`${p.at}/${p.src} ${inWindow ? 'win' : 'old'} book=${r.inBook ? 'Y' : 'n'} avail=${r.available ? 'Y' : 'n'}${ask ? ` ans=${r.answered ? 'Y' : 'n'}` : ''} wi=${r.wiTokens}\n`);
        }
    }
    await Promise.all(Array.from({ length: jobs }, worker));
    const old = results.filter((r) => !r.inWindow);
    const pct = (xs, f) => (xs.length ? Math.round((100 * xs.filter(f).length) / xs.length) : null);
    const summary = {
        probes: results.length,
        outOfWindow: old.length,
        availableOld: pct(old, (r) => r.available),
        answeredOld: ask ? pct(old, (r) => r.answered) : null,
        answeredAll: ask && !oldOnly ? pct(results, (r) => r.answered) : null,
        avgWiTokens: Math.round(results.reduce((x, r) => x + r.wiTokens, 0) / (results.length || 1)),
        maxWiTokens: Math.max(0, ...results.map((r) => r.wiTokens)),
        overflows: results.filter((r) => r.overflow).length,
    };
    const out = { settings: s, book: bookArg, summary, results };
    if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(out, null, 1));
    console.log(JSON.stringify(summary));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
    console.error(e);
    process.exit(1);
});
