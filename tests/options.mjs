// Story switches: core/options.js (which choice is current, what a click sets, the reply length), then the piece
// (pieces/options.js) against the fake SillyTavern in tests/fakest.mjs. Nothing here reaches a network, a server, or a GPU.
// node tests/options.mjs
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
    readManifest, sameValue, currentChoice, currentChoices, changesFor, reads, readBy, lengthOption, lengthFor, lengthToKeep,
    listWords, summary, unreadLine, someCardsLine, changed, helpFor, writeRate, waitWords, waitLine,
} from '../core/options.js';
import { makeST, sleep, message } from './fakest.mjs';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };

// The manifests as the 1.1 presets carry them
const VIEW = {
    id: 'view', label: 'View', choices: [
        { id: 'story', label: "Story's", default: true, vars: { outrider_pov: '', outrider_third: '', outrider_past: '' } },
        { id: 'you', label: 'You, present', vars: { outrider_pov: '1', outrider_third: '', outrider_past: '' } },
        { id: 'third_past', label: 'Third, past', vars: { outrider_pov: '1', outrider_third: '1', outrider_past: '1' } },
        { id: 'third_present', label: 'Third, present', vars: { outrider_pov: '1', outrider_third: '1', outrider_past: '' } },
    ],
};
const THOUGHTS = {
    id: 'thoughts', label: 'Thoughts', choices: [
        { id: 'off', label: 'Off', default: true, vars: { outrider_thoughts: '' } },
        { id: 'on', label: 'On', vars: { outrider_thoughts: '1' } },
    ],
};
const length = (medium, long) => ({
    id: 'length', label: 'Replies', choices: [
        { id: 'short', label: 'Short', vars: { outrider_short: '1', outrider_long: '' }, amount_gen: 300 },
        { id: 'medium', label: 'Medium', default: true, vars: { outrider_short: '', outrider_long: '' }, amount_gen: medium },
        { id: 'long', label: 'Long', vars: { outrider_short: '', outrider_long: '1' }, amount_gen: long },
    ],
});
const SMALL = { version: '1.1', tier: 'small', options: [length(600, 900), VIEW, THOUGHTS] };
const HEAVY = {
    version: '1.1', tier: 'heavy', options: [length(1024, 1024), VIEW, THOUGHTS, {
        id: 'colors', label: 'Tagged lines', choices: [
            { id: 'off', label: 'Off', default: true, vars: { outrider_colors: '' } },
            { id: 'on', label: 'On', vars: { outrider_colors: '1' } },
        ],
    }],
};

// The post-history the presets send after the chat, cut down to the parts that read the switches
const SMALL_AFTER = '{{// Story switches. outrider_short or outrider_long: reply length. }}{{trim}}<turn>\n{{if $outrider_pov}}{{if $outrider_third}}Third.{{else}}You.{{/if}} {{if $outrider_past}}Past.{{else}}Present.{{/if}}{{/if}}\n'
    + 'Length: {{if $outrider_short}}50 to 120 words.{{else}}{{if $outrider_long}}250 to 450 words.{{else}}100 to 200 words.{{/if}}{{/if}}\n<format>{{#if $outrider_thoughts}}\nThoughts.{{/if}}</format>';
const HEAVY_AFTER = `${SMALL_AFTER}{{#if $outrider_colors}}\n<dialogue_delivery>Say tags.</dialogue_delivery>{{/if}}`;

/** Global variables the way SillyTavern keeps them (variables.js): get gives numbers back as numbers, unset reads ''. */
function globalsLike(store = {}) {
    return {
        store,
        get: (k) => { const v = store[k]; return (v?.trim?.() === '' || isNaN(Number(v))) ? (v || '') : Number(v); },
        set: (k, v) => { store[k] = v; return v; },
        del: (k) => { delete store[k]; return ''; },
        has: (k) => store[k] !== undefined,
    };
}
const reader = (store) => { const g = globalsLike(store); return (k) => g.get(k); };

// ---------- core ----------

await test('the Heavy manifest reads whole: four options, one default each, and the reply lengths', () => {
    const m = readManifest(HEAVY);
    assert.deepEqual(m.options.map(o => o.id), ['length', 'view', 'thoughts', 'colors']);
    assert.deepEqual(m.options.map(o => o.choices.filter(c => c.isDefault).map(c => c.id)), [['medium'], ['story'], ['off'], ['off']]);
    assert.deepEqual(m.options[0].choices.map(c => c.amount), [300, 1024, 1024]);
    assert.deepEqual(m.options[1].choices.map(c => c.amount), [null, null, null, null]);
    assert.equal(m.tier, 'heavy');
    assert.equal(lengthOption(m).id, 'length');
});

await test('no manifest, or nothing Tack can apply, means no switches', () => {
    for (const raw of [null, undefined, [], {}, 'x', { options: [] }, { options: [{ id: 'a', label: 'A', choices: [{ id: 'x', label: 'X', vars: { a: '1' } }] }] }]) {
        assert.equal(readManifest(raw), null, JSON.stringify(raw));
    }
});

await test('a broken choice is left out whole, and the rest of the option still shows', () => {
    const m = readManifest({ options: [{ id: 'o', label: 'O', choices: [
        { id: 'a', label: 'A', default: true, vars: { good: '' } },
        { id: 'b', label: 'B', vars: { good: '1', 'bad name': '1' } },          // $bad name can't be read in a preset
        { id: 'c', label: 'C', vars: { good: { nested: 1 } } },
        { id: 'd', label: 'D', vars: { good: '2' }, amount_gen: 5 },           // below the slider's 16: no length
        { id: 'd', label: 'D again', vars: { good: '3' } },                    // the same id twice: the first stays
        { id: 'e', label: '', vars: { good: '4' } },
    ] }, { id: 'o', label: 'Twice', choices: [{ id: 'x', label: 'X', vars: { y: '' } }, { id: 'z', label: 'Z', vars: { y: '1' } }] }] });
    assert.equal(m.options.length, 1);
    assert.deepEqual(m.options[0].choices.map(c => c.id), ['a', 'd']);
    assert.equal(m.options[0].choices[1].amount, null);
});

