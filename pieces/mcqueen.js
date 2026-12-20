// McQueen: keeps long chats fast and remembered. The recent chat stays word for word; older stretches are cut in
// blocks and kept as chapters of short facts. When another memory tool already keeps the chat's memory, it steps back.
import { emptyMemory, memoryFit, measureOverhead, exchangeSize, roomState, cadence, planCut, splitBlock, otherMemoryTool, pausedLine, notesCapFor, buildNotesInstruction, buildNotesGrammar, parseNotes, checkNotes, knownFacts, addChapter, validateMemory, renderNotes, recall, stateFromSheet, tokensOf, CHUNK } from '../core/mcqueen.js';
import { active, ctx, esc, isLocal, contextSize, promptRole, narratorLine, record, listOf, IN_CHAT } from '../lib/util.js';
import { wroteThinking } from '../core/symboli.js';
import { queue } from '../lib/queue.js';
import { hasRequest, lastPrompt, lastMessages, contentText, lastResponseTokens, tokens, ask } from '../lib/backend.js';
import * as symboli from './symboli.js';
import * as cozzene from './cozzene.js';

export const id = 'mcqueen';
export const name = 'McQueen';
export const role = 'Memory';
export const icon = 'fa-book-bookmark';
export const help = [
    "Long chats get too big for the AI to read all at once. When that happens, Tack saves the oldest part as a short chapter of what happened, so the AI still remembers it.",
    "Tack never edits your messages. It keeps the chapters inside the chat, and you can read or fix them under the arrow.",
    "When replies keep falling into the same phrases or patterns, Fresh start saves everything before your last message as chapters, so the next reply works from what happened instead of the AI's recent wording. The AI rereads the story once, and Undo puts the chapters back.",
    "If SillyTavern's Summarize, Summaryception, or Memory Books is already keeping a chat's memory, Memory steps back there, so the two don't repeat each other.",
];

const STORE = 'tack_memory';             // in the chat's metadata
const RECALL_KEY = 'tack_mcqueen';
const PER_MESSAGE = 8;                        // the turn marks around each message
const NOTES_TOKENS = 500;
// notesIn and recallIn: tokens of Memory's own text in the prompt being built; sentFrom: the first message it sent.
// due: where a block the player interrupted ends, so the rest of it is saved after the next reply.
// cutFlag: false, or what last changed the notes before the chat: 'cut', 'edited', 'dropped', or 'switch'.
// catchUp: the Catch up or Fresh start job writing chapters now. fresh: what Undo puts back after a fresh start.
const state = { overhead: null, back: [], status: null, cutFlag: false, catchUp: null, fresh: null, notesIn: 0, recallIn: 0, sentFrom: 0, due: 0 };
let redraw = () => {};

const OLD_STORE = 'outrider_memory';        // Tack was called Outrider up to 0.3
const saved = () => ctx().chatMetadata?.[STORE] || ctx().chatMetadata?.[OLD_STORE];
export const memory = () => saved() || emptyMemory();
function saveMemory(mem) { const md = ctx().chatMetadata; md[STORE] = mem; delete md[OLD_STORE]; ctx().saveMetadataDebounced(); }

/** Each message's send date, which stays the same through edits and is copied into branches. */
const stamps = () => ctx().chat.map(m => String(m.send_date ?? ''));
/** Which chat is open, so a job never saves into a chat it was not started in. */
const chatKey = () => { try { return String(ctx().getCurrentChatId?.() ?? ''); } catch { return ''; } };

/**
 * Moves the chapters along when messages before their end were deleted, and drops a chapter whose last message is gone
 * (deleted, or a branch from before it), with the chapters after it. True if any went.
 */
function checkMemory() {
    const mem = saved();
    if (!mem?.chapters?.length) return false;
    const kept = validateMemory(mem, stamps());
    if (kept === mem) return false;
    saveMemory(kept);
    // chapters that only moved change nothing the AI reads: the same notes, the same messages after them
    const gone = mem.chapters.slice(kept.chapters.length);
    if (!gone.length) return false;
    flagNotes('dropped');
    say(droppedLine(gone), 'ok');
    return true;
}

