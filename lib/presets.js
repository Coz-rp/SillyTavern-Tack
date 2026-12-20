// The Outrider presets travel inside Tack, so adding them is one click instead of five imports.
//
// Adding never replaces anything and selects nothing. Updating brings an older copy up to this version: the prompt
// text, the story switches, the regex scripts, and the banned phrases. What the player chose stays theirs: the blocks
// they switched on or off or took out of a Chat Completion preset, blocks and scripts they added, scripts they switched
// off, phrases they added to the bans, and every sampler number. Text they edited inside one of Outrider's own blocks is
// replaced, because that text is what an update brings. The preset selected for its kind is updated in SillyTavern's
// live settings too, without loading it again, so unsaved changes stay.
//
// Which version a copy is: the sampler presets carry it at extensions.outrider.version (the Chat Completion ones get it
// when Tack adds or updates them; one imported by hand is this version when its blocks are). SillyTavern saves a system
// prompt without its extensions, so Tack keeps the version of the system prompts it added or updated in its own
// settings (presetVersions).
import { ctx, settings, save, isChatCompletion } from './util.js';
import { ruleChars } from '../core/suzuka.js';

const TEXT = ['Outrider (Text Completion).json', 'Outrider Heavy (Text Completion).json', 'Outrider Mistral (Text Completion).json'];
const CHAT = ['Outrider (Chat Completion).json', 'Outrider Heavy (Chat Completion).json'];

let bundle = null;
async function load(file) {
    const r = await fetch(new URL(`../presets/${encodeURIComponent(file)}`, import.meta.url));
    if (!r.ok) throw new Error(`${file} is missing from the extension`);
    return r.json();
}

const stamp = (preset, version, tier) => {
    preset.extensions = { ...(preset.extensions || {}), outrider: { ...(preset.extensions?.outrider || {}), version, tier } };
    return preset;
};

/**
 * Every preset the extension carries: { version, list: [{ apiId, name, preset, version, tier }] }. A Text Completion
 * file holds a system prompt and a sampler preset; Outrider Mistral shares its system prompt with Outrider, so a system
 * prompt is listed once by name.
 */
async function bundled() {
    if (bundle) return bundle;
    const list = [];
    let version = '';
    for (const file of TEXT) {
        const both = await load(file);
        const man = both.preset?.extensions?.outrider || {};
        version = version || String(man.version || '');
        if (both.sysprompt?.name && !list.some(b => b.apiId === 'sysprompt' && b.name === both.sysprompt.name)) {
            list.push({ apiId: 'sysprompt', name: both.sysprompt.name, preset: both.sysprompt, tier: man.tier || null });
        }
        if (both.preset) list.push({ apiId: 'textgenerationwebui', name: both.preset.name || file.replace(/ \(Text Completion\)\.json$/, ''), preset: both.preset, version: String(man.version || ''), tier: man.tier || null });
    }
    for (const file of CHAT) {
        const name = file.replace(/\.json$/, '');
        const tier = /Heavy/.test(name) ? 'heavy' : 'small';
        list.push({ apiId: 'openai', name, preset: stamp(await load(file), version, tier), version, tier });
    }
    for (const b of list) if (b.apiId === 'sysprompt') b.version = version;
    return (bundle = { version, list });
}

function slot(apiId, name) {
    let pm = null;
    try { pm = ctx().getPresetManager(apiId); } catch { return null; }
    if (!pm?.getPresetList) return null;
    const { presets, preset_names } = pm.getPresetList();
    const keyed = !!pm.isKeyedApi?.();
    const index = keyed ? (preset_names || []).indexOf(name) : preset_names?.[name];
    return { pm, presets: presets || [], preset_names, keyed, index: index === undefined ? -1 : index };
}

/** Is version a older than b? Dotted numbers; no version at all is older than any. */
export function older(a, b) {
    if (!b) return false;
    if (!a) return true;
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (x[i] || 0) - (y[i] || 0);
        if (d) return d < 0;
    }
    return false;
}

const versions = () => (settings().presetVersions = settings().presetVersions || {});

/** Does a Chat Completion copy have this version's blocks, word for word, and its regex scripts? */
function sameBlocks(have, ours) {
    const blocks = new Map((have?.prompts || []).map(p => [p.identifier, p]));
    const scripts = new Set((have?.extensions?.regex_scripts || []).map(s => s.scriptName));
    return (ours.prompts || []).every(p => blocks.has(p.identifier) && blocks.get(p.identifier).content === p.content)
        && (ours.extensions?.regex_scripts || []).every(s => scripts.has(s.scriptName));
}

/** The version of an installed copy, or '' when it has none (0.4 and earlier, or a copy imported by hand). */
function installedVersion(b, have) {
    if (b.apiId !== 'sysprompt') {
        const stamped = String(have?.extensions?.outrider?.version || '');
        // a Chat Completion copy imported by hand from this version's file has no stamp: the same blocks are this version
        if (stamped || b.apiId !== 'openai') return stamped;
        return sameBlocks(have, b.preset) ? b.version : '';
    }
    const known = versions()[b.name];
    if (known) return known;
    // a system prompt Tack never wrote: the same text as this version's is this version
    return have?.content === b.preset.content && have?.post_history === b.preset.post_history ? b.version : '';
}