await test('a choice that leaves out one of its option\'s variables unsets it, so a pick is always exactly that choice', () => {
    const m = readManifest({ options: [{ id: 'length', label: 'Replies', choices: [
        { id: 'short', label: 'Short', vars: { s: '1' } },
        { id: 'medium', label: 'Medium', vars: { s: '', l: '' } },
        { id: 'long', label: 'Long', vars: { l: '1' } },
    ] }] });
    const [short, medium, long] = m.options[0].choices;
    assert.deepEqual(short.vars, { s: '1', l: '' });
    assert.deepEqual(long.vars, { l: '1', s: '' });
    // with no default marked, the choice that unsets everything is the default
    assert.ok(medium.isDefault && !short.isDefault && !long.isDefault);
    assert.deepEqual(changesFor(long, reader({ s: '1' })), [{ name: 'l', value: '1', unset: false }, { name: 's', value: '', unset: true }]);
});

await test('two choices marked default: the first one is', () => {
    const m = readManifest({ options: [{ id: 'o', label: 'O', choices: [
        { id: 'a', label: 'A', vars: { v: '1' } }, { id: 'b', label: 'B', default: true, vars: { v: '2' } }, { id: 'c', label: 'C', default: true, vars: { v: '' } },
    ] }] });
    assert.deepEqual(m.options[0].choices.map(c => c.isDefault), [false, true, false]);
});

await test('values compare the way SillyTavern reads them back', () => {
    assert.ok(sameValue(1, '1') && sameValue('1', '1') && sameValue('', undefined) && sameValue(null, '') && sameValue(0, '0'));
    assert.ok(!sameValue('', '1') && !sameValue(1, '') && !sameValue('yes', '1') && !sameValue('0', ''));
});

await test('the current choice is read back from the variables: all of its variables must match', () => {
    const m = readManifest(HEAVY);
    const [len, view] = m.options;
    assert.equal(currentChoice(len, reader({})).id, 'medium', 'nothing set is the default');
    assert.equal(currentChoice(len, reader({ outrider_long: '1' })).id, 'long');
    assert.equal(currentChoice(len, reader({ outrider_long: 1, outrider_short: '' })).id, 'long', '/setglobalvar values, read back as numbers');
    assert.equal(currentChoice(len, reader({ outrider_long: '1', outrider_short: '1' })), null, 'set some other way: no chip is lit');
    assert.equal(currentChoice(view, reader({ outrider_pov: '1', outrider_third: '1' })).id, 'third_present');
    assert.equal(currentChoice(view, reader({ outrider_third: '1' })), null);
    const all = currentChoices(m, reader({ outrider_thoughts: '1' }));
    assert.deepEqual([...all].map(([k, c]) => [k, c?.id]), [['length', 'medium'], ['view', 'story'], ['thoughts', 'on'], ['colors', 'off']]);
});

await test('a pick changes only the variables that differ, and unsets rather than writing empty values', () => {
    const view = readManifest(HEAVY).options[1];
    const you = view.choices.find(c => c.id === 'you');
    const thirdPast = view.choices.find(c => c.id === 'third_past');
    assert.deepEqual(changesFor(thirdPast, reader({ outrider_pov: '1' })), [
        { name: 'outrider_third', value: '1', unset: false }, { name: 'outrider_past', value: '1', unset: false },
    ]);
    assert.deepEqual(changesFor(you, reader({ outrider_pov: '1', outrider_third: '1', outrider_past: '1' })), [
        { name: 'outrider_third', value: '', unset: true }, { name: 'outrider_past', value: '', unset: true },
    ]);
    assert.deepEqual(changesFor(you, reader({ outrider_pov: 1 })), [], 'already current: nothing to do');
});

await test('reply length: each choice\'s own, Medium back to the preset\'s from the manifest, nothing for other options', () => {
    const m = readManifest(SMALL);
    const [len, view] = m.options;
    const pick = (id) => len.choices.find(c => c.id === id);
    assert.equal(lengthFor(len, pick('short'), 750), 300);
    assert.equal(lengthFor(len, pick('long'), 750), 900);
    assert.equal(lengthFor(len, pick('medium'), 750), 600, 'the manifest wins over a genamt the player saved into the preset');
    assert.equal(lengthFor(view, view.choices[2], 750), null);
    // a default with no amount_gen of its own goes back to the preset's genamt
    const bare = readManifest({ options: [{ id: 'length', label: 'Replies', choices: [
        { id: 'medium', label: 'Medium', default: true, vars: { s: '' } }, { id: 'short', label: 'Short', vars: { s: '1' }, amount_gen: 300 },
    ] }] }).options[0];
    assert.equal(lengthFor(bare, bare.choices[0], 450), 450);
    assert.equal(lengthFor(bare, bare.choices[0], 'junk'), null);
    assert.equal(lengthFor(bare, bare.choices[0], 0), null);
});

await test('after the preset is selected again, only a picked length that is not the default needs putting back', () => {
    const m = readManifest(SMALL);
    assert.equal(lengthToKeep(m, reader({ outrider_long: '1' })), 900);
    assert.equal(lengthToKeep(m, reader({ outrider_short: '1' })), 300);
    assert.equal(lengthToKeep(m, reader({})), null, 'Medium keeps the preset\'s own');
    assert.equal(lengthToKeep(m, reader({ outrider_short: '1', outrider_long: '1' })), null, 'custom: leave it');
    assert.equal(lengthToKeep(readManifest({ options: [THOUGHTS] }), reader({ outrider_thoughts: '1' })), null, 'no length option');
});

