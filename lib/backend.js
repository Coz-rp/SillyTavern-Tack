// How Tack asks the model for something between turns (the scene sheet, a chapter's notes).
//
// Local model: the request is the one SillyTavern just sent, plus the reply, plus one more turn holding an instruction.
// The backend has already read all of it but the instruction, so it reads only that, and on the player's next turn it
// steps back over those few hundred tokens instead of rereading the chat.
//
// Cloud model: every request is paid for in full (less whatever the provider's cache covers), so the request holds
// only what the question needs: the recent messages and the instruction. That is a few thousand tokens, not the chat.
//
// Only the player's own turns are kept (index.js decides, with lib/turn.js): another extension's request or a quiet
// generation would leave the backend holding something else, and the next question would be built on the wrong chat.
import { ctx, active, isTextCompletion, isChatCompletion, isLocal, chatSource, modelName, connectionKey } from './util.js';
import { replyStartFor } from './model.js';
import { turn, markOwn } from './turn.js';

// The last request SillyTavern really sent for the player:
//   { kind: 'tc' | 'cc', body, type, partial, conn }   partial: after a Continue, the reply as it stood before it went
//   on; conn: where it went (util.js connectionKey). The body names its backend and model, and SillyTavern's server
//   sends a request wherever its body says, so it is built on only while the player is still connected there.
let last = null;

const copy = (x) => JSON.parse(JSON.stringify(x));
const isOptions = (o) => o && typeof o === 'object';

/**
 * Text Completion: call from GENERATE_AFTER_DATA for the player's own turns. Keeps a plain copy: the live request can
 * carry things that cannot be cloned. `partial` is the reply's text before a Continue added to it.
 */
export function keepRequest(data, opts = {}) {
    if (opts === true) return;          // the 0.4 signature was (data, dryRun)
    if (!isOptions(opts)) opts = {};
    if (!active() || !data || typeof data.prompt !== 'string') return;
    const type = opts.type || 'normal';
    try { last = { kind: 'tc', body: copy(data), type, partial: type === 'continue' ? (opts.partial ?? null) : null, conn: connectionKey() }; } catch (e) { console.warn('[Tack] could not keep the request', e); }
}
/** Chat Completion: call from CHAT_COMPLETION_SETTINGS_READY, for the player's own turns only (never a quiet request). */
export function keepChatRequest(data, opts = {}) {
    if (!isOptions(opts)) opts = {};
    if (opts.quiet || !active() || !data || !Array.isArray(data.messages)) return;
    const type = opts.type || data.type || 'normal';
    if (type === 'quiet') return;
    try { last = { kind: 'cc', body: copy(data), type, partial: type === 'continue' ? (opts.partial ?? null) : null, conn: connectionKey() }; } catch (e) { console.warn('[Tack] could not keep the request', e); }
}

/** A request to build on, from the connection in use now: the same kind, backend or source, address, and model. */
export const hasRequest = () => !!last && last.kind === (isChatCompletion() ? 'cc' : 'tc') && last.conn === connectionKey();
export const lastPrompt = () => (last?.kind === 'tc' ? last.body.prompt : '');
export const lastMessages = () => (last?.kind === 'cc' ? last.body.messages : []);
/** Everything the last request sent, as text: what the quotes in an answer may come from. */
export const lastText = () => (last?.kind === 'tc' ? last.body.prompt : lastMessages().map(m => contentText(m.content)).join('\n'));
export function lastResponseTokens() {
    if (isChatCompletion()) return Number(ctx().chatCompletionSettings?.openai_max_tokens) || 0;
    const b = last?.body;
    return Number(b?.max_tokens ?? b?.max_new_tokens ?? b?.max_length) || 0;
}
export function forgetRequest() { last = null; }

export const contentText = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : '');

// ---------- the local backend's own counters ----------

/** Where the local backend answers, for reading its counters, or '' when there is none Tack can ask (not KoboldCpp, or cloud). */
export function backendRoot() {
    const c = ctx();
    if (!isLocal()) return '';
    let root = '';
    if (isTextCompletion() && c.textCompletionSettings?.type === 'koboldcpp') root = String(c.getTextGenServer?.() || '');
    else if (isChatCompletion()) root = String(c.chatCompletionSettings?.custom_url || '');
    return root.replace(/\/+$/, '').replace(/\/v1$/, '');
}

