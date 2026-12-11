// Budgeted rendering (src/render.js): the book is sized to one roleplay turn.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { storyBudget, pickFacts, storySoFar, turnTokens, RENDER_DEFAULTS } from '../src/render.js';
import { compile, renderContent } from '../src/compile.js';
import { rosterForPassages, buildPrompt } from '../src/prompt.js';
import { estimateTokens } from '../src/budget.js';

const said = (n, words = 60) => Array.from({ length: n }, (_, id) => ({ id, name: id % 2 ? 'Sam' : 'Juno', isUser: id % 2 === 1, text: `Message ${id}. ${'word '.repeat(words)}` }));

test('budget: the floor while the whole story is in view, rising with what has left it, stopping at the ceiling', () => {
    const policy = { context: 32000, response: 1000 };
    const small = storyBudget(said(20), policy);
    assert.equal(small.windowStart, 0);
    assert.equal(small.budget, Math.round(32000 * RENDER_DEFAULTS.floorShare));
    const mid = storyBudget(said(400), policy);
    assert.ok(mid.windowStart > 0 && mid.budget > small.budget && mid.budget < mid.max, JSON.stringify(mid));
    const huge = storyBudget(said(3000), policy);
    assert.equal(huge.budget, huge.max);
    assert.equal(huge.max, Math.min(RENDER_DEFAULTS.maxTokens, Math.round(32000 * RENDER_DEFAULTS.maxShare)));
});

test('a capped entry keeps what the model weighed most, in its own order', () => {
    const facts = [
        { text: 'Anselm hums while he cooks.', messages: [5], section: 'personality', weight: 1 },
        { text: 'Anselm will not use cinnamon: it smells like the fire that burned his monastery.', messages: [6], section: 'personality', weight: 3 },
        { text: 'Anselm wears a patched apron.', messages: [7], section: 'appearance', weight: 1 },
    ];
    const e = { name: 'Brother Anselm', keys: ['Anselm'], facts };
    const cap = estimateTokens(renderContent({ ...e, facts: [facts[1]] })) + 2;
    const pick = pickFacts(e, cap, { windowStart: 100, count: 120 }, renderContent);
    assert.deepEqual(pick.facts.map((f) => f.weight), [3]);
    assert.equal(pick.dropped, 2);
});

test('the Story so far lists only scenes that have left the window, and folds the oldest when full', () => {
    const scenes = Array.from({ length: 30 }, (_, i) => ({ name: `Scene: Part ${i + 1}`, kind: 'scene', start: i * 10, when: 'later', line: `What happened in part ${i + 1}, at some length to fill the line.`, facts: [] }));
    assert.equal(storySoFar(scenes, 300, 0, 1000), '', 'nothing has left the window');
    const roomy = storySoFar(scenes, 300, 105, 1000);
    assert.match(roomy, /10\. Part 10/);
    assert.doesNotMatch(roomy, /Part 11\b/, 'scene 11 is still in view');
    const tight = storySoFar(scenes, 300, 295, 120);
    assert.ok(estimateTokens(tight) <= 160, tight);
    assert.match(tight, /Part 29/, 'the newest scene that left keeps its line');
});

test('a budgeted book stays inside its budget on the turns it was checked against', () => {
    const messages = said(600, 40).map((m) => ({ ...m, text: `${m.text} ${m.id % 3 ? 'Juno' : 'Kit'} ${m.id % 7 === 0 ? 'the reliquary' : ''}` }));
    const many = (who, n) => Array.from({ length: n }, (_, i) => ({ text: `${who} fact ${i}: ${'detail '.repeat(20)}`, messages: [i], section: 'history', weight: 2 }));
    const entities = [
        { name: 'Juno', keys: ['Juno'], main: true, facts: many('Juno', 80) },
        { name: 'Kit', keys: ['Kit'], main: true, facts: many('Kit', 60) },
        { name: 'Reliquary', keys: ['reliquary'], facts: many('Reliquary', 20) },
    ];
    const policy = { context: 16000, response: 1000 };
    const out = compile(entities, messages, { render: policy });
    const budget = out.budget.budget;
    const turns = [];
    for (let at = messages.length - 40; at < messages.length; at++) turns.push(turnTokens(out.entries, messages, at, 2));
    turns.sort((a, b) => a - b);
    assert.ok(turns[Math.floor(turns.length * 0.9)] <= budget, `p90 ${turns[Math.floor(turns.length * 0.9)]} over budget ${budget}`);
    assert.ok(out.entries.every((e) => e.preventRecursion), 'a budgeted entry never cascades');
});

test('an update shows the facts of entities the passages name, and lists the rest by name', () => {
    const known = [
        { name: 'Juno', keys: ['Juno'], facts: Array.from({ length: 20 }, (_, i) => ({ text: `Juno fact ${i}`, messages: [i] })) },
        { name: 'Bello', keys: ['Bello'], facts: [{ text: 'Bello keeps a ferret.', messages: [3] }] },
    ];
    const roster = rosterForPassages(known, 'Juno walks into the lab.');
    assert.match(roster, /Juno fact 19/);
    assert.doesNotMatch(roster, /Juno fact 0\b/, 'only the latest facts');
    assert.match(roster, /earlier facts kept, not shown/);
    assert.match(roster, /- Bello \(keys: Bello\)/);
    assert.doesNotMatch(roster, /ferret/);
});

test('the lean guide asks for a weight per fact and no minimum length', () => {
    const p = buildPrompt([{ id: 0, name: 'A', text: 'hi' }], 8000, { lean: true });
    assert.match(p.user, /"weight": 3 \| 2 \| 1/);
    assert.doesNotMatch(p.user, /at least 1,000 characters/);
});