await test('a switch shows only if the text after the chat reads one of its variables', () => {
    assert.ok(reads(SMALL_AFTER, 'outrider_short') && reads(SMALL_AFTER, 'outrider_past') && reads(SMALL_AFTER, 'outrider_thoughts'));
    assert.ok(!reads(SMALL_AFTER, 'outrider_colors'), 'named in the comment, never read');
    assert.ok(!reads('{{if $outrider_shorter}}', 'outrider_short') && !reads('{{if $outrider_short-x}}', 'outrider_short'), 'a longer name is another variable');
    assert.ok(reads('Length: {{getglobalvar::outrider_long}}', 'outrider_long'));
    assert.ok(!reads('{{if $bad name}}', 'bad name'));
    assert.deepEqual(readBy(readManifest(HEAVY), SMALL_AFTER).options.map(o => o.id), ['length', 'view', 'thoughts'], 'Heavy\'s sampler with the small prompt: no Tagged lines');
    assert.deepEqual(readBy(readManifest(HEAVY), HEAVY_AFTER).options.map(o => o.id), ['length', 'view', 'thoughts', 'colors']);
    assert.equal(readBy(readManifest(HEAVY), 'Write the next reply.'), null);
    assert.equal(readBy(readManifest(HEAVY), ''), null);
    assert.equal(unreadLine({ off: true }), "These do nothing while SillyTavern's System Prompt switch is off.");
    assert.match(unreadLine({ card: true }), /card's own post-history instructions replace the preset's/);
    assert.equal(unreadLine({}), "Your system prompt doesn't read these switches, but Outrider's does.");
});

await test('the status line is one short sentence, with an Oxford comma', () => {
    const m = readManifest(HEAVY);
    const say = (store) => summary(m, currentChoices(m, reader(store)));
    assert.equal(say({}), "Using the preset's defaults.");
    assert.equal(say({ outrider_long: '1' }), 'Changed: Replies (Long).');
    assert.equal(say({ outrider_long: '1', outrider_thoughts: '1' }), 'Changed: Replies (Long) and Thoughts (On).');
    assert.equal(say({ outrider_short: '1', outrider_pov: '1', outrider_colors: '1' }), 'Changed: Replies (Short), View (You, present), and Tagged lines (On).');
    assert.equal(say({ outrider_short: '1', outrider_long: '1' }), 'Changed: Replies (custom).');
    assert.ok(!changed(m, currentChoices(m, reader({}))) && changed(m, currentChoices(m, reader({ outrider_colors: 1 }))));
    assert.equal(listWords([]), '');
    assert.equal(listWords(['a']), 'a');
});

