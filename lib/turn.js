// The one place Tack keeps track of what SillyTavern is generating right now. Every piece reads it here.
//
// SillyTavern fires an event when a generation starts and another when it ends, but a start is not always the player's
// turn: SillyTavern also generates for other extensions (Summarize, Expressions, image prompts: "quiet" generations),
// builds prompts it never sends (dry runs, for token counts), and runs slash commands that end a generation before it
// really begins. Extensions can also send requests of their own (generateRaw) with no start event at all. When each
// piece tracked this on its own, they disagreed, and took someone else's request for the player's turn.
//
// The API (stable: pieces adopt it one by one):
//   startTurn()            registers the listeners and the request counter. Call once, before anything else listens,
//                          so every other listener for the same event already sees this generation's state.
//   turn.type()            the latest real (not dry-run) generation: 'normal', 'swipe', 'regenerate', 'continue',
//                          'impersonate', 'quiet', ... or null before the first one in this chat
//   turn.isDry()           the latest GENERATION_STARTED was a dry run (a prompt preview or a token count)
//   turn.isQuiet()         the latest real generation is a quiet one: another extension's, or /gen. A quiet one that
//                          starts inside the player's turn, before its request left (a Quick Reply run on the player's
//                          message, or one a lorebook entry sets off), is quiet only while it runs: the player's turn
//                          goes on around it, and its end does not end the turn.
//   turn.inTurn()          a generation the player asked for is running: from GENERATION_AFTER_COMMANDS (not quiet, not
//                          dry) until GENERATION_ENDED (its own, not a quiet one's inside it), GENERATION_STOPPED,
//                          CHAT_CHANGED, the end of a group's turns, or the next generation's start. With streaming on,
//                          SillyTavern ends it just before MESSAGE_RECEIVED: use seq() to match a reply to its turn.
//                          A slash command that ends the generation never begins one, because SillyTavern fires
//                          GENERATION_AFTER_COMMANDS only when the generation goes on. Impersonate counts (it is the
//                          player's request); check type() to leave it out.
//   turn.sent()            this turn's own request has left (GENERATE_AFTER_DATA, or CHAT_COMPLETION_SETTINGS_READY
//                          that is not quiet). A prompt event later in the same turn belongs to someone else: other
//                          extensions' generateRaw fires GENERATE_AFTER_COMBINE_PROMPTS and CHAT_COMPLETION_PROMPT_READY
//                          too, often from MESSAGE_RECEIVED, which comes before GENERATION_ENDED.
//   turn.isTurnRequest(d)  d is the request data this turn's own request left with (GENERATE_AFTER_DATA). Another
//                          GENERATE_AFTER_DATA in the same turn is someone else's: a quiet generation started inside the
//                          turn without being waited for can send its request after the player's.
//   turn.inGroup()         a group chat is taking its turns: GROUP_WRAPPER_STARTED until GROUP_WRAPPER_FINISHED. Each
//                          member's reply is a turn of its own inside it.
//   turn.othersInFlight()  requests to SillyTavern's generate routes that are not Tack's and have not come back yet
//                          (generateRaw, quiet generations, /gen). Counted when they leave the page.
//   turn.busy()            inTurn() or inGroup() or othersInFlight() > 0: Tack's own requests wait until it is false
//   turn.seq()             goes up by one each time a turn begins: a key for "once per reply"
//   turn.snapshot()        all of the above as a plain object
//   turn.onChange(fn)      calls fn(event, snapshot) after each change; returns a function that unsubscribes. Events:
//                            'started'      a real generation started (any type, quiet included)
//                            'turn'         a turn began (the player's message, swipe, regenerate, continue, ...)
//                            'sent'         the turn's own request left
//                            'ended'        GENERATION_ENDED (a turn's, or a quiet generation's that ran outside a turn)
//                            'quiet-ended'  a quiet generation that ran inside the player's turn ended; the turn goes on
//                            'stopped'      GENERATION_STOPPED: the player pressed Stop, or ran /stop
//                            'chat'         the chat changed
//                            'group-start'  a group began its members' turns
//                            'group-end'    a group finished
//                            'others'       othersInFlight() changed
//   markOwn(init)          tags a fetch's options as Tack's own, so they are not counted; returns init
//   isOwnRequest(init)     true for options tagged by markOwn
import { ctx } from './util.js';

