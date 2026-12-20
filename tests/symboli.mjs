// node tests/symboli.mjs
import assert from 'node:assert/strict';
import { emptySheet, levelFor, buildInstruction, buildGrammar, parseAnswer, quoteHolds, applyChanges, renderSheet, stampFor, placeStamps, sheetBefore, sheetLines, usedAsName, castCheck, pruneSheet, newNames, trustAnswer, needsUpdate, wroteThinking, decideUpdate, failReason, moveStampsToUser, diffSheet, applySheetPatch, makeRecord, foldRecords, fitsMessage, GBNF_NAME, KEYFRAME_EVERY } from '../core/symboli.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };

const story = `Sam pushes the door open and steps into the Gray Market just after midnight. Mara looks up from behind the counter, a sealed tin in her left hand. "You're late," she says, and slides the tin under the ledger. Tyler leans against the far wall in his oilskin coat, watching the door. Mara hasn't told Sam that the letter was opened.`;

test('levels by model size', () => {
    assert.equal(levelFor('koboldcpp/gemma-4-31B-it-Q6_K'), 'full');
    assert.equal(levelFor('gemma-4-12b-it-Q6_K'), 'basic');
    assert.equal(levelFor('Qwen3.5-9B-Q4_K_M'), 'basic');
    assert.equal(levelFor('Mistral-Small-3.2-24B-Instruct-2506'), 'full');
    assert.equal(levelFor('mystery-model'), 'full');
    assert.equal(levelFor('gemma-4-31B', 'basic'), 'basic');
});

test('a mixture of experts is sized by its active parameters (M16)', () => {
    assert.equal(levelFor('koboldcpp/gemma-4-26B-A4B-it-Q4_K_M'), 'basic');
    assert.equal(levelFor('Boulesis-26B-A4B-Q4_K_M'), 'basic');
    assert.equal(levelFor('Qwen3-30B-A3B-Instruct-2507'), 'basic');
    assert.equal(levelFor('Qwen3-235B-A22B'), 'full');
    // a size followed by an underscore still counts
    assert.equal(levelFor('gemma-4-12b_Q4_K_M'), 'basic');
    assert.equal(levelFor('gemma-4-31B_Q4_K_M'), 'full');
    // a word that happens to hold "a" and "b" is not a size
    assert.equal(levelFor('llama3b-instruct'), 'basic');
    assert.equal(levelFor('Gembrain-31B-v1.Q4_K_M'), 'full');
});

test('parse well-formed lines and ignore the rest', () => {
    const c = parseAnswer(`place = the Gray Market | "steps into the Gray Market"
time = just after midnight | "just after midnight"
here = Sam, Mara, Tyler | "Tyler leans against the far wall"
Mara.holds = a sealed tin | "a sealed tin in her left hand"
Mara.knows+ = the letter was opened | "the letter was opened"
Sure! Here is the sheet:
- Tyler.wears = oilskin coat | "in his oilskin coat"
thread+ = Sam owes an explanation for being late | "You're late"
Mara.mood = tense`);
    assert.equal(c.length, 7);
    assert.deepEqual(c[0], { who: null, field: 'place', value: 'the Gray Market', quote: 'steps into the Gray Market' });
    assert.deepEqual(c[3], { who: 'Mara', field: 'holds', value: 'a sealed tin', quote: 'a sealed tin in her left hand' });
    assert.equal(c[5].who, 'Tyler');
    assert.equal(c[6].field, 'thread+');
    assert.deepEqual(parseAnswer('none'), []);
    assert.deepEqual(parseAnswer('None.'), []);
});

test('a quote has to be in the story', () => {
    assert.ok(quoteHolds('a sealed tin in her left hand', story));
    assert.ok(quoteHolds('A sealed tin, in her left hand.', story));
    assert.ok(quoteHolds('holding a sealed tin in her left hand', story));     // one stray word at the start
    assert.ok(!quoteHolds('a loaded pistol in her right hand', story));
    assert.ok(!quoteHolds('tin', story));                                        // too short to prove anything
    // any alphabet, and an accent written either way
    assert.ok(quoteHolds('hands the mug to Zoe\u0308', 'She hands the mug to Zoë, who nods.'));
    assert.ok(quoteHolds('Наташа берёт кружку', 'Наташа берёт кружку и улыбается.'));
    assert.ok(!quoteHolds('Наташа роняет кружку', 'Наташа берёт кружку и улыбается.'));
    // and facts and stamps in another alphabet are told apart
    let r = applyChanges(emptySheet(), parseAnswer('Наташа.knows+ = ключ у Ивана | "Наташа берёт кружку"\nНаташа.knows+ = письмо открыто | "берёт кружку и улыбается"'), { evidence: 'Наташа берёт кружку и улыбается.', user: 'Sam' });
    assert.equal(r.sheet.people['Наташа'].knows.length, 2);
    assert.equal(stampFor({ place: 'Кухня', time: '', here: [] }, { place: 'Спальня', time: '', here: [] }), '[Scene: Спальня.]');
});

const apply = (sheet, text, opts = {}) => applyChanges(sheet, parseAnswer(text), { evidence: story, user: 'Sam', level: 'full', at: 4, ...opts });

