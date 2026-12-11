// Budgeted rendering: the book is sized to what one roleplay turn can afford.
//
// The roleplay prompt already shows the recent chat. What the book has to
// carry is the story that has scrolled out of that window, and it pays for it
// out of the same context. So the size of the book follows one number, the
// per-turn injection budget, and the budget follows the story:
//
//   window    = the newest messages that fit in what the roleplay context
//               leaves after the reply, the card and the book;
//   outside   = tokens of story older than the window;
//   budget    = floor + (max - floor) * min(1, outside / window), with
//               floor = 1% of the context and max = 15% of it (at most 12,000).
//
// A short chat that still fits in the window gets a small book; as the story
// outgrows the window the budget grows with it, gradually, and stops at the
// ceiling however long the story gets.
//
// Every entry then gets a cap from the budget: a main character's entry a
// fifth of it, a scene a tenth, anyone or anything else a fourteenth; the
// Story so far (the constant entry) up to three tenths. The ledger keeps
// every fact; an entry shows the facts that score best within its cap:
//   - what only the book can carry (every message it cites is outside the
//     window) over what the chat still shows;
//   - the concrete (numbers, names, quoted words) over the general;
//   - the latest over the earliest, so a changed state wins;
//   - relationships and looks over history, which the scenes carry.
// The Story so far lists only the scenes that have left the window; the
// oldest lines shrink to titles, then to one line, as it fills.
//
// Last, the book is checked the way SillyTavern will use it: on each of the
// latest turns, the entries whose keys are in the last two messages, plus the
// constant one. If the 90th percentile of those turns is over the budget,
// every cap shrinks in proportion and the book is rendered again.

import { estimateTokens as tok } from './budget.js';
import { keyRegex } from './match.js';

export const RENDER_DEFAULTS = Object.freeze({
    context: 32000, // the roleplay model's context window, in tokens
    response: 1000, // what the roleplay prompt reserves for the reply
    reserve: 2000, // the card, the system prompt and the rest of the preset
    floorShare: 0.01,
    maxShare: 0.15,
    maxTokens: 12000,
    scanDepth: 2,
});

const CAP_SHARE = { main: 0.2, scene: 0.1, other: 0.07, story: 0.3 };
/** Where each entry's cap starts before the budget check shrinks the ones that fire on expensive turns. */
const START_SHARE = { main: 0.3, scene: 0.2, other: 0.2 };
const CAP_FLOOR = { main: 100, scene: 60, other: 40, story: 120 };

const msgTokens = (m) => tok(m.text) + 4;

/** The window, the story outside it, and the per-turn budget. */
export function storyBudget(messages, policy = {}) {
    const p = { ...RENDER_DEFAULTS, ...policy };
    const max = Math.min(p.maxTokens, Math.round(p.context * p.maxShare));
    const floor = Math.round(p.context * p.floorShare);
    const room = Math.max(0, p.context - p.response - p.reserve - max);
    let used = 0;
    let windowStart = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
        const t = msgTokens(messages[i]);
        if (used + t > room) break;
        used += t;
        windowStart = i;
    }
    const outside = messages.slice(0, windowStart).reduce((x, m) => x + msgTokens(m), 0);
    // From the floor while the whole story is in view, rising in step with
    // the story outside the window, to the ceiling once that is as long as
    // the window itself.
    const budget = Math.round(floor + (max - floor) * Math.min(1, room ? outside / room : 1));
    return { budget, windowStart, outside, max, floor, window: room };
}

const SECTION_WEIGHT = { relationships: 3, appearance: 2.5, personality: 2, voice: 1.5, history: 1.5, what: 1.5, why: 1 };

/** How much a fact earns its place in a capped entry. */
export function factScore(f, { windowStart, count }) {
    const last = Math.max(...f.messages);
    const words = f.text.split(/\s+/).slice(1);
    // What the model said the fact is worth comes first; the rest only orders facts of equal weight.
    let s = 3 * (f.weight ?? 2) + 0.5 * (SECTION_WEIGHT[f.section] ?? 2);
    if (/\d/.test(f.text)) s += 1.5;
    if (words.some((w) => /^[A-Z][a-z]/.test(w))) s += 1;
    if (/["“'‘][^"”'’]{3,}["”'’]/.test(f.text)) s += 0.5;
    if (last < windowStart) s += 1;
    if (f.linked) s -= 4;
    s += count ? last / count : 0;
    return s;
}

