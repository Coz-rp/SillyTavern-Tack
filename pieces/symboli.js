// Symboli: keeps a hidden sheet of what is true in the scene and puts it in front of the model each turn.
import { emptySheet, clone, levelFor, buildInstruction, buildGrammar, parseAnswer, applyChanges, renderSheet, placeStamps, sheetBefore, castCheck, pruneSheet, trustAnswer, decideUpdate, failReason, moveStampsToUser, foldRecords, makeRecord, fitsMessage, BASIC_FIELDS, FULL_FIELDS } from '../core/symboli.js';
import { active, ctx, esc, isChatCompletion, isLocal, modelName, promptRole, narratorLine, record, IN_CHAT } from '../lib/util.js';
import { queue } from '../lib/queue.js';
import { hasRequest, lastText, ask, tokens } from '../lib/backend.js';

export const id = 'symboli';
export const name = 'Symboli';
export const role = 'Scene';
export const icon = 'fa-clipboard-list';
export const help = [
    "After each reply, Tack jots down who's in the scene, where everyone is, and what they're wearing and holding, so the AI doesn't lose track. It only notes what the story actually says.",
    "It only asks the AI when something in the scene may have changed, and on paid models each update is one small extra request.",
];

const PROMPT_KEY = 'tack_symboli';
const STORE = 'tack_scene';             // where a message keeps the sheet as it stood after that message
const EVIDENCE_REACH = 6;                   // how many messages before the last sheet a quote may come from
const FIRST_BUILD_REACH = 16;               // messages a first build reads on a cloud model
const SAVE_AFTER = 30000;                   // an update is saved with SillyTavern's next save, or after this long
const state = { status: null, working: false, error: null, retry: false };
let redraw = () => {};

const level = () => levelFor(modelName());

// ---------- the sheets saved with messages ----------

const OLD_STORE = 'outrider_scene';         // Tack was called Outrider up to 0.3
const memo = new WeakMap();                 // record -> its folded sheet, so a long chat isn't folded from the start each time

/** The record a message keeps, if it belongs to the swipe the message shows now. */
function recordOf(m) {
    const r = m?.extra?.[STORE] || m?.extra?.[OLD_STORE];
    return r && typeof r === 'object' && fitsMessage(r, m) ? r : null;
}
const folded = (chat = ctx().chat) => foldRecords(chat.map(recordOf), memo);
export const sheets = (chat = ctx().chat) => folded(chat).sheets;
export const currentSheet = (upTo = ctx().chat.length - 1) => sheetBefore(sheets(), upTo);
/** Message indexes where a new scene starts. Tack's memory cuts there when one is close. */
export const sceneBreaks = () => (active() ? placeStamps(sheets()).map(s => s.index) : []);

/** Names the player typed into the sheet, up to a message. They count as people from then on. */
function keptNames(upTo = ctx().chat.length - 1) {
    const chat = ctx().chat;
    const out = new Set();
    for (let i = 0; i <= Math.min(upTo, chat.length - 1); i++) for (const n of recordOf(chat[i])?.keep || []) out.add(n);
    return [...out];
}

/**
 * Save a sheet with a message: as what changed since the sheet before it, or whole every tenth time. The swipe number
 * and the text length say which swipe it belongs to. Names the player typed stay with the message, even when a later
 * update replaces its sheet.
 */
function store(index, sheet, meta = {}) {
    const c = ctx();
    const m = c.chat[index];
    if (!m) return;
    const { sheets: all, depths } = folded(c.chat);
    let prevAt = -1;
    for (let i = index - 1; i >= 0; i--) if (all[i]) { prevAt = i; break; }
    const keep = [...new Set([...(recordOf(m)?.keep || []), ...(meta.keep || [])])];
    const record = { v: 2, ...makeRecord(prevAt < 0 ? null : all[prevAt], sheet, prevAt < 0 ? null : depths[prevAt]), swipe: m.swipe_id ?? 0, len: String(m.mes ?? '').length };
    if (meta.level) record.level = meta.level;
    if (meta.edited) record.edited = true;
    if (keep.length) record.keep = keep;
    m.extra = m.extra || {};
    m.extra[STORE] = record;
    // a message keeps a separate copy of its extra data for each swipe, so the sheet follows the reply it came from
    const swipe = m.swipe_info?.[m.swipe_id ?? 0];
    if (swipe) { swipe.extra = swipe.extra || {}; swipe.extra[STORE] = structuredClone(record); }
    // the player's own edit is saved at once; an update rides along with SillyTavern's next save
    if (meta.edited) { cancelSave(); c.saveChat?.(); } else saveSoon();
}

