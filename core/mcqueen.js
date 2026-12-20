// McQueen's pure logic: when to cut, what to cut, the notes request, reading the answer, and what goes in the prompt.
// No SillyTavern and no DOM, so Node can test it.
//
// The recent chat stays word for word. When it grows past a mark, the oldest stretch is cut in one block and turned
// into a chapter of short facts, written once and never rewritten. Between cuts nothing early in the prompt changes,
// so a local backend only reads the new text, and a cloud provider's cache keeps covering it.
//
// Open threads (promises, questions, what is due) live on the scene sheet, which is updated every turn. Chapters hold
// facts only.
//
// A long block is written as several chapters in a row, so a big context never squeezes a hundred messages into one
// chapter's dozen facts. And when another memory tool already keeps the chat's memory, McQueen steps back.

import { GBNF_NAME } from './symboli.js';

export const CHARS_PER_TOKEN = 3.4;                 // a little pessimistic, so the marks are hit early rather than late
export const tokensOf = (text) => Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
export const LIMITS = { facts: 12, fact: 220, title: 80 };
export const CHUNK = 6000;                          // about how many tokens of chat one chapter covers; a soft limit
export const EXCHANGE = 400;                        // tokens in one exchange (a player message and a reply) until measured

export const emptyMemory = () => ({ v: 1, cut: 0, chapters: [] });

// ---------- when and where to cut ----------

/** Room kept for the "story so far" block: about an eighth of the context, at most 3,000 tokens. */
export const notesCapFor = (context) => Math.min(3000, Math.round(Math.max(0, Number(context) || 0) * 0.12));

/** The newest messages that are never cut. A small room keeps four, so a cut can still make space. */
export const minKeepFor = (room) => (room < 3000 ? 4 : 6);

/**
 * How much room the chat has, in tokens.
 * context: SillyTavern's context size. response: tokens kept for the reply. overhead: everything in the prompt that is
 * not chat and not Memory's own notes (system prompt, card, lorebook, the scene sheet). notesCap: room kept for the notes.
 */
export function marks({ context, response = 0, overhead = 0, notesCap = 0 }) {
    const room = Math.max(0, context - response - overhead - notesCap);
    // One recall test found small models use a long context poorly, so the chat does not fill the room.
    const high = Math.floor(room * 0.75);
    const low = Math.floor(high * 0.55);
    return { room, high, low };
}

/**
 * What the prompt holds besides the chat and Memory's own text. The "story so far" block and the recalled chapters
 * are already in a measured prompt; counting them here too would take their room twice, since marks() keeps room
 * for the notes on its own.
 */
export const measureOverhead = ({ prompt, kept, notes = 0, recall = 0 }) => Math.max(0, prompt - kept - notes - recall);

/** Tokens in one exchange, from the recent messages (sizes per message; the greeting is left out). */
export function exchangeSize(sizes) {
    const recent = sizes.slice(1).filter(s => s > 0).slice(-20);
    if (recent.length < 4) return EXCHANGE;
    return Math.round(recent.reduce((a, b) => a + b, 0) / recent.length * 2);
}

/**
 * Can Memory work with this setup, and about how many exchanges fit? Pure, so Setup can call it too.
 *   context   SillyTavern's context size        overhead  everything in the prompt but the chat and Memory's notes
 *   response  tokens kept for the reply         exchange  tokens in one exchange (EXCHANGE if not known)
 * Returns the marks plus:
 *   chat       tokens left for the chat with no memory at all
 *   exchanges  about how many exchanges fit in that before the oldest messages drop off
 *   room       what is left for the chat word for word once Memory keeps room for its notes
 *   minKeep    the newest messages a cut never takes
 *   works      false when the room cannot hold those messages plus a few exchanges: Memory would cut after nearly
 *              every reply, or could never make the chat fit at all
 */
export function memoryFit({ context, overhead = 0, response = 0, exchange = EXCHANGE }) {
    const per = Math.max(1, Math.round(exchange) || EXCHANGE);
    const notes = notesCapFor(context);
    const m = marks({ context, response, overhead, notesCap: notes });
    const chat = Math.max(0, context - response - overhead);
    const minKeep = minKeepFor(m.room);
    return {
        ...m, notes, chat, minKeep, exchange: per, overhead,
        exchanges: Math.floor(chat / per),
        works: Math.floor(m.room / per) >= minKeep / 2 + 3,
    };
}

