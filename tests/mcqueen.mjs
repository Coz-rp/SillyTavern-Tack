// node tests/mcqueen.mjs
import assert from 'node:assert/strict';
import { tokensOf, emptyMemory, marks, planCut, buildNotesInstruction, buildNotesGrammar, parseNotes, checkNotes, addChapter, renderNotes, recall, chapterNames, stateFromSheet, looped, similar, knownFacts, validateMemory, notesCapFor, minKeepFor, measureOverhead, exchangeSize, memoryFit, roomState, splitBlock, cadence, otherMemoryTool, pausedLine, CHUNK, EXCHANGE } from '../core/mcqueen.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const atest = async (name, fn) => { await fn(); n++; console.log('ok', name); };

test('marks leave room for the reply, the rest of the prompt, and the notes', () => {
    const m = marks({ context: 32768, response: 1024, overhead: 6000, notesCap: 2500 });
    assert.equal(m.room, 23244);
    assert.equal(m.high, 17433);
    assert.equal(m.low, 9588);
    assert.equal(marks({ context: 2048, response: 1024, overhead: 2000 }).high, 0);
    assert.deepEqual([notesCapFor(8192), notesCapFor(16384), notesCapFor(200000)], [983, 1966, 3000]);
});

// H6: the measured prompt already holds the "story so far" block and the recall, and marks() keeps room for the notes
// on its own. 32K, 400-token replies, 5,500 of system prompt and card, 2,500 of notes, 12,000 of kept chat.
test('Memory\'s own notes are not counted twice', () => {
    const prompt = 5500 + 2500 + 120 + 12000;            // 120: a recalled chapter
    const overhead = measureOverhead({ prompt, kept: 12000, notes: 2500, recall: 120 });
    assert.equal(overhead, 5500);
    const fixed = memoryFit({ context: 32768, response: 400, overhead });
    const before = memoryFit({ context: 32768, response: 400, overhead: prompt - 12000 });     // what 0.4.0 measured
    assert.equal(fixed.room, 32768 - 400 - 5500 - 3000);
    assert.ok(fixed.high - before.high >= 1900, `the first cut comes later: ${before.high} -> ${fixed.high}`);
    assert.equal(measureOverhead({ prompt: 3000, kept: 5000 }), 0, 'a trimmed prompt never gives a negative overhead');
});

// H7: the Reddit RX 9060 XT case. 8K, Outrider Heavy plus card about 5,500, replies 400, messages about 250 tokens.
test('Memory knows when it cannot work, and how many exchanges fit', () => {
    const heavy = memoryFit({ context: 8192, overhead: 5500, response: 400, exchange: 500 });
    assert.deepEqual([heavy.room, heavy.minKeep, heavy.exchanges, heavy.works], [1309, 4, 4, false]);
    const small = memoryFit({ context: 8192, overhead: 2000, response: 450 });          // Outrider (small)
    assert.deepEqual([small.minKeep, small.exchanges, small.works], [6, 14, true]);
    assert.equal(memoryFit({ context: 32768, overhead: 5500, response: 400 }).works, true);
    assert.equal(memoryFit({ context: 4096, overhead: 3000, response: 512 }).works, false);
    assert.equal(memoryFit({ context: 8192, overhead: 5500, response: 400 }).exchange, EXCHANGE, 'a default exchange');
    assert.deepEqual([minKeepFor(2999), minKeepFor(3000)], [4, 6]);
});

test('an exchange is measured from the recent messages', () => {
    assert.equal(exchangeSize([900, 200]), EXCHANGE, 'too few to tell');
    assert.equal(exchangeSize([2000, 300, 250, 0, 250, 300]), 550, 'the greeting and hidden messages are left out');
});

test('a small room keeps four messages, so a cut can still make space', () => {
    const sizes = Array(12).fill(250), isUser = sizes.map((_, i) => i % 2 === 1);
    const six = planCut({ sizes, isUser, cut: 0, high: 2000, low: 1000 });
    const four = planCut({ sizes, isUser, cut: 0, high: 2000, low: 1000, minKeep: minKeepFor(2500) });
    assert.ok(six.to <= 6 && four.to > six.to, `${six.to} then ${four.to}`);
});

test('where the chat stands: fits, behind (catch up helps), or small (it never can)', () => {
    const base = { room: 4000, minKeep: 6, exchange: 400 };
    assert.equal(roomState({ ...base, sizes: Array(10).fill(300) }), 'ok');
    assert.equal(roomState({ ...base, sizes: Array(30).fill(300) }), 'behind');
    assert.equal(roomState({ ...base, sizes: Array(30).fill(300), cut: 20 }), 'ok', 'chapters already cover the start');
    assert.equal(roomState({ ...base, sizes: Array(30).fill(700) }), 'small', 'six messages and a reply are more than the room');
    assert.equal(roomState({ ...base, sizes: Array(3).fill(100), works: false }), 'small');
    // the H7 case can never fit: no "Catch up" is offered, so the old loop cannot start
    const h7 = memoryFit({ context: 8192, overhead: 5500, response: 400, exchange: 500 });
    assert.equal(roomState({ sizes: Array(12).fill(250), room: h7.room, minKeep: h7.minKeep, exchange: h7.exchange, works: h7.works }), 'small');
});

test('catching up ends: a chat that is behind is fine after one catch up', () => {
    const fit = memoryFit({ context: 8192, overhead: 2000, response: 450 });
    const sizes = Array(80).fill(200), isUser = sizes.map((_, i) => i % 2 === 1);
    assert.equal(roomState({ sizes, room: fit.room, minKeep: fit.minKeep, exchange: fit.exchange }), 'behind');
    // a scene break a quarter of the block back would leave far more than the room; it is passed over
    const whole = planCut({ sizes, isUser, cut: 0, high: fit.low, low: fit.low, minKeep: fit.minKeep, breaks: [55] });
    assert.ok(whole.to > 55, `cut to ${whole.to}`);
    assert.equal(roomState({ sizes, cut: whole.to, room: fit.room, minKeep: fit.minKeep, exchange: fit.exchange }), 'ok');
});

const chat = (count, size = 200) => ({ sizes: Array(count).fill(size), isUser: Array.from({ length: count }, (_, i) => i % 2 === 1) });   // 0 is the greeting

test('no cut under the high mark', () => {
    assert.equal(planCut({ ...chat(40), cut: 0, high: 9000, low: 5000 }), null);
});

