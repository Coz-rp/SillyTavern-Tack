// Story: the Outrider presets' switches (reply length, point of view, inner thoughts, tagged lines), shown as chips, the
// way a Chat Completion preset shows its toggles. The selected preset says which exist (its manifest, read by
// core/options.js: in the sampler preset on Text Completion, in the preset itself on Chat Completion); a click sets
// SillyTavern global variables that the preset reads after the chat, so nothing above the chat changes and nothing is
// reread. Which chip is lit is read back from the variables every time the row is drawn, and the row is drawn again when
// SillyTavern saves its settings (setting a variable saves them), so /setglobalvar, another preset, or another tab can't
// leave the panel showing something stale. Tack never sets a variable on its own, and never per turn: only when the
// player clicks.
import { readManifest, readBy, currentChoices, changesFor, lengthFor, lengthToKeep, summary, unreadLine, someCardsLine, changed, helpFor, writeRate, waitLine } from '../core/options.js';
import { active, ctx, esc, isChatCompletion, isTextCompletion, modelName, panelState } from '../lib/util.js';
import { turn } from '../lib/turn.js';
// lib/backend.js is shared and still growing: read what it has, and do without what it doesn't
import * as backend from '../lib/backend.js';

export const id = 'options';
export const name = '';
export const role = 'Story';
export const icon = 'fa-sliders';
export const help = [
    'Switches for how the story is written, like the toggles in a Chat Completion preset. They come with your Outrider preset, and a choice applies from the next reply.',
    "They work through the instructions after the chat, so switching doesn't make the AI reread your story. SillyTavern keeps your picks, even with Tack off.",
];

const API = 'textgenerationwebui';
const CC_API = 'openai';
// Chat Completion keeps its prompt toggles in one list for every character (openai.js, promptOrder strategy 'global')
const CC_ORDER_ID = '100001';
const state = {
    rate: null,       // tokens written per second on the last reply, from KoboldCpp's counters
    model: '',        // the model that rate is for
};
let redraw = () => {};
let replySeq = null;  // the turn whose reply is still to come (turn.seq()), so each reply is measured once

// ---------- reading SillyTavern ----------

const globals = () => ctx().variables?.global;
const readVar = (name) => globals()?.get?.(name);

/** The selected preset's manifest: the Text Completion sampler preset's, or the Chat Completion preset's. Or null. */
function manifest() {
    const c = ctx();
    const cc = isChatCompletion();
    let viaManager = null;
    try { viaManager = c.getPresetManager?.(cc ? CC_API : API)?.readPresetExtensionField?.({ path: 'outrider' }); } catch { /* an older SillyTavern */ }
    // selecting a preset copies its extensions into the live settings, which is what the manager reads for the selected one
    // (Chat Completion: openai.js onSettingsPresetChange sets oai_settings.extensions)
    const live = cc ? c.chatCompletionSettings?.extensions?.outrider : c.textCompletionSettings?.extensions?.outrider;
    return readManifest(viaManager) || readManifest(live);
}

/** Show the row: Tack is on (so the connection is Text or Chat Completion), SillyTavern can set variables, and the preset has a manifest. */
export function shown() {
    if (!active()) return false;
    const g = globals();
    if (typeof g?.get !== 'function' || typeof g?.set !== 'function') return false;
    return !!manifest();
}

/**
 * What SillyTavern sends after the chat. Text Completion (script.js, Generate): the system prompt's post-history, unless
 * the System Prompt switch is off (then nothing). Chat Completion (openai.js, PromptManager): the preset's Post-History
 * Instructions prompt, if it is switched on and below the chat. Either way the card's own post-history instructions
 * replace it ("Prefer Char. Instructions"; {{original}} in them brings the preset's back). In a group each character's
 * turn uses that character's card (group-chats.js sets each one in turn), so the text is every member's, and `some` says
 * that only some of them replace the preset's.
 */
function afterChat() {
    const c = ctx();
    const pu = c.powerUserSettings || {};
    let own;
    let overridable = true;
    if (isChatCompletion()) {
        const s = c.chatCompletionSettings || {};
        const order = (s.prompt_order || []).find(l => String(l?.character_id) === CC_ORDER_ID)?.order || [];
        const at = (id) => order.findIndex(e => e?.identifier === id);
        const prompt = (s.prompts || []).find(p => p?.identifier === 'jailbreak');
        if (!prompt || !order[at('jailbreak')]?.enabled) return { off: true, cc: true, card: false, text: '' };
        if (at('jailbreak') < at('chatHistory')) return { off: false, cc: true, above: true, card: false, text: '' };
        own = String(prompt.content || '');
        overridable = prompt.forbid_overrides !== true;
    } else {
        if (!pu.sysprompt?.enabled) return { off: true, card: false, text: '' };
        own = String(pu.sysprompt.post_history || '');
    }
    const cc = isChatCompletion();
    if (!pu.prefer_character_jailbreak || !overridable) return { off: false, cc, card: false, text: own };
    const phi = (ch) => String(ch?.data?.post_history_instructions || '').trim();
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    if (!group) {
        const card = phi(c.characters?.[c.characterId]);
        return card ? { off: false, cc, card: true, text: card.replace(/{{original}}/gi, own) } : { off: false, cc, card: false, text: own };
    }
    const cards = (group.members || []).map(av => c.characters?.find(x => x?.avatar === av)).filter(Boolean).map(phi);
    if (!cards.some(Boolean)) return { off: false, cc, card: false, text: own };
    const replaced = cards.filter(p => p && !/{{original}}/i.test(p)).length;
    return {
        // card: every character replaces the preset's; otherwise the ones who don't are sent the player's system prompt
        off: false, cc, card: replaced === cards.length, group: true, some: replaced > 0 && replaced < cards.length,
        text: cards.map(p => (p ? p.replace(/{{original}}/gi, own) : own)).join('\n'),
    };
}