test('changes with proof are applied, invented ones are dropped', () => {
    const r = apply(emptySheet(), `place = the Gray Market | "steps into the Gray Market"
here = Sam, Mara, Tyler | "Tyler leans against the far wall"
Mara.holds = a sealed tin | "a sealed tin in her left hand"
Mara.wears = a red dress | "her red dress catches the light"
Tyler.where = against the far wall | "leans against the far wall"`);
    assert.equal(r.sheet.place, 'the Gray Market');
    assert.deepEqual(r.sheet.here, ['Sam', 'Mara', 'Tyler']);
    assert.equal(r.sheet.people.Mara.holds, 'a sealed tin');
    assert.equal(r.sheet.people.Mara.wears, undefined);
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0].why, 'quote not in the story');
    assert.equal(r.applied.length, 4);
});

test("the player's mind is never written", () => {
    const r = apply(emptySheet(), `Sam.where = in the doorway | "pushes the door open"
Sam.wants = to find the letter | "pushes the door open and steps"
Sam.knows+ = Mara is lying | "the letter was opened"`);
    assert.equal(r.sheet.people.Sam.where, 'in the doorway');
    assert.equal(r.sheet.people.Sam.wants, undefined);
    assert.equal(r.sheet.people.Sam.knows, undefined);
    assert.equal(r.dropped.length, 2);
});

test('knowledge adds, removes, and does not repeat', () => {
    let r = apply(emptySheet(), 'Mara.knows+ = the letter was opened | "the letter was opened"');
    r = apply(r.sheet, 'Mara.knows+ = The letter was opened. | "the letter was opened"');
    assert.deepEqual(r.sheet.people.Mara.knows, ['the letter was opened']);
    assert.equal(r.dropped[0].why, 'already known');
    r = apply(r.sheet, 'Mara.knows- = the letter was opened | "the letter was opened"');
    assert.deepEqual(r.sheet.people.Mara.knows, []);
});

test('the basic level ignores the inner lines', () => {
    const r = apply(emptySheet(), `Mara.holds = a sealed tin | "a sealed tin in her left hand"
Mara.knows+ = the letter was opened | "the letter was opened"
thread+ = the opened letter | "the letter was opened"`, { level: 'basic' });
    assert.equal(r.sheet.people.Mara.holds, 'a sealed tin');
    assert.equal(r.sheet.people.Mara.knows, undefined);
    assert.equal(r.sheet.threads.length, 0);
});

test('names resolve to the ones already on the sheet', () => {
    const base = emptySheet();
    base.people['Mara Voss'] = { where: 'behind the counter' };
    const r = apply(base, 'Mara.holds = a sealed tin | "a sealed tin in her left hand"');
    assert.equal(r.sheet.people['Mara Voss'].holds, 'a sealed tin');
    assert.equal(r.sheet.people.Mara, undefined);
});

test('clearing a value, and people who leave', () => {
    let r = apply(emptySheet(), `here = Sam, Mara, Tyler | "Tyler leans against the far wall"
Mara.holds = a sealed tin | "a sealed tin in her left hand"
Tyler.wears = oilskin coat | "in his oilskin coat"
Mara.knows+ = the letter was opened | "the letter was opened"`);
    r = apply(r.sheet, `Mara.holds = nothing | "slides the tin under the ledger"
here = Sam | "pushes the door open and steps"`);
    assert.equal(r.sheet.people.Mara.holds, undefined);
    assert.equal(r.sheet.people.Tyler, undefined);            // gone, and nothing worth keeping
    assert.ok(r.sheet.people.Mara);                             // gone, but she knows something
});

test('the prompt block', () => {
    const r = apply(emptySheet(), `place = the Gray Market | "steps into the Gray Market"
time = just after midnight | "just after midnight"
here = Sam, Mara, Tyler | "Tyler leans against the far wall"
Sam.where = in the doorway | "pushes the door open"
Mara.where = behind the counter | "from behind the counter"
Mara.holds = a sealed tin | "a sealed tin in her left hand"
Mara.hides = that the letter was opened | "hasn't told Sam that the letter was opened"
Mara.stance = cold, because he is late | "You're late"
Tyler.wears = oilskin coat | "in his oilskin coat"
thread+ = the opened letter | "the letter was opened"`);
    const text = renderSheet(r.sheet, { user: 'Sam' });
    assert.ok(text.includes('Now: the Gray Market, just after midnight. Present: Sam, Mara, Tyler.'));
    assert.ok(text.includes('Sam (the player): in the doorway.'));
    assert.ok(text.includes('Mara: behind the counter; holding a sealed tin.'));
    assert.ok(text.includes('Mara is holding back that the letter was opened; toward Sam: cold, because he is late.'));
    assert.ok(text.includes('Open: the opened letter.'));
    const basic = renderSheet(r.sheet, { user: 'Sam', level: 'basic' });
    assert.ok(!basic.includes('holding back'));
    const tight = renderSheet(r.sheet, { user: 'Sam', budget: 200 });
    assert.ok(tight.includes('Mara: behind the counter') && !tight.includes('Open:'));
    assert.equal(renderSheet(emptySheet()), '');
});

test('people who are not present stay out of the prompt block', () => {
    const s = emptySheet();
    s.here = ['Sam', 'Mara'];
    s.people = { Mara: { where: 'at the counter' }, Tyler: { where: 'outside', knows: ['Sam is here'] } };
    const text = renderSheet(s, { user: 'Sam' });
    assert.ok(text.includes('Mara') && !text.includes('Tyler:') && !text.includes('Tyler knows'));
});