test('a cut brings the chat down to the low mark and starts on the player', () => {
    const c = chat(60);                                   // 12,000 tokens
    const p = planCut({ ...c, cut: 0, high: 9000, low: 5000 });
    assert.equal(p.from, 0);
    assert.ok(c.isUser[p.to], 'kept chat starts on a player message');
    const left = c.sizes.slice(p.to).reduce((a, b) => a + b, 0);
    assert.ok(left <= 5000 && left > 4400, `left ${left}`);
});

test('a cut prefers a nearby scene break', () => {
    const c = chat(60);
    const plain = planCut({ ...c, cut: 0, high: 9000, low: 5000 }).to;
    assert.equal(planCut({ ...c, cut: 0, high: 9000, low: 5000, breaks: [plain - 4, 10] }).to, plain - 4);
    assert.equal(planCut({ ...c, cut: 0, high: 9000, low: 5000, breaks: [5] }).to, plain);      // too far to matter
});

test('a later cut starts from the last one, and the newest messages are never cut', () => {
    const c = chat(100);
    const p = planCut({ ...c, cut: 36, high: 9000, low: 5000 });
    assert.equal(p.from, 36);
    assert.ok(p.to > 36 && p.to <= 94);
    const tiny = planCut({ sizes: Array(8).fill(3000), isUser: [false, true, false, true, false, true, false, true], cut: 0, high: 9000, low: 5000 });
    assert.ok(tiny.to <= 2);
});

const block = `Sam steps into the Gray Market just after midnight. Mara keeps a sealed tin behind the counter and tells Sam he is late. Tyler watches the door in his oilskin coat. Sam asks for the letter; Mara says there is no letter. Tyler walks out into the rain. Mara admits the letter was opened before it reached her and promises to find out who opened it.`;

const answer = `title = The Gray Market
when = just after midnight
fact = Sam, Mara | Sam arrived late at the Gray Market to collect a letter from Mara.
fact = Mara | Mara kept a sealed tin behind the counter.
fact = Mara, Sam | Mara first denied having the letter, then admitted it had been opened before it reached her.
fact = Tyler | Tyler watched the door and left into the rain.
fact = Oswin | Oswin paid for the letter in gold.
fact = Mara, Sam | Mara first denied having the letter, then admitted it had been opened before it reached her.
thread = Mara promised to find out who opened the letter
Here are the notes you asked for!`;

test('parse the notes', () => {
    const p = parseNotes(answer);
    assert.equal(p.title, 'The Gray Market');
    assert.equal(p.when, 'just after midnight');
    assert.equal(p.facts.length, 6);
    assert.deepEqual(p.facts[0].who, ['Sam', 'Mara']);
    assert.deepEqual(Object.keys(p), ['title', 'when', 'facts'], 'thread lines are ignored: open threads live on the scene sheet');
});

test('facts about someone who is not in the block are dropped, and so are repeats', () => {
    const { notes, dropped } = checkNotes(parseNotes(answer), block, { user: 'Sam' });
    assert.equal(notes.facts.length, 4);
    assert.deepEqual(dropped.map(d => d.why), ['Oswin is not in this part', 'said twice']);
    assert.equal(notes.threads, undefined, 'threads live on the scene sheet now');
});

const chapter = (mem, from, to, text) => addChapter(mem, { from, to, notes: checkNotes(parseNotes(text), block + ' Oswin Bell Dara', { user: 'Sam' }).notes });

test('chapters are added in order', () => {
    let mem = chapter(emptyMemory(), 0, 24, answer);
    assert.equal(mem.cut, 24);
    assert.equal(mem.chapters[0].id, 1);
    mem = chapter(mem, 24, 50, `title = The Ferry
fact = Mara, Bell | Mara learned that Bell opened the letter.
fact = Sam | Sam paid the ferryman.
fact = Bell | Bell fled across the river.`);
    assert.equal(mem.cut, 50);
    assert.equal(mem.chapters[0].facts.length, 5, 'older facts are never rewritten');
    assert.equal(mem.chapters[1].threads, undefined);
});

test('chapters go when the messages they were written from are gone', () => {
    const marks = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const notes = { title: 'x', facts: [] };
    let mem = addChapter(emptyMemory(), { from: 0, to: 24, notes, end: 'd23' });
    mem = addChapter(mem, { from: 24, to: 50, notes, end: 'd49' });
    assert.equal(validateMemory(mem, marks), mem, 'all there: unchanged');
    const rewound = validateMemory(mem, marks.slice(0, 40));
    assert.deepEqual(rewound.chapters.map(c => c.id), [1]);
    assert.equal(rewound.cut, 24);
    const rewritten = marks.slice(0, 30).concat(Array.from({ length: 30 }, (_, i) => `new${i}`));
    assert.deepEqual(validateMemory(mem, rewritten).chapters.map(c => c.id), [1], 'deleted back, then written again past the mark');
    const branch = validateMemory(mem, marks.slice(0, 10));
    assert.deepEqual([branch.chapters.length, branch.cut], [0, 0]);
    const old = { v: 1, cut: 24, chapters: [{ id: 1, from: 0, to: 24, title: 'x', facts: [] }] };
    assert.equal(validateMemory(old, marks), old, 'a chapter from 0.2 has no mark and is checked by length only');
    assert.equal(validateMemory(old, marks.slice(0, 5)).chapters.length, 0);
});

// safety/memory-drops-all-chapters-on-one-delete: one stray message deleted early in a long chat cost every chapter.
test('a deleted message that ends no chapter moves the chapters, and keeps them all, edits too', () => {
    const marks = Array.from({ length: 220 }, (_, i) => `d${i}`);
    const notes = { title: 'x', facts: [] };
    let mem = emptyMemory();
    for (const [from, to] of [[0, 40], [40, 80], [80, 120], [120, 160], [160, 200]]) mem = addChapter(mem, { from, to, notes, end: `d${to - 1}` });
    mem.chapters[2].edited = true;
    const without = (i) => marks.filter((_, k) => k !== i);
    const early = validateMemory(mem, without(12));
    assert.deepEqual(early.chapters.map(c => [c.id, c.from, c.to]), [[1, 0, 39], [2, 39, 79], [3, 79, 119], [4, 119, 159], [5, 159, 199]]);
    assert.equal(early.cut, 199);
    assert.equal(early.chapters[2].edited, true, 'the player\'s edit is kept');
    const inside = validateMemory(mem, without(100));
    assert.deepEqual(inside.chapters.map(c => [c.from, c.to]), [[0, 40], [40, 80], [80, 119], [119, 159], [159, 199]], 'only the chapters from the gap on move');
    assert.equal(validateMemory(mem, without(210)), mem, 'a message after the chapters changes nothing');
    const two = validateMemory(mem, marks.filter((_, k) => k !== 5 && k !== 150));
    assert.deepEqual(two.chapters.map(c => c.to), [39, 79, 119, 158, 198]);
    // the last message of chapter 3 is gone: it goes, and the chapters after it with it, or their messages would be cut
    // from the prompt with no chapter in front of them
    const end = validateMemory(mem, without(119));
    assert.deepEqual([end.chapters.map(c => c.id), end.cut], [[1, 2], 80]);
});

