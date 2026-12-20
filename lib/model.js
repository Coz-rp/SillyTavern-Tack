// What model is loaded, read from the model's own file (tc-ux-design sections 1, 4, and 10 Phase A).
//
// KoboldCpp and llama.cpp hand out the chat template stored in the model file, and the context they were started
// with, at /props. SillyTavern's server passes that on (POST /api/backends/text-completions/props), so the browser
// never talks to the backend itself: a phone using SillyTavern over a mesh VPN would only reach its own localhost
// (tack-audit M13). The template decides the format, the empty thinking block, and how the model thinks; the file name
// is only a fallback (core/suzuka.js).
//
// Timing: on a new connection SillyTavern picks templates on its own first (a saved binding, then its own derivation
// when the "derive" switches are on). Tack reads after that has settled, so the two never overwrite each other
// (st-tc-internals.md section 9, step 1). It reads once per connection and keeps the answer per model; the format is
// kept per template hash.
//
// This only reads. It never calls a generate route and never changes a setting.
import { ctx, active, isTextCompletion, modelName } from './util.js';
import { markOwn } from './turn.js';
import { classifyTemplate, familyOfModel, sizeOfModel, replyStart } from '../core/suzuka.js';
import { familyRow } from '../core/rules.js';

/** The backends that hand out the model's template through SillyTavern's /props route. */
export const READS_TEMPLATE = ['koboldcpp', 'llamacpp'];
/** Milliseconds. Tests shorten them. */
export const timing = { settle: 300, wait: 2000, poll: 100, timeout: 5000 };

const answers = new Map();   // connection key -> facts
const asking = new Map();    // connection key -> promise of facts
const formats = new Map();   // template hash -> classifyTemplate's answer
let connectedAt = 0;         // when the connection last changed
let started = false;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Which model on which backend: the key the answers are kept under. */
function connection() {
    const c = ctx();
    const tc = c.textCompletionSettings || {};
    let server = '';
    try { server = String(c.getTextGenServer?.() || ''); } catch { /* no server for this type */ }
    return `${tc.type || ''}|${server}|${modelName()}`;
}

/** Can Tack read this model's template? Text Completion on KoboldCpp or llama.cpp, connected, Tack on. */
export const readsTemplate = () => active() && isTextCompletion() && READS_TEMPLATE.includes(ctx().textCompletionSettings?.type) && !!modelName();

/** Waits for SillyTavern's own template pick on a new connection: a moment, or its template hash while it reads one. */
async function settled() {
    const since = () => Date.now() - connectedAt;
    if (since() >= timing.wait) return;
    if (since() < timing.settle) await sleep(timing.settle - since());
    const pu = ctx().powerUserSettings || {};
    if (!(pu.instruct_derived || pu.context_derived || pu.context_size_derived)) return;
    while (since() < timing.wait && !ctx().powerUserSettings?.chat_template_hash) await sleep(timing.poll);
}

async function fetchProps() {
    const c = ctx();
    const tc = c.textCompletionSettings || {};
    let server = '';
    try { server = String(c.getTextGenServer?.() || ''); } catch { /* none */ }
    if (!server || !active()) return null;
    const body = { api_server: server, api_type: tc.type, model: tc.type === 'llamacpp' ? tc.llamacpp_model || undefined : undefined };
    try {
        const r = await fetch('/api/backends/text-completions/props', markOwn({
            method: 'POST',
            headers: c.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timing.timeout),
        }));
        if (!r.ok) return null;
        const d = await r.json();
        const n = Number(d?.default_generation_settings?.n_ctx ?? d?.n_ctx);
        return {
            template: typeof d?.chat_template === 'string' ? d.chat_template : '',
            hash: String(d?.chat_template_hash || ''),
            nCtx: n > 0 ? n : null,
            path: String(d?.model_path || ''),
        };
    } catch { return null; }
}

/** The name's family as a format, for the fallback: SillyTavern's template names, no thinking facts. */
function formatFromName(nameFamily) {
    const row = nameFamily ? familyRow(nameFamily.family) : null;
    if (!row) return null;
    return { family: row.family, label: row.label, short: null, instruct: row.instruct, context: row.context, reasoning: typeof row.reasoning === 'string' ? row.reasoning : null, cue: row.cue || '', noThinking: '', thinking: null, tokenizer: row.tokenizer ?? null, from: 'name' };
}

function factsFor(key, name, props) {
    let template = null;
    if (props?.template) {
        const h = props.hash || `text:${props.template.length}:${props.template.slice(0, 200)}`;
        if (!formats.has(h)) formats.set(h, classifyTemplate(props.template));
        template = formats.get(h);
    }
    const nameFamily = familyOfModel(name);
    const sized = sizeOfModel(name);
    const size = sized.total || sized.effective ? sized : sizeOfModel(props?.path);
    return {
        key, name, type: ctx().textCompletionSettings?.type || '',
        answered: !!props,                  // the backend answered /props
        hasTemplate: !!props?.template,     // and handed out a template
        template,                           // what the template says, or null (none, or a format Tack doesn't know)
        nameFamily,                         // what the file name says
        format: template || formatFromName(nameFamily),
        from: template ? 'template' : nameFamily ? 'name' : null,
        size, nCtx: props?.nCtx || null, hash: props?.hash || '',
    };
}

/**
 * What Tack knows about the loaded model, reading it if it hasn't yet. Resolves to null on Chat Completion, with Tack
 * off, or with no model connected. fresh: ask the backend again (the player pressed "Check again").
 */
export async function readModel({ fresh = false } = {}) {
    if (!active() || !isTextCompletion()) return null;
    const name = modelName();
    if (!name) return null;
    const key = connection();
    if (!readsTemplate()) {
        if (!answers.has(key)) answers.set(key, factsFor(key, name, null));
        return answers.get(key);
    }
    if (!fresh && answers.has(key)) return answers.get(key);
    if (asking.has(key)) return asking.get(key);
    const job = (async () => {
        await settled();
        if (!active()) return null;
        const facts = factsFor(key, name, await fetchProps());
        answers.set(key, facts);
        return facts;
    })().finally(() => asking.delete(key));
    asking.set(key, job);
    return job;
}

/** What Tack knows about the loaded model right now, without asking: null until it has been read. */
export function modelFacts() {
    if (!isTextCompletion() || !modelName()) return null;
    return answers.get(connection()) || null;
}

/**
 * What to add to the end of a Text Completion prompt so the reply starts the way the model was trained (core/suzuka.js
 * replyStart), from the model's template when Tack has read it, else from its name. For the player's replies and for
 * Tack's own requests alike.
 */
export function replyStartFor(prompt) {
    const c = ctx();
    return replyStart({ prompt, model: modelName(), instruct: c.powerUserSettings?.instruct, template: modelFacts()?.template || null });
}

/** Called when the connection changes: the next read waits for SillyTavern, then asks the backend again. */
export function connectionChanged() {
    connectedAt = Date.now();
    answers.delete(connection());
}

export function startModel() {
    if (started) return;
    started = true;
    const c = ctx();
    const ev = c.eventTypes;
    for (const n of ['ONLINE_STATUS_CHANGED', 'MAIN_API_CHANGED']) if (ev[n]) c.eventSource.on(ev[n], connectionChanged);
}

/** For tests: forget everything read. */
export function forgetModels() {
    answers.clear();
    asking.clear();
    formats.clear();
    connectedAt = 0;
}