test('stamps mark where the place, time, or cast changed', () => {
    const a = { place: 'the Gray Market', time: 'midnight', here: ['Sam', 'Mara'] };
    const b = { ...a, here: ['Mara', 'Sam'] };
    const c = { ...a, place: 'the bridge' };
    assert.equal(stampFor(null, a), '[Scene: the Gray Market, midnight. Present: Sam, Mara.]');
    assert.equal(stampFor(a, b), '');
    assert.equal(stampFor(a, c), '[Scene: the bridge, midnight. Present: Sam, Mara.]');
    const stamps = placeStamps([null, a, null, b, null, c, null]);
    assert.deepEqual(stamps.map(s => s.index), [2, 6]);
    assert.equal(sheetBefore([null, a, null, b, null, c, null], 4), b);
    assert.equal(sheetBefore([null, null], 1), null);
});

test('the request and the grammar', () => {
    const s = emptySheet();
    s.place = 'the Gray Market'; s.people = { Mara: { holds: 'a sealed tin', knows: ['the letter was opened'] } };
    assert.deepEqual(sheetLines(s), ['place = the Gray Market', 'Mara.holds = a sealed tin', 'Mara.knows = the letter was opened']);
    const ask = buildInstruction({ sheet: s, user: 'Sam' });
    assert.ok(ask.includes('Mara.holds = a sealed tin') && ask.includes('none') && ask.includes('Sam is the player'));
    assert.ok(buildInstruction({ sheet: emptySheet(), user: 'Sam', firstBuild: true }).includes('(empty)'));
    assert.ok(!buildInstruction({ sheet: s, user: 'Sam', level: 'basic' }).includes('knows+'));
    const g = buildGrammar();
    assert.ok(g.startsWith('root ::=') && g.includes('"knows+"') && g.includes('"thread-"'));
    assert.ok(!buildGrammar('basic').includes('knows'));
});

// ---------- code decides who is a person (0.4) ----------

test('a name has to be used as a name in the story', () => {
    assert.ok(usedAsName('Mara', story), 'mid-sentence');
    assert.ok(usedAsName('Tyler', story), 'opening a sentence, doing something');
    assert.ok(!usedAsName('Thinking Process', story + ' Thinking Process'));
    assert.ok(!usedAsName('Wait', 'Wait, what? "Wait," she says. Wait.'));
    assert.ok(!usedAsName('T', story) && !usedAsName('(empty)', story) && !usedAsName('Pasted', 'Pasted. Pasted. Pasted.'));
    assert.ok(!usedAsName('Ghost', story), 'not in the story at all');
});

test('the cast check: known people always pass, anyone else must be in the story', () => {
    const ok = castCheck(['Sam', 'Mara Voss'], story);
    assert.ok(ok('Sam') && ok('Mara') && ok('Mara Voss') && ok('Tyler'));
    assert.ok(!ok('Thinking Process') && !ok('Wait') && !ok('T') && !ok('Hides'));
});

test("junk names from a real 31B run are thrown out, and old sheets lose them", () => {
    const answer = [
        'Thinking Process.hides = (empty) - no secret yet | "pushes the door open and steps"',
        'Wait.wears = oversized T-shirt | "a sealed tin in her left hand"',
        'T.where = behind the counter | "looks up from behind the counter"',
        'Mara.holds = a sealed tin | "a sealed tin in her left hand"',
    ].join('\n');
    const r = applyChanges(emptySheet(), parseAnswer(answer), { evidence: story, user: 'Sam', cast: ['Sam', 'Mara'] });
    assert.deepEqual(Object.keys(r.sheet.people), ['Mara']);
    assert.equal(r.dropped.filter(d => d.why === 'not a person in the story' || d.why === 'not from the story').length, 3);
    const old = { ...emptySheet(), here: ['Mara', '(empty)'], people: { 'Thinking Process': { hides: 'x' }, Wait: { wears: 'y' }, Mara: { holds: 'tin' } } };
    const pruned = pruneSheet(old, castCheck(['Sam', 'Mara'], story));
    assert.deepEqual(Object.keys(pruned.people), ['Mara']);
    assert.deepEqual(pruned.here, ['Mara']);
});

test('a bad answer is thrown out whole', () => {
    assert.ok(wroteThinking('<|channel>thought\nThe user wants'));
    assert.ok(wroteThinking('Wait, the sheet says'));
    assert.ok(!wroteThinking('Mara.holds = a tin | "a sealed tin in her left hand"'));
    const made = { applied: [{}], dropped: [{ why: 'quote not in the story' }, { why: 'not a person in the story' }, { why: 'unknown field' }] };
    assert.equal(trustAnswer('Mara.holds = x | "y"', made).ok, false);
    const fine = { applied: [{}, {}, {}, {}], dropped: [{ why: 'quote not in the story' }, { why: 'no change' }, { why: 'already known' }] };
    assert.equal(trustAnswer('Mara.holds = x | "y"', fine).ok, true);
    assert.equal(trustAnswer('Thinking Process.hides = x | "y"', fine).why, 'thinking');
});

