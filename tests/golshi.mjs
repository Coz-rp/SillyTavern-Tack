// node tests/golshi.mjs
import assert from 'node:assert/strict';
import { opening, opensOnSpeech, banPhrase, bansFor, DIRECTIONS, pickDirection, nextDirection, othersHere, ranLong, buildNote, nudge,
    wordRuns, usable, nameWords, repeatedPhrases, echoedRuns, adaptiveBans, mergeBans } from '../core/golshi.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };

const a = '*Mara looks up from behind the counter, a sealed tin in her hand.* "You\'re late."';
const b = '"You\'re late," Mara says, not looking up from the ledger.';
const c = 'Mara looks up from behind the counter and frowns.';
const everything = { others: 2, ranLong: true };

test('openings', () => {
    assert.equal(opening(a), 'Mara looks up from behind the');
    assert.equal(opening(b), "You're late, Mara says, not looking");
    assert.equal(opening(''), '');
    assert.ok(!opensOnSpeech(a) && opensOnSpeech(b) && opensOnSpeech('*"Wait."*'));
});

test('what gets banned', () => {
    assert.equal(banPhrase(a), 'Mara looks up from');
    assert.equal(banPhrase(b), `You're late," Mara says`);
    assert.equal(banPhrase('"No." She turns away.'), '', 'a one-word start is not banned');
    assert.equal(banPhrase('She nods. Then she leaves.'), '', 'two words are not enough');
    assert.equal(banPhrase('Sighing softly, she leans in.'), 'Sighing softly, she leans');
    assert.deepEqual(bansFor([a, c, b]), ['Mara looks up from', `You're late," Mara says`]);
});

test('directions do not repeat until all are used, and fit how the tries opened', () => {
    const used = [];
    const seen = new Set();
    for (let i = 0; i < 6; i++) { const d = pickDirection([a], used, () => 0, everything); used.push(d.id); seen.add(d.id); }
    assert.equal(seen.size, 6);
    assert.ok(seen.has('speech_first') && !seen.has('action_first'), 'no try opened on speech, so speech first is offered');
    const speech = new Set(Array.from({ length: 40 }, (_, i) => pickDirection([b], [], () => i / 40, everything).id));
    assert.ok(speech.has('action_first') && !speech.has('speech_first'));
    assert.ok(pickDirection([a], DIRECTIONS.map(d => d.id), () => 0), 'starts over when everything was used');
});

test('directions come from facts: another person only with two or more others here, shorter only after long tries', () => {
    const ids = (facts) => new Set(Array.from({ length: 60 }, (_, i) => pickDirection([a], [], () => i / 60, facts).id));
    const alone = ids({ others: 1, ranLong: false });
    assert.ok(!alone.has('other_person') && !alone.has('shorter'), 'a one-on-one scene with short tries gets neither');
    assert.ok(alone.has('other_read') && alone.has('mid_action'));
    assert.ok(ids({ others: 2 }).has('other_person'));
    assert.ok(!ids({}).has('other_person'), 'with no facts, no one else is assumed');
    assert.ok(ids({ ranLong: true }).has('shorter'));

    assert.equal(othersHere({ here: ['Mara', 'Sam'], user: 'Sam' }), 1, 'the player is not counted');
    assert.equal(othersHere({ here: ['Mara', 'Priya', 'sam'], user: 'Sam' }), 2);
    assert.equal(othersHere({ here: [], user: 'Sam', members: ['Mara'] }), 1, 'no sheet: the card');
    assert.equal(othersHere({ here: [], user: 'Sam', members: ['Mara', 'Priya', 'Denny'] }), 3, 'no sheet: the group');
    assert.equal(othersHere({ here: ['Mara'], user: 'Sam', members: ['Mara', 'Priya', 'Denny'] }), 1, 'the sheet says who is here, not the group');

    const words = (k) => 'word '.repeat(k).trim();
    const chat = [words(100), words(120), words(110), words(90)];
    assert.ok(ranLong([words(200)], chat), 'well above the median');
    assert.ok(!ranLong([words(105)], chat), 'about the median is not long');
    assert.ok(!ranLong([words(400)], chat.slice(0, 2)), 'two replies are too few to tell');
});

