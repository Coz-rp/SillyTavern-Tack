// Suzuka: says how much of the prompt was new to the model each turn and what caused the rest, and starts each Text
// Completion reply the way the model was trained. The Setup row (pieces/setup.js) is drawn with hers. She never calls
// the model.
//
// What counts as the player's turn comes from lib/turn.js: other extensions' generateRaw and quiet generations fire the
// same prompt events, and are never compared as a turn (tack-audit H3).
import { diagnose, explain, readPerf, familyOfModel, listWords } from '../core/suzuka.js';
import { SUBSCRIPTION_HOSTS } from '../core/rules.js';
import { active, ctx, esc, num, isTextCompletion, isLocal, modelName, contextSize, billing } from '../lib/util.js';
import { contentText, charsPerToken, replyPerf, lastResponseTokens } from '../lib/backend.js';
import { turn, isOwnRequest } from '../lib/turn.js';
import { modelFacts, replyStartFor } from '../lib/model.js';
import * as setup from './setup.js';
import * as mcqueen from './mcqueen.js';
import * as cozzene from './cozzene.js';

export const id = 'suzuka';
export const name = 'Suzuka';
export const role = 'Speed';
export const icon = 'fa-gauge-high';
export const help = [
    "Shows how much of the chat the AI had to reread to write this reply. Less rereading means faster replies on your own computer and cheaper ones on paid models.",
    "If something made it reread everything, this says what, and how to fix it.",
];

const state = {
    pending: null,     // pieces of the prompt being built
    last: null,        // the last prompt really sent
    lastKey: null,     // which chat it belongs to
    turn: null,        // { finding, perf, billing } for the last turn
    streak: {},        // cause -> turns in a row
    side: [],          // requests other tools sent to a local model since the last turn
    expectOwn: false,  // the player's own request for this turn is about to leave
    pendingCC: null,   // Chat Completion: the last prompt built in this turn, compared once the player's request leaves
};
let redraw = () => {};

// ---------- noticing other tools' own requests ----------
// Some extensions send the model a prompt of their own between turns. A local backend holds one prompt at a time, so
// that replaces the chat it had read. SillyTavern has no event for these, so this reads requests to its generation
// routes as they leave the page. The request goes out unchanged. Tack's own requests are tagged (lib/turn.js markOwn),
// and the player's turn is the first request after the turn's request was built.
const GENERATE_ROUTE = /\/api\/backends\/(text-completions|kobold|chat-completions)\/generate/;

// Tack's own folder, wherever it was installed: from a repository URL it takes the repository's name (tack-audit M12)
const OWN_FOLDER = (() => {
    try { return decodeURIComponent(new URL('..', import.meta.url).pathname.split('/').filter(Boolean).pop() || ''); } catch { return ''; }
})();
// SillyTavern's own extensions, by folder
const BUILT_IN = {
    memory: 'Summarize', vectors: 'Vector Storage', 'stable-diffusion': 'Image Generation', expressions: 'Character Expressions',
    'quick-reply': 'Quick Replies', translate: 'Chat Translation', tts: 'TTS', caption: 'Image Captioning', gallery: 'Gallery',
};