/**
 * Does the recent chat fit? sizes: tokens per message. cut: messages before it are already chapters.
 *   'ok'      it fits
 *   'behind'  it is longer than the AI can read, and catching up (saving the old part as chapters) would fix it
 *   'small'   it can never fit: the room is too small for Memory (works is false), or the newest messages alone,
 *             with room for one more exchange, are more than the room
 * The last two never offer the same fix twice: once caught up, a chat that is 'behind' is 'ok'.
 * room keeps space for the notes. chat (memoryFit's) is the whole room with no notes: before the first chapter there are
 * none, so SillyTavern sends the whole chat until it passes that, and the normal cut still works.
 */
export function roomState({ sizes, cut = 0, room, chat = null, minKeep = 6, exchange = EXCHANGE, works = true }) {
    if (!works) return 'small';
    let kept = 0;
    for (let i = cut; i < sizes.length; i++) kept += sizes[i];
    if (kept <= room * 1.02) return 'ok';
    if (cut === 0 && chat != null && kept <= chat * 1.02) return 'ok';
    let tail = 0;
    for (let i = Math.max(cut, sizes.length - minKeep); i < sizes.length; i++) tail += sizes[i];
    return tail + exchange > room ? 'small' : 'behind';
}

/**
 * Decide the next cut. sizes: tokens per message, for every message in the chat. cut: messages before this index are
 * already out. isUser: per message. breaks: indexes where a new scene starts. minKeep: never cut the last N messages.
 * Returns null, or { from, to } meaning messages [from, to) become chapters.
 */
export function planCut({ sizes, cut, isUser, breaks = [], high, low, minKeep = 6 }) {
    const n = sizes.length;
    let kept = 0;
    for (let i = cut; i < n; i++) kept += sizes[i];
    if (kept <= high || high <= 0) return null;

    // the smallest cut that brings the kept chat down to the low mark
    let to = cut, left = kept;
    while (to < n - minKeep && left > low) { left -= sizes[to]; to++; }
    if (to <= cut) return null;

    // prefer the start of a scene, if one is close enough: within a quarter of the block either way. A break earlier
    // than the cut point must still leave the kept chat under the high mark, or catching up would never end.
    const keptFrom = (b) => { let t = 0; for (let i = b; i < n; i++) t += sizes[i]; return t; };
    const span = to - cut;
    const near = breaks.filter(b => b > cut && b <= n - minKeep && Math.abs(b - to) <= Math.max(2, Math.round(span * 0.25)) && (b >= to || keptFrom(b) <= high));
    if (near.length) to = near.sort((a, b) => Math.abs(a - to) - Math.abs(b - to))[0];
    else {
        // otherwise start the kept chat on one of the player's messages, so the block ends on a finished reply
        let t = to;
        while (t < n - minKeep && !isUser[t]) t++;
        if (isUser[t]) to = t;
    }
    return to > cut ? { from: cut, to } : null;
}

/**
 * Split a block that is due into chapters of about `chunk` tokens, so a long block keeps its detail instead of
 * being squeezed into one chapter's dozen facts. The size is a soft limit: a chapter runs on to the end of a reply
 * (the next player message) or to a scene break close by, rather than stop mid-exchange, and a block under about one
 * and a half chunks stays whole. `max` is a hard limit for requests that send the passage on its own.
 * Returns [{ from, to }, ...] covering [from, to) in order.
 */
export function splitBlock({ sizes, isUser, breaks = [], from, to, chunk = CHUNK, max = Infinity }) {
    const at = [0];                                       // at[k]: tokens in messages from .. from + k - 1
    for (let i = from; i < to; i++) at.push(at.at(-1) + (sizes[i] || 0));
    const total = at.at(-1);
    const count = Math.max(1, chunk > 0 ? Math.round(total / chunk) : 1, max > 0 && Number.isFinite(max) ? Math.ceil(total / max) : 1);
    if (count < 2) return [{ from, to }];
    const step = total / count;
    const fits = (a, b) => at[b - from] - at[a - from] <= max;         // messages [a, b) in one request
    const ends = [];
    let last = from;
    for (let k = 1; k < count; k++) {
        const goal = step * k;
        let end = from + at.findIndex(t => t >= goal);
        const near = breaks.filter(b => b > last && b < to && fits(last, b) && Math.abs(at[b - from] - goal) <= step * 0.25);
        if (near.length) end = near.sort((a, b) => Math.abs(at[a - from] - goal) - Math.abs(at[b - from] - goal))[0];
        else while (end < to && !isUser[end] && fits(last, end + 1)) end++;
        if (end <= last || end >= to) continue;
        ends.push(end);
        last = end;
    }
    // a scrap left at the end goes with the chapter before it, when the two still fit in one request
    if (ends.length && total - at[ends.at(-1) - from] < step * 0.4 && fits(ends.at(-2) ?? from, to)) ends.pop();
    const pieces = [];
    let start = from;
    for (const end of [...ends, to]) { pieces.push({ from: start, to: end }); start = end; }
    return pieces;
}