await test('one plain help sentence per option; Tagged lines says what it asks and that Tack colors lines without it', () => {
    const m = readManifest(HEAVY);
    const colors = m.options.find(o => o.id === 'colors');
    const said = helpFor(colors, { colorsOn: true });
    assert.match(said, /tag each spoken line with its speaker's color and tone/);
    assert.match(said, /Tack colors lines without it/);
    assert.doesNotMatch(helpFor(colors, { colorsOn: false }), /Tack colors/, 'never claims Colors works while it is off');
    assert.match(helpFor(m.options[0]), /response length/);
    assert.doesNotMatch(helpFor(readManifest({ options: [{ ...length(600, 900), choices: length(600, 900).choices.map(({ amount_gen, ...c }) => c) }] }).options[0]), /response length/,
        'no length is set, so none is promised');
    for (const o of m.options) {
        const s = helpFor(o);
        assert.ok(s.endsWith('.') && !/[—–]/.test(s) && !/\.\s/.test(s), `one sentence, no dashes: ${s}`);
        assert.ok(s.split(/\s+/).length <= 22, `short: ${s}`);
    }
    assert.equal(helpFor(readManifest({ options: [{ id: 'mood', label: 'Mood', choices: THOUGHTS.choices }] }).options[0]), '', 'an option Tack does not know gets none');
    assert.equal(helpFor(readManifest({ options: [{ ...THOUGHTS, help: 'The preset says this.' }] }).options[0]), 'The preset says this.');
});

await test('the line says why in plain words on Chat Completion and in groups too', () => {
    assert.equal(unreadLine({ off: true, cc: true }), "These do nothing while the preset's Post-History Instructions prompt is off.");
    assert.equal(unreadLine({ above: true, cc: true }), 'Your Post-History Instructions prompt is above the chat, so changing these would make the AI reread the story.');
    assert.equal(unreadLine({ cc: true }), "Your Post-History Instructions prompt doesn't read these switches, but Outrider's does.");
    assert.equal(unreadLine({ card: true, group: true }), "Each character in this group has their own post-history instructions, which replace the preset's, so these do nothing here.");
    assert.equal(someCardsLine(), 'Some characters in this group have their own post-history instructions, so these do nothing on their turns.');
    for (const s of [unreadLine({ off: true, cc: true }), unreadLine({ above: true }), unreadLine({ card: true, group: true }), someCardsLine()]) assert.ok(!/[—–]/.test(s), s);
    // where Tack doesn't set the response length (Chat Completion), the help doesn't say it does
    const len = readManifest(SMALL).options[0];
    assert.match(helpFor(len, { sizes: true }), /response length/);
    assert.equal(helpFor(len, { sizes: false }), "How long the AI's replies are.");
});

await test('the writing speed comes from KoboldCpp\'s counters, and a wait is said in plain words', () => {
    assert.equal(writeRate({ last_eval: 10, last_token_count: 50 }), 5);
    assert.equal(writeRate({ writeSeconds: 4, written: 100 }), 25, 'core/suzuka.js readPerf names');
    assert.equal(writeRate({ last_eval: 0.1, last_token_count: 50 }), null, 'too quick to trust');
    assert.equal(writeRate({ last_eval: 2, last_token_count: 3 }), null, 'too few tokens to trust');
    assert.equal(writeRate(null), null);
    assert.equal(writeRate({ last_input_count: 1000 }), null);
    assert.equal(waitWords(900, 5), 'about 3 minutes');
    assert.equal(waitWords(450, 5.36), 'about a minute');
    assert.equal(waitWords(100, 10), 'about 10 seconds');
    assert.equal(waitWords(10, 100), 'about 5 seconds');
    assert.equal(waitWords(900, null), '');
    assert.equal(waitLine(900, 5), 'Writing a reply can take up to about 3 minutes at your speed.');
    assert.equal(waitLine(900, 0), '');
});

// ---------- the presets themselves ----------

await test('the candidate presets\' manifests read whole and match their own text (skipped where the files are absent)', async () => {
    const dirs = [new URL('../presets/', import.meta.url)];
    let checked = 0;
    for (const dir of dirs) {
        let files = [];
        try { files = (await readdir(fileURLToPath(dir))).filter(f => /Text Completion\)\.json$/.test(f)); } catch { continue; }
        for (const file of files) {
            const both = JSON.parse(await readFile(new URL(file, dir), 'utf8'));
            const raw = both.preset?.extensions?.outrider;
            if (!raw) continue;
            const m = readManifest(raw);
            const where = `${file} in ${fileURLToPath(dir)}`;
            assert.ok(m, where);
            assert.equal(m.options.length, raw.options.length, `every option kept: ${where}`);
            m.options.forEach((o, i) => assert.equal(o.choices.length, raw.options[i].choices.length, `every choice kept: ${o.id}, ${where}`));
            const names = new Set(m.options.flatMap(o => o.choices.flatMap(c => Object.keys(c.vars))));
            for (const name of names) {
                // read only after the chat: a switch must never change the prompt above it
                assert.ok(!both.sysprompt.content.includes(`$${name}`), `${name} is not read above the chat: ${where}`);
                assert.ok(both.sysprompt.post_history.includes(`$${name}}}`), `${name} is read in post-history: ${where}`);
            }
            for (const o of m.options) {
                const def = o.choices.find(c => c.isDefault);
                assert.ok(Object.values(def.vars).every(v => v === ''), `the default is the preset with nothing set: ${o.id}, ${where}`);
            }
            const len = lengthOption(m);
            if (len) assert.equal(len.choices.find(c => c.isDefault).amount, both.preset.genamt, `Medium is the preset's own genamt: ${where}`);
            checked++;
        }
        // Chat Completion presets keep the manifest in the preset itself, and read the switches in Post-History Instructions
        let ccFiles = [];
        try { ccFiles = (await readdir(fileURLToPath(dir))).filter(f => /Chat Completion\)\.json$/.test(f)); } catch { continue; }
        for (const file of ccFiles) {
            const preset = JSON.parse(await readFile(new URL(file, dir), 'utf8'));
            const raw = preset.extensions?.outrider;
            if (!raw?.options) continue;   // Heavy (CC) carries its version and tier only: it has toggles, not switches
            const m = readManifest(raw);
            const where = `${file} in ${fileURLToPath(dir)}`;
            assert.ok(m, where);
            assert.equal(m.options.length, raw.options.length, `every option kept: ${where}`);
            const order = preset.prompt_order.find(l => String(l.character_id) === '100001').order;
            const at = (id) => order.findIndex(e => e.identifier === id);
            assert.ok(order[at('jailbreak')].enabled && at('jailbreak') > at('chatHistory'), `Post-History Instructions are on, below the chat: ${where}`);
            const above = order.slice(0, at('chatHistory')).map(e => preset.prompts.find(p => p.identifier === e.identifier)?.content || '').join('\n');
            const jb = preset.prompts.find(p => p.identifier === 'jailbreak').content;
            for (const name of new Set(m.options.flatMap(o => o.choices.flatMap(c => Object.keys(c.vars))))) {
                assert.ok(!reads(above, name), `${name} is not read above the chat: ${where}`);
                assert.ok(reads(jb, name), `${name} is read in Post-History Instructions: ${where}`);
            }
            checked++;
        }
    }
    console.log(`   (${checked} preset files with a manifest checked)`);
});

// ---------- the piece, against the fake SillyTavern ----------

const st = makeST();
const c = st.ctx;
const g = globalsLike();
const varCalls = [];
c.variables = {
    global: {
        get: g.get, has: g.has,
        set: (k, v) => { varCalls.push(['set', k, v]); return g.set(k, v); },
        del: (k) => { varCalls.push(['del', k]); return g.del(k); },
    },
};
c.powerUserSettings.sysprompt = { enabled: true, name: 'Outrider Heavy', content: 'You write a story.', post_history: HEAVY_AFTER };
c.powerUserSettings.prefer_character_jailbreak = true;
const PRESETS = [
    { name: 'Outrider', genamt: 600, extensions: { outrider: SMALL } },
    { name: 'Outrider Heavy', genamt: 1024, extensions: { outrider: HEAVY } },
    { name: 'Universal-Light', genamt: 350, extensions: {} },
];
// the Response slider (#amount_gen): Tack moves it the way the player would, and SillyTavern's own handler takes it from there
const slider = { value: '600', moves: [] };
const page$ = globalThis.$;
globalThis.$ = globalThis.jQuery = (x) => (x === '#amount_gen'
    ? { val(v) { slider.moves.push(v); slider.value = String(v); return { trigger() { return this; } }; } }
    : page$(x));
const pageDoc = globalThis.document;
const row = { hidden: false, classList: { toggle(cls, on) { if (cls === 'tack-hidden') row.hidden = on; } } };
pageDoc.getElementById = (key) => (key === 'amount_gen' ? slider : null);
pageDoc.querySelector = (sel) => (sel.includes('data-part="options"') ? row : null);

/** Selects a Text Completion preset the way SillyTavern does: its settings, its own reply length, then the event. */
async function selectPreset(name) {
    const p = PRESETS.find(x => x.name === name);
    c.textCompletionSettings.preset = name;
    c.textCompletionSettings.extensions = p.extensions;
    // the matching system prompt, as a player who picked both would have it
    if (p.extensions.outrider) c.powerUserSettings.sysprompt.post_history = p.extensions.outrider === SMALL ? SMALL_AFTER : HEAVY_AFTER;
    slider.value = String(p.genamt);
    await st.emit('PRESET_CHANGED', { apiId: 'textgenerationwebui', name });
}