test('the bag refills without repeating the last direction', () => {
    let used = [];
    const order = [];
    for (let i = 0; i < 12; i++) { const r = nextDirection([a], used, () => 0.99, { others: 1 }); used = r.used; order.push(r.direction.id); }
    for (let i = 1; i < order.length; i++) assert.notEqual(order[i], order[i - 1], 'never twice in a row');
    const fits = DIRECTIONS.filter(d => !d.when || d.when([a], { others: 1 })).length;
    assert.equal(new Set(order.slice(0, fits)).size, fits, 'every fitting direction once before any comes back');
});

test('no direction brings in anyone new, or has the AI act for the player', () => {
    for (const d of DIRECTIONS) assert.ok(!/arriv|knock|phone|call|text message|door opens|someone new/i.test(d.text), d.id);
    assert.ok(/not \{\{user\}\}/.test(DIRECTIONS.find(d => d.id === 'other_person').text));
});

test('the note', () => {
    const shorter = DIRECTIONS.find(d => d.id === 'shorter');
    const note = buildNote({ tries: [a, c], direction: shorter });
    assert.ok(note.includes('"Mara looks up from behind the…"'));
    assert.ok(note.includes('tries began') === false && note.includes('try began'), 'the two tries open the same way, so one opening is listed');
    assert.ok(note.includes('shorter') && note.includes('Keep to the people already in the scene') && !/arriv|call|interrupt/i.test(note));
    assert.ok(buildNote({ tries: [a, b], direction: DIRECTIONS[0] }).includes('tries began'));
});

test('sampler nudge', () => {
    let r = nudge({ temperature: 0.9, xtc_probability: 0 }, 1);
    assert.deepEqual(r.changes, { temperature: 1, xtc_probability: 0.5, xtc_threshold: 0.1 });
    r = nudge({ temperature: 0.9, xtc_probability: 0 }, 3);
    assert.equal(r.changes.temperature, 1.1);
    r = nudge({ temperature: 1.2, xtc_probability: 0.4 }, 2);
    assert.deepEqual(r.changes, { temperature: 1.25 }, 'never past 1.25, and XTC left alone when already on');
    assert.deepEqual(nudge({ temperature: 1.4, xtc_probability: 0.5 }, 1).changes, {});
    assert.deepEqual(nudge({ temperature: 0.8, xtc_probability: 0 }, 1, { temp: false, xtc: false }).changes, {});
    assert.deepEqual(nudge({ temperature: 0.8, dynamic_temperature: true, xtc_probability: 0.5 }, 1).changes, {});
});

// ---------- phrases the AI keeps reusing ----------

const R = [
    '*She leans in close, her voice barely above a whisper.* "Stay."',
    'Mara shrugs and turns to the window. Her voice barely above a whisper, she counts the boats.',
    '"Fine." The words come out with her voice barely above a whisper as the rain picks up.',
    'The kettle clicks off.',
    'Priya sets the ledger down. A shiver runs down her spine when the door creaks.',
    'Nothing else happens tonight.',
];

test('word runs keep only words that single spaces join', () => {
    const runs = wordRuns('She smiles, "you came back" and waits.');
    assert.deepEqual(runs.map(r => r.map(w => w.word).join(' ')), ['She smiles', 'you came back', 'and waits']);
    assert.ok(runs[0][0].opens && runs[1][0].opens && !runs[0][1].opens, 'a word at the start or after a quote opens');
    assert.deepEqual(wordRuns("It's a mother-in-law's thing").map(r => r.length), [4], 'apostrophes and hyphens stay inside a word');
});

test('only usable phrases: no names, nothing written like a name, and two words that are not common', () => {
    const words = (t) => wordRuns(t)[0];
    const names = nameWords(['Mara', 'Sam', 'The Doctor']);
    assert.ok(names.has('mara') && names.has('doctor') && !names.has('the'), 'common words in a name are not name words');
    assert.ok(usable(words('voice barely above a whisper'), names));
    assert.ok(!usable(words('looks at Mara and smiles'), names), 'a known name');
    assert.ok(!usable(words("Mara's eyes narrow at him"), names), 'a known name with an s');
    assert.ok(!usable(words('walks into the Gray Market'), names), 'a capital mid-phrase is a name the story uses');
    assert.ok(!usable(words('out of the room'), names), 'one word that is not common is not enough');
    assert.ok(!usable(words('and then it was there'), names), 'only common words');
    assert.ok(usable(words('I want the whole truth'), names), 'I is not a name');
});