test('an update is skipped only when nothing the sheet tracks could have changed', () => {
    assert.equal(needsUpdate({ text: 'She laughs. "Sure you are."', sinceLast: 0 }).update, false);
    assert.equal(needsUpdate({ text: 'She laughs. "Sure you are."', sinceLast: 2 }).why, 'regular');
    assert.equal(needsUpdate({ text: 'She sits down on the couch.', sinceLast: 0 }).why, 'pose');
    assert.equal(needsUpdate({ text: 'He pulls off his shirt.', sinceLast: 0 }).why, 'clothes');
    assert.equal(needsUpdate({ text: 'She picks up the knife.', sinceLast: 0 }).why, 'holds');
    assert.equal(needsUpdate({ text: 'Three hours later, the bar is empty.', sinceLast: 0 }).why, 'place');
    assert.equal(needsUpdate({ text: 'x', firstBuild: true }).why, 'first');
    assert.equal(needsUpdate({ text: 'x', retry: true }).why, 'retry');
    const known = castCheck(['Sam', 'Mara'], '');
    assert.deepEqual(newNames('Mara glances at the door, and Leo walks in.', known, 'earlier text'), ['Leo']);
    assert.deepEqual(newNames('She says, and Leo nods.', known, 'Leo was here before.'), []);
});

// ---------- 1.1: what the audit found ----------

test("contractions, possessives, days, and months are not someone new (H5)", () => {
    const known = castCheck(['Alex', 'Mara'], '');
    const text = "She shrugs and says I'm fine, and I'll do it, and I've seen Mara's list, and it's due on Thursday, or in November, or in June.";
    assert.deepEqual(newNames(text, known, ''), []);
    // a known name with a possessive is still the known name; an unknown one is the name without the ending
    assert.deepEqual(newNames("She points at Priya's mug.", known, ''), ['Priya']);
    assert.deepEqual(newNames("She points at Priya's mug.", known, 'Priya left her mug here.'), []);
    // earlier text can be one string per message, as the extension passes it
    assert.deepEqual(newNames('He waves, and Denny waves back.', known, ['Hi.', 'Denny is late again.']), []);
    assert.deepEqual(newNames('He waves, and Denny waves back.', known, ['Hi.', 'Nobody here.']), ['Denny']);
    // the same months stay possible as names for the sheet
    assert.ok(usedAsName('June', 'He turns to June and grins.'));
    assert.ok(!usedAsName('Thursday', 'She says it is Thursday, and Thursday is hers.'));
    assert.ok(!usedAsName("I'm", "She says I'm late, and I'm sorry, I'm here."));
});

test('the decision the extension makes is one call (H5)', () => {
    const messages = [
        { is_user: false, mes: 'Mara is on the couch.' },
        { is_user: true, mes: 'I sit next to her.' },
        { is_user: false, mes: "She laughs. \"Sure you are.\"" },
        { is_user: true, mes: 'Hello.' },
        { is_user: false, mes: 'She laughs again, and Leo laughs too.' },
    ];
    const sheets = [null, null, null, null, null];
    let d = decideUpdate({ messages, index: 2, sheets, cast: ['Alex', 'Mara'] });
    assert.equal(d.why, 'first');
    sheets[2] = emptySheet();
    d = decideUpdate({ messages, index: 4, sheets, cast: ['Alex', 'Mara'] });
    assert.equal(d.why, 'someone new');
    assert.deepEqual(d.names, ['Leo']);
    assert.equal(d.sinceLast, 0);
    // someone already on the sheet is known
    sheets[2] = { ...emptySheet(), people: { Leo: { where: 'by the door' } } };
    assert.equal(decideUpdate({ messages, index: 4, sheets, cast: ['Alex', 'Mara'] }).update, false);
    assert.equal(decideUpdate({ messages, index: 4, sheets, cast: ['Alex', 'Mara'], retry: true }).why, 'retry');
    // the player's own message counts toward the change signs
    messages[3].mes = 'I sit down beside her.';
    assert.equal(decideUpdate({ messages, index: 4, sheets, cast: ['Alex', 'Mara'] }).why, 'pose');
});

test('names in any alphabet with capitals, up to three words (M15)', () => {
    const c = parseAnswer(`Zoë.holds = a mug | "a mug in her hands"
Mary Jane Watson.where = by the window | "by the window"
JJ.wears = a hoodie | "JJ in a hoodie"
Søren.doing = reading | "Søren reads"
- Émile.where = at the bar | "Émile at the bar"`);
    assert.deepEqual(c.map(x => x.who), ['Zoë', 'Mary Jane Watson', 'JJ', 'Søren', 'Émile']);
    // a decomposed ë reads the same as a composed one
    assert.equal(parseAnswer('Zoe\u0308.holds = a mug | "a mug in her hands"')[0].who, 'Zoë');
    assert.ok(usedAsName('Zoë', 'She hands the mug to Zoë, who nods.'));
    assert.ok(usedAsName('Søren', 'Søren looks up from his book.'));
    assert.ok(usedAsName('Émile', 'The bartender nods at Émile.'));
    assert.ok(usedAsName('JJ', 'He waves at JJ across the room.'));
    assert.ok(usedAsName('Mary Jane Watson', 'The door opens, and Mary Jane Watson steps in.'));
    // names ending in -ly are names when used mid-sentence; adverbs at the start of sentences are not
    assert.ok(usedAsName('Emily', 'He turns to Emily and grins.'));
    assert.ok(!usedAsName('Finally', 'Finally. Finally, she sits. Finally!'));
    const r = applyChanges(emptySheet(), parseAnswer(`here = Sam, Zoë | "She hands the mug to Zoë"
Zoë.holds = a mug | "the mug to Zoë"`), { evidence: 'She hands the mug to Zoë, who nods.', user: 'Sam', cast: ['Sam', 'Mara'] });
    assert.deepEqual(r.sheet.here, ['Sam', 'Zoë']);
    assert.equal(r.sheet.people['Zoë'].holds, 'a mug');
});

