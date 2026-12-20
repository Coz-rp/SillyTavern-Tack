// Golshi: makes a swipe come out different from the tries before it, and keeps phrases the AI keeps reusing out of the
// next few replies. She never calls the model, and never changes the prompt above the chat.
import { bansFor, nextDirection, buildNote, nudge, othersHere, ranLong, adaptiveBans, mergeBans } from '../core/golshi.js';
import { active, ctx, esc, isTextCompletion, promptRole, modelName, IN_CHAT } from '../lib/util.js';
import { turn } from '../lib/turn.js';
import { currentSheet } from './symboli.js';

export const id = 'golshi';
export const name = 'Golshi';
export const role = 'Swipes';
export const icon = 'fa-shuffle';
export const help = [
    "When you swipe, Tack nudges the AI to take the new reply somewhere different, instead of giving you the same reply in other words.",
    "On KoboldCpp and TabbyAPI, it also keeps phrases the AI keeps repeating, or copies from your messages, out of the next few replies. This adds nothing to the prompt.",
];

const PROMPT_KEY = 'tack_golshi';
const USED = 'tack_swipes';               // the directions a reply has had, kept with the message so a reload keeps them
// Text Completion backends that take phrase bans (banned_strings) and step back when one comes out. SillyTavern sends
// the whole request to both; llama.cpp ignores the list.
const BAN_BACKENDS = new Set(['koboldcpp', 'tabby']);
const BANS_NOTE = 'For a few replies, Tack keeps out phrases the AI keeps repeating or copies word for word from your messages, without adding anything to the prompt.';

const state = {
    tries: new Map(),     // message index -> the replies already written for that turn
    used: new Map(),      // message index -> direction ids already given
    plan: null,           // what the next request changes: { swipe: { n, bans, direction } | null, adaptive: [phrases] }
    last: null,           // what the last request got, for the panel: { kind: 'swipe' | 'turn', ... }
};
let redraw = () => {};

const clearPrompt = () => ctx().setExtensionPrompt(PROMPT_KEY, '', IN_CHAT, 0, false, promptRole());
const bansWork = () => isTextCompletion() && BAN_BACKENDS.has(String(ctx().textCompletionSettings?.type || ''));

function triesFor(index) {
    const m = ctx().chat[index];
    const fromSwipes = m && !m.is_user ? (m.swipes || []).filter(t => String(t || '').trim()) : [];
    return [...new Set([...(state.tries.get(index) || []), ...fromSwipes])];
}

/** The message this generation writes: the last one when it is replaced or continued, else a new one. */
function targetIndex(type) {
    const chat = ctx().chat;
    const last = chat.length - 1;
    const replaces = type === 'swipe' || type === 'regenerate' || type === 'continue';
    return replaces && chat[last] && !chat[last].is_user ? last : chat.length;
}

/** The AI's replies before a message: not hidden, not the greeting the card wrote, not empty. */
function repliesBefore(index) {
    return ctx().chat.slice(0, index).map((m, i) => ({ m, i }))
        .filter(({ m, i }) => m && !m.is_user && !m.is_system && i > 0 && String(m.mes || '').trim());
}

function groupMembers() {
    const c = ctx();
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    return (group?.members || []).map(av => c.characters?.find(x => x.avatar === av)?.name).filter(Boolean);
}

/** The scene sheet as it stood before this reply, if Scene has one. */
function sheetBefore(index) {
    try { return index > 0 ? currentSheet(index - 1) : null; } catch { return null; }
}

/** Every name Tack knows: the player's, the card's, a group's members, and the people on the scene sheet. */
function knownNames(sheet) {
    const c = ctx();
    return [c.name1, c.name2, ...groupMembers(), ...Object.keys(sheet?.people || {}), ...(sheet?.here || [])].filter(Boolean);
}

/**
 * The message the player is sending, still in the box: SillyTavern reads and clears it after GENERATION_AFTER_COMMANDS,
 * and only then adds it to the chat (script.js Generate). '' when there is none.
 */
