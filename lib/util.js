// Small things every piece of Tack uses.

export const KEY = 'tack';
export const IN_CHAT = 1;
export const ROLE_SYSTEM = 0;
export const ROLE_USER = 1;

export const ctx = () => SillyTavern.getContext();
export const save = () => ctx().saveSettingsDebounced();

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const num = (n) => Number(n).toLocaleString('en-US');

// ---------- the connection ----------

export const isTextCompletion = () => ctx().mainApi === 'textgenerationwebui';
export const isChatCompletion = () => ctx().mainApi === 'openai';
/** Text Completion or Chat Completion: the two kinds of connection Tack works with. */
export const supported = () => isTextCompletion() || isChatCompletion();
export const chatSource = () => (isChatCompletion() ? String(ctx().chatCompletionSettings?.chat_completion_source || '') : '');

// This machine, the home network, and a mesh VPN (tack-audit M13): 100.64.0.0/10 and MagicDNS names under ts.net,
// plus the .lan and .home.arpa names home routers hand out
const LOCAL_HOST = new RegExp(`^(${[
    'localhost', '127\\.\\d+\\.\\d+\\.\\d+', '\\[?::1\\]?', '0\\.0\\.0\\.0',
    '10\\.\\d+\\.\\d+\\.\\d+', '192\\.168\\.\\d+\\.\\d+', '172\\.(1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+',
    '100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d+\\.\\d+',
    '[^.]+\\.local', '[^.]+\\.localhost', '.+\\.ts\\.net', '.+\\.lan', '.+\\.home\\.arpa',
].join('|')})$`, 'i');
// Text Completion services that run the model somewhere else
const HOSTED_TEXT = ['openrouter', 'togetherai', 'infermaticai', 'dreamgen', 'mancer', 'featherless', 'huggingface', 'generic'];

/**
 * Does the model run on this machine or this network? Text Completion is local unless it names a hosted service;
 * Chat Completion is local only through a custom URL on a local address. A local backend keeps one prompt in memory
 * and rereads from the first change; a cloud model is billed per request, and caches by matching the start.
 */
export function isLocal() {
    if (globalThis.Tack?.forceCloud) return false;
    const c = ctx();
    if (isTextCompletion()) return !HOSTED_TEXT.includes(c.textCompletionSettings?.type) || LOCAL_HOST.test(hostOf(c.getTextGenServer?.()));
    if (!isChatCompletion()) return false;
    const s = c.chatCompletionSettings || {};
    return s.chat_completion_source === 'custom' && LOCAL_HOST.test(hostOf(s.custom_url));
}
function hostOf(url) { try { return new URL(String(url || '')).hostname; } catch { return ''; } }
/** Is this host on this machine or this network? */
export const isLocalHost = (host) => LOCAL_HOST.test(String(host || ''));

/**
 * How a reread is paid for: 'local' (time on this machine), 'subscription' (a hosted Text Completion service sold as
 * a monthly plan, where a reread costs time, not money: core/rules.js SUBSCRIPTION_HOSTS), or 'tokens' (billed per token).
 */
export function billing(subscriptionHosts = []) {
    if (isLocal()) return 'local';
    if (isTextCompletion() && subscriptionHosts.includes(ctx().textCompletionSettings?.type)) return 'subscription';
    return 'tokens';
}

/** The model name, as the connection reports it. */
export function modelName() {
    const c = ctx();
    if (isChatCompletion()) {
        try { return String(c.getChatCompletionModel?.() || c.chatCompletionSettings?.[`${chatSource()}_model`] || ''); } catch { return ''; }
    }
    const s = c.onlineStatus;
    return s && s !== 'no_connection' ? String(s) : '';
}

/**
 * Where a request goes right now, as a key: the kind of connection, the backend or source, its address, and the model.
 * A request Tack keeps is built on only while this stays the same, so nothing it asks goes to a backend the player has
 * left (lib/backend.js hasRequest). Text Completion's model is the one SillyTavern sends (textgen-settings.js getTextGenModel).
 */
export function connectionKey() {
    const c = ctx();
    if (isTextCompletion()) {
        const s = c.textCompletionSettings || {};
        const model = s.type === 'ooba' ? s.custom_model : s[`${s.type}_model`];
        return JSON.stringify(['tc', String(s.type ?? ''), String(c.getTextGenServer?.() ?? ''), String(model ?? '')]);
    }
    if (isChatCompletion()) {
        const s = c.chatCompletionSettings || {};
        return JSON.stringify(['cc', String(s.chat_completion_source ?? ''), modelName(), String(s.custom_url ?? ''), String(s.reverse_proxy ?? '')]);
    }
    return '';
}