/** Which of Outrider's presets SillyTavern is missing, and which it has from an older version. */
export async function presetStatus() {
    const { list, version } = await bundled();
    const missing = [], outdated = [];
    let any = false;
    for (const b of list) {
        const s = slot(b.apiId, b.name);
        if (!s) continue;
        if (s.index < 0) { missing.push(b); continue; }
        any = true;
        if (older(installedVersion(b, s.presets[s.index]), b.version)) outdated.push(b);
    }
    return { missing, outdated, any, version };
}

/** Is a preset with this name in SillyTavern's list? */
export function hasPreset(apiId, name) {
    const s = slot(apiId, name);
    return !!s && s.index >= 0;
}

/** Is a preset or template with exactly this name in SillyTavern's list for apiId? null when Tack can't read the list. */
export function inList(apiId, name) {
    const s = slot(apiId, name);
    return s ? s.index >= 0 : null;
}

/**
 * Adds the Outrider presets SillyTavern does not have yet, without selecting any. Returns the names added.
 * apiIds and names narrow it to some of them. The Chat Completion ones are never added after the player said no to them.
 */
export async function addPresets({ apiIds = null, names = null } = {}) {
    const added = [];
    const { version } = await bundled();
    const declined = !!settings().presetsDeclined;
    for (const b of (await presetStatus()).missing) {
        if ((apiIds && !apiIds.includes(b.apiId)) || (names && !names.includes(b.name)) || (declined && b.apiId === 'openai')) continue;
        const s = slot(b.apiId, b.name);
        if (!s?.pm?.savePreset) continue;
        const preset = structuredClone(b.preset);
        await s.pm.savePreset(b.name, preset, { skipUpdate: true });
        s.presets.push(preset);
        const value = s.presets.length - 1;
        if (s.keyed) s.preset_names[value] = b.name; else s.preset_names[b.name] = value;
        if (s.pm.select) $(s.pm.select).append(new Option(b.name, s.keyed ? b.name : String(value)));
        if (b.apiId === 'sysprompt') versions()[b.name] = version;
        added.push(b.name);
    }
    if (added.length) save();
    return [...new Set(added)];
}

// ---------- updating, keeping the player's choices (tack-audit M5) ----------

const lines = (text) => String(text || '').split('\n').map(l => l.trimEnd()).filter(Boolean);

/** This version's banned phrases, then the ones the player added. A phrase this version still bans is listed once. */
export function mergeBans(theirs, ours) {
    const out = lines(ours);
    for (const l of lines(theirs)) if (!out.includes(l)) out.push(l);
    return out.join('\n');
}

/** This version's regex scripts (each keeps the player's on or off), then the scripts the player added. */
export function mergeScripts(theirs = [], ours = []) {
    const old = new Map((theirs || []).map(s => [s.scriptName, s]));
    const out = (ours || []).map(s => {
        const copy = structuredClone(s);
        const had = old.get(s.scriptName);
        if (had && typeof had.disabled === 'boolean') copy.disabled = had.disabled;
        return copy;
    });
    const names = new Set(out.map(s => s.scriptName));
    for (const s of theirs || []) if (!names.has(s.scriptName)) out.push(structuredClone(s));
    return out;
}

/** This version's blocks, then the blocks the player added. */
export function mergePrompts(theirs = [], ours = []) {
    const out = structuredClone(ours || []);
    const ids = new Set(out.map(p => p.identifier));
    for (const p of theirs || []) if (!ids.has(p.identifier)) out.push(structuredClone(p));
    return out;
}

/**
 * This version's block order, with each block on or off the way the player had it, and the blocks the player added
 * back where they were (after the block they followed). A block the player took out of the list (SillyTavern's Detach
 * keeps it in prompts, PromptManager.js detachPrompt) stays out; had holds the blocks their copy has. Orders for
 * characters this version has no order for stay as they are.
 */
export function mergeOrder(theirs = [], ours = [], added = new Set(), had = new Set()) {
    const out = [];
    for (const entry of ours || []) {
        const old = (theirs || []).find(e => String(e.character_id) === String(entry.character_id));
        if (!old) { out.push(structuredClone(entry)); continue; }
        const was = new Map((old.order || []).map(o => [o.identifier, o.enabled]));
        const order = (entry.order || [])
            .filter(o => was.has(o.identifier) || !had.has(o.identifier))
            .map(o => ({ identifier: o.identifier, enabled: was.has(o.identifier) ? !!was.get(o.identifier) : o.enabled }));
        const placed = new Set(order.map(o => o.identifier));
        (old.order || []).forEach((o, i) => {
            if (placed.has(o.identifier) || !added.has(o.identifier)) return;
            let at = 0;
            for (let j = i - 1; j >= 0; j--) {
                const k = order.findIndex(x => x.identifier === old.order[j].identifier);
                if (k >= 0) { at = k + 1; break; }
            }
            order.splice(at, 0, { identifier: o.identifier, enabled: !!o.enabled });
            placed.add(o.identifier);
        });
        out.push({ ...structuredClone(entry), order });
    }
    for (const old of theirs || []) if (!out.some(e => String(e.character_id) === String(old.character_id))) out.push(structuredClone(old));
    return out;
}

