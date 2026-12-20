// Cozzene's mood (core/cozzene.js). node tests/cozzene.mjs
import assert from 'node:assert/strict';
import { pickMood, REACT_MS, MOODS, SAYS, LOOKS } from '../core/cozzene.js';

let n = 0;
const t = (name, fn) => { fn(); n++; };

t('off means asleep, whatever else is going on', () => {
    assert.equal(pickMood({ on: false, working: true, reaction: { mood: 'happy', at: 0 }, now: 1 }).mood, 'sleep');
});
t('she runs while anything is being written, and a reaction waits for that to end', () => {
    assert.equal(pickMood({ working: true, reaction: { mood: 'worried', at: null }, now: 5 }).mood, 'run');
    assert.equal(pickMood({ reaction: { mood: 'worried', at: null }, now: 5 }).mood, 'idle');
});
t('a reaction shows for REACT_MS from when it started showing, then she goes back to idle', () => {
    const r = { mood: 'fresh', at: 1000 };
    assert.deepEqual(pickMood({ reaction: r, now: 1000 }), { mood: 'fresh', say: SAYS.fresh, until: 1000 + REACT_MS });
    assert.equal(pickMood({ reaction: { ...r, say: 'Fresh!' }, now: 1000 }).say, 'Fresh!');
    assert.equal(pickMood({ reaction: r, now: 1000 + REACT_MS - 1 }).mood, 'fresh');
    assert.equal(pickMood({ reaction: r, now: 1000 + REACT_MS }).mood, 'idle');
});
t('only the three reactions count, and every mood has words', () => {
    assert.equal(pickMood({ reaction: { mood: 'sleep', at: 0 }, now: 1 }).mood, 'idle');
    for (const m of MOODS) assert.ok(SAYS[m] && LOOKS[m]);
});
console.log(`cozzene: ${n} tests passed`);