// text/F6: before the first chapter there are no notes, so the chat has the notes' room too.
test('a chat with no chapters is behind only once SillyTavern really cuts its start', () => {
    const fit = memoryFit({ context: 32768, response: 1024, overhead: 4000 });
    assert.deepEqual([fit.room, fit.chat], [24744, 27744]);
    const sizes = Array(130).fill(200);                        // 26,000 tokens
    const base = { sizes, room: fit.room, chat: fit.chat, minKeep: fit.minKeep, exchange: 400 };
    assert.equal(roomState(base), 'ok', 'SillyTavern still sends the whole chat');
    assert.equal(roomState({ ...base, sizes: Array(150).fill(200) }), 'behind', '30,000 tokens: its start is cut off');
    assert.equal(roomState({ ...base, cut: 2 }), 'behind', 'with chapters, their notes take that room');
});

test('the notes block, and chapters stepping back when it is full', () => {
    let mem = chapter(emptyMemory(), 0, 24, answer);
    mem = chapter(mem, 24, 50, 'title = The Ferry\nfact = Mara, Bell | Mara learned that Bell opened the letter.\nfact = Sam | Sam paid the ferryman.\nfact = Bell | Bell fled across the river.');
    const all = renderNotes(mem, { cap: 2500 });
    assert.deepEqual(all.back, []);
    assert.ok(all.text.indexOf('Part 1: The Gray Market (just after midnight)') < all.text.indexOf('Part 2: The Ferry'));
    assert.ok(!all.text.includes('Still open'));
    const tight = renderNotes(mem, { cap: 95 });
    assert.deepEqual(tight.back, [1]);
    assert.ok(tight.text.includes('Earlier still: The Gray Market (just after midnight).'));
    assert.ok(!tight.text.includes('sealed tin') && tight.text.includes('Bell fled'));
    assert.equal(renderNotes(emptyMemory()).text, '');
    // counted at a measured rate, more fits
    assert.deepEqual([renderNotes(mem, { cap: 140 }).back, renderNotes(mem, { cap: 140, count: (t) => Math.ceil(t.length / 4.3) }).back], [[1], []], 'at 4.3 characters a token both fit');
});

test('a stepped-back chapter comes back when its names come up', () => {
    let mem = chapter(emptyMemory(), 0, 24, answer);
    mem = chapter(mem, 24, 50, 'title = The Ferry\nfact = Mara, Bell | Mara learned that Bell opened the letter.\nfact = Sam | Sam paid the ferryman.\nfact = Bell | Bell fled across the river.');
    assert.deepEqual(chapterNames(mem.chapters[0], { user: 'Sam' }).sort(), ['Gray', 'Mara', 'Market', 'Oswin', 'Tyler']);
    const hit = recall(mem, [1], 'I wonder what became of Tyler and his coat.', { user: 'Sam' });
    assert.ok(hit.startsWith('[From earlier in the story:') && hit.includes('Tyler watched the door'));
    assert.equal(recall(mem, [1], 'I look at the river.', { user: 'Sam' }), '');
    assert.equal(recall(mem, [], 'Tyler again.', { user: 'Sam' }), '', 'chapters still in the block are not repeated');
});

test('the request and the grammar', () => {
    const ask = buildNotesInstruction({ anchor: 'Mara turns the lamp down', user: 'Sam' });
    assert.ok(ask.includes('begins: "Mara turns the lamp down"') && !ask.includes('thread') && !ask.includes('closed ='));
    assert.ok(ask.includes('the first one after any "story so far" notes'));
    assert.ok(buildNotesInstruction({ whole: true, user: 'Sam' }).includes('the passage above'));
    assert.ok(buildNotesGrammar().startsWith('root ::= "title = "'));
    // the second chapter of a long block names where it starts, too
    const later = buildNotesInstruction({ anchor: 'Mara turns the lamp down', start: 'Sam knocks twice', user: 'Sam' });
    assert.ok(later.includes('from the message that begins: "Sam knocks twice" up to and including the message that begins: "Mara turns the lamp down"'));
    assert.ok(!later.includes('the first one after'));
});

// M10: at a big context the block is a third of the room. One chapter of a dozen facts for 200 messages loses most of
// them, so the block is written as chapters of about 6,000 tokens each.
test('a long block is written as several chapters, each ending on a finished reply', () => {
    const sizes = Array(400).fill(200), isUser = sizes.map((_, i) => i % 2 === 1);
    const pieces = splitBlock({ sizes, isUser, from: 0, to: 300, chunk: CHUNK });
    assert.equal(pieces.length, 10);
    assert.equal(pieces[0].from, 0);
    assert.equal(pieces.at(-1).to, 300);
    for (let i = 1; i < pieces.length; i++) {
        assert.equal(pieces[i].from, pieces[i - 1].to, 'no gaps and no overlaps');
        assert.ok(isUser[pieces[i].from], 'each chapter after the first starts on a player message');
    }
    for (const p of pieces) assert.ok((p.to - p.from) * 200 <= CHUNK * 1.5, 'a soft limit, never far past it');
});

test('the chapter size is a soft limit', () => {
    const sizes = Array(100).fill(200), isUser = sizes.map((_, i) => i % 2 === 1);
    assert.deepEqual(splitBlock({ sizes, isUser, from: 10, to: 50, chunk: CHUNK }), [{ from: 10, to: 50 }], '8,000 tokens stay one chapter');
    assert.equal(splitBlock({ sizes, isUser, from: 0, to: 46, chunk: CHUNK }).length, 2, 'past one and a half chunks it splits');
    assert.equal(splitBlock({ sizes, isUser, from: 0, to: 40, chunk: CHUNK, max: 3000 }).length, 3, 'a request sent on its own must fit');
    const atBreak = splitBlock({ sizes, isUser, from: 0, to: 60, chunk: CHUNK, breaks: [28] });
    assert.equal(atBreak[0].to, 28, 'a scene break close by wins');
    const lopsided = splitBlock({ sizes: [...Array(30).fill(200), ...Array(10).fill(30)], isUser, from: 0, to: 40, chunk: 3000 });
    assert.ok(lopsided.at(-1).to - lopsided.at(-1).from > 10, 'a scrap at the end goes with the chapter before it');
    // catching up at 8K: every passage sent on its own fits the context, whatever the soft limit would like
    const max = 8192 - 500 - 800;
    for (const p of splitBlock({ sizes: Array(120).fill(230), isUser, from: 0, to: 110, chunk: CHUNK, max })) {
        const size = (p.to - p.from) * 230;
        assert.ok(size <= max, `${size} tokens in one request`);
    }
});

