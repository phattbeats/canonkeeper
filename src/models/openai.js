// A `generate` over an OpenAI-compatible chat endpoint (the Anthropic proxy
// SillyTavern uses). Node-only, for offline runs and the harness. A reply cut
// off at the output limit counts as no reply, as with the CLI.

export function openaiChat({ model, url }) {
    return async ({ system, user, maxTokens }) => {
        let last;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const t0 = Date.now();
                if (process.env.CK_DEBUG) process.stderr.write(`[model] ${model} call: ${system.length + user.length} chars in, max ${maxTokens}\n`);
                const r = await fetch(`${url.replace(/\/$/, '')}/chat/completions`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
                    signal: AbortSignal.timeout(15 * 60 * 1000),
                });
                const j = await r.json();
                const c = j.choices?.[0];
                if (!c) throw new Error(`no choice: ${JSON.stringify(j).slice(0, 500)}`);
                if (c.finish_reason === 'length') return '';
                (openaiChat.usage ??= []).push({ model, ...j.usage });
                if (process.env.CK_DEBUG) process.stderr.write(`[model] ${model} done in ${Date.now() - t0} ms: ${JSON.stringify(j.usage)} finish=${c.finish_reason}\n`);
                return c.message?.content ?? '';
            } catch (err) {
                last = err;
                if (process.env.CK_DEBUG) process.stderr.write(`[model] error: ${String(err).slice(0, 300)}\n`);
                await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
            }
        }
        throw last;
    };
}

/** The offline model: the proxy when CK_OPENAI_URL is set, else the Claude CLI. */
export async function offlineModel(model) {
    if (process.env.CK_OPENAI_URL) return openaiChat({ model, url: process.env.CK_OPENAI_URL });
    const { claudeCli } = await import('./claude-cli.js');
    return claudeCli({ model });
}
