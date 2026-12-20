import { sentEffort, refusesNoThinking, TEMPLATE_FAMILIES, familyRow, isFixedTokenizer, TOKENIZERS, TIER, OUTRIDER } from './rules.js';
// Suzuka's pure logic: no SillyTavern, no DOM, so Node can test it.
//
// Speed: a local backend keeps what it read last turn and only rereads from the first place the new prompt differs.
// diagnose() finds that place and explain() says, in plain words, what put it there.
//
// Setup: what format the loaded model was trained on (read from its own chat template, with its file name as a
// fallback), what SillyTavern is set to, the checks that compare the two, and the plan "Set up for this model" carries
// out. The facts behind every check are in rules.js.

/** Rough tokens from characters, at a measured characters-per-token rate when there is one. */
export const CHARS_PER_TOKEN = 3.6;
export const roughTokens = (chars, rate = CHARS_PER_TOKEN) => Math.round(chars / (rate > 0 ? rate : CHARS_PER_TOKEN));

/** Length of the shared start of two strings. */
export function commonPrefix(a, b) {
    const n = Math.min(a.length, b.length);
    let lo = 0;
    // strings are usually identical for tens of thousands of characters: compare in blocks first
    while (lo + 1024 <= n && a.slice(lo, lo + 1024) === b.slice(lo, lo + 1024)) lo += 1024;
    while (lo < n && a.charCodeAt(lo) === b.charCodeAt(lo)) lo++;
    return lo;
}

/**
 * A snapshot is what SillyTavern sent on one turn:
 * { prompt, story, parts: {name: text}, messages: [{text, injected: [text], inj}], injections: {key: text}, char, type }
 * `story` is the block before the chat (system prompt, card, lorebook); `parts` are the pieces inside it.
 * `inj` marks a message SillyTavern made out of text placed at a depth (Text Completion: an Author's Note or a lorebook
 * entry at depth becomes a narrator message of its own, flagged `injected` in finalMesSend).
 */

/** Where each named part sits inside the story block. Parts that are empty or not found are left out. */
export function locateParts(story, parts) {
    const found = [];
    for (const [name, text] of Object.entries(parts || {})) {
        const t = (text || '').trim();
        if (t.length < 8) continue;
        const at = story.indexOf(t);
        if (at >= 0) found.push({ name, start: at, end: at + t.length });
    }
    return found.sort((x, y) => x.start - y.start);
}

/** Start offset of every chat message inside the prompt, by walking the messages in order. */
export function locateMessages(prompt, messages, from = 0) {
    const spans = [];
    let cursor = from;
    for (let i = 0; i < messages.length; i++) {
        const whole = (messages[i].injected || []).join('') + messages[i].text;
        const at = whole ? prompt.indexOf(whole, cursor) : -1;
        if (at < 0) { spans.push(null); continue; }
        spans.push({ index: i, start: at, end: at + whole.length, textStart: at + whole.length - messages[i].text.length });
        cursor = at + whole.length;
    }
    return spans;
}

const PART_CAUSES = {
    worldInfoBefore: 'lore_before',
    worldInfoAfter: 'lore_after',
    description: 'card',
    personality: 'card',
    scenario: 'card',
    persona: 'persona',
    main: 'system',
    mesExamples: 'examples',
};

/** The key of the placed text a message holds, looked up in one or more { key: text } lists. */
function injectionKey(text, ...lists) {
    const s = String(text || '');
    for (const list of lists) {
        const hit = Object.entries(list || {}).find(([, v]) => v && s.includes(String(v).trim().slice(0, 60)));
        if (hit) return hit[0];
    }
    return null;
}

/**
 * Compare this turn's snapshot with the last one.
 * Returns null when there is nothing to compare, otherwise:
 * { at, total, rereadChars, cause, detail, fromEnd, wasted }
 *   at          first character that differs
 *   rereadChars characters from there to the end of the new prompt
 *   cause       a key of CAUSES
 *   fromEnd     how many chat messages from the end the difference sits (chat causes only)
 *   wasted      true when the reread reaches further back than new text alone would explain
 * opts: { tailMessages, group, contextTokens, responseTokens, charsPerToken }
 */
