// Story switches: the Outrider presets' switches, shown like Chat Completion's toggles. Pure logic, no SillyTavern.
//
// A preset that has them carries a manifest at extensions.outrider: in its sampler preset on Text Completion, in the
// Chat Completion preset itself on Chat Completion:
//   { version, tier, options: [{ id, label, choices: [{ id, label, vars, amount_gen?, default?, tip? }] }] }   tip: the pill's tooltip
// Each choice names the global variables it sets ('' means unset). The preset reads them in {{if $name}} blocks in its
// post-history, after the chat, so a change never makes the model reread the story. A choice may also carry the reply
// length (SillyTavern's amount_gen) that suits it; it applies on Text Completion only.
//
// This file answers: which choice is current (read back from the variables, never remembered), what a click sets, and
// the reply length that goes with it. pieces/options.js does the SillyTavern side.

// What SillyTavern's $name shorthand can read (public/scripts/macros/engine/MacroLexer.js, MACRO_VARIABLE_SHORTHAND_PATTERN)
const VAR_NAME = /^[a-zA-Z](?:[\w-]*\w)?$/;
// SillyTavern's response length slider runs from 16 to 64K when unlocked (index.html #amount_gen, power-user.js)
const MIN_LENGTH = 16;
const MAX_LENGTH = 65536;

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const lengthOk = (n) => Number.isInteger(n) && n >= MIN_LENGTH && n <= MAX_LENGTH;

function readChoice(c) {
    if (!c || typeof c !== 'object') return null;
    const id = str(c.id), label = str(c.label);
    if (!id || !label || !c.vars || typeof c.vars !== 'object' || Array.isArray(c.vars)) return null;
    const vars = {};
    for (const [name, value] of Object.entries(c.vars)) {
        // a choice Tack can only half apply would be a different choice: drop it whole
        if (!VAR_NAME.test(name)) return null;
        if (value === null || value === undefined) vars[name] = '';
        else if (['string', 'number', 'boolean'].includes(typeof value)) vars[name] = String(value);
        else return null;
    }
    if (!Object.keys(vars).length) return null;
    const n = Number(c.amount_gen);
    const tip = typeof c.tip === 'string' && c.tip.trim() ? c.tip.trim().slice(0, 200) : null;
    return { id, label, vars, amount: c.amount_gen != null && lengthOk(n) ? n : null, marked: c.default === true, ...(tip ? { tip } : {}) };
}

function readOption(o) {
    if (!o || typeof o !== 'object') return null;
    const id = str(o.id), label = str(o.label);
    if (!id || !label) return null;
    const choices = [];
    for (const raw of Array.isArray(o.choices) ? o.choices : []) {
        const c = readChoice(raw);
        if (c && !choices.some(x => x.id === c.id)) choices.push(c);
    }
    if (choices.length < 2) return null;
    // A pick-one: a choice that leaves out one of the option's variables means it unset, so picking any choice gives
    // exactly that choice, whatever was picked before.
    const names = [...new Set(choices.flatMap(c => Object.keys(c.vars)))];
    for (const c of choices) for (const name of names) if (!Object.hasOwn(c.vars, name)) c.vars[name] = '';
    // One default: the one marked (the first, if several are), else the one that unsets everything, else the first
    const def = choices.find(c => c.marked) || choices.find(c => Object.values(c.vars).every(v => v === '')) || choices[0];
    return {
        id, label,
        help: str(o.help),
        choices: choices.map(({ marked: _marked, ...c }) => ({ ...c, isDefault: c.id === def.id })),
    };
}

/**
 * The manifest a preset carries at extensions.outrider, checked and tidied, or null when there is none Tack can use.
 * Options or choices Tack can't apply are left out; the rest still show.
 */
export function readManifest(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const options = [];
    for (const o of Array.isArray(raw.options) ? raw.options : []) {
        const opt = readOption(o);
        if (opt && !options.some(x => x.id === opt.id)) options.push(opt);
    }
    if (!options.length) return null;
    return { version: str(raw.version), tier: str(raw.tier), family: str(raw.family), options };
}

/**
 * A variable's value the way SillyTavern compares it: getglobalvar gives numbers back as numbers ("1" reads as 1), and
 * an unset variable reads as ''.
 */
export function sameValue(got, want) {
    const norm = (v) => {
        if (v === undefined || v === null) return '';
        const s = String(v);
        return s.trim() !== '' && !isNaN(Number(s)) ? String(Number(s)) : s;
    };
    return norm(got) === norm(want);
}

/** The choice whose variables all hold their values now, or null (the variables were set some other way). */
export function currentChoice(option, read) {
    return option.choices.find(c => Object.entries(c.vars).every(([name, value]) => sameValue(read(name), value))) || null;
}

/** optionId -> its current choice, or null. */
export function currentChoices(manifest, read) {
    return new Map(manifest.options.map(o => [o.id, currentChoice(o, read)]));
}

/** What picking a choice changes: only the variables that differ now. `unset` means delete the variable. */
export function changesFor(choice, read) {
    return Object.entries(choice.vars)
        .filter(([name, value]) => !sameValue(read(name), value))
        .map(([name, value]) => ({ name, value, unset: value === '' }));
}

/** Does this text read the variable, as {{if $name}} or {{getglobalvar::name}}? */
export function reads(text, name) {
    if (!VAR_NAME.test(name)) return false;
    return new RegExp(`\\$${name}(?![\\w-])|getglobalvar::${name}\\s*}}`).test(String(text || ''));
}

/**
 * The options whose variables the text sent after the chat actually reads, or null when it reads none of them. A switch
 * the prompt never reads would do nothing, so it isn't shown.
 */