test('the grammar lets every one of those names through, and nothing lowercase first (M15)', () => {
    const g = buildGrammar();
    for (const rule of GBNF_NAME) assert.ok(g.includes(rule));
    // turn the grammar's two classes into a JavaScript pattern and check each range runs low to high
    const classes = GBNF_NAME[1].match(/\[[^\]]+\]/g);
    assert.equal(classes.length, 2);
    for (const cls of classes) for (const [, lo, hi] of cls.slice(1, -1).matchAll(/(.)-(.)/gu)) assert.ok(lo.codePointAt(0) <= hi.codePointAt(0), `${lo}-${hi}`);
    const word = `${classes[0]}${classes[1].replace("'-]", "'\\-]")}*`;
    const name = new RegExp(`^${word}( ${word}){0,2}$`, 'u');
    for (const ok of ['Mara', 'Zoë', 'José', 'Søren', 'Łukasz', 'Émile', 'JJ', 'Mary Jane Watson', "O'Brien", 'Anne-Marie', 'Наташа']) assert.ok(name.test(ok), ok);
    for (const bad of ['mara', 'Mary Jane Watson Smith', 'Thinking Process.', '']) assert.ok(!name.test(bad), bad);
    assert.ok(/name ::= nameword \(" " nameword\)\{0,2\}/.test(g));
});

test('an answer that is empty or not in the form is thrown out; "none" is not (format)', () => {
    const none = { applied: [], dropped: [] };
    assert.deepEqual(trustAnswer('', none), { ok: false, why: 'empty' });
    assert.equal(trustAnswer('Sure! The scene is the same as before.', none).why, 'format');
    assert.equal(trustAnswer('none', none).ok, true);
    assert.equal(trustAnswer('None.', none).ok, true);
    assert.equal(trustAnswer('No changes.', none).ok, true);
    assert.equal(trustAnswer('none\n\nThe scene stays the same.', none).ok, true);
    // lines that parsed but were all dropped are still in the form
    assert.equal(trustAnswer('Mara.holds = a tin | "x y z w"', { applied: [], dropped: [{ why: 'no change' }] }).ok, true);
});

test('a failed update gives one plain reason', () => {
    assert.equal(failReason('format'), 'The AI answered in the wrong format.');
    assert.equal(failReason('thinking'), 'The AI wrote out its thinking instead of notes.');
    assert.equal(failReason('backend answered 503'), 'The AI was busy.');
    assert.equal(failReason('Server is busy; please try again later.'), 'The AI was busy.');
    assert.equal(failReason('openrouter answered 429: Rate limit exceeded'), 'The AI was busy.');
    assert.equal(failReason('openai answered 429: You exceeded your current quota'), 'The AI service turned the request down.');
    assert.equal(failReason('claude answered 401: invalid x-api-key'), 'The AI service turned the request down.');
    assert.equal(failReason("This model's maximum context length is 8192 tokens"), 'The request was too long for the AI.');
    assert.equal(failReason('the backend answered 400: the request exceeds the available context size'), 'The request was too long for the AI.');
    assert.equal(failReason('the backend answered 503: Server is busy; please try again later.'), 'The AI was busy.');
    assert.equal(failReason('TypeError: Failed to fetch'), "The AI couldn't be reached.");
    assert.equal(failReason('something odd'), 'The AI sent back an error.');
    for (const w of ['thinking', 'guesses', 'format', 'empty', 'busy', '']) assert.ok(!/—/.test(failReason(w)));
});

test('Chat Completion stamps go on the next message the player wrote (M14)', () => {
    const a = (text, index) => ({ index, text });
    // a group chat: U0, A1 (scene changed), A2, A3 (changed again), U4, A5
    const isUser = [true, false, false, false, true, false];
    assert.deepEqual(moveStampsToUser([a('[Scene: kitchen.]', 2), a('[Scene: hall.]', 4)], isUser), [a('[Scene: hall.]', 4)]);
    // no player message after it yet: it waits
    assert.deepEqual(moveStampsToUser([a('[Scene: kitchen.]', 2)], [true, false, false]), []);
    // one-on-one: the stamp already stands before the player's message, so nothing moves
    assert.deepEqual(moveStampsToUser([a('[Scene: kitchen.]', 2)], [true, false, true, false]), [a('[Scene: kitchen.]', 2)]);
});

// ---------- saving sheets small (performance item 1) ----------

const sheetA = () => applyChanges(emptySheet(), parseAnswer(`place = the Gray Market | "steps into the Gray Market"
time = just after midnight | "just after midnight"
here = Sam, Mara, Tyler | "Tyler leans against the far wall"
Mara.where = behind the counter | "from behind the counter"
Mara.holds = a sealed tin | "a sealed tin in her left hand"
Mara.knows+ = the letter was opened | "the letter was opened"
Tyler.wears = oilskin coat | "in his oilskin coat"
thread+ = the opened letter | "the letter was opened"`), { evidence: story, user: 'Sam', level: 'full' }).sheet;
const exact = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));