function pendingMessage() {
    const box = globalThis.document?.getElementById?.('send_textarea');
    return typeof box?.value === 'string' ? box.value.trim() : '';
}

/** The phrases to keep out of this reply, from the replies before it and what the player said before each. */
function adaptiveFor(index, sheet, sending = '') {
    const chat = ctx().chat;
    const replies = repliesBefore(index);
    const pairs = [];
    for (const { m, i } of replies.slice(-3)) {
        let u = i - 1;
        while (u >= 0 && !(chat[u]?.is_user && !chat[u].is_system)) u--;
        if (u >= 0) pairs.push({ said: chat[u].mes, reply: m.mes });
    }
    const player = chat.slice(0, index).filter(m => m?.is_user && !m.is_system).slice(-3).map(m => m.mes);
    // a phrase the player is using right now is never kept out of the reply to it
    if (sending) player.push(sending);
    return adaptiveBans({ replies: replies.slice(-6).map(r => r.m.mes), pairs, player, names: knownNames(sheet) });
}

/** A swipe or a regenerate: pick a direction from what is true in the scene, and put the note in for this one request. */
function planSwipe(index, sheet) {
    const c = ctx();
    const tries = triesFor(index);
    if (!tries.length) { clearPrompt(); return null; }
    const facts = {
        others: othersHere({ here: sheet?.here || [], user: c.name1, members: c.groupId ? groupMembers() : [c.name2] }),
        ranLong: ranLong(tries, repliesBefore(index).slice(-10).map(r => r.m.mes)),
    };
    const kept = c.chat[index]?.extra?.[USED];
    const { direction, used } = nextDirection(tries, state.used.get(index) || (Array.isArray(kept) ? kept : []), Math.random, facts);
    state.used.set(index, used);
    if (c.chat[index]) { c.chat[index].extra = c.chat[index].extra || {}; c.chat[index].extra[USED] = used; }
    c.setExtensionPrompt(PROMPT_KEY, c.substituteParams(buildNote({ tries, direction })), IN_CHAT, 0, false, promptRole());
    return { n: tries.length, bans: bansFor(tries), direction };
}

/** A turn begins (after any slash commands ran): plan what its request changes. */
function onTurnStart(type, _opts, dryRun) {
    if (dryRun || type === 'quiet' || type === 'impersonate') return;
    const c = ctx();
    // a group runs one generation per member inside the one the player started: plan for the member's
    if (c.groupId && !turn.inGroup()) return;
    state.plan = null;
    const swiping = type === 'swipe' || type === 'regenerate';
    if (!swiping) {
        // a new turn: the earlier tries belong to a reply the player has moved past
        if (type === 'normal' || !type) { state.tries.clear(); state.used.clear(); if (state.last) { state.last = null; redraw(); } }
        clearPrompt();
    }
    if (!active()) { clearPrompt(); return; }
    const index = targetIndex(type);
    const sheet = sheetBefore(index);
    const swipe = swiping ? planSwipe(index, sheet) : null;
    let adaptive = [];
    if (bansWork()) {
        const sending = type === 'normal' || !type ? pendingMessage() : '';
        try { adaptive = adaptiveFor(index, sheet, sending); } catch (e) { console.warn('[Tack] could not look for repeated phrases', e); }
    }
    state.plan = swipe || adaptive.length ? { swipe, adaptive } : null;
}

