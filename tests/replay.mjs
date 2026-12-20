// Replays: real model output from a recorded run, put back through the code. Same input, same result, every time,
// with no GPU and no API. A change that would let junk back in, or change how often Scene asks, shows up here.
// node tests/replay.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { castCheck, pruneSheet, decideUpdate, emptySheet } from '../core/symboli.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const run = JSON.parse(fs.readFileSync(new URL('./fixtures/run31-mara.json', import.meta.url), 'utf8'));
const story = run.messages.map(m => m.mes).join('\n');

test('every junk name the 31B saved is refused, and the real people are kept', () => {
    const ok = castCheck(run.cast, story);
    assert.ok(run.junk.length >= 3);
    for (const j of run.junk) assert.ok(!ok(j), j);
    for (const p of run.cast) assert.ok(ok(p), p);
    const junky = { ...emptySheet(), here: run.cast, people: Object.fromEntries([...run.junk, ...run.cast].map(k => [k, { doing: 'x' }])) };
    assert.deepEqual(Object.keys(pruneSheet(junky, ok).people).sort(), [...run.cast].sort());
});

/**
 * Walk the chat the way the extension does: after each reply (not the greeting), make the same decideUpdate call that
 * pieces/symboli.js makes, and when it asks, a sheet is saved with that reply. The fixture has no sheets of the run's
 * own, so the saved sheets name no one; in the extension the people on the last sheet also count as known, which can
 * only make "someone new" rarer.
 */
function replay(messages, cast) {
    const sheets = new Array(messages.length).fill(null);
    const why = {};
    const names = new Set();
    let asked = 0, replies = 0, run = 0, longest = 0;
    for (let i = 1; i < messages.length; i++) {
        if (messages[i].is_user || messages[i].is_system) continue;
        replies++;
        const d = decideUpdate({ messages, index: i, sheets, cast });
        why[d.why] = (why[d.why] || 0) + 1;
        for (const x of d.names) names.add(x);
        if (d.update) { asked++; sheets[i] = emptySheet(); run = 0; } else longest = Math.max(longest, ++run);
    }
    return { asked, replies, why, names: [...names], longest };
}

test('how often Scene asks on this chat, through the call the extension makes: 20 of 33 replies', () => {
    const r = replay(run.messages, run.cast);
    assert.equal(r.replies, 33);
    assert.equal(r.asked, 20);
    assert.ok(r.longest <= 2, 'never more than two replies in a row without a check');
    // 0.4.0 took "I'm", "Mara's", "Thursday", and every first mention of a brand for someone new, and asked 29 times
    assert.deepEqual(r.names, []);
    assert.equal(r.why['someone new'] || 0, 0);
});

console.log(`\n${n} tests passed`);