// ---------- saving ----------
// SillyTavern saves the whole chat file when the player sends a message and after every reply. An update finished in
// between doesn't need a save of its own unless nothing else saves for a while, or the page is about to be hidden
// (a phone switching apps).

let pendingSave = null;     // { timer, chatId }

function saveSoon() {
    cancelSave();
    pendingSave = { chatId: ctx().getCurrentChatId?.(), timer: setTimeout(flushSave, SAVE_AFTER) };
}
function cancelSave() {
    if (pendingSave) clearTimeout(pendingSave.timer);
    pendingSave = null;
}
function flushSave({ now = false } = {}) {
    const p = pendingSave;
    cancelSave();
    if (!p) return;
    const c = ctx();
    if (c.getCurrentChatId?.() !== p.chatId) return;
    // a reply in progress ends with SillyTavern's own save, so wait for it, unless the page is going away
    if (queue.busy && !now) { pendingSave = { chatId: p.chatId, timer: setTimeout(flushSave, SAVE_AFTER) }; return; }
    c.saveChat?.();
}

// ---------- who is a person: code decides ----------

/** The people code knows: the player, the character, and a group's members. Anyone else must be a name the story uses. */
function castNames() {
    const c = ctx();
    const names = [c.name1, c.name2];
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    for (const av of group?.members || []) names.push(c.characters?.find(x => x.avatar === av)?.name);
    return names.filter(Boolean);
}
const recentText = (to, n = 24) => ctx().chat.slice(Math.max(0, to - n), to + 1).map(m => m.mes).join('\n');
/** A saved sheet without anyone who isn't a person in the story (older sheets could hold the model's thinking as names). */
const cleaned = (sheet, to = ctx().chat.length - 1) => (sheet ? pruneSheet(sheet, castCheck([...castNames(), ...keptNames(to)], recentText(to))) : null);

// ---------- what the model sees ----------

function setPrompt(upTo) {
    const c = ctx();
    const sheet = active() ? cleaned(currentSheet(upTo), upTo ?? c.chat.length - 1) : null;
    c.setExtensionPrompt(PROMPT_KEY, sheet ? renderSheet(sheet, { level: level(), user: c.name1 }) : '', IN_CHAT, 1, false, promptRole());
}

/**
 * A new swipe starts with a copy of the shown swipe's extra data, sheet included. That sheet belongs to the old swipe,
 * which keeps its own copy, so the new one starts without it. SillyTavern points the message at the new, still empty
 * swipe slot before it starts generating.
 */
function forgetNewSwipe(m) {
    if (!m?.extra || !Array.isArray(m.swipes) || (m.swipe_id ?? 0) < m.swipes.length) return;
    delete m.extra[STORE];
    delete m.extra[OLD_STORE];
}

function onGenerationStarted(type, _opts, dryRun) {
    if (dryRun) return;
    const chat = ctx().chat;
    const last = chat.length - 1;
    if (type === 'swipe') forgetNewSwipe(chat[last]);
    // a swipe or a regenerate throws the last reply away, so the sheet from before that reply is the true one
    setPrompt(type === 'swipe' || type === 'regenerate' ? last - 1 : last);
}

/**
 * Markers: one line in what is sent where the place, time, or cast changed. A marker never moves once it is there.
 * Text Completion: a narrator line of its own. Chat Completion: the start of the player's message it stands before,
 * because SillyTavern sends narrator lines as system messages, and some routes move those to the top of the prompt.
 * In a group chat, where the AI's messages follow each other, a marker waits for the player's next message.
 */