/** The request is about to leave (Text Completion or Chat Completion, the player's own turn): bans and samplers, for this one request only. */
export function onRequest(data, dryRun) {
    const plan = state.plan;
    if (dryRun || !plan || !data) return;
    state.plan = null;
    if (!active()) return;
    const text = isTextCompletion();
    let banned = 0;
    let adaptive = [];
    if (text && BAN_BACKENDS.has(String(data.api_type || ''))) {
        const own = Array.isArray(data.banned_strings) ? data.banned_strings : [];
        const swipeBans = plan.swipe?.bans || [];
        const merged = mergeBans(own, swipeBans, plan.adaptive);
        const added = new Set(merged.slice(own.length));
        data.banned_strings = merged;
        // if something put a phrase list under KoboldCpp's other name, it gets the same phrases
        if (Array.isArray(data.banned_tokens)) data.banned_tokens = mergeBans(data.banned_tokens, [...added]);
        banned = swipeBans.filter(p => added.has(p)).length;
        adaptive = plan.adaptive.filter(p => added.has(p));
    }
    if (plan.swipe) {
        // Claude takes a temperature of 1 at most; Chat Completion has no XTC
        const cap = /claude/i.test(modelName()) ? 1 : 1.25;
        const { changes, said } = nudge(data, plan.swipe.n, { xtc: text, cap });
        Object.assign(data, changes);
        state.last = { kind: 'swipe', try: plan.swipe.n + 1, banned, direction: plan.swipe.direction.text, said, adaptive };
    } else if (adaptive.length) {
        state.last = { kind: 'turn', adaptive };
    }
    redraw();
}

function onMessageReceived(index) {
    const m = ctx().chat[index];
    if (m && !m.is_user && !m.is_system && String(m.mes || '').trim()) {
        const kept = state.tries.get(index) || [];
        if (!kept.includes(m.mes)) state.tries.set(index, [...kept, m.mes]);
    }
    clearPrompt();       // the note was for that one request
}

/** A generation ended or was stopped: what was planned for it never applies to anything else. */
function onGenerationOver() {
    state.plan = null;
    clearPrompt();
}
/**
 * GENERATION_ENDED. A quiet generation that ran inside the player's turn (a Quick Reply's /gen) ends too, and the turn
 * goes on: lib/turn.js, which hears the event first, still has the turn running, and the plan is still for its request.
 */
function onGenerationEnded() {
    if (turn.inTurn()) return;
    onGenerationOver();
}

// ---------- the panel ----------

export function line() {
    const l = state.last;
    if (!l) return { text: 'Ready for your next swipe.', tone: 'quiet' };
    if (l.kind === 'swipe') return { text: `Swipe ${l.try} was steered somewhere new.`, tone: 'ok' };
    const n = l.adaptive.length;
    return { text: `Kept ${n} repeated ${n === 1 ? 'phrase' : 'phrases'} out of the last reply.`, tone: 'ok' };
}

export const hasDetails = () => !!state.last;

export function details() {
    const l = state.last;
    if (!l) return '';
    const out = [];
    if (l.kind === 'swipe') out.push(`<div class="tack-label">Direction given</div><div class="tack-quiet">${esc(ctx().substituteParams(l.direction))}</div>`);
    if (l.adaptive?.length) {
        out.push(`<div class="tack-label">Phrases kept out</div><div class="tack-quiet tack-why">${esc(BANS_NOTE)}</div>`);
        out.push(`<div class="tack-quiet">${l.adaptive.map(p => `"${esc(p)}"`).join(', ')}</div>`);
    }
    return out.join('');
}

export function onSwitch() { if (!active()) { state.plan = null; clearPrompt(); } }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    // after slash commands ran: a command that ends the generation must not count as a new turn
    c.eventSource.on(ev.GENERATION_AFTER_COMMANDS, onTurnStart);
    c.eventSource.on(ev.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(ev.GENERATION_ENDED, onGenerationEnded);
    c.eventSource.on(ev.GENERATION_STOPPED, onGenerationOver);
    c.eventSource.on(ev.CHAT_CHANGED, () => { state.tries.clear(); state.used.clear(); state.plan = null; state.last = null; clearPrompt(); redraw(); });
}

// For tests and the console (window.Tack.golshi) only: what the last request got, and what the next one will change.
export const lastSwipe = () => state.last;
export const pendingPlan = () => state.plan;