// SillyTavern's generate routes. Detection reads requests as they leave; it never sends one.
const GENERATE_ROUTE = /\/api\/(backends\/[^/?#]+|novelai|horde)\/generate/;

const s = { type: null, dry: false, inTurn: false, sent: false, group: false, others: 0, seq: 0, inner: null, request: null };
// inner: quiet generations running inside the player's turn, before its request left: { outer, list }. outer is the
// turn's own type, put back when they end; list has one { key, sent } for each one running: key is the part of its quiet
// prompt its Text Completion request carries word for word (quietKey), sent whether that request has left.
// request: the data the turn's own request left with.
const listeners = new Set();
const own = new WeakSet();
let started = false;

export function snapshot() {
    return { type: s.type, dry: s.dry, quiet: s.type === 'quiet', inTurn: s.inTurn, sent: s.sent, inGroup: s.group, others: s.others, seq: s.seq, busy: busy() };
}
const busy = () => s.inTurn || s.group || s.others > 0;

function emit(event) {
    const snap = snapshot();
    for (const fn of [...listeners]) {
        try { fn(event, snap); } catch (e) { console.warn('[Tack] a turn listener failed', e); }
    }
}

export const turn = {
    type: () => s.type,
    isDry: () => s.dry,
    isQuiet: () => s.type === 'quiet',
    inTurn: () => s.inTurn,
    sent: () => s.sent,
    isTurnRequest: (data) => !!data && data === s.request,
    inGroup: () => s.group,
    othersInFlight: () => s.others,
    busy,
    seq: () => s.seq,
    snapshot,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};

export function markOwn(init) {
    if (init && typeof init === 'object') own.add(init);
    return init;
}
export const isOwnRequest = (init) => !!init && typeof init === 'object' && own.has(init);

// ---------- SillyTavern's events ----------

function onStarted(type, opts, dryRun) {
    if (dryRun) { s.dry = true; return; }
    s.dry = false;
    const t = type || 'normal';
    // SillyTavern awaits a Quick Reply or a lorebook's automation while it builds the player's prompt, and /gen there
    // runs a whole quiet generation (script.js: USER_MESSAGE_RENDERED, WORLD_INFO_ACTIVATED). The player's turn goes on.
    if (t === 'quiet' && s.inTurn && !s.sent) {
        if (!s.inner) s.inner = { outer: s.type, list: [] };
        s.inner.list.push({ key: quietKey(opts?.quiet_prompt), sent: false });
        s.type = 'quiet';
        emit('started');
        return;
    }
    closeInner();
    s.type = t;
    // a new generation of the player's: whatever the last one was, it is over (one that ended in a way SillyTavern
    // never announced, like a failed server check, must not hold the queue forever)
    if (s.type !== 'quiet') { s.inTurn = false; s.sent = false; s.request = null; }
    emit('started');
}

// The part of a quiet prompt that reaches the request as written: SillyTavern fills its macros in later (script.js
// Generate: substituteParams, which also reads the old <USER> and <BOT> forms), and Collapse Newlines changes its
// spacing, so it is the longest stretch between macros, spaced plainly. '' when none is long enough to tell a request by.
const MIN_KEY = 12;
const plain = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
function quietKey(prompt) {
    // a scoped ({{if}}...{{/if}}), nested, or escaped macro can drop or change any stretch: count instead
    if (/\{\{\s*\/|\{\{[^}]*\{\{|\\[{}]/.test(String(prompt ?? ''))) return '';
    const longest = String(prompt ?? '').split(/\{\{[\s\S]*?\}\}|<(?:user|bot|char|charifnotgroup|group)>/i).map(plain)
        .reduce((a, b) => (b.length > a.length ? b : a), '');
    return longest.length >= MIN_KEY ? longest : '';
}

/**
 * The quiet generation inside the turn that sent this request, or null when the request is the player's own. A Text
 * Completion request carries its quiet prompt at the end (script.js Generate, modifyLastPromptLine), so a request with
 * none of the waiting ones' prompts in it is the player's: a quiet generation can still be out when the player's request
 * leaves (one started without being waited for), or never send at all (one that failed before it did; nothing says it
 * ended). Where that can't be read (Chat Completion's messages, a quiet prompt too short or empty), each quiet
 * generation sends one request, in the order they started.
 */
function quietRequest(data) {
    const waiting = s.inner.list.filter(q => !q.sent);
    if (!waiting.length) return null;
    if (typeof data?.prompt !== 'string' || waiting.some(q => !q.key)) return waiting[0];
    const text = plain(data.prompt);
    return waiting.find(q => text.includes(q.key)) || null;
}

/** The quiet generations inside the turn are over: the turn's own type is back. */
function closeInner() {
    if (!s.inner) return;
    s.type = s.inner.outer;
    s.inner = null;
}

function onAfterCommands(type, _opts, dryRun) {
    if (dryRun || type === 'quiet') return;
    s.inner = null;
    s.type = type || 'normal';
    s.inTurn = true;
    s.sent = false;
    s.request = null;
    s.seq++;
    emit('turn');
}

function onTextData(data, dryRun) {
    if (dryRun) return;
    if (s.inner) {
        const quiet = quietRequest(data);
        if (quiet) { quiet.sent = true; return; }
        // the player's own request: the quiet ones still out are not waited for any longer, so their end (SillyTavern
        // announces one end for both when they overlap) or their silence can't hold the turn open
        closeInner();
    }
    if (!s.inTurn || s.sent || s.type === 'quiet') return;
    s.sent = true;
    s.request = data ?? null;
    emit('sent');
}

function onChatData(data) {
    if (s.inner) {
        // Chat Completion names the request's type: a quiet one is the quiet generation's
        if ((data?.type ?? 'quiet') === 'quiet') return;
        closeInner();
    }
    if (!s.inTurn || s.sent || (data?.type ?? s.type) === 'quiet') return;
    s.sent = true;
    emit('sent');
}

function onEnded() {
    if (s.inner) {
        // a quiet generation inside the turn ended (its stop button hid); the player's own request has not left yet.
        // One that sent its request is the one that ended, if any did
        const list = s.inner.list;
        const done = list.findIndex(q => q.sent);
        list.splice(done >= 0 ? done : 0, 1);
        if (!list.length) closeInner();
        emit('quiet-ended');
        return;
    }
    s.inTurn = false;
    emit('ended');
}
function onStopped() { closeInner(); s.inTurn = false; emit('stopped'); }
function onChat() { s.inner = null; s.type = null; s.dry = false; s.inTurn = false; s.sent = false; s.request = null; s.group = false; emit('chat'); }
function onGroupStarted() { s.group = true; emit('group-start'); }
// A group with no member to answer never starts a member's generation, so nothing else would end the turn.
function onGroupFinished() { closeInner(); s.group = false; s.inTurn = false; emit('group-end'); }

// ---------- other requests to the model ----------
// Counts requests to the generate routes that are not Tack's, from when they leave until the answer comes back, so
// Tack's own requests never go to a local backend at the same moment as another extension's. The request itself goes
// out unchanged. A streamed answer is counted until its first bytes arrive; the player's own turn is covered by inTurn.

function urlOf(input) {
    if (typeof input === 'string') return input;
    return String(input?.url ?? input?.href ?? '');
}

function countRequests() {
    const g = globalThis;
    if (typeof g.fetch !== 'function' || g.fetch.__tackCounts) return;
    const original = g.fetch;
    const counting = function (input, init) {
        let counted = false;
        try { counted = GENERATE_ROUTE.test(urlOf(input)) && !isOwnRequest(init); } catch { /* never get in the way of the request */ }
        const p = original.apply(this, arguments);
        if (!counted) return p;
        s.others++;
        emit('others');
        const done = () => { s.others = Math.max(0, s.others - 1); emit('others'); };
        Promise.resolve(p).then(done, done);
        return p;
    };
    counting.__tackCounts = true;
    g.fetch = counting;
}

export function startTurn() {
    if (started) return;
    started = true;
    const c = ctx();
    const ev = c.eventTypes;
    const on = (name, fn) => { if (ev[name]) c.eventSource.on(ev[name], fn); };
    on('GENERATION_STARTED', onStarted);
    on('GENERATION_AFTER_COMMANDS', onAfterCommands);
    on('GENERATE_AFTER_DATA', onTextData);
    on('CHAT_COMPLETION_SETTINGS_READY', onChatData);
    on('GENERATION_ENDED', onEnded);
    on('GENERATION_STOPPED', onStopped);
    on('CHAT_CHANGED', onChat);
    on('GROUP_WRAPPER_STARTED', onGroupStarted);
    on('GROUP_WRAPPER_FINISHED', onGroupFinished);
    countRequests();
}