/** An installed copy brought up to the bundled version b, keeping the player's choices. */
export function updated(b, old) {
    if (b.apiId === 'sysprompt') return { ...old, content: b.preset.content, post_history: b.preset.post_history };
    const preset = { ...old, extensions: { ...(old.extensions || {}) } };
    preset.extensions.regex_scripts = mergeScripts(old.extensions?.regex_scripts, b.preset.extensions?.regex_scripts);
    if (b.apiId === 'textgenerationwebui') {
        preset.banned_tokens = mergeBans(old.banned_tokens, b.preset.banned_tokens);
        // the story switches come with the preset's text
        if (b.preset.extensions?.outrider) preset.extensions.outrider = structuredClone(b.preset.extensions.outrider);
        // 1.1 stopped carrying a context size: SillyTavern applies one on every select, over the player's (tc-ux section 1)
        if (!('max_length' in b.preset)) delete preset.max_length;
    } else {
        const ids = new Set((b.preset.prompts || []).map(p => p.identifier));
        const added = new Set((old.prompts || []).map(p => p.identifier).filter(id => !ids.has(id)));
        preset.prompts = mergePrompts(old.prompts, b.preset.prompts);
        preset.prompt_order = mergeOrder(old.prompt_order, b.preset.prompt_order, added, new Set((old.prompts || []).map(p => p.identifier)));
        preset.extensions.outrider = structuredClone(b.preset.extensions.outrider);
    }
    return preset;
}

// What an update changes in SillyTavern's live settings, and the control that shows each (sysprompt.js and
// textgen-settings.js write the setting from the control on 'input'; the rest have no control of their own)
const LIVE = {
    sysprompt: [['content', 'sysprompt_content'], ['post_history', 'sysprompt_post_history']],
    textgenerationwebui: [['banned_tokens', 'banned_tokens_textgenerationwebui'], ['extensions', null]],
    openai: [['prompts', null], ['prompt_order', null], ['extensions', null]],
};

/**
 * The preset selected for its kind gets the update in SillyTavern's live settings too (getPresetList().settings:
 * power_user.sysprompt, textgen_settings, or oai_settings), merged with what is there now, so unsaved toggles, sampler
 * numbers, and a connection stay as they are. Nothing is selected or reloaded: picking the preset again would load the
 * saved copy over them, switch the system prompt on (sysprompt.js), and on Chat Completion change the connection, which
 * drops a Text Completion one. The kind not in use gets it too, so switching to it sends the new version.
 */
function updateLive(b, pm) {
    const live = pm.getPresetList?.()?.settings;
    if (!live || typeof live !== 'object') return;
    const next = updated(b, live);
    for (const [key, control] of LIVE[b.apiId] || []) {
        if (control) $(`#${control}`).val(next[key]).trigger('input');
        live[key] = next[key];
    }
    // the Prompt Manager draws the blocks again, as after SillyTavern's own preset load (PromptManager.js)
    if (b.apiId === 'openai' && isChatCompletion()) ctx().eventSource?.emit?.(ctx().eventTypes?.OAI_PRESET_CHANGED_AFTER);
}

/** Brings older copies up to this version. Returns the names updated. */
export async function updatePresets() {
    const done = [];
    const { version } = await bundled();
    for (const b of (await presetStatus()).outdated) {
        const s = slot(b.apiId, b.name);
        if (!s?.pm?.savePreset) continue;
        const preset = updated(b, s.presets[s.index]);
        await s.pm.savePreset(b.name, preset, { skipUpdate: true });
        s.presets[s.index] = preset;
        if (b.apiId === 'sysprompt') versions()[b.name] = version;
        if (s.pm.getSelectedPresetName?.() === b.name) updateLive(b, s.pm);
        done.push(b.name);
    }
    if (done.length) save();
    return [...new Set(done)];
}

/**
 * What Setup's numbers need from the bundle: the version, and about how many characters each tier's rules send with
 * the switches at their defaults, in all and after the chat (the post-history), plus each tier's reply length.
 */
export async function bundleFacts() {
    const { version, list } = await bundled();
    const sp = (name) => list.find(b => b.apiId === 'sysprompt' && b.name === name)?.preset;
    const tc = (name) => list.find(b => b.apiId === 'textgenerationwebui' && b.name === name)?.preset;
    const heavy = sp('Outrider Heavy'), small = sp('Outrider');
    if (!heavy || !small) return { version, rules: null };
    const after = (p) => ruleChars(p.post_history);
    return {
        version,
        rules: {
            heavy: ruleChars(heavy.content) + after(heavy), small: ruleChars(small.content) + after(small),
            heavyAfter: after(heavy), smallAfter: after(small),
            heavyReply: Number(tc('Outrider Heavy')?.genamt) || 0, smallReply: Number(tc('Outrider')?.genamt) || 0,
        },
    };
}

/** For tests: forget the loaded bundle. */
export const forgetBundle = () => { bundle = null; };