/** The facts (and quotes) of one entity that fit in `cap` tokens, best first, kept in their own order. */
export function pickFacts(e, cap, ctx, renderContent) {
    const facts = e.facts ?? [];
    const ranked = facts.map((f, i) => ({ f, i, s: factScore(f, ctx) })).sort((a, b) => b.s - a.s || a.i - b.i);
    const quoteRoom = e.main ? (cap >= 600 ? 2 : cap >= 300 ? 1 : 0) : 0;
    const quotes = (e.quotes ?? []).slice(0, quoteRoom);
    const chosen = [];
    const render = (list, q) => renderContent({ ...e, facts: list.sort((a, b) => a.i - b.i).map((x) => x.f), quotes: q });
    for (const r of ranked) {
        const next = [...chosen, r];
        if (tok(render([...next], quotes)) <= cap) chosen.push(r);
    }
    // An entry never ships empty: its best fact goes in even over the cap.
    if (!chosen.length && ranked.length) chosen.push(ranked[0]);
    const q = tok(render([...chosen], quotes)) <= cap ? quotes : [];
    return { facts: chosen.sort((a, b) => a.i - b.i).map((x) => x.f), quotes: q, dropped: facts.length - chosen.length };
}

/** When a scene ends: the message before the next scene starts. */
function sceneEnds(scenes, count) {
    const starts = scenes.map((s) => s.start);
    return scenes.map((s, i) => (i + 1 < starts.length ? starts[i + 1] - 1 : count - 1));
}

/**
 * The Story so far: one line per scene that has left the window, in order.
 * Over its cap, the oldest lines shrink to their titles, then fold into one
 * "Earlier" line, which keeps its newest titles.
 */
export function storySoFar(scenes, count, windowStart, cap) {
    const sorted = [...scenes].sort((a, b) => a.start - b.start);
    const ends = sceneEnds(sorted, count);
    const gone = sorted.map((s, i) => ({ s, i, end: ends[i] })).filter((x) => x.end < windowStart);
    if (!gone.length) return '';
    const title = (s) => s.name.replace(/^Scene: /, '');
    const full = (x) => `${x.i + 1}. ${title(x.s)}${x.s.when ? ` (${x.s.when})` : ''}: ${x.s.line ?? x.s.facts?.[0]?.text ?? ''}`.trim();
    const short = (x) => `${x.i + 1}. ${title(x.s)}`;
    let lines = gone.map(full);
    const text = () => ['What has happened so far (older scenes, no longer in the recent chat):', ...lines].join('\n');
    for (let k = 0; k < gone.length && tok(text()) > cap; k++) lines[k] = short(gone[k]);
    if (tok(text()) > cap) {
        let folded = 0;
        while (folded < gone.length - 1 && tok(text()) > cap) {
            folded++;
            const kept = gone.slice(0, folded).map((x) => title(x.s));
            let earlier = kept;
            const line = () => `Earlier: ${earlier.join('; ')}.`;
            while (earlier.length > 1 && tok(line()) > cap / 3) earlier = earlier.slice(1);
            lines = [line(), ...gone.slice(folded).map((x, j) => lines[folded + j] ?? short(x))];
        }
    }
    return text();
}

/** SillyTavern's injection on a turn: constant entries, and keys in the last `depth` messages. */
export function turnTokens(entries, messages, at, depth) {
    const scan = messages.slice(Math.max(0, at - depth + 1), at + 1).map((m) => `${m.name}: ${m.text}`).join('\n');
    let t = 0;
    for (const e of entries) {
        if (e.disable) continue;
        if (e.constant || (e.key ?? []).some((k) => keyRegex(k, !!e.caseSensitive).test(scan))) t += tok(e.content ?? '');
    }
    return t;
}

/**
 * Renders every entry to the budget. `entities` are the shipped entities
 * (with uid), `scenes` the scene entities in the canon; `renderContent` the
 * plain renderer. Returns { contents: Map uid -> text, story: text, report }.
 */
