// Setup: which model is loaded and whether SillyTavern is set up for Outrider on it, the checks that catch settings
// that quietly make replies worse, and "Set up for this model" with Undo (tc-ux-design sections 3, 5, and 9;
// st-tc-internals.md section 9).
//
// Nothing changes without a click, with one exception the player chose themselves: a model they set up before is set
// up the same way again when it loads, with Undo. Set up changes only ordinary SillyTavern choices, through SillyTavern's
// own slash commands and controls, so SillyTavern saves them the usual way and everything works with Tack off.
import { checkSetup, pickTier, planSetup, laterChoices, setupTier, tierOf, modelLabel, shortContext, describeModel, replyStartNote, listWords, familyOfTemplate } from '../core/suzuka.js';
import { OUTRIDER, TOKENIZERS } from '../core/rules.js';
import { active, ctx, esc, num, isTextCompletion, isChatCompletion, chatSource, modelName, settings, save } from '../lib/util.js';
import { presetStatus, addPresets, updatePresets, bundleFacts, hasPreset, inList } from '../lib/presets.js';
import { readModel, startModel, modelFacts } from '../lib/model.js';
import { turn } from '../lib/turn.js';
import { charsPerToken } from '../lib/backend.js';
import * as mcqueen from './mcqueen.js';
import * as cozzene from './cozzene.js';

const TC = 'textgenerationwebui';
const BACKEND_NAMES = { koboldcpp: 'KoboldCpp', llamacpp: 'llama.cpp' };
// How long the line says what Set up just did, with Undo
const NOTICE_MS = 10 * 60 * 1000;

const state = {
    findings: [],
    facts: null,        // lib/model.js: what Tack knows about the loaded model
    tier: null,         // the Outrider tier SillyTavern is set up for on it, or null
    pick: null,         // the tier Tack recommends: { tier, alt, why }
    plan: null,         // what Set up would change for that tier
    ownPlan: null,      // what it would change keeping the player's own preset ("Keep my preset")
    presets: null,      // lib/presets.js presetStatus
    rules: null,        // the bundle's rule sizes
    notice: null,       // { text, at, undo }: what Set up just did
    busy: false,        // Set up or Undo is running
    connecting: 0,      // new connections Tack hasn't finished with yet (afterConnect)
    run: 0,             // tags each check, so a slower one never shows over a newer one (tack-audit L4)
    reread: null,       // from Speed: { seconds, tail } for the last reply
    start: null,        // from Speed: the reply start added to the last request
    systemAfterChat: 0, // from Speed: Chat Completion system messages inside or after the chat
};
let redraw = () => {};
let timer = null;
let applying = false;   // Tack's own changes are running: its events are not the player's
let forget = null;      // { model, at }: the player picked their own sampler preset; Tack forgets the setup once it settles
let forgetTimer = null;
/** Milliseconds. Tests shorten them. forget: how long a sampler pick must stand on the same model before it counts. */
export const setupTiming = { forget: 3000, forgetMax: 60000 };

// ---------- what Speed tells Setup ----------

export const noteReread = (r) => { state.reread = r; };
export const noteStart = (s) => { state.start = s; };
export const noteSystemAfterChat = (n) => { state.systemAfterChat = n; };

// ---------- reading SillyTavern ----------

function replyLength() {
    const n = Number(globalThis.document?.getElementById?.('amount_gen')?.value);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function selectedPreset() {
    try { return ctx().getPresetManager(TC)?.getSelectedPresetName?.() ?? null; } catch { return null; }
}

/** SillyTavern's Text Completion choices that Set up reads and changes. */
function current() {
    const c = ctx();
    const pu = c.powerUserSettings || {};
    const r = pu.reasoning || {};
    return {
        preset: selectedPreset(),
        maxContext: Number(c.maxContext) || 0,
        maxContextUnlocked: !!pu.max_context_unlocked,
        amountGen: replyLength(),
        sysprompt: { name: pu.sysprompt?.name ?? null, enabled: !!pu.sysprompt?.enabled },
        instruct: { preset: pu.instruct?.preset ?? null, enabled: !!pu.instruct?.enabled },
        instructSequences: pu.instruct,
        context: pu.context?.preset ?? null,
        reasoning: { name: r.name ?? null, prefix: r.prefix ?? null, suffix: r.suffix ?? null, separator: r.separator ?? null, auto_parse: !!r.auto_parse, add_to_prompts: !!r.add_to_prompts },
        tokenizer: pu.tokenizer ?? null,
    };
}

const ORIGINAL = /\{\{original\}\}/i;

/** Does the card (or a card in the group) bring a system prompt or post-history instructions that replace the player's? */
function cardPrompts(c) {
    const kept = settings().cardKept || [];
    const check = (ch) => {
        if (!ch || kept.includes(ch.avatar)) return { system: false, postHistory: false };
        const sys = String(c.chatMetadata?.system_prompt || ch.data?.system_prompt || '').trim();
        const ph = String(ch.data?.post_history_instructions || '').trim();
        return { system: !!sys && !ORIGINAL.test(sys), postHistory: !!ph && !ORIGINAL.test(ph) };
    };
    if (c.groupId != null && c.groupId !== '') {
        const g = (c.groups || []).find(x => String(x.id) === String(c.groupId));
        const members = (g?.members || []).map(a => (c.characters || []).find(ch => ch.avatar === a)).filter(Boolean);
        const each = members.map(check);
        return { system: each.some(x => x.system), postHistory: each.some(x => x.postHistory), group: true, avatars: members.filter((_, i) => each[i].system || each[i].postHistory).map(m => m.avatar) };
    }
    const ch = c.characters?.[c.characterId];
    const one = check(ch);
    return { ...one, group: false, avatars: ch && (one.system || one.postHistory) ? [ch.avatar] : [] };
}

/** Quoted phrases the sampler preset bans, when SillyTavern sends bans at all (textgen-settings.js getCustomTokenBans). */
function phraseBans(tc) {
    if (tc.send_banned_tokens === false) return 0;
    return [tc.banned_tokens, tc.global_banned_tokens].flatMap(t => String(t || '').split('\n')).map(l => l.trim()).filter(l => l.length > 1 && l.startsWith('"') && l.endsWith('"')).length;
}

/** The tier whose system prompt is in use, for the checks that need it. */
function syspromptTier(pu) {
    if (!pu.sysprompt?.enabled) return null;
    if (pu.sysprompt.name === OUTRIDER.heavy.sysprompt) return 'heavy';
    if (pu.sysprompt.name === OUTRIDER.small.sysprompt) return tierOf(selectedPreset()) === 'mistral' ? 'mistral' : 'small';
    return null;
}

function readSetup(facts) {
    const c = ctx();
    const pu = c.powerUserSettings || {};
    const tc = c.textCompletionSettings || {};
    let pm = null, presetName = null, scripts = null;
    try { pm = c.getPresetManager(); presetName = pm?.getSelectedPresetName?.() ?? null; scripts = pm?.readPresetExtensionField?.({ path: 'regex_scripts' }); } catch { /* no preset for this API */ }
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    const base = {
        api: c.mainApi, model: modelName(), presetName,
        presetHasScripts: Array.isArray(scripts) && scripts.length > 0,
        presetScriptsAllowed: !!c.extensionSettings?.preset_allowed_regex?.[pm?.apiId]?.includes(presetName),
        group: !!group, groupMode: group?.generation_mode ?? 0,
        // a disabled extension keeps its settings but never loads (extensions.js), so it does nothing
        vectorsChat: !!c.extensionSettings?.vectors?.enabled_chats && !(c.extensionSettings?.disabledExtensions || []).includes('vectors'),
    };
    if (isChatCompletion()) {
        const cc = c.chatCompletionSettings || {};
        return { ...base, source: chatSource(), replyLength: Number(cc.openai_max_tokens) || 0, systemAfterChat: state.systemAfterChat, temperature: cc.temperature,
            reasoningEffort: cc.reasoning_effort, showThoughts: !!cc.show_thoughts };
    }
    let fit = null;
    try { fit = mcqueen.fit?.() || null; } catch { fit = null; }
    return {
        ...base, backend: tc.type, temperature: tc.temp,
        instructOn: !!pu.instruct?.enabled, syspromptOn: !!pu.sysprompt?.enabled, instruct: pu.instruct,
        contextST: Number(c.maxContext) || 0, contextBackend: facts?.nCtx || null,
        template: facts?.template || null, nameFamily: facts?.template ? null : facts?.nameFamily || null,
        tier: syspromptTier(pu), syspromptName: pu.sysprompt?.name || null, postHistory: !!String(pu.sysprompt?.post_history || '').trim(),
        card: cardPrompts(c), preferPrompt: !!pu.prefer_character_prompt, preferJailbreak: !!pu.prefer_character_jailbreak,
        phraseBans: phraseBans(tc), fit, rules: state.rules, charsPerToken: charsPerToken(), reread: state.reread,
    };
}

// ---------- checking (debounced and tagged: tack-audit L4) ----------

/** Checks again soon. Many events can ask at once (a settings save, a preset pick): one check runs. */
export function refresh(delay = 250) {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; check(); }, delay);
}