export function intercept(chat) {
    if (!active()) return;
    // The sheets are folded from the whole chat, because a hidden message can hold a record too. The prompt's messages
    // are copies that share each message's extra data, so a record finds its sheet.
    const all = sheets();
    const byRecord = new Map();
    ctx().chat.forEach((m, i) => { const r = recordOf(m); if (r && all[i]) byRecord.set(r, all[i]); });
    const sheetOf = (m) => byRecord.get(m?.extra?.[STORE] || m?.extra?.[OLD_STORE]) || null;
    const stamps = placeStamps(chat.map(sheetOf)).filter(s => s.index < chat.length);
    if (isChatCompletion()) {
        for (const s of moveStampsToUser(stamps, chat.map(m => !!m?.is_user))) chat[s.index] = { ...chat[s.index], mes: `${s.text}\n${chat[s.index].mes}` };
    } else {
        for (const s of stamps.reverse()) chat.splice(s.index, 0, narratorLine('Scene', s.text));
    }
}

// ---------- asking for the changes ----------

const asLine = (m) => `${m.name}: ${m.mes}`;

/** What a cloud request reads: the card's own words (for a first build), then the recent messages, newest last. */
function passage(from, to, { firstBuild }) {
    const c = ctx();
    const recent = c.chat.slice(from, to + 1).filter(m => !m.is_system).map(asLine).join('\n\n');
    const ch = c.characters?.[c.characterId];
    const about = firstBuild && ch ? [ch.description, ch.scenario].filter(Boolean).map(t => c.substituteParams(t)).join('\n\n') : '';
    return `${about ? `About the story:\n${about}\n\n` : ''}The story so far, newest last:\n\n${recent}`;
}

export function update(index, { rebuild = false } = {}) {
    if (!active() || !hasRequest()) return;
    const c = ctx();
    const target = c.chat[index];
    if (!target || target.is_user || target.is_system) return;
    const swipe = target.swipe_id ?? 0;

    // Code decides whether anything the sheet tracks could have changed. If not, no request is made this time.
    if (!rebuild) {
        const decision = decideUpdate({ messages: c.chat, index, sheets: sheets(), cast: [...castNames(), ...keptNames(index)], retry: state.retry });
        if (!decision.update) { state.status = { at: index, skipped: true, applied: [], dropped: [] }; redraw(); return; }
    }

    queue.add({
        name: 'symboli',
        onDrop: () => { state.working = false; redraw(); },     // the next update starts from the last saved sheet, so it covers this one too
        run: async (signal) => {
            const chat = ctx().chat;
            if (chat[index] !== target || (target.swipe_id ?? 0) !== swipe || index !== chat.length - 1) return;
            const all = sheets();
            let baseIndex = -1;
            if (!rebuild) for (let i = index - 1; i >= 0; i--) if (all[i]) { baseIndex = i; break; }
            const firstBuild = baseIndex < 0;
            const base = firstBuild ? emptySheet() : all[baseIndex];
            const local = isLocal();
            // The quotes have to be real words from the story. A real model often backs a change with a line from a few
            // messages earlier, so the check reaches back a little past the last saved sheet. A first build may also
            // quote the card, which is where the place usually comes from.
            const from = firstBuild ? Math.max(0, index - (local ? 40 : FIRST_BUILD_REACH)) : Math.max(0, baseIndex + 1 - EVIDENCE_REACH);
            const story = passage(from, index, { firstBuild: firstBuild || !base.place });
            const evidence = (local && (firstBuild || !base.place) ? lastText() + '\n' : '') + story;
            const lvl = level();
            const instruction = buildInstruction({ sheet: base, level: lvl, user: c.name1, firstBuild })
                + (!firstBuild && !base.place ? '\n- The place is missing from the sheet. Add a place line, quoting the story or the character description.' : '');
            const began = performance.now();
            state.working = true; state.error = null; redraw();
            let answer;
            try {
                answer = await ask({ instruction, reply: target.mes, passage: story, grammar: buildGrammar(lvl), maxTokens: 320, signal });
            } catch (e) {
                state.working = false;
                // the panel says it will try again after the next reply, so it does
                if (!signal.aborted) { state.error = String(e?.message || e); state.retry = true; redraw(); }
                throw e;
            }
            answer = String(answer ?? '');
            const cast = [...castNames(), ...keptNames(index)];
            const result = applyChanges(base, parseAnswer(answer), { evidence, level: lvl, user: c.name1, at: index, cast });
            const trust = trustAnswer(answer, result);
            record({ piece: 'scene', at: index, firstBuild, base, evidence, cast, user: c.name1, level: lvl, answer, kept: trust.ok, why: trust.why || null });
            state.working = false;
            state.raw = { answer, lines: answer.split('\n').filter(l => l.trim()).length, parsed: parseAnswer(answer).length };
            // the chat may have moved on while the model was answering
            if (ctx().chat[index] !== target || (target.swipe_id ?? 0) !== swipe) return;
            const sent = local ? null : tokens(story + instruction);
            // a bad answer is thrown out whole, the way a game rejects an invalid move, and the next reply tries again
            if (!trust.ok) { state.retry = true; state.status = { at: index, rejected: trust.why, applied: [], dropped: result.dropped, sent }; redraw(); return; }
            state.retry = false;
            // a first build or rebuild that found nothing keeps the sheet there was, instead of saving an empty one
            if (firstBuild && !result.applied.length && currentSheet(index)) { state.status = { at: index, applied: [], dropped: result.dropped, sent }; redraw(); return; }
            store(index, result.sheet, { level: lvl });
            state.status = { at: index, applied: result.applied, dropped: result.dropped, ms: Math.round(performance.now() - began), firstBuild, sent };
            setPrompt();
            redraw();
        },
    });
}