test('the panel speaks in messages', () => {
    const fit = memoryFit({ context: 32768, overhead: 5500, response: 400 });
    assert.deepEqual(cadence({ high: fit.high, low: fit.low, perMessage: 200 }), { from: 49, to: 90, chapter: 40 });
    const big = memoryFit({ context: 200000, overhead: 8000, response: 2000 });
    assert.equal(cadence({ high: big.high, low: big.low, perMessage: 200 }).chapter, 29, 'chapters stay small on a big context');
});

// Section 5 item 5. The keys below are the ones each tool's own code sets (read from their source in the user's ST).
test('another memory tool running in this chat is noticed', () => {
    assert.equal(otherMemoryTool({}), null);
    assert.equal(otherMemoryTool(), null);
    // Memory Books: loaded (its slash command is registered), and it made a memory here or makes them by itself
    const mbLoaded = { commands: { 'stmb-highest': {} } };
    assert.equal(otherMemoryTool(mbLoaded), null, 'installed but not used in this chat');
    assert.equal(otherMemoryTool({ ...mbLoaded, metadata: { STMemoryBooks: { highestMemoryProcessed: 41 } } })?.name, 'Memory Books');
    assert.equal(otherMemoryTool({ ...mbLoaded, metadata: { STMemoryBooks: { sceneStart: null, sceneEnd: null } } }), null, 'it writes empty markers to every chat');
    assert.equal(otherMemoryTool({ ...mbLoaded, settings: { STMemoryBooks: { moduleSettings: { autoSummaryEnabled: true } } } })?.id, 'memorybooks');
    assert.equal(otherMemoryTool({ metadata: { STMemoryBooks: { highestMemoryProcessed: 41 } } }), null, 'turned off: its code is not loaded');
    // Summaryception: its interceptor is loaded and its switch is on, or its summary is in the prompt
    const sc = { globals: { summaryceptionGenerateInterceptor() {} }, settings: { summaryception: { enabled: true } } };
    assert.equal(otherMemoryTool(sc)?.name, 'Summaryception');
    assert.equal(otherMemoryTool({ ...sc, settings: { summaryception: { enabled: false } } }), null);
    assert.equal(otherMemoryTool({ settings: { summaryception: { enabled: true } } }), null, 'settings left behind by a disabled copy');
    assert.equal(otherMemoryTool({ prompts: { summaryception: { value: '<auto_injected_historical_context>x' } } })?.id, 'summaryception');
    // SillyTavern's Summarize: a summary in the prompt, or writing them itself with the main model
    assert.equal(otherMemoryTool({ prompts: { '1_memory': { value: '[Summary: Sam met Mara.]' } } })?.name, "SillyTavern's Summarize");
    assert.equal(otherMemoryTool({ prompts: { '1_memory': { value: '' } } }), null);
    assert.equal(otherMemoryTool({ settings: { memory: { source: 'main', promptInterval: 10, memoryFrozen: false } } })?.id, 'summarize');
    assert.equal(otherMemoryTool({ settings: { memory: { source: 'main', promptInterval: 0 } } }), null, 'interval 0: never on its own');
    assert.equal(otherMemoryTool({ settings: { memory: { source: 'main', promptInterval: 10, memoryFrozen: true } } }), null);
    assert.equal(otherMemoryTool({ settings: { memory: { source: 'extras', promptInterval: 10 } } }), null, 'the old Extras API, not set up');
    assert.equal(otherMemoryTool({ settings: { disabledExtensions: ['memory'], memory: { source: 'main', promptInterval: 10 } } }), null);
});

// L5: the queue passes why a job was dropped. requests/F8, text/F10: 'player' is any generation the player starts (a
// swipe, a regenerate, a continue, an impersonation, a group member's turn), so it never claims they sent a message.
test('a paused job says why', () => {
    assert.equal(pausedLine('catchup', 'player'), 'Catch up paused when the AI started writing. Press it again to go on.');
    assert.equal(pausedLine('catchup', 'stopped'), 'Catch up stopped. Press it again to go on.');
    assert.match(pausedLine('catchup', 'chat'), /when the chat changed/);
    assert.equal(pausedLine('catchup', 'something new'), pausedLine('catchup', 'player'), 'anything unknown reads as the player');
    assert.equal(pausedLine('chapter'), 'Paused when the AI started writing. The chapter will be saved after the next reply.');
    for (const job of ['chapter', 'catchup']) assert.ok(!/sent a message/.test(pausedLine(job, 'player')));
    assert.match(pausedLine('chapter', 'stopped'), /^Stopped\./);
    for (const why of ['replaced', 'off']) for (const job of ['chapter', 'catchup']) assert.equal(pausedLine(job, why), null);
    assert.equal(pausedLine('chapter', 'chat'), null, 'that chat is not on screen any more');
    assert.equal(pausedLine('fresh', 'stopped'), 'Fresh start stopped. Press it again to go on.');
    assert.equal(pausedLine('fresh', 'player'), 'Fresh start paused when the AI started writing. Press it again to go on.');
    assert.match(pausedLine('fresh', 'chat'), /^Fresh start stopped when the chat changed/);
    for (const why of ['replaced', 'off']) assert.equal(pausedLine('fresh', why), null);
});

test('what is taken from the scene sheet', () => {
    const sheet = { people: { Mara: { knows: ['the letter was opened'], stance: 'cold' }, Sam: { knows: ['x'] } } };
    assert.deepEqual(stateFromSheet(sheet, { user: 'Sam' }), ['Mara knows the letter was opened', 'Mara toward Sam: cold']);
    assert.deepEqual(stateFromSheet(null), []);
});

test('token estimate', () => assert.equal(tokensOf('a'.repeat(340)), 100));

