// Colors' pure logic: who said each quoted line, and which color they get. No SillyTavern and no DOM, so Node can test it.
//
// The model writes plain prose. Code reads the words around each quote the way a reader does: a speech tag after the line
// ("..." Mara says), an action right before it (*Ruth taps the map.* "Basement."), or an earlier line in the same paragraph.
// A line that names no one stays in the theme's quote color: a wrong color would be worse than none. No prompt text, no
// model call, and nothing runs while a reply streams in.
import { isTitle } from './names.js';

// Readable on dark themes and on light ones (the second list).
export const PALETTE = {
    dark: ['#ff8a65', '#ce93d8', '#e6b422', '#4dd0c8', '#7cb8ff', '#f48fb1', '#a5d66b', '#b39ddb', '#ffab91', '#80cbc4'],
    light: ['#c2410c', '#9333ea', '#a16207', '#0f766e', '#1d4ed8', '#be185d', '#4d7c0f', '#6d28d9', '#b45309', '#0e7490'],
};

const SPEECH = 'says|said|asks|asked|whispers|whispered|murmurs|murmured|mutters|muttered|adds|added|replies|replied|answers|answered|calls|called|shouts|shouted|yells|yelled|snaps|snapped|hisses|hissed|breathes|breathed|growls|growled|sighs|sighed|continues|continued|offers|offered|tells|told|admits|admitted|insists|insisted|repeats|repeated|warns|warned|demands|demanded|grumbles|grumbled|gasps|gasped|purrs|purred|counters|countered|interrupts|interrupted|announces|announced|explains|explained|pleads|pleaded|croaks|croaked|rasps|rasped|blurts|blurted|drawls|drawled|teases|teased|prompts|prompted|presses|pressed|corrects|corrected|agrees|agreed|manages|managed|chokes|choked|cries|cried|groans|groaned|moans|moaned|laughs|laughed|chuckles|chuckled|scoffs|scoffed|grunts|grunted|echoes|echoed|reads|read|recites|recited|orders|ordered|instructs|instructed|begs|begged|confirms|confirmed|notes|noted|observes|observed|points out|pointed out|goes on|went on|cuts in|cut in|chimes in|chimed in|calls out|called out|speaks|spoke|sings|sang|hums|hummed|stammers|stammered|stutters|stuttered|shrugs|shrugged|nods|nodded';
// the same verbs in their base form, for "you ask", "I say", "they whisper". Only after they, you, or I: many of them are
// nouns too, so after a name they would read "Benny's nod" or "Sol's answer" as a speech tag
const BASE = 'say|ask|whisper|murmur|mutter|add|reply|answer|call|shout|yell|snap|hiss|breathe|growl|sigh|continue|offer|tell|admit'
    + '|insist|repeat|warn|demand|grumble|gasp|purr|counter|interrupt|announce|explain|plead|croak|rasp|blurt|drawl|tease|prompt'
    + '|press|correct|agree|manage|choke|cry|groan|moan|laugh|chuckle|scoff|grunt|echo|recite|order|instruct|beg|confirm|note'
    + '|observe|point out|go on|chime in|call out|speak|sing|hum|stammer|stutter|shrug|nod';
const PRONOUN = /^(?:he|she|they|it|you|i)$/i;
const BODY = /^(?:\w+\s)?(?:eyes?|gaze|stare|voice|tone|hands?|fingers?|fist|grip|jaw|mouth|lips|smile|grin|face|expression|brow|forehead|head|chin|shoulders?|knees?|legs?|feet|foot|arms?|breath|chest|throat|cheeks?|ears?|nose|laugh|words|attention|posture|body|whole)\b/i;
const NOT_SPEAKER = new Set(['the', 'a', 'an', 'and', 'but', 'then', 'now', 'so', 'his', 'her', 'their', 'its', 'your', 'my', 'our',
    'this', 'that', 'there', 'here', 'when', 'while', 'as', 'if', 'for', 'with', 'without', 'after', 'before', 'once', 'still', 'just',
    'even', 'only', 'no', 'not', 'yes', 'oh', 'god', 'what', 'who', 'why', 'how', 'something', 'someone', 'everyone', 'nobody', 'somewhere']);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a name found at [at, end) of text owns a thing there: "the Warden's seal" (not "Benny's eyes", which is Benny acting)