function onMessageReceived(index, type) {
    if (type === 'first_message') return;
    update(index);
}

function onMessageEdited(index) {
    // an edited reply may no longer say what its sheet says: ask again if it is the newest message
    if (active() && index === ctx().chat.length - 1 && recordOf(ctx().chat[index])) update(index);
}

// ---------- the panel ----------

// what the player sees for a field, where the sheet's own word would read oddly
const LABELS = { stance: 'Toward you', threads: 'Loose ends' };
const said = (a) => {
    const v = a.value;
    if (a.field === 'thread+') return `loose end: ${v}`;
    if (a.field === 'thread-') return `settled: ${v}`;
    if (a.field === 'knows-') return `no longer matters to ${a.who}: ${v}`;
    const field = a.field === 'stance' ? 'toward you' : a.field.replace(/[+-]$/, '');
    return a.who ? `${a.who} ${field}: ${v}` : `${field}: ${v}`;
};
const FAILED = "Couldn't update this time. It will try again after the next reply.";

export function line() {
    if (state.working) return { text: 'Updating…', tone: 'quiet' };
    if (state.error) return { text: FAILED, tone: 'bad' };
    const s = state.status;
    if (!s) return { text: currentSheet() ? 'Ready.' : 'Starts after the next reply.', tone: 'quiet' };
    if (s.skipped) return { text: 'Nothing in the scene looked different, so no update was needed.', tone: 'quiet' };
    if (s.rejected === 'thinking') return { text: 'Threw this update out: the AI wrote its thinking instead of notes. It will try again after the next reply.', tone: 'bad' };
    if (s.rejected === 'guesses') return { text: 'Threw this update out: it was mostly guesses. It will try again after the next reply.', tone: 'bad' };
    if (s.rejected) return { text: FAILED, tone: 'bad' };
    const n = s.applied.length;
    if (!n) return { text: 'Nothing in the scene changed.', tone: 'ok' };
    const shown = s.applied.slice(0, 2).map(said).join('; ');
    return { text: `${s.firstBuild ? 'Started the scene' : 'Noted'}: ${shown}${n > 2 ? `, and ${n - 2} more` : ''}.`, tone: 'ok' };
}

const row = (key, label, value) => `<div class="tack-row"><span class="tack-key">${esc(label)}</span><input class="text_pole tack-input" data-key="${esc(key)}" value="${esc(value)}"></div>`;