export function diagnose(prev, cur, opts = {}) {
    if (!prev || !cur || !prev.prompt || !cur.prompt) return null;
    const tailMessages = opts.tailMessages ?? 6;      // new reply + new message + text other tools keep near the end
    const at = commonPrefix(prev.prompt, cur.prompt);
    const total = cur.prompt.length;
    const base = { at, total, rereadChars: total - at };

    if (at >= total) return { ...base, cause: 'same', wasted: false };

    // The block before the chat is everything up to the first chat message we can find. SillyTavern wraps the story
    // string in the template's marks, so the block is located by where the chat starts, not by matching the story text.
    const spans = locateMessages(cur.prompt, cur.messages || [], 0);
    const live = spans.filter(Boolean);
    const storyEnd = live.length ? live[0].start : total;
    const head = cur.prompt.slice(0, storyEnd);

    // 1. the difference is in the block before the chat
    if (at < storyEnd) {
        if (prev.char && cur.char && prev.char !== cur.char) {
            return { ...base, cause: opts.group ? 'group_swap' : 'card_switch', detail: cur.char, wasted: true };
        }
        // Which named piece is not the same as last turn? A lorebook entry that switched off is simply gone from this
        // turn's prompt, so position alone would blame whatever now sits there. Compare the pieces themselves first.
        const norm = (t) => String(t || '').trim();
        const prevHead = prev.prompt.slice(0, Math.max(at, 0) + 20000);
        const changed = Object.keys({ ...(prev.parts || {}), ...(cur.parts || {}) })
            .filter(name => norm(prev.parts?.[name]) !== norm(cur.parts?.[name]))
            .map(name => {
                const inCur = norm(cur.parts?.[name]) ? head.indexOf(norm(cur.parts[name])) : -1;
                const inPrev = norm(prev.parts?.[name]) ? prevHead.indexOf(norm(prev.parts[name])) : -1;
                return { name, pos: inCur >= 0 ? inCur : inPrev };
            })
            .filter(p => p.pos >= 0)
            .sort((x, y) => x.pos - y.pos);
        let hit = changed[0];
        if (!hit) {
            const parts = locateParts(head, cur.parts);
            hit = parts.find(p => at >= p.start && at < p.end) || [...parts].reverse().find(p => at >= p.end) || parts[0];
        }
        const cause = hit ? (PART_CAUSES[hit.name] || 'story') : 'story';
        return { ...base, cause, detail: hit?.name, wasted: true };
    }

    // 2. the difference is in the chat
    const hitSpan = live.find(s => at >= s.start && at < s.end) || live.find(s => at < s.start);
    const count = (cur.messages || []).length;
    const fromEnd = hitSpan ? count - hitSpan.index : 0;

    if (!hitSpan || fromEnd <= tailMessages) {
        // only the end moved: the cheap, normal case
        return { ...base, cause: 'tail', fromEnd, wasted: false };
    }

    // the oldest message fell off: the first message we sent last turn is gone from this turn
    const prevFirst = (prev.messages || [])[0]?.text;
    const curFirst = (cur.messages || [])[0]?.text;
    if (prevFirst && curFirst && prevFirst !== curFirst && hitSpan.index === 0
        && !(cur.messages || []).some(m => m.text === prevFirst)) {
        // Is the prompt really up against the limit? If not, the old messages were taken out by something else
        // (hidden by hand, or by an extension that summarizes and hides). The rate is the measured one when there is.
        const room = opts.contextTokens ? opts.contextTokens - (opts.responseTokens || 0) : 0;
        const full = !room || roughTokens(total, opts.charsPerToken) >= room * 0.8;
        return { ...base, cause: full ? 'context_full' : 'messages_hidden', fromEnd, wasted: true };
    }

    // text another tool placed inside the chat, at this message
    if (at < hitSpan.textStart) {
        return { ...base, cause: 'injection', detail: injectionKey(cur.prompt.slice(hitSpan.start, hitSpan.textStart), cur.injections), fromEnd, wasted: true };
    }
    // Text Completion: text placed at a depth is a message of its own. Either it changed where it sits, or it moved on
    // and left the message after it as the first difference: last turn, the text at this point was the placed text.
    const curMsg = cur.messages[hitSpan.index];
    if (curMsg?.inj) {
        return { ...base, cause: 'injection', detail: injectionKey(curMsg.text, cur.injections, prev.injections), fromEnd, wasted: true };
    }
    const prevSpans = locateMessages(prev.prompt, prev.messages || [], 0).filter(Boolean);
    const prevHit = prevSpans.find(s => at >= s.start && at < s.end);
    const prevMsg = prevHit ? prev.messages[prevHit.index] : null;
    if (prevMsg?.inj) {
        return { ...base, cause: 'injection', detail: injectionKey(prevMsg.text, prev.injections, cur.injections), fromEnd, wasted: true };
    }
    // Chat Completion: an injection that was here last turn and has moved on leaves the message itself as the first difference
    const prevHadInjectionHere = (prev.messages || []).some(m => m.text === curMsg.text && (m.injected || []).length);
    if (prevHadInjectionHere) {
        // it now sits at a later message: name it from there
        const moved = cur.messages.slice(hitSpan.index).find(m => (m.injected || []).length);
        return { ...base, cause: 'injection', detail: moved ? injectionKey(moved.injected.join(''), cur.injections) : null, fromEnd, wasted: true };
    }

    // an old message is not where it was: edited, deleted, or shuffled by retrieval
    const prevIndex = (prev.messages || []).findIndex(m => m.text === curMsg.text);
    if (prevIndex >= 0) return { ...base, cause: 'reorder', fromEnd, wasted: true };
    return { ...base, cause: 'old_message_changed', fromEnd, wasted: true };
}

/**
 * Names SillyTavern, common extensions, and Tack use for text they place in the prompt. The prefixes cover numbered
 * keys (SillyTavern's constants.js inject_ids: DEPTH_PROMPT_n, customDepthWI_depth_role).
 */
export const INJECTION_NAMES = {
    '2_floating_prompt': "the Author's Note",
    '1_memory': 'Summarize',
    '3_vectors': 'Vector Storage (chat)',
    '4_vectors_data_bank': 'Vector Storage (Data Bank)',
    'chromadb': 'Smart Context',
    'DEPTH_PROMPT': "the card's character note",
    'PERSONA_DESCRIPTION': 'the persona description',
    'customDepthWI': 'a lorebook entry placed in the chat',
    'customWIOutlet': 'a lorebook entry',
    'tack_symboli': "Tack's scene sheet",
    'tack_mcqueen': "Tack's memory recall",
    'tack_golshi': "Tack's swipe note",
};

export function injectionName(key) {
    if (!key) return 'another extension';
    if (INJECTION_NAMES[key]) return INJECTION_NAMES[key];
    const hit = Object.keys(INJECTION_NAMES).find(k => key.startsWith(k));
    return hit ? INJECTION_NAMES[hit] : 'another extension';
}

/**
 * What a change costs, in words. A local model rereads from the first change. A cloud model billed per token pays in
 * full for everything from the first change; what comes before it can come from the provider's cache, but only some
 * routes cache at all (OpenRouter and Custom need cache markers for Claude), so it is "could". A subscription host
 * has no per-token bill: a reread costs time there, not money.
 */
const WORDS = {
    local: {
        after: 'the AI had to reread everything after it',
        chat: 'the AI had to reread the whole chat',
        all: 'the AI had to reread everything',
        every: 'makes the AI reread everything',
        once: 'the AI reread the chat this once. The next replies are fast again',
        same: 'Nothing changed, so nothing was reread.',
        tail: 'Only the new messages were read. That\'s the fast case.',
        full: 'makes the AI reread everything each time',
        switched: 'so the AI read everything fresh',
    },
    tokens: {
        after: 'everything after it was billed at full price',
        chat: 'the whole chat was billed at full price',
        all: 'everything was billed at full price',
        every: 'bills everything at full price',
        once: 'the whole chat was billed at full price this once. The next replies can be cheaper again',
        same: 'Nothing changed.',
        tail: 'Only the new messages were billed at full price. The rest could come from the provider\'s cache, which costs less.',
        full: 'so everything is billed at full price each time',
        switched: 'so everything was billed at full price',
    },
    subscription: {
        after: 'the host had to read everything after it again',
        chat: 'the host had to read the whole chat again',
        all: 'the host had to read everything again',
        every: 'makes the host read everything again',
        once: 'the host read the chat again this once. The next replies are quicker again',
        same: 'Nothing changed.',
        tail: 'Only the new messages were new to the host. That\'s the quick case.',
        full: 'makes the host read everything again each time',
        switched: 'so the host read everything fresh',
    },
};