let perf = null;        // { key, promise }: KoboldCpp's counters for the latest reply

/**
 * Can this browser reach the backend itself, at the address SillyTavern's server uses? Only when the page runs on the
 * same machine as SillyTavern (a loopback page), when the backend is the machine that serves the page, or when both sit
 * on the same home network (the same private /24). A phone on a mesh VPN from another network would otherwise send
 * the request to whatever holds that address where the phone is (tack-audit M13). Never plain HTTP from an HTTPS page.
 */
function reachable(root) {
    try {
        const at = new URL(root);
        const page = globalThis.location;
        if (!page?.hostname) return true;
        if (page.protocol === 'https:' && at.protocol === 'http:') return false;
        const host = (h) => String(h || '').toLowerCase().replace(/\.$/, '');
        const loop = (h) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1?\]|::1?|0\.0\.0\.0)$/.test(host(h));
        const lan24 = (h) => {
            const m = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(host(h));
            if (!m) return null;
            const [a, b] = [Number(m[1]), Number(m[2])];
            const priv = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
            return priv ? `${m[1]}.${m[2]}.${m[3]}` : null;
        };
        if (loop(page.hostname)) return true;
        if (host(at.hostname) === host(page.hostname)) return true;
        const net = lan24(at.hostname);
        return !!net && net === lan24(page.hostname);
    } catch { return false; }
}

/**
 * KoboldCpp's counters for the reply that just finished (/api/extra/perf), read once per reply and shared by everyone
 * who wants them (Speed, and the token-rate measurement below). Call it right after the reply, before Tack or anyone
 * else sends the backend something else. Resolves to the raw answer, or null: not KoboldCpp, not answering, or Tack off.
 */
export function replyPerf() {
    if (!active()) return Promise.resolve(null);
    const root = backendRoot();
    if (!root || !reachable(root)) return Promise.resolve(null);
    const key = `${turn.seq()}|${root}`;
    if (perf?.key === key) return perf.promise;
    const promise = fetch(root + '/api/extra/perf', { signal: AbortSignal.timeout(3000) })
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null);
    perf = { key, promise };
    return promise;
}

// ---------- token counts ----------
// Characters per token on the loaded model, measured where the backend says how many tokens a prompt was (KoboldCpp).
// Gemma 4 came out near 4.3 in a real run. Otherwise a careful guess: 3.6 is a little low for English prose, so counts
// come out a little high, and marks are hit early rather than late.
let ratio = null;
export const charsPerToken = () => ratio || 3.6;
export const tokens = (text) => Math.ceil(String(text || '').length / charsPerToken());

/** Call right after a reply arrives, before anything else is sent to the backend. */
export async function measure() {
    if (!active() || !hasRequest()) return;
    const kept = last;
    const count = Number((await replyPerf())?.last_input_count);
    if (!(count > 0) || last !== kept) return;
    // Chat Completion: the backend lays the messages out in its own template, so the count covers a little more
    // text than the messages hold; close enough for marks
    const chars = kept.kind === 'tc' ? kept.body.prompt.length : kept.body.messages.reduce((n, m) => n + contentText(m.content).length, 0);
    const found = chars / count;
    if (found > 2 && found < 8) ratio = found;
}

// ---------- building a request ----------

const sub = (s) => ctx().substituteParams(String(s || ''));