/**
 * The marks in messages, for the panel. perMessage: tokens in an average message. chunk: tokens per chapter.
 * Returns { from, to, chapter }: about the last `from` to `to` messages stay word for word, and older ones become
 * chapters of about `chapter` messages each.
 */
export function cadence({ high, low, perMessage, chunk = CHUNK }) {
    const per = Math.max(1, perMessage || EXCHANGE / 2);
    const block = Math.max(0, high - low);
    const pieces = Math.max(1, Math.round(block / chunk));
    return { from: Math.round(low / per), to: Math.round(high / per), chapter: Math.max(1, Math.round(block / pieces / per)) };
}

// ---------- other memory tools ----------

/**
 * Another memory tool that keeps this chat's memory, or null. When two systems summarize one chat they repeat each other and
 * crowd the prompt, so McQueen steps back while one runs. Every signal is one the tool sets itself, checked against
 * its source (SillyTavern 1.18.0's Summarize, Summaryception 6.0.0, Memory Books 9.4.0):
 *   settings  extensionSettings      metadata  this chat's chatMetadata      prompts  extensionPrompts
 *   commands  the registered slash commands, by name (SlashCommandParser.commands)
 *   globals   where extensions put their prompt interceptors (globalThis)
 * A disabled extension's code never loads, so a tool counts only when its code is running here: its settings stay
 * behind when it is turned off. Returns { id, name } or null.
 */
export function otherMemoryTool({ settings = {}, metadata = {}, prompts = {}, commands = {}, globals = {} } = {}) {
    const has = (command) => !!commands && Object.prototype.hasOwnProperty.call(commands, command);
    const injected = (key) => !!String(prompts?.[key]?.value ?? '').trim();

    // Memory Books writes memories into a lorebook. Once it has made one in a chat, it keeps the last message that memory
    // covered in the chat's metadata; with its automatic memories on, it works in every chat.
    if (has('stmb-highest')) {
        const auto = settings.STMemoryBooks?.moduleSettings?.autoSummaryEnabled === true;
        if (auto || Number.isFinite(metadata?.STMemoryBooks?.highestMemoryProcessed)) return { id: 'memorybooks', name: 'Memory Books' };
    }
    // Summaryception summarizes every chat while its switch is on, and puts its summary in under its own key.
    const scLoaded = typeof globals?.summaryceptionGenerateInterceptor === 'function' || has('sc-status');
    if (injected('summaryception') || (scLoaded && settings.summaryception?.enabled !== false)) return { id: 'summaryception', name: 'Summaryception' };
    // SillyTavern's own Summarize: its summary is in the prompt, or it writes one by itself with the main model.
    const sum = settings.memory || {};
    const sumOff = (settings.disabledExtensions || []).includes('memory');
    if (!sumOff && (injected('1_memory') || (sum.source === 'main' && !sum.memoryFrozen && Number(sum.promptInterval) > 0))) return { id: 'summarize', name: "SillyTavern's Summarize" };
    return null;
}

/**
 * What the panel says when a Memory job is dropped, by why: 'player' (the AI started writing: a sent message, a swipe,
 * a regenerate, a continue, an impersonation, or a group member's turn; also anything unknown), 'stopped' (they stopped
 * it), 'chat' (the chat changed), 'replaced' (a newer job took its place), 'off' (Tack was switched off).
 * job: 'chapter' or 'catchup'. null means say nothing.
 */
