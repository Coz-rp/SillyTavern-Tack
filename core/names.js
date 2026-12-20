// How Tack tells people apart by name. Pure, so Scene, Memory, and Colors share one rule.
//
// A title never names a person by itself: "Captain Smith" and "Captain Jones" are two people, and so are "Mara Voss"
// and "Mara Kent". A shorter name matches a longer one only when all its words are in it ("Mara" or "Voss" for
// "Mara Voss", "Smith" for "Captain Smith"), and a match counts only when exactly one person fits.

const TITLES = new Set([
    'the', 'a', 'an',
    'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'doctor', 'prof', 'professor', 'sir', 'dame', 'lady', 'lord', 'madam', 'madame',
    'master', 'mistress', 'captain', 'capt', 'commander', 'lieutenant', 'lt', 'sergeant', 'sgt', 'officer', 'detective',
    'agent', 'general', 'colonel', 'major', 'corporal', 'admiral', 'chief', 'coach', 'nurse', 'judge', 'mayor', 'senator',
    'principal', 'headmaster', 'headmistress', 'father', 'mother', 'sister', 'brother', 'aunt', 'uncle', 'saint', 'st',
    'reverend', 'rev', 'pastor', 'king', 'queen', 'prince', 'princess', 'duke', 'duchess', 'count', 'countess', 'baron',
    'baroness', 'emperor', 'empress', 'deputy', 'sheriff', 'private', 'ensign',
]);

const wordsOf = (name) => String(name || '').toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter(Boolean);

/** The words that pick a person out: the name's words without titles. A name that is only a title keeps it ("the Captain"). */
export function nameWords(name) {
    const all = wordsOf(name);
    const real = all.filter(w => !TITLES.has(w));
    return real.length ? real : all.filter(w => !['the', 'a', 'an'].includes(w));
}

/** Is the word a title or an article, never a name by itself? */
export const isTitle = (word) => TITLES.has(String(word || '').toLowerCase());

/** Are a and b the same person? The same name, or every real word of the shorter one is in the longer one. */
export function sameName(a, b) {
    const la = String(a || '').trim().toLowerCase(), lb = String(b || '').trim().toLowerCase();
    if (!la || !lb) return false;
    if (la === lb) return true;
    const wa = nameWords(a), wb = nameWords(b);
    if (!wa.length || !wb.length) return false;
    const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
    // a title alone ("Captain") never stands in for a named person ("Captain Smith")
    if (short.every(isTitle) && !long.every(isTitle)) return false;
    return short.every(w => long.includes(w));
}

/** The one name in `names` that is the same person as `who`, or null when none is, or more than one could be. */
export function matchOne(names, who) {
    const fits = [...new Set(names.filter(Boolean).filter(n => sameName(n, who)))];
    return fits.length === 1 ? fits[0] : null;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does the text mention this person: one of the name's real words, as a whole word? */
export function mentions(name, text) {
    const t = String(text || '').toLowerCase();
    return nameWords(name).some(w => new RegExp(`(?<![\\p{L}\\p{N}'])${esc(w)}(?![\\p{L}\\p{N}])`, 'u').test(t));
}
