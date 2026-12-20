// node tests/names.mjs: how Scene, Memory, and Colors tell people apart by name (core/names.js and where it is used).
// From a report on Reddit: "Captain Jones" was taken for an existing "Captain Smith", since only first words were compared.
import assert from 'node:assert/strict';
import { nameWords, sameName, matchOne, mentions } from '../core/names.js';
import { emptySheet, parseAnswer, applyChanges, castCheck } from '../core/symboli.js';
import { parseNotes, checkNotes } from '../core/mcqueen.js';
import { splitText, namesFor, attribute } from '../core/colors.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };

test('a title never tells two people apart, and never stands in for one', () => {
    assert.deepEqual(nameWords('Captain Smith'), ['smith']);
    assert.deepEqual(nameWords('the Warden'), ['warden']);
    assert.deepEqual(nameWords('Captain'), ['captain'], 'a name that is only a title keeps it');
    assert.equal(sameName('Captain Smith', 'Captain Jones'), false);
    assert.equal(sameName('Captain Smith', 'Smith'), true);
    assert.equal(sameName('Captain Smith', 'captain smith'), true);
    assert.equal(sameName('Captain', 'Captain Smith'), false);
    assert.equal(sameName('Dr. Hale', 'Dr Hale'), true);
});

test('people who share a first name stay two people; a short name fits the one person it can mean', () => {
    assert.equal(sameName('Mara Voss', 'Mara Kent'), false);
    assert.equal(sameName('Mara', 'Mara Voss'), true);
    assert.equal(sameName('Voss', 'Mara Voss'), true);
    assert.equal(matchOne(['Mara Voss', 'Sam'], 'Mara'), 'Mara Voss');
    assert.equal(matchOne(['Mara Voss', 'Mara Kent'], 'Mara'), null, 'two Maras: no guess');
    assert.equal(matchOne(['Captain Smith'], 'Captain Jones'), null);
});

test('mentions: a whole real word of the name, not a title or part of another word', () => {
    assert.equal(mentions('Captain Smith', 'The captain nods.'), false);
    assert.equal(mentions('Captain Smith', 'Smith nods.'), true);
    assert.equal(mentions('Ann', 'Anna laughs.'), false);
    assert.equal(mentions('Наташа Петрова', 'Наташа берёт кружку.'), true);
});

const story = 'Captain Smith leans on the rail. Captain Jones climbs aboard with a crate. Mara Voss counts the coins. Mara Kent waits by the door.';

test('Scene: a new captain is a new person on the sheet, not the old one', () => {
    let r = applyChanges(emptySheet(), parseAnswer('Captain Smith.where = at the rail | "Captain Smith leans on the rail"'), { evidence: story, user: 'Sam', level: 'full', at: 2 });
    r = applyChanges(r.sheet, parseAnswer('Captain Jones.holds = a crate | "Captain Jones climbs aboard with a crate"'), { evidence: story, user: 'Sam', level: 'full', at: 3 });
    assert.deepEqual(Object.keys(r.sheet.people).sort(), ['Captain Jones', 'Captain Smith']);
    assert.ok(!JSON.stringify(r.sheet.people['Captain Smith']).includes('crate'), 'the crate is Jones\'s, not Smith\'s');
});

test('Scene: "Mara" still finds Mara Voss when she is the only Mara', () => {
    let r = applyChanges(emptySheet(), parseAnswer('Mara Voss.holds = the coins | "Mara Voss counts the coins"'), { evidence: story, user: 'Sam', level: 'full', at: 2 });
    r = applyChanges(r.sheet, parseAnswer('Mara.where = at the table | "Mara Voss counts the coins"'), { evidence: story, user: 'Sam', level: 'full', at: 3 });
    assert.deepEqual(Object.keys(r.sheet.people), ['Mara Voss']);
});

test('Scene: a known title is not a pass for a stranger with the same title', () => {
    const isPerson = castCheck(['Captain Smith', 'Sam'], 'The ship rocks.');
    assert.equal(isPerson('Captain Smith'), true);
    assert.equal(isPerson('Smith'), true);
    assert.equal(isPerson('Captain Obvious'), false, 'never used as a name in the story');
});

test('Memory: a fact about Captain Jones is kept only when Jones is in the block, not just any captain', () => {
    const answer = 'title = At the Dock\nfact = Captain Jones | Captain Jones brought a crate aboard.\nfact = Captain Smith | Captain Smith leaned on the rail.\nfact = Sam | Sam paid for the crate.';
    const block = 'Captain Smith leans on the rail and watches Sam pay for the crate.';
    const { notes, dropped } = checkNotes(parseNotes(answer), block, { user: 'Sam' });
    assert.deepEqual(dropped.map(d => d.why), ['Captain Jones is not in this part']);
    assert.equal(notes.facts.length, 2);
});

test('Colors: two captains keep their own colors, and "Captain" alone names no one', () => {
    const names = namesFor({ cast: ['Captain Smith', 'Captain Jones'], user: 'Sam' });
    const who = (text) => attribute(splitText(text), { names }).map(x => x.speaker);
    assert.deepEqual(who('*Captain Jones sets the crate down.* "Heavy."'), ['Captain Jones']);
    assert.deepEqual(who('*Smith shakes his head.* "Not mine."'), ['Captain Smith']);
    assert.deepEqual(who('*The Captain turns.* "Who asked?"'), [null], 'two captains: no guess');
});

test('Colors: with one captain, "the Captain" is still that captain', () => {
    const names = namesFor({ cast: ['Captain Smith', 'Mara'], user: 'Sam' });
    const who = attribute(splitText('*The Captain turns.* "Who asked?"'), { names }).map(x => x.speaker);
    assert.deepEqual(who, ['Captain Smith']);
});

console.log(`${n} tests passed`);