// The cases below come from a real run on Gemma 4 31B.
test('a line where the model got stuck is caught', () => {
    assert.ok(looped("Mara's suspicion of the laptop bag contents.of the laptop bag contents.of the laptop bag contents.of the laptop bag"));
    assert.ok(!looped('Sam promises to pay his half of the rent through the end of the lease.'));
});

test('the same fact in other words is caught, a different fact about the same people is not', () => {
    const n = (s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
    assert.ok(similar(n('Tyler arrives and gives Sam the laptop bag.'), n('Tyler gives Sam a laptop bag.')));
    assert.ok(!similar(n('Sam tells Mara that Tyler is coming to drop off a laptop.'), n('Sam tells Mara Tyler is his reference.')));
});

test('a new chapter does not repeat what earlier chapters hold', () => {
    const mem = addChapter(emptyMemory(), { from: 0, to: 17, notes: { title: 'Tyler\'s Visit', facts: [{ who: ['Sam', 'Tyler'], text: 'Tyler arrives and gives Sam the laptop bag.' }] } });
    const text = 'Sam and Mara and Tyler talk about Denver and the laptop bag.';
    const answer = 'title = The Morning After\nfact = Sam, Tyler | Tyler gives Sam a laptop bag.\nfact = Sam, Mara | Sam tells Mara he applied for a job in Denver.\nfact = Sam, Mara | Sam shows Mara the salary range.\nfact = Sam, Mara | Sam offers to let Mara choose his replacement roommate.\nthread = the laptop.of the laptop.of the laptop.of the laptop.\nclosed = noneof the laptop';
    const { notes, dropped } = checkNotes(parseNotes(answer), text, { user: 'Sam', known: knownFacts(mem) });
    assert.equal(notes.facts.length, 3);
    assert.equal(dropped[0].why, 'said twice');
});

test('the grammar lets the answer end without a last newline', () => {
    const g = buildNotesGrammar();
    assert.ok(g.includes('("\\n" fact){3,12}') && !g.includes('text "\\n"\n'));
});

// ---------- the SillyTavern glue, on a fake SillyTavern ----------
// Just enough of getContext() for pieces/mcqueen.js: an event bus, a chat, and a fake fetch for the notes requests.

const handlers = {};
const C = {
    chat: [], chatMetadata: {}, extensionSettings: { tack: { enabled: true } }, extensionPrompts: {},
    mainApi: 'textgenerationwebui', textCompletionSettings: { type: 'koboldcpp' }, chatCompletionSettings: {},
    getTextGenServer: () => (C.textCompletionSettings.type === 'koboldcpp' ? 'http://127.0.0.1:5001' : 'https://openrouter.ai/api'),
    maxContext: 16384, onlineStatus: 'test-model', name1: 'Sam', name2: 'Mara', powerUserSettings: { instruct: { enabled: false } },
    SlashCommandParser: { commands: {} }, chatId: 'chat-a', getCurrentChatId: () => C.chatId,
    saveMetadataDebounced() {}, saveSettingsDebounced() {}, getRequestHeaders: () => ({}), substituteParams: (s) => s,
    setExtensionPrompt(key, value) { C.extensionPrompts[key] = { value }; },
    extractMessageFromData: (d) => d?.choices?.[0]?.text ?? d?.results?.[0]?.text ?? d?.content ?? '',
    eventTypes: { GENERATION_STARTED: 'gs', MESSAGE_RECEIVED: 'mr', CHAT_CHANGED: 'cc', MESSAGE_DELETED: 'md', MAIN_API_CHANGED: 'mac', SETTINGS_UPDATED: 'su', PRESET_CHANGED: 'pc', OAI_PRESET_CHANGED_AFTER: 'opca' },
    eventSource: { on(e, f) { (handlers[e] ||= []).push(f); }, emit(e, ...a) { for (const f of handlers[e] || []) f(...a); } },
};
globalThis.SillyTavern = { getContext: () => C };
globalThis.toastr = { info() {}, warning() {}, error() {} };

const mc = await import('../pieces/mcqueen.js');
const { queue } = await import('../lib/queue.js');
const { keepRequest, tokens, measure, charsPerToken, lastPrompt } = await import('../lib/backend.js');
mc.start(() => {});

const tick = () => new Promise(r => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 500 && (queue.busy || mc.isCatchingUp()); i++) await tick(); await tick(); };
// a message of `size` tokens as Memory counts it (8 of them are the turn marks around it)
const words = (i, size) => `${i % 2 ? 'Sam' : 'Mara'} talks about the letter, line ${i}. `.repeat(200).slice(0, Math.floor((size - 8) * 3.6));
function setChat(count, size = 200) {
    C.chat = Array.from({ length: count }, (_, i) => ({ name: i % 2 ? 'Sam' : 'Mara', is_user: i % 2 === 1, is_system: false, mes: words(i, size), send_date: `d${i}`, extra: {} }));
    C.chatMetadata = {};
    C.eventSource.emit('cc');
}
/** One turn as SillyTavern runs it: the prompt is built (Memory cuts and adds its notes), sent, and measured. */
function sendTurn(systemTokens) {
    C.eventSource.emit('gs', 'normal', {}, false);
    const outgoing = C.chat.filter(m => !m.is_system).map(m => ({ ...m }));
    mc.intercept(outgoing);
    const prompt = 'S'.repeat(Math.round(systemTokens * 3.6)) + outgoing.map(m => m.mes + ' '.repeat(29)).join('');
    keepRequest({ prompt, max_tokens: 400 }, false);
    mc.onRequest({}, false);
    return { outgoing, prompt };
}
const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { await fn(); } finally { console.warn = w; } };
let asked = [];
const PLACES = ['lantern', 'harbor', 'ledger', 'violin', 'orchard', 'compass', 'furnace', 'granary', 'quarry', 'vineyard', 'tannery', 'foundry', 'chapel', 'bakery', 'stable', 'armory'];
const notesAnswer = (k) => {
    const w = (j) => PLACES[(k * 4 + j) % PLACES.length];
    return `title = Part ${k + 1}\nfact = Mara | Mara found the ${w(0)} near the ${w(1)}.\nfact = Mara, Sam | Sam carried the ${w(2)} into the ${w(3)}.\nfact = Sam | Sam counted coins beside the ${w(1)} and the ${w(3)}.`;
};
let served = 0;                                            // every answer differs, so none is dropped as a repeat
const answering = () => async (_url, opts) => {
    const k = served++;
    asked.push(JSON.parse(opts.body).prompt);
    return { ok: true, status: 200, json: async () => ({ choices: [{ text: notesAnswer(k) }] }) };
};
const hanging = () => (_url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))));