/** Plain sentences for each cause. `fix` names a fix the extension can offer; null means steps only. */
export const CAUSES = {
    same: { ok: true, say: (d, w) => w.same },
    tail: { ok: true, say: (d, w) => w.tail },
    lore_before: {
        say: (d, w) => `A lorebook entry placed before the character card switched on, off, or changed, so ${w.after}.`,
        tip: 'Set those entries to sit after the card ("↓Char"), or deeper in the chat, so a change costs less.',
    },
    lore_after: {
        say: (d, w) => `A lorebook entry placed after the character card switched on, off, or changed, so ${w.chat}.`,
        tip: 'Entries that switch on and off cost this each time they do. Constant entries, or entries placed at a depth in the chat, do not.',
    },
    card: { say: (d, w) => `The character card text changed, so ${w.after}.`, tip: 'This is expected right after editing a card. If it happens every turn, something in the card changes each turn (a random or time macro).' },
    persona: { say: (d, w) => `Your persona description changed, so ${w.after}.` },
    system: {
        say: (d, w) => `The system prompt changed, so ${w.all}.`,
        tip: 'A macro that changes each turn (random picks, the time or date) in the system prompt forces this every turn.',
    },
    examples: { say: (d, w) => `The example messages changed, so ${w.chat}.` },
    story: {
        say: (d, w) => `Something before the chat changed, so ${w.chat}.`,
        tip: 'The usual causes: a lorebook entry switching on or off, a random pick or the time in a block before the chat, or an edited card.',
    },
    group_swap: {
        say: (d, w) => `This group chat swaps in a different character card for each speaker (now ${d.detail}), so every change of speaker ${w.every}.`,
        tip: 'Group setting "Join character cards" keeps every card in the prompt, so only new text is new.',
        fix: 'group_join',
    },
    card_switch: { ok: true, say: (d, w) => `A different character is speaking, ${w.switched}. This is expected after switching chats.` },
    context_full: {
        say: (d, w) => `The chat fills the context, so the oldest message drops off each turn and ${w.full}.`,
        tip: 'Tack\'s Memory fixes this: it moves old messages out in one big block, so the replies after it stay fast. A larger context only delays it.',
    },
    messages_hidden: {
        say: (d, w) => `Old messages were taken out while there was still room, so ${w.chat}.`,
        tip: 'Something hid them: you, by hand, or an extension that summarizes and hides. A tool that hides a few messages every turn causes this every turn; hiding a large block at once costs it once.',
    },
    memory_cut: { ok: true, say: (d, w) => `Tack cut a block of old messages and wrote its chapter, so ${w.once}.` },
    side_request: {
        say: (d) => `${d.detail || 'Another extension'} asked the model something between your turns, so this turn reread everything.`,
        tip: 'A local backend holds one prompt at a time, so a separate request replaces the chat it had read. Tools that summarize or track with separate requests do this on every turn they run. Running them less often, or on a different connection, avoids it.',
    },
    injection: {
        say: (d, w) => `Text from ${injectionName(d.detail)} sits ${d.fromEnd} messages back in the chat and changed, so ${w.after}.`,
        tip: 'Text that changes every turn costs least at the very end of the chat (depth 0 to 2).',
    },
    reorder: {
        say: (d, w) => `Text in the middle of the chat, ${d.fromEnd} messages back, was moved or inserted, so ${w.after}.`,
        tip: 'This comes from a summary block kept at a fixed distance from the end, which moves every turn, or from Vector Storage pulling old messages back out of order.',
        fix: 'vectors_off',
    },
    old_message_changed: { ok: true, say: (d, w) => `A message ${d.fromEnd} back in the chat was edited or removed, so ${w.after}.` },
};

/** billing: 'local', 'tokens' (a cloud model billed per token), or 'subscription'. `cloud: true` is 'tokens'. */
export function explain(d, { cloud = false, billing = null } = {}) {
    if (!d) return null;
    const c = CAUSES[d.cause] || CAUSES.story;
    const words = WORDS[billing || (cloud ? 'tokens' : 'local')] || WORDS.local;
    return { cause: d.cause, ok: !!c.ok || !d.wasted, text: c.say(d, words), tip: c.tip || null, fix: c.fix || null };
}

// ---------- the model's format ----------

const has = (t, s) => t.includes(s) || t.includes(s.replace(/\n/g, '\\n'));

/** The template's generation branch: what it writes where the reply starts (after its last add_generation_prompt). */
export function genBranch(text) {
    const t = String(text || '');
    const at = t.lastIndexOf('add_generation_prompt');
    return at < 0 ? '' : t.slice(at);
}

const OPENS_THINKING = /<think>|<\|channel>thought|<\|channel\|>analysis|\[THINK\]/;
const DEFAULT_OFF = /enable_thinking\s*\|\s*default\(\s*false\s*\)/;

/**
 * How the model thinks, from its template:
 *   'never'        its template never starts a reply with thinking
 *   'when_asked'   it thinks only when asked (Gemma 4: thinking is off unless enable_thinking is set)
 *   'unless_told'  it thinks unless told not to (Qwen 3 hybrids, GLM-4.5 and later)
 *   'always'       its template opens a thinking block with no way to switch it off (R1 distills, Qwen3 2507 Thinking)
 */
export function thinkingClass(text, row = familyRow(familyOfChatTemplate(text)?.family)) {
    const t = String(text || '');
    if (row?.thinking) return row.thinking;
    const gen = genBranch(t);
    const literal = (row?.noThinking || []).some(n => has(gen, n.find));
    if (literal) return DEFAULT_OFF.test(t) ? 'when_asked' : 'unless_told';
    if (!OPENS_THINKING.test(gen)) return 'never';
    if (!/enable_thinking/.test(gen)) return 'always';
    return DEFAULT_OFF.test(t) ? 'when_asked' : 'unless_told';
}

/** The empty thinking block this template starts a reply with when thinking is off, or '' when it has none. */
export function noThinkingStart(text, row = familyRow(familyOfChatTemplate(text)?.family)) {
    const gen = genBranch(text);
    return (row?.noThinking || []).find(n => has(gen, n.find))?.start || '';
}

/** Which row of the format table a chat template belongs to, or null. */
export function familyOfChatTemplate(text) {
    const t = String(text || '');
    if (t.length < 20) return null;
    return TEMPLATE_FAMILIES.find(r => { try { return r.test(t); } catch { return false; } }) || null;
}

/**
 * Everything the model's own chat template says, or null when Tack doesn't know the format:
 * { family, label, short, instruct, context, reasoning, cue, noThinking, thinking, tokenizer, from: 'template' }
 */
export function classifyTemplate(text) {
    const t = String(text || '');
    const row = familyOfChatTemplate(t);
    if (!row) return null;
    const qwen = row.family === 'chatml' && (has(t, '<think>') || /enable_thinking/.test(t));
    return {
        family: row.family, label: row.label, short: qwen ? 'Qwen' : row.short,
        instruct: row.instruct, context: row.context,
        reasoning: typeof row.reasoning === 'function' ? row.reasoning(t) : row.reasoning,
        cue: row.cue || '', noThinking: noThinkingStart(t, row), thinking: thinkingClass(t, row),
        tokenizer: row.tokenizer ?? null, from: 'template',
    };
}

/**
 * Which prompt format a model file belongs to, from its name: the fallback when the backend doesn't hand out the
 * model's template. Finetune names come from their authors' pages and the community threads the 1.1 research read.
 * Evidence from a name is only ever a tip.
 */