test('repeats: 4 to 6 words in 3 of the last 6 replies, as the newest wrote them', () => {
    assert.deepEqual(repeatedPhrases(R, { names: ['Mara'] }), ['voice barely above a whisper'], 'the longest the three share, from telling word to telling word');
    assert.deepEqual(repeatedPhrases(R, { player: ['I keep my voice barely above a whisper too.'] }), [], 'wording the player uses is the story\'s, not a habit');
    assert.deepEqual(repeatedPhrases(R.slice(0, 2)), [], 'two replies are not a habit');
    const older = ['a shiver runs down her spine', 'x', 'y', 'z', 'a shiver runs down her spine', 'a shiver runs down her spine'];
    assert.deepEqual(repeatedPhrases(['old', ...older].slice(1)), ['shiver runs down her spine'], 'the longest shared run, once, not its four-word parts');
    assert.deepEqual(repeatedPhrases(['a shiver runs down her spine', 'a shiver runs down her spine', 'a shiver runs down her spine', 'x', 'y', 'z', 'w', 'v', 'u']), [],
        'only the last 6 replies count, so a phrase ends by itself once it stops');
    const many = Array.from({ length: 6 }, (_, i) => `The tea goes cold slowly. Rain taps the glass softly. Wind bends the reeds low. Lamps flicker over the docks. Gulls circle the harbor wall. Boats knock against the pier. Smoke curls from the chimney. Dogs bark across the yard. Bells ring in the tower. Snow drifts along the fence. Frost creeps over the window. Leaves skitter across the path. Dust settles on the shelves ${i}.`);
    assert.equal(repeatedPhrases(many).length, 12, 'at most twelve');
});

test('echoes: six or more of the player\'s words copied back', () => {
    const said = 'I tell her that the old key is hidden under the mat by the door.';
    assert.deepEqual(echoedRuns(said, '"The old key is hidden under the mat by the door," she repeats slowly.'), ['key is hidden under the mat']);
    assert.deepEqual(echoedRuns(said, 'She nods and looks for the key.'), [], 'a few shared words are not a copy');
    assert.deepEqual(echoedRuns('Mara, I left the old brass key under the mat.', 'You left the old brass key under the mat, she says.', { names: ['Mara'] }), ['old brass key under the mat']);
    assert.deepEqual(echoedRuns('I hand over the papers.', 'I hand over the papers, she says.'), [], 'five words are not a copy');
    assert.deepEqual(echoedRuns('Tell Mara the ferry leaves at noon today.', 'Tell Mara the ferry leaves at noon today, he says.', { names: ['Mara'] }), ['the ferry leaves at noon today'], 'the copy is banned past the name');
});

test('adaptive bans: copies first, then repeats, capped, nothing twice', () => {
    const pairs = [{ said: 'I whisper that the lighthouse keeper never came home last night.', reply: 'The lighthouse keeper never came home last night, she echoes, her voice barely above a whisper.' }];
    const bans = adaptiveBans({ replies: R, pairs, names: ['Mara', 'Sam'] });
    assert.deepEqual(bans, ['lighthouse keeper never came home last', 'voice barely above a whisper']);
    assert.deepEqual(adaptiveBans({ replies: R, pairs, names: [], max: 1 }), ['lighthouse keeper never came home last']);
    assert.deepEqual(adaptiveBans({ replies: R, pairs, player: ['the lighthouse keeper never came home last night'], names: [] }).length, 2,
        'a copy is still a copy when the player said it: only repeats skip the player\'s wording');
    assert.deepEqual(adaptiveBans({ replies: [], pairs: [] }), []);
    const old = Array.from({ length: 4 }, () => ({ said: 'x', reply: 'y' }));
    assert.deepEqual(adaptiveBans({ pairs: [...pairs, ...old] }), [], 'a copy is banned for the next three replies only');
});

test('merging with the preset\'s bans: the preset\'s list stays as it was, with nothing twice and nothing already covered', () => {
    const preset = ['barely above a whisper', 'somehow', 'Shivers down'];
    assert.deepEqual(mergeBans(preset, ['voice barely above a whisper', 'the old brass key', 'SOMEHOW'], ['The old brass key']),
        ['barely above a whisper', 'somehow', 'Shivers down', 'the old brass key']);
    assert.deepEqual(mergeBans(undefined, ['a b c d']), ['a b c d']);
    assert.deepEqual(mergeBans(['x y z w', 'x y z w']), ['x y z w', 'x y z w'], 'the player\'s own list is left alone');
});

console.log(`\n${n} tests passed`);