await atest('H6 on the fake SillyTavern: the measured overhead leaves out the notes Memory put in', async () => {
    C.maxContext = 32768;
    setChat(40);
    C.chatMetadata.tack_memory = addChapter(emptyMemory(), { from: 0, to: 10, end: 'd9', notes: { title: 'The Shop', facts: [{ who: ['Mara'], text: 'Mara opened the shop before dawn.' }, { who: ['Sam'], text: 'Sam paid for the lamp oil.' }, { who: ['Mara', 'Sam'], text: 'Mara and Sam agreed to meet at the harbor.' }] } });
    const { outgoing } = sendTurn(5000);
    assert.equal(outgoing[0].name, 'Story so far');
    assert.equal(outgoing.length, 31, 'ten messages are left out for the chapter');
    const fit = mc.fit();
    assert.ok(Math.abs(fit.overhead - 5000) < 30, `overhead ${fit.overhead}`);
    assert.equal(fit.room, 32768 - 400 - fit.overhead - 3000);
});

await atest('M1 on the fake SillyTavern: a catch up that fails ends, and Memory goes on', async () => {
    C.maxContext = 16384;
    setChat(120);                                          // 24,000 tokens, far past the room
    sendTurn(500);
    assert.match(mc.line().text, /longer than the AI can read/);
    assert.equal(mc.line().action?.label, 'Catch up');
    assert.equal(mc.roomStateNow(), 'behind', 'what Speed reads for its tip (text/F7)');
    globalThis.fetch = async () => { throw new Error('connection refused'); };
    await quietly(async () => { mc.catchUp(); await settle(); });
    assert.equal(mc.isCatchingUp(), false, 'no longer stuck, so the cuts after replies run again');
    assert.match(mc.line().text, /didn't answer/);
    assert.equal(mc.line().action?.label, 'Catch up', 'it can be pressed again');
});

await atest('L5 on the fake SillyTavern: a paused catch up says why', async () => {
    globalThis.fetch = hanging();
    mc.catchUp(); await tick();
    assert.ok(mc.isCatchingUp());
    queue.dropAll('player'); await settle();
    assert.match(mc.line().text, /paused when the AI started writing/);
    assert.equal(mc.line().action?.label, 'Catch up');
    mc.catchUp(); await tick();
    mc.catchUp();                                          // the Stop button: the request in flight ends at once
    await settle();
    assert.equal(mc.line().text, 'Catch up stopped. Press it again to go on.');
    mc.catchUp(); await tick();
    queue.dropAll('chat'); await settle();
    assert.match(mc.line().text, /when the chat changed/, 'the same chat, opened again');
    mc.catchUp(); await tick();
    queue.dropAll('stopped'); await settle();
    assert.equal(mc.line().text, 'Catch up stopped. Press it again to go on.');
    mc.catchUp(); await tick();
    C.chatId = 'chat-b';                                   // another chat is open now
    queue.dropAll('chat'); await settle();
    assert.ok(!mc.isCatchingUp());
    assert.equal(mc.line().text, 'This chat is longer than the AI can read, so its start is being cut off.', 'nothing about the old chat is said in this one');
    C.chatId = 'chat-a';
});

await atest('H7 on the fake SillyTavern: at 8K with a heavy preset, no Catch up loop', async () => {
    C.maxContext = 8192;
    setChat(10, 250);
    sendTurn(5500);
    const line = mc.line();
    assert.equal(line.text, 'Too little room for Memory here: the chat fits about 4 exchanges.');
    assert.ok(!line.action, 'no Catch up to press');
    assert.equal(mc.roomStateNow(), 'small');
    globalThis.fetch = answering(); asked = [];
    mc.catchUp(); await settle();
    assert.equal(asked.length, 0);
    assert.equal(mc.fit().works, false);
    assert.match(mc.details(), /Memory needs room for about 7/);
    assert.ok(!mc.details().includes('data-act="catchup"'));
});

await atest('section 5 item 5 on the fake SillyTavern: Memory rests while Memory Books keeps the chat', async () => {
    C.maxContext = 32768;
    setChat(40);
    C.chatMetadata.tack_memory = addChapter(emptyMemory(), { from: 0, to: 10, end: 'd9', notes: { title: 'The Shop', facts: [{ who: ['Mara'], text: 'Mara opened the shop before dawn.' }] } });
    C.SlashCommandParser.commands['stmb-highest'] = {};
    C.chatMetadata.STMemoryBooks = { highestMemoryProcessed: 12 };
    assert.equal(mc.line().text, 'Memory is resting: Memory Books is handling this chat.');
    assert.equal(mc.roomStateNow(), null);
    const { outgoing } = sendTurn(3000);
    assert.equal(outgoing.length, 40, 'nothing left out and no notes added');
    assert.equal(C.extensionPrompts.tack_mcqueen.value, '');
    assert.ok(mc.details().includes('stays saved for when it runs again') && !mc.details().includes('data-act="catchup"'));
    delete C.SlashCommandParser.commands['stmb-highest'];
    assert.ok(!mc.line().text.includes('resting'), 'Memory Books turned off: Memory is back');
});

await atest('M10 on the fake SillyTavern: a long block on a cloud model becomes several chapters in a row', async () => {
    C.maxContext = 40000;
    C.textCompletionSettings.type = 'openrouter';
    setChat(141);                                          // 28,200 tokens, just past the high mark; Mara wrote the last
    sendTurn(1000);
    globalThis.fetch = answering(); asked = [];
    C.eventSource.emit('mr', C.chat.length - 1, 'normal');
    await settle();
    const mem = mc.memory();
    assert.equal(mem.chapters.length, 2, `${asked.length} requests`);
    assert.equal(mem.chapters[0].from, 0);
    assert.equal(mem.chapters[1].from, mem.chapters[0].to);
    assert.equal(mem.cut, mem.chapters[1].to);
    assert.ok(asked.every(p => p.includes('Write notes on the passage above.')), 'a cloud model gets each passage alone');
    assert.equal(mc.takeCutFlag(), 'cut', 'Speed is told a block was cut (text/F9)');
    assert.match(mc.line().text, /^Saved messages 1 to \d+ as chapters 1 to 2\.$/);
    C.textCompletionSettings.type = 'koboldcpp';
});

await atest('M10 and L5 on a local model: the chat is asked at its end, and an interrupted block is finished next reply', async () => {
    C.maxContext = 40000;
    setChat(141);
    sendTurn(1000);
    asked = [];
    const answer = answering();
    let calls = 0, second = '';
    globalThis.fetch = (url, opts) => {
        if (calls++ === 0) return answer(url, opts);
        second = JSON.parse(opts.body).prompt;
        return hanging()(url, opts);
    };
    C.eventSource.emit('mr', C.chat.length - 1, 'normal');
    for (let i = 0; i < 50 && calls < 2; i++) await tick();
    assert.equal(mc.memory().chapters.length, 1, 'the first chapter is saved');
    assert.ok(asked[0].includes('the first one after any "story so far" notes'));
    assert.match(second, /from the message that begins: "Sam talks about the letter, line \d+\./, 'the second chapter names where it starts');
    queue.dropAll('player'); await settle();                // the player sends before the second one is back
    assert.equal(mc.line().text, 'Paused when the AI started writing. The chapter will be saved after the next reply.');
    // the next exchange: under the mark again, but the rest of the block is still saved
    C.chat.push({ name: 'Sam', is_user: true, is_system: false, mes: words(141, 200), send_date: 'd141', extra: {} });
    C.chat.push({ name: 'Mara', is_user: false, is_system: false, mes: words(142, 200), send_date: 'd142', extra: {} });
    sendTurn(1000);
    globalThis.fetch = answering(); asked = [];
    C.eventSource.emit('mr', C.chat.length - 1, 'normal');
    await settle();
    const mem = mc.memory();
    assert.equal(mem.chapters.length, 2, mc.line().text);
    assert.equal(mem.chapters[1].from, mem.chapters[0].to);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].includes('the first one after any "story so far" notes'), 'the first chapter of the rest starts right after the notes');
    assert.ok(asked[0].includes('[The story so far'), 'asked at the end of the chat the backend already holds');
});