export const FAMILIES = [
    // "nemo" but not "Nemotron": NVIDIA's Nemotron 49B and 70B are Llama 3 models (SillyTavern chat-templates.js:19-22)
    { family: 'mistral-v3-tekken', label: 'Mistral V3-Tekken', test: /rocinante|mistral-nemo|nemo(?!tron)(?!.*mag[-_ ]?mell)/i },
    { family: 'chatml', label: 'ChatML', test: /mag[-_ ]?mell|qwen|chatml|hemmingway/i },
    // Skyfall 31B is an upscale of Mistral Small (tests/suzuka.mjs keeps its case)
    { family: 'mistral-v7-tekken', label: 'Mistral V7-Tekken', test: /cydonia|magidonia|skyfall|mistral-small|magistral|ministral/i },
    { family: 'llama3', label: 'Llama 3', test: /stheno|anubis|lunaris|llama-?3|l3[-_.]|nemotron-(super|ultra|70b)/i },
    // "orion" alone is a common word in model names: only with a Gemma 4 size (tack-audit M4)
    { family: 'gemma4', label: 'Gemma 4', test: /gemma-?4|artemis|orion(?=.*(?:^|[^0-9])(?:31|26|12)b)|glistening|shadow[-_ ]?siren|styletune|tutu|g4[-_]|gembrain|mero-?mero|spectre|irrlicht|boulesis|gemstrike|heimdallr|garnet|gemsicle/i },
    { family: 'gemma3', label: 'Gemma 3', test: /gemma-?3/i },
];

export function familyOfModel(name) {
    const n = String(name || '');
    // Mag-Mell is built on Nemo but uses ChatML, so ChatML names are checked before plain "nemo"
    if (/mag[-_ ]?mell/i.test(n)) return FAMILIES[1];
    // R1 distills of Qwen and Llama use DeepSeek's format, whatever the base's name says
    if (/deepseek-r1-distill/i.test(n)) return null;
    return FAMILIES.find(f => f.test.test(n)) || null;
}

/**
 * The model's size from its file name, in billions: { total, active, effective }. "26B-A4B" is a mixture of experts
 * with 4B active; Gemma's "E4B" is an effective size. null where the name doesn't say.
 */
export function sizeOfModel(name) {
    const n = String(name || '').replace(/^.*[\\/]/, '');
    const num = (m) => (m ? Number(m[1]) : null);
    const active = num(n.match(/(?:^|[^a-z0-9])a(\d+(?:\.\d+)?)b(?![a-z0-9])/i));
    const effective = num(n.match(/(?:^|[^a-z0-9])e(\d+(?:\.\d+)?)b(?![a-z0-9])/i));
    const total = num(n.match(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/i));
    return { total, active, effective };
}

/** Which format an instruct template in SillyTavern writes, from the marks it puts around a turn. */
export function familyOfTemplate(instruct) {
    if (!instruct) return null;
    const seq = `${instruct.input_sequence || ''}${instruct.output_sequence || ''}${instruct.last_output_sequence || ''}`;
    const sys = `${instruct.system_sequence || ''}${instruct.story_string_prefix || ''}`;
    if (seq.includes('<|turn>')) return 'gemma4';
    if (seq.includes('<start_of_turn>')) return 'gemma3';
    if (seq.includes('<|header_start|>')) return 'llama4';
    if (seq.includes('<|start_header_id|>')) return 'llama3';
    if (seq.includes('<|start|>') && seq.includes('<|channel|>')) return 'harmony';
    if (seq.includes('<|im_user|>') || seq.includes('<|im_assistant|>')) return 'moonshot';
    if (seq.includes('<|im_start|>')) return 'chatml';
    if (seq.includes('<｜User｜>') || seq.includes('<｜Assistant｜>')) return 'deepseek';
    if (seq.includes('<|user|>') || seq.includes('<|assistant|>')) return 'glm4';
    if (seq.includes('[INST]')) {
        const spaced = /\[INST\] /.test(instruct.input_sequence || '');
        if (sys.includes('[SYSTEM_PROMPT]')) return spaced ? 'mistral-v7' : 'mistral-v7-tekken';
        return spaced ? 'mistral-v2' : 'mistral-v3-tekken';
    }
    return null;
}

const CLOSE = [['mistral-v7', 'mistral-v7-tekken'], ['mistral-v2', 'mistral-v3-tekken']];
/** 'same', 'close' (the same turns with different spaces), or 'different'. */
export function formatMatch(model, st) {
    if (!model || !st) return 'different';
    if (model === st) return 'same';
    return CLOSE.some(([a, b]) => (a === model && b === st) || (b === model && a === st)) ? 'close' : 'different';
}
const labelOf = (family) => familyRow(family)?.label || FAMILIES.find(f => f.family === family)?.label || null;
const isMistral = (family) => String(family || '').startsWith('mistral');

// Models that think before they answer on cloud connections. Their thinking counts against the reply length.
const THINKS = /gemini-(2\.5-pro|[3-9])|gpt-5|o[134]-|deepseek-r|deepseek-v[4-9]|glm-[5-9]|kimi-k[2-9]|qwen-?3/i;
// Claude thinks only when asked. On Auto, SillyTavern asks for no thinking on its own Claude connection
// (src/prompt-converters.js calculateClaudeBudgetTokens returns null) and sends no reasoning to OpenRouter, but
// OpenRouter makes reasoning mandatory for Claude (rules.js openrouter_refuses_none).
const THINKS_WHEN_ASKED = /claude-(opus|sonnet|fable)/i;

const n0 = (x) => Math.round(x).toLocaleString('en-US');

/**
 * Check a plain description of the setup. Returns findings: { id, level: 'bad' | 'warn' | 'tip', text, tip, fix, fix2 }.
 * setup, for both kinds of connection: { api, model, presetName, presetHasScripts, presetScriptsAllowed, group,
 *   groupMode, vectorsChat, temperature }
 * Text Completion adds: { backend, instructOn, syspromptOn, instruct, contextST, contextBackend,
 *   template      what the model's own chat template says (classifyTemplate), or null
 *   nameFamily    what its file name says (familyOfModel), used only when there is no template
 *   tier          the Outrider tier in use: 'heavy', 'small', 'mistral', or null (not Outrider)
 *   syspromptName, postHistory (the system prompt has post-history text)
 *   card          { system, postHistory }: the card brings its own, without {{original}}
 *   preferPrompt, preferJailbreak    SillyTavern's "Prefer Char. Prompt" and "Prefer Char. Instructions"
 *   phraseBans    quoted phrases the sampler preset bans, when they are being sent
 *   fit           Memory's measurement of the room ({ exchanges, overhead, exchange, works }), or null
 *   rules         sizes of Outrider's prompts in characters ({ heavy, small, heavyAfter, smallAfter, smallReply }), or null
 *   charsPerToken the measured rate, or 0
 *   reread        { seconds, tail }: KoboldCpp's time to read the last prompt, and whether only its end was new }
 * Chat Completion adds: { source, replyLength, systemAfterChat, reasoningEffort, showThoughts }
 */