/** Which extension a request came from, from the call stack, or null when the stack names none. */
export function whoCalled(stack) {
    const found = [...String(stack || '').matchAll(/\/scripts\/extensions\/(third-party\/)?([^/\s:?#]+)\//g)]
        .map(m => ({ third: !!m[1], folder: decodeURIComponent(m[2]) }))
        .filter(n => n.folder !== OWN_FOLDER && !/^(tack|outrider)$/i.test(n.folder))
        // innermost call first: extensions that wrap fetch sit near the top, the one that started the request is deepest
        .pop();
    if (!found) return null;
    if (!found.third) return BUILT_IN[found.folder] || found.folder;
    return found.folder.replace(/^(Extension-|SillyTavern-|ST-)/i, '');
}

const flatten = (messages) => (messages || []).map(m => `<${m.role}>\n${contentText(m.content)}`).join('\n');

function noteRequest(input, init) {
    const url = typeof input === 'string' ? input : String(input?.url ?? '');
    if (!GENERATE_ROUTE.test(url) || isOwnRequest(init)) return;
    if (state.expectOwn) { state.expectOwn = false; return; }
    if (!active() || !isLocal() || typeof init?.body !== 'string') return;
    const body = JSON.parse(init.body);
    const prompt = typeof body?.prompt === 'string' ? body.prompt : Array.isArray(body?.messages) ? flatten(body.messages) : null;
    const chat = state.last?.prompt;
    // a request that only adds to the end of the chat costs nothing extra
    const cheap = typeof prompt !== 'string' || !chat || prompt === chat || prompt.startsWith(chat.slice(0, Math.floor(chat.length * 0.9)));
    // a caller the stack doesn't name still counts: Firefox drops async frames, and SillyTavern's own /gen has none (M12)
    if (!cheap) state.side.push({ who: whoCalled(new Error().stack), chars: prompt.length });
}

function watchRequests() {
    const g = globalThis;
    if (typeof g.fetch !== 'function' || g.fetch.__tackSide) return;
    const original = g.fetch;
    const watching = function (input, init) {
        try { noteRequest(input, init); } catch { /* never get in the way of the request */ }
        return original.apply(this, arguments);
    };
    watching.__tackSide = true;
    g.fetch = watching;
}

// ---------- watching the prompt ----------

/** A prompt event that belongs to the player's own turn: the turn runs, its request hasn't left, and it isn't quiet. */
const playersPrompt = () => turn.inTurn() && !turn.sent() && !turn.isDry() && turn.type() !== 'quiet';

const clean = (x) => String(x || '').replace(/\r/g, '');
const injections = () => {
    const out = {};
    for (const [key, p] of Object.entries(ctx().extensionPrompts || {})) if (p?.value) out[key] = String(p.value);
    return out;
};

/** Text Completion: the pieces of the prompt, before SillyTavern joins them. */
function onBeforeCombine(data) {
    if (!active() || !data || !playersPrompt()) return;
    state.pending = {
        char: data.char,
        parts: {
            main: data.main, worldInfoBefore: data.worldInfoBefore, description: data.description, personality: data.personality,
            scenario: data.scenario, worldInfoAfter: data.worldInfoAfter, persona: data.persona, mesExamples: data.mesExmString,
        },
        // Text placed at a depth is a message of its own in Text Completion, flagged `injected` (script.js, tack-audit M8)
        messages: (data.finalMesSend || []).map(m => ({ text: clean(m.message), injected: (m.extensionPrompts || []).map(clean), inj: !!m.injected })),
        injections: injections(),
    };
}

function onAfterCombine(data) {
    if (!data || data.dryRun || !state.pending || !playersPrompt()) return;
    const snap = { ...state.pending, prompt: String(data.prompt || '') };
    state.pending = null;
    compare(snap);
}

/**
 * Chat Completion: the finished messages. The pieces are taken from the card, so a change in them can be named.
 * Another extension's generateRaw fires this event too, with no start of its own, so it can come inside the player's
 * turn (a Quick Reply run on the player's message, or a prompt interceptor). Only the last prompt built before the
 * player's own request leaves (the tracker's 'sent') is the player's, so it is kept here and compared then.
 */
function onChatPromptReady(data) {
    if (!active() || !data || data.dryRun || !playersPrompt()) return;
    const c = ctx();
    const messages = data.chat || [];
    const ch = c.characters?.[c.characterId];
    const sub = (t) => clean(c.substituteParams(String(t || '')));
    const firstChat = messages.findIndex(m => m.role === 'user' || m.role === 'assistant');
    const prompt = flatten(messages);
    state.pendingCC = {
        systemAfterChat: firstChat < 0 ? 0 : messages.slice(firstChat).filter(m => m.role === 'system').length,
        snap: {
            char: ch?.name,
            parts: { description: sub(ch?.description), personality: sub(ch?.personality), scenario: sub(ch?.scenario), persona: sub(c.powerUserSettings?.persona_description) },
            // only the messages that were sent: one that dropped off the start is how a full context shows
            messages: c.chat.filter(m => !m.is_system).map(m => ({ text: clean(m.mes).trim(), injected: [] })).filter(m => m.text && prompt.includes(m.text)),
            injections: injections(),
            prompt,
        },
    };
}

/** The player's own Chat Completion request left: its prompt is the last one built. */
function onChatSent() {
    const p = state.pendingCC;
    state.pendingCC = null;
    if (!p || !active()) return;
    setup.noteSystemAfterChat(p.systemAfterChat);
    compare(p.snap);
}

const cap = (s) => String(s || '').replace(/^./, x => x.toUpperCase());

/**
 * Which chat a prompt belongs to. In a group, SillyTavern changes the character to the speaking member every turn, so
 * the group is the key there; otherwise every change of speaker would start over (tack-audit M7).
 */
function chatKey() {
    const c = ctx();
    const chat = c.getCurrentChatId?.() ?? '';
    return c.groupId != null && c.groupId !== '' ? `group|${c.groupId}|${chat}` : `char|${c.characterId ?? ''}|${chat}`;
}

function compare(snap) {
    if (!active()) return;
    const c = ctx();
    const key = chatKey();
    snap.type = turn.type();
    const prev = state.lastKey === key ? state.last : null;
    const rate = charsPerToken();
    const d = diagnose(prev, snap, { group: c.groupId != null && c.groupId !== '', contextTokens: contextSize(), responseTokens: lastResponseTokens(), charsPerToken: rate });
    state.last = snap;
    state.lastKey = key;
    const side = state.side.splice(0);
    const cut = mcqueen.takeCutFlag();
    if (!d) { state.turn = null; redraw(); return; }
    const cutWhy = cut && d.wasted ? (cut in CUT_WHY ? cut : 'cut') : null;
    if (cutWhy) { d.cause = 'memory_cut'; d.wasted = false; }
    else if (side.length) {
        const who = [...new Set(side.map(s => s.who).filter(Boolean))];
        if (side.some(s => !s.who)) who.push('another extension or SillyTavern');
        d.cause = 'side_request'; d.detail = cap(listWords(who)); d.wasted = true; d.rereadChars = d.total;
    }

    const pays = billing(SUBSCRIPTION_HOSTS);
    const finding = explain(d, { billing: pays });
    // what changed Memory's notes: a cut is not the only thing that does (an edit, a dropped chapter, the switch). The
    // sentence keeps core/suzuka.js's ending ("so the AI reread the chat this once...") and names the real change.
    const so = finding.text.indexOf(', so ');
    if (cutWhy && cutWhy !== 'cut' && so > 0) finding.text = CUT_WHY[cutWhy] + finding.text.slice(so);
    // Memory can't help a full context while another tool keeps the chat's memory, when the room is too small for it,
    // or while the chat waits for Catch up
    if (d.cause === 'context_full') {
        const other = mcqueen.resting?.(), fit = mcqueen.fit?.();
        const room = other ? null : mcqueen.roomStateNow?.();
        if (other) finding.tip = `${other.name} keeps this chat's memory, so Tack's Memory is resting. A larger context only delays this.`;
        else if (fit && !fit.works) finding.tip = 'Your preset and card leave too little room for Tack\'s Memory to help. A larger context size or a lighter preset fixes this.';
        else if (room === 'small') finding.tip = 'The newest messages are too long for Tack\'s Memory to make enough room. A larger context size fixes this.';
        else if (room === 'behind') finding.tip = 'Press Catch up under Memory to save the old part of this chat as chapters. After that, Memory moves old messages out in one block at a time, so the replies after it stay fast.';
    }
    // Measured on Gemma 4 31B: when the change sits far back, KoboldCpp rereads about 2,000 tokens more than the
    // changed part (its sliding-window cache has to step back further), and it reports no count Tack could read.
    const deep = d.cause === 'memory_cut' || (d.wasted && d.cause !== 'side_request');
    const family = modelFacts()?.format?.family || familyOfModel(modelName())?.family;
    if (pays === 'local' && deep && family === 'gemma4') {
        finding.extra = 'On Gemma 4, the backend rereads about 2,000 tokens more than this when the change is far back.';
    }
    finding.rereadChars = d.rereadChars;
    finding.rereadTokens = Math.round(d.rereadChars / rate);
    finding.totalTokens = Math.round(d.total / rate);
    for (const k of Object.keys(state.streak)) if (k !== finding.cause) delete state.streak[k];
    finding.streak = state.streak[finding.cause] = (state.streak[finding.cause] || 0) + 1;
    state.turn = { finding, perf: null, billing: pays, seq: turn.seq() };
    if (!finding.ok) cozzene.react('worried', 'Lost time! Check Speed.');
    else if (finding.cause === 'memory_cut') cozzene.react('happy', 'Chapter saved!');
    else cozzene.react('happy', finding.cause === 'tail' || finding.cause === 'same' ? 'Fast lap! Nothing reread.' : 'Nice run!');
    redraw();
}

/** How Speed names what changed Memory's notes (pieces/mcqueen.js takeCutFlag). A cut keeps core/suzuka.js's own sentence. */
const CUT_WHY = {
    cut: null,
    edited: 'Your edit to a chapter changed Memory\'s notes',
    dropped: 'Memory dropped a chapter whose last message is gone, with any after it',
    switch: 'Tack was turned on again',
    fresh: 'You asked for a fresh start',
    undo: 'You undid the fresh start',
};

// MESSAGE_RECEIVED that is not a reply the model just wrote: /sendas and /sys, a greeting, an image from an extension
const NOT_A_REPLY = new Set(['command', 'first_message', 'extension']);

/**
 * The reply came in: KoboldCpp's counters for it, from the one read every part shares (lib/backend.js replyPerf). With
 * streaming on, SillyTavern ends the generation before it reports the message (script.js finalizeIntermediaryMessage),
 * so the turn is matched by its number, not by whether it still runs.
 */
async function onReplyDone(_index, type) {
    if (!active() || !state.turn || state.turn.perf || state.turn.seq !== turn.seq() || NOT_A_REPLY.has(type)) return;
    const mine = state.turn;
    let perf = null;
    try { perf = readPerf(await replyPerf()); } catch { perf = null; }
    if (!perf || state.turn !== mine) return;
    mine.perf = perf;
    // the backend says how many tokens the whole prompt was, which gives the real characters per token for this
    // model; the reread count is the changed part of the prompt at that rate
    const chars = state.last?.prompt?.length;
    if (perf.promptTokens > 0 && chars > 0 && isTextCompletion()) mine.finding.rereadTokens = Math.round(mine.finding.rereadChars / (chars / perf.promptTokens));
    // Setup's slow-reread check: how long the end of the prompt took when only the end was new
    if (perf.rereadSeconds != null) setup.noteReread({ seconds: perf.rereadSeconds, tail: mine.finding.cause === 'tail' });
    redraw();
}

// ---------- the start of the reply ----------

/**
 * Text Completion: the request is about to leave. Adds the empty thinking block the model's own template starts a
 * reply with when thinking is off, if SillyTavern's template left it out (lib/model.js replyStartFor).
 */
export function onRequest(data, dryRun) {
    if (dryRun || !data || typeof data.prompt !== 'string') return;
    if (!active() || !isTextCompletion()) return;
    const start = replyStartFor(data.prompt);
    if (start) data.prompt += start.text;
    if (start || playersRequest()) setup.noteStart(start);
}
const playersRequest = () => turn.inTurn() && turn.type() !== 'quiet';

// ---------- the panel ----------

export function line() {
    if (!state.turn) return { text: 'Starts after the next reply.', tone: 'quiet' };
    const { finding: f, perf: p, billing: pays } = state.turn;
    const secs = pays === 'local' && p?.rereadSeconds != null ? ` (${p.rereadSeconds.toFixed(1)} s)` : '';
    const again = !f.ok && f.streak > 1 ? ` That's ${f.streak} replies in a row.` : '';
    return { text: `${f.text}${secs}${again}`, tone: f.ok ? 'ok' : 'bad' };
}

const COUNTS = {
    local: (a, b) => `About ${a} of ${b} tokens were read.`,
    tokens: (a, b) => `About ${a} of ${b} tokens were new to the provider.<span class="tack-why"> Those are billed at full price; the rest could come from its cache, which costs less.</span>`,
    subscription: (a, b) => `About ${a} of ${b} tokens were new to the host.`,
};

/** What opens under the speed line: the count, and the tip for the last finding. */
export function details() {
    if (!state.turn) return '';
    const { finding: f, perf: p, billing: pays } = state.turn;
    // the numbers are formatted by num(), so the sentence is safe as it is (it carries its own explanation span)
    const count = `<div class="tack-quiet">${(COUNTS[pays] || COUNTS.local)(esc(num(f.rereadTokens)), esc(num(p?.promptTokens ?? f.totalTokens)))}</div>`;
    // "Turn it off for chats" only where Vector Storage runs: a disabled extension keeps its settings but never loads
    // (extensions.js), so its switch would do nothing
    const ext = ctx().extensionSettings || {};
    const vectorsOn = !!ext.vectors?.enabled_chats && !(ext.disabledExtensions || []).includes('vectors');
    const fix = !f.ok && (f.fix !== 'vectors_off' || vectorsOn) ? f.fix : null;
    const tip = [f.ok ? null : f.tip, f.extra].filter(Boolean).join(' ');
    return count + (tip || fix ? setup.note(f.ok ? 'ok' : 'bad', tip || f.text, null, fix) : '');
}

// The Setup row lives in pieces/setup.js; index.js reaches it through Suzuka.
export const setupLine = setup.setupLine;
export const setupDetails = setup.setupDetails;
export const refreshSetup = () => setup.refresh(0);

export function bind($el) { setup.bind($el); }

export function onSwitch() { setup.onSwitch(); }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    watchRequests();
    turn.onChange((event) => {
        if (event === 'sent') { state.expectOwn = true; onChatSent(); }
        else if (event === 'ended' || event === 'stopped' || event === 'chat' || event === 'turn') { state.expectOwn = false; state.pendingCC = null; }
    });
    c.eventSource.on(ev.GENERATE_BEFORE_COMBINE_PROMPTS, onBeforeCombine);
    c.eventSource.on(ev.GENERATE_AFTER_COMBINE_PROMPTS, onAfterCombine);
    c.eventSource.on(ev.CHAT_COMPLETION_PROMPT_READY, onChatPromptReady);
    c.eventSource.on(ev.MESSAGE_RECEIVED, onReplyDone);
    c.eventSource.on(ev.CHAT_CHANGED, () => { forget(); state.side = []; state.pending = null; });
    // another model or connection: its first prompt is read from cold, so comparing it with the old one would say
    // nothing true (a "fast case" that took a full read)
    for (const n of ['ONLINE_STATUS_CHANGED', 'MAIN_API_CHANGED']) if (ev[n]) c.eventSource.on(ev[n], () => { forget(); redraw(); });
    setup.start(render);
}

/** Starts over: the next prompt is compared with nothing. */
function forget() { state.last = null; state.lastKey = null; state.turn = null; state.streak = {}; state.pendingCC = null; }

// For tests and the console (window.Tack.suzuka) only.
export const lastTurn = () => state.turn;
export const setupFindings = () => setup.setupFindings();
export const setupState = () => setup.setupState();
export const setUp = (tier) => setup.setUp(tier);
export const undo = () => setup.undo();
export const checkSetupNow = (opts) => setup.check(opts);