test('a patch turns the sheet before into the sheet after, exactly', () => {
    const a = sheetA();
    const b = structuredClone(a);
    b.place = 'the bridge';
    b.here = ['Sam', 'Mara'];
    delete b.people.Tyler;
    b.people.Mara.holds = 'nothing';
    delete b.people.Mara.where;
    b.people.Mara.knows = [...b.people.Mara.knows, 'Sam lied'];
    b.people['Zoë'] = { where: 'on the bridge' };
    b.threads = [];
    const patch = diffSheet(a, b);
    exact(applySheetPatch(a, patch), b);
    assert.ok(JSON.stringify(patch).length < JSON.stringify(b).length);
    // nothing changed: an empty patch
    assert.deepEqual(diffSheet(a, structuredClone(a)), {});
    exact(applySheetPatch(a, {}), a);
    // people keep their order, even when one left and came back in the same update
    const c = structuredClone(a);
    const mara = c.people.Mara;
    delete c.people.Mara;
    c.people.Mara = mara;
    exact(applySheetPatch(a, diffSheet(a, c)), c);
    // the sheet before is never changed
    const before = JSON.stringify(a);
    applySheetPatch(a, patch);
    assert.equal(JSON.stringify(a), before);
    // from nothing
    exact(applySheetPatch(null, diffSheet(null, b)), b);
});

test('records fold back into every sheet; every tenth is whole', () => {
    let prev = null, depth = null;
    const records = [], truth = [];
    let sheet = sheetA();
    for (let i = 0; i < 25; i++) {
        sheet = structuredClone(sheet);
        sheet.people.Mara.doing = `step ${i}`;
        if (i % 7 === 3) sheet.place = `room ${i}`;
        const r = makeRecord(prev, sheet, depth);
        records.push(null, r);          // a player message between each reply
        truth.push(null, structuredClone(sheet));
        const f = foldRecords(records);
        prev = f.sheets.at(-1); depth = f.depths.at(-1);
    }
    const f = foldRecords(records);
    for (let i = 0; i < truth.length; i++) exact(f.sheets[i], truth[i]);
    const whole = records.filter(r => r?.sheet).length;
    assert.equal(whole, Math.ceil(25 / KEYFRAME_EVERY));
    assert.ok(records.filter(r => r?.patch).every(r => JSON.stringify(r).length < 200));
    // a memo gives the same sheets and reuses them on the next fold
    const memo = new WeakMap();
    const once = foldRecords(records, memo);
    const twice = foldRecords(records, memo);
    for (let i = 0; i < records.length; i++) assert.equal(twice.sheets[i], once.sheets[i]);
    // a deleted reply (step 2): the records after it fold onto the one before it, and keep what they changed
    const cut = [...records.slice(0, 5), ...records.slice(7)];
    const g = foldRecords(cut, memo);
    assert.equal(g.sheets[5].people.Mara.doing, 'step 3');
    assert.equal(g.sheets[5].place, 'room 3');
    assert.equal(g.sheets[3].people.Mara.doing, 'step 1');
    // with no sheet before it, a record is always whole
    assert.ok(makeRecord(null, sheet, null).sheet);
});

test('older records hold whole sheets and still load', () => {
    const a = sheetA();
    const old = [null, { v: 1, sheet: a }, null, { sheet: { ...a, place: 'the bridge' } }];
    const f = foldRecords(old);
    assert.equal(f.sheets[1], a);
    assert.equal(f.sheets[3].place, 'the bridge');
    assert.deepEqual(f.depths, [null, 0, null, 0]);
    // a patch with nothing before it still reads, and asks for a whole record next
    const lone = foldRecords([{ v: 2, patch: { place: 'the bridge' } }]);
    assert.equal(lone.sheets[0].place, 'the bridge');
    assert.ok(makeRecord(lone.sheets[0], a, lone.depths[0]).sheet);
});

test('a record belongs to the swipe it was saved with (H2)', () => {
    const m = { mes: 'She takes off her coat.', swipe_id: 0, swipes: ['She takes off her coat.'] };
    const r = { v: 2, patch: {}, swipe: 0, len: m.mes.length };
    assert.ok(fitsMessage(r, m));
    // a new swipe copied the old one's extra data
    assert.ok(!fitsMessage(r, { mes: 'She keeps her coat on and smiles.', swipe_id: 1, swipes: [m.mes, 'She keeps her coat on and smiles.'] }));
    // a swipe before it was deleted: the number moved, the text is the same
    assert.ok(fitsMessage({ ...r, swipe: 1 }, m));
    // older records carry no swipe number
    assert.ok(fitsMessage({ v: 1, sheet: emptySheet() }, { mes: 'x', swipe_id: 3 }));
});

// ---------- the extension side, on a stand-in for SillyTavern ----------
// pieces/symboli.js runs against a small fake of SillyTavern.getContext(): an event bus, a chat, and a fetch that
// answers with what each test sets. Nothing here calls a model.

const settle = async (queue) => { for (let i = 0; i < 50; i++) { await new Promise(r => setTimeout(r, 0)); if (!queue.busy) return; } };
const testAsync = async (name, fn) => { await fn(); n++; console.log('ok', name); };