export function checkSetup(s) {
    const out = [];
    if (s.api !== 'textgenerationwebui' && s.api !== 'openai') {
        out.push({ id: 'unsupported', level: 'tip', text: 'Tack works with Text Completion and Chat Completion connections. This one is neither, so Tack is resting.' });
        return out;
    }
    if (s.api === 'textgenerationwebui') {
        if (!s.instructOn) out.push({ id: 'instruct_off', level: 'bad', text: 'Instruct Mode is off, so the model is not getting its turn format.', fix: 'instruct_on' });
        if (!s.syspromptOn) out.push({ id: 'sysprompt_off', level: 'bad', text: 'The System Prompt switch is off, so your system prompt is not being sent.', fix: 'sysprompt_on' });

        // the format: from the model's template when the backend hands it out, else from the file name (a tip only)
        const st = familyOfTemplate(s.instruct);
        const writing = labelOf(st) || 'a different format';
        // without a template, the name is the only evidence (given, or read from the model name)
        const nameFamily = s.template ? null : 'nameFamily' in s ? s.nameFamily : familyOfModel(s.model);
        if (s.instructOn && s.template?.family) {
            const m = formatMatch(s.template.family, st);
            if (m === 'different') {
                out.push({
                    id: 'template_mismatch', level: 'bad',
                    text: `This model's template is ${s.template.label}, but SillyTavern is writing ${writing}.`,
                    tip: `A wrong format is the most common reason a model seems broken. "Fix it" picks SillyTavern's ${s.template.instruct} templates.`,
                    fix: 'use_templates',
                });
            } else if (m === 'close') {
                out.push({
                    id: 'template_close', level: 'warn',
                    text: `This model's template is ${s.template.label}, and SillyTavern is writing ${writing}, which puts spaces in different places.`,
                    tip: `"Fix it" picks SillyTavern's ${s.template.instruct} templates, which match the model's.`,
                    fix: 'use_templates',
                });
            }
        } else if (s.instructOn && nameFamily) {
            if (formatMatch(nameFamily.family, st) === 'different') {
                out.push({
                    id: 'template_mismatch', level: 'tip',
                    text: `From its name, this looks like a ${nameFamily.label} model, but SillyTavern is writing ${writing}.`,
                    tip: `Names can mislead, so this is only a hint. If replies look broken, "Fix it" picks SillyTavern's ${familyRow(nameFamily.family)?.instruct || nameFamily.label} templates.`,
                    fix: 'use_templates',
                });
            }
        }
        if (s.template?.thinking === 'always' || (s.template?.thinking === 'unless_told' && !s.template.noThinking)) {
            out.push({
                id: 'always_thinks', level: 'warn',
                text: 'This model thinks before every reply, and Tack can\'t switch that off. Outrider doesn\'t need it.',
                tip: s.template.reasoning ? `Set up picks the ${s.template.reasoning} reasoning template with auto-parse on, so the thinking is folded away instead of piling up in the chat.` : null,
            });
        }

        if (s.contextBackend && s.contextST > s.contextBackend) {
            out.push({
                id: 'context_too_big', level: 'bad',
                text: `SillyTavern sends up to ${n0(s.contextST)} tokens, but your model was started to read only ${n0(s.contextBackend)}. The start of every prompt gets cut off without warning.`,
                fix: 'context_match',
            });
        } else if (s.contextBackend && s.contextST < s.contextBackend * 0.75) {
            out.push({
                id: 'context_unused', level: 'tip',
                text: `Your model can read ${n0(s.contextBackend)} tokens, but SillyTavern only sends ${n0(s.contextST)}.`,
                tip: 'That is fine if you chose it. Raise it in SillyTavern to use the rest.',
                fix: 'context_match',
            });
        }
        const family = s.template?.family || nameFamily?.family || null;
        if (isMistral(family) && Number(s.temperature) > 0.6) {
            out.push({
                id: 'mistral_temp', level: 'tip',
                text: `Mistral models write best at a low temperature. The Outrider Mistral sampler preset uses 0.4, and the one in use is at ${s.temperature}.`,
                tip: 'Higher, they lose track of the scene and slip in odd words.',
                fix: 'mistral_preset', fix2: 'mistral_temp',
            });
        }

        // the card's own prompts replace the system prompt's (SillyTavern script.js: prefer_character_prompt and
        // prefer_character_jailbreak, on by default, unless the card's text holds {{original}})
        if (s.syspromptOn) {
            const yours = s.syspromptName ? `"${s.syspromptName}"` : 'your system prompt';
            const card = s.card?.group ? 'A card in this group' : 'This card';
            if (s.card?.system && s.preferPrompt) {
                out.push({
                    id: 'card_system', level: 'warn',
                    text: `${card} brings its own system prompt, and SillyTavern sends it instead of ${yours}.`,
                    tip: '"Use mine" unticks SillyTavern\'s "Prefer Char. Prompt", which applies to every card. "Leave it" keeps the card\'s prompt and stops this note for this card.',
                    fix: 'prefer_prompt_off', fix2: 'card_leave',
                });
            }
            if (s.card?.postHistory && s.preferJailbreak && s.postHistory) {
                out.push({
                    id: 'card_post_history', level: 'warn',
                    text: `${card} brings its own post-history instructions, and SillyTavern sends them instead of ${yours}'s.`,
                    tip: 'Those are the rules that come right before each reply. "Use mine" unticks SillyTavern\'s "Prefer Char. Instructions", which applies to every card. "Leave it" keeps the card\'s and stops this note for this card.',
                    fix: 'prefer_jailbreak_off', fix2: 'card_leave',
                });
            }
        }

        // Outrider Heavy at a context too small for it (tack-audit H7, tc-ux-design section 9)
        if (s.tier === 'heavy') {
            const ctxN = Number(s.contextST) || 0;
            const rate = s.charsPerToken > 0 ? s.charsPerToken : CHARS_PER_TOKEN;
            const fit = s.fit;
            const tight = ctxN && (ctxN < TIER.heavyMinContext || (fit && (!fit.works || fit.overhead > ctxN * TIER.heavyShare)));
            if (tight && fit && s.rules) {
                const smallOverhead = Math.max(0, fit.overhead - Math.round((s.rules.heavy - s.rules.small) / rate));
                const smallExchanges = Math.max(0, Math.floor((ctxN - (s.rules.smallReply || 0) - smallOverhead) / Math.max(1, fit.exchange)));
                out.push({
                    id: 'heavy_small_context', level: 'warn',
                    text: `At this context, Outrider Heavy leaves room for about ${fit.exchanges} ${fit.exchanges === 1 ? 'exchange' : 'exchanges'} before old messages drop off. Outrider leaves room for about ${smallExchanges}.`,
                    tip: 'Outrider Heavy is made for 16K context or more. Its rules sit in every prompt, so a small context fills fast.',
                    fix: 'use_small',
                });
            } else if (tight) {
                out.push({
                    id: 'heavy_small_context', level: 'warn',
                    text: `Outrider Heavy is made for 16K context or more, and this one is ${n0(ctxN)}.`,
                    tip: s.rules ? `Outrider's rules are about ${n0((s.rules.heavy - s.rules.small) / rate)} tokens shorter, which leaves that much more for the chat. The next reply shows how many exchanges fit.` : null,
                    fix: 'use_small',
                });
            }
            if (s.reread?.tail && s.reread.seconds > TIER.slowReread) {
                out.push({
                    id: 'slow_reread', level: 'warn',
                    text: `Each reply rereads the end of the prompt, and last time that took ${s.reread.seconds.toFixed(1)} s.`,
                    tip: s.rules ? `Outrider Heavy puts about ${n0(s.rules.heavyAfter / rate)} tokens of rules after the chat; Outrider puts about ${n0(s.rules.smallAfter / rate)}.` : null,
                    fix: 'use_small',
                });
            }
        }

        // phrase bans: SillyTavern sends them to llama.cpp too (textgen-settings.js banned_strings), but llama.cpp's
        // server reads no such field: it bans single tokens only (logit_bias)
        if (s.backend === 'llamacpp' && s.phraseBans > 0) {
            out.push({
                id: 'llamacpp_bans', level: 'tip',
                text: `llama.cpp can't ban phrases, so the ${s.phraseBans} phrases your sampler preset bans are not used.`,
                tip: 'KoboldCpp bans them while the model writes.',
            });
        }
    } else {
        if (s.source === 'openrouter' && s.systemAfterChat > 0) {
            const one = s.systemAfterChat === 1;
            out.push({
                id: 'system_moved', level: 'warn',
                text: `${s.systemAfterChat} system ${one ? 'message sits' : 'messages sit'} inside or after the chat. OpenRouter moves every system message to the top of the prompt, so ${one ? 'it lands' : 'they land'} above the whole chat instead.`,
                tip: 'In the Prompt Manager, set the blocks that go in or after the chat to the User role. Outrider\'s presets already are.',
            });
        }
        const sent = sentEffort({ source: s.source, effort: s.reasoningEffort, showThoughts: s.showThoughts });
        if (sent === 'none' && refusesNoThinking(s.source, s.model)) {
            out.push({
                id: 'reasoning_none', level: 'bad',
                text: 'This model can\'t switch its thinking off, but your reasoning setting asks it to, so replies come back as errors.',
                tip: 'Low is the least thinking it allows.',
                fix: 'reasoning_low',
            });
        }
        if (sent === 'high' && s.source === 'deepseek' && s.reasoningEffort !== 'max') {
            out.push({
                id: 'deepseek_high', level: 'warn',
                text: 'On DeepSeek\'s own connection, SillyTavern turns this reasoning setting into High, so the model thinks at length before every reply.',
                tip: 'Unticking "Request model reasoning" switches its thinking off.',
                fix: 'reasoning_off',
            });
        }
        const model = String(s.model || '');
        const thinks = THINKS.test(model) || (THINKS_WHEN_ASKED.test(model) && (sent !== 'default' || refusesNoThinking(s.source, model)));
        if (s.replyLength > 0 && s.replyLength < 1000 && thinks) {
            out.push({
                id: 'thinking_room', level: 'warn',
                text: `This model thinks before it answers, and the thinking counts against the reply length. At ${n0(s.replyLength)} tokens, a reply can come back cut short.`,
                tip: 'Outrider\'s Chat Completion presets use 2,048.',
                fix: 'reply_length',
            });
        }
    }

    if (s.presetHasScripts && !s.presetScriptsAllowed) {
        out.push({ id: 'preset_scripts', level: 'bad', text: `The preset "${s.presetName}" comes with scripts SillyTavern hasn't been allowed to run, so parts of the preset are switched off.`, fix: 'allow_scripts' });
    }
    if (s.group && Number(s.groupMode) === 0) {
        out.push({ id: 'group_swap', level: 'warn', text: 'This group chat swaps character cards per speaker, so the whole prompt changes whenever the speaker does.', tip: '"Join character cards" keeps every card in the prompt.', fix: 'group_join' });
    }
    if (s.vectorsChat) {
        out.push({ id: 'vectors_chat', level: 'warn', text: 'Vector Storage is on for chat messages. It shuffles old messages around every reply, which slows replies down and tends to confuse the AI.', fix: 'vectors_off' });
    }
    return out;
}