/** The switches that reach the model: the manifest's options whose variables the text after the chat reads. */
function usable() {
    const m = shown() ? manifest() : null;
    return m ? readBy(m, afterChat().text) : null;
}

/** The selected sampler preset's own reply length, as saved in the preset. */
function presetGenamt() {
    try {
        const c = ctx();
        const pm = c.getPresetManager?.(API);
        const name = c.textCompletionSettings?.preset || pm?.getSelectedPresetName?.();
        const { presets, preset_names } = pm.getPresetList();
        const index = Array.isArray(preset_names) ? preset_names.indexOf(name) : preset_names?.[name];
        return Number(presets?.[index]?.genamt) || 0;
    } catch { return 0; }
}

// The reply length. SillyTavern 1.18 has no slash command for it (/gen and /genraw take a one-off length= only) and
// getContext() doesn't offer setGenerationParamsFromPreset, so Tack moves the Response slider the way the player would:
// SillyTavern's own input handler (script.js, the amount_gen slider) sets the value, the number box, and saves settings.
function replyLength() {
    const n = Number(globalThis.document?.getElementById?.('amount_gen')?.value);
    return Number.isFinite(n) && n > 0 ? n : null;
}
function setReplyLength(n) {
    if (n && n !== replyLength()) $('#amount_gen').val(n).trigger('input');
}

/** Sets a choice's variables and its reply length. Returns false when there is nothing to pick. For tests and the console too. */
export function pick(optionId, choiceId) {
    const m = usable();
    if (!m) return false;
    const option = m.options.find(o => o.id === optionId);
    const choice = option?.choices.find(c => c.id === choiceId);
    if (!choice) return false;
    const g = globals();
    for (const change of changesFor(choice, readVar)) {
        if (!change.unset) g.set(change.name, change.value);
        else if (typeof g.del !== 'function') g.set(change.name, '');
        else if (typeof g.has !== 'function' || g.has(change.name)) g.del(change.name);
    }
    // Text Completion only: on Chat Completion the response length (openai_max_tokens) also sets how much of the chat
    // fits (openai.js setTokenBudget) and, on Claude, the thinking budget, so Tack leaves it to the preset
    if (isTextCompletion()) setReplyLength(lengthFor(option, choice, presetGenamt()));
    return true;
}

/**
 * The player selected a preset. A Text Completion one just set the reply length to its own: keep the picked one. Any
 * preset (a Chat Completion one, a system prompt) can change which switches exist or are read, so the row is drawn again.
 */
function onPresetChanged(e) {
    if ((!e?.apiId || e.apiId === API) && isTextCompletion()) {
        const m = usable();
        if (m) setReplyLength(lengthToKeep(m, readVar));
    }
    redraw();
}

/**
 * A reply came in: how fast the model wrote it, from the counters Tack already reads once per reply. With streaming,
 * SillyTavern says the generation ended before it reports the message (script.js, finalizeIntermediaryMessage), so the
 * reply is matched to its turn by number, not by a turn still running.
 */
async function onReply(type) {
    // a message that is not a reply: a greeting, a command's (/sendas and sendMessageAs report 'command'), or an
    // extension's own message (Image Generation reports 'extension')
    if (type === 'first_message' || type === 'command' || type === 'extension') return;
    const mine = replySeq !== null && replySeq === turn.seq() && !turn.isQuiet();
    replySeq = null;
    if (!mine || !shown() || typeof backend.replyPerf !== 'function') return;
    let perf = null;
    try { perf = await backend.replyPerf(); } catch { return; }
    const found = writeRate(perf);
    if (!found) return;
    state.rate = found;
    state.model = modelName();
    redraw();
}

const rate = () => (state.rate && state.model === modelName() ? state.rate : null);

// ---------- the panel ----------

/** The row hides itself where there are no switches: a preset (or a Chat Completion preset) without a manifest. */
function hideRow(hidden) {
    globalThis.document?.querySelector?.(`#tack .tack-part[data-part="${id}"]`)?.classList?.toggle('tack-hidden', hidden);
}