const facts = (k, count = 3) => Array.from({ length: count }, (_, j) => ({ who: ['Mara'], text: `Mara found clue ${k}.${j} near the ${PLACES[(k + j) % PLACES.length]} and told Sam about it.` }));

// safety/memory-drops-all-chapters-on-one-delete
await atest('deleting one early message keeps every chapter where its messages went, and the prompt stays the same', async () => {
    C.maxContext = 32768;
    setChat(60);
    let mem = emptyMemory();
    for (const [from, to] of [[0, 10], [10, 20], [20, 30]]) mem = addChapter(mem, { from, to, end: `d${to - 1}`, notes: { title: `Part ${from / 10 + 1}`, facts: facts(from) } });
    mem.chapters[1].edited = true;
    C.chatMetadata.tack_memory = mem;
    mc.takeCutFlag();
    const before = sendTurn(3000).outgoing.map(m => m.mes);
    C.chat.splice(4, 1);                                   // a stray message inside chapter 1
    C.eventSource.emit('md', 4);
    assert.deepEqual(mc.memory().chapters.map(c => [c.id, c.from, c.to]), [[1, 0, 9], [2, 9, 19], [3, 19, 29]]);
    assert.equal(mc.memory().chapters[1].edited, true, 'the player\'s edit is still there');
    assert.equal(mc.takeCutFlag(), false, 'the notes did not change, so no reread is expected');
    assert.ok(!/dropped/.test(mc.line().text), mc.line().text);
    assert.deepEqual(sendTurn(3000).outgoing.map(m => m.mes), before, 'the same notes, and the same messages after them');
    // the last message of chapter 2 goes: chapter 2 goes, and chapter 3 with it
    C.chat.splice(18, 1);
    C.eventSource.emit('md', 18);
    assert.deepEqual(mc.memory().chapters.map(c => c.id), [1]);
    assert.equal(mc.line().text, 'Chapters 2 and 3 were dropped because the last message of chapter 2 is gone from this chat. Your changes to chapter 2 went with them.');
    assert.equal(mc.takeCutFlag(), 'dropped');
});

await atest('text/F9: what changed the notes is named: an edit, or the switch', async () => {
    setChat(40);
    C.chatMetadata.tack_memory = addChapter(emptyMemory(), { from: 0, to: 10, end: 'd9', notes: { title: 'The Shop', facts: facts(1) } });
    mc.takeCutFlag();
    const bound = [];
    mc.bind({ on: (evt, sel, fn) => bound.push({ evt, fn }) });
    const change = bound.find(h => h.evt === 'change').fn;
    change.call({ closest: () => ({ dataset: { chapter: '1' } }), dataset: { field: 'facts' }, value: 'Mara opened the shop late.\nSam paid for the lamp oil.' });
    assert.equal(mc.memory().chapters[0].edited, true);
    assert.equal(mc.takeCutFlag(), 'edited');
    mc.onSwitch();
    assert.equal(mc.takeCutFlag(), 'switch');
    assert.equal(mc.takeCutFlag(), false, 'once');
});

await atest('requests/F7: with tool calling on, the tool calls SillyTavern sends are counted where the cut falls', async () => {
    C.maxContext = 32768;
    setChat(40);
    C.chat.splice(2, 0, { name: 'Mara', is_user: false, is_system: true, mes: '', send_date: 'tool-1', extra: { tool_invocations: [{ name: 'roll_dice' }] } });
    C.chatMetadata.tack_memory = addChapter(emptyMemory(), { from: 0, to: 6, end: C.chat[5].send_date, notes: { title: 'The Shop', facts: facts(2) } });
    C.isToolCallingSupported = () => true;
    try {
        // what SillyTavern hands the interceptors (script.js coreChat)
        const outgoing = C.chat.filter(m => !m.is_system || Array.isArray(m.extra?.tool_invocations)).map(m => ({ ...m }));
        mc.intercept(outgoing);
        assert.equal(outgoing[0].name, 'Story so far');
        assert.equal(outgoing[1].send_date, C.chat[6].send_date, 'the first message after the chapter follows the notes');
        assert.equal(outgoing.length, 1 + C.chat.length - 6);
    } finally { delete C.isToolCallingSupported; }
});

await atest('text/F8: another preset forgets the measured room until the next reply measures it', async () => {
    C.maxContext = 8192;
    setChat(10, 250);
    sendTurn(5500);
    assert.equal(mc.fit().works, false);
    C.eventSource.emit('pc', { apiId: 'textgenerationwebui', name: 'Outrider' });
    assert.equal(mc.fit(), null, 'no numbers from the old prompt');
    assert.ok(!/Too little room/.test(mc.line().text));
    sendTurn(2000);
    assert.equal(mc.fit().works, true);
    C.eventSource.emit('opca');
    assert.equal(mc.fit(), null);
});