// ---------- "Set up for this model" ----------

/** Which Outrider tier a sampler preset or system prompt name belongs to, or null for anything else. */
export function tierOf(name) {
    const n = String(name || '').trim();
    if (n === OUTRIDER.heavy.sampler) return 'heavy';
    if (n === OUTRIDER.mistral.sampler) return 'mistral';
    if (n === OUTRIDER.small.sampler) return 'small';
    return null;
}

/**
 * The tier to recommend (rules.js TIER): Heavy only for Gemma 4 at 16K context or more, either dense at about 27B or
 * more or the 26B-A4B mixture of experts (sizeOfModel: "26B-A4B" in the file name), whose reread after the chat is under
 * about 8 s where that is known. Everything else gets small Outrider, with the Outrider Mistral samplers on Mistral
 * formats. Returns { tier, alt, why } (alt: the other tier, for "Use ... instead").
 */
export function pickTier({ family, size = {}, context = 0, rereadSeconds = null } = {}) {
    const small = isMistral(family) ? 'mistral' : 'small';
    let why = null;
    const made = 'Outrider Heavy is made for Gemma 4 26B-A4B and for dense Gemma 4 models of about 27B or more.';
    // a mixture of experts is weighed by its whole size here, unlike Scene's level (core/symboli.js): the blind tests
    // that put Heavy ahead ran on the 26B-A4B
    const large = size?.active ? size?.total >= TIER.heavyMinMoE : size?.total >= TIER.heavyMinSize;
    if (family !== 'gemma4') why = made;
    else if (!large) why = size?.total || size?.effective ? made : 'The file name doesn\'t say how large this model is, and Outrider Heavy is made for Gemma 4 26B-A4B and for dense models of about 27B or more.';
    else if (!(context >= TIER.heavyMinContext)) why = 'Outrider Heavy needs about 16K context or more.';
    else if (rereadSeconds != null && rereadSeconds >= TIER.slowReread) why = 'Rereading Outrider Heavy\'s rules after the chat is slow on this machine.';
    const tier = why ? small : 'heavy';
    return { tier, alt: tier === 'heavy' ? small : 'heavy', why };
}