function droppedLine(gone) {
    const first = gone[0].id, last = gone.at(-1).id;
    const what = gone.length === 1
        ? `Chapter ${first} was dropped because its last message is gone from this chat.`
        : `Chapters ${first} ${gone.length === 2 ? 'and' : 'to'} ${last} were dropped because the last message of chapter ${first} is gone from this chat.`;
    const edited = gone.filter(c => c.edited).map(c => c.id);
    if (!edited.length) return what;
    return `${what} Your changes to ${edited.length === 1 ? 'chapter' : 'chapters'} ${listOf(edited)} went with ${gone.length === 1 ? 'it' : 'them'}.`;
}

/**
 * The notes before the chat changed, so the next turn rereads once. A cut or a fresh start is named over anything else.
 * Anything but the fresh start itself changes the chapters it would undo, so its Undo goes.
 */
function flagNotes(why) {
    if (!state.cutFlag || why === 'cut' || why === 'fresh' || why === 'undo') state.cutFlag = why;
    if (why !== 'fresh') state.fresh = null;
}

/**
 * Once after the notes before the chat changed, what changed them: 'cut' (a block was cut and its chapter written),
 * 'fresh' (the player asked for a fresh start), 'undo' (and undid it), 'edited' (the player edited a chapter), 'dropped'
 * (a chapter was dropped), or 'switch' (Tack was turned on again); false otherwise. The speed check reads it: that one
 * reread is expected.
 */
export function takeCutFlag() { const f = state.cutFlag; state.cutFlag = false; return f; }

/** Another memory tool keeping this chat's memory ({ id, name }), or null. Memory rests while one does. */
export function resting() {
    const c = ctx();
    return otherMemoryTool({ settings: c.extensionSettings, metadata: c.chatMetadata, prompts: c.extensionPrompts, commands: c.SlashCommandParser?.commands, globals: globalThis });
}

const notesCap = () => notesCapFor(contextSize());
const sizes = () => ctx().chat.map(m => (m.is_system ? 0 : tokens(m.mes) + PER_MESSAGE));
const isUser = () => ctx().chat.map(m => !!m.is_user && !m.is_system);
const keptTokens = (s = sizes(), cut = memory().cut) => { let t = 0; for (let i = cut; i < s.length; i++) t += s[i]; return t; };

/** The marks and the room, from the measured overhead (a quarter of the context until a reply was measured). */
export function currentMarks(s = sizes()) {
    const size = contextSize();
    return memoryFit({ context: size, response: lastResponseTokens(), overhead: state.overhead ?? Math.round(size * 0.25), exchange: exchangeSize(s) });
}

/**
 * For the Setup check: whether Memory can work with this context, preset, and card, and about how many exchanges fit
 * (see memoryFit in core/mcqueen.js). null until a reply was measured.
 */
export function fit() {
    if (state.overhead == null) return null;
    return currentMarks();
}

/** Where the chat stands: the marks, the kept chat, and 'ok', 'behind', or 'small' (see roomState). */
function roomNow() {
    const s = sizes();
    const mem = memory();
    const m = currentMarks(s);
    const kept = keptTokens(s, mem.cut);
    // nothing is judged on a guess: the overhead is measured on the first reply
    const where = state.overhead == null ? 'ok' : roomState({ sizes: s, cut: mem.cut, room: m.room, chat: m.chat, minKeep: m.minKeep, exchange: m.exchange, works: m.works });
    return { s, mem, m, kept, state: where, over: kept > m.room * 1.02 };
}

/** For Speed: 'ok', 'behind' (Catch up would help), or 'small' (Memory can't make room), or null while Memory rests. */
export function roomStateNow() { return resting() ? null : roomNow().state; }

/** The prompt around the chat changed (another preset, system prompt, or setup): what was measured no longer holds. */
export function forgetOverhead() { state.overhead = null; redraw(); }

// ---------- what the model sees ----------