/** The context size SillyTavern is set to, for the connection in use. */
export function contextSize() {
    const c = ctx();
    return isChatCompletion() ? Number(c.chatCompletionSettings?.openai_max_context) || 0 : Number(c.maxContext) || 0;
}

/** Text Tack places in the prompt goes as the user in Chat Completion: some routes move system messages to the top. */
export const promptRole = () => (isChatCompletion() ? ROLE_USER : ROLE_SYSTEM);

// ---------- settings ----------

/** Tack's one switch. */
export const masterOn = () => ctx().extensionSettings[KEY]?.enabled !== false;
/**
 * Tack was called Outrider up to 0.3: its settings carry over once. Outrider 0.2 had a switch for each part, and 0.3
 * kept their saved values under the same key without reading them. Returns the parts those switches had turned off, by
 * name, so the player can be told once that those parts run whenever Tack is on (Tack has one switch); [] otherwise.
 */
export function carryOverSettings() {
    const all = ctx().extensionSettings;
    if (!all.outrider || all[KEY]) return [];
    all[KEY] = structuredClone(all.outrider);
    save();
    return partsTurnedOff(all.outrider);
}
/** The parts an older Outrider's own switches (0.2's, still saved) had turned off. */
export function partsTurnedOff(old) {
    const off = (x) => x === false;
    const g = old?.golshi || {};
    return [
        ['Speed', off(old?.suzuka?.enabled)],
        ['Scene', off(old?.symboli?.enabled)],
        ['Memory', off(old?.mcqueen?.enabled)],
        ['Scene\'s markers in the prompt', !off(old?.symboli?.enabled) && off(old?.symboli?.stamps)],
        ['Swipes', off(g.enabled)],
        ['the phrase bans on swipes', !off(g.enabled) && off(g.bans)],
        ['the direction note on swipes', !off(g.enabled) && off(g.note)],
        ['the sampler changes on swipes', !off(g.enabled) && off(g.samplers)],
    ].filter(([, isOff]) => isOff).map(([name]) => name);
}
/** "A", "A and B", "A, B, and C". */
export const listOf = (xs) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')}, and ${xs.at(-1)}`);
/** The one-time line for a player whose older Outrider had parts turned off. */
export const carryOverNotice = (parts) => (parts.length
    ? `Tack (formerly Outrider) has one switch. An older Outrider had a switch for each part, and you had ${listOf(parts)} turned off there; ${parts.length === 1 ? 'it runs' : 'they run'} whenever Tack is on. Turn Tack off to stop ${parts.length === 1 ? 'it' : 'them'}.`
    : '');
export function setMaster(value) {
    const all = ctx().extensionSettings;
    all[KEY] = all[KEY] || {};
    all[KEY].enabled = !!value;
}
/** On: the switch is on and the connection is one Tack works with. */
export const active = () => masterOn() && supported();

/**
 * The one line under the switch on a connection that is not local (tack-audit section 3), or '' on a local one or with
 * Tack off. Scene and Memory ask the model between turns, and a paid model bills those requests.
 */
export const cloudNote = () => (active() && !isLocal() ? 'On paid models, Scene and Memory make small extra requests.' : '');

/** Which parts of the panel are open. */
export function panelState() {
    const all = ctx().extensionSettings;
    all[KEY] = all[KEY] || {};
    all[KEY].open = all[KEY].open || {};
    return all[KEY].open;
}

/** Tack's own settings object (the switch, the open rows, remembered setups). */
export function settings() {
    const all = ctx().extensionSettings;
    all[KEY] = all[KEY] || {};
    return all[KEY];
}

/** Test runs set window.Tack.record = true to keep what each side request asked and got back, for replay tests. */
export function record(entry) {
    const t = globalThis.Tack;
    if (t?.record) (t.recorded = t.recorded || []).push({ ...structuredClone(entry), time: new Date().toISOString() });
}

/** A line of text placed in the outgoing chat as the narrator, never saved to the chat file. */
export const narratorLine = (name, text) => ({ name, is_user: false, is_system: false, mes: text, extra: { type: 'narrator' } });