function fakeST({ api = 'textgenerationwebui', chat = [] } = {}) {
    const handlers = {};
    const c = {
        chat, name1: 'Sam', name2: 'Mara', groupId: null, groups: [], characters: [], characterId: 0,
        mainApi: api, onlineStatus: 'koboldcpp/gemma-4-31B-it-Q6_K',
        textCompletionSettings: { type: 'koboldcpp' }, getTextGenServer: () => 'http://127.0.0.1:5001',
        chatCompletionSettings: { chat_completion_source: 'custom', custom_url: 'http://127.0.0.1:5001/v1', openai_max_tokens: 400 },
        getChatCompletionModel: () => 'gemma-4-31B',
        powerUserSettings: { instruct: { enabled: false } },
        extensionSettings: { tack: { enabled: true } },
        eventTypes: Object.fromEntries(['GENERATION_STARTED', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_SENT', 'CHAT_CHANGED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'ONLINE_STATUS_CHANGED', 'MAIN_API_CHANGED'].map(k => [k, k.toLowerCase()])),
        eventSource: {
            on: (e, fn) => (handlers[e] = handlers[e] || []).push(fn),
            emit: async (e, ...args) => { for (const fn of handlers[e] || []) await fn(...args); },
        },
        prompts: {}, saves: 0,
        setExtensionPrompt(key, text) { this.prompts[key] = text; },
        saveChat() { this.saves++; },
        saveSettingsDebounced() {},
        getCurrentChatId: () => 'chat-1',
        substituteParams: (s) => s,
        getRequestHeaders: () => ({}),
        extractMessageFromData: (d) => d?.choices?.[0]?.text ?? d?.choices?.[0]?.message?.content ?? '',
    };
    globalThis.SillyTavern = { getContext: () => c };
    return c;
}
let answer = 'none';
globalThis.fetch = async (url) => {
    if (answer instanceof Error) throw answer;
    return { ok: true, status: 200, json: async () => ({ choices: [{ text: answer, message: { content: answer } }] }) };
};
const reply = (mes, extra = {}) => ({ name: 'Mara', is_user: false, mes, swipe_id: 0, swipes: [mes], swipe_info: [{ extra: {} }], extra });
const said = (mes) => ({ name: 'Sam', is_user: true, mes, extra: {} });

const scene = await import('../pieces/symboli.js');
const { queue } = await import('../lib/queue.js');
const backend = await import('../lib/backend.js');
const c = fakeST({ chat: [reply('Mara is behind the counter of the Gray Market, a sealed tin in her hand.'), said('I walk in.')] });
// the page, for the one thing Scene asks of it: being told when it is hidden
globalThis.document = { hidden: false, listeners: {}, addEventListener(e, fn) { this.listeners[e] = fn; } };
scene.start(() => {});

await testAsync('an update is saved small, and with the next save instead of one of its own (performance item 1)', async () => {
    backend.keepRequest({ prompt: 'the story so far' });
    c.chat.push(reply('Mara looks up from behind the counter of the Gray Market, still in her green apron. She sets the tin down on the ledger.'));
    answer = 'place = the Gray Market | "behind the counter of the Gray Market"\nhere = Sam, Mara | "Mara looks up from behind the counter"\nMara.where = behind the counter | "looks up from behind the counter"\nMara.wears = a green apron | "still in her green apron"\nthread+ = the sealed tin | "a sealed tin in her hand"';
    await c.eventSource.emit('message_received', 2, 'normal');
    await settle(queue);
    const first = c.chat[2].extra.tack_scene;
    assert.ok(first.sheet, 'the first record is whole');
    assert.equal(first.swipe, 0);
    assert.equal(c.chat[2].swipe_info[0].extra.tack_scene.sheet.place, 'the Gray Market');
    assert.equal(c.saves, 0, 'no save of its own right away');
    assert.ok(scene.savePending());
    await c.eventSource.emit('message_sent', 3);
    assert.ok(!scene.savePending(), "SillyTavern's own save covers it");
    c.chat.push(said('I sit down at the counter.'), reply('Mara sits down beside you and picks up the tin again.'));
    answer = 'Mara.where = beside Sam | "sits down beside you"\nMara.holds = the tin | "picks up the tin again"';
    await c.eventSource.emit('message_received', 4, 'normal');
    await settle(queue);
    const second = c.chat[4].extra.tack_scene;
    assert.ok(second.patch && !second.sheet, 'the next record holds only what changed');
    assert.ok(JSON.stringify(second).length < JSON.stringify(first).length);
    assert.equal(scene.currentSheet().people.Mara.where, 'beside Sam');
    assert.equal(scene.currentSheet().place, 'the Gray Market');
    assert.ok(c.prompts.tack_symboli.includes('Mara: beside Sam; wearing a green apron; holding the tin.'));
    // a phone switching apps hides the page: the waiting save goes out at once
    assert.ok(scene.savePending());
    const saves = c.saves;
    document.hidden = true; document.listeners.visibilitychange(); document.hidden = false;
    assert.equal(c.saves, saves + 1);
    assert.ok(!scene.savePending());
});

await testAsync("a new swipe doesn't inherit the old swipe's sheet (H2)", async () => {
    // swipe 0 of the newest reply: she undresses
    c.chat.push(said('I wait.'), reply('Mara pulls off her sweater and drops it on the floor.'));
    answer = 'Mara.wears = nothing on top | "pulls off her sweater"';
    await c.eventSource.emit('message_received', 6, 'normal');
    await settle(queue);
    assert.equal(scene.currentSheet().people.Mara.wears, 'nothing on top');
    const m = c.chat[6];
    // what SillyTavern does on a swipe past the last one: copy extra into this swipe's info, point at a new slot, generate
    m.swipe_info[0].extra = structuredClone(m.extra);
    m.swipe_id = 1;
    await c.eventSource.emit('generation_started', 'swipe', {}, false);
    assert.equal(m.extra.tack_scene, undefined);
    assert.ok(m.swipe_info[0].extra.tack_scene, 'the old swipe keeps its own copy');
    // the new swipe: nothing the sheet tracks changed, so no update is asked for
    m.mes = 'Mara smiles and says nothing.'; m.swipes.push(m.mes); m.swipe_info.push({ extra: structuredClone(m.extra) });
    await c.eventSource.emit('message_received', 6, 'swipe');
    await settle(queue);
    assert.ok(scene.lastStatus().skipped);
    assert.equal(scene.currentSheet().people.Mara.wears, 'a green apron', "the old swipe's clothes are gone");
    // back to swipe 0: its sheet comes back with it
    m.swipe_id = 0; m.mes = m.swipes[0]; m.extra = structuredClone(m.swipe_info[0].extra);
    assert.equal(scene.currentSheet().people.Mara.wears, 'nothing on top');
    // belt and braces: a copy that arrives some other way is ignored, because the swipe and the text don't match
    m.swipe_id = 1; m.mes = m.swipes[1];
    assert.equal(scene.currentSheet().people.Mara.wears, 'a green apron');
    m.swipe_id = 0; m.mes = m.swipes[0]; m.extra = structuredClone(m.swipe_info[0].extra);
    await c.eventSource.emit('message_sent', 7);
});