export function readBy(manifest, text) {
    const options = manifest.options.filter(o => o.choices.some(c => Object.keys(c.vars).some(v => reads(text, v))));
    return options.length ? { ...manifest, options } : null;
}

/** The option that sets the reply length (its choices carry amount_gen), or null. */
export const lengthOption = (manifest) => manifest?.options.find(o => o.choices.some(c => c.amount)) || null;

/**
 * The reply length a choice sets, or null to leave it alone. The manifest's number wins. A default choice that has
 * none, in an option whose other choices have one, goes back to the preset's own (genamt).
 */
export function lengthFor(option, choice, genamt = 0) {
    if (!option || !choice) return null;
    if (choice.amount) return choice.amount;
    const own = Math.round(Number(genamt));
    return choice.isDefault && option.choices.some(c => c.amount) && lengthOk(own) ? own : null;
}

/**
 * After the player selects the preset again (SillyTavern then resets the reply length to the preset's own), the length
 * the current choice needs, or null. A default choice keeps the preset's own, so it needs nothing.
 */
export function lengthToKeep(manifest, read) {
    const o = lengthOption(manifest);
    const c = o && currentChoice(o, read);
    return c && !c.isDefault ? lengthFor(o, c) : null;
}

// ---------- the panel's words ----------

/** "a", "a and b", "a, b, and c" */
export function listWords(parts) {
    if (parts.length < 2) return parts.join('');
    if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
    return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}

/** The status line: one short sentence. */
export function summary(manifest, current) {
    const parts = [];
    for (const o of manifest.options) {
        const c = current.get(o.id);
        if (!c) parts.push(`${o.label} (custom)`);
        else if (!c.isDefault) parts.push(`${o.label} (${c.label})`);
    }
    return parts.length ? `Changed: ${listWords(parts)}.` : "Using the preset's defaults.";
}

/**
 * Why none of the switches would reach the model, as the status line. `after` is what SillyTavern sends after the chat:
 * { off } when the System Prompt switch is off (on Chat Completion, { off, cc } when the preset's Post-History
 * Instructions prompt is), { above, cc } when that prompt sits above the chat, { card } when the card's own post-history
 * instructions replace the preset's ({ card, group } when every character in the group has some).
 */
export function unreadLine(after) {
    if (after?.off) return after.cc
        ? "These do nothing while the preset's Post-History Instructions prompt is off."
        : "These do nothing while SillyTavern's System Prompt switch is off.";
    if (after?.above) return "Your Post-History Instructions prompt is above the chat, so changing these would make the AI reread the story.";
    if (after?.card) return after.group
        ? "Each character in this group has their own post-history instructions, which replace the preset's, so these do nothing here."
        : "This card's own post-history instructions replace the preset's, so these do nothing here.";
    return after?.cc
        ? "Your Post-History Instructions prompt doesn't read these switches, but Outrider's does."
        : "Your system prompt doesn't read these switches, but Outrider's does.";
}

/** Added to the status line when only some characters in a group replace the preset's post-history instructions. */
export const someCardsLine = () => "Some characters in this group have their own post-history instructions, so these do nothing on their turns.";

/** Anything changed from the preset's defaults? */
export const changed = (manifest, current) => manifest.options.some(o => !current.get(o.id)?.isDefault);

// One sentence for each option Tack knows. A manifest's own `help` wins; an option Tack doesn't know gets none.
const HELP = {
    // sizes: Tack sets the response length for this connection (Text Completion only)
    length: (o, { sizes = true } = {}) => (sizes && o.choices.some(c => c.amount)
        ? "How long the AI's replies are, with SillyTavern's response length set to match."
        : "How long the AI's replies are."),
    view: () => 'The point of view and tense the AI writes in, where the default keeps what the chat already uses.',
    thoughts: () => "Lets the reader into the other characters' heads, while your character's thoughts stay yours.",
    narration: () => 'How the AI marks narration: all in italics, or plain text with only thoughts in italics.',
    colors: (_o, { colorsOn = true } = {}) => (colorsOn
        ? "Asks the AI to tag each spoken line with its speaker's color and tone, though Tack colors lines without it."
        : "Asks the AI to tag each spoken line with its speaker's color and tone."),
};

/** The help sentence for an option. colorsOn: Tack's Colors part is coloring lines. sizes: Tack sets the response length. */
export function helpFor(option, facts = {}) {
    if (option.help) return option.help;
    return HELP[option.id]?.(option, facts) || '';
}

// ---------- how long a reply takes ----------

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

/**
 * Tokens written per second, from KoboldCpp's counters for the last reply (/api/extra/perf: last_eval seconds,
 * last_token_count tokens) or from core/suzuka.js readPerf's names for them. Null when unknown or too short to trust.
 */
export function writeRate(perf) {
    if (!perf || typeof perf !== 'object') return null;
    const seconds = num(perf.last_eval) ?? num(perf.last_eval_time) ?? num(perf.writeSeconds);
    const tokens = num(perf.last_token_count) ?? num(perf.written);
    if (!(seconds > 0.2) || !(tokens >= 16)) return null;
    const rate = tokens / seconds;
    return rate > 0.1 && rate < 10000 ? rate : null;
}

/** "about 45 seconds", "about a minute", "about 3 minutes", or '' when unknown. */
export function waitWords(tokens, rate) {
    if (!(tokens > 0) || !(rate > 0)) return '';
    const s = tokens / rate;
    if (s < 55) return `about ${Math.max(5, Math.round(s / 5) * 5)} seconds`;
    if (s < 90) return 'about a minute';
    return `about ${Math.round(s / 60)} minutes`;
}

/** The line under the Replies chips: the longest a reply takes to write at the measured speed. */
export function waitLine(tokens, rate) {
    const w = waitWords(tokens, rate);
    return w ? `Writing a reply can take up to ${w} at your speed.` : '';
}