const { startTurn } = await import('../lib/turn.js');
const piece = await import('../pieces/options.js');
startTurn();
let redraws = 0;
piece.start(() => { redraws++; });

/** A stand-in for the row's jQuery element: the chips, the wait line, and the handlers the piece binds. */
function fakeRow() {
    const handlers = [];
    const chips = [];
    const wait = { textContent: '', closest: () => ({ dataset: { option: 'length' } }) };
    const el = {
        on(evt, sel, fn) { handlers.push({ evt, sel, fn }); return el; },
        find(sel) { const list = sel === '.tack-chip' ? chips : sel === '.tack-opt-wait' ? [wait] : []; return { each(fn) { list.forEach(x => fn.call(x)); } }; },
        chips, wait,
        press(option, choice, type = 'click', key = undefined) {
            let chip = chips.find(x => x.dataset.option === option && x.dataset.choice === choice);
            if (!chip) {
                chip = { dataset: { option, choice }, lit: false, attrs: {}, classList: { toggle(cls, on) { if (cls === 'is-current') chip.lit = on; } }, setAttribute(k, v) { chip.attrs[k] = v; } };
                chips.push(chip);
            }
            for (const h of handlers.filter(x => x.evt === type && x.sel === '.tack-chip')) h.fn.call(chip, { type, key, preventDefault() {}, stopPropagation() {} });
            return chip;
        },
    };
    return el;
}
const $row = fakeRow();
piece.bind($row);
const lit = (html) => [...html.matchAll(/class="tack-chip is-current"[^>]*data-option="([\w-]+)" data-choice="([\w-]+)"/g)].map(x => `${x[1]}:${x[2]}`);

await test('the piece has the shape the panel expects, and its row starts open', () => {
    for (const k of ['id', 'role', 'icon', 'help', 'line', 'details', 'hasDetails', 'bind', 'start']) assert.ok(piece[k] !== undefined, k);
    assert.equal(piece.id, 'options');
    assert.equal(c.extensionSettings.tack.open.options, true);
    for (const p of piece.help) assert.ok(!/[—–]/.test(p), 'no dashes');
});

await test('Text Completion with an Outrider manifest: the chips show, lit from the variables (the manager\'s answer may be junk)', async () => {
    // fakest's preset manager answers [] for any field: the live settings are read instead
    await selectPreset('Outrider Heavy');
    assert.ok(piece.shown());
    const line = piece.line();
    assert.equal(line.text, "Using the preset's defaults.");
    assert.equal(row.hidden, false);
    const html = piece.details();
    assert.equal((html.match(/role="radiogroup"/g) || []).length, 4);
    assert.deepEqual(lit(html), ['length:medium', 'view:story', 'thoughts:off', 'colors:off']);
    assert.match(html, /Tack colors lines without it/);
    assert.match(html, /title="Sets the response length to 300 tokens\."/);
    assert.ok(piece.hasDetails());
});

// from here on, the manager reads the selected preset's field the way SillyTavern's does, from the live settings of the
// API it is asked for (preset-manager.js getPresetManager, readPresetExtensionField)
c.getPresetManager = (api) => {
    const live = api === 'openai' ? c.chatCompletionSettings : c.textCompletionSettings;
    return {
        apiId: api,
        getSelectedPresetName: () => live.preset,
        readPresetExtensionField: ({ path }) => (path ? live.extensions?.[path] ?? null : live.extensions),
        getPresetList: () => ({ presets: PRESETS, preset_names: PRESETS.map(p => p.name) }),
        isKeyedApi: () => true,
    };
};

await test('a click sets the variables and the reply length, and lights the chip in place', async () => {
    await selectPreset('Outrider Heavy');
    slider.moves.length = 0;
    varCalls.length = 0;
    const short = $row.press('length', 'short');
    assert.deepEqual(varCalls, [['set', 'outrider_short', '1']], 'outrider_long was unset already: nothing to delete');
    assert.deepEqual(slider.moves, [300]);
    assert.ok(short.lit && short.attrs['aria-checked'] === 'true');
    const long = $row.press('length', 'long');
    assert.deepEqual(varCalls.slice(1), [['del', 'outrider_short'], ['set', 'outrider_long', '1']], 'in the manifest\'s order');
    assert.deepEqual(slider.moves, [300, 1024]);
    assert.ok(long.lit && !short.lit, 'only the current chip is lit');
    assert.equal(piece.line().text, 'Changed: Replies (Long).');
    assert.equal(piece.line().tone, 'ok');
    // Medium goes back to the preset's own length, from the manifest
    $row.press('length', 'medium');
    assert.deepEqual(g.store, {});
    assert.deepEqual(slider.moves, [300, 1024], 'Heavy\'s Long and Medium are both 1,024: the slider is already there');
    await selectPreset('Outrider');
    $row.press('length', 'long');
    $row.press('length', 'medium');
    assert.deepEqual(slider.moves.slice(2), [900, 600]);
    assert.ok(redraws > 0);
});

await test('the view and the other switches set every variable they name, and read back what /setglobalvar set', async () => {
    varCalls.length = 0;
    $row.press('view', 'third_past');
    assert.deepEqual(g.store, { outrider_pov: '1', outrider_third: '1', outrider_past: '1' });
    $row.press('view', 'you');
    assert.deepEqual(g.store, { outrider_pov: '1' });
    assert.deepEqual(varCalls.slice(3), [['del', 'outrider_third'], ['del', 'outrider_past']], 'outrider_pov stays as it was');
    // the player types /setglobalvar key=outrider_thoughts 1 (SillyTavern reads it back as the number 1)
    g.store.outrider_thoughts = '1';
    assert.ok(lit(piece.details()).includes('thoughts:on'));
    assert.equal(piece.line().text, 'Changed: View (You, present) and Thoughts (On).');
    $row.press('view', 'story');
    $row.press('thoughts', 'off');
    assert.deepEqual(g.store, {});
});