await testAsync('names the player types into the sheet stay (M6)', async () => {
    const handlers = {};
    scene.bind({ on: (e, sel, fn) => { handlers[e + sel] = fn; } });
    const saves = c.saves;
    handlers['change[data-key]'].call({ dataset: { key: 'here' }, value: 'Sam, Mara, Zoë' });
    assert.equal(c.saves, saves + 1, "the player's edit is saved at once");
    assert.deepEqual(scene.currentSheet().here, ['Sam', 'Mara', 'Zoë']);
    assert.ok(c.prompts.tack_symboli.includes('Present: Sam, Mara, Zoë'));
    assert.ok(scene.details().includes('value="Sam, Mara, Zoë"'));
    // the next update from the model keeps her, though the story hasn't named her yet
    c.chat.push(said('I wave.'), reply('Mara sits back and takes a sip of tea.'));
    answer = 'Mara.doing = sipping tea | "takes a sip of tea"';
    await c.eventSource.emit('message_received', 8, 'normal');
    await settle(queue);
    assert.deepEqual(scene.currentSheet().here, ['Sam', 'Mara', 'Zoë']);
    assert.ok(c.prompts.tack_symboli.includes('Zoë'));
    await c.eventSource.emit('message_sent', 9);
});

await testAsync('the panel reads "Toward you" and "Loose ends", and a failure says why', async () => {
    const html = scene.details();
    assert.ok(html.includes('>Toward you<') && html.includes('>Loose ends<'));
    assert.ok(!html.includes('>stance<') && !html.includes('>Open<'));
    // the AI answers out of form: thrown out, with the reason in the details, and the next reply asks again
    c.chat.push(said('Hm.'), reply('She sits up and laughs. "Sure you are."'));
    answer = 'Sure! Here is what changed: nothing much, she just laughed.';
    await c.eventSource.emit('message_received', 10, 'normal');
    await settle(queue);
    assert.equal(scene.lastStatus().rejected, 'format');
    assert.equal(scene.line().text, "Couldn't update this time. It will try again after the next reply.");
    assert.ok(scene.details().includes('Last update failed: The AI answered in the wrong format.'));
    c.chat.push(said('Okay.'), reply('She laughs again.'));
    answer = new Error('Server is busy');
    const warn = console.warn;
    console.warn = () => {};        // the queue logs the failed job
    await c.eventSource.emit('message_received', 12, 'normal');
    await settle(queue);
    console.warn = warn;
    assert.equal(scene.line().tone, 'bad');
    assert.ok(scene.details().includes('Last update failed: The AI was busy.'));
    // a failed update asks again on the next reply, though nothing in it looks different
    c.chat.push(said('Fine.'), reply('She laughs once more.'));
    answer = 'none';
    await c.eventSource.emit('message_received', 14, 'normal');
    await settle(queue);
    assert.equal(scene.line().text, 'Nothing in the scene changed.');
    assert.ok(!scene.details().includes('Last update failed'));
    await c.eventSource.emit('message_sent', 15);
});

await testAsync('stamps in a Chat Completion group chat wait for the player (M14)', async () => {
    const g = fakeST({ api: 'openai', chat: [] });
    const rec = (sheet) => ({ tack_scene: { v: 1, sheet } });
    const at = (place, here = ['Sam', 'Mara', 'Tyler']) => ({ ...emptySheet(), place, here });
    g.chat.push(said('Hi.'), reply('Mara leads you into the kitchen.', rec(at('the kitchen'))), reply('Tyler follows.'),
        reply('Tyler heads into the hall.', rec(at('the hall'))), said('I follow them.'), reply('Mara waits.'));
    const out = g.chat.map(m => ({ ...m }));
    scene.intercept(out);
    assert.equal(out[2].mes, 'Tyler follows.', "nothing at the start of the AI's own message");
    assert.equal(out[4].mes, '[Scene: the hall. Present: Sam, Mara, Tyler.]\nI follow them.');
    // Text Completion: a narrator line of its own, where it always was
    g.mainApi = 'textgenerationwebui';
    const tc = g.chat.map(m => ({ ...m }));
    scene.intercept(tc);
    assert.deepEqual(tc.filter(m => m.extra?.type === 'narrator').map(m => m.mes), ['[Scene: the kitchen. Present: Sam, Mara, Tyler.]', '[Scene: the hall. Present: Sam, Mara, Tyler.]']);
    await g.eventSource.emit('chat_changed');
});

await c.eventSource.emit('chat_changed');

console.log(`\n${n} tests passed`);