/** One of the template's sequences, with its macros filled in the way SillyTavern does when the template asks for it. */
function part(ins, value, name) {
    let s = String(value || '');
    if (ins.macro) s = sub(s).replace(/{{name}}/gi, name || 'System');
    return s;
}
/** A turn of the player's, laid out the way SillyTavern lays out a message (formatInstructModeChat). */
function userTurn(ins, text) {
    const nl = ins.wrap ? '\n' : '';
    const name = ctx().name1;
    const prefix = part(ins, ins.input_sequence, name);
    const suffix = part(ins, ins.input_suffix, name) || nl;
    return [prefix, text + suffix].filter(Boolean).join(nl);
}
/** Where the model's answer starts, the way SillyTavern ends a prompt (formatInstructModePrompt). */
function answerCue(ins) {
    const nl = ins.wrap ? '\n' : '';
    const text = nl + part(ins, ins.last_output_sequence || ins.output_sequence, ctx().name2);
    return (ins.wrap ? text.trimEnd() : text) + nl;
}

/** Text Completion: the end of a request: the reply the model just wrote, then one more turn asking for something. */
export function tail(reply, instruction, opener = '') {
    const ins = ctx().powerUserSettings?.instruct || {};
    if (!ins.enabled) return `${reply}\n\n${instruction}\n\n${opener}`;
    // SillyTavern closes a reply with the output suffix right after its last word (a newline when the template has none)
    const close = part(ins, ins.output_suffix, ctx().name2) || (ins.wrap ? '\n' : '');
    return reply + close + userTurn(ins, instruction) + answerCue(ins) + opener;
}

/** Text Completion: a request that stands alone: one turn with a passage and an instruction. */
export function alone(passage, instruction) {
    const ins = ctx().powerUserSettings?.instruct || {};
    if (!ins.enabled) return `${passage}\n\n${instruction}\n\n`;
    return userTurn(ins, `${passage}\n\n${instruction}`) + answerCue(ins);
}

/**
 * What the model wrote that the kept request does not already end with. After a Continue, the request ended on the
 * unfinished reply, so only what the Continue added goes after it; otherwise the backend would read the start twice.
 */
function newPart(reply) {
    const partial = last?.partial;
    const text = String(reply || '');
    if (!partial) return text;
    if (text.startsWith(partial)) return text.slice(partial.length);
    const trimmed = partial.trimEnd();
    if (trimmed && text.startsWith(trimmed)) return text.slice(trimmed.length);
    return text;
}

/** Chat Completion: the kept messages to build on. After a Continue they ended on the unfinished reply (and maybe a nudge to go on); those go, and the whole reply follows. */
function chatBase() {
    const msgs = lastMessages();
    if (last?.partial == null) return msgs;
    const at = msgs.findLastIndex(m => m.role === 'assistant');
    return at >= 0 ? msgs.slice(0, at) : msgs;
}

const NOTE_TAKER = 'You keep notes on a story for its writer. You never continue the story. You answer only in the form you are given.';

/**
 * Ask the model one question between turns. Returns its answer as text.
 *   instruction  what to answer, and in what form
 *   reply        the reply the model just wrote (it ends the request on a local model)
 *   passage      what a stand-alone request needs to know: the recent story, as text
 *   standalone   true: always send the passage alone, never the whole chat (catching up on an old chat)
 *   grammar      a GBNF grammar, used on Text Completion
 */
export async function ask({ instruction, reply = '', passage = '', standalone = false, grammar = '', maxTokens = 320, signal }) {
    if (!hasRequest()) throw new Error('no request to build on yet');
    if (last.kind === 'tc') {
        const prompt = (standalone || !isLocal()) ? alone(passage, instruction) : lastPrompt() + tail(newPart(reply), instruction);
        return askText(noThinking(prompt), { grammar, maxTokens, signal });
    }
    const messages = (standalone || !isLocal())
        ? [{ role: 'system', content: NOTE_TAKER }, { role: 'user', content: `${passage}\n\n${instruction}` }]
        : [...chatBase(), { role: 'assistant', content: reply }, { role: 'user', content: instruction }];
    return askChat(messages, { maxTokens, signal });
}

/**
 * Text Completion: Gemma 4 and Qwen 3 think before answering unless the answer starts with an empty thinking block.
 * The player's replies get it (Speed adds it); these requests need it too, or a 31B writes its thinking into the
 * notes: a real run saved "Thinking Process" and "Wait" as people.
 */
function noThinking(prompt) {
    const at = String(prompt).replace(/\n+$/, '\n');
    const start = replyStartFor(at);
    return start ? at + start.text : prompt;
}