await test('variables set some other way light no chip and say "custom"', () => {
    g.store.outrider_short = '1';
    g.store.outrider_long = '1';
    assert.ok(!lit(piece.details()).some(x => x.startsWith('length:')));
    assert.equal(piece.line().text, 'Changed: Replies (custom).');
    $row.press('length', 'medium');
    assert.deepEqual(g.store, {});
});

await test('the keyboard picks a chip with Enter or Space, and nothing else', () => {
    $row.press('thoughts', 'on', 'keydown', 'Tab');
    assert.deepEqual(g.store, {});
    $row.press('thoughts', 'on', 'keydown', 'Enter');
    assert.deepEqual(g.store, { outrider_thoughts: '1' });
    $row.press('thoughts', 'off', 'keydown', ' ');
    assert.deepEqual(g.store, {});
});

await test('selecting the preset again keeps a picked length; the default keeps the preset\'s own', async () => {
    await selectPreset('Outrider');
    $row.press('length', 'long');
    slider.moves.length = 0;
    // SillyTavern sets the reply length to the preset's genamt, then says the preset changed
    await selectPreset('Outrider');
    assert.equal(slider.value, '900');
    assert.deepEqual(slider.moves, [900]);
    await selectPreset('Outrider Heavy');
    assert.deepEqual(slider.moves, [900], 'Heavy\'s Long is its own 1,024: nothing to move');
    $row.press('length', 'medium');
    slider.moves.length = 0;
    PRESETS[0].genamt = 750;      // the player saved their own length into the preset
    await selectPreset('Outrider');
    assert.deepEqual(slider.moves, [], 'Medium leaves the preset\'s own length alone');
    assert.equal(slider.value, '750');
    PRESETS[0].genamt = 600;
    // another API's preset is none of Tack's business
    await st.emit('PRESET_CHANGED', { apiId: 'openai', name: 'Outrider Heavy (Chat Completion)' });
    assert.deepEqual(slider.moves, []);
});

await test('nothing shows on Chat Completion, with a preset that has no manifest, or with Tack off; and nothing can be picked', async () => {
    await selectPreset('Outrider');
    const before = JSON.stringify(g.store);
    c.mainApi = 'openai';
    assert.ok(!piece.shown());
    assert.deepEqual(piece.line(), { text: '', tone: 'quiet' });
    assert.equal(row.hidden, true);
    assert.equal(piece.details(), '');
    assert.equal(piece.pick('length', 'long'), false);
    c.mainApi = 'textgenerationwebui';
    await selectPreset('Universal-Light');
    assert.ok(!piece.shown() && piece.line().text === '' && row.hidden);
    assert.equal(slider.value, '350', 'a non-Outrider preset\'s length is left alone');
    await selectPreset('Outrider');
    c.extensionSettings.tack.enabled = false;
    assert.ok(!piece.shown());
    assert.equal(piece.pick('thoughts', 'on'), false);
    c.extensionSettings.tack.enabled = true;
    assert.equal(JSON.stringify(g.store), before);
    // an older SillyTavern without the variables API: nothing to set them with
    const vars = c.variables;
    c.variables = undefined;
    assert.ok(!piece.shown());
    c.variables = vars;
    assert.ok(piece.shown());
    piece.line();
    assert.equal(row.hidden, false);
    assert.equal(piece.pick('length', 'nope'), false);
    assert.equal(piece.pick('nope', 'long'), false);
});

