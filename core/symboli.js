// Symboli's pure logic: the scene sheet, the update request, reading the model's answer, and what goes in the prompt.
// No SillyTavern and no DOM, so Node can test it.
//
// The sheet is what is true in the scene right now. After each reply the model is asked only for the lines that
// changed, each with a few words quoted from the story as proof. Code checks the quote, applies the change, and
// keeps order. A line with no proof is dropped: a wrong line would mislead every reply after it.
import { matchOne, sameName } from './names.js';

export const SCENE_FIELDS = ['place', 'time', 'here'];
export const BASIC_FIELDS = ['where', 'wears', 'holds', 'doing'];
export const FULL_FIELDS = ['wants', 'hides', 'stance'];          // plus knows, kept as a list
export const LIMITS = { value: 140, knows: 6, threads: 6, people: 8, quote: 120 };

export const emptySheet = () => ({ place: '', time: '', here: [], people: {}, threads: [] });
export const clone = (s) => JSON.parse(JSON.stringify(s || emptySheet()));

/**
 * How much the sheet tracks. 'full' adds what people know, want, hide, and how they stand toward the player.
 * A mixture of experts is judged by the parameters it runs per token: "26B-A4B" counts as 4B, "235B-A22B" as 22B.
 */
export function levelFor(modelName, choice = 'auto') {
    if (choice === 'full' || choice === 'basic') return choice;
    const name = String(modelName || '');
    // a file name can go on with "_Q4" right after the size, so the size ends at anything but a letter or digit
    const m = /(?:^|[^a-z0-9])a(\d+(?:\.\d+)?)b(?![a-z0-9])/i.exec(name) || /(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/i.exec(name);
    if (!m) return 'full';
    return Number(m[1]) >= 20 ? 'full' : 'basic';      // belief tracking falls off sharply below the 20B class
}

// ---------- the request ----------

// Text for comparing: lowercase, punctuation gone. Letters of any alphabet stay, so a story in Greek or Cyrillic can be
// quoted and compared too, and "Zoë" written two ways is one word. For plain English it gives what 0.4.0 gave.
const norm = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\p{L}\p{M}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** The sheet as the model sees it in the update request: the same line format it must answer in. */
export function sheetLines(sheet, level = 'full') {
    const out = [];
    if (sheet.place) out.push(`place = ${sheet.place}`);
    if (sheet.time) out.push(`time = ${sheet.time}`);
    if (sheet.here?.length) out.push(`here = ${sheet.here.join(', ')}`);
    for (const [name, p] of Object.entries(sheet.people || {})) {
        for (const f of BASIC_FIELDS) if (p[f]) out.push(`${name}.${f} = ${p[f]}`);
        if (level === 'full') {
            for (const f of FULL_FIELDS) if (p[f]) out.push(`${name}.${f} = ${p[f]}`);
            for (const k of p.knows || []) out.push(`${name}.knows = ${k}`);
        }
    }
    if (level === 'full') for (const t of sheet.threads || []) out.push(`thread = ${t}`);
    return out;
}

export function buildInstruction({ sheet, level = 'full', user, firstBuild = false }) {
    const have = sheetLines(sheet, level);
    const fields = level === 'full'
        ? 'where (position and posture), wears, holds, doing, knows+ (a fact they learned), knows- (a fact that no longer matters), wants (from this moment), hides (what they are holding back), stance (how they stand toward ' + user + ', and why)'
        : 'where (position and posture), wears, holds, doing';
    const extra = level === 'full' ? '\nthread+ = something promised, asked, or due | "words from the story"\nthread- = a thread that is now settled | "words from the story"' : '';
    return [
        '[Pause the story. Do not continue it. You are now keeping the scene sheet.]',
        firstBuild
            ? 'Write the scene sheet for where the story stands right now.'
            : 'Below is the scene sheet as it stood before the latest messages. List only the lines that the latest messages changed.',
        '',
        'Sheet so far:',
        have.length ? have.join('\n') : '(empty)',
        '',
        'Answer with one line per change, in exactly this form:',
        'place = where the scene is | "words from the story"',
        'time = time of day or date in the story | "words from the story"',
        'here = every person present, separated by commas | "words from the story"',
        `Name.field = new value | "words from the story"${extra}`,
        '',
        `Fields for a person: ${fields}.`,
        'Rules:',
        '- After the bar, quote three to eight words exactly as they appear in the latest messages that show the change. A line without a real quote is thrown away.',
        '- Only what the story states or plainly shows. Never guess, and never carry over something from an earlier scene.',
        '- Leave out any line you have nothing for. Never write "unknown" or "none" as a value.',
        ...(level === 'full' ? [
            '- knows is for what will matter later: a secret learned, a lie caught, a promise, a discovery. Not for things anyone in the room can see.',
            `- When what a person wants or how they stand toward ${user} has shifted, write the new line. Old lines stay until you replace them.`,
        ] : []),
        `- ${user} is the player. Track where ${user} is and what ${user} wears and holds, and nothing else about them.`,
        '- Keep each value short: a few words, no full sentences.',
        firstBuild ? '- Include every line that is true now.' : '- If nothing changed, answer with the single word: none',
    ].join('\n');
}

/**
 * A name in a GBNF grammar: one to three words, each starting with a capital. Accented Latin (Zoë, José, Søren,
 * Łukasz), Greek, and Cyrillic letters are allowed, so the grammar never forces the model to misspell a name.
 * Two-capital names like JJ fit. Memory's notes grammar can use the same two rules.
 */
export const GBNF_NAME = [
    'name ::= nameword (" " nameword){0,2}',
    'nameword ::= [A-ZÀ-ÖØ-ÞĀ-ſΆ-ΫЀ-Я] [A-Za-zÀ-ÖØ-öø-ÿĀ-ſΆ-ώЀ-ӿ\'-]*',
];

/** A KoboldCpp / llama.cpp grammar that holds the answer to the line format. */
export function buildGrammar(level = 'full') {
    const fields = (level === 'full' ? [...BASIC_FIELDS, ...FULL_FIELDS, 'knows+', 'knows-'] : BASIC_FIELDS).map(f => `"${f}"`).join(' | ');
    const scene = level === 'full' ? '"place" | "time" | "here" | "thread+" | "thread-"' : '"place" | "time" | "here"';
    return [
        // every repeat is bounded: with plain sampling a model can loop inside an open-ended line until it runs out of tokens
        'root ::= "none" | line ("\\n" line){0,23}',
        'line ::= key " = " value " | \\"" quote "\\""',
        `key ::= ${scene} | name "." field`,
        `field ::= ${fields}`,
        ...GBNF_NAME,
        'value ::= [^|\\n"]{1,140}',
        'quote ::= [^"\\n]{6,120}',
    ].join('\n');
}

// ---------- reading the answer ----------

/** Parse the model's answer into changes. Anything that is not a well-formed line is ignored. */
export function parseAnswer(text) {
    const changes = [];
    for (const raw of String(text || '').normalize('NFC').split(/\r?\n/)) {
        const line = raw.trim().replace(/^[-*\d.)\s]+(?=\p{L})/u, '');
        if (!line || /^none\.?$/i.test(line)) continue;
        const m = /^(\p{L}[\p{L}\p{M}'’ -]*?\+?)(?:\.([a-z]+[+-]?))?\s*=\s*(.*?)\s*\|\s*["“](.+?)["”]?\s*$/u.exec(line);
        if (!m) continue;
        const [, head, field, value, quote] = m;
        if (field) changes.push({ who: head.trim(), field, value: value.trim(), quote: quote.trim() });
        else changes.push({ who: null, field: head.trim().toLowerCase(), value: value.trim(), quote: quote.trim() });
    }
    return changes;
}

/** Is the quote really in the text? Tolerates punctuation and case, and a quote the model trimmed at either end. */
export function quoteHolds(quote, text) {
    const q = norm(quote);
    const t = norm(text);
    if (q.length < 6) return false;
    if (t.includes(q)) return true;
    const words = q.split(' ');
    if (words.length < 4) return false;
    // allow one wrong word at either end
    return t.includes(words.slice(1).join(' ')) || t.includes(words.slice(0, -1).join(' '));
}

const clip = (s, n = LIMITS.value) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') : t; };
const sameFact = (a, b) => { const x = norm(a), y = norm(b); return x === y || (x.length > 12 && (x.includes(y) || y.includes(x))); };
const cleared = (v) => !v || /^(none|nothing|n\/a|unknown|-+)$/i.test(v.trim());

function resolveName(sheet, who, user) {
    const names = [...Object.keys(sheet.people || {}), ...(sheet.here || []), user].filter(Boolean);
    const exact = names.find(n => n.toLowerCase() === who.toLowerCase());
    if (exact) return exact;
    // "Mara" for "Mara Voss", or the other way round, but never "Captain Jones" for "Captain Smith", and never a guess
    // between two people who could both be meant
    return matchOne(names, who) || who;
}

/**
 * Apply changes to a sheet. Returns { sheet, applied, dropped }.
 * opts: { evidence (text the quotes must come from), level, user, at (message number) }
 */
export function applyChanges(sheet, changes, opts = {}) {
    const level = opts.level || 'full';
    // opts.cast: the people code knows. With it, anyone else must be a name the story uses (opts.story, or the evidence)
    const isPerson = opts.cast ? castCheck(opts.cast, opts.story ?? opts.evidence ?? '') : null;
    const next = isPerson ? pruneSheet(sheet, isPerson) : clone(sheet);
    const applied = [], dropped = [];
    const drop = (c, why) => dropped.push({ ...c, why });

    for (const c of changes) {
        if (opts.evidence != null && !quoteHolds(c.quote, opts.evidence)) { drop(c, 'quote not in the story'); continue; }
        const value = clip(c.value);
        if (/\(empty\)|\bunknown\b|\bnot (mentioned|specified|stated)\b/i.test(value)) { drop(c, 'not from the story'); continue; }

        if (!c.who) {
            if (c.field === 'place' || c.field === 'time') {
                if (cleared(value)) { drop(c, 'empty'); continue; }
                next[c.field] = value;
            } else if (c.field === 'here') {
                const list = value.split(/,| and /).map(s => s.trim()).filter(Boolean).filter(n => !isPerson || isPerson(n)).slice(0, LIMITS.people);
                if (!list.length) { drop(c, 'not a person in the story'); continue; }
                next.here = list.map(n => resolveName(next, n, opts.user));
            } else if (c.field === 'thread+' && level === 'full') {
                if (cleared(value) || next.threads.some(t => sameFact(t, value))) { drop(c, 'already there'); continue; }
                next.threads.push(value);
                if (next.threads.length > LIMITS.threads) next.threads.shift();
            } else if (c.field === 'thread-' && level === 'full') {
                const before = next.threads.length;
                next.threads = next.threads.filter(t => !sameFact(t, value));
                if (next.threads.length === before) { drop(c, 'no such thread'); continue; }
            } else { drop(c, 'unknown line'); continue; }
            applied.push({ ...c, value, at: opts.at });
            continue;
        }

        const name = resolveName(next, c.who, opts.user);
        if (isPerson && !isPerson(name)) { drop(c, 'not a person in the story'); continue; }
        const isUser = opts.user && name.toLowerCase() === opts.user.toLowerCase();
        const field = c.field;
        const basic = BASIC_FIELDS.includes(field);
        const full = FULL_FIELDS.includes(field) || field === 'knows+' || field === 'knows-' || field === 'knows';
        if (!basic && !full) { drop(c, 'unknown field'); continue; }
        if (full && level !== 'full') { drop(c, 'not tracked at this level'); continue; }
        if (full && isUser) { drop(c, "the player's mind is the player's"); continue; }
        if (!next.people[name] && Object.keys(next.people).length >= LIMITS.people) { drop(c, 'too many people'); continue; }
        const p = next.people[name] = next.people[name] || {};

        if (field === 'knows+' || field === 'knows') {
            if (cleared(value)) { drop(c, 'empty'); continue; }
            p.knows = p.knows || [];
            if (p.knows.some(k => sameFact(k, value))) { drop(c, 'already known'); continue; }
            p.knows.push(value);
            if (p.knows.length > LIMITS.knows) p.knows.shift();
        } else if (field === 'knows-') {
            const before = (p.knows || []).length;
            p.knows = (p.knows || []).filter(k => !sameFact(k, value));
            if (p.knows.length === before) { drop(c, 'no such fact'); continue; }
        } else if (cleared(value)) {
            if (!p[field]) { drop(c, 'empty'); continue; }
            delete p[field];
        } else {
            if (p[field] === value) { drop(c, 'no change'); continue; }
            p[field] = value;
        }
        applied.push({ ...c, who: name, value, at: opts.at });
    }

    // people who have left and have nothing worth keeping are removed; those with knowledge or a stance are kept
    if (next.here.length) {
        for (const name of Object.keys(next.people)) {
            const p = next.people[name];
            const present = next.here.some(n => n.toLowerCase() === name.toLowerCase());
            if (!present && !(p.knows?.length) && !p.stance && !p.wants && !p.hides) delete next.people[name];
        }
    }
    return { sheet: next, applied, dropped };
}

// ---------- who is a person (code decides, not the model) ----------
// The model may only write lines about people code knows: the card's characters and the player, plus anyone the story
// itself uses as a name. A 31B run without this saved its own thinking as people ("Thinking Process", "Wait") and
// single letters ("T"), and those lines went back into every prompt after.

// Words a model puts where a name goes when it is thinking aloud or losing the format
const NOT_A_NAME = new Set(['thinking', 'process', 'wait', 'so', 'okay', 'ok', 'hmm', 'let', 'note', 'notes', 'now', 'then', 'here', 'there',
    'the', 'a', 'an', 'and', 'but', 'yes', 'no', 'none', 'empty', 'unknown', 'nobody', 'someone', 'everyone', 'he', 'she', 'they', 'it',
    'his', 'her', 'their', 'pushed', 'pasted', 'hides', 'hiding', 'wants', 'knows', 'stance', 'doing', 'wears', 'holds', 'where', 'place',
    'time', 'thread', 'actually', 'also', 'correct', 'refine', 'sheet', 'answer', 'change', 'changes', 'line', 'lines', 'field', 'value',
    'quote', 'user', 'player', 'char', 'character', 'narrator', 'i', 'you', 'we',
    // words that open sentences, which the check below would otherwise take for a name doing something
    'maybe', 'perhaps', 'still', 'just', 'even', 'only', 'instead', 'sometimes', 'somehow', 'besides', 'meanwhile', 'outside',
    'inside', 'later', 'tonight', 'today', 'tomorrow', 'yesterday', 'after', 'before', 'when', 'while', 'if', 'because', 'though',
    'although', 'yet', 'once', 'every', 'each', 'both', 'all', 'some', 'most', 'this', 'that', 'these', 'those', 'what', 'who',
    'why', 'how', 'which', 'whatever', 'nothing', 'something', 'anything', 'everything', 'neither', 'either', 'not', 'never',
    'again', 'right', 'sure', 'well', 'oh', 'god', 'please', 'thanks', 'sorry', 'fine', 'good', 'great', 'come', 'look', 'listen',
    // "I'm", "I'll", "I'd", and "I've", as wordOf leaves them
    'im', 'ill', 'id', 'ive',
    // days and the months that are never given names (April, May, June, and August are below)
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
    'january', 'february', 'march', 'july', 'september', 'october', 'november', 'december']);
// Months that are also given names. A new person can be called June, so only the new-name check skips these.
const DATE_NAMES = new Set(['april', 'may', 'june', 'august']);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordOf = (w) => String(w).normalize('NFC').toLowerCase().replace(/[^\p{L}]/gu, '');
// "Mara's", "I'm", "you'll": the name or word before the ending is what counts
const CONTRACTION = /['’](s|m|ll|d|re|ve)$/i;

/**
 * Does the story use this as a name? Capitalized, at least two letters, and found where only a name fits: mid-sentence,
 * or opening a sentence with a lowercase word right after it ("Mara looks up"). Or three times anywhere.
 * Any alphabet with capitals counts (Zoë, Émile, Søren), and so do two-capital names like JJ.
 */
export function usedAsName(name, text) {
    const n = String(name || '').normalize('NFC').trim();
    if (n.length < 2 || !/^\p{Lu}[\p{L}\p{M}'’-]/u.test(n)) return false;
    const words = n.split(/\s+/);
    if (words.some(w => NOT_A_NAME.has(wordOf(w)))) return false;
    const t = String(text || '').normalize('NFC');
    const re = new RegExp(`(^|[^\\p{L}\\p{M}'’])${escRe(n)}(?![\\p{L}\\p{M}])`, 'gu');
    let total = 0, mid = 0, m;
    while ((m = re.exec(t))) {
        total++;
        const at = m.index + m[1].length;
        // after a lowercase word or a comma it is a name; at the start of a sentence it could be any word
        if (/[\p{Ll},;:]["”’']?\s+$/u.test(t.slice(Math.max(0, at - 30), at)) || /^\s\p{Ll}/u.test(t.slice(at + n.length, at + n.length + 2))) mid++;
    }
    // A capitalized word ending in -ly ("Finally", "Slowly") opens sentences often enough to come up three times, so
    // it has to be used mid-sentence. Emily and Holly are.
    if (words.some(w => /ly$/i.test(w))) return mid > 0;
    return mid > 0 || total >= 3;
}

/** A check for names: known people (card characters, the player) always pass; anyone else must be a name in the story. */
export function castCheck(cast = [], story = '') {
    const known = cast.filter(Boolean).map(n => String(n).toLowerCase().trim());
    const seen = new Map();
    return (name) => {
        const n = String(name || '').trim();
        const l = n.toLowerCase();
        if (!n) return false;
        if (known.includes(l) || known.some(k => sameName(k, n))) return true;
        if (!seen.has(l)) seen.set(l, usedAsName(n, story));
        return seen.get(l);
    };
}

/** Removes people that fail the check, from the cast and the list of who is here. */
export function pruneSheet(sheet, isPerson) {
    const next = clone(sheet);
    for (const name of Object.keys(next.people || {})) if (!isPerson(name)) delete next.people[name];
    next.here = (next.here || []).filter(isPerson);
    return next;
}

/**
 * Names the text uses mid-sentence that are new to the chat: not known, and nowhere in the earlier messages.
 * Someone may have come in. A word like a brand or a game counts once, the first time, and never again.
 * `earlier` is the text before this message: one string, or one string per message (searched newest first).
 */
export function newNames(text, isKnown, earlier = '') {
    const before = Array.isArray(earlier) ? earlier : [earlier];
    const out = new Set();
    for (const m of String(text || '').normalize('NFC').matchAll(/[\p{Ll},;:]["”’']?\s+(\p{Lu}[\p{Ll}\p{M}'’-]+)/gu)) {
        // "Mara's" is Mara, and "I'm" is I
        const n = m[1].replace(CONTRACTION, '').replace(/['’-]+$/, '');
        const w = wordOf(n);
        if (n.length < 2 || NOT_A_NAME.has(w) || DATE_NAMES.has(w) || out.has(n) || isKnown(n)) continue;
        const re = new RegExp(`(^|[^\\p{L}\\p{M}])${escRe(n)}(?![\\p{L}\\p{M}])`, 'u');
        let seen = false;
        for (let i = before.length - 1; i >= 0 && !seen; i--) seen = re.test(String(before[i] ?? '').normalize('NFC'));
        if (!seen) out.add(n);
    }
    return [...out];
}

// ---------- is the answer worth keeping ----------

const THINKING = /<\|?channel|<\/?think>|thinking process|^\s*(wait|hmm+|okay,? so|let me|actually)\b/im;
const MADE_UP = new Set(['quote not in the story', 'not a person in the story', 'not from the story', 'unknown field', 'unknown line']);

/**
 * Keep the update, or throw all of it out? A game rejects an invalid move instead of playing the legal half of it.
 * Out: the model wrote its thinking, or it made up more lines than it backed.
 */
export const wroteThinking = (answer) => THINKING.test(String(answer || ''));

// "none" in the words a model uses when it ignores the exact form
const NONE_LINE = /^\W*(none|no changes?|nothing( has)? changed|nothing new|no updates?)\W*$/i;

/**
 * Also out: an empty answer, and an answer with no line in the form and no "none" (it can't be read, so it can't be
 * taken to mean that nothing changed).
 */
export function trustAnswer(answer, result) {
    const text = String(answer || '');
    if (!text.trim()) return { ok: false, why: 'empty' };
    if (wroteThinking(text)) return { ok: false, why: 'thinking' };
    // every parsed line ends up either applied or dropped
    if (!result.applied.length && !result.dropped.length && !text.split(/\r?\n/).some(l => NONE_LINE.test(l.trim()))) return { ok: false, why: 'format' };
    const bad = result.dropped.filter(d => MADE_UP.has(d.why)).length;
    if (bad >= 3 && bad > result.applied.length) return { ok: false, why: 'guesses', bad };
    return { ok: true, bad };
}

const REJECTED = {
    thinking: 'The AI wrote out its thinking instead of notes.',
    guesses: "Most of what the AI wrote wasn't in the story.",
    format: 'The AI answered in the wrong format.',
    empty: 'The AI sent back an empty answer.',
};

/** One plain reason for a failed update, for the player. `why` is a reason from trustAnswer, or an error's message. */
export function failReason(why) {
    if (REJECTED[why]) return REJECTED[why];
    const e = String(why || '');
    if (/no request to build on/i.test(e)) return 'There was no request to build on yet. Send a message first.';
    if (/\b402\b|credit|quota|billing|payment|insufficient/i.test(e)) return 'The AI service turned the request down.';
    if (/\b(429|503)\b|busy|overload|rate.?limit|too many requests|capacity|try again later/i.test(e)) return 'The AI was busy.';
    if (/\b(401|403)\b|unauthori[sz]ed|forbidden|api.?key|permission/i.test(e)) return 'The AI service turned the request down.';
    if (/context (length|window|size)|exceeds? .*context|too long|too many tokens|maximum context|token limit/i.test(e)) return 'The request was too long for the AI.';
    if (/failed to fetch|network|timed? ?out|econn|unreachable|\b(502|504)\b|not connected|no connection/i.test(e)) return "The AI couldn't be reached.";
    return 'The AI sent back an error.';
}

// ---------- does this reply need an update ----------
// The sheet tracks place, who is here, posture, clothes, and what people hold. Code looks for words that change those;
// when there are none, the update is skipped, and a regular check every few replies catches the rest (what people
// want, know, and are doing).
export const CHANGE_SIGNS = {
    place: /\b(enters|entered|walks (in|into|out|off|away|over to|back to|home)|walked (in|into|out|off|away|home)|steps (in|into|out|inside|outside)|stepped (in|into|out|inside|outside)|arrives|arrived|heads (out|off|home|upstairs|downstairs|inside|outside|for the)|headed (out|off|home|upstairs|downstairs|inside|outside|for the)|leaves the|left the|comes in|came in|walks in|walked in|shows up|showed up|(hours|minutes|days|weeks) later|the next (morning|day|night)|that night|wakes up|woke up)\b/i,
    pose: /\b(sit(s|ting)? (down|up|on|in|back|beside|next|across)|sat|stand(s|ing)? up|stood|get(s|ting)? up|got up|lie(s)? (down|back)|lay (down|back)|kneel(s|ing)?|knelt|climb(s|ed|ing)?|straddl\w*|pin(s|ned|ning)?|roll(s|ed|ing)? (over|onto|off)|lift(s|ed)?|carr(y|ies|ied)|crawl\w*|bend(s)? over|bent over|turn(s|ed)? around|(push|pushes|pushed|pull|pulls|pulled) (her|him|you|them) (down|onto|against|back|into|close|closer|up))\b/i,
    clothes: /\b(strip\w*|undress\w*|unbutton\w*|unzip\w*|unhook\w*|(take|takes|took|taking) off|(pull|pulls|pulled|tug|tugs|tugged|yank\w*|slide|slides|slid|shove\w*) (off|down|up|aside|on)|(put|puts|putting) on|(slip|slips|slipped) (off|on|into|out of)|naked|nude|topless|change(s|d)? into|wrap(s|ped)? (a|the|her|his) (towel|robe|blanket))\b/i,
    holds: /\b(picks up|picked up|grabs (a|the|her|his|your)|grabbed (a|the|her|his|your)|hands (her|him|you|them) (a|the|her|his|your)|handed (her|him|you|them) (a|the|her|his|your)|sets (it|the \w+|her \w+|his \w+) down|set (it|the \w+|her \w+|his \w+) down|puts (it|the \w+) down|put (it|the \w+) down|drops the|dropped the|tosses the|tossed the|pockets|pocketed)\b/i,
};

/** sinceLast: replies since the last update. every: the regular check. */
export function needsUpdate({ text, sinceLast = 0, firstBuild = false, someoneNew = false, retry = false, every = 3 }) {
    if (firstBuild) return { update: true, why: 'first' };
    if (retry) return { update: true, why: 'retry' };
    if (someoneNew) return { update: true, why: 'someone new' };
    for (const [k, re] of Object.entries(CHANGE_SIGNS)) if (re.test(String(text || ''))) return { update: true, why: k };
    if (sinceLast + 1 >= every) return { update: true, why: 'regular' };
    return { update: false, why: 'nothing changed' };
}

/**
 * The whole "ask or skip" decision for the reply at `index`, the way the extension makes it, so a replay test can make
 * exactly the same call. `messages` are SillyTavern's chat messages ({ mes, is_user, is_system }); `sheets` holds the
 * sheet saved with each message, or null; `cast` is the people code knows (card characters, the player, names the
 * player typed into the sheet).
 */
export function decideUpdate({ messages, index, sheets = [], cast = [], retry = false, every = 3 }) {
    const target = messages[index];
    let baseAt = -1;
    for (let i = index - 1; i >= 0; i--) if (sheets[i]) { baseAt = i; break; }
    const sinceLast = baseAt < 0 ? 0 : messages.slice(baseAt + 1, index).filter(m => !m.is_user && !m.is_system).length;
    let said = '';
    for (let i = index - 1; i >= 0; i--) if (messages[i]?.is_user) { said = messages[i].mes || ''; break; }
    const known = castCheck([...cast, ...Object.keys(sheets[baseAt]?.people || {})], '');
    const names = newNames(target?.mes, known, messages.slice(0, index).map(m => m?.mes));
    const decision = needsUpdate({ text: `${said}\n${target?.mes || ''}`, sinceLast, firstBuild: baseAt < 0, someoneNew: names.length > 0, retry, every });
    return { ...decision, names, baseAt, sinceLast };
}

// ---------- what goes in the prompt ----------

const isHere = (sheet, name) => !sheet.here?.length || sheet.here.some(n => n.toLowerCase() === name.toLowerCase());

/** The block at the end of the prompt: what changes most turns, for the people who are present. */
export function renderSheet(sheet, { level = 'full', user = 'you', budget = 1100 } = {}) {
    if (!sheet) return '';
    const lines = [];
    const now = [sheet.place, sheet.time].filter(Boolean).join(', ');
    if (now || sheet.here?.length) lines.push(`Now: ${[now, sheet.here?.length ? `Present: ${sheet.here.join(', ')}` : ''].filter(Boolean).join('. ')}.`);
    const people = Object.entries(sheet.people || {}).filter(([name]) => isHere(sheet, name));
    const optional = [];
    for (const [name, p] of people) {
        const isUser = name.toLowerCase() === String(user).toLowerCase();
        const body = [p.where, p.doing, p.wears ? `wearing ${p.wears}` : '', p.holds ? `holding ${p.holds}` : ''].filter(Boolean).join('; ');
        if (body) lines.push(`${name}${isUser ? ' (the player)' : ''}: ${body}.`);
        if (level !== 'full' || isUser) continue;
        if (p.knows?.length) optional.push(`${name} knows: ${p.knows.join('; ')}.`);
        const inner = [p.wants ? `wants ${p.wants}` : '', p.hides ? `is holding back ${p.hides}` : '', p.stance ? `toward ${user}: ${p.stance}` : ''].filter(Boolean).join('; ');
        if (inner) optional.push(`${name} ${inner}.`);
    }
    if (level === 'full' && sheet.threads?.length) optional.push(`Open: ${sheet.threads.join('; ')}.`);
    // positions and clothes always go in; the inner lines fill what room is left, newest people first
    let size = lines.join('\n').length;
    for (const line of optional) { if (size + line.length + 1 > budget) break; lines.push(line); size += line.length + 1; }
    if (!lines.length) return '';
    return `[Scene sheet: what is true right now. Keep to it; do not mention it.\n${lines.join('\n')}]`;
}

/** The one-line stamp left in the chat where the place, time, or cast changed. */
export function stampFor(prev, cur) {
    if (!cur) return '';
    const same = (a, b) => norm(a) === norm(b);
    const cast = (s) => [...(s?.here || [])].map(norm).sort().join(',');
    const changed = !prev || !same(prev.place, cur.place) || !same(prev.time, cur.time) || cast(prev) !== cast(cur);
    if (!changed) return '';
    const bits = [[cur.place, cur.time].filter(Boolean).join(', '), cur.here?.length ? `Present: ${cur.here.join(', ')}` : ''].filter(Boolean);
    return bits.length ? `[Scene: ${bits.join('. ')}.]` : '';
}

/**
 * Where stamps go in the outgoing chat. `sheets` is one entry per message, the sheet saved with that message or null.
 * Returns [{ index, text }]: put `text` just before message `index`.
 */
export function placeStamps(sheets) {
    const out = [];
    let prev = null;
    for (let i = 0; i < sheets.length; i++) {
        const s = sheets[i];
        if (!s) continue;
        const text = stampFor(prev, s);
        // the change was written in message i, so the stamp describes the scene from the next message on
        if (text) out.push({ index: i + 1, text });
        prev = s;
    }
    return out;
}

/**
 * Chat Completion: a stamp at the start of one of the AI's own messages (a group chat, where AI messages follow each
 * other) teaches the model to open its replies with one. Such a stamp moves to the next message the player wrote, where
 * it is still true; if two land on the same message, the newer scene wins. With no player message after it yet, it
 * waits: the scene sheet near the end of the prompt already says where things stand. `isUser` is one flag per message.
 */
export function moveStampsToUser(stamps, isUser) {
    const out = new Map();
    for (const s of stamps) {
        let i = s.index;
        while (i < isUser.length && !isUser[i]) i++;
        if (i < isUser.length) out.set(i, { index: i, text: s.text });
    }
    return [...out.values()].sort((a, b) => a.index - b.index);
}

/** The newest sheet at or before a message. */
export function sheetBefore(sheets, index) {
    for (let i = Math.min(index, sheets.length - 1); i >= 0; i--) if (sheets[i]) return sheets[i];
    return null;
}

// ---------- how sheets are saved with messages ----------
// A message keeps a record of the sheet as it stood after that message. Most records hold only what changed since the
// record before ({ patch }), usually a few hundred bytes; every tenth is the whole sheet ({ sheet }), so a deleted
// message costs at most a few updates' worth of detail. Records from Tack 0.4.0 and Outrider 0.3 hold whole sheets
// and read as they always did. Folding the records forward gives back every sheet exactly.

export const KEYFRAME_EVERY = 10;
const BROKEN = KEYFRAME_EVERY;            // a patch with nothing before it: the next record is written whole
const sameList = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b);

/** What changed from one sheet to the next, as a patch that applySheetPatch turns back into the second sheet. */
export function diffSheet(prev, next) {
    const a = prev || emptySheet(), b = next || emptySheet();
    const patch = {};
    for (const k of ['place', 'time']) if ((a[k] || '') !== (b[k] || '')) patch[k] = b[k] || '';
    for (const k of ['here', 'threads']) if (!sameList(a[k] || [], b[k] || [])) patch[k] = [...(b[k] || [])];
    const pa = a.people || {}, pb = b.people || {};
    const people = {};
    for (const name of Object.keys(pa)) if (!(name in pb)) people[name] = null;
    for (const [name, p] of Object.entries(pb)) {
        const q = pa[name];
        if (!q) { people[name] = clone(p); continue; }
        const d = {};
        for (const f of new Set([...Object.keys(q), ...Object.keys(p)])) {
            if (Array.isArray(q[f]) || Array.isArray(p[f])) { if (!sameList(q[f], p[f])) d[f] = Array.isArray(p[f]) ? [...p[f]] : null; }
            else if (q[f] !== p[f]) d[f] = p[f] ?? null;
        }
        if (Object.keys(d).length) people[name] = d;
    }
    if (Object.keys(people).length) patch.people = people;
    // the order of people decides the order of the prompt's lines; a patch keeps it when it would come out different
    const natural = [...Object.keys(pa).filter(n => n in pb), ...Object.keys(pb).filter(n => !(n in pa))];
    if (natural.join('\n') !== Object.keys(pb).join('\n')) patch.order = Object.keys(pb);
    return patch;
}

/** The sheet after a patch. Whatever the patch doesn't touch is shared with `prev`, so neither may be changed in place. */
export function applySheetPatch(prev, patch) {
    const base = prev || emptySheet();
    const next = { ...base };
    for (const k of ['place', 'time', 'here', 'threads']) if (patch && k in patch) next[k] = patch[k];
    if (patch?.people || patch?.order) {
        let people = { ...(base.people || {}) };
        for (const [name, d] of Object.entries(patch.people || {})) {
            if (d === null) { delete people[name]; continue; }
            const p = { ...(people[name] || {}) };
            for (const [f, v] of Object.entries(d)) { if (v === null) delete p[f]; else p[f] = v; }
            people[name] = p;
        }
        if (Array.isArray(patch.order)) {
            const first = patch.order.filter(n => n in people);
            people = Object.fromEntries([...first, ...Object.keys(people).filter(n => !first.includes(n))].map(n => [n, people[n]]));
        }
        next.people = people;
    }
    return next;
}

/** The record to save for `sheet`, given the sheet before it and how many patches came since the last whole sheet. */
export function makeRecord(prev, sheet, depth) {
    if (!prev || depth == null || depth + 1 >= KEYFRAME_EVERY) return { sheet };
    const patch = diffSheet(prev, sheet);
    // a patch nearly as big as the sheet saves nothing
    return JSON.stringify(patch).length * 2 > JSON.stringify(sheet).length ? { sheet } : { patch };
}

/**
 * Turn the records of a chat (one per message, or null) into sheets. Returns { sheets, depths }: depths counts the
 * patches since the last whole sheet. `memo` (a WeakMap the caller keeps) lets a long chat skip the records it has
 * already folded: an entry is reused only while the sheet before it is the very same one.
 */
export function foldRecords(records, memo = null) {
    const sheets = new Array(records.length).fill(null);
    const depths = new Array(records.length).fill(null);
    let prev = null, depth = null;
    for (let i = 0; i < records.length; i++) {
        const r = records[i];
        if (!r || typeof r !== 'object') continue;
        let hit = memo?.get(r);
        if (!hit || (!r.sheet && hit.base !== prev)) {
            if (r.sheet) hit = { base: null, sheet: r.sheet, depth: 0 };
            else if (r.patch) hit = { base: prev, sheet: applySheetPatch(prev, r.patch), depth: prev ? depth + 1 : BROKEN };
            else continue;
            memo?.set(r, hit);
        }
        sheets[i] = hit.sheet;
        depths[i] = hit.depth;
        prev = hit.sheet;
        depth = hit.depth;
    }
    return { sheets, depths };
}

/**
 * Does a saved record belong to the swipe the message shows now? A new swipe starts as a copy of the old one's extra
 * data, sheet included, so a record keeps its swipe number. Deleting a swipe renumbers the ones after it, so a record
 * whose text length still matches counts as the same swipe. Records without a swipe number (older ones) always count.
 */
export function fitsMessage(record, m) {
    if (!record || record.swipe == null) return true;
    const at = m?.swipe_id ?? 0;
    if (record.swipe === at) return true;
    const len = record.len;
    return len != null && (len === String(m?.mes ?? '').length || len === m?.swipes?.[at]?.length);
}