export function renderBudgeted({ entities, scenes, messages, policy, renderContent, entryFor }) {
    const p = { ...RENDER_DEFAULTS, ...policy };
    const b = storyBudget(messages, p);
    const ctx = { windowStart: b.windowStart, count: messages.length };
    // A fact that names another entity is that entity's fact too: "they
    // scratched their initials into the pipe at junction 12-B in the Spindle"
    // belongs to the Spindle as much as to Juno. A place, an object or a minor
    // character shows the facts that name it (main characters and scenes are
    // named everywhere, and keep to their own).
    const linked = new Map();
    const pool = entities.flatMap((e) => (e.facts ?? []).map((f) => ({ f, owner: e })));
    for (const e of entities) {
        if (e.main || e.kind === 'scene' || !(e.keys ?? []).length) continue;
        const res = e.keys.map((k) => keyRegex(k, !!e.caseSensitive));
        const own = new Set((e.facts ?? []).map((f) => f.text.toLowerCase()));
        // Only what matters most is shared, and it ranks below the entry's own facts.
        const extra = pool.filter(({ f, owner }) => owner !== e && (f.weight ?? 2) >= 3 && !own.has(f.text.toLowerCase()) && res.some((re) => re.test(f.text))).map(({ f }) => ({ ...f, linked: true }));
        const seen = new Set();
        linked.set(e.uid, extra.filter((f) => !seen.has(f.text.toLowerCase()) && seen.add(f.text.toLowerCase())));
    }
    // Caps adapt to how often an entry fires. Every entry starts generous;
    // while the turns at the 90th percentile are over the budget, the entries
    // firing on the turns that are over shrink, and only those. An entry
    // that fires on most turns (a main character) pays for that; one that
    // fires now and then (a cook who hates cinnamon) keeps its detail.
    const from = Math.max(1, messages.length - 60);
    const sample = [];
    for (let at = from; at < messages.length; at++) sample.push(at);
    const scanAt = (at) => messages.slice(Math.max(0, at - p.scanDepth + 1), at + 1).map((m) => `${m.name}: ${m.text}`).join('\n');
    const scans = sample.map(scanAt);
    const fires = entities.map((e) => {
        const res = (e.keys ?? []).map((k) => keyRegex(k, !!e.caseSensitive));
        return scans.map((t) => res.some((re) => re.test(t)));
    });
    const fixed = sample.map((at) => turnTokens(entryFor({ contents: new Map(), story: '' }).filter((e) => e.content), messages, at, p.scanDepth));
    const kindOf = (e) => (e.kind === 'scene' ? 'scene' : e.main ? 'main' : 'other');
    const caps = entities.map((e) => Math.max(CAP_FLOOR[kindOf(e)], Math.round(b.budget * START_SHARE[kindOf(e)])));
    const storyShare = p.storyShare ?? CAP_SHARE.story;
    let storyCap = storyShare > 0 ? Math.max(CAP_FLOOR.story, Math.round(b.budget * storyShare)) : 0;
    const cache = new Map();
    const renderAt = (i) => {
        const k = `${i}:${caps[i]}`;
        if (!cache.has(k)) {
            const e = entities[i];
            const withLinked = linked.get(e.uid)?.length ? { ...e, facts: [...(e.facts ?? []), ...linked.get(e.uid)] } : e;
            const pick = pickFacts(withLinked, caps[i], ctx, renderContent);
            cache.set(k, { text: renderContent({ ...e, facts: pick.facts, quotes: pick.quotes }), dropped: pick.dropped });
        }
        return cache.get(k);
    };
    let out;
    for (let round = 0; round < 25; round++) {
        const rendered = entities.map((_, i) => renderAt(i));
        const contents = new Map(entities.map((e, i) => [e.uid, rendered[i].text]));
        const story = storyCap > 0 ? storySoFar(scenes, messages.length, b.windowStart, storyCap) : '';
        const cost = rendered.map((r) => tok(r.text));
        const storyT = story ? tok(story) : 0;
        const totals = sample.map((_, t) => fixed[t] + storyT + entities.reduce((x, _e, i) => x + (fires[i][t] ? cost[i] : 0), 0));
        const sorted = [...totals].sort((x, y) => x - y);
        const p90 = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0;
        out = { contents, story, report: { ...b, rounds: round + 1, p90, avg: Math.round(totals.reduce((x, y) => x + y, 0) / (totals.length || 1)), factsLeftOut: rendered.reduce((x, r) => x + r.dropped, 0) } };
        if (p90 <= b.budget) break;
        const over = totals.map((x) => x > b.budget);
        let shrunk = false;
        entities.forEach((e, i) => {
            if (!fires[i].some((f, t) => f && over[t])) return;
            const next = Math.max(CAP_FLOOR[kindOf(e)], Math.round(caps[i] * 0.8));
            if (next < caps[i] && cost[i] > CAP_FLOOR[kindOf(e)]) {
                caps[i] = next;
                shrunk = true;
            }
        });
        if (storyCap > 0 && storyT > CAP_FLOOR.story) {
            storyCap = Math.max(CAP_FLOOR.story, Math.round(storyCap * 0.85));
            shrunk = true;
        }
        if (!shrunk) break;
    }
    return out;
}