/** Leaves the cut messages out of what is sent and puts the chapters in front of the chat. */
export function intercept(chat) {
    state.notesIn = 0;
    state.sentFrom = 0;
    if (!active() || resting()) return;
    checkMemory();
    const mem = memory();
    if (!mem.chapters.length) return;
    // the outgoing list holds the chat's messages that are not hidden, in order, and the hidden tool calls SillyTavern
    // keeps when tool calling is on (script.js: coreChat)
    let tools = false;
    try { tools = !!ctx().isToolCallingSupported?.(); } catch { tools = false; }
    const visible = ctx().chat.map((m, i) => (!m.is_system || (tools && Array.isArray(m.extra?.tool_invocations)) ? i : -1)).filter(i => i >= 0);
    let drop = 0;
    while (drop < chat.length && drop < visible.length && visible[drop] < mem.cut) drop++;
    if (drop) chat.splice(0, drop);
    state.sentFrom = mem.cut;
    // Counted at a fixed rate, not the measured one: which chapters go in whole must not change when the rate is
    // measured again, or the block at the top of the chat changes and the whole chat is reread
    const notes = renderNotes(mem, { cap: notesCap(), count: tokensOf });
    state.back = notes.back;
    if (notes.text) {
        chat.unshift(narratorLine('Story so far', notes.text));
        state.notesIn = tokens(notes.text) + PER_MESSAGE;
    }
}

function onGenerationStarted(_type, _opts, dryRun) {
    if (dryRun) return;
    const c = ctx();
    let text = '';
    if (active() && !resting()) {
        const mem = memory();
        const back = renderNotes(mem, { cap: notesCap(), count: tokensOf }).back;
        if (back.length) text = recall(mem, back, c.chat.filter(m => !m.is_system).slice(-3).map(m => m.mes).join('\n'), { user: c.name1, count: tokens });
    }
    state.recallIn = text ? tokens(text) + PER_MESSAGE : 0;
    c.setExtensionPrompt(RECALL_KEY, text, IN_CHAT, 2, false, promptRole());
}

/** Call after the request is kept: measures what the prompt holds besides the chat and Memory's own notes. */
export function onRequest(_data, dryRun) {
    if (dryRun || !hasRequest()) return;
    const prompt = tokens(lastPrompt() || lastMessages().map(m => contentText(m.content)).join('\n'));
    // When the prompt is at the limit, SillyTavern has already dropped old messages to make it fit, so the prompt no
    // longer holds all the kept chat and the sum would come out too small. Keep the last good measurement then.
    const trimmed = prompt + lastResponseTokens() >= contextSize() * 0.97;
    if (!trimmed || state.overhead == null) {
        state.overhead = measureOverhead({ prompt, kept: keptTokens(sizes(), state.sentFrom), notes: state.notesIn, recall: state.recallIn });
    }
}

// ---------- cutting a block and writing its chapters ----------

