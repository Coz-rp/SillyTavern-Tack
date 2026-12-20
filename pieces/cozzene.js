// Cozzene in the drawer: her picture follows what Tack is doing (core/cozzene.js picks it). The other parts tell her
// how things went with react(); the turn tracker and the call queue say when something is running. Hidden with one
// link under the parts, and remembered.
import { MOODS, REACTIONS, LOOKS, pickMood } from '../core/cozzene.js';
import { active, save, settings } from '../lib/util.js';
import { turn } from '../lib/turn.js';
import { queue } from '../lib/queue.js';

const state = { reaction: null, shown: null, timer: null };
const src = (mood) => new URL(`../img/cozzene/${mood}.webp`, import.meta.url).href;

export const shown = () => settings().cozzene !== false;

/** Her line split where she pauses: after ! ? or . (not inside a trailing …). */
export const beats = (say) => String(say).split(/(?<=[!?.])\s+/).filter(Boolean);

/**
 * Another part says how something went: 'happy', 'worried', or 'fresh', and what she says about it (short: it goes in
 * her bubble). It shows once the work around it is done.
 */
export function react(mood, say = null) {
    if (!REACTIONS.has(mood)) return;
    state.reaction = { mood, say, at: null };
    render();
}

/** Her mood right now, for render() and for tests. */
export function mood(now = Date.now()) {
    const working = queue.busy;
    // a reaction's clock starts when she stops running, so a long reply doesn't use it up
    if (state.reaction && state.reaction.at == null && !working) state.reaction.at = now;
    return pickMood({ on: active(), working, reaction: state.reaction, now });
}

export function render() {
    const img = typeof document !== 'undefined' ? document.querySelector('#tack .tack-cozzene') : null;
    const box = img?.closest('.tack-hello');
    if (!img) return;
    box?.classList.toggle('no-cozzene', !shown() || img.classList.contains('is-missing'));
    const link = document.querySelector('#tack [data-act="cozzene"]');
    if (link) link.textContent = shown() ? 'Hide Cozzene' : 'Show Cozzene';
    const { mood: m, say, until } = mood();
    if (state.shown !== m) {
        state.shown = m;
        img.src = src(m);
        img.alt = LOOKS[m];
        img.dataset.mood = m;
    }
    if (box) box.dataset.mood = m;
    const says = box?.querySelector('.tack-says');
    if (says && says.dataset.say !== say) {
        says.dataset.say = say;
        // a space between the beats, so read as text (and by screen readers) it is still one sentence after another
        const parts = beats(say).flatMap((b, i) => { const s = document.createElement('span'); s.className = 'tack-beat'; s.textContent = b; return i ? [document.createTextNode(' '), s] : [s]; });
        says.replaceChildren(...parts);
        const bubble = says.closest('.tack-bubble');
        bubble.classList.remove('is-new');
        void bubble.offsetWidth;                       // restart the pop
        bubble.classList.add('is-new');
        fit();
    }
    // look again when a reaction runs out, and now and then while she runs: a job can end without any part redrawing
    clearTimeout(state.timer);
    const wait = until ? until - Date.now() + 50 : m === 'run' ? 1500 : null;
    if (wait != null) state.timer = setTimeout(render, Math.max(50, wait));
}

/**
 * One line when the whole line fits beside her; otherwise one beat per line ("Fast lap!" / "Nothing reread."). CSS
 * can't shrink a bubble around text that wrapped, so a bubble left to wrap on its own keeps an empty strip on the right.
 */
function fit() {
    const bubble = typeof document !== 'undefined' ? document.querySelector('#tack .tack-bubble') : null;
    const says = bubble?.querySelector('.tack-says');
    if (!says) return;
    bubble.classList.remove('is-stacked');
    // an inline element has one box per line it runs over
    if (says.getClientRects().length > 1 && beats(says.dataset.say || '').length > 1) bubble.classList.add('is-stacked');
}

export function toggle() {
    settings().cozzene = !shown();
    save();
    render();
}

/** The pictures load once, so changing mood never waits on the network. */
function preload() {
    if (typeof Image === 'undefined') return;
    for (const m of MOODS) { const i = new Image(); i.src = src(m); }
}

export function start() {
    preload();
    // the drawer changes width with the window, and the font arrives after the first draw
    const box = typeof document !== 'undefined' ? document.querySelector('#tack .tack-hello') : null;
    if (box && typeof ResizeObserver !== 'undefined') new ResizeObserver(() => fit()).observe(box);
    if (typeof document !== 'undefined') document.fonts?.ready?.then(() => fit());
    turn.onChange(() => render());
    render();
}