const names = (list) => listWords([...new Set(list.map(b => b.name))]);

/** Reads everything and runs the checks now. fresh: ask the backend about the model again. */
export async function check({ fresh = false } = {}) {
    const run = ++state.run;
    if (!active()) {
        Object.assign(state, { findings: [], facts: null, tier: null, pick: null, plan: null, ownPlan: null, presets: null });
        redraw();
        return;
    }
    try {
        const facts = isTextCompletion() ? await readModel({ fresh }) : null;
        if (run !== state.run) return;
        let presets = null;
        try {
            presets = await presetStatus();
            state.rules = (await bundleFacts()).rules;
        } catch (e) { console.warn('[Tack] could not read the Outrider presets', e); }
        if (run !== state.run || !active()) return;

        const findings = checkSetup(readSetup(facts));
        const mine = settings();
        if (presets?.outdated.length && mine.updatesDeclined !== presets.version) {
            findings.push({
                id: 'presets_old', level: 'tip', text: `These Outrider presets are from an older version: ${names(presets.outdated)}.`,
                tip: 'Updating brings in the new wording, switches, and banned phrases. Your toggles, your sampler numbers, and anything you added stay. Text you edited inside Outrider\'s own blocks is replaced.',
                fix: 'update_presets', fix2: 'decline_updates',
            });
        }
        // On Text Completion, Set up adds the Text Completion presets and system prompts as part of setting up; the
        // Chat Completion ones are offered here, on Chat Completion
        if (presets && isChatCompletion() && !mine.presetsDeclined) {
            const tip = 'They are added to your preset lists. Nothing you have is changed or selected.';
            if (!presets.any) findings.push({ id: 'presets', level: 'tip', text: 'Outrider\'s presets are not in SillyTavern yet.', tip, fix: 'add_presets', fix2: 'decline_presets' });
            else if (presets.missing.length) findings.push({ id: 'presets_more', level: 'tip', text: `Some of Outrider's presets are not in SillyTavern yet: ${names(presets.missing)}.`, tip, fix: 'add_presets', fix2: 'decline_presets' });
        }

        let tier = null, pick = null, plan = null, ownPlan = null;
        if (facts) {
            const cur = current();
            const format = facts.template || null;
            tier = setupTier(cur, format, { own: remembered(facts)?.tier === 'own' });
            pick = pickTier({
                family: facts.format?.family, size: facts.size, context: facts.nCtx || cur.maxContext,
                rereadSeconds: tier === 'heavy' && state.reread?.tail ? state.reread.seconds : null,
            });
            plan = planSetup({ format, tier: pick.tier, nCtx: facts.nCtx, current: cur });
            ownPlan = planSetup({ format, tier: 'own', nCtx: facts.nCtx, current: cur });
            noteChoices(facts, cur);
        }
        if (state.notice && (Date.now() - state.notice.at > NOTICE_MS || state.notice.model !== modelName())) state.notice = null;
        Object.assign(state, { findings, facts, tier, pick, plan, ownPlan, presets });
    } catch (e) {
        console.warn('[Tack] setup check failed', e);
        if (run === state.run) state.findings = [];
    }
    if (run === state.run) redraw();
}

/**
 * Remembers what the player chose after Set up on this model while keeping its Outrider sampler preset (a smaller
 * context, their own system prompt, other templates for the same format), so setting the model up again when it loads
 * keeps it. Only once Tack is done with the connection, so a half-finished model swap is never taken for a choice.
 */