export function details() {
    const out = ['<div class="tack-label">The sheet now <span class="tack-icon-button fa-solid fa-rotate" data-act="rebuild" title="Build the sheet again from the recent chat"></span></div>'];
    // why the last update failed, in one plain sentence; the backend's own words are in the tooltip
    const why = state.error ? failReason(state.error) : state.status?.rejected ? failReason(state.status.rejected) : '';
    if (why) out.push(`<div class="tack-quiet"${state.error ? ` title="${esc(state.error)}"` : ''}>Last update failed: ${esc(why)}</div>`);
    const sheet = cleaned(currentSheet());
    if (!sheet) { out.push('<div class="tack-quiet">No sheet yet in this chat.</div>'); return out.join(''); }
    out.push('<div class="tack-quiet tack-why">If a line is wrong, correct it here. The AI sees your version from the next reply.</div>');
    const st = state.status;
    if (st && (st.dropped.length || st.sent)) out.push(`<div class="tack-quiet tack-why">Last update: ${st.dropped.length ? `${st.dropped.length} ${st.dropped.length === 1 ? 'guess' : 'guesses'} the story didn't back up, thrown away. ` : ''}${st.sent ? `About ${st.sent.toLocaleString('en-US')} tokens sent.` : ''}</div>`);
    out.push(row('place', 'Place', sheet.place || ''), row('time', 'Time', sheet.time || ''), row('here', 'Present', (sheet.here || []).join(', ')));
    const full = level() === 'full';
    const user = String(ctx().name1).toLowerCase();
    for (const [person, p] of Object.entries(sheet.people || {})) {
        out.push(`<div class="tack-person">${esc(person)}</div>`);
        for (const f of BASIC_FIELDS) out.push(row(`${person}.${f}`, f, p[f] || ''));
        if (!full || person.toLowerCase() === user) continue;
        for (const f of FULL_FIELDS) out.push(row(`${person}.${f}`, LABELS[f] || f, p[f] || ''));
        out.push(row(`${person}.knows`, 'knows', (p.knows || []).join('; ')));
    }
    if (full) out.push(row('threads', LABELS.threads, (sheet.threads || []).join('; ')));
    return out.join('');
}

function saveEdit(key, value) {
    const all = sheets();
    let index = -1;
    for (let i = all.length - 1; i >= 0; i--) if (all[i]) { index = i; break; }
    if (index < 0) return;
    const sheet = clone(all[index]);
    const list = (v, sep) => v.split(sep).map(x => x.trim()).filter(Boolean);
    // the people the player names here stay on the sheet even if the story hasn't used them as names yet
    const keep = [];
    if (key === 'place' || key === 'time') sheet[key] = value.trim();
    else if (key === 'here') { sheet.here = list(value, ','); keep.push(...sheet.here); }
    else if (key === 'threads') sheet.threads = list(value, ';');
    else {
        const dot = key.lastIndexOf('.');
        const person = key.slice(0, dot), field = key.slice(dot + 1);
        const p = sheet.people[person] = sheet.people[person] || {};
        if (field === 'knows') p.knows = list(value, ';');
        else if (value.trim()) p[field] = value.trim();
        else delete p[field];
        keep.push(person);
    }
    store(index, sheet, { level: recordOf(ctx().chat[index])?.level, edited: true, keep });
    setPrompt();
}

export function bind($details) {
    $details.on('change', '[data-key]', function () { saveEdit(this.dataset.key, this.value); });
    $details.on('click', '[data-act="rebuild"]', () => {
        const last = ctx().chat.length - 1;
        if (!hasRequest()) { toastr.info('Send one message first, so there is a prompt to build from.', 'Tack'); return; }
        if (ctx().chat[last]?.is_user) { toastr.info('The sheet is built after a reply.', 'Tack'); return; }
        update(last, { rebuild: true });
    });
}

export function onSwitch() { setPrompt(); }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(ev.MESSAGE_EDITED, onMessageEdited);
    // SillyTavern saves the chat right before it says a message was sent, so a waiting save isn't needed any more
    if (ev.MESSAGE_SENT) c.eventSource.on(ev.MESSAGE_SENT, cancelSave);
    c.eventSource.on(ev.CHAT_CHANGED, () => { cancelSave(); state.status = null; state.working = false; state.error = null; state.retry = false; setPrompt(); redraw(); });
    for (const n of ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'ONLINE_STATUS_CHANGED', 'MAIN_API_CHANGED']) if (ev[n]) c.eventSource.on(ev[n], () => setTimeout(() => { setPrompt(); redraw(); }, 100));
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.hidden && pendingSave) flushSave({ now: true }); });
    setPrompt();
}

// For checking from the browser console (window.Tack.symboli) and for tests; nothing in Tack reads these.
export const lastStatus = () => state.status;
export const isWorking = () => state.working;
export const savePending = () => !!pendingSave;
/** The model's last answer as it came back, for checking how well it kept to the form. */
export const lastRaw = () => state.raw || null;