export function pausedLine(job, why = 'player') {
    if (why === 'replaced' || why === 'off') return null;
    if (job === 'catchup') {
        if (why === 'stopped') return 'Catch up stopped. Press it again to go on.';
        if (why === 'chat') return 'Catch up stopped when the chat changed. Press it again to go on.';
        return 'Catch up paused when the AI started writing. Press it again to go on.';
    }
    if (job === 'fresh') {
        if (why === 'stopped') return 'Fresh start stopped. Press it again to go on.';
        if (why === 'chat') return 'Fresh start stopped when the chat changed. Press it again to go on.';
        return 'Fresh start paused when the AI started writing. Press it again to go on.';
    }
    // a chapter that was due is planned again after the next reply, so it is never lost
    if (why === 'chat') return null;
    if (why === 'stopped') return 'Stopped. The chapter will be saved after the next reply.';
    return 'Paused when the AI started writing. The chapter will be saved after the next reply.';
}

// ---------- the notes request ----------

const norm = (s) => String(s || '').toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') : t; };

/**
 * anchor: the opening words of the last message in the block, so the model knows where the block ends.
 * start: the opening words of its first message, for a block that does not start right after the "story so far"
 * notes (the second and later chapters of a long block).
 */
export function buildNotesInstruction({ anchor, start = '', user, whole = false }) {
    const which = whole
        ? 'Write notes on the passage above.'
        : start
            ? `Write notes on the chat messages above, from the message that begins: "${start}" up to and including the message that begins: "${anchor}". Leave out everything before and after those messages, and do not repeat anything the "story so far" notes already say.`
            : `Write notes on the chat messages above, from the first one after any "story so far" notes up to and including the message that begins: "${anchor}". Leave out everything after that message, and do not repeat anything the "story so far" notes already say.`;
    return [
        '[Pause the story. Do not continue it. You are now writing notes on an earlier part of it.]',
        which,
        '',
        'Answer in exactly this form, one item per line:',
        'title = a few words naming this part',
        'when = the time or date in the story, if it is stated',
        'fact = Name, Name | one thing that happened or was learned, in one short sentence',
        '',
        'Rules:',
        `- Five to twelve facts, in the order they happened. Before the bar, name the people the fact is about. ${user} is the player.`,
        '- Facts only: what was done, said, decided, given, or found out, and who now knows it. No mood, no description, no opinions.',
        '- Each fact must stand without the others: use names, not "he" or "she".',
        '- Only what the story states. Never guess and never add what might happen next.',
    ].filter(l => l !== '').join('\n').replace(/\nRules:/, '\n\nRules:').replace(/\nAnswer in exactly/, '\n\nAnswer in exactly');
}

export function buildNotesGrammar() {
    return [
        // every repeat is bounded: with plain sampling a model can loop inside an open-ended line until it runs out of tokens
        // No newline is required after the last line. A real model ends its turn right after its last sentence, and a
        // grammar that still wanted a newline there forced it to keep writing: it looped until it ran out of tokens.
        'root ::= "title = " text ("\\n" "when = " text)? ("\\n" fact){3,12}',
        'fact ::= "fact = " names " | " text',
        'names ::= name (", " name)*',
        ...GBNF_NAME,
        'text ::= [^\\n|]{3,200}',
    ].join('\n');
}

/** A line where the same few words come round three times or more: the model got stuck. */
export function looped(text) {
    const words = norm(text).split(' ');
    const counts = new Map();
    for (let i = 0; i + 3 <= words.length; i++) {
        const gram = words.slice(i, i + 3).join(' ');
        counts.set(gram, (counts.get(gram) || 0) + 1);
        if (counts.get(gram) >= 3) return true;
    }
    return false;
}

const SMALL = new Set(['the', 'and', 'that', 'with', 'for', 'his', 'her', 'not', 'was', 'were', 'has', 'had', 'from', 'into', 'about', 'will', 'she', 'they', 'them', 'him', 'tells', 'told', 'says', 'said']);
/** Whether two facts say the same thing in slightly different words. Both arguments are already normalized. */
export function similar(a, b) {
    if (a === b) return true;
    const words = (s) => new Set(s.split(' ').filter(w => w.length > 2 && !SMALL.has(w)));
    const x = words(a), y = words(b);
    let shared = 0;
    for (const w of x) if (y.has(w)) shared++;
    // four shared words at least: two facts about the same people share their names and little else
    return shared >= 4 && shared / Math.min(x.size, y.size) > 0.8;
}

/** Every fact the memory already holds, so a new chapter does not say them again. */
export const knownFacts = (mem) => (mem.chapters || []).flatMap(c => (c.facts || []).map(f => f.text));