function noteChoices(facts, cur) {
    if (applying || state.busy || state.connecting || facts.name !== settings().lastModel) return;
    const rec = settings().setups?.[facts.name];
    if (!rec || rec.off) return;
    if (rec.tier === 'own' ? tierOf(cur.preset) : !OUTRIDER[rec.tier] || tierOf(cur.preset) !== rec.tier) return;
    // KoboldCpp's generic name can be another model now: its choices are not this record's
    if (GENERIC.test(facts.name) && rec.hash !== facts.hash) return;
    const format = facts.template || null;
    const kept = laterChoices(planSetup({ format, tier: rec.tier, nCtx: facts.nCtx, current: cur }), cur, format);
    // the context Set up picked itself is not the player's choice, even when the backend now runs a larger one (the
    // same model started again with more context: no model swap, so nothing is set up again)
    if (rec.context && Number(cur.maxContext) === Number(rec.context)) delete kept.maxContext;
    if (JSON.stringify(kept) === JSON.stringify(rec.kept || {})) return;
    if (Object.keys(kept).length) rec.kept = kept; else delete rec.kept;
    save();
}

// ---------- doing: slash commands first, SillyTavern's own controls when a command can't be exact ----------

// A name that can go into a slash command as it is. Anything else (a pipe, a macro, a quote) goes through the control.
const SAFE = /^[^|{}"\\\n\r]+$/;
const tick = () => new Promise(r => setTimeout(r, 0));

async function slash(command) {
    const run = ctx().executeSlashCommandsWithOptions;
    if (typeof run !== 'function') throw new Error('this SillyTavern can\'t run slash commands for extensions');
    const result = await run(command, { handleParserErrors: false, handleExecutionErrors: false });
    if (result?.isError) throw new Error(result.errorMessage || `${command.split(' ')[0]} failed`);
    return result;
}

/** Waits for one of SillyTavern's events that passes test, up to ms. Resolves to whether it came. */
function waitFor(name, test, ms = 3000) {
    const c = ctx();
    const ev = c.eventTypes[name];
    if (!ev) return Promise.resolve(false);
    return new Promise(resolve => {
        let done = false;
        const finish = (came) => { if (done) return; done = true; c.eventSource.removeListener?.(ev, fn); resolve(came); };
        const fn = (...args) => { if (test(...args)) finish(true); };
        c.eventSource.on(ev, fn);
        setTimeout(() => finish(false), ms);
    });
}

/**
 * Picks name with a slash command, checks it took, and falls back to SillyTavern's own control when the command
 * matched another name (/instruct, /context, and /tokenizer search loosely) or the name can't go in a command.
 */
async function choose(what, command, name, ok, control) {
    if (ok()) return;
    if (command && SAFE.test(String(name))) {
        try { await slash(command); } catch (e) { console.warn(`[Tack] ${command} failed`, e); }
    }
    if (ok()) return;
    if (control) { control(); await tick(); }
    if (!ok()) throw new Error(`SillyTavern didn't take the ${what} "${name}"`);
}

const pu = () => ctx().powerUserSettings || {};

/**
 * Stops before a command when SillyTavern's list lacks the exact name: /preset, /sysprompt, /instruct, /context, and
 * /reasoning-template would pick the closest other one (preset-manager.js, sysprompt.js: Fuse).
 */
function need(apiId, what, name) {
    if (inList(apiId, name) === false) throw new Error(`SillyTavern has no ${what} named "${name}"`);
}

const DO = {
    async preset(name) {
        if (selectedPreset() === name) return;
        need(TC, 'sampler preset', name);
        const changed = waitFor('PRESET_CHANGED', (e) => !e?.apiId || e.apiId === TC);
        await choose('sampler preset', `/preset "${name}"`, name, () => selectedPreset() === name, () => {
            const pm = ctx().getPresetManager(TC);
            const value = pm?.findPreset?.(name);
            if (value !== undefined && value !== null) pm.selectPreset(value);
        });
        // the preset's own settings land with PRESET_CHANGED; the context size goes after them
        await changed;
    },
    async contextSize(n, unlocked = null) {
        // the slider holds up to 8K until it is unlocked (power-user.js), so unlock first and lock again last
        const wantUnlocked = unlocked ?? (n > 8192 || !!pu().max_context_unlocked);
        if (wantUnlocked && !pu().max_context_unlocked) $('#max_context_unlocked').prop('checked', true).trigger('change');
        if (Number(ctx().maxContext) !== n) $('#max_context').val(n).trigger('input');
        if (!wantUnlocked && pu().max_context_unlocked) $('#max_context_unlocked').prop('checked', false).trigger('change');
        if (Number(ctx().maxContext) !== n) throw new Error(`SillyTavern didn't take the context size ${num(n)}`);
    },
    async replyLength(n) {
        if (!n || replyLength() === n) return;
        $('#amount_gen').val(n).trigger('input');
    },
    async sysprompt(name, enabled = true) {
        if (pu().sysprompt?.name !== name) need('sysprompt', 'system prompt', name);
        if (enabled && !pu().sysprompt?.enabled) await slash('/sysprompt-on');
        await choose('system prompt', `/sysprompt quiet=true forceGet=true "${name}"`, name, () => pu().sysprompt?.name === name, () => $('#sysprompt_select').val(name).trigger('change'));
        if (!enabled && pu().sysprompt?.enabled) await slash('/sysprompt-off');
        if (!!pu().sysprompt?.enabled !== enabled) throw new Error('SillyTavern didn\'t switch the system prompt');
    },
    async instruct(name, enabled = true) {
        if (pu().instruct?.preset !== name) need('instruct', 'instruct template', name);
        await choose('instruct template', `/instruct quiet=true "${name}"`, name, () => pu().instruct?.preset === name, () => $('#instruct_presets').val(name).trigger('change'));
        if (enabled && !pu().instruct?.enabled) await slash('/instruct-on');
        if (!enabled && pu().instruct?.enabled) await slash('/instruct-off');
        if (!!pu().instruct?.enabled !== enabled) throw new Error('SillyTavern didn\'t switch Instruct Mode');
    },
    async context(name) {
        if (pu().context?.preset !== name) need('context', 'context template', name);
        await choose('context template', `/context quiet=true "${name}"`, name, () => pu().context?.preset === name, () => $('#context_presets').val(name).trigger('change'));
    },
    async reasoning(name, { auto_parse = true, add_to_prompts = false, prefix = null, suffix = null, separator = null } = {}) {
        if (name && pu().reasoning?.name !== name) need('reasoning', 'reasoning template', name);
        if (name) await choose('reasoning template', `/reasoning-template quiet=true "${name}"`, name, () => pu().reasoning?.name === name, () => $('#reasoning_select').val(name).trigger('change'));
        const r = () => pu().reasoning || {};
        for (const [field, value] of [['prefix', prefix], ['suffix', suffix], ['separator', separator]]) {
            if (value !== null && r()[field] !== value) $(`#reasoning_${field}`).val(value).trigger('input');
        }
        if (!!r().auto_parse !== auto_parse) $('#reasoning_auto_parse').prop('checked', auto_parse).trigger('change');
        if (!!r().add_to_prompts !== add_to_prompts) $('#reasoning_add_to_prompts').prop('checked', add_to_prompts).trigger('change');
        if (!!r().auto_parse !== auto_parse || !!r().add_to_prompts !== add_to_prompts) throw new Error('SillyTavern didn\'t take the reasoning settings');
    },
    async tokenizer(id) {
        const key = id === TOKENIZERS.BEST_MATCH ? 'best_match' : null;
        await choose('tokenizer', key ? `/tokenizer ${key}` : null, String(id), () => Number(pu().tokenizer) === Number(id), () => $('#tokenizer').val(String(id)).trigger('change'));
    },
};

/** Carries out a plan from core/suzuka.js planSetup, in the order st-tc-internals.md section 9 gives. */
async function apply(plan) {
    const t = plan.target;
    const has = (id) => plan.steps.some(s => s.id === id);
    if (has('preset')) await DO.preset(t.sampler);
    // a sampler preset can carry its own context size (1.0's did), so check it again after any preset change
    if (t.maxContext && (has('context_size') || has('preset'))) await DO.contextSize(t.maxContext);
    if (has('sysprompt')) await DO.sysprompt(t.sysprompt, t.syspromptOn ?? true);
    if (has('instruct')) await DO.instruct(t.instruct, t.instructOn ?? true);
    if (has('context_template')) await DO.context(t.context);
    if (has('reasoning')) await DO.reasoning(t.reasoning, t.reasoningParse || { auto_parse: true, add_to_prompts: false });
    if (has('tokenizer')) await DO.tokenizer(t.tokenizer);
}

/**
 * SillyTavern's own memory of which templates go with a model (power_user.model_templates_mappings): by name, and by
 * the template's hash. With it SillyTavern picks them again on every connect, even with Tack off. Returns what each key
 * held before, for Undo. KoboldCpp's generic "ggml-model-" names are skipped, as SillyTavern skips them.
 */
const GENERIC = /^koboldcpp\/ggml-model-/;

function bindTemplates(facts, target) {
    const p = pu();
    if (!target.instruct || !target.context) return {};
    p.model_templates_mappings = p.model_templates_mappings || {};
    const keys = [];
    if (facts.name && !GENERIC.test(facts.name)) keys.push(facts.name);
    if (facts.hash) keys.push(facts.hash);
    const before = {};
    for (const k of keys) {
        const had = p.model_templates_mappings[k];
        before[k] = had === undefined ? null : structuredClone(had);
        p.model_templates_mappings[k] = { instruct: target.instruct, context: target.context };
    }
    return before;
}

/**
 * SillyTavern's "Bind to model" tick, set the way its own updateBindModelTemplatesState sets it (instruct-mode.js).
 * Its template picks ran before Tack wrote or removed the binding, so the tick showed the old state; ticked wrongly,
 * it would remove the binding (chat-templates.js bindModelTemplates).
 */
function showBinding() {
    const p = pu();
    const maps = p.model_templates_mappings || {};
    const b = maps[ctx().onlineStatus] ?? maps[p.chat_template_hash];
    const match = !!b && p.context?.preset === b.context && (!p.instruct?.enabled || p.instruct?.preset === b.instruct);
    $('#bind_model_templates').prop('checked', match);
}

/**
 * The settings Set up changes, for Undo: the choices, and the live text and switches that picking a system prompt,
 * an instruct template, or a context template replaces (sysprompt.js, instruct-mode.js, power-user.js #context_presets).
 * SillyTavern keeps unsaved edits to them in settings.json, so only this copy can bring them back.
 */
function snapshot() {
    const { instructSequences: _seq, ...rest } = current();
    const p = pu();
    return {
        ...rest,
        live: structuredClone({
            sysprompt: { content: p.sysprompt?.content ?? '', post_history: p.sysprompt?.post_history ?? '' },
            instruct: p.instruct || {},
            context: p.context || {},
            globals: { trim_sentences: !!p.trim_sentences, single_line: !!p.single_line, always_force_name2: !!p.always_force_name2 },
        }),
    };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Puts one value back through SillyTavern's own control, so the box shows it and SillyTavern saves it, then sets it. */
function putBack(id, event, value, set) {
    const $el = $(`#${id}`);
    if (typeof value === 'boolean') $el.prop('checked', value); else $el.val(value);
    $el.trigger(event);
    set(value);
}

/** Every field of saved that differs from obj, through the controls named prefix + field (instruct-mode.js, power-user.js). */
function putFields(obj, saved, prefix, skip) {
    for (const [key, value] of Object.entries(saved || {})) {
        if (skip.includes(key) || same(obj[key], value)) continue;
        putBack(`${prefix}${key}`, 'input', value, (v) => { obj[key] = structuredClone(v); });
    }
}

// The three switches a context template sets for everything (power-user.js contextControls, isGlobalSetting)
const GLOBALS = [['always_force_name2', 'always-force-name2-checkbox', 'change'], ['trim_sentences', 'trim_sentences_checkbox', 'change'], ['single_line', 'single_line', 'input']];

const backendName = (type) => BACKEND_NAMES[type] || 'the backend';
const labelFor = (facts) => modelLabel({ format: facts?.template ? facts.format : null, size: facts?.size, name: facts?.name });
const modelLine = (facts) => `${labelFor(facts)}${facts?.nCtx ? `, ${shortContext(facts.nCtx)}` : ''}`;

/**
 * The setup remembered for this model, or null. A model the player stopped setting up (their own sampler preset, or
 * Undo) keeps a record with off, so it stays stopped. KoboldCpp's generic "ggml-model-" names say nothing about the
 * model (SillyTavern skips them too), so for those the template's hash is what identifies it.
 */
function remembered(facts) {
    if (!facts) return null;
    const all = settings().setups || {};
    const generic = GENERIC.test(facts.name);
    const own = all[facts.name];
    if (own && (!generic || own.hash === facts.hash)) return own.off ? null : own;
    if (!generic || !facts.hash) return null;
    return Object.values(all).find(s => s && !s.off && s.hash === facts.hash) || null;
}

/** Stops setting this model up when it loads. */
function stopRemembering(model, hash = '') {
    const mine = settings();
    mine.setups = mine.setups || {};
    mine.setups[model] = { off: true, hash: hash || mine.setups[model]?.hash || '', at: new Date().toISOString() };
}

/** The player's later choices for a model, without names SillyTavern no longer has. */
function usable(kept) {
    if (!kept) return null;
    const out = structuredClone(kept);
    if (out.sysprompt && inList('sysprompt', out.sysprompt.name) === false) delete out.sysprompt;
    if (out.instruct && (inList('instruct', out.instruct.preset) === false || inList('context', out.context) === false)) { delete out.instruct; delete out.context; }
    if (out.reasoning && inList('reasoning', out.reasoning.name) === false) delete out.reasoning;
    return out;
}

/**
 * "Set up for this model": adds Outrider's Text Completion presets and system prompts if any are missing, then picks
 * the tier's sampler preset, the context the backend runs, the system prompt, SillyTavern's stock templates for the
 * model's format, the reasoning template, and the tokenizer, and remembers it for this model. tier: 'heavy', 'small',
 * or 'mistral'; null for the one Tack recommends; 'own' ("Keep my preset") to leave the player's sampler preset and
 * system prompt alone and add nothing to their lists. again: setting a remembered model up when it loads, keeping keep (the
 * player's later choices). Everything it changes can be undone.
 */
export async function setUp(tier = null, { again = false, keep = null } = {}) {
    if (state.busy || !active() || !isTextCompletion()) return false;
    state.busy = true;
    applying = true;
    redraw();
    let ok = false;
    try {
        const facts = await readModel();
        if (!facts) throw new Error('no model is connected');
        const mine = settings();
        const rec = mine.setups?.[facts.name];
        // kept before anything changes, so a step that fails halfway can still be undone. A Set up over one still in
        // effect on this model ("Use ... instead", or set up again on load) keeps the first one's, so Undo goes back to
        // the player's own settings, not to an earlier Set up
        const first = mine.undo?.model === facts.name && (mine.undo.unfinished || (rec && !rec.off)) ? mine.undo : null;
        mine.undo = first || { model: facts.name, at: new Date().toISOString(), before: snapshot(), wrote: {} };
        mine.undo.unfinished = true;
        save();
        // only what Set up uses: the Chat Completion presets are the player's to add
        const own = tier === 'own';
        if (!again && !own) await addPresets({ apiIds: [TC, 'sysprompt'] });
        const cur = current();
        const want = tier || pickTier({ family: facts.format?.family, size: facts.size, context: facts.nCtx || cur.maxContext }).tier;
        if (!own && (!hasPreset(TC, OUTRIDER[want].sampler) || !hasPreset('sysprompt', OUTRIDER[want].sysprompt))) throw new Error(`the ${OUTRIDER[want].sampler} preset is missing`);
        const kept = again ? usable(keep) : null;
        const plan = planSetup({ format: facts.template || null, tier: want, nCtx: facts.nCtx, current: cur, keep: kept });
        // the context Set up picks on its own (the backend's), as against a smaller one the player chose and it kept
        const ownContext = planSetup({ format: facts.template || null, tier: want, nCtx: facts.nCtx, current: cur }).target.maxContext || null;
        await apply(plan);
        // the earliest value of each binding is the player's own
        const wrote = bindTemplates(facts, plan.target);
        mine.undo.wrote = mine.undo.wrote || {};
        for (const [k, was] of Object.entries(wrote)) if (!(k in mine.undo.wrote)) mine.undo.wrote[k] = was;
        delete mine.undo.unfinished;
        showBinding();
        mine.setups = mine.setups || {};
        mine.setups[facts.name] = { tier: want, hash: facts.hash || '', family: facts.format?.family || null, context: ownContext, at: new Date().toISOString(), ...(kept && Object.keys(kept).length ? { kept } : {}) };
        mine.lastModel = facts.name;
        ctx().saveSettingsDebounced();
        save();
        const label = own ? null : OUTRIDER[want].label;
        const rereads = plan.steps.some(s => ['sysprompt', 'instruct', 'context_template', 'context_size'].includes(s.id));
        const setFor = own ? 'Set up, keeping your preset' : `Set up for ${label}`;
        state.notice = { text: again ? `Back to your ${own ? '' : 'Outrider '}setup for ${labelFor(facts)}.` : `${setFor}.`, at: Date.now(), model: facts.name, undo: true };
        const did = (id) => plan.steps.some(x => x.id === id);
        const bits = [
            did('instruct') || did('context_template') ? `${plan.target.instruct} templates` : null,
            did('context_size') ? `context ${num(plan.target.maxContext)} to match ${backendName(facts.type)}` : null,
            did('preset') && replyLength() ? `replies up to ${num(replyLength())} tokens` : null,
        ].filter(Boolean);
        toastr.success(`${again ? state.notice.text : `${setFor}${bits.length ? `: ${listWords(bits)}` : ''}.`}${rereads ? ' The next reply reads everything once.' : ''}`, 'Tack', { timeOut: 9000 });
        ok = true;
        cozzene.react('happy', again ? 'Back on track!' : own ? 'All set! Your preset stays.' : 'All set! Let\'s race!');
    } catch (e) {
        console.warn('[Tack] set up stopped', e);
        toastr.error(`Set up stopped: ${e.message || e}. Undo puts back what it changed.`, 'Tack');
    } finally {
        state.busy = false;
        applying = false;
    }
    // the system prompt and templates around the chat changed, and SillyTavern sends no event for those: Memory's
    // measured room no longer holds until the next reply measures it
    if (ok) mcqueen.forgetOverhead?.();
    await check();
    return ok;
}

/**
 * Puts back everything Set up changed, from before the first Set up on this model: the choices, and the text and
 * switches the template picks replaced, unsaved edits included. Removes the template binding it wrote and stops
 * setting the model up on load. Presets it added stay. A step that can't be done (its preset was deleted) never stops
 * the rest.
 */
export async function undo() {
    const mine = settings();
    const u = mine.undo;
    if (!u || state.busy || !active() || !isTextCompletion()) return false;
    state.busy = true;
    applying = true;
    redraw();
    let ok = false;
    const missed = [];
    const step = async (what, fn) => {
        try { await fn(); } catch (e) { console.warn('[Tack] undo could not put back', what, e); missed.push(what); }
    };
    try {
        const b = u.before;
        const live = b.live || {};
        const p = pu();
        if (b.preset && selectedPreset() !== b.preset) await step(`the sampler preset "${b.preset}"`, () => DO.preset(b.preset));
        if (b.maxContext) await step('the context size', () => DO.contextSize(b.maxContext, b.maxContextUnlocked));
        if (b.amountGen) await step('the reply length', () => DO.replyLength(b.amountGen));
        if (b.sysprompt?.name) {
            await step(`the system prompt "${b.sysprompt.name}"`, async () => {
                await DO.sysprompt(b.sysprompt.name, !!b.sysprompt.enabled);
                const sp = live.sysprompt;
                if (!sp) return;
                // sysprompt.js writes the text from these boxes on 'input'
                if (p.sysprompt.content !== sp.content) putBack('sysprompt_content', 'input', sp.content, (v) => { p.sysprompt.content = v; });
                if (p.sysprompt.post_history !== sp.post_history) putBack('sysprompt_post_history', 'input', sp.post_history, (v) => { p.sysprompt.post_history = v; });
            });
        }
        if (b.instruct?.preset) {
            await step(`the instruct template "${b.instruct.preset}"`, async () => {
                await DO.instruct(b.instruct.preset, !!b.instruct.enabled);
                putFields(p.instruct, live.instruct, 'instruct_', ['preset', 'name', 'enabled']);
            });
        }
        if (b.context) {
            await step(`the context template "${b.context}"`, async () => {
                await DO.context(b.context);
                putFields(p.context, live.context, 'context_', ['preset', 'name']);
                for (const [key, id, event] of GLOBALS) {
                    const was = live.globals?.[key];
                    if (typeof was === 'boolean' && !!p[key] !== was) putBack(id, event, was, (v) => { p[key] = v; });
                }
            });
        }
        if (b.reasoning) await step('the reasoning template', () => DO.reasoning(b.reasoning.name, b.reasoning));
        if (b.tokenizer !== null && b.tokenizer !== undefined) await step('the tokenizer', () => DO.tokenizer(Number(b.tokenizer)));
        const maps = p.model_templates_mappings || {};
        for (const [k, was] of Object.entries(u.wrote || {})) {
            if (was === null) delete maps[k]; else maps[k] = was;
        }
        showBinding();
        stopRemembering(u.model);
        mine.undo = null;
        ctx().saveSettingsDebounced();
        save();
        state.notice = null;
        if (missed.length) toastr.warning(`Undo put back the settings Set up changed, except ${listWords(missed)}, which SillyTavern no longer has or didn't take.`, 'Tack', { timeOut: 12000 });
        else toastr.info('Undo put back the settings Set up changed.', 'Tack');
        ok = !missed.length;
    } catch (e) {
        console.warn('[Tack] undo stopped', e);
        toastr.error(`Undo stopped: ${e.message || e}.`, 'Tack');
    } finally {
        state.busy = false;
        applying = false;
    }
    // anything put back, even in part, changed the prompt around the chat
    mcqueen.forgetOverhead?.();
    await check();
    return ok;
}

/**
 * A new connection: when it is a different model from last time and the player set this one up before, set it up the
 * same way again (a model swap empties the backend's memory anyway, so this costs nothing extra), with Undo. What the
 * player chose after Set up on this model while keeping its Outrider preset stays as they chose it.
 */
async function afterConnect() {
    if (!active() || !isTextCompletion()) return;
    const facts = await readModel();
    const mine = settings();
    if (!facts || !active()) return;
    const changed = mine.lastModel !== facts.name;
    mine.lastModel = facts.name;
    if (changed) save();
    const saved = remembered(facts);
    const ready = saved && (saved.tier === 'own' || (OUTRIDER[saved.tier] && hasPreset(TC, OUTRIDER[saved.tier].sampler) && hasPreset('sysprompt', OUTRIDER[saved.tier].sysprompt)));
    if (!changed || !ready) { refresh(0); return; }
    const keep = usable(saved.kept);
    const plan = planSetup({ format: facts.template || null, tier: saved.tier, nCtx: facts.nCtx, current: current(), keep });
    if (!plan.steps.length) { refresh(0); return; }
    // never in the middle of a reply
    for (let i = 0; i < 60 && turn.busy(); i++) await new Promise(r => setTimeout(r, 500));
    if (turn.busy() || modelName() !== facts.name) return;
    await setUp(saved.tier, { again: true, keep: saved.kept });
}

/**
 * The player picked a sampler preset that is not Outrider's: stop setting this model up on load (st-tc-internals
 * section 9, step 5). Only once the pick has stood on the same model for a moment: a connection profile picks its preset
 * before it connects (connection-manager TC_COMMANDS), so the model it is leaving must not lose its setup.
 */
function onPresetChanged(e) {
    refresh();
    if (applying || !active() || (e?.apiId && e.apiId !== TC) || !isTextCompletion()) return;
    const name = e?.name ?? selectedPreset();
    if (tierOf(name)) { forget = null; return; }
    const model = modelName();
    if (!model) return;
    forget = { model, at: Date.now() };
    clearTimeout(forgetTimer);
    forgetTimer = setTimeout(forgetNow, setupTiming.forget);
}

function forgetNow() {
    const f = forget;
    if (!f || !active() || !isTextCompletion()) { forget = null; return; }
    // between connections: wait for the next model to show which one the pick was for
    if (!modelName() && Date.now() - f.at < setupTiming.forgetMax) { forgetTimer = setTimeout(forgetNow, setupTiming.forget); return; }
    forget = null;
    if (modelName() !== f.model || tierOf(selectedPreset())) return;
    // what Tack already knows of the loaded model: a generic name's setup is found by its template's hash
    const facts = modelFacts();
    const rec = facts && facts.name === f.model ? remembered(facts) : null;
    // a setup that keeps the player's own preset holds for whichever preset they pick
    if (!rec || rec.tier === 'own') return;
    stopRemembering(f.model, facts.hash);
    save();
}

// ---------- the one-click fixes ----------

const setControl = (id, value) => { $(`#${id}`).val(value).trigger('input').trigger('change'); };

// Each fix changes one SillyTavern setting through its own control or command, so SillyTavern saves it the usual way.
const FIXES = {
    setup: { label: 'Set up', run: () => setUp() },
    setup_alt: { label: () => `Use ${OUTRIDER[altTier()].label} instead`, run: () => setUp(altTier()) },
    setup_own: { label: 'Keep my preset', run: () => setUp('own') },
    undo: { label: 'Undo', run: () => undo() },
    instruct_on: { label: 'Turn it on', run: () => slash('/instruct-on') },
    sysprompt_on: { label: 'Turn it on', run: () => slash('/sysprompt-on') },
    use_templates: {
        label: 'Fix it',
        run: async () => {
            const f = state.facts?.format;
            if (!f?.instruct) return;
            await DO.instruct(f.instruct, true);
            await DO.context(f.context);
        },
    },
    use_small: { label: 'Use Outrider', run: () => setUp(altSmall()) },
    mistral_preset: {
        label: 'Use Outrider Mistral',
        run: async () => {
            if (!hasPreset(TC, OUTRIDER.mistral.sampler)) await addPresets({ apiIds: [TC], names: [OUTRIDER.mistral.sampler] });
            await DO.preset(OUTRIDER.mistral.sampler);
        },
    },
    prefer_prompt_off: { label: 'Use mine', run: () => $('#prefer_character_prompt').prop('checked', false).trigger('input') },
    prefer_jailbreak_off: { label: 'Use mine', run: () => $('#prefer_character_jailbreak').prop('checked', false).trigger('input') },
    card_leave: {
        label: 'Leave it',
        run: () => {
            const mine = settings();
            mine.cardKept = [...new Set([...(mine.cardKept || []), ...cardPrompts(ctx()).avatars])];
            save();
        },
    },
    group_join: { label: 'Use "Join character cards"', run: () => $('#rm_group_generation_mode').val('1').trigger('change') },
    vectors_off: { label: 'Turn it off for chats', run: () => $('#vectors_enabled_chats').prop('checked', false).trigger('input').trigger('change') },
    mistral_temp: { label: 'Use 0.4', run: () => { setControl('temp_textgenerationwebui', 0.4); setControl('temp_counter_textgenerationwebui', 0.4); } },
    reply_length: { label: 'Use 2,048', run: () => setControl('openai_max_tokens', 2048) },
    reasoning_low: { label: 'Use Low', run: () => $('#openai_reasoning_effort').val('low').trigger('change').trigger('input') },
    reasoning_off: { label: 'Untick it', run: () => $('#openai_show_thoughts').prop('checked', false).trigger('input').trigger('change') },
    allow_scripts: {
        label: 'Allow them',
        run: () => {
            const c = ctx();
            const pm = c.getPresetManager();
            const preset = pm?.getSelectedPresetName();
            const all = c.extensionSettings;
            all.preset_allowed_regex = all.preset_allowed_regex || {};
            const list = all.preset_allowed_regex[pm.apiId] = all.preset_allowed_regex[pm.apiId] || [];
            if (preset && !list.includes(preset)) list.push(preset);
            c.saveSettingsDebounced();
            toastr.info('Reload the chat (or the page) so the scripts take effect.', 'Tack');
        },
    },
    context_match: {
        label: 'Match the backend',
        run: async () => {
            const facts = state.facts || await readModel();
            if (!facts?.nCtx) return;
            const plan = planSetup({ format: null, tier: 'small', nCtx: facts.nCtx, current: current() });
            if (plan.target.maxContext) await DO.contextSize(plan.target.maxContext);
        },
    },
    add_presets: {
        label: 'Add them',
        run: async () => {
            const added = await addPresets();
            if (added.length) toastr.success(`Added ${listWords(added)}. Pick them from your preset lists.`, 'Tack', { timeOut: 9000 });
            else toastr.info('They were already there.', 'Tack');
        },
    },
    update_presets: {
        label: 'Update them',
        run: async () => {
            const done = await updatePresets();
            if (done.length) toastr.success(`Updated ${listWords(done)}.`, 'Tack', { timeOut: 9000 });
        },
    },
    // two separate answers: no to adding the presets, and no to this version's update (a newer one asks again)
    decline_presets: { label: 'No thanks', run: () => { settings().presetsDeclined = true; save(); } },
    decline_updates: { label: 'Not now', run: () => { settings().updatesDeclined = state.presets?.version || true; save(); } },
};

/** The small tier for this model: Outrider, with the Mistral samplers on a Mistral format. */
function altSmall() {
    const fam = state.facts?.format?.family || familyOfTemplate(pu().instruct);
    return String(fam || '').startsWith('mistral') ? 'mistral' : 'small';
}
/** The other tier from the one in use (or the one recommended, before Set up). */
function altTier() {
    if (state.tier === 'own') return state.pick?.tier || altSmall();
    if (state.tier) return state.tier === 'heavy' ? altSmall() : 'heavy';
    return state.pick?.alt || 'heavy';
}
const labelOf = (fix) => (typeof FIXES[fix]?.label === 'function' ? FIXES[fix].label() : FIXES[fix]?.label);

export async function runFix(fix) {
    try { await FIXES[fix]?.run(); } catch (e) { console.warn('[Tack] fix failed', fix, e); toastr.error(`That did not work: ${e.message || e}`, 'Tack'); }
    refresh(300);
}

// ---------- the panel ----------

const things = (n) => `${n} ${n === 1 ? 'thing' : 'things'} to look at`;
const cap = (s) => s.replace(/^./, c => c.toUpperCase());

export function setupLine() {
    const f = state.findings;
    const bad = f.filter(x => x.level === 'bad').length;
    const warn = f.filter(x => x.level === 'warn').length;
    if (isTextCompletion()) {
        if (state.busy) return { text: 'Setting up.', tone: 'quiet' };
        if (!modelName()) return { text: 'Connect to a model, and Tack checks its setup.', tone: 'quiet' };
        if (!state.facts) return { text: 'Reading the model.', tone: 'quiet' };
        const label = modelLine(state.facts);
        const tone = bad ? 'bad' : warn ? 'warn' : null;
        // Set up fixes most of what the checks find, so its button stays on the line until SillyTavern is set up
        if (!state.tier) return { text: `${label}. Not set up yet${tone ? `, and ${things(bad + warn)}` : ''}.`, tone: tone || 'quiet', action: { act: 'setup', label: 'Set up' } };
        if (state.notice && settings().undo) return { text: state.notice.text, tone: tone || 'ok', action: { act: 'undo', label: 'Undo' } };
        const setFor = state.tier === 'own' ? 'Set up with your own preset' : `Set up for ${OUTRIDER[state.tier].label}`;
        return { text: `${label}. ${setFor}.${tone ? ` ${cap(things(bad + warn))}.` : ''}`, tone: tone || 'ok' };
    }
    if (!f.length) return { text: 'Nothing wrong found.', tone: 'ok' };
    if (!bad && !warn) return { text: `${f.length} ${f.length === 1 ? 'suggestion' : 'suggestions'}.`, tone: 'quiet' };
    return { text: `${cap(things(bad + warn))}.`, tone: bad ? 'bad' : 'warn' };
}

const button = (fix) => (fix && FIXES[fix] ? `<div class="menu_button tack-button" data-fix="${esc(fix)}">${esc(labelOf(fix))}</div>` : '');
export const note = (tone, text, tip, ...fixes) => `<div class="tack-note is-${tone}"><div>${esc(text)}</div>${tip ? `<div class="tack-tip">${esc(tip)}</div>` : ''}${fixes.map(button).join('')}</div>`;
const quiet = (text) => `<div class="tack-quiet">${esc(text)}</div>`;
const link = (act, text) => `<span class="tack-link" data-fix="${esc(act)}">${esc(text)}</span>`;

/** What Set up would do, in one or two sentences. */
function planWords(plan, facts) {
    const t = plan.target;
    const parts = [t.sampler === t.sysprompt ? t.sysprompt : `${t.sysprompt} with the ${t.sampler} samplers`];
    if (t.instruct) parts.push(`the ${t.instruct} templates`);
    if (t.maxContext) parts.push(`${num(t.maxContext)} tokens of context to match ${backendName(facts.type)}`);
    if (t.reasoning) parts.push(`the ${t.reasoning} reasoning template`);
    if (t.tokenizer !== null && t.tokenizer !== undefined) parts.push('the Best match tokenizer');
    const adds = state.presets?.missing?.some(b => b.apiId !== 'openai') ? 'adds the Outrider presets, then ' : '';
    let text = `Set up ${adds}picks ${listWords(parts)}.`;
    if (!t.instruct) text += ' Tack can\'t read this model\'s format, so it leaves your instruct and context templates as they are.';
    return text;
}

/** What "Keep my preset" would do: everything Set up does but the presets. */
function ownWords(plan, facts) {
    const t = plan.target;
    const did = (id) => plan.steps.some(s => s.id === id);
    const parts = [
        t.instruct && (did('instruct') || did('context_template')) ? `the ${t.instruct} templates` : null,
        did('context_size') ? `${num(t.maxContext)} tokens of context to match ${backendName(facts.type)}` : null,
        did('reasoning') ? `the ${t.reasoning} reasoning template` : null,
        did('tokenizer') ? 'the Best match tokenizer' : null,
    ].filter(Boolean);
    const yours = t.sampler ? `your own preset (${t.sampler})` : 'your own preset';
    return parts.length
        ? `Or keep ${yours}: Tack picks only ${listWords(parts)}, and adds nothing to your lists.`
        : `Or keep ${yours}: your templates and context already fit this model, and Tack remembers that for it.`;
}

function tcDetails(links) {
    const out = [];
    const facts = state.facts;
    if (!facts) return [];
    out.push(`<div class="tack-quiet tack-why">${esc(describeModel({ format: facts.format, from: facts.from, size: facts.size, nCtx: facts.nCtx, backendName: BACKEND_NAMES[facts.type] || '' }))}</div>`);
    const started = replyStartNote(state.start);
    if (started) out.push(note('ok', started));
    let fit = null;
    try { fit = mcqueen.fit?.() || null; } catch { fit = null; }
    if (fit && state.tier) out.push(quiet(`About ${num(Math.max(0, fit.chat))} of your ${num(Number(ctx().maxContext) || 0)} tokens are left for the chat, roughly ${fit.exchanges} ${fit.exchanges === 1 ? 'exchange' : 'exchanges'}.`));
    if (!state.tier && state.plan && !state.busy) {
        const why = state.pick?.tier !== 'heavy' && state.pick?.why ? ` ${state.pick.why}` : '';
        out.push(`<div class="tack-note is-quiet"><div>${esc(planWords(state.plan, facts) + why)}</div><div class="tack-tip tack-why">Undo puts your settings back, except changes to your sampler preset you never saved. Presets it adds stay in your lists.</div>${button('setup')} ${link('setup_alt', labelOf('setup_alt'))}</div>`);
        if (state.ownPlan) out.push(`<div class="tack-note is-quiet"><div>${esc(ownWords(state.ownPlan, facts))}</div>${button('setup_own')}</div>`);
    } else if (state.tier && !state.busy) {
        links.push(link('setup_alt', labelOf('setup_alt')));
        if (state.tier !== 'own' && state.ownPlan) links.push(link('setup_own', labelOf('setup_own')));
    }
    return out;
}

/** What opens under the setup line: what Tack sees, Set up, every finding with its fix, Undo, and Check again. */
export function setupDetails() {
    const links = [];
    const out = isTextCompletion() ? tcDetails(links) : [];
    out.push(...state.findings.map(f => note(f.level, f.text, f.tip, f.fix, f.fix2)));
    if (!out.length) out.push(quiet('Nothing wrong found in the setup.'));
    const u = settings().undo;
    if (u && isTextCompletion() && u.model === modelName()) links.push(link('undo', 'Undo set up'));
    links.push('<span class="tack-link" data-act="recheck">Check again</span>');
    out.push(`<div class="tack-links">${links.join('')}</div>`);
    return out.join('');
}

export function bind($el) {
    $el.on('click', '[data-fix]', function (e) { e?.stopPropagation?.(); runFix(this.dataset.fix); });
    $el.on('click', '[data-act="setup"]', (e) => { e?.stopPropagation?.(); runFix('setup'); });
    $el.on('click', '[data-act="undo"]', (e) => { e?.stopPropagation?.(); runFix('undo'); });
    $el.on('click', '[data-act="recheck"]', () => { state.notice = null; check({ fresh: true }); });
}

export function onSwitch() { refresh(0); }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    startModel();
    const on = (name, fn) => { if (ev[name]) c.eventSource.on(ev[name], fn); };
    // not awaited: SillyTavern waits for ONLINE_STATUS_CHANGED's listeners, and its own template pick comes after them
    on('ONLINE_STATUS_CHANGED', (status) => {
        state.notice = null;
        // Speed's last reread and reply start were the old model's: the slow-reread check and the reply-start note
        // wait for this one's first reply
        state.reread = null;
        state.start = null;
        // a sampler pick just before another model connected was that model's (a connection profile), not this one's
        if (forget && status && status !== 'no_connection' && String(status) !== forget.model) forget = null;
        state.connecting++;
        setTimeout(() => {
            afterConnect().catch(e => console.warn('[Tack] after connect', e)).finally(() => { state.connecting = Math.max(0, state.connecting - 1); });
        }, 0);
    });
    on('PRESET_CHANGED', onPresetChanged);
    for (const n of ['MAIN_API_CHANGED', 'SETTINGS_UPDATED', 'OAI_PRESET_CHANGED_AFTER', 'CHAT_CHANGED']) on(n, () => refresh());
    refresh(0);
}

// For tests and the console (window.Tack) only.
export const setupState = () => state;
export const setupFindings = () => state.findings;