function anchorOf(text) {
    const flat = String(text || '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
    return flat.length > 70 ? flat.slice(0, 70).replace(/\s+\S*$/, '') : flat;
}
function lastRealBefore(index) {
    const chat = ctx().chat;
    for (let i = index - 1; i >= 0; i--) if (!chat[i].is_system) return i;
    return -1;
}
function firstRealFrom(index, to) {
    const chat = ctx().chat;
    for (let i = index; i < to; i++) if (!chat[i].is_system) return i;
    return -1;
}
const blockText = (from, to) => ctx().chat.slice(from, to).filter(m => !m.is_system).map(m => `${m.name}: ${m.mes}`).join('\n\n');
const sheetAt = (index) => (active() ? symboli.currentSheet(index) : null);
/** A request that sends the passage on its own must fit in the context with its instruction and answer. */
const pieceLimit = () => Math.max(1500, contextSize() - NOTES_TOKENS - 800);
function say(text, tone = 'quiet') { state.status = text ? { text, tone } : null; redraw(); }

function savedLine(done) {
    const first = done[0], last = done.at(-1);
    if (done.length === 1) return `Saved messages ${first.from + 1} to ${first.to} as chapter ${first.id}, "${first.title}".`;
    return `Saved messages ${first.from + 1} to ${last.to} as chapters ${first.id} to ${last.id}.`;
}

function maybeCut(index) {
    if (!active() || !hasRequest() || state.catchUp) return;
    const c = ctx();
    const target = c.chat[index];
    if (!target || target.is_user || target.is_system || index !== c.chat.length - 1) return;
    // resting, or the chat does not fit: line() says so for as long as it lasts
    if (resting()) { say(null); return; }
    const dropped = checkMemory();
    // nothing is cut on a guess: after another preset or Set up the room is unknown until the player's next turn
    // measures it (a /sendas message can come in between)
    if (state.overhead == null) { if (!dropped) say(null); return; }
    const now = roomNow();
    if (now.state !== 'ok') { if (!dropped) say(null); return; }
    const { s, mem, m } = now;
    const users = isUser();
    const breaks = symboli.sceneBreaks();
    let plan = planCut({ sizes: s, cut: mem.cut, isUser: users, breaks, high: m.high, low: m.low, minKeep: m.minKeep });
    // the rest of a block the player interrupted is saved now, even if the chat is under the mark again
    if (!plan && state.due > mem.cut && state.due <= s.length - m.minKeep) plan = { from: mem.cut, to: state.due };
    // what it did last turn is shown for one turn
    if (!plan) { state.due = 0; if (!dropped) say(null); return; }

    // a local model already holds the chat, so it is asked at the end of it; a cloud model gets each passage alone
    const local = isLocal();
    const pieces = splitBlock({ sizes: s, isUser: users, breaks, from: plan.from, to: plan.to, chunk: CHUNK, max: local ? Infinity : pieceLimit() });
    state.due = plan.to;
    const chat0 = chatKey();
    queue.add({
        name: 'mcqueen',
        first: true,
        onDrop: (why) => { if (chatKey() === chat0) say(pausedLine('chapter', why)); },
        run: async (signal) => {
            const done = [];
            for (const [k, piece] of pieces.entries()) {
                const chat = ctx().chat;
                if (chat[index] !== target || index !== chat.length - 1 || chatKey() !== chat0) return;
                if (resting()) { say(null); return; }              // another memory tool took over meanwhile
                if (piece.from < memory().cut) continue;           // already saved another way
                const first = firstRealFrom(piece.from, piece.to), end = lastRealBefore(piece.to);
                if (first < 0 || end < piece.from) continue;       // nothing but hidden messages
                say(pieces.length > 1
                    ? `Saving messages ${piece.from + 1} to ${piece.to}, chapter ${k + 1} of ${pieces.length}…`
                    : `Saving messages ${piece.from + 1} to ${piece.to} as a chapter…`);
                const block = blockText(piece.from, piece.to);
                const instruction = local
                    ? buildNotesInstruction({ anchor: anchorOf(chat[end].mes), start: piece.from > plan.from ? anchorOf(chat[first].mes) : '', user: c.name1 })
                    : buildNotesInstruction({ whole: true, user: c.name1 });
                let answer;
                try {
                    answer = await ask({ instruction, reply: target.mes, passage: block, grammar: buildNotesGrammar(), maxTokens: NOTES_TOKENS, signal });
                } catch (e) {
                    if (!signal.aborted) say('Couldn\'t save the chapter this time. It will try again after the next reply.', 'bad');
                    throw e;
                }
                const { notes, dropped: thrown } = checkNotes(parseNotes(answer), block, { user: c.name1, known: knownFacts(memory()) });
                state.raw = { answer, dropped: thrown };
                record({ piece: 'memory', from: piece.from, to: piece.to, passage: block, user: c.name1, answer, facts: notes.facts.length });
                if (wroteThinking(answer)) { say('Threw this chapter out: the AI wrote its thinking instead of notes. It will try again after the next reply.', 'bad'); return; }
                if (notes.facts.length < 3) { say(`The chapter for messages ${piece.from + 1} to ${piece.to} came back too thin to trust. It will try again after the next reply.`, 'bad'); return; }
                if (ctx().chat[index] !== target || chatKey() !== chat0) return;
                saveMemory(addChapter(memory(), { from: piece.from, to: piece.to, end: stamps()[piece.to - 1], notes, state: stateFromSheet(sheetAt(end), { user: c.name1 }) }));
                flagNotes('cut');
                done.push({ from: piece.from, to: piece.to, id: memory().chapters.at(-1).id, title: notes.title });
            }
            state.due = 0;
            if (done.length) say(savedLine(done), 'ok');
        },
    });
}

// One-time work for a chat that was already long: its old part is turned into chapters in pieces. These requests stand
// alone, so a local backend rereads the chat once afterward.
export function catchUp() {
    if (!active()) return;
    if (state.catchUp) { if (state.catchUp.kind === 'catchup') state.catchUp.halt(); return; }
    if (resting()) return;
    if (!hasRequest()) { toastr.info('Send one message first, so there is a way to reach the model.', 'Tack'); return; }
    checkMemory();
    const now = roomNow();
    // a chat that can never fit is not offered a catch up: it would end where it started (line() says why)
    if (now.state === 'small') { redraw(); return; }
    const { s, m, mem } = now;
    if (now.kept <= m.high) { say('Nothing to catch up on. The whole chat fits.'); return; }
    // the same cut the normal path would make, taken in pieces small enough for one request each
    const users = isUser();
    const breaks = symboli.sceneBreaks();
    const whole = planCut({ sizes: s, cut: mem.cut, isUser: users, breaks, high: m.low, low: m.low, minKeep: m.minKeep });
    if (!whole) { say('Nothing to catch up on.'); return; }
    writeChapters('catchup', splitBlock({ sizes: s, isUser: users, breaks, from: whole.from, to: whole.to, chunk: CHUNK, max: pieceLimit() }));
}

/**
 * Fresh start, for when replies keep falling into the same phrases and patterns (what Summaryception's Slop Breaker
 * does): everything before the player's last message becomes chapters now, so the next reply works from the story's
 * facts and that last exchange instead of rereading its own recent wording. A reread the player asked for, once; Undo
 * puts the chapters back as they were.
 */
export function freshStart() {
    if (!active()) return;
    if (state.catchUp) { if (state.catchUp.kind === 'fresh') state.catchUp.halt(); return; }
    if (resting()) return;
    if (!hasRequest()) { toastr.info('Send one message first, so there is a way to reach the model.', 'Tack'); return; }
    checkMemory();
    const mem = memory();
    const to = freshPoint();
    if (to <= mem.cut || firstRealFrom(mem.cut, to) < 0) { say('Nothing to start fresh from: everything before your last message is in chapters already.'); return; }
    writeChapters('fresh', splitBlock({ sizes: sizes(), isUser: isUser(), breaks: symboli.sceneBreaks(), from: mem.cut, to, chunk: CHUNK, max: pieceLimit() }));
}

/** Where the chat stays word for word after a fresh start: from the player's last message. -1 when there is none. */
function freshPoint() {
    const chat = ctx().chat;
    for (let i = chat.length - 1; i > 0; i--) if (chat[i].is_user && !chat[i].is_system) return i;
    return -1;
}

/** Puts the chapters back as they were before the last fresh start, while nothing else has changed them. */
export function undoFresh() {
    const f = state.fresh;
    if (!f || state.catchUp || chatKey() !== f.chat) return;
    state.fresh = null;
    saveMemory(f.before);
    checkMemory();
    flagNotes('undo');
    say('Undid the fresh start. The chapters are back as they were.', 'ok');
}

const JOB_WORDS = {
    catchup: {
        doing: (k, n) => `Catching up: chapter ${k} of ${n}…`,
        done: (saved) => `Caught up: ${saved.length} ${saved.length === 1 ? 'chapter' : 'chapters'} written.`,
        thin: 'A chapter came back too thin to trust, so catch up stopped there.',
        nothing: 'Nothing to catch up on.',
        failed: 'Catch up stopped because the AI didn\'t answer. Press it to try again.',
    },
    fresh: {
        doing: (k, n) => (n > 1 ? `Fresh start: saving chapter ${k} of ${n}…` : 'Fresh start: saving the story so far as a chapter…'),
        done: (saved) => `Fresh start: messages ${saved[0].from + 1} to ${saved.at(-1).to} are ${saved.length === 1 ? 'a chapter' : `${saved.length} chapters`} now. The next reply reads the story once.`,
        thin: 'A chapter came back too thin to trust, so the fresh start stopped there.',
        nothing: 'Nothing to start fresh from: everything before your last message is in chapters already.',
        failed: 'The fresh start stopped because the AI didn\'t answer. Press it to try again.',
    },
};

/**
 * Writes chapters for the pieces in a row, one request each, on the player's say: Catch up ('catchup') or Fresh start
 * ('fresh'). The requests send each passage on its own. Stop ends the request in flight at once.
 */
function writeChapters(kind, pieces) {
    const c = ctx();
    const words = JOB_WORDS[kind];
    const job = state.catchUp = { kind, done: 0, total: pieces.length, stop: false, chat: chatKey(), abort: null, before: memory(), saved: [] };
    const finish = (text, tone) => {
        if (state.catchUp !== job) return;
        state.catchUp = null;
        // the fresh start's Undo sits on the line that says what it did, drawn with it
        const undo = kind === 'fresh' && state.fresh?.job === job;
        state.status = text ? { text, tone, ...(undo ? { undo: true } : {}) } : null;
        // Cozzene: a finished job pleases her, a fresh start gets its own face, a thin or failed one worries her
        if (tone === 'bad') cozzene.react('worried', 'Memory stumbled! See below.');
        else if (text && !job.stop && job.saved.length && text === words.done(job.saved)) {
            cozzene.react(kind === 'fresh' ? 'fresh' : 'happy', kind === 'fresh' ? 'Fresh start! Clean track!' : 'Caught up!');
        }
        redraw();
    };
    // Stop ends the request in flight at once; a piece still waiting in line never starts
    job.halt = () => { job.stop = true; if (job.abort) job.abort(); else finish(pausedLine(kind, 'stopped')); };
    const next = () => {
        if (state.catchUp !== job) return;
        const piece = pieces[job.done];
        if (!piece || job.stop) { finish(job.stop ? pausedLine(kind, 'stopped') : job.saved.length ? words.done(job.saved) : words.nothing, 'ok'); return; }
        queue.add({
            name: `mcqueen-${kind}`,
            onDrop: (why) => {
                if (state.catchUp !== job) return;
                // another chat is open now: nothing about this one is said there
                if (why === 'chat' && chatKey() !== job.chat) { state.catchUp = null; say(null); return; }
                finish(pausedLine(kind, why));
            },
            run: async (signal) => {
                if (state.catchUp !== job) return;
                if (resting()) { finish(null); return; }           // another memory tool took over meanwhile
                const mine = new AbortController();
                const relay = () => mine.abort();
                signal.addEventListener('abort', relay);
                job.abort = () => mine.abort();
                try {
                    say(words.doing(job.done + 1, job.total));
                    const text = blockText(piece.from, piece.to);
                    const instruction = buildNotesInstruction({ whole: true, user: c.name1 });
                    const answer = await ask({ instruction, passage: text, standalone: true, grammar: buildNotesGrammar(), maxTokens: NOTES_TOKENS, signal: mine.signal });
                    if (state.catchUp !== job || chatKey() !== job.chat) return;
                    const { notes } = checkNotes(parseNotes(answer), text, { user: c.name1, known: knownFacts(memory()) });
                    record({ piece: 'memory', from: piece.from, to: piece.to, passage: text, user: c.name1, answer, facts: notes.facts.length, catchUp: kind === 'catchup', fresh: kind === 'fresh' });
                    if (wroteThinking(answer) || notes.facts.length < 3) { finish(words.thin, 'bad'); return; }
                    if (piece.from >= memory().cut) {
                        // a fresh start reaches the present, so its chapters carry where things stood, as a normal cut's do
                        const where = kind === 'fresh' ? stateFromSheet(sheetAt(lastRealBefore(piece.to)), { user: c.name1 }) : [];
                        saveMemory(addChapter(memory(), { from: piece.from, to: piece.to, end: stamps()[piece.to - 1], notes, state: where }));
                        flagNotes(kind === 'fresh' ? 'fresh' : 'cut');
                        if (kind === 'fresh' && !job.saved.length) state.fresh = { before: job.before, chat: job.chat, job };
                        job.saved.push(piece);
                    }
                    job.done++;
                    setTimeout(next, 0);
                } catch (e) {
                    if (signal.aborted) throw e;                   // the queue dropped it, and onDrop says why
                    if (job.stop) { finish(pausedLine(kind, 'stopped')); return; }
                    // without this, one failed request left the job running forever and stopped every cut after it
                    finish(words.failed, 'bad');
                    throw e;
                } finally {
                    signal.removeEventListener('abort', relay);
                    job.abort = null;
                }
            },
        });
    };
    redraw();
    next();
}

// ---------- the panel ----------

function smallLine(now) {
    const m = now.m;
    if (!m.works) return `Too little room for Memory here: the chat fits about ${m.exchanges} ${m.exchanges === 1 ? 'exchange' : 'exchanges'}.`;
    return 'The newest messages are too long to fit with a new reply.';
}
function smallDetails(now) {
    const m = now.m;
    if (!m.works) {
        const need = Math.ceil(((m.minKeep / 2 + 3) * m.exchange + m.notes) / m.exchange);
        return `Your preset, the card, and room for the reply leave room for about ${m.exchanges} ${m.exchanges === 1 ? 'exchange' : 'exchanges'} of chat. Memory needs room for about ${need}, so it waits, and the oldest messages drop off as the chat grows. A larger context size or a lighter preset fixes this.`;
    }
    return `The last ${m.minKeep} messages are longer than the room the AI has once a new reply is added, so saving older messages as chapters can't make enough room. A larger context size fixes this.`;
}

export function line() {
    const other = resting();
    if (other) return { text: `Memory is resting: ${other.name} is handling this chat.`, tone: 'quiet' };
    const now = roomNow();
    const job = state.catchUp;
    const action = job ? { act: job.kind, label: 'Stop' } : now.state === 'behind' ? { act: 'catchup', label: 'Catch up' } : null;
    if (state.status) {
        const { undo, ...status } = state.status;
        return { ...status, action: action || (undo && state.fresh ? { act: 'fresh-undo', label: 'Undo' } : null) };
    }
    // a problem stays until it is gone
    if (now.state === 'small') return { text: smallLine(now), tone: now.over ? 'bad' : 'warn' };
    if (now.state === 'behind') return { text: 'This chat is longer than the AI can read, so its start is being cut off.', tone: 'bad', action };
    const m = now.m;
    if (m.high <= 0) return { text: 'Starts after the next reply.', tone: 'quiet' };
    const parts = now.mem.chapters.length;
    const left = Math.ceil((m.high - now.kept) / m.exchange);
    const when = left <= 1 ? 'after the next reply' : `in about ${left} replies`;
    return { text: parts ? `${parts} ${parts === 1 ? 'chapter' : 'chapters'} saved; the next is due ${when}.` : `The first chapter is due ${when}.`, tone: 'quiet' };
}

export function details() {
    const mem = memory();
    const other = resting();
    const out = [];
    let canCatchUp = !other;
    if (other) {
        const parts = mem.chapters.length;
        out.push(`<div class="tack-quiet tack-why">${esc(other.name)} keeps this chat's memory, so Tack's Memory adds nothing here and makes no requests of its own.${parts ? ` The ${parts === 1 ? 'chapter' : `${parts} chapters`} below ${parts === 1 ? 'stays' : 'stay'} saved for when it runs again.` : ''}</div>`);
    } else {
        const now = roomNow();
        const m = now.m;
        if (now.state === 'small') { out.push(`<div class="tack-quiet">${esc(smallDetails(now))}</div>`); canCatchUp = false; }
        else if (m.high > 0) {
            const c = cadence({ high: m.high, low: m.low, perMessage: m.exchange / 2 });
            out.push(`<div class="tack-quiet tack-why">About the last ${c.from} to ${c.to} messages stay word for word. Older ones are saved as chapters of about ${c.chapter} messages each.</div>`);
            if (now.state === 'behind') out.push('<div class="tack-quiet tack-why">Catch up saves the old part of this chat as chapters, so the AI can read the rest again.</div>');
        }
    }
    const job = state.catchUp;
    const button = (act, label, title) => ` <span class="menu_button tack-button is-small" data-act="${act}" title="${esc(title)}">${job ? 'Stop' : label}</span>`;
    const catchUpButton = (canCatchUp && !job) || job?.kind === 'catchup' ? button('catchup', 'Catch up', 'Turn the old part of a long chat into chapters') : '';
    const canFresh = canCatchUp && freshPoint() > mem.cut && firstRealFrom(mem.cut, freshPoint()) >= 0;
    const freshButton = (canFresh && !job) || job?.kind === 'fresh'
        ? button('fresh', 'Fresh start', 'When replies keep repeating themselves: save everything before your last message as chapters, so the next reply works from what happened instead of the recent wording. The AI rereads the story once.')
        : '';
    out.push('<div class="tack-label">Chapters</div>' + (catchUpButton || freshButton ? `<div class="tack-actions">${catchUpButton}${freshButton}</div>` : ''));
    if (state.fresh && !job && state.fresh.chat === chatKey()) out.push('<div class="tack-quiet"><span class="tack-link" data-act="fresh-undo">Undo the fresh start</span></div>');
    if (!mem.chapters.length) out.push(`<div class="tack-quiet">None yet.</div>`);
    for (const c of mem.chapters) {
        out.push(`<div class="tack-chapter" data-chapter="${c.id}">
            <div class="tack-row"><span class="tack-key">${c.id}</span><input class="text_pole tack-input" data-field="title" value="${esc(c.title)}"></div>
            <div class="tack-quiet">Messages ${c.from + 1} to ${c.to}${c.when ? ` · ${esc(c.when)}` : ''}${!other && state.back.includes(c.id) ? ' · <span title="Shortened to its title for room. It comes back in full when its names come up.">shortened</span>' : ''}</div>
            <textarea class="text_pole tack-facts" data-field="facts" rows="${Math.min(10, Math.max(3, c.facts.length))}">${esc(c.facts.map(f => f.text).join('\n'))}</textarea>
        </div>`);
    }
    return out.join('');
}

function saveChapterEdit(chapterId, field, value) {
    const mem = JSON.parse(JSON.stringify(memory()));
    const c = mem.chapters.find(x => x.id === chapterId);
    if (!c) return;
    if (field === 'title') c.title = value.trim() || c.title;
    else {
        const old = new Map(c.facts.map(f => [f.text, f.who]));
        c.facts = value.split('\n').map(t => t.trim().replace(/^[-*]\s*/, '')).filter(Boolean).map(t => ({ who: old.get(t) || [], text: t }));
        c.edited = true;
    }
    saveMemory(mem);
    flagNotes('edited');       // the chapters changed, so the next turn rereads once
}

export function bind($el) {
    $el.on('click', '[data-act="catchup"]', () => catchUp());
    $el.on('click', '[data-act="fresh"]', () => freshStart());
    $el.on('click', '[data-act="fresh-undo"]', () => undoFresh());
    $el.on('change', '[data-field]', function () { saveChapterEdit(Number(this.closest('[data-chapter]').dataset.chapter), this.dataset.field, this.value); });
}

export function onSwitch() { flagNotes('switch'); state.status = null; }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.MESSAGE_RECEIVED, (index, type) => { if (type !== 'first_message') maybeCut(index); });
    c.eventSource.on(ev.CHAT_CHANGED, () => {
        Object.assign(state, { overhead: null, status: null, catchUp: null, fresh: null, back: [], cutFlag: false, notesIn: 0, recallIn: 0, sentFrom: 0, due: 0 });
        if (active()) checkMemory();
        redraw();
    });
    // indexes after a deleted message move down, so a block left half saved is planned again from scratch
    if (ev.MESSAGE_DELETED) c.eventSource.on(ev.MESSAGE_DELETED, () => { state.due = 0; if (active()) checkMemory(); setTimeout(redraw, 100); });
    for (const n of ['MAIN_API_CHANGED', 'SETTINGS_UPDATED']) if (ev[n]) c.eventSource.on(ev[n], () => setTimeout(redraw, 100));
    // another preset changes what the prompt holds around the chat: the room is measured again on the next reply
    for (const n of ['PRESET_CHANGED', 'OAI_PRESET_CHANGED_AFTER']) if (ev[n]) c.eventSource.on(ev[n], forgetOverhead);
}

export const isCatchingUp = () => !!state.catchUp;
/** The model's last notes answer as it came back, and what was thrown away. */
export const lastRaw = () => state.raw || null;