/** Parse the model's answer. Lines that do not fit the form are ignored (open threads live on the scene sheet). */
export function parseNotes(text) {
    const out = { title: '', when: '', facts: [] };
    for (const raw of String(text || '').split(/\r?\n/)) {
        const m = /^\s*[-*]?\s*(title|when|fact)\s*=\s*(.+?)\s*$/i.exec(raw);
        if (!m) continue;
        const key = m[1].toLowerCase(), value = m[2];
        if (key === 'title') out.title = out.title || value;
        else if (key === 'when') out.when = out.when || value;
        else {
            const bar = value.indexOf('|');
            if (bar < 0) out.facts.push({ who: [], text: value.trim() });
            else out.facts.push({ who: value.slice(0, bar).split(',').map(s => s.trim()).filter(Boolean), text: value.slice(bar + 1).trim() });
        }
    }
    return out;
}

/**
 * Keep what can be trusted. A fact about a person who never appears in the block is dropped: it came from somewhere else.
 * Returns { notes, dropped }.
 */
export function checkNotes(notes, blockText, { user, known = [] } = {}) {
    const text = norm(blockText);
    const dropped = [];
    const seen = known.map(norm);             // facts earlier chapters already hold
    const facts = [];
    for (const f of notes.facts) {
        const body = clip(f.text, LIMITS.fact);
        if (body.length < 8) { dropped.push({ ...f, why: 'too short' }); continue; }
        if (looped(body)) { dropped.push({ ...f, why: 'looped' }); continue; }
        const strangers = f.who.filter(n => norm(n) !== norm(user) && !text.includes(norm(n).split(' ')[0]));
        if (strangers.length) { dropped.push({ ...f, why: `${strangers[0]} is not in this part` }); continue; }
        if (seen.some(s => similar(s, norm(body)))) { dropped.push({ ...f, why: 'said twice' }); continue; }
        seen.push(norm(body));
        facts.push({ who: f.who, text: body });
        if (facts.length >= LIMITS.facts) break;
    }
    return {
        notes: {
            title: clip(notes.title, LIMITS.title) || 'Earlier',
            when: clip(notes.when, LIMITS.title),
            facts,
        },
        dropped,
    };
}

/**
 * Add a chapter. Nothing in older chapters changes. `end` marks the last message of the block (its send date), so a
 * chapter can tell later whether the messages it was written from are still there.
 */
export function addChapter(mem, { from, to, notes, state = [], end = '' }) {
    const next = JSON.parse(JSON.stringify(mem));
    next.chapters.push({
        id: (next.chapters.at(-1)?.id || 0) + 1,
        from, to, end,
        title: notes.title, when: notes.when || '',
        facts: notes.facts,
        state,                                              // lines from the scene sheet at the end of the block, if any
    });
    next.cut = Math.max(next.cut, to);
    return next;
}

/**
 * Keep the chapters whose messages are still in the chat. `marks` holds each message's send date, in order.
 * A chapter is found by its last message's send date. When messages before that one were deleted (or inserted), it is
 * found nearby, and the chapter moves with it: its messages are all still there. A chapter goes, with every chapter
 * after it (the chat between them would be sent nowhere), when its last message is gone: deleted, deleted back past
 * and written again, or a branch made from before it. A chapter from 0.2 has no send date and is checked by length.
 * Returns the memory unchanged when every chapter holds where it was, else a new one (fewer chapters, or the same ones
 * moved).
 */
export function validateMemory(mem, marks) {
    const chapters = mem.chapters || [];
    const kept = [];
    let moved = false, prevOld = 0, prevNew = 0;
    for (const c of chapters) {
        const at = c.end ? findMark(marks, String(c.end), c.to - 1, prevNew) : (c.to <= marks.length ? c.to - 1 : -1);
        if (at < 0) break;
        const to = at + 1;
        // a chapter starts where the one before it ended; the first starts where it did, moved as far as its end
        const from = c.from === prevOld ? prevNew : Math.max(prevNew, Math.min(c.from + (to - c.to), to - 1));
        if (to <= from) break;
        if (to !== c.to || from !== c.from) moved = true;
        kept.push(to === c.to && from === c.from ? c : { ...c, from, to });
        prevOld = c.to;
        prevNew = to;
    }
    if (!moved && kept.length === chapters.length) return mem;
    return { ...mem, chapters: kept, cut: kept.length ? kept.at(-1).to : 0 };
}

