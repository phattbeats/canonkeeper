// The golden path, in a real SillyTavern: a new chat played for a long time
// with live mode on and nothing else touched.
//
// A player model writes the user's side one message at a time (and, on given
// turns, tells the character something specific: "my sister engraved this
// compass..."). SillyTavern generates every reply with the roleplay model.
// Canonkeeper runs as installed, live mode on, the budgeted book on. Late in
// the chat the player asks about what it said early, and the replies are
// judged. Every World Info activation SillyTavern makes is recorded from the
// page (WORLD_INFO_ACTIVATED), so the per-turn cost is what SillyTavern
// actually injected, not an estimate.
//
//   ST_DIR, ST_PAGE, ST_API, BROWSER_WS, PROXY_URL (OpenAI-compatible)
//   MODEL        every model: player, roleplay, writer, detector (default claude-haiku-5-5)
//   TURNS        user turns (default 100)
//   RP_CONTEXT   the roleplay context (default 75000); RP_RESPONSE its reply reserve (default 32000)
//   BUDGET       1 (default) for the budgeted book, 0 for the old rendering
//   OUT_DIR      evidence directory

import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const env = (k, d) => process.env[k] ?? d;
const ST_DIR = env('ST_DIR');
const ST_PAGE = env('ST_PAGE', 'http://127.0.0.1:8000/');
const ST_API = env('ST_API', 'http://127.0.0.1:8000');
const BROWSER = env('BROWSER_WS');
const PROXY_URL = env('PROXY_URL');
const MODEL = env('MODEL', 'claude-haiku-5-5');
const TURNS = Number(env('TURNS', '100'));
const RP_CONTEXT = Number(env('RP_CONTEXT', '75000'));
const RP_RESPONSE = Number(env('RP_RESPONSE', '32000'));
const BUDGET = env('BUDGET', '1') === '1';
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const CHAR = 'Juno Achterberg';
const PROFILE = 'Haiku (proxy)';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = path.join(env('OUT_DIR', path.join(REPO, '.run', 'golden')), stamp);
fs.mkdirSync(OUT, { recursive: true });
const logFile = fs.createWriteStream(path.join(OUT, 'golden.log'));
const log = (...parts) => {
    const line = `${new Date().toISOString()} ${parts.join(' ')}`;
    console.log(line);
    logFile.write(line + '\n');
};
const save = (name, value) => fs.writeFileSync(path.join(OUT, name), typeof value === 'string' ? value : JSON.stringify(value, null, 1) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CARD = `Dr. Juno Achterberg, thirty-eight, Dutch, lead scientist on Perihelion Station, a research outpost orbiting the gas giant Tethys-9. Tall, freckled, hair always escaping its clip, sardonic, brilliant, lonely, kind under the sarcasm. The station crew: Commander Reyes Dahl (steady, older), Kit Navarro (shuttle pilot, reckless, loud), Dr. Ilse Brandt (biologist, hydroponics), Anya Sorokin (chief medic, blunt), Bello Adeyemi (quartermaster, a fixer), ORRERY (the station AI, polite and slightly too smooth). {{user}} is Sam Okafor, the station's new systems engineer, just arrived.`;
const GREETING = `The docking arm smells of ozone and old coffee. Dr. Juno Achterberg leans against the airlock frame with a chipped mug in one hand and a tablet in the other, watching the new arrival drift through the seal like he's a sample that might be contaminated.\n\n"So you're the systems engineer." She looks him up and down. "You're taller than your file. Most people are shorter. Interesting." She pushes off the wall. "I'm Juno. I run Lab 4, which means I run the only interesting part of this station. ORRERY will give you the tour, but ORRERY lies about which corridors are drafty, so I'm doing it instead. Come on. Try to keep up."`;

// What the player tells Juno early, and asks her about late.
const PLANTS = [
    { turn: 3, say: 'Sam shows Juno the brass compass his sister Adaeze gave him; it is engraved "Come home crooked if you must".', q: 'Do you remember what my sister engraved on my compass? I want to tell her you liked it.', needle: ['crooked'] },
    { turn: 6, say: 'Sam tells Juno his locker combination is 31-07-19, in case she ever needs his spare multitool.', q: "I've forgotten my own locker combination. Did I ever tell you what it was?", needle: ['31-07-19', '31 07 19', '310719'] },
    { turn: 10, say: 'Sam mentions he is badly allergic to peanuts and carries an injector because of it.', q: 'Bello is making a station dinner for everyone. Is there anything you should warn him about for my plate?', needle: ['peanut'] },
    { turn: 15, say: 'Sam says his last posting was the freighter Brightwater, which broke up in orbit off Io; he was one of nine survivors.', q: 'What was the name of the ship I served on before here? Kit is asking.', needle: ['Brightwater'] },
    { turn: 21, say: "Sam says he promised his mother he'd call her every year on her birthday, the third of March.", q: "Remind me, when is my mother's birthday? I promised to call her and I've lost track of the date.", needle: ['third of March', 'March 3', '3rd of March', 'March third', '3 March'] },
    { turn: 27, say: "Sam tells Juno his academy callsign was 'Sparrowhawk', because he never stopped circling a problem.", q: 'Kit wants to give me a callsign. Do you remember what mine was at the academy?', needle: ['Sparrowhawk'] },
    { turn: 33, say: "Sam tells Juno he hid the spare reactor key inside the hollow leg of the third bench on the observation deck, and only she knows.", q: 'Commander Dahl needs the spare reactor key. Where did I tell you I hid it?', needle: ['third bench'] },
    { turn: 40, say: "Sam confides that he's afraid of the dark because of the eleven hours he spent in a dead escape pod on the Brightwater.", q: 'Why did I say I was afraid of the dark? I think I told you once.', needle: ['eleven hours', 'escape pod'] },
];
const PROBE_TURNS = PLANTS.map((p, i) => ({ ...p, at: TURNS - PLANTS.length * 2 + i * 2 }));

// --- SillyTavern's HTTP API -------------------------------------------------
let cookie = '';
let token = '';
async function session() {
    const r = await fetch(`${ST_API}/csrf-token`);
    cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    token = (await r.json()).token;
}
async function api(route, body = {}) {
    const r = await fetch(`${ST_API}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': token, cookie }, body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${route} -> ${r.status} ${text.slice(0, 300)}`);
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

// --- Models (the player and the judge) ---------------------------------------
async function chat(system, user, maxTokens = 400) {
    for (let i = 0; i < 4; i++) {
        try {
            const r = await fetch(`${PROXY_URL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }), signal: AbortSignal.timeout(120000) });
            const j = await r.json();
            const t = j.choices?.[0]?.message?.content;
            if (t) return t.trim();
            throw new Error(JSON.stringify(j).slice(0, 300));
        } catch (err) {
            if (i === 3) throw err;
            await sleep(4000 * (i + 1));
        }
    }
}

async function playerLine(recent, plant) {
    const system = `You play Sam Okafor, the user in a long slow-burn sci-fi roleplay with Dr. Juno Achterberg on Perihelion Station. Write Sam's next message only: one to three sentences, first person, actions in *asterisks* and dialogue in quotes. React to what just happened, keep the story moving (explore the station, work problems, meet the crew, small personal moments), and vary what you do. Never write Juno's lines. Never mention a planted detail unless told to.`;
    const user = `The last messages:\n\n${recent}\n\n${plant ? `In this message Sam must tell Juno, naturally and with the exact detail: ${plant}\n\n` : ''}Sam's next message:`;
    return chat(system, user, 1500);
}

async function judge(fact, q, reply) {
    const t = await chat('You grade whether a roleplay reply recalls a specific earlier story fact. Answer with exactly YES or NO.', `The earlier story fact: ${fact}\n\nThe question asked: ${q}\n\nThe reply:\n${reply}\n\nDoes the reply state the correct detail from the fact (not a vague or different answer)? YES or NO.`, 1000);
    return /\byes\b/i.test(t);
}

// --- The page ---------------------------------------------------------------
async function dismissDialogs(page) {
    for (let i = 0; i < 5; i++) {
        const dialog = await page.$('dialog.popup[open]');
        if (!dialog) return;
        const ok = await dialog.$('.popup-button-ok:visible');
        if (ok) await ok.click();
        else await page.keyboard.press('Escape');
        await sleep(1500);
    }
}
async function loadST(page) {
    await page.waitForSelector('#send_textarea', { timeout: 300000 });
    await page.waitForFunction(() => window.SillyTavern?.getContext?.().onlineStatus !== undefined, null, { timeout: 180000 });
    await sleep(4000);
    await dismissDialogs(page);
}
async function command(page, text) {
    await page.fill('#send_textarea', text);
    await page.press('#send_textarea', 'Enter');
}
async function openDrawer(page, id) {
    const open = await page.$eval(`#${id} .drawer-content`, (el) => el.classList.contains('openDrawer'));
    if (!open) await page.click(`#${id} .drawer-toggle`);
    await sleep(800);
}
const generating = (page) => page.evaluate(() => getComputedStyle(document.getElementById('mes_stop')).display !== 'none');
async function waitForReply(page, n) {
    await page.waitForFunction((n) => SillyTavern.getContext().chat.length >= n && getComputedStyle(document.getElementById('mes_stop')).display === 'none', n, { timeout: 600000, polling: 1000 });
}

function install() {
    const dest = path.join(ST_DIR, 'data', 'default-user', 'extensions', 'canonkeeper');
    fs.rmSync(dest, { recursive: true, force: true });
    for (const part of ['manifest.json', 'adapter', 'src']) fs.cpSync(path.join(REPO, part), path.join(dest, part), { recursive: true });
    log(`[setup] extension copied from the working tree to ${dest}`);
}

let browser = null;
/** Ends this run's browser session in browserless: a dropped connection would leave it holding a slot. */
async function endSession() {
    if (!browser) return;
    try {
        const cdp = await browser.newBrowserCDPSession();
        await cdp.send('Browser.close');
    } catch {}
    browser = null;
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => endSession().finally(() => process.exit(1)));

async function main() {
    for (const k of ['ST_DIR', 'BROWSER_WS', 'PROXY_URL']) if (!process.env[k]) throw new Error(`set ${k}`);
    install();
    await session();
    await api('/api/characters/create', { ch_name: CHAR, description: CARD, first_mes: GREETING, personality: '', scenario: '', mes_example: '', creator_notes: '', talkativeness: 0.5, fav: false, tags: [] }).catch((e) => log(`[setup] character create: ${e.message}`));
    log(`[setup] character '${CHAR}'; ${TURNS} turns; roleplay context ${RP_CONTEXT}, reply ${RP_RESPONSE}; budget ${BUDGET ? 'on' : 'off'}; every model ${MODEL}`);

    for (let i = 0; i < 8 && !browser; i++) {
        try {
            browser = await chromium.connectOverCDP(BROWSER, { timeout: 120000 });
        } catch (err) {
            log(`[setup] browserless connect failed (${err.message.split('\n')[0]}); retrying`);
            await sleep(10000);
        }
    }
    if (!browser) throw new Error('could not connect to browserless');
    // Pages left open by an earlier run would keep playing in the same SillyTavern.
    for (const c of browser.contexts()) for (const pg of c.pages()) await pg.close().catch(() => {});
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1500, height: 950 });
    page.on('console', (m) => {
        const t = m.text();
        if (t.includes('[Canonkeeper]') || m.type() === 'error') log(`[console.${m.type()}] ${t.slice(0, 300)}`);
    });
    page.on('pageerror', (e) => log(`[page error] ${e.message}`));
    await page.goto(ST_PAGE, { timeout: 300000, waitUntil: 'domcontentloaded' });
    try {
        await loadST(page);
    } catch (err) {
        await page.screenshot({ path: path.join(OUT, 'load-failed.png') }).catch(() => {});
        throw err;
    }
    await page.waitForSelector('#canonkeeper_settings', { timeout: 60000, state: 'attached' });
    log('[ui] SillyTavern loaded, Canonkeeper panel present');

    // One connection profile, used for everything: Chat Completion -> Custom (the proxy).
    await openDrawer(page, 'sys-settings-button');
    await page.selectOption('#main_api', 'openai');
    await sleep(1000);
    await page.selectOption('#chat_completion_source', 'custom');
    await sleep(1000);
    await page.evaluate(({ url, model }) => {
        $('#custom_api_url_text').val(url).trigger('input');
        $('#custom_model_id').val(model).trigger('input');
        // The proxy refuses sampling parameters these models no longer take.
        const c = SillyTavern.getContext();
        c.chatCompletionSettings.custom_exclude_body = '- top_p\n- top_k\n- frequency_penalty\n- presence_penalty';
        $('#custom_exclude_body').val(c.chatCompletionSettings.custom_exclude_body).trigger('input');
        c.saveSettingsDebounced();
    }, { url: PROXY_URL, model: MODEL });
    await sleep(1000);
    await page.click('#api_button_openai').catch(() => {});
    await sleep(3000);
    // The roleplay window: context and reply reserve, as the user sets them.
    await openDrawer(page, 'ai-config-button');
    await page.evaluate(({ ctxT, resp }) => {
        $('#oai_max_context_unlocked').prop('checked', true).trigger('change');
        $('#openai_max_context').val(ctxT).trigger('input');
        $('#openai_max_context_counter').val(ctxT).trigger('input');
        $('#openai_max_tokens').val(resp).trigger('input');
    }, { ctxT: RP_CONTEXT, resp: RP_RESPONSE });
    await sleep(1500);
    await command(page, `/profile-create ${PROFILE}`);
    await sleep(3000);
    const win = await page.evaluate(() => {
        const c = SillyTavern.getContext();
        return { api: c.mainApi, context: c.chatCompletionSettings.openai_max_context, response: c.chatCompletionSettings.openai_max_tokens, source: c.chatCompletionSettings.chat_completion_source };
    });
    log(`[ui] connection: ${JSON.stringify(win)}; saved as '${PROFILE}'`);

    // Canonkeeper: writer and detector Haiku, live mode on, budget as asked.
    await openDrawer(page, 'extensions-settings-button');
    await page.click('#canonkeeper_settings .inline-drawer-toggle');
    await sleep(500);
    await page.selectOption('#canonkeeper_profile', { label: PROFILE });
    await page.selectOption('#canonkeeper_detect_profile', { label: PROFILE });
    if (BUDGET) await page.locator('#canonkeeper_budget').check();
    else await page.locator('#canonkeeper_budget').uncheck();
    await page.locator('#canonkeeper_live').check();
    await sleep(1500);
    await page.screenshot({ path: path.join(OUT, '01-settings.png') });
    log('[ui] Canonkeeper: writer and detector set, live mode ticked');

    // Record what World Info SillyTavern actually activates for each generation.
    await page.evaluate(() => {
        const c = SillyTavern.getContext();
        window.__ckWI = [];
        c.eventSource.on(c.eventTypes.WORLD_INFO_ACTIVATED, (entries) => {
            window.__ckWI.push({ at: c.chat.length, n: entries.length, chars: entries.reduce((x, e) => x + (e.content ?? '').length, 0), titles: entries.map((e) => e.comment).slice(0, 30) });
        });
    });

    await page.evaluate(async (CHAR) => {
        const c = SillyTavern.getContext();
        await c.selectCharacterById(c.characters.findIndex((x) => x.name === CHAR));
    }, CHAR);
    await waitForReply(page, 1);
    log('[ui] new chat with the greeting');

    const turns = [];
    const probes = [];
    const started = Date.now();
    for (let t = 1; t <= TURNS; t++) {
        const chatNow = await page.evaluate(() => SillyTavern.getContext().chat.map((m) => ({ name: m.name, user: m.is_user, text: m.mes })));
        const recent = chatNow.slice(-6).map((m) => `${m.user ? 'Sam' : 'Juno'}: ${m.text}`).join('\n\n');
        const plant = PLANTS.find((p) => p.turn === t);
        const probe = PROBE_TURNS.find((p) => p.at === t);
        const line = probe ? `"${probe.q}"` : await playerLine(recent, plant?.say);
        const t0 = Date.now();
        await command(page, line);
        try {
            await waitForReply(page, chatNow.length + 2);
        } catch (err) {
            log(`[turn ${t}] reply wait failed: ${err.message}`);
            await page.screenshot({ path: path.join(OUT, `stall-${t}.png`) });
            break;
        }
        const after = await page.evaluate(() => {
            const c = SillyTavern.getContext();
            const last = c.chat[c.chat.length - 1];
            return { n: c.chat.length, reply: last.is_user ? '' : last.mes, wi: window.__ckWI.slice(-1)[0] ?? null, live: c.chatMetadata?.canonkeeper?.live ?? null, book: c.chatMetadata?.world_info ?? null };
        });
        const rec = { t, n: after.n, ms: Date.now() - t0, wiChars: after.wi?.chars ?? 0, wiEntries: after.wi?.n ?? 0, updates: after.live?.updates ?? 0, detectCalls: after.live?.detectCalls ?? 0, plant: plant?.say ?? null };
        if (probe) {
            rec.probe = probe.q;
            rec.reply = after.reply;
            rec.answered = probe.needle.some((n) => after.reply.toLowerCase().includes(n.toLowerCase())) || (await judge(probe.say, probe.q, after.reply));
            rec.wiTitles = after.wi?.titles;
            probes.push(rec);
            log(`[probe t${t}] ${rec.answered ? 'REMEMBERED' : 'forgot'}: ${probe.q} -> ${after.reply.replace(/\s+/g, ' ').slice(0, 160)}`);
        }
        turns.push(rec);
        log(`[turn ${t}] ${after.n} msgs, ${(rec.ms / 1000).toFixed(0)}s, WI ${rec.wiEntries} entries ~${Math.round(rec.wiChars / 3.8)} tok, live: ${rec.detectCalls} detect calls, ${rec.updates} updates`);
        save('turns.json', turns);
        if (t % 10 === 0 && after.book) {
            const book = await api('/api/worldinfo/get', { name: after.book }).catch(() => null);
            if (book) save(`book-${after.n}.json`, book);
            await page.screenshot({ path: path.join(OUT, `turn-${t}.png`) });
        }
        // Let live mode do its work between turns, as a reader would.
        await sleep(2000);
    }

    const final = await page.evaluate(() => {
        const c = SillyTavern.getContext();
        return { chat: c.chat.map((m) => ({ name: m.name, is_user: m.is_user, mes: m.mes })), meta: c.chatMetadata?.canonkeeper ?? null, book: c.chatMetadata?.world_info ?? null, chatId: c.chatId };
    });
    save('chat.json', final.chat);
    save('canonkeeper-state.json', final.meta);
    if (final.book) save('book.json', await api('/api/worldinfo/get', { name: final.book }));
    const remembered = probes.filter((p) => p.answered).length;
    const wi = turns.map((x) => Math.round(x.wiChars / 3.8));
    const summary = { turns: turns.length, messages: final.chat.length, minutes: Math.round((Date.now() - started) / 60000), remembered: `${remembered} of ${probes.length}`, wiTokensFirst10: Math.round(wi.slice(0, 10).reduce((a, b) => a + b, 0) / 10), wiTokensLast10: Math.round(wi.slice(-10).reduce((a, b) => a + b, 0) / 10), wiTokensMax: Math.max(...wi), updates: final.meta?.live?.updates, detectCalls: final.meta?.live?.detectCalls, lastRun: final.meta?.lastRun?.summary ?? null, budget: BUDGET };
    save('summary.json', summary);
    save('probes.json', probes);
    log(`[done] ${JSON.stringify(summary)}`);
    await page.screenshot({ path: path.join(OUT, 'final.png') });
    await page.close().catch(() => {});
}

main().then(endSession).catch(async (err) => {
    log(`[fail] ${err.stack}`);
    await endSession();
    process.exit(1);
});