/** The tokenizer Set up picks: Best match, when a tokenizer fixed to another family is set. Otherwise null. */
export function tokenizerFix(current, family) {
    const own = familyRow(family)?.tokenizer;
    if (own == null || !isFixedTokenizer(current)) return null;
    return Number(current) === own ? null : TOKENIZERS.BEST_MATCH;
}

/**
 * What Set up changes, as a plan: { target, steps }. Pure: pieces/setup.js carries it out.
 *   format   the model's format (classifyTemplate, or a name family row), or null when unknown
 *   tier     'heavy', 'small', or 'mistral'; or 'own' to keep the player's own sampler preset and system prompt and set
 *            only what fits the model (templates, context size, reasoning template, tokenizer)
 *   nCtx     the context the backend runs, or null
 *   current  { preset, maxContext, sysprompt: { name, enabled }, instruct: { preset, enabled }, context,
 *              reasoning: { name, auto_parse, add_to_prompts }, tokenizer }
 *   keep     what the player chose after Set up on this model (laterChoices), kept when it is set up again on load
 * Each step: { id, what, from, to }, only for what changes.
 */
export function planSetup({ format = null, tier, nCtx = null, current = {}, keep = null }) {
    const own = tier === 'own';
    const o = own ? { sampler: current.preset ?? null, sysprompt: current.sysprompt?.name ?? null } : OUTRIDER[tier] || OUTRIDER.small;
    const k = keep || {};
    const target = {
        tier, sampler: o.sampler, sysprompt: o.sysprompt, syspromptOn: own ? !!current.sysprompt?.enabled : true,
        // the backend's context, as close as SillyTavern's slider can hold without going over
        maxContext: Number(nCtx) > 0 ? contextStep(Number(nCtx), !!current.maxContextUnlocked || Number(nCtx) > 8192) : null,
        instruct: format?.instruct || null, instructOn: true, context: format?.context || null,
        reasoning: format?.reasoning || null, reasoningParse: { auto_parse: true, add_to_prompts: false },
        tokenizer: tokenizerFix(current.tokenizer, format?.family),
    };
    // a smaller context the player chose stays; a larger one than the backend runs never does
    if (Number(k.maxContext) > 0 && target.maxContext && Number(k.maxContext) < target.maxContext) target.maxContext = Number(k.maxContext);
    if (k.sysprompt?.name) Object.assign(target, { sysprompt: k.sysprompt.name, syspromptOn: !!k.sysprompt.enabled });
    if (k.instruct?.preset && k.context && target.instruct) Object.assign(target, { instruct: k.instruct.preset, instructOn: !!k.instruct.enabled, context: k.context });
    if (k.reasoning?.name && target.reasoning) Object.assign(target, { reasoning: k.reasoning.name, reasoningParse: { auto_parse: !!k.reasoning.auto_parse, add_to_prompts: !!k.reasoning.add_to_prompts } });
    const steps = [];
    const add = (id, what, from, to) => steps.push({ id, what, from: from ?? null, to });
    if (current.preset !== target.sampler) add('preset', 'sampler preset', current.preset, target.sampler);
    if (target.maxContext && Number(current.maxContext) !== target.maxContext) add('context_size', 'context size', current.maxContext, target.maxContext);
    if (current.sysprompt?.name !== target.sysprompt || !!current.sysprompt?.enabled !== target.syspromptOn) add('sysprompt', 'system prompt', current.sysprompt?.name, target.sysprompt);
    if (target.instruct && (current.instruct?.preset !== target.instruct || !!current.instruct?.enabled !== target.instructOn)) add('instruct', 'instruct template', current.instruct?.preset, target.instruct);
    if (target.context && current.context !== target.context) add('context_template', 'context template', current.context, target.context);
    const rp = target.reasoningParse;
    if (target.reasoning && (current.reasoning?.name !== target.reasoning || !!current.reasoning?.auto_parse !== rp.auto_parse || !!current.reasoning?.add_to_prompts !== rp.add_to_prompts)) {
        add('reasoning', 'reasoning template', current.reasoning?.name, target.reasoning);
    }
    if (target.tokenizer != null) add('tokenizer', 'tokenizer', current.tokenizer, target.tokenizer);
    return { target, steps };
}

/**
 * What the player chose after Set up on a model while keeping its Outrider sampler preset, read from a plan for that
 * model's tier against the settings now (plan.steps are where they differ from Set up's picks): a smaller context, their
 * own system prompt or its switch, templates that still write the model's format, and their reasoning settings. A
 * context larger than Set up's, or templates for another format, are never kept. Pass the result to planSetup as keep.
 */
export function laterChoices(plan, current = {}, format = null) {
    const out = {};
    const has = (id) => plan.steps.some(s => s.id === id);
    const t = plan.target;
    if (has('context_size') && Number(current.maxContext) > 0 && Number(current.maxContext) < t.maxContext) out.maxContext = Number(current.maxContext);
    if (has('sysprompt') && current.sysprompt?.name) out.sysprompt = { name: current.sysprompt.name, enabled: !!current.sysprompt.enabled };
    if ((has('instruct') || has('context_template')) && current.instruct?.preset && current.context && format?.family
        && formatMatch(format.family, familyOfTemplate(current.instructSequences)) === 'same') {
        out.instruct = { preset: current.instruct.preset, enabled: !!current.instruct.enabled };
        out.context = current.context;
    }
    if (has('reasoning') && current.reasoning?.name) out.reasoning = { name: current.reasoning.name, auto_parse: !!current.reasoning.auto_parse, add_to_prompts: !!current.reasoning.add_to_prompts };
    return out;
}

/**
 * Is SillyTavern set up on this model? Returns the Outrider tier it matches, 'own' when the player set it up keeping
 * their own preset (own: true), or null. The instruct template must be on and write the model's format; for a tier,
 * the sampler preset and the system prompt must be that tier's, with the system prompt on.
 */
export function setupTier(current = {}, format = null, { own = false } = {}) {
    if (!current.instruct?.enabled) return null;
    if (format?.family && formatMatch(format.family, familyOfTemplate(current.instructSequences)) !== 'same') return null;
    const tier = tierOf(current.preset);
    if (tier && current.sysprompt?.name === OUTRIDER[tier].sysprompt && current.sysprompt?.enabled) return tier;
    return own ? 'own' : null;
}

/** A list in plain words, with the Oxford comma. */
export function listWords(parts) {
    const p = parts.filter(Boolean);
    if (p.length < 3) return p.join(' and ');
    return `${p.slice(0, -1).join(', ')}, and ${p.at(-1)}`;
}

/** The context size in the short form the status line uses: 16,384 is "16K". */
export const shortContext = (n) => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n));