await test('switches the prompt would never read are not offered, and the line says why', async () => {
    await selectPreset('Outrider Heavy');
    const sp = c.powerUserSettings.sysprompt;
    // Heavy's sampler preset with the small system prompt: Tagged lines would do nothing
    sp.post_history = SMALL_AFTER;
    assert.deepEqual(lit(piece.details()), ['length:medium', 'view:story', 'thoughts:off']);
    assert.equal(piece.pick('colors', 'on'), false);
    // the System Prompt switch off: nothing after the chat is sent
    sp.enabled = false;
    assert.deepEqual(piece.line(), { text: "These do nothing while SillyTavern's System Prompt switch is off.", tone: 'warn' });
    assert.equal(row.hidden, false, 'the row stays, to say why');
    assert.equal(piece.details(), '');
    assert.ok(!piece.hasDetails());
    assert.equal(piece.pick('length', 'long'), false);
    sp.enabled = true;
    // the card's own post-history instructions replace the preset's
    c.characters[0].data = { post_history_instructions: 'Stay in character.' };
    assert.equal(piece.line().tone, 'warn');
    assert.match(piece.line().text, /card's own post-history instructions/);
    c.characters[0].data.post_history_instructions = '{{original}}\nStay in character.';
    assert.equal(piece.line().text, "Using the preset's defaults.", '{{original}} brings the preset\'s back');
    c.powerUserSettings.prefer_character_jailbreak = false;
    c.characters[0].data.post_history_instructions = 'Stay in character.';
    assert.equal(piece.line().text, "Using the preset's defaults.", 'Prefer Char. Instructions off: the preset\'s is sent');
    c.powerUserSettings.prefer_character_jailbreak = true;
    delete c.characters[0].data;
    // a system prompt of the player's own
    sp.post_history = 'Write the next reply.';
    assert.equal(piece.line().text, "Your system prompt doesn't read these switches, but Outrider's does.");
    sp.post_history = HEAVY_AFTER;
    assert.deepEqual(g.store, {});
});

await test('the Replies wait comes from the measured writing speed, and goes when the model changes', async () => {
    await selectPreset('Outrider');
    $row.press('length', 'long');
    assert.equal(piece.speed(), null);
    assert.doesNotMatch(piece.details(), /at your speed/, 'no measurement yet: no wait');
    st.route(/\/api\/extra\/perf/, () => ({ last_input_count: 2000, last_process: 1.2, last_eval: 10, last_token_count: 50 }));
    await st.newChat([['Hi.', 'Hello.']]);
    await st.textTurn({ user: 'I sit down.', reply: 'She pours the tea.' });
    await st.settle();
    assert.equal(piece.speed(), 5);
    const html = piece.details();
    assert.match(html, /<div class="tack-opt-wait tack-why">Writing a reply can take up to about 3 minutes at your speed\.<\/div>/);
    assert.match(html, /title="Sets the response length to 300 tokens\. Writing a reply can take up to about a minute at your speed\."/);
    // in place after a click, like the chips
    $row.press('length', 'short');
    assert.equal($row.wait.textContent, 'Writing a reply can take up to about a minute at your speed.');
    // another model writes at another speed
    c.onlineStatus = 'koboldcpp/Other-24B';
    await st.emit('ONLINE_STATUS_CHANGED', c.onlineStatus);
    assert.equal(piece.speed(), null);
    assert.doesNotMatch(piece.details(), /at your speed/);
    c.onlineStatus = 'koboldcpp/Mara-12B';
    $row.press('length', 'medium');
});

await test('the writing speed is measured with streaming on, where SillyTavern says the generation ended before the reply', async () => {
    await selectPreset('Outrider');
    c.onlineStatus = 'koboldcpp/Stream-12B';
    await st.emit('ONLINE_STATUS_CHANGED', c.onlineStatus);
    assert.equal(piece.speed(), null);
    st.route(/\/api\/extra\/perf/, () => ({ last_input_count: 2000, last_process: 1.2, last_eval: 4, last_token_count: 100 }));
    // script.js: finalizeIntermediaryMessage runs markUIGenStopped() (GENERATION_ENDED) before MESSAGE_RECEIVED
    await st.streamedTextTurn({ user: 'I wait.', reply: 'She waits too.' });
    await st.settle();
    assert.equal(piece.speed(), 25);
    // one measurement per reply: a message that is not a reply (/sendas), or the same reply again, measures nothing
    st.route(/\/api\/extra\/perf/, () => ({ last_eval: 1, last_token_count: 100 }));
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, 'command');
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, 'normal');
    await st.settle();
    assert.equal(piece.speed(), 25);
    // and a quiet generation (another extension's) is never taken for the reply
    await st.quietText();
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, 'normal');
    await st.settle();
    assert.equal(piece.speed(), 25);
    // nor a message another extension adds (an image, reported as 'extension') after a turn whose reply never came
    st.route(/\/api\/extra\/perf/, () => ({ last_eval: 1, last_token_count: 100 }));
    await st.emit('GENERATION_STARTED', 'normal', {}, false);
    await st.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
    await st.emit('GENERATION_STOPPED');
    c.chat.push(message('Mara', '[an image]'));
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, 'extension');
    await st.settle();
    assert.equal(piece.speed(), 25);
    c.onlineStatus = 'koboldcpp/Mara-12B';
    await st.emit('ONLINE_STATUS_CHANGED', c.onlineStatus);
});

await test('after /setglobalvar the row is drawn again: setting a variable saves settings, and Tack redraws on that', async () => {
    await selectPreset('Outrider');
    const before = redraws;
    g.store.outrider_long = '1';      // /setglobalvar key=outrider_long 1 (variables.js: no event of its own, then saveSettingsDebounced)
    await st.emit('SETTINGS_UPDATED');
    assert.ok(redraws > before);
    assert.equal(piece.line().text, 'Changed: Replies (Long).');
    delete g.store.outrider_long;
});

await test('Chat Completion: the row shows when the selected preset carries the switches, and a click sets only the variables', async () => {
    await selectPreset('Outrider');
    c.mainApi = 'openai';
    const cs = c.chatCompletionSettings;
    // the Outrider (Chat Completion) preset reads the same switches in its Post-History Instructions, below the chat
    cs.prompts = [{ identifier: 'main', content: 'You write a story.' }, { identifier: 'jailbreak', content: SMALL_AFTER }];
    const order = [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }, { identifier: 'jailbreak', enabled: true }];
    cs.prompt_order = [{ character_id: 100000, order: [] }, { character_id: 100001, order }];
    assert.ok(!piece.shown(), 'a Chat Completion preset without a manifest: no row');
    cs.extensions = { outrider: SMALL };
    const before = redraws;
    await st.emit('PRESET_CHANGED', { apiId: 'openai', name: 'Outrider (Chat Completion)' });
    assert.ok(redraws > before, 'selecting a Chat Completion preset draws the row again');
    assert.ok(piece.shown());
    assert.equal(piece.line().text, "Using the preset's defaults.");
    assert.equal(row.hidden, false);
    let html = piece.details();
    assert.deepEqual(lit(html), ['length:medium', 'view:story', 'thoughts:off']);
    assert.doesNotMatch(html, /response length|tack-opt-wait/, 'the response length is not Tack\'s to set here, so nothing says it is');
    slider.moves.length = 0;
    varCalls.length = 0;
    $row.press('length', 'long');
    assert.deepEqual(varCalls, [['set', 'outrider_long', '1']]);
    assert.deepEqual(slider.moves, [], 'no response length moved');
    assert.equal(piece.line().text, 'Changed: Replies (Long).');
    // a switch picked on Text Completion shows here too, since this preset reads it
    g.store.outrider_thoughts = '1';
    assert.equal(piece.line().text, 'Changed: Replies (Long) and Thoughts (On).');
    // the Post-History Instructions prompt switched off, or moved above the chat
    order[2].enabled = false;
    assert.deepEqual(piece.line(), { text: "These do nothing while the preset's Post-History Instructions prompt is off.", tone: 'warn' });
    assert.equal(piece.pick('length', 'medium'), false);
    order[2].enabled = true;
    order.splice(1, 2, order[2], order[1]);
    assert.match(piece.line().text, /above the chat/);
    order.splice(1, 2, order[2], order[1]);
    // the card's own post-history instructions replace it, unless the prompt forbids that
    c.characters[0].data = { post_history_instructions: 'Stay in character.' };
    assert.match(piece.line().text, /card's own post-history instructions replace the preset's/);
    cs.prompts[1].forbid_overrides = true;
    assert.equal(piece.line().text, 'Changed: Replies (Long) and Thoughts (On).');
    delete cs.prompts[1].forbid_overrides;
    delete c.characters[0].data;
    // the player's own Post-History Instructions
    cs.prompts[1].content = 'Write the next reply.';
    assert.equal(piece.line().text, "Your Post-History Instructions prompt doesn't read these switches, but Outrider's does.");
    cs.prompts[1].content = SMALL_AFTER;
    $row.press('length', 'medium');
    $row.press('thoughts', 'off');
    assert.deepEqual(g.store, {});
    assert.deepEqual(slider.moves, []);
    // a Chat Completion preset change never moves the Text Completion slider
    await st.emit('PRESET_CHANGED', { apiId: 'openai', name: 'Outrider (Chat Completion)' });
    assert.deepEqual(slider.moves, []);
    html = piece.details();
    assert.equal(lit(html).length, 3);
    cs.extensions = {};
    c.mainApi = 'textgenerationwebui';
});