// What a Text Completion side request keeps from the player's request: where it goes, which model, how the model reads
// text, where it stops, and how much it holds. Everything else (samplers, bans, multi-swipe, end-of-text settings, JSON
// schemas) is the player's choice for the story, not for notes, so it is left out and the samplers below are sent.
const KEEP_TEXT = ['api_type', 'api_server', 'model', 'stop', 'stopping_strings', 'truncation_length', 'num_ctx', 'add_bos_token', 'skip_special_tokens', 'trim_stop', 'cache_prompt', 'provider', 'quantizations', 'allow_fallbacks'];
// Plain samplers, under every name the backends use for them. Each value turns its sampler off, except the low temperature.
const PLAIN_TEXT = {
    temperature: 0.2, temp: 0.2, top_p: 1, top_k: 0, min_p: 0, typical_p: 1, typical: 1, tfs: 1, top_a: 0,
    rep_pen: 1, repetition_penalty: 1, repeat_penalty: 1, frequency_penalty: 0, presence_penalty: 0,
    dry_multiplier: 0, xtc_probability: 0, mirostat_mode: 0, mirostat: 0, include_reasoning: false,
};

/** The message in a failed answer, shortened. SillyTavern answers a backend's failure with HTTP 200 and { error: true, status, response }. */
function failure(data) {
    const e = data?.error;
    return String(data?.response || (typeof e === 'string' ? e : e?.message) || data?.message || '').slice(0, 200);
}

async function askText(prompt, { grammar, maxTokens, signal }) {
    const body = { prompt, stream: false, ...PLAIN_TEXT, max_tokens: maxTokens, max_new_tokens: maxTokens, max_length: maxTokens, n_predict: maxTokens, num_predict: maxTokens };
    for (const k of KEEP_TEXT) if (last.body[k] !== undefined) body[k] = last.body[k];
    if (grammar) { body.grammar = grammar; body.grammar_string = grammar; }
    const r = await fetch('/api/backends/text-completions/generate', markOwn({ method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body), signal }));
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.error) throw new Error(`the backend answered ${data?.status ?? r.status}: ${failure(data)}`);
    // Ollama answers in `response`, and OpenRouter's Text Completion in `choices[0].message`: SillyTavern reads them all
    return String(ctx().extractMessageFromData(data, 'textgenerationwebui') ?? '');
}

// Thinking is never asked for here, and turned down where the connection asks for a lot of it. Models that always
// think (Gemini) spend part of the length on it, so a cloud request gets room for that.
const LOW_EFFORT = new Set(['none', 'minimal', 'min', 'low']);
// Chat Completion settings that belong to the story, not to a note: tools, web search (paid, on OpenRouter), pictures,
// the RP prefill (Claude would start the notes with it), the length of the prose, and samplers that steer the wording.
const DROP_CHAT = ['tools', 'tool_choice', 'json_schema', 'logit_bias', 'stop', 'logprobs', 'top_logprobs', 'max_completion_tokens',
    'enable_web_search', 'request_images', 'request_image_resolution', 'request_image_aspect_ratio', 'assistant_prefill', 'verbosity'];

async function askChat(messages, { maxTokens, signal }) {
    const body = { ...last.body, messages, stream: false, n: 1, temperature: 0.2, top_p: 1, frequency_penalty: 0, presence_penalty: 0, include_reasoning: false };
    for (const k of DROP_CHAT) delete body[k];
    if (body.reasoning_effort && !LOW_EFFORT.has(String(body.reasoning_effort))) body.reasoning_effort = 'low';
    body.max_tokens = isLocal() ? maxTokens : Math.max(maxTokens + 1700, 2048);
    // GPT-5 models take the length under another name
    if ('max_completion_tokens' in last.body) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; }
    const r = await fetch('/api/backends/chat-completions/generate', markOwn({ method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body), signal }));
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.error) throw new Error(`${chatSource()} answered ${data?.status ?? r.status}: ${failure(data)}`);
    return String(ctx().extractMessageFromData(data, 'openai') ?? '');
}

export { modelName };
