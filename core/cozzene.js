// Cozzene, the Outrider mascot, sits in Tack's drawer and shows what Tack is doing. No SillyTavern in here: this
// picks her picture from what the glue (pieces/cozzene.js) tells it.
//
//   sleep    Tack is off, or resting on a connection it doesn't work with
//   run      a reply is being written, or one of Tack's own notes is being written
//   happy    the last reply was the fast case, Set up finished, or Catch up finished
//   worried  something made the model reread more than it had to, or a Catch up or Fresh start stopped short
//   fresh    a Fresh start just finished
//   idle     nothing going on
// A reaction (happy, worried, fresh) waits for the work to end, then shows for REACT_MS.

export const MOODS = ['idle', 'sleep', 'run', 'happy', 'worried', 'fresh'];
export const REACTIONS = new Set(['happy', 'worried', 'fresh']);
export const REACT_MS = 25000;

/** What she says when a reaction brings no words of its own. Short and to the point, the way a racer talks. */
export const SAYS = {
    idle: 'Ready at the gate!',
    sleep: 'Zzz…',
    run: 'Full speed!',
    happy: 'Nice run!',
    worried: 'Hold up! Have a look.',
    fresh: 'Fresh start! Clean track!',
};
/** Her picture's description, for screen readers. */
export const LOOKS = {
    idle: 'Cozzene, standing by',
    sleep: 'Cozzene, asleep',
    run: 'Cozzene, running',
    happy: 'Cozzene, giving a thumbs-up',
    worried: 'Cozzene, looking worried',
    fresh: 'Cozzene, stretching',
};

/**
 * Her mood now. `reaction` is { mood, say, at }, where `at` is when it started to show (null while work still runs).
 * Returns { mood, say, until }: until is when a reaction runs out, so the glue knows when to look again (null otherwise).
 */
export function pickMood({ on = true, working = false, reaction = null, now = 0 } = {}) {
    if (!on) return { mood: 'sleep', say: SAYS.sleep, until: null };
    if (working) return { mood: 'run', say: SAYS.run, until: null };
    if (reaction && REACTIONS.has(reaction.mood) && reaction.at != null && now - reaction.at < REACT_MS) {
        return { mood: reaction.mood, say: reaction.say || SAYS[reaction.mood], until: reaction.at + REACT_MS };
    }
    return { mood: 'idle', say: SAYS.idle, until: null };
}