await test('Chat Completion: the shipped Outrider preset shows the Story row, and the shipped Heavy one (no switches) does not', async () => {
    c.mainApi = 'openai';
    const cs = c.chatCompletionSettings;
    // what selecting a preset loads (openai.js: oai_settings.extensions = preset.extensions; the Prompt Manager its blocks)
    const select = async (name) => {
        const p = JSON.parse(await readFile(new URL(`../presets/${name}.json`, import.meta.url), 'utf8'));
        Object.assign(cs, { prompts: p.prompts, prompt_order: p.prompt_order, extensions: p.extensions || {} });
        await st.emit('PRESET_CHANGED', { apiId: 'openai', name });
    };
    await select('Outrider (Chat Completion)');
    assert.ok(piece.shown());
    assert.equal(piece.line().text, "Using the preset's defaults.");
    assert.equal(lit(piece.details()).length, 4, 'Replies, View, Thoughts, and Narration');
    await select('Outrider Heavy (Chat Completion)');
    assert.ok(!piece.shown(), 'Heavy has toggles in the Prompt Manager, not switches');
    delete cs.prompts; delete cs.prompt_order;
    cs.extensions = {};
    c.mainApi = 'textgenerationwebui';
});

await test('in a group, characters whose own post-history instructions replace the preset\'s are told apart', async () => {
    await selectPreset('Outrider Heavy');
    c.characters.push({ name: 'Ruth', avatar: 'ruth.png', description: '' });
    c.groups = [{ id: 'g1', members: ['mara.png', 'ruth.png'], disabled_members: [] }];
    c.groupId = 'g1';
    assert.equal(piece.line().text, "Using the preset's defaults.", 'no card has its own: the preset\'s is sent');
    c.characters[1].data = { post_history_instructions: 'Ruth never lies.' };
    assert.deepEqual(piece.line(), { text: `Using the preset's defaults. ${someCardsLine()}`, tone: 'warn' });
    assert.ok(piece.hasDetails(), 'the others still get the switches');
    // the others get a system prompt of the player's own, which reads no switches: that is why, not every card replacing it
    const sp = c.powerUserSettings.sysprompt;
    const own = sp.post_history;
    sp.post_history = 'Write the next reply.';
    assert.deepEqual(piece.line(), { text: "Your system prompt doesn't read these switches, but Outrider's does.", tone: 'warn' });
    sp.post_history = own;
    c.characters[1].data.post_history_instructions = '{{original}}\nRuth never lies.';
    assert.equal(piece.line().text, "Using the preset's defaults.", '{{original}} brings the preset\'s back');
    c.characters[0].data = { post_history_instructions: 'Mara never lies.' };
    c.characters[1].data.post_history_instructions = 'Ruth never lies.';
    assert.deepEqual(piece.line(), { text: "Each character in this group has their own post-history instructions, which replace the preset's, so these do nothing here.", tone: 'warn' });
    assert.equal(piece.pick('thoughts', 'on'), false);
    c.powerUserSettings.prefer_character_jailbreak = false;
    assert.equal(piece.line().text, "Using the preset's defaults.", 'Prefer Char. Instructions off: the preset\'s is sent');
    c.powerUserSettings.prefer_character_jailbreak = true;
    c.groupId = null;
    c.groups = [];
    c.characters.pop();
    delete c.characters[0].data;
    assert.deepEqual(g.store, {});
});

await test('switches never touch the prompt: no request but the speed counters, no extension prompt, no variable set by a turn', async () => {
    const from = st.requests.length;
    const prompts = JSON.stringify(c.extensionPrompts);
    varCalls.length = 0;
    await selectPreset('Outrider Heavy');
    piece.line();
    piece.details();
    $row.press('thoughts', 'on');
    $row.press('thoughts', 'off');
    assert.equal(st.since(from).length, 0, 'clicking and drawing ask nothing of anyone');
    assert.equal(varCalls.length, 2);
    varCalls.length = 0;
    await st.textTurn({ user: 'Another line.', reply: 'Another answer.' });
    await st.textTurn({ type: 'swipe', reply: 'A different answer.' });
    await st.settle();
    assert.deepEqual(varCalls, [], 'a turn never sets a variable');
    const mine = st.since(from).filter(r => r.by === 'tack');
    assert.ok(mine.every(r => /\/api\/extra\/perf$/.test(r.url)), mine.map(r => r.url).join(', '));
    assert.equal(JSON.stringify(c.extensionPrompts), prompts);
});

await sleep(10);
console.log(`\n${n} tests passed`);
process.exit(0);