const ownsThing = (text, f) => /^['’]s\s/.test(text.slice(f.end)) && !BODY.test(text.slice(f.end + 3));

/**
 * Split raw message text the way SillyTavern shows it: paragraphs (lines), each a list of { quote: bool, text }.
 * SillyTavern wraps "straight" and “curly” quotes on one line in <q>, which is what gets colored.
 */
export function splitText(text) {
    return String(text || '').split(/\n+/).filter(l => l.trim()).map(line => {
        const segs = [];
        let last = 0;
        for (const m of line.matchAll(/"(?:[^"\n])*?"|“[^”\n]*?”/g)) {
            if (m.index > last) segs.push({ quote: false, text: line.slice(last, m.index) });
            segs.push({ quote: true, text: m[0] });
            last = m.index + m[0].length;
        }
        if (last < line.length) segs.push({ quote: false, text: line.slice(last) });
        return segs;
    });
}

/**
 * Build the name finder for a message: the people the chat knows (scene sheet, card, player) plus any other capitalized
 * word the message uses as a name. Returns { find(text) -> [{ name, at, end }], canon(name) -> the known spelling }.
 */
export function namesFor({ cast = [], user = '', char = '' }) {
    const known = new Map();
    const short = new Map();                 // a short form -> the people it could mean
    const add = (n, as = n) => {
        n = String(n || '').trim();
        if (!n) return;
        known.set(n, as);
        // "the Warden" is found as "Warden"
        const bare = n.replace(/^(?:the|a|an)\s+/i, '');
        if (bare !== n) known.set(bare, as);
        // "Ruth Calloway" is found as "Ruth" too, and "Captain Smith" as "Smith"; "Captain" alone only if one person has it
        const words = bare.split(/\s+/);
        if (words.length < 2) return;
        const real = words.find(w => !isTitle(w));
        for (const w of new Set([real, isTitle(words[0]) ? words[0] : null])) {
            if (!w || w.length < 2 || w === bare) continue;
            if (!short.has(w)) short.set(w, new Set());
            short.get(w).add(as);
        }
    };
    for (const n of cast) add(n);
    if (char) add(char);
    // a short form two people share names neither of them: "Captain" with two captains, "Mara" with two Maras
    for (const [w, who] of short) if (who.size === 1 && !known.has(w)) known.set(w, [...who][0]);
    const words = [...known.keys()].sort((a, b) => b.length - a.length).map(escRe);
    // a name, or a name with 's: "Benny's eyes go wide" is Benny acting
    const re = words.length ? new RegExp(`(?<![A-Za-z'’])(${words.join('|')})(?=['’]s\\b|[^A-Za-z'’]|$)`, 'g') : null;
    const userRe = user ? new RegExp(`(?<![A-Za-z'’])${escRe(user)}(?![A-Za-z'’])`, 'g') : null;
    return {
        user,
        find(text) {
            const out = [];
            const t = String(text || '');
            if (re) for (const m of t.matchAll(re)) out.push({ name: known.get(m[1]), at: m.index, end: m.index + m[1].length });
            if (userRe) for (const m of t.matchAll(userRe)) out.push({ name: user, at: m.index, end: m.index + user.length, user: true });
            return out.sort((a, b) => a.at - b.at);
        },
    };
}

/**
 * He or she, per person, learned from the chat: a sentence that opens on a name and then says "his" or "her" before
 * anyone else is named. Returns { name: 'm' | 'f' } for the people the text settles; anyone else stays unknown.
 */