/** Where `mark` sits in `marks` at `from` or later: `at` itself when it is there, else the nearest place, or -1. */
function findMark(marks, mark, at, from) {
    if (at >= from && String(marks[at] ?? '') === mark) return at;
    let best = -1;
    for (let i = from; i < marks.length; i++) {
        if (String(marks[i] ?? '') === mark && (best < 0 || Math.abs(i - at) < Math.abs(best - at))) best = i;
    }
    return best;
}

// ---------- what goes in the prompt ----------

function chapterText(c) {
    const head = `Part ${c.id}: ${c.title}${c.when ? ` (${c.when})` : ''}`;
    const facts = (c.facts || []).map(f => `- ${f.text}`);
    const state = (c.state || []).length ? [`  At the end of it: ${c.state.join('; ')}.`] : [];
    return [head, ...facts, ...state].join('\n');
}

/**
 * The stable block before the chat. Chapters go in whole, in story order, newest kept first when room runs out:
 * the oldest ones step back to a one-line title. Returns { text, back: [ids of chapters that stepped back] }.
 */
export function renderNotes(mem, { cap = 2500, count = tokensOf } = {}) {
    const chapters = mem.chapters || [];
    if (!chapters.length) return { text: '', back: [] };
    const frame = '[The story so far, in order. These things happened; build on them and do not contradict them.\n';
    let budget = cap - count(frame) - 4;
    const full = [];
    for (let i = chapters.length - 1; i >= 0; i--) {
        const cost = count(chapterText(chapters[i])) + 1;
        if (cost > budget && full.length) break;           // the newest chapter always goes in whole
        budget -= cost;
        full.unshift(chapters[i].id);
    }
    const back = chapters.filter(c => !full.includes(c.id)).map(c => c.id);
    const lines = [];
    if (back.length) lines.push(`Earlier still: ${chapters.filter(c => back.includes(c.id)).map(c => `${c.title}${c.when ? ` (${c.when})` : ''}`).join('; ')}.`);
    for (const c of chapters) if (full.includes(c.id)) lines.push(chapterText(c));
    return { text: `${frame}${lines.join('\n')}]`, back };
}

/** Words that can call a stepped-back chapter back: the people in its facts, and the capitalized words of its title. */
export function chapterNames(c, { user } = {}) {
    const names = new Set();
    for (const f of c.facts || []) for (const n of f.who || []) names.add(n);
    for (const w of String(c.title || '').match(/(?<![\p{L}\p{M}])\p{Lu}\p{Ll}{3,}(?![\p{L}\p{M}])/gu) || []) names.add(w);
    names.delete(user);
    return [...names].filter(n => n && n.length > 2);
}

/**
 * Facts from stepped-back chapters whose names come up in the recent messages. They go at the end of the prompt for
 * this turn only, so calling one back never makes the backend reread the chat.
 */
export function recall(mem, back, recentText, { max = 2, cap = 500, user, count = tokensOf } = {}) {
    const text = norm(recentText);
    const hits = [];
    for (const c of mem.chapters || []) {
        if (!back.includes(c.id)) continue;
        const score = chapterNames(c, { user }).filter(n => new RegExp(`\\b${norm(n).split(' ')[0]}\\b`).test(text)).length;
        if (score) hits.push({ c, score });
    }
    hits.sort((a, b) => b.score - a.score || b.c.id - a.c.id);
    const picked = [];
    let budget = cap;
    for (const { c } of hits.slice(0, max)) {
        const body = chapterText(c);
        if (count(body) > budget && picked.length) break;
        budget -= count(body);
        picked.push(c);
    }
    if (!picked.length) return '';
    picked.sort((a, b) => a.id - b.id);
    return `[From earlier in the story:\n${picked.map(chapterText).join('\n')}]`;
}

/** Lines McQueen takes from Symboli's scene sheet at the end of a block: what people know and how they stand. */
export function stateFromSheet(sheet, { user } = {}) {
    if (!sheet) return [];
    const out = [];
    for (const [name, p] of Object.entries(sheet.people || {})) {
        if (String(name).toLowerCase() === String(user || '').toLowerCase()) continue;
        for (const k of p.knows || []) out.push(`${name} knows ${k}`);
        if (p.stance) out.push(`${name} toward ${user}: ${p.stance}`);
    }
    return out.slice(0, 6);
}