/**
 * The largest context SillyTavern's slider can hold that is not more than n. The slider steps by 512 from 512 when
 * unlocked and by 64 below 8K (power-user.js, maxContextStep and unlockedMaxContextStep), and a range input rounds a
 * value to the nearest step, which can land above the backend's context. Rounding down never does.
 */
export function contextStep(n, unlocked = n > 8192) {
    const step = unlocked ? 512 : 64;
    const v = Math.floor(Number(n) || 0);
    if (v < 512) return 512;
    return 512 + Math.floor((v - 512) / step) * step;
}

/**
 * About how many characters of a system prompt's text are sent with the story switches at their defaults: comments,
 * {{trim}}, and variables out, each {{if}} replaced by its {{else}} part (or nothing), a {{random}} by its first pick.
 * For comparing Outrider's tiers in "about" numbers, never for anything exact.
 */
export function ruleChars(text) {
    let t = String(text || '').replace(/\{\{\/\/[\s\S]*?\}\}/g, '');
    const block = /\{\{#?if [^}]*\}\}((?:(?!\{\{#?if )[\s\S])*?)\{\{\/if\}\}/;
    for (let i = 0; i < 200 && block.test(t); i++) {
        t = t.replace(block, (_m, inner) => {
            const at = inner.lastIndexOf('{{else}}');
            return at < 0 ? '' : inner.slice(at + 8);
        });
    }
    t = t.replace(/\{\{random::([^:}]*)(?:::[^}]*)?\}\}/g, '$1')
        .replace(/\{\{(user|char)\}\}/gi, 'Name')
        .replace(/\{\{[^}]*\}\}/g, '');
    return t.length;
}

/** How the panel names the model: its family and size from the template or name, else a tidied file name. */
export function modelLabel({ format = null, size = {}, name = '' } = {}) {
    const b = size?.total || size?.effective;
    const sz = b ? (size.effective && !size.total ? ` E${b}B` : ` ${b}B${size.active ? `-A${size.active}B` : ''}`) : '';
    if (format?.short) return `${format.short}${sz}`;
    const file = String(name || '').replace(/^.*[\\/]/, '').replace(/\.gguf$/i, '').replace(/[-_.](i1|imat|(i?q\d[\w]*)|f16|bf16|fp16|q8_0)$/i, '');
    return file.length > 32 ? `${file.slice(0, 31)}…` : file || 'This model';
}

/** "What Tack sees", in one or two plain sentences. facts: { format, from, size, nCtx, backendName }. */
export function describeModel({ format = null, from = null, size = {}, nCtx = null, backendName = '' } = {}) {
    const bits = [];
    if (format) bits.push(`${format.label} (${from === 'template' ? 'from the model\'s own template' : 'guessed from the file name'})`);
    else bits.push('a format Tack doesn\'t know');
    if (size?.total) bits.push(`about ${size.total}B${size.active ? ` with ${size.active}B active` : ''}`);
    else if (size?.effective) bits.push(`an effective ${size.effective}B`);
    if (nCtx) bits.push(`${n0(nCtx)} tokens of context${backendName ? ` in ${backendName}` : ''}`);
    let text = `What Tack sees: ${listWords(bits)}.`;
    const t = format?.thinking;
    if (from === 'template') {
        if (t === 'never') text += ' Its template doesn\'t start replies with thinking.';
        else if (t === 'when_asked') text += ' It thinks only when asked.';
        else if (t === 'unless_told' && format.noThinking) text += ' It thinks unless told not to.';
        else if (t === 'unless_told' || t === 'always') text += ' It thinks before every reply.';
    }
    return text;
}

/** What Tack did at the start of the last reply, in plain words (audit section 3), or null. */
export function replyStartNote(start) {
    if (!start?.text) return null;
    if (start.thinking === 'unless_told') return `Tack keeps ${start.model} from thinking out loud, the way its own template does when thinking is off.`;
    return `Tack keeps ${start.model} from thinking out loud, as its makers intended.`;
}

// ---------- the start of the reply ----------

/**
 * Text Completion only. Some templates start every reply with an empty thinking block when thinking is off: Gemma 4
 * 12B and up, Qwen 3 hybrids, GLM-4.5 and later. SillyTavern's stock templates leave it out, so the model would think
 * out loud. Returns what to add to the end of the prompt so replies start the way the model was trained, or null.
 *   template  what the model's own chat template says (classifyTemplate), when the backend hands it out. It decides,
 *             so E2B and E4B (no block) are told apart from 12B and up without their names.
 *   model, instruct   the fallback without a template: the instruct template SillyTavern writes, and the file name
 */
export function replyStart({ prompt, model, instruct, template = null }) {
    const p = String(prompt || '');
    const st = familyOfTemplate(instruct);
    if (template?.family) {
        if (!template.noThinking || formatMatch(template.family, st) !== 'same') return null;
        const row = familyRow(template.family);
        if (!row?.cue || !p.endsWith(row.cue)) return null;
        // asked for thinking on purpose: Gemma 4's switch sits at the top of the system turn, Qwen's and GLM's in the latest message
        if (row.asks && row.asks.test(template.family === 'gemma4' ? p : p.slice(-4000))) return null;
        return { text: template.noThinking, model: template.short || template.label, thinking: template.thinking, from: 'template' };
    }
    const m = String(model || '');
    // Without a template: every Gemma 4 template SillyTavern can write is the model's, and only E2B and E4B are trained
    // without the block, which the name has to tell
    if (st === 'gemma4' && !/(^|[^a-z0-9])e[24]b/i.test(m) && p.endsWith('<|turn>model\n') && !p.includes('<|think|>')) {
        return { text: '<|channel>thought\n<channel|>', model: 'Gemma 4', thinking: 'when_asked', from: 'name' };
    }
    if (st === 'chatml' && /qwen-?3/i.test(m) && !/2507/i.test(m)
        && p.endsWith('<|im_start|>assistant\n') && !/\/think\b/.test(p.slice(-4000))) {
        return { text: '<think>\n\n</think>\n\n', model: 'Qwen 3', thinking: 'unless_told', from: 'name' };
    }
    return null;
}

/** Turn KoboldCpp's /api/extra/perf answer into what we show. Missing fields stay null. */
export function readPerf(p) {
    if (!p) return null;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
    const seconds = num(p.last_process) ?? num(p.last_process_time);
    const input = num(p.last_input_count);
    // KoboldCpp gives the time spent reading and the size of the prompt, but no count of tokens reread. Its speed
    // figure times its time came to exactly 1,000 on every turn of a real run, so the two cannot be multiplied.
    // The count shown is the estimate from comparing prompts; the seconds are measured. writeSeconds and written give
    // the writing speed (core/options.js writeRate).
    return { rereadTokens: null, rereadSeconds: seconds, promptTokens: input, writeSeconds: num(p.last_eval) ?? num(p.last_eval_time), written: num(p.last_token_count) };
}
