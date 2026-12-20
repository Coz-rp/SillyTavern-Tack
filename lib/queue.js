// Tack's call queue. Pieces that ask the model for something between turns line up here, so they never call it
// at the same time, never during a reply, and never while another extension's request is out (lib/turn.js says when).
//
// A job is { name, run(signal), onDrop(why), first }. `run` gets an AbortSignal that fires the moment the job is dropped.
// A job marked first goes ahead of the others waiting: a chapter that is due must not lose its turn to the scene
// update every reply, or a player who answers quickly never gets one saved. Jobs added in the same moment (one reply's
// listeners) are sorted before any of them starts.
// The player always goes first: when a turn begins, a running job is stopped and waiting jobs are dropped, and each
// dropped job's onDrop(why) tells its piece to fold the work into its next call. `why` says what happened:
//   'player'    a turn began: the player sent a message, swiped, regenerated, continued, or impersonated, or a group
//               member's turn came up (so the panel never says which: core/mcqueen.js pausedLine)
//   'chat'      the chat changed (another chat or character was opened, or this one was closed)
//   'stopped'   the player pressed Stop, or ran /stop
//   'off'       Tack was switched off
//   'replaced'  a newer job with the same name took this one's place before it started
// A slash command that ends the generation before it begins drops nothing: no turn began.
import { turn, startTurn } from './turn.js';

const waiting = [];
let running = null;        // { job, controller, why }: why is set when it was dropped
let started = false;
let timer = null;
let kick = null;

function drop(job, why) {
    try { job.onDrop?.(why); } catch (e) { console.warn(`[Tack] ${job.name} did not drop cleanly`, e); }
}

async function pump() {
    if (running || turn.busy() || !waiting.length) return;
    const job = waiting.shift();
    const mine = running = { job, controller: new AbortController(), why: null };
    try {
        await job.run(mine.controller.signal);
    } catch (e) {
        if (!mine.why) console.warn(`[Tack] ${job.name} failed`, e);
    } finally {
        if (mine.why) drop(job, mine.why);
        running = null;
        pump();
    }
}

/** Tries again a moment after SillyTavern settles, so a job never starts in the gap between two of its steps. */
function soon() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; pump(); }, 50);
}

export const queue = {
    get busy() { return !!running || turn.busy() || waiting.length > 0; },
    /** The names of the jobs waiting and running, for the panel and for tests. */
    get jobs() { return { running: running?.job.name ?? null, waiting: waiting.map(j => j.name) }; },
    add(job) {
        // one waiting job per name: a newer request replaces an older one that never started
        const at = waiting.findIndex(j => j.name === job.name);
        if (at >= 0) drop(waiting.splice(at, 1)[0], 'replaced');
        const behind = job.first ? waiting.findIndex(j => !j.first) : -1;
        if (behind >= 0) waiting.splice(behind, 0, job);
        else waiting.push(job);
        if (!kick) kick = setTimeout(() => { kick = null; pump(); }, 0);
    },
    dropAll(why = 'player') {
        for (const j of waiting.splice(0)) drop(j, why);
        if (running && !running.why) { running.why = why; running.controller.abort(); }
    },
};

export function startQueue() {
    if (started) return;
    started = true;
    startTurn();
    turn.onChange((event) => {
        if (event === 'turn') queue.dropAll('player');
        else if (event === 'stopped') queue.dropAll('stopped');
        else if (event === 'chat') queue.dropAll('chat');
        if (!turn.busy()) soon();
    });
}