export function learnGenders(text, names) {
    const tally = {};
    for (const sentence of String(text || '').split(/(?<=[.!?…])["”’']?\s+|\n+/)) {
        const t = sentence.replace(/^[\s*_"“]+/, '');
        const hits = names.find(t).filter(h => !h.user);
        const first = hits[0];
        if (!first || first.at > 4) continue;
        const rest = t.slice(first.end, hits[1]?.at ?? t.length).replace(/"[^"]*"|“[^”]*”/g, ' ');
        const m = (rest.match(/\b(he|him|his|himself)\b/gi) || []).length;
        const f = (rest.match(/\b(she|her|hers|herself)\b/gi) || []).length;
        if (!m && !f) continue;
        const k = tally[first.name] = tally[first.name] || [0, 0];
        k[0] += m; k[1] += f;
    }
    const out = {};
    for (const [n, [m, f]] of Object.entries(tally)) if (m + f >= 2 && Math.max(m, f) >= 3 * Math.min(m, f)) out[n] = m > f ? 'm' : 'f';
    return out;
}

/** The subject that opens a stretch of narration: a known name, a pronoun, or null. "*Ruth taps the map.*" gives Ruth. */
export function subjectAtStart(text, names) {
    const t = String(text || '').replace(/^[\s*_~,.;:!?…—–-]+/, '');
    const found = names.find(t)[0];
    // only a name that opens the sentence ("Ruth ...", "The Warden ...") can be its subject; a name further in, even a
    // possessive one ("She scrapes the wax where the Warden's mark sits"), leaves the opening pronoun in charge
    const opens = found && (found.at === 0 || /^the\s+$/i.test(t.slice(0, found.at)));
    if (opens) {
        // "Benny's eyes go wide" is Benny acting; "The Warden's seal is on it" is not the Warden
        if (ownsThing(t, found)) return null;
        return { name: found.name, user: !!found.user };
    }
    const w = (/^([A-Za-z]+)\b/.exec(t)?.[1] || '').toLowerCase();
    if (PRONOUN.test(w)) return { pronoun: w };
    // "Her hands stop" acts for her
    if (w === 'his' || w === 'her' || w === 'their' || w === 'your' || w === 'my') return { pronoun: { his: 'he', her: 'she', their: 'they', your: 'you', my: 'i' }[w] };
    return null;
}

/** The sentences of a stretch of narration, without the asterisks that open or close it. */
function sentencesOf(text) {
    const t = String(text || '').replace(/(?<![\s*_~])[\s*_~]+$/, '');
    return t.split(/(?<=[.!?…])["”’']?\s+|\*\s*\*|\n/).map(s => s.trim()).filter(Boolean);
}

/**
 * Who acts in one sentence: the subject that opens it, or the one after an opening phrase and a comma ("From the
 * landing, Benny pokes his head in"). A name met only as a possessive, an object, or inside "before Nadia can" is not it.
 */
function subjectOf(sentence, names) {
    const sub = subjectAtStart(sentence, names);
    if (sub) return sub;
    // "Then she slides the tray over", "Slowly Ruth turns"
    const lead = /^[\s*_~]*(?:then|now|and|but|so|still|finally|instead|again|also|only|even|just|[a-z]+ly),?\s+/i.exec(sentence);
    if (lead) { const s = subjectAtStart(sentence.slice(lead[0].length), names); if (s) return s; }
    const m = /^[\s*_~]*[A-Za-z][^,;:.!?"“”*]{0,60},\s+/.exec(sentence);
    if (!m) return null;
    const s = subjectAtStart(sentence.slice(m[0].length), names);
    // "When Ruth looks up, she ...": the pronoun may be Ruth, not whoever acted before; don't guess
    return s && s.pronoun && names.find(m[0]).some(f => actingMention(m[0], f)) ? null : s;
}

// words that make the name after them an object or a place, not someone acting: "looks at Benny", "away from Sol's hand"
const OBJECT_BEFORE = /\b(?:to|at|from|with|of|toward|towards|on|onto|in|into|for|by|behind|beside|past|over|under|around|across|between|about|like|than|near|against|through|without|within|upon|after|beyond|below|above|off|along|among|beneath|inside|outside|via)\s+(?:the\s+)?$/i;

/** Whether a name found in a sentence may be someone doing something: not after "at" or "from", not "the Warden's seal". */
function actingMention(sentence, f) {
    return !f.user && !OBJECT_BEFORE.test(sentence.slice(0, f.at)) && !ownsThing(sentence, f);
}

/**
 * Who said each quote in a message. paragraphs: from splitText (or from the page). Returns one entry per quote, in order:
 * { speaker: name | null, how } where how is the rule that decided it (for tests and the hover text).
 * narrator: who "I" is in first-person narration. fallback: who "she" is before anyone is named (the card's character,
 * when the card is one person).
 */
export function attribute(paragraphs, { names, isUser = false, narrator = '', fallback = '', genders = {} } = {}) {
    const out = [];
    const named = fallback ? [fallback] : [];   // people named so far, newest last, for "she"; at first the card's character
    let actor = null;                           // who the narration last had acting: the subject of the newest sentence that had one
    const note = (n) => { if (!n || n === names.user) return; const i = named.lastIndexOf(n); if (i >= 0) named.splice(i, 1); named.push(n); };
    const fits = (n, want) => { const g = genders[n]; return !want || !g || g === want; };
    const resolve = (sub) => {
        if (!sub) return null;
        if (sub.name) return sub.name;
        if (sub.pronoun === 'you') return names.user || null;
        if (sub.pronoun === 'i') return narrator || null;
        // "she" (or "he") is first the person already acting, the subject of the sentence before; only if that can't be
        // her, the newest person named who can be. Someone known to be the other is skipped.
        const want = sub.pronoun === 'she' ? 'f' : sub.pronoun === 'he' ? 'm' : null;
        if (actor && fits(actor, want)) return actor;
        for (let i = named.length - 1; i >= 0; i--) if (fits(named[i], want)) return named[i];
        return null;
    };
    // Read narration a sentence at a time: who its subject is (a pronoun means whoever is acting before it), then the
    // names it mentions. The subject becomes the one acting; a possessive or an object never does. Keeps, per stretch,
    // who acts in its last sentence, for the line after it.
    let acting = [];
    const read = (text) => {
        let last = null;
        for (const sentence of sentencesOf(text)) {
            const sub = subjectOf(sentence, names);
            const who = sub && !sub.user ? resolve(sub) : null;
            const found = names.find(sentence);
            for (const f of found) note(f.name);
            if (who && who !== names.user) { actor = who; note(who); }
            // No subject found, but someone in it does something ("At the window Benny lowers the phone"), or the player
            // is the subject and deals with someone ("You hand Ruth the folder"): who acts is no longer settled, so the
            // next "he" goes to the newest person named, as before. A bare possessive changes nothing.
            else if (!sub ? (found.some(f => actingMention(sentence, f)) || (found[0] && /^[\s*_~]*(?:the\s+)?$/i.test(sentence.slice(0, found[0].at))))
                : (sub.user || who === names.user) && found.some(f => !f.user && !ownsThing(sentence, f))) actor = null;
            last = who;
        }
        return last;
    };
    for (const segs of paragraphs) {
        let paraSpeaker = null;
        acting = [];
        for (let i = 0; i < segs.length; i++) {
            const s = segs[i];
            if (!s.quote) {
                acting[i] = read(s.text);
                continue;
            }
            if (isUser) { out.push({ speaker: names.user || null, how: 'player' }); continue; }
            const after = segs[i + 1] && !segs[i + 1].quote ? segs[i + 1].text : '';
            const before = segs[i - 1] && !segs[i - 1].quote ? segs[i - 1].text : '';
            let speaker = null, how = '';
            // 1. a speech tag right after the line: "...," Mara says / "..." she whispered / "...," says Mara
            const tag = new RegExp(`^[\\s,.!?…*_—–-]*(?:([A-Z][\\w'’-]*(?:\\s[A-Z][\\w'’-]*)?|he|she|they|you|I)\\s+(?:\\w+ly\\s+)?(?:${SPEECH})\\b|(they|you|I)\\s+(?:\\w+ly\\s+)?(?:${BASE})\\b|(?:${SPEECH})\\s+([A-Z][\\w'’-]*))`, 'i').exec(after);
            if (tag) {
                const word = tag[1] || tag[2] || tag[3];
                const hit = names.find(word)[0];
                if (hit && hit.at === 0) speaker = hit.name;
                else if (PRONOUN.test(word)) speaker = resolve({ pronoun: word.toLowerCase() });
                if (speaker) how = 'tag after';
            }
            // 2. a speech tag right before it: Ruth says, "..." / She adds: "..." (the words after the verb never run on
            // into another clause: in "Benny nods and Ruth says," the tag is Ruth's)
            if (!speaker) {
                const m = new RegExp(`(?:([A-Z][\\w'’-]*|he|she|they|you|I)\\s+(?:\\w+ly\\s+)?(?:${SPEECH})|\\b(they|you|I)\\s+(?:\\w+ly\\s+)?(?:${BASE}))(?:\\s+(?!(?:and|but|then|while|as)\\b)\\w+){0,3}[,:]?[\\s*_]*$`, 'i').exec(before);
                if (m) {
                    const subj = m[1] || m[2];
                    const hit = names.find(subj)[0];
                    speaker = hit && hit.at === 0 ? hit.name : (PRONOUN.test(subj) ? resolve({ pronoun: subj.toLowerCase() }) : null);
                    if (speaker) how = 'tag before';
                }
            }
            // 3. the action right before it, if someone is its subject: *Ruth taps the map.* "Basement."
            if (!speaker && before.trim() && acting[i - 1]) { speaker = acting[i - 1]; how = 'action before'; }
            // 4. an earlier line in the same paragraph: one speaker per paragraph, so an interrupted line keeps its color
            if (!speaker && paraSpeaker) { speaker = paraSpeaker; how = 'same paragraph'; }
            // 5. the action right after it: "Papers." The Warden holds out a hand.
            if (!speaker && after.trim() && i === segs.findIndex(x => x.quote)) {
                const sub = subjectOf(sentencesOf(after)[0] || '', names);
                if (sub && !sub.user) { speaker = resolve(sub); if (speaker) how = 'action after'; }
            }
            // A paragraph that is only a line, with no one named, stays uncolored: in tests, guessing it was the last
            // speaker going on was wrong 8 times in 19.
            if (speaker && names.user && speaker === names.user && !isUser) {
                // the reply wrote the player's words; keep that visible but never guess it
                if (!/tag/.test(how)) { speaker = null; how = ''; }
            }
            // whoever speaks is the one acting now, unless it is the player ("you" is never "she")
            if (speaker) { paraSpeaker = speaker; if (speaker !== names.user) actor = speaker; note(speaker); }
            out.push({ speaker, how: speaker ? how : 'unknown' });
        }
    }
    return out;
}

/** The color for a speaker, giving new speakers the next unused color. colors: { name: index }, changed in place. */
export function colorFor(name, colors, palette = PALETTE.dark) {
    if (!name) return null;
    if (colors[name] === undefined) {
        const used = new Set(Object.values(colors));
        let i = 0;
        while (used.has(i) && i < palette.length) i++;
        colors[name] = i < palette.length ? i : Object.keys(colors).length % palette.length;
    }
    return palette[colors[name] % palette.length];
}