await atest('text/F8: after another preset, a message that is not a turn (/sendas) never cuts on a guessed room', async () => {
    C.maxContext = 40000;
    setChat(141);                                          // past the high mark, as in M10
    sendTurn(1000);
    C.eventSource.emit('pc', { apiId: 'textgenerationwebui', name: 'Outrider' });
    assert.equal(mc.fit(), null);
    globalThis.fetch = answering(); asked = [];
    C.eventSource.emit('mr', C.chat.length - 1, 'command');
    await settle();
    assert.equal(asked.length, 0, 'nothing asked');
    assert.equal(mc.memory().chapters.length, 0, 'nothing cut');
    // the player's next turn measures the room, and the cut goes ahead on that
    sendTurn(1000);
    C.eventSource.emit('mr', C.chat.length - 1, 'normal');
    await settle();
    assert.ok(mc.memory().chapters.length >= 1, mc.line().text);
    mc.takeCutFlag();
});

await atest('Fresh start: everything before the player\'s last message becomes chapters, and Undo puts them back', async () => {
    C.maxContext = 32768;
    setChat(40);                                           // fits: nothing is due, and there are no chapters
    sendTurn(1000);
    assert.equal(mc.memory().chapters.length, 0);
    assert.ok(mc.details().includes('data-act="fresh"'), 'offered even when nothing is due');
    globalThis.fetch = answering(); asked = [];
    mc.freshStart(); await settle();
    assert.equal(asked.length, 1, 'one passage, one request');
    assert.equal(mc.memory().cut, 39, "the player's last message stays word for word");
    assert.equal(mc.line().text, 'Fresh start: messages 1 to 39 are a chapter now. The next reply reads the story once.');
    assert.equal(mc.line().action?.act, 'fresh-undo');
    assert.equal(mc.takeCutFlag(), 'fresh', 'Speed is told this reread was asked for');
    const { outgoing } = sendTurn(1000);
    assert.equal(outgoing[0].name, 'Story so far');
    assert.equal(outgoing.length, 2, 'the notes and the last message');
    // nothing more to start fresh from
    assert.ok(!mc.details().includes('data-act="fresh"'));
    mc.freshStart();
    assert.match(mc.line().text, /^Nothing to start fresh from/);
    assert.ok(mc.details().includes('data-act="fresh-undo"'), 'the undo stays until something else changes the chapters');
    mc.undoFresh();
    assert.equal(mc.memory().chapters.length, 0);
    assert.equal(mc.memory().cut, 0);
    assert.equal(mc.takeCutFlag(), 'undo');
    assert.ok(!mc.details().includes('data-act="fresh-undo"'));
    assert.equal(mc.line().action, null);
});

await atest('Fresh start: Stop leaves the chapters as they were, and a later cut takes the Undo away', async () => {
    C.maxContext = 32768;
    setChat(40);
    sendTurn(1000);
    globalThis.fetch = hanging();
    mc.freshStart(); await tick();
    assert.ok(mc.isCatchingUp());
    assert.equal(mc.line().action?.label, 'Stop');
    assert.ok(!mc.details().includes('data-act="catchup"'), 'one job at a time');
    mc.freshStart();                                       // the Stop button
    await settle();
    assert.equal(mc.line().text, 'Fresh start stopped. Press it again to go on.');
    assert.equal(mc.memory().chapters.length, 0);
    assert.ok(!mc.details().includes('data-act="fresh-undo"'), 'nothing to undo');
    globalThis.fetch = answering(); asked = [];
    mc.freshStart(); await settle();
    assert.equal(mc.memory().chapters.length, 1);
    // the chat grows past the high mark and Memory cuts as usual: the fresh start's Undo would lose that chapter
    const high = mc.fit().high;
    for (let i = 40; (i - 39) * 200 <= high + 400 || i % 2 === 0; i++) C.chat.push({ name: i % 2 ? 'Sam' : 'Mara', is_user: i % 2 === 1, is_system: false, mes: words(i, 200), send_date: `d${i}`, extra: {} });
    sendTurn(1000);
    C.eventSource.emit('mr', C.chat.length - 1, 'normal');
    await settle();
    assert.ok(mc.memory().chapters.length > 1, mc.line().text);
    assert.ok(!mc.details().includes('data-act="fresh-undo"'));
    mc.takeCutFlag();
});

await atest('Fresh start rests with Memory while another memory tool keeps the chat', async () => {
    C.maxContext = 32768;
    setChat(40);
    sendTurn(1000);
    C.SlashCommandParser.commands['stmb-highest'] = {};
    C.chatMetadata.STMemoryBooks = { highestMemoryProcessed: 12 };
    assert.ok(!mc.details().includes('data-act="fresh"'));
    globalThis.fetch = answering(); asked = [];
    mc.freshStart(); await settle();
    assert.equal(asked.length, 0);
    delete C.SlashCommandParser.commands['stmb-highest'];
});

// requests/F1. Runs last: it leaves the measured rate at 4.3 characters a token.
await atest('requests/F1: the notes at the top of the chat stay the same when the token rate is measured again', async () => {
    C.maxContext = 16384;
    setChat(80);
    let mem = emptyMemory();
    for (let k = 0; k < 10; k++) mem = addChapter(mem, { from: k * 5, to: k * 5 + 5, end: `d${k * 5 + 4}`, notes: { title: `Part ${k + 1}`, facts: facts(k, 11) } });
    const cap = notesCapFor(C.maxContext);
    const at = (rate) => renderNotes(mem, { cap, count: (t) => Math.ceil(String(t).length / rate) }).back;
    assert.notDeepEqual(at(3.6), at(4.3), 'the case: the guessed rate and the measured one would put different chapters in whole');
    C.chatMetadata.tack_memory = mem;
    assert.equal(charsPerToken(), 3.6, 'nothing measured yet, as after a page load');
    const first = sendTurn(3000).outgoing[0];
    assert.equal(first.name, 'Story so far');
    // KoboldCpp says how many tokens the prompt was: 4.3 characters a token
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ last_input_count: Math.round(lastPrompt().length / 4.3) }) });
    await measure();
    assert.ok(Math.abs(charsPerToken() - 4.3) < 0.01, `rate ${charsPerToken()}`);
    assert.equal(sendTurn(3000).outgoing[0].mes, first.mes, 'the block is the same, so nothing after it is reread');
});

console.log(`\n${n} tests passed`);
