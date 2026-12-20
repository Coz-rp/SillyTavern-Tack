// Golshi's pure logic: what makes a swipe come out different from the tries before it, and which worn-out phrases to
// keep out of the next reply. No SillyTavern and no DOM, so Node can test it. Golshi never calls the model.
//
// On a swipe or a regenerate, three things change for that one request: the openings of the earlier tries are banned,
// a short note at the end of the prompt names a different direction, and the samplers loosen a little.
// On every reply, where the backend takes phrase bans, phrases the AI keeps reusing are banned for a few replies.
// Bans travel with the request, not in the prompt, so they never change what the backend has cached.

/** The reply's text without the markup it opens with. */
const strip = (text) => String(text || '').replace(/^[\s*_"'“‘>~-]+/, '');

/** The first few words of a reply, as the player would recognize them. */
export function opening(text, words = 6) {
    const flat = strip(text).replace(/\s+/g, ' ').trim();
    return flat.split(' ').slice(0, words).join(' ').replace(/[*_"“”]+/g, '');
}

/** Does the reply open on speech? */
export const opensOnSpeech = (text) => /^[\s*_]*["“]/.test(String(text || ''));

/**
 * The words to ban so a new try cannot open the same way. Three or four plain words, never a lone name or a
 * one-word start, because the backend steps back to the first word of a banned phrase and needs somewhere else to go.
 */
export function banPhrase(text) {
    const flat = strip(text).replace(/\s+/g, ' ').trim();
    // kept exactly as written, so the ban matches what the model would write again
    const words = flat.split(' ').slice(0, 4);
    // stop at the end of a sentence: the ban should not reach into the next one
    const cut = words.findIndex(w => /[.!?][*_"”]*$/.test(w));
    const picked = (cut >= 0 ? words.slice(0, cut + 1) : words).filter(Boolean);
    if (picked.length < 3) return '';
    const phrase = picked.join(' ').replace(/[.!?,;:*_"”]+$/, '');
    return phrase.length >= 10 ? phrase : '';
}

export function bansFor(tries) {
    const seen = new Set();
    const out = [];
    for (const t of tries) {
        const p = banPhrase(t);
        if (p && !seen.has(p.toLowerCase())) { seen.add(p.toLowerCase()); out.push(p); }
    }
    return out.slice(-6);
}

/** The directions a new try can be pushed in. All of them use only the people already in the scene.
 * `when(tries, facts)` says whether a direction fits; facts are { others, ranLong } (see othersHere and ranLong). */
export const DIRECTIONS = [
    { id: 'other_person', text: 'Let another person already in the scene, not {{user}}, act or speak first this time.', when: (_tries, facts = {}) => (facts.others ?? 0) >= 2 },
    { id: 'other_read', text: '{{char}} takes what {{user}} just said or did a different way than in the earlier tries: more seriously, more lightly, or catching a different part of it.' },
    { id: 'shorter', text: 'Make this reply shorter than the earlier tries, and let a pause or one small action carry it.', when: (_tries, facts = {}) => !!facts.ranLong },
    { id: 'mid_action', text: 'Open in the middle of something {{char}} is doing.' },
    { id: 'other_want', text: '{{char}} wants something different from this moment than in the earlier tries. Let that drive the reply.' },
    { id: 'speech_first', text: 'Open on spoken words.', when: (tries) => !tries.some(opensOnSpeech) },
    { id: 'action_first', text: 'Open on something someone does.', when: (tries) => tries.every(opensOnSpeech) },
];

/**
 * How many people besides the player are in the scene: the scene sheet's "here" when it has one, otherwise the
 * characters in the chat (a group's members, or the one card). Names are compared without case.
 */
export function othersHere({ here = [], user = '', members = [] } = {}) {
    const me = String(user || '').trim().toLowerCase();
    const names = (here?.length ? here : members).map(n => String(n || '').trim().toLowerCase()).filter(n => n && n !== me);
    return new Set(names).size;
}

/**
 * Did the earlier tries run long? Their average length is more than a tenth above the median of the chat's recent
 * replies (`earlier`, this turn's tries left out). With fewer than three replies to compare, there is no telling: no.
 */
export function ranLong(tries, earlier) {
    const sizes = (earlier || []).map(t => String(t || '').trim().length).filter(n => n > 0).sort((a, b) => a - b);
    const mine = (tries || []).map(t => String(t || '').trim().length).filter(n => n > 0);
    if (sizes.length < 3 || !mine.length) return false;
    const mid = sizes.length % 2 ? sizes[(sizes.length - 1) / 2] : (sizes[sizes.length / 2 - 1] + sizes[sizes.length / 2]) / 2;
    return mine.reduce((a, b) => a + b, 0) / mine.length > mid * 1.1;
}

/**
 * Pick a direction that fits the facts and has not been used for this reply yet: a shuffle bag, like Tetris's pieces,
 * so plain chance can never hand the same direction twice in a row. `used` holds ids; `rand` returns 0..1. When the
 * bag is empty it refills, without the last one given.
 */
export function pickDirection(tries, used = [], rand = Math.random, facts = {}) {
    const fits = DIRECTIONS.filter(d => !d.when || d.when(tries, facts));
    let pool = fits.filter(d => !used.includes(d.id));
    if (!pool.length) pool = fits.filter(d => d.id !== used.at(-1));
    if (!pool.length) pool = fits;
    return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}

/** The next direction for a reply, and the bag after it: once every fitting direction was given, the bag starts over. */
export function nextDirection(tries, used = [], rand = Math.random, facts = {}) {
    const fits = DIRECTIONS.filter(d => !d.when || d.when(tries, facts));
    const bag = fits.some(d => !used.includes(d.id)) ? used : used.slice(-1);
    const direction = pickDirection(tries, bag, rand, facts);
    return { direction, used: bag.concat(direction.id) };
}

export function buildNote({ tries, direction }) {
    const openings = [...new Set(tries.map(t => opening(t)).filter(Boolean))].slice(-4);
    const began = openings.length ? ` The earlier ${openings.length === 1 ? 'try began' : 'tries began'}: ${openings.map(o => `"${o}…"`).join('; ')}.` : '';
    return `[{{user}} asked for a different take on this reply.${began} Write one that goes somewhere new. ${direction.text} Keep to the people already in the scene.]`;
}

/**
 * Loosen the samplers for one request. Returns the changes to make, as { key: value }, and a plain summary.
 * n is how many tries came before. The steps are small on purpose: a hot temperature hurts small models' fluency.
 * cap: the highest temperature to go to (Claude takes no more than 1). xtc: false where the connection has no XTC.
 */
export function nudge(data, n, { temp = true, xtc = true, cap = 1.25 } = {}) {
    const changes = {};
    const said = [];
    const t = Number(data.temperature);
    if (temp && isFinite(t) && t > 0 && !data.dynamic_temperature) {
        const up = Math.min(0.2, 0.1 * Math.max(1, n));
        const next = Math.min(Math.max(t, cap), Math.round((t + up) * 100) / 100);
        if (next > t) { changes.temperature = next; said.push(`temperature ${t} to ${next}`); }
    }
    if (xtc && !(Number(data.xtc_probability) > 0)) {
        changes.xtc_probability = 0.5;
        changes.xtc_threshold = 0.1;
        said.push('XTC on');
    }
    return { changes, said };
}

// ---------- phrases the AI keeps reusing ----------
// The backend steps back and picks other words when a banned phrase comes out, so these bans cost nothing in the
// prompt. They are worked out again from the chat before every reply, so they end by themselves:
//   repeats  a phrase of 4 to 6 words that 3 of the last 6 replies used: banned while that stays true, which is about
//            the next 4 replies after its last use
//   echoes   6 or more words the AI copied from the player's message just before: banned for the next 3 replies
// Never banned: a phrase holding a name (known, or one the text writes like a name), one of only common words, or a
// repeat the player wrote too (then it is the story's wording, like "the brass key", not the AI's habit).

// Words that say nothing on their own. A phrase needs two words that are not here to be banned.
const COMMON = new Set(`a an the and or but nor so yet for of to in on at by with from into onto upon out up down off over under
about above below across after against along among around as before behind beside between beyond during except inside near past since
through till toward towards until via within without i me my mine myself you your yours yourself he him his himself she her hers herself
it its itself we us our ours ourselves they them their theirs themselves this that these those who whom whose which what where when why
how is am are was were be been being have has had having do does did doing will would shall should can could may might must not no just
then than there here now very too also only even still really quite rather all any both each every few more most other some such own
same again once ever never always if else while because though although whether like one ones get gets got go goes went gone say says
said tell tells told let lets make makes made back way thing things something anything nothing everything someone anyone everyone don't
can't won't isn't aren't wasn't weren't didn't doesn't couldn't wouldn't shouldn't i'm i'll i'd i've you're you'll you'd you've he's
she's it's we're they're that's there's what's let's he'd she'd they'd we'd he'll she'll they'll we'll`.split(/\s+/).filter(Boolean));

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
// a word after one of these, or at the start, opens a sentence, a line, a spoken line, or an action
const OPENER = /[.!?…"“”*_\n(\[—:]/;

/**
 * The runs of words in a text that single spaces join: any other mark (a comma, a quote, a full stop, a line break)
 * ends a run, so a phrase taken from a run is written exactly that way in the text.
 */
export function wordRuns(text) {
    const t = String(text || '');
    const runs = [];
    let run = [];
    let end = -1;
    for (const m of t.matchAll(WORD)) {
        if (run.length && t.slice(end, m.index) !== ' ') { runs.push(run); run = []; }
        let k = m.index - 1;
        while (k >= 0 && (t[k] === ' ' || t[k] === '\t')) k--;
        const word = m[0];
        run.push({ word, key: word.toLowerCase().replace(/’/g, "'"), start: m.index, end: m.index + word.length, opens: k < 0 || OPENER.test(t[k]) });
        end = m.index + word.length;
    }
    if (run.length) runs.push(run);
    return runs;
}

/** The words of the names given, lowercased, without the ones that are common words ("The" in "The Doctor"). */
export function nameWords(names = []) {
    const out = new Set();
    for (const n of names) for (const m of String(n || '').matchAll(WORD)) {
        const k = m[0].toLowerCase().replace(/’/g, "'").replace(/'s$/, '');
        if (k.length >= 2 && !COMMON.has(k)) out.add(k);
    }
    return out;
}

const isI = (word) => /^I(['’][\p{L}]+)?$/u.test(word);

/** Is this a word that says something: not a common word, not a number, three letters or more? */
function telling(w) {
    const bare = w.key.replace(/'s$/, '');
    return !COMMON.has(w.key) && bare.replace(/['-]/g, '').length >= 3 && !/^\d+$/.test(bare);
}

/** Can these words be banned? No name, nothing written like a name, and at least two words that say something. */
export function usable(words, names = new Set()) {
    let content = 0;
    for (let j = 0; j < words.length; j++) {
        const w = words[j];
        const bare = w.key.replace(/'s$/, '');
        if (names.has(bare) || names.has(w.key)) return false;
        // a capital that does not open a sentence is most likely a name the story uses
        if (/^\p{Lu}/u.test(w.word) && !(j === 0 && w.opens) && !isI(w.word)) return false;
        if (telling(w)) content++;
    }
    return content >= 2;
}

/** Did the player write this phrase, or its heart: three of its words in a row, two of them telling? */
function playerWrote(words, theirs) {
    if (theirs.includes(` ${keyOf(words)} `)) return true;
    for (let i = 0; i + 3 <= words.length; i++) {
        const part = words.slice(i, i + 3);
        if (part.filter(telling).length >= 2 && theirs.includes(` ${keyOf(part)} `)) return true;
    }
    return false;
}

const keyOf = (words) => words.map(w => w.key).join(' ');
function fourWordParts(key) {
    const w = key.split(' ');
    const out = new Set();
    for (let i = 0; i + 4 <= w.length; i++) out.add(w.slice(i, i + 4).join(' '));
    return out;
}
const overlaps = (a, b) => { const mine = fourWordParts(a); for (const p of fourWordParts(b)) if (mine.has(p)) return true; return false; };

/** The words of some texts in a row, to look a phrase up in: " the old brass key ". */
const flatWords = (texts) => ` ${(texts || []).map(t => wordRuns(t).map(r => r.map(w => w.key).join(' ')).join(' ')).join(' ')} `;

/** Does a phrase start and end on telling words? "voice barely above a whisper", not "her voice barely above a". */
const firmEdges = (words) => telling(words[0]) && telling(words[words.length - 1]);

/**
 * Phrases of 4 to 6 words that at least `min` of the last `window` replies used, written as the newest of them wrote
 * them. A phrase starts and ends on telling words, so "her voice barely above a whisper" is banned as "voice barely
 * above a whisper" and catches "his" too. The most used come first, then the longest, which is the most exact. A
 * phrase that shares four words in a row with one already picked is left out, so one stock phrase takes one place on
 * the list. `player` holds the player's recent messages: a phrase they wrote too is the story's wording, not a habit.
 */
export function repeatedPhrases(replies, { names = [], player = [], min = 3, window = 6, max = 12 } = {}) {
    const known = names instanceof Set ? names : nameWords(names);
    const theirs = flatWords(player);
    const seen = new Map();
    (replies || []).slice(-window).forEach((raw, r) => {
        const text = String(raw || '');
        const mine = new Set();
        for (const run of wordRuns(text)) for (let n = 6; n >= 4; n--) for (let i = 0; i + n <= run.length; i++) {
            const words = run.slice(i, i + n);
            if (!firmEdges(words)) continue;
            const key = keyOf(words);
            if (mine.has(key)) continue;
            mine.add(key);
            const e = seen.get(key) || { key, n, count: 0 };
            e.count++;
            Object.assign(e, { words, reply: r, at: words[0].start, phrase: text.slice(words[0].start, words[n - 1].end) });
            seen.set(key, e);
        }
    });
    const found = [...seen.values()].filter(e => e.count >= min && usable(e.words, known) && !playerWrote(e.words, theirs))
        .sort((a, b) => b.count - a.count || b.n - a.n || b.reply - a.reply || a.at - b.at);
    const picked = [];
    for (const e of found) {
        if (picked.length >= max) break;
        if (!picked.some(p => overlaps(p.key, e.key))) picked.push(e);
    }
    return picked.map(e => e.phrase);
}

/**
 * Stretches of `min` or more words from the player's message that the reply after it copied word for word. For each
 * copy, `min` words of it as the reply wrote them, the first usable ones that start and end on telling words if there
 * are any: the copy cannot come out again without them.
 */
export function echoedRuns(said, reply, { names = [], min = 6 } = {}) {
    const known = names instanceof Set ? names : nameWords(names);
    const theirs = new Set();
    for (const run of wordRuns(said)) for (let i = 0; i + min <= run.length; i++) theirs.add(keyOf(run.slice(i, i + min)));
    if (!theirs.size) return [];
    const text = String(reply || '');
    const out = [];
    for (const run of wordRuns(text)) {
        let i = 0;
        while (i + min <= run.length) {
            if (!theirs.has(keyOf(run.slice(i, i + min)))) { i++; continue; }
            let j = i;
            while (j + 1 + min <= run.length && theirs.has(keyOf(run.slice(j + 1, j + 1 + min)))) j++;
            const windows = [];
            for (let k = i; k <= j; k++) windows.push(run.slice(k, k + min));
            const words = windows.find(w => usable(w, known) && firmEdges(w)) || windows.find(w => usable(w, known));
            if (words) out.push(text.slice(words[0].start, words[min - 1].end));
            i = j + min;
        }
    }
    return [...new Set(out)];
}

/**
 * The phrases to ban on the next reply.
 *   replies  the AI's replies before this one, oldest first (the last 6 are read)
 *   pairs    [{ said, reply }]: the player's message and the AI reply that answered it, oldest first (the last 3 are read)
 *   player   the player's recent messages: wording they use is never banned as a repeat
 *   names    every name Tack knows: the card's, the player's, a group's members, and the scene's people
 * Copies of the player's words come first, then repeats. At most `max`, with no phrase that holds another.
 */
export function adaptiveBans({ replies = [], pairs = [], player = [], names = [], max = 12, echoTurns = 3 } = {}) {
    const known = nameWords(names);
    const echoes = (pairs || []).slice(-echoTurns).flatMap(p => echoedRuns(p?.said, p?.reply, { names: known }));
    const repeats = repeatedPhrases(replies, { names: known, player, max });
    const out = [];
    const lower = [];
    for (const p of [...echoes, ...repeats]) {
        const k = p.toLowerCase();
        if (lower.some(x => k.includes(x) || x.includes(k))) continue;
        out.push(p);
        lower.push(k);
        if (out.length >= max) break;
    }
    return out;
}

/**
 * The ban list a request goes out with: the list it already had (the preset's) exactly as it was, then Tack's phrases,
 * leaving out any the list already holds (compared without case) or already covers: a phrase that holds a banned one
 * can never come out anyway. Tack's phrases go last, after the player's own.
 */
export function mergeBans(own = [], ...more) {
    const out = [...(Array.isArray(own) ? own : [])];
    const lower = out.map(s => String(s ?? '').toLowerCase()).filter(Boolean);
    for (const p of more.flat()) {
        const s = String(p ?? '').trim();
        const k = s.toLowerCase();
        if (!s || lower.some(x => k.includes(x))) continue;
        out.push(s);
        lower.push(k);
    }
    return out;
}