export function line() {
    const on = shown();
    hideRow(!on);
    if (!on) return { text: '', tone: 'quiet' };
    const after = afterChat();
    const m = usable();
    if (!m) return { text: unreadLine(after), tone: 'warn' };
    const current = currentChoices(m, readVar);
    if (after.some) return { text: `${summary(m, current)} ${someCardsLine()}`, tone: 'warn' };
    return { text: summary(m, current), tone: changed(m, current) ? 'ok' : 'quiet' };
}

export const hasDetails = () => !!usable();

/** The wait under the Replies chips: the reply length set now, at the measured speed. */
function waitFor(option, choice) {
    const r = rate();
    if (!r) return '';
    return waitLine(replyLength() ?? lengthFor(option, choice, presetGenamt()), r);
}

function chipTip(option, choice) {
    const n = isTextCompletion() ? lengthFor(option, choice, presetGenamt()) : null;
    if (!n) return '';
    const wait = waitLine(n, rate());
    return `Sets the response length to ${n} tokens.${wait ? ` ${wait}` : ''}`;
}

function optionHtml(option, current, facts) {
    const tip = helpFor(option, facts);
    const chips = option.choices.map(c => {
        const on = current?.id === c.id;
        const title = chipTip(option, c) || (typeof c.tip === 'string' ? c.tip : '');
        return `<span class="tack-chip${on ? ' is-current' : ''}" role="radio" aria-checked="${on}" tabindex="0" data-option="${esc(option.id)}" data-choice="${esc(c.id)}"${title ? ` title="${esc(title)}"` : ''}>${esc(c.label)}</span>`;
    }).join('');
    const sized = isTextCompletion() && option.choices.some(c => c.amount);
    return `<div class="tack-opt" data-option="${esc(option.id)}">`
        + `<div class="tack-opt-row"><span class="tack-opt-name"${tip ? ` title="${esc(tip)}"` : ''}>${esc(option.label)}</span>`
        // up to three choices sit in one row; more go in two even columns, so none is left alone on a line
        + `<span class="tack-chips" role="radiogroup" aria-label="${esc(option.label)}" style="--cols:${option.choices.length > 3 ? Math.ceil(option.choices.length / 2) : option.choices.length}">${chips}</span></div>`
        + (tip ? `<div class="tack-opt-help">${esc(tip)}</div>` : '')
        + (sized ? `<div class="tack-opt-wait tack-why">${esc(waitFor(option, current))}</div>` : '')
        + '</div>';
}

export function details() {
    const m = usable();
    if (!m) return '';
    const current = currentChoices(m, readVar);
    const facts = { colorsOn: ctx().extensionSettings?.tack?.colorsOff !== true, sizes: isTextCompletion() };
    return `<div class="tack-opts">${m.options.map(o => optionHtml(o, current.get(o.id), facts)).join('')}</div>`;
}

/**
 * After a click: light the chips from the variables as they are now, in place. The panel leaves an open row alone while
 * the cursor is in it (a focused chip counts), so the chips are updated here rather than redrawn.
 */
function refresh($el) {
    const m = usable();
    if (m) {
        const current = currentChoices(m, readVar);
        $el.find('.tack-chip').each(function () {
            const on = current.get(this.dataset.option)?.id === this.dataset.choice;
            this.classList.toggle('is-current', on);
            this.setAttribute('aria-checked', String(on));
        });
        $el.find('.tack-opt-wait').each(function () {
            const option = m.options.find(o => o.id === this.closest('.tack-opt')?.dataset.option);
            if (option) this.textContent = waitFor(option, current.get(option.id));
        });
    }
    redraw();
}

export function bind($el) {
    const choose = function (e) {
        if (e?.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        e?.preventDefault?.();
        e?.stopPropagation?.();
        if (pick(this.dataset.option, this.dataset.choice)) refresh($el);
    };
    $el.on('click', '.tack-chip', choose);
    $el.on('keydown', '.tack-chip', choose);
}

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    // open from the start: the chips are the point of this row (the player can still close it)
    const open = panelState();
    if (open[id] === undefined) open[id] = true;
    if (ev.PRESET_CHANGED) c.eventSource.on(ev.PRESET_CHANGED, onPresetChanged);
    // /setglobalvar and Quick Replies set variables with no event of their own, but saving settings follows (variables.js)
    if (ev.SETTINGS_UPDATED) c.eventSource.on(ev.SETTINGS_UPDATED, () => redraw());
    // a turn of the player's (not impersonate, which writes no reply): its reply is the next one to measure
    turn.onChange((event, snap) => { if (event === 'turn') replySeq = snap.type === 'impersonate' ? null : snap.seq; });
    // not awaited: SillyTavern waits for each listener in turn, and the reply's other listeners shouldn't wait on this
    c.eventSource.on(ev.MESSAGE_RECEIVED, (_id, type) => { onReply(type); });
    if (ev.ONLINE_STATUS_CHANGED) c.eventSource.on(ev.ONLINE_STATUS_CHANGED, () => { if (state.model !== modelName()) state.rate = null; redraw(); });
}

// For tests and the console (window.Tack.options) only.
export const options = () => usable();
export const speed = () => rate();
