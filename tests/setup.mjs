// node tests/setup.mjs
// The Setup row (pieces/setup.js) with lib/model.js and lib/presets.js, against the fake SillyTavern in
// tests/fakest.mjs. The fake answers SillyTavern's /props route with tools/mock-kobold.cjs's own handler, and runs the
// slash commands and controls Setup uses the way SillyTavern 1.18 does (sources named at each). No server, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { makeST, CHATML, sleep } from './fakest.mjs';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(10); } };

// ---------- the mock backend, driven without a server ----------

const require = createRequire(import.meta.url);
const mock = require('../tools/mock-kobold.cjs');

function callMock(method, url, body = null) {
    return new Promise((resolve) => {
        const req = new EventEmitter();
        Object.assign(req, { method, url });
        const res = {
            writeHead(code) { this.code = code; },
            write() {},
            end(s) { resolve({ code: this.code, body: s ? JSON.parse(s) : null }); },
        };
        mock.handler(req, res);
        process.nextTick(() => { if (body) req.emit('data', JSON.stringify(body)); req.emit('end'); });
    });
}

await test('the mock backend answers /props with a real template, and lays out messages for a token count', async () => {
    const props = await callMock('GET', '/props');
    assert.equal(props.code, 200);
    assert.ok(props.body.chat_template.includes('<|turn>'), 'the Gemma 4 31B fixture');
    assert.equal(props.body.default_generation_settings.n_ctx, 16384);
    const count = await callMock('POST', '/api/extra/tokencount', { messages: [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'Hi.' }] });
    assert.equal(count.body.prompt, '<bos><|turn>system\nRules.<turn|>\n<|turn>user\nHi.<turn|>\n<|turn>model\n<|channel>thought\n<channel|>');
    assert.ok(count.body.value > 0);
    assert.equal((await callMock('POST', '/api/extra/tokencount', { prompt: 'x'.repeat(36) })).body.value, 10);
    assert.equal((await callMock('POST', '/mock/template', { file: 'Mistral-Small-3.2-24B-Instruct-2506.jinja' })).body.chars > 0, true);
    assert.ok((await callMock('GET', '/props')).body.chat_template.includes('[SYSTEM_PROMPT]'));
    await callMock('POST', '/mock/template', { file: 'google-gemma-4-31B-it.jinja' });
});

// ---------- the fake SillyTavern ----------

const st = makeST();
const c = st.ctx;
const GEMMA = 'koboldcpp/gemma-4-31B-it-Q6_K';
const MISTRAL = 'koboldcpp/Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M';
const seq = (name, input, output, system) => ({ name, input_sequence: input, output_sequence: output, system_sequence: system });
// SillyTavern's stock templates (default/content/presets), in its list order
const INSTRUCT = [
    { ...CHATML, name: 'ChatML' }, seq('Gemma 2', '<start_of_turn>user\n', '<start_of_turn>model\n', ''),
    seq('Gemma 4', '<|turn>user\n', '<|turn>model\n', '<|turn>system\n'),
    seq('Llama 3 Instruct', '<|start_header_id|>user<|end_header_id|>\n\n', '<|start_header_id|>assistant<|end_header_id|>\n\n', ''),
    seq('Mistral V7', '[INST] ', ' ', '[SYSTEM_PROMPT] '), seq('Mistral V7-Tekken', '[INST]', '', '[SYSTEM_PROMPT]'),
];
const CONTEXT = ['ChatML', 'Gemma 2', 'Gemma 4', 'Llama 3 Instruct', 'Mistral V7', 'Mistral V7-Tekken'];
const REASONING = [
    { name: 'DeepSeek', prefix: '<think>\n', suffix: '\n</think>', separator: '\n\n' },
    { name: 'Gemma 4', prefix: '<|channel>thought\n', suffix: '<channel|>', separator: '\n\n' },
];
const TOKENIZERS = { best_match: 99, llama3: 12, mistral: 17, gemma: 13 };

const pu = c.powerUserSettings;
// The player's live settings carry edits they never saved into the templates (SillyTavern keeps them in settings.json)
const UNSAVED = {
    sysprompt: { content: 'Write the next reply. Keep it short.', post_history: 'Stay in the scene.' },
    outputSuffix: '<|im_end|>\n\n',
    story: '{{system}} My own story string.',
};
Object.assign(pu, {
    instruct: { ...CHATML, preset: 'ChatML', enabled: true, output_suffix: UNSAVED.outputSuffix },
    context: { preset: 'ChatML', story_string: UNSAVED.story, story_string_position: 0 },
    sysprompt: { name: 'Neutral - Chat', ...UNSAVED.sysprompt, enabled: false },
    trim_sentences: true, single_line: false, always_force_name2: false,
    reasoning: { ...REASONING[0], auto_parse: false, add_to_prompts: true },
    tokenizer: TOKENIZERS.llama3,
    max_context_unlocked: false,
    prefer_character_prompt: true,
    prefer_character_jailbreak: true,
    model_templates_mappings: { 'koboldcpp/some-other-model': { instruct: 'ChatML', context: 'ChatML' } },
});
c.maxContext = 8192;
c.onlineStatus = GEMMA;
let amount = 300;
const log = [];       // what SillyTavern did, in order
const fired = [];     // every control Tack changed, as "#id event"
const toasts = [];
globalThis.toastr = { info: (m) => toasts.push(['info', m]), success: (m) => toasts.push(['success', m]), error: (m) => toasts.push(['error', m]), warning: (m) => toasts.push(['warning', m]) };
globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
document.getElementById = (id) => (id === 'amount_gen' ? { value: String(amount) } : null);

// The preset lists. Text Completion and the Advanced Formatting lists are keyed by name (preset-manager.js isKeyedApi).
const lists = {
    textgenerationwebui: { keyed: true, presets: [{ temp: 1, genamt: 300, max_length: 4096 }], names: ['Universal-Light'], selected: 'Universal-Light' },
    sysprompt: { keyed: true, presets: [{ name: 'Neutral - Chat', content: 'Write the next reply.', post_history: '' }], names: ['Neutral - Chat'] },
    openai: { keyed: false, presets: [{}], names: { Default: 0 }, selected: 'Default' },
};
const saved = [];
// SillyTavern's live settings for each kind (preset-manager.js getPresetList().settings)
const liveOf = (apiId) => ({ textgenerationwebui: c.textCompletionSettings, sysprompt: pu.sysprompt, openai: c.chatCompletionSettings }[apiId]);
c.getPresetManager = (apiId = c.mainApi) => {
    const l = lists[apiId];
    if (!l) return null;
    return {
        apiId, select: apiId === 'sysprompt' ? '#sysprompt_select' : `#settings_preset_${apiId}`,
        getPresetList: () => ({ presets: l.presets, preset_names: l.names, settings: liveOf(apiId) }),
        isKeyedApi: () => l.keyed,
        getSelectedPresetName: () => (apiId === 'sysprompt' ? pu.sysprompt.name : l.selected),
        findPreset: (name) => (l.keyed ? (l.names.includes(name) ? name : undefined) : l.names[name]),
        selectPreset: (value) => selectSampler(apiId, value),
        savePreset: async (name, preset) => { saved.push({ apiId, name, preset: structuredClone(preset) }); },
        readPresetExtensionField: () => [],
    };
};
const tcPreset = (name) => lists.textgenerationwebui.presets[lists.textgenerationwebui.names.indexOf(name)];

/**
 * Selecting a sampler preset: the select shows it at once, and its settings land a moment later, with PRESET_CHANGED
 * after them (textgen-settings.js: the change handler awaits, then emits). A preset with max_length sets the context.
 */
function selectSampler(apiId, value) {
    const l = lists[apiId];
    const name = l.keyed ? value : Object.keys(l.names).find(k => l.names[k] === value);
    l.selected = name;
    setTimeout(async () => {
        if (apiId === 'textgenerationwebui') {
            const p = tcPreset(name) || {};
            if (p.genamt) amount = p.genamt;
            if (p.max_length) c.maxContext = p.max_length;
            // selectPreset (textgen-settings.js): every setting the preset has, over the live ones
            const tc = c.textCompletionSettings;
            if (p.temp !== undefined) tc.temp = p.temp;
            if (p.banned_tokens !== undefined) tc.banned_tokens = p.banned_tokens;
            tc.extensions = structuredClone(p.extensions || {});
            log.push(`preset applied: ${name}`);
        }
        if (apiId === 'openai') {
            // onSettingsPresetChange (openai.js): the saved preset's blocks, order, and extensions replace the live ones
            const p = l.presets[l.names[name]] || {};
            for (const k of ['prompts', 'prompt_order', 'extensions']) if (p[k] !== undefined) c.chatCompletionSettings[k] = structuredClone(p[k]);
        }
        await st.emit('PRESET_CHANGED', { apiId, name });
    }, 20);
}

// ---------- SillyTavern's controls, as their handlers change its settings ----------

function slider(v) {
    const unlocked = !!pu.max_context_unlocked;
    const min = 512, step = unlocked ? 512 : 64, max = unlocked ? 2097152 : 8192;
    c.maxContext = Math.min(max, Math.max(min, Math.round((Number(v) - min) / step) * step + min));
    log.push(`context: ${c.maxContext}`);
}

function fire(sel, ev, p) {
    fired.push(`${sel} ${ev}`);
    const pick = (list, name) => list.find(x => (x.name ?? x) === name);
    switch (`${sel} ${ev}`) {
        case '#max_context input': return slider(p.val);
        case '#max_context_unlocked change':
            pu.max_context_unlocked = !!p.checked;
            // power-user.js switchMaxContextSize: a value above the new maximum is pulled down to it
            if (!pu.max_context_unlocked && c.maxContext > 8192) slider(8192);
            return;
        case '#sysprompt_select change': {
            const s = pick(lists.sysprompt.presets, p.val);
            if (!s) return;
            // sysprompt.js: picking one switches the system prompt on
            pu.sysprompt = { ...structuredClone(s), enabled: true };
            return log.push(`sysprompt: ${s.name}`);
        }
        case '#instruct_presets change': {
            const t = pick(INSTRUCT, p.val);
            if (t) { pu.instruct = { ...structuredClone(t), preset: t.name, enabled: pu.instruct.enabled }; log.push(`instruct: ${t.name}`); }
            return;
        }
        case '#context_presets change': {
            if (!CONTEXT.includes(p.val)) return;
            // power-user.js: the template's story string, and the three switches it sets for everything (their defaults)
            pu.context = { preset: p.val, story_string: `{{system}} (${p.val})`, story_string_position: 0 };
            Object.assign(pu, { trim_sentences: false, single_line: false, always_force_name2: true });
            return log.push(`context template: ${p.val}`);
        }
        case '#reasoning_select change': {
            const r = pick(REASONING, p.val);
            if (r) pu.reasoning = { ...pu.reasoning, ...structuredClone(r) };
            return;
        }
        case '#reasoning_auto_parse change': pu.reasoning.auto_parse = !!p.checked; return;
        case '#reasoning_add_to_prompts change': pu.reasoning.add_to_prompts = !!p.checked; return;
        case '#reasoning_prefix input': pu.reasoning.prefix = p.val; return;
        case '#reasoning_suffix input': pu.reasoning.suffix = p.val; return;
        case '#reasoning_separator input': pu.reasoning.separator = p.val; return;
        case '#tokenizer change': pu.tokenizer = Number(p.val); return;
        case '#amount_gen input': amount = Number(p.val); return;
        case '#prefer_character_prompt input': pu.prefer_character_prompt = !!p.checked; return;
        case '#prefer_character_jailbreak input': pu.prefer_character_jailbreak = !!p.checked; return;
        case '#settings_preset_textgenerationwebui change': return selectSampler('textgenerationwebui', p.val);
        case '#settings_preset_openai change': return selectSampler('openai', Number(p.val));
        default: return undefined;
    }
}

const ticks = {};     // the last checked state Tack gave each checkbox, by selector
function element(sel) {
    const p = {};
    const api = new Proxy({}, {
        get(_t, k) {
            if (k === 'length') return 1;
            if (k === 'then' || typeof k === 'symbol') return undefined;
            if (k === 'val') return (v) => { if (v === undefined) return sel === '#amount_gen' ? String(amount) : undefined; p.val = v; return api; };
            if (k === 'prop') return (name, v) => { if (v === undefined) return undefined; if (name === 'checked') { p.checked = v; ticks[sel] = v; } return api; };
            if (k === 'trigger') return (ev) => { fire(sel, ev, p); return api; };
            return () => api;
        },
    });
    return api;
}
globalThis.$ = globalThis.jQuery = (x) => (typeof x === 'string' ? element(x) : element(''));

// ---------- SillyTavern's slash commands (slash-commands.js, sysprompt.js, reasoning.js, preset-manager.js) ----------

// Fuse, as SillyTavern uses it for /instruct and /context, can rank a shorter name that the query contains above the
// exact one ("Mistral V7" for "Mistral V7-Tekken"). This picks the first name in list order that the query contains
// or that contains the query, which has that flaw.
const fuzzy = (names, q) => names.find(x => q.toLowerCase().includes(x.toLowerCase()) || x.toLowerCase().includes(q.toLowerCase()));
const exactOrFuzzy = (names, q) => names.find(x => x.toLowerCase() === q.toLowerCase()) || fuzzy(names, q);
const commands = [];
let failInstruct = false;

c.executeSlashCommandsWithOptions = async (text) => {
    commands.push(text);
    const m = /^\/([\w-]+)((?:\s+\w+=\S+)*)\s*(?:"([^"]*)"|(\S+))?\s*$/.exec(text.trim());
    if (!m) throw new Error(`parser error: ${text}`);
    const [, name, namedRaw, quoted, bare] = m;
    const args = Object.fromEntries([...(namedRaw || '').matchAll(/(\w+)=(\S+)/g)].map(x => [x[1], x[2]]));
    const value = quoted ?? bare ?? '';
    const ok = (pipe) => ({ isError: false, pipe });
    switch (name) {
        case 'preset': {
            const found = exactOrFuzzy(lists.textgenerationwebui.names, value);
            if (found) selectSampler('textgenerationwebui', found);
            return ok(found || '');
        }
        case 'sysprompt-on': pu.sysprompt.enabled = true; return ok('');
        case 'sysprompt-off': pu.sysprompt.enabled = false; return ok('');
        case 'sysprompt': {
            if (!pu.sysprompt.enabled && args.forceGet !== 'true') return ok('');
            const found = exactOrFuzzy(lists.sysprompt.names, value);
            if (found) fire('#sysprompt_select', 'change', { val: found });
            return ok(found || '');
        }
        case 'instruct': {
            if (failInstruct) throw new Error('instruct failed');
            const found = fuzzy(INSTRUCT.map(t => t.name), value);
            if (!found) return ok('');
            // selectInstructPreset: picks it and switches Instruct Mode on
            fire('#instruct_presets', 'change', { val: found });
            pu.instruct.enabled = true;
            return ok(found);
        }
        case 'instruct-on': pu.instruct.enabled = true; return ok('');
        case 'instruct-off': pu.instruct.enabled = false; return ok('');
        case 'context': {
            const found = fuzzy(CONTEXT, value);
            if (found) fire('#context_presets', 'change', { val: found });
            return ok(found || '');
        }
        case 'reasoning-template': {
            const found = exactOrFuzzy(REASONING.map(r => r.name), value);
            if (found) fire('#reasoning_select', 'change', { val: found });
            return ok(found || '');
        }
        case 'tokenizer': if (TOKENIZERS[value] != null) pu.tokenizer = TOKENIZERS[value]; return ok(value);
        default: throw new Error(`unknown command /${name}`);
    }
};

// SillyTavern's /props route, answered by the mock backend (text-completions.js: the backend's props plus the hash)
let propsDelay = 0;
let propsFails = false;
let propsContext = 0;   // the backend started with another context than the mock's
st.route(/\/api\/backends\/text-completions\/props/, async (e) => {
    if (propsDelay) await sleep(propsDelay);
    if (propsFails) return new Response('no template', { status: 500 });
    const out = (await callMock('GET', '/props')).body;
    if (propsContext) Object.assign(out, { n_ctx: propsContext, default_generation_settings: { ...out.default_generation_settings, n_ctx: propsContext } });
    return { ...out, chat_template_hash: createHash('sha256').update(out.chat_template).digest('hex') };
});
const hashOf = async () => createHash('sha256').update((await callMock('GET', '/props')).body.chat_template).digest('hex');
const useTemplate = (file) => callMock('POST', '/mock/template', { file });

const { startTurn, isOwnRequest } = await import('../lib/turn.js');
const model = await import('../lib/model.js');
const setup = await import('../pieces/setup.js');
const presets = await import('../lib/presets.js');
const util = await import('../lib/util.js');
const backend = await import('../lib/backend.js');
const memory = await import('../pieces/mcqueen.js');
model.timing.settle = 0;
model.timing.wait = 0;
startTurn();
let draws = 0;
setup.start(() => { draws++; });
const state = setup.setupState;
const mine = () => c.extensionSettings.tack;
// is the model set up again when it loads? (a model the player stopped keeps a record with off)
const remembers = (model) => !!mine().setups?.[model] && !mine().setups[model].off;
setup.setupTiming.forget = 60;
const ids = () => setup.setupFindings().map(f => f.id);
const connect = async (name, file) => {
    if (file) await useTemplate(file);
    c.onlineStatus = name;
    await st.emit('ONLINE_STATUS_CHANGED', name);
};
await sleep(50);

// ---------- reading the model ----------

await test('Tack reads the model through SillyTavern\'s /props route, marked as its own, never a generate route', async () => {
    const from = st.requests.length;
    await setup.check({ fresh: true });
    const asked = st.since(from, /\/props/);
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].body, { api_server: 'http://127.0.0.1:5001', api_type: 'koboldcpp' });
    assert.ok(isOwnRequest(asked[0].init), 'tagged as Tack\'s own, so no part counts it as another extension\'s');
    assert.equal(st.since(from, /generate/).length, 0);
    const f = model.modelFacts();
    assert.deepEqual([f.format.family, f.from, f.nCtx, f.size.total], ['gemma4', 'template', 16384, 31]);
    // read once per connection
    await setup.check();
    assert.equal(st.since(from, /\/props/).length, 1);
});

await test('the Setup line before Set up: the model, its context, and the button', () => {
    const line = setup.setupLine();
    assert.equal(line.text, 'Gemma 4 31B, 16K. Not set up yet, and 2 things to look at.');
    assert.equal(line.tone, 'bad');
    assert.deepEqual(line.action, { act: 'setup', label: 'Set up' });
    assert.deepEqual(ids().filter(i => ['template_mismatch', 'sysprompt_off', 'context_unused'].includes(i)).sort(), ['context_unused', 'sysprompt_off', 'template_mismatch']);
    const details = setup.setupDetails();
    assert.ok(details.includes('What Tack sees: Gemma 4 (from the model&#39;s own template), about 31B, and 16,384 tokens of context in KoboldCpp.'));
    assert.ok(details.includes('Set up adds the Outrider presets, then picks Outrider Heavy, the Gemma 4 templates, 16,384 tokens of context to match KoboldCpp, the Gemma 4 reasoning template, and the Best match tokenizer.'));
    assert.ok(details.includes('Use Outrider instead'));
    // what Undo can't put back: unsaved changes to the sampler preset it switches away from (picking it again loads
    // the saved copy), and the presets Set up added
    assert.ok(details.includes('<div class="tack-tip tack-why">Undo puts your settings back, except changes to your sampler preset you never saved. Presets it adds stay in your lists.</div>'));
    assert.ok(!details.includes('data-fix="add_presets"'), 'on Text Completion, Set up adds them');
});

let hash;
await test('Set up: adds the presets, then each step in SillyTavern\'s order, each one checked', async () => {
    hash = await hashOf();
    pu.model_templates_mappings[hash] = { instruct: 'ChatML', context: 'ChatML' };
    const from = st.requests.length;
    commands.length = 0; log.length = 0;
    assert.equal(await setup.setUp(), true);
    assert.deepEqual(commands, [
        '/preset "Outrider Heavy"',
        '/sysprompt-on',
        '/sysprompt quiet=true forceGet=true "Outrider Heavy"',
        '/instruct quiet=true "Gemma 4"',
        '/context quiet=true "Gemma 4"',
        '/reasoning-template quiet=true "Gemma 4"',
        '/tokenizer best_match',
    ]);
    // the context goes in after the preset's own settings landed, so the preset can't put its own back over it
    assert.ok(log.indexOf('preset applied: Outrider Heavy') < log.indexOf('context: 16384'), log.join(' | '));
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Heavy');
    assert.deepEqual([c.maxContext, pu.max_context_unlocked], [16384, true]);
    assert.deepEqual([pu.sysprompt.name, pu.sysprompt.enabled], ['Outrider Heavy', true]);
    assert.deepEqual([pu.instruct.preset, pu.instruct.enabled, pu.context.preset], ['Gemma 4', true, 'Gemma 4']);
    assert.deepEqual([pu.reasoning.name, pu.reasoning.auto_parse, pu.reasoning.add_to_prompts], ['Gemma 4', true, false]);
    assert.equal(pu.tokenizer, 99);
    assert.equal(amount, 1024, 'the Heavy preset\'s reply length');
    // the presets Set up uses: every one added, none replaced. The Chat Completion ones are the player's to add.
    assert.deepEqual(saved.map(s => `${s.apiId}:${s.name}`).sort(), [
        'sysprompt:Outrider', 'sysprompt:Outrider Heavy',
        'textgenerationwebui:Outrider', 'textgenerationwebui:Outrider Heavy', 'textgenerationwebui:Outrider Mistral',
    ]);
    assert.deepEqual(mine().presetVersions, { Outrider: '1.1', 'Outrider Heavy': '1.1' });
    // SillyTavern's own binding, by name and by template hash, so it picks the templates on its own next time
    assert.deepEqual(pu.model_templates_mappings[GEMMA], { instruct: 'Gemma 4', context: 'Gemma 4' });
    assert.deepEqual(pu.model_templates_mappings[hash], { instruct: 'Gemma 4', context: 'Gemma 4' });
    // and its "Bind to model" tick says so, so ticking it never removes the binding (chat-templates.js)
    assert.equal(ticks['#bind_model_templates'], true);
    assert.equal(mine().setups[GEMMA].tier, 'heavy');
    assert.equal(mine().setups[GEMMA].hash, hash);
    assert.equal(st.since(from, /generate/).length, 0, 'never a generate route');
    const line = setup.setupLine();
    assert.equal(line.text, 'Set up for Outrider Heavy.');
    assert.deepEqual(line.action, { act: 'undo', label: 'Undo' });
    assert.ok(toasts.at(-1)[1].startsWith('Set up for Outrider Heavy: Gemma 4 templates, context 16,384 to match KoboldCpp, and replies up to 1,024 tokens.'), toasts.at(-1)[1]);
    assert.ok(toasts.at(-1)[1].endsWith('The next reply reads everything once.'));
});

await test('after Set up, the line says what it is set up for', async () => {
    state().notice = null;
    await setup.check();
    assert.equal(setup.setupLine().text, 'Gemma 4 31B, 16K. Set up for Outrider Heavy.');
    assert.equal(setup.setupLine().tone, 'ok');
    assert.ok(setup.setupDetails().includes('Use Outrider instead'));
    assert.ok(setup.setupDetails().includes('data-fix="undo"'), 'Undo stays in the details');
});

await test('Undo puts back everything Set up changed, and the bindings it wrote; the presets stay', async () => {
    commands.length = 0; log.length = 0; fired.length = 0;
    assert.equal(await setup.undo(), true);
    assert.equal(lists.textgenerationwebui.selected, 'Universal-Light');
    // Universal-Light carries a context of 4,096; the context goes back after it
    assert.deepEqual([c.maxContext, pu.max_context_unlocked], [8192, false]);
    assert.equal(amount, 300);
    assert.deepEqual([pu.sysprompt.name, pu.sysprompt.enabled], ['Neutral - Chat', false]);
    assert.deepEqual([pu.instruct.preset, pu.instruct.enabled, pu.context.preset], ['ChatML', true, 'ChatML']);
    // the text and switches the template picks replaced, edits the player never saved included
    assert.deepEqual([pu.sysprompt.content, pu.sysprompt.post_history], [UNSAVED.sysprompt.content, UNSAVED.sysprompt.post_history]);
    assert.equal(pu.instruct.output_suffix, UNSAVED.outputSuffix);
    assert.equal(pu.context.story_string, UNSAVED.story);
    assert.deepEqual([pu.trim_sentences, pu.single_line, pu.always_force_name2], [true, false, false]);
    assert.ok(fired.includes('#sysprompt_content input') && fired.includes('#trim_sentences_checkbox change'), 'through SillyTavern\'s own boxes');
    assert.deepEqual(pu.reasoning, { name: 'DeepSeek', prefix: '<think>\n', suffix: '\n</think>', separator: '\n\n', auto_parse: false, add_to_prompts: true });
    assert.equal(pu.tokenizer, 12);
    assert.equal(pu.model_templates_mappings[GEMMA], undefined, 'the binding Tack added is gone');
    assert.deepEqual(pu.model_templates_mappings[hash], { instruct: 'ChatML', context: 'ChatML' }, 'the one it replaced is back');
    assert.deepEqual(pu.model_templates_mappings['koboldcpp/some-other-model'], { instruct: 'ChatML', context: 'ChatML' });
    assert.equal(ticks['#bind_model_templates'], false, 'the tick follows the binding back');
    assert.equal(remembers(GEMMA), false, 'and the model is no longer set up on load');
    assert.equal(mine().undo, null);
    assert.ok(presets.hasPreset('textgenerationwebui', 'Outrider Heavy'));
    assert.ok(commands.includes('/sysprompt-off'));
});

await test('a second Set up ("Use Outrider instead") keeps the first snapshot, so Undo goes back to the player\'s own settings', async () => {
    assert.equal(await setup.setUp(), true);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Heavy');
    await setup.runFix('setup_alt');
    assert.equal(lists.textgenerationwebui.selected, 'Outrider');
    assert.equal(pu.sysprompt.name, 'Outrider');
    assert.equal(await setup.undo(), true);
    assert.deepEqual([lists.textgenerationwebui.selected, pu.sysprompt.name, pu.sysprompt.enabled, pu.instruct.preset, pu.context.preset, c.maxContext, pu.tokenizer],
        ['Universal-Light', 'Neutral - Chat', false, 'ChatML', 'ChatML', 8192, 12]);
    assert.equal(pu.sysprompt.content, UNSAVED.sysprompt.content);
    assert.deepEqual(pu.model_templates_mappings[hash], { instruct: 'ChatML', context: 'ChatML' }, 'the player\'s own binding, not the first Set up\'s');
    assert.equal(pu.model_templates_mappings[GEMMA], undefined);
    assert.equal(toasts.at(-1)[1], 'Undo put back the settings Set up changed.');
});

await test('a step that fails stops Set up, says so, and Undo still puts back what changed', async () => {
    failInstruct = true;
    INSTRUCT.splice(2, 1);  // and SillyTavern's own list has no Gemma 4, so the control can't pick it either
    toasts.length = 0;
    assert.equal(await setup.setUp(), false);
    assert.equal(toasts.at(-1)[0], 'error');
    assert.match(toasts.at(-1)[1], /^Set up stopped: SillyTavern didn't take the instruct template "Gemma 4"\. Undo puts back what it changed\.$/);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Heavy', 'the steps before it ran');
    assert.ok(mine().undo, 'the snapshot was kept before the first step');
    failInstruct = false;
    INSTRUCT.splice(2, 0, seq('Gemma 4', '<|turn>user\n', '<|turn>model\n', '<|turn>system\n'));
    assert.equal(await setup.undo(), true);
    assert.deepEqual([lists.textgenerationwebui.selected, pu.sysprompt.name, pu.sysprompt.enabled, c.maxContext], ['Universal-Light', 'Neutral - Chat', false, 8192]);
});

await test('a sampler preset that carries its own context size (1.0\'s did) doesn\'t win over the backend\'s', async () => {
    const heavy = tcPreset('Outrider Heavy');
    assert.ok(heavy, 'the Heavy preset is in the list');
    heavy.max_length = 32768;
    c.maxContext = 16384; pu.max_context_unlocked = true;   // already matches the backend, so the plan has no context step
    log.length = 0;
    assert.equal(await setup.setUp(), true);
    assert.equal(c.maxContext, 16384, log.join(' | '));
    delete heavy.max_length;
    assert.equal(await setup.undo(), true);
    c.maxContext = 8192; pu.max_context_unlocked = false;
});

await test('Mistral: the Mistral samplers, and the exact template even when /instruct matches a shorter name', async () => {
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(50);
    await setup.check();
    assert.equal(model.modelFacts().format.family, 'mistral-v7-tekken');
    assert.equal(state().pick.tier, 'mistral');
    commands.length = 0;
    assert.equal(await setup.setUp(), true);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral');
    assert.equal(pu.sysprompt.name, 'Outrider');
    assert.ok(commands.includes('/instruct quiet=true "Mistral V7-Tekken"'));
    assert.equal(pu.instruct.preset, 'Mistral V7-Tekken', 'SillyTavern\'s own control fixed what the loose match picked');
    assert.equal(pu.context.preset, 'Mistral V7-Tekken');
    assert.equal(pu.tokenizer, 99, 'the Llama 3 tokenizer was set: Best match');
    assert.ok(!commands.some(x => x.startsWith('/reasoning-template')), 'Mistral Small has no reasoning template');
    assert.equal(mine().setups[MISTRAL].tier, 'mistral');
    state().notice = null;
    await setup.check();
    assert.match(setup.setupLine().text, /\. Set up for Outrider\.$/);
});

await test('a model set up before is set up again when it loads, never in the middle of a reply, with Undo', async () => {
    await connect(GEMMA, 'google-gemma-4-31B-it.jinja');
    await sleep(50);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral', 'Gemma was never set up (its setup was undone)');
    assert.equal(await setup.setUp(), true);
    // the player is mid-reply when the Mistral model loads
    await st.emit('GENERATION_STARTED', 'normal', {}, false);
    await st.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(150);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Heavy', 'waits for the reply');
    await st.emit('GENERATION_ENDED', 1);
    await until(() => state().notice?.text?.startsWith('Back to'), 3000);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral');
    assert.equal(pu.instruct.preset, 'Mistral V7-Tekken');
    await until(() => !state().busy);
    const line = setup.setupLine();
    assert.match(line.text, /^Back to your Outrider setup for .+\.$/);
    assert.deepEqual(line.action, { act: 'undo', label: 'Undo' });
});

await test('the same model loading again changes nothing, and one never set up is only checked', async () => {
    commands.length = 0;
    await connect(MISTRAL);
    await sleep(100);
    assert.equal(commands.length, 0);
    await connect('koboldcpp/Never-Seen-12B', 'Qwen3.5-4B.jinja');
    await sleep(100);
    assert.equal(commands.length, 0);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral');
});

await test('picking a sampler preset that isn\'t Outrider\'s stops setting that model up on load', async () => {
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(100);
    assert.ok(remembers(MISTRAL));
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(150);
    assert.equal(remembers(MISTRAL), false);
    // Tack's own preset picks never count as the player's
    assert.equal(await setup.setUp(), true);
    assert.ok(remembers(MISTRAL));
});

await test('a connection profile that picks its preset before it connects never makes the model it leaves forget its setup', async () => {
    assert.ok(remembers(MISTRAL));
    // connection-manager: 'preset' runs before 'api-url' and 'model', so the pick lands while the old model is still named
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(30);
    await connect('koboldcpp/Never-Seen-12B', 'Qwen3.5-4B.jinja');
    await sleep(150);
    assert.ok(remembers(MISTRAL), 'the pick was the new model\'s');
    // with Tack off, a pick changes nothing of Tack's
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(100);
    util.setMaster(false);
    const before = JSON.stringify(mine());
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(150);
    assert.equal(JSON.stringify(mine()), before);
    util.setMaster(true);
    await setup.setUp();
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral');
});

// ---------- the checks' fixes ----------

await test('the card\'s own prompts: "Use mine" and "Leave it"', async () => {
    c.characters[0].data = { system_prompt: 'You are Mara, a tea seller.', post_history_instructions: 'Stay in character.' };
    await setup.check();
    const card = setup.setupFindings().find(f => f.id === 'card_system');
    assert.equal(card.text, 'This card brings its own system prompt, and SillyTavern sends it instead of "Outrider".');
    assert.ok(ids().includes('card_post_history'));
    await setup.runFix('prefer_prompt_off');
    assert.equal(pu.prefer_character_prompt, false);
    await setup.check();
    assert.ok(!ids().includes('card_system'));
    await setup.runFix('card_leave');
    assert.deepEqual(mine().cardKept, ['mara.png']);
    await setup.check();
    assert.ok(!ids().includes('card_post_history'));
    // {{original}} keeps the player's prompt in the card's: nothing is replaced
    mine().cardKept = [];
    pu.prefer_character_prompt = true;
    c.characters[0].data = { system_prompt: '{{original}} Mara sells tea.' };
    await setup.check();
    assert.ok(!ids().includes('card_system'));
    c.characters[0].data = {};
});

await test('Mistral at a high temperature: "Use Outrider Mistral"', async () => {
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(60);
    c.textCompletionSettings.temp = 0.9;
    await setup.check();
    const f = setup.setupFindings().find(x => x.id === 'mistral_temp');
    assert.equal(f.fix, 'mistral_preset');
    assert.ok(setup.setupDetails().includes('>Use Outrider Mistral<'));
    await setup.runFix('mistral_preset');
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Mistral');
});

await test('the wrong template: "Fix it" picks the template\'s own', async () => {
    fire('#instruct_presets', 'change', { val: 'ChatML' });
    fire('#context_presets', 'change', { val: 'ChatML' });
    await setup.check();
    const f = setup.setupFindings().find(x => x.id === 'template_mismatch');
    assert.equal(f.level, 'bad');
    assert.equal(f.text, 'This model\'s template is Mistral V7-Tekken, but SillyTavern is writing ChatML.');
    await setup.runFix('use_templates');
    assert.deepEqual([pu.instruct.preset, pu.context.preset], ['Mistral V7-Tekken', 'Mistral V7-Tekken']);
});

await test('llama.cpp: the phrase bans it ignores, and /props names the model', async () => {
    const tc = c.textCompletionSettings;
    Object.assign(tc, { type: 'llamacpp', llamacpp_model: 'mistral-small', banned_tokens: '"a shiver ran"\n"ozone"\n12345', global_banned_tokens: '"barely above a whisper"' });
    const from = st.requests.length;
    await connect(MISTRAL);
    await sleep(50);
    await setup.check();
    assert.equal(st.since(from, /\/props/)[0].body.model, 'mistral-small');
    assert.equal(setup.setupFindings().find(f => f.id === 'llamacpp_bans').text, 'llama.cpp can\'t ban phrases, so the 3 phrases your sampler preset bans are not used.');
    tc.send_banned_tokens = false;
    await setup.check();
    assert.ok(!ids().includes('llamacpp_bans'), 'nothing is sent');
    Object.assign(tc, { type: 'koboldcpp', send_banned_tokens: true, banned_tokens: '', global_banned_tokens: '' });
    await connect(MISTRAL);
    await sleep(50);
});

await test('a backend that hands out no template: the name is a hint, and Set up leaves the templates alone', async () => {
    propsFails = true;
    await connect('koboldcpp/TheDrummer_Cydonia-24B-v4.3-Q4_K_M');
    await sleep(50);
    await setup.check();
    const f = model.modelFacts();
    assert.deepEqual([f.from, f.format.family, f.hasTemplate], ['name', 'mistral-v7-tekken', false]);
    fire('#instruct_presets', 'change', { val: 'Gemma 4' });
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(60);
    await setup.check();
    assert.equal(setup.setupFindings().find(x => x.id === 'template_mismatch').level, 'tip', 'never red from a name');
    assert.ok(setup.setupDetails().includes('Tack can&#39;t read this model&#39;s format, so it leaves your instruct and context templates as they are.'));
    commands.length = 0;
    assert.equal(await setup.setUp(), true);
    assert.ok(!commands.some(x => x.startsWith('/instruct') || x.startsWith('/context')));
    assert.equal(pu.instruct.preset, 'Gemma 4');
    assert.equal(pu.model_templates_mappings['koboldcpp/TheDrummer_Cydonia-24B-v4.3-Q4_K_M'], undefined, 'no binding without templates');
    await setup.undo();
    propsFails = false;
    fire('#instruct_presets', 'change', { val: 'Mistral V7-Tekken' });
});

// ---------- checks run once, newest wins (tack-audit L4) ----------

await test('L4: many refreshes run one check, and a slower check never shows over a newer one', async () => {
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(50);
    await setup.check();
    const before = state().run;
    for (let i = 0; i < 6; i++) setup.refresh();
    await sleep(400);
    assert.equal(state().run - before, 1);
    // a slow fresh read of the Mistral model, then the Gemma model loads and is checked from what Tack already knows
    propsDelay = 250;
    const slow = setup.check({ fresh: true });
    c.onlineStatus = GEMMA;
    await useTemplate('google-gemma-4-31B-it.jinja');
    propsDelay = 0;
    await setup.check();
    assert.equal(state().facts.name, GEMMA);
    await slow;
    assert.equal(state().facts.name, GEMMA, 'the older answer was dropped');
    await connect(GEMMA);
    await sleep(50);
});

// ---------- the presets: versions, merges, and the two answers ----------

await test('M5: an older copy is found by its version stamp, and the update keeps the player\'s choices', async () => {
    const i = lists.textgenerationwebui.names.indexOf('Outrider');
    const old = lists.textgenerationwebui.presets[i];
    const bundleBans = old.banned_tokens.split('\n');
    const script = old.extensions.regex_scripts[0].scriptName;
    Object.assign(old, {
        temp: 0.65, max_length: 8192,
        banned_tokens: [...bundleBans.slice(2), '"my own phrase"'].join('\n'),
        extensions: { ...old.extensions, outrider: { ...old.extensions.outrider, version: '1.0' }, regex_scripts: old.extensions.regex_scripts.map((s, k) => (k === 0 ? { ...s, disabled: true } : s)).slice(0, -2) },
    });
    await setup.check();
    const f = setup.setupFindings().find(x => x.id === 'presets_old');
    assert.equal(f.text, 'These Outrider presets are from an older version: Outrider.');
    assert.deepEqual([f.fix, f.fix2], ['update_presets', 'decline_updates']);
    await setup.runFix('update_presets');
    const now = lists.textgenerationwebui.presets[i];
    assert.equal(now.extensions.outrider.version, '1.1');
    assert.equal(now.temp, 0.65, 'sampler numbers are the player\'s');
    assert.ok(!('max_length' in now), '1.1 carries no context size');
    const bans = now.banned_tokens.split('\n');
    assert.deepEqual(bans.slice(0, bundleBans.length), bundleBans, 'every phrase this version bans');
    assert.equal(bans.at(-1), '"my own phrase"', 'and the player\'s own');
    assert.equal(now.extensions.regex_scripts.find(s => s.scriptName === script).disabled, true, 'a script the player switched off stays off');
    assert.equal(now.extensions.regex_scripts.length, old.extensions.regex_scripts.length + 2, 'the scripts this version added');
    await setup.check();
    assert.ok(!ids().includes('presets_old'));
});

await test('M5: a Chat Completion preset keeps the player\'s toggles and their own blocks where they were', async () => {
    // "Add them" adds the Chat Completion ones
    assert.deepEqual((await presets.addPresets({ apiIds: ['openai'] })).sort(), ['Outrider (Chat Completion)', 'Outrider Heavy (Chat Completion)']);
    assert.equal(saved.find(s => s.apiId === 'openai').preset.extensions.outrider.version, '1.1', 'stamped with the version');
    const b = { apiId: 'openai', preset: saved.find(s => s.name === 'Outrider Heavy (Chat Completion)').preset };
    const ours = b.preset.prompt_order.find(o => String(o.character_id) === '100001');
    const [first, second] = ours.order;
    const theirs = {
        prompts: [...b.preset.prompts, { identifier: 'mine', name: 'My block', content: 'Mine.' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: first.identifier, enabled: !first.enabled }, { identifier: 'mine', enabled: true }, ...ours.order.slice(1)] }, { character_id: 7, order: [{ identifier: 'x', enabled: true }] }],
        extensions: {},
    };
    const up = presets.updated(b, theirs);
    const order = up.prompt_order.find(o => String(o.character_id) === '100001').order;
    assert.equal(order[0].enabled, !first.enabled, 'the player\'s toggle');
    assert.equal(order[1].identifier, 'mine', 'their block, right after the one it followed');
    assert.equal(order[2].identifier, second.identifier);
    assert.ok(up.prompts.some(p => p.identifier === 'mine'));
    assert.ok(up.prompt_order.some(o => String(o.character_id) === '7'), 'orders for other characters stay');
    assert.equal(up.extensions.outrider.version, '1.1');
    assert.deepEqual(presets.mergeBans('"a"\n"mine"', '"a"\n"b"'), '"a"\n"b"\n"mine"');
    assert.equal(presets.older('1.0', '1.1'), true);
    assert.equal(presets.older('1.1', '1.1'), false);
    assert.equal(presets.older('', '1.1'), true);
});

await test('the Chat Completion presets carry their manifests: Outrider\'s Story switches, Heavy\'s version and tier, and an update keeps them', async () => {
    const small = 'Outrider (Chat Completion)', heavy = 'Outrider Heavy (Chat Completion)';
    const added = (name) => saved.find(s => s.apiId === 'openai' && s.name === name).preset;
    // added as the files have them, with this version's stamp
    assert.deepEqual(added(small).extensions.outrider.options.map(o => o.id), ['length', 'view', 'thoughts', 'narration'], 'the Story row shows with it');
    assert.deepEqual([added(small).extensions.outrider.version, added(small).extensions.outrider.tier], ['1.1', 'small']);
    assert.deepEqual(added(heavy).extensions.outrider, { version: '1.1', tier: 'heavy' });
    // copies imported by hand from the files on disk are this version, not an older one
    const fromDisk = (name) => JSON.parse(require('node:fs').readFileSync(new URL(`../presets/${name}.json`, import.meta.url), 'utf8'));
    const keep = structuredClone(lists.openai.presets);
    for (const name of [small, heavy]) lists.openai.presets[lists.openai.names[name]] = fromDisk(name);
    assert.deepEqual((await presets.presetStatus()).outdated.filter(b => b.apiId === 'openai'), []);
    // an older copy without the switches gets them with the update, and Heavy keeps only its version and tier
    const i = lists.openai.names[small], h = lists.openai.names[heavy];
    lists.openai.presets[i] = { ...fromDisk(small), extensions: { outrider: { version: '1.0', tier: 'small' } } };
    lists.openai.presets[h] = { ...fromDisk(heavy), extensions: { outrider: { version: '1.0', tier: 'heavy' } } };
    const done = await presets.updatePresets();
    assert.ok(done.includes(small) && done.includes(heavy), done.join(', '));
    assert.deepEqual(lists.openai.presets[i].extensions.outrider, fromDisk(small).extensions.outrider);
    assert.deepEqual(lists.openai.presets[h].extensions.outrider, { version: '1.1', tier: 'heavy' });
    lists.openai.presets = keep;
});

await test('an update leaves out a block the player took out of the list, and still brings in a block new in this version', () => {
    const b = { apiId: 'openai', preset: saved.find(s => s.name === 'Outrider Heavy (Chat Completion)').preset };
    const ours = b.preset.prompt_order.find(o => String(o.character_id) === '100001').order;
    const orderOf = (p) => p.prompt_order.find(o => String(o.character_id) === '100001').order.map(o => o.identifier);
    // SillyTavern's Detach takes it out of the order and keeps it in prompts (PromptManager.js detachPrompt)
    const gone = ours[1].identifier;
    const detached = { prompts: structuredClone(b.preset.prompts), prompt_order: [{ character_id: 100001, order: ours.filter(o => o.identifier !== gone) }], extensions: {} };
    assert.ok(!orderOf(presets.updated(b, detached)).includes(gone));
    const fresh = ours[2].identifier;
    const older = { prompts: b.preset.prompts.filter(p => p.identifier !== fresh), prompt_order: [{ character_id: 100001, order: ours.filter(o => o.identifier !== fresh) }], extensions: {} };
    assert.ok(orderOf(presets.updated(b, older)).includes(fresh));
});

await test('a Chat Completion copy imported by hand from this version\'s file is this version, not an older one', async () => {
    const name = 'Outrider Heavy (Chat Completion)';
    const imported = structuredClone(saved.find(s => s.apiId === 'openai' && s.name === name).preset);
    delete imported.extensions.outrider;   // a copy whose stamp is gone (one exported and edited by hand)
    const i = lists.openai.names[name];
    const was = lists.openai.presets[i];
    lists.openai.presets[i] = imported;
    assert.ok(!(await presets.presetStatus()).outdated.some(b => b.name === name));
    imported.prompts.find(p => p.content).content += ' Older wording.';
    assert.ok((await presets.presetStatus()).outdated.some(b => b.name === name), 'other blocks are an older copy');
    lists.openai.presets[i] = was;
});

await test('two separate answers: no to this update, and no to adding the presets', async () => {
    // an older copy again
    lists.sysprompt.presets[lists.sysprompt.names.indexOf('Outrider')].content += ' Old wording.';
    mine().presetVersions.Outrider = '1.0';
    await setup.check();
    assert.ok(ids().includes('presets_old'));
    await setup.runFix('decline_updates');
    assert.equal(mine().updatesDeclined, '1.1');
    assert.equal(mine().presetsDeclined, undefined, 'declining an update is not declining the presets');
    await setup.check();
    assert.ok(!ids().includes('presets_old'));
    // Chat Completion, missing the Chat Completion presets: "Add them" or "No thanks"
    c.mainApi = 'openai';
    lists.openai.presets = [{}];
    lists.openai.names = { Default: 0 };
    await setup.check();
    const f = setup.setupFindings().find(x => x.id === 'presets_more');
    assert.equal(f.text, 'Some of Outrider\'s presets are not in SillyTavern yet: Outrider (Chat Completion) and Outrider Heavy (Chat Completion).');
    assert.deepEqual([f.fix, f.fix2], ['add_presets', 'decline_presets']);
    await setup.runFix('decline_presets');
    assert.equal(mine().presetsDeclined, true);
    assert.equal(mine().updatesDeclined, '1.1');
    await setup.check();
    assert.ok(!ids().includes('presets_more'));
    // the "No thanks" holds: nothing adds them afterwards
    const from = saved.length;
    await presets.addPresets();
    assert.equal(saved.slice(from).filter(s => s.apiId === 'openai').length, 0);
    c.mainApi = 'textgenerationwebui';
});

const bundled = (apiId, name) => saved.find(s => s.apiId === apiId && s.name === name).preset;
const firstOrder = (p) => p.prompt_order.find(o => String(o.character_id) === '100001').order;

await test('an update reaches the live settings of each selected preset without loading it again: unsaved changes stay, the system prompt stays off', async () => {
    const tcName = 'Outrider', ccName = 'Outrider (Chat Completion)';
    // Text Completion, in use: Outrider selected, its saved copy older, with an unsaved temperature (Tack's own "Use 0.4")
    selectSampler('textgenerationwebui', tcName);
    await sleep(60);
    const file = tcPreset(tcName);
    Object.assign(file, { temp: 0.8, banned_tokens: '"an old phrase"', extensions: { ...file.extensions, outrider: { ...file.extensions.outrider, version: '1.0' } } });
    const tc = c.textCompletionSettings;
    Object.assign(tc, { temp: 0.4, banned_tokens: '"an old phrase"\n"my live phrase"', extensions: structuredClone(file.extensions) });
    // the system prompt: Outrider selected with older text, and switched off
    fire('#sysprompt_select', 'change', { val: 'Outrider' });
    pu.sysprompt.enabled = false;
    // Chat Completion, not in use: its preset selected there, older, with a block switched off live and never saved
    const old = structuredClone(bundled('openai', ccName));
    old.extensions.outrider.version = '1.0';
    lists.openai.presets = [{}, old];
    lists.openai.names = { Default: 0, [ccName]: 1 };
    lists.openai.selected = ccName;
    const cc = c.chatCompletionSettings;
    Object.assign(cc, structuredClone({ prompts: old.prompts, prompt_order: old.prompt_order, extensions: old.extensions }));
    const toggled = firstOrder(cc)[0];
    toggled.enabled = !toggled.enabled;
    delete mine().updatesDeclined;
    fired.length = 0;
    const done = await presets.updatePresets();
    assert.deepEqual([...done].sort(), [tcName, ccName].sort(), done.join(', '));
    assert.ok(!fired.some(f => /settings_preset_|sysprompt_select/.test(f)), `nothing is loaded again: ${fired.join(' | ')}`);
    // Text Completion: the update is in what the next reply sends, and the unsaved temperature stays
    assert.equal(tc.temp, 0.4);
    assert.equal(tc.extensions.outrider.version, '1.1');
    assert.ok(tc.banned_tokens.startsWith(bundled('textgenerationwebui', tcName).banned_tokens.split('\n')[0]), 'this version\'s bans');
    assert.ok(tc.banned_tokens.split('\n').includes('"my live phrase"'), 'and the player\'s live one');
    assert.equal(file.temp, 0.8, 'the saved copy keeps its own numbers');
    // the system prompt: the new text, live and saved, and the switch the player turned off stays off
    assert.equal(pu.sysprompt.enabled, false);
    assert.equal(pu.sysprompt.content, bundled('sysprompt', 'Outrider').content);
    assert.ok(fired.includes('#sysprompt_content input'), 'through SillyTavern\'s own box');
    // Chat Completion, not in use: its live copy has the update too, with the player's unsaved toggle
    assert.equal(cc.extensions.outrider.version, '1.1');
    assert.equal(firstOrder(cc)[0].enabled, toggled.enabled);
    assert.equal(lists.openai.presets[1].extensions.outrider.version, '1.1');
    // on Chat Completion, the one in use: the same, never reloaded (that would apply its saved connection and toggles)
    c.mainApi = 'openai';
    lists.openai.presets[1].extensions.outrider.version = '1.0';
    cc.extensions.outrider.version = '1.0';
    firstOrder(cc)[0].enabled = !firstOrder(cc)[0].enabled;
    const live = firstOrder(cc)[0].enabled;
    fired.length = 0;
    assert.deepEqual(await presets.updatePresets(), [ccName]);
    assert.ok(!fired.includes('#settings_preset_openai change'), fired.join(' | '));
    assert.equal(firstOrder(cc)[0].enabled, live, 'the unsaved toggle stays');
    assert.equal(cc.extensions.outrider.version, '1.1');
    c.mainApi = 'textgenerationwebui';
    mine().updatesDeclined = '1.1';
    pu.sysprompt.enabled = true;
});

await test('an update made on Chat Completion reaches the live Text Completion preset and system prompt, and keeps the live bans and temperature', async () => {
    const tcName = 'Outrider';
    selectSampler('textgenerationwebui', tcName);
    await sleep(60);
    const file = tcPreset(tcName);
    Object.assign(file, { extensions: { ...file.extensions, outrider: { ...file.extensions.outrider, version: '1.0' } } });
    const tc = c.textCompletionSettings;
    Object.assign(tc, { temp: 0.4, banned_tokens: '"my live phrase"', extensions: structuredClone(file.extensions) });
    fire('#sysprompt_select', 'change', { val: 'Outrider' });
    pu.sysprompt.content = 'old live text';
    lists.sysprompt.presets[lists.sysprompt.names.indexOf('Outrider')].content += ' Old wording.';
    // the update runs while the player is on Chat Completion
    c.mainApi = 'openai';
    delete mine().presetVersions?.Outrider;
    delete mine().updatesDeclined;
    fired.length = 0;
    const done = await presets.updatePresets();
    c.mainApi = 'textgenerationwebui';
    assert.ok(done.includes(tcName), done.join(', '));
    assert.equal(tc.extensions.outrider.version, '1.1', 'the live Text Completion manifest is this version');
    assert.ok(tc.banned_tokens.split('\n').includes('"my live phrase"'), 'the live ban stays');
    assert.equal(tc.temp, 0.4, 'the unsaved temperature stays');
    assert.equal(pu.sysprompt.content, bundled('sysprompt', 'Outrider').content, 'the live system prompt text is this version\'s');
    assert.ok(!fired.some(f => /settings_preset_|sysprompt_select/.test(f)), `nothing is selected again: ${fired.join(' | ')}`);
    mine().updatesDeclined = '1.1';
});

// ---------- remembered setups: what sticks, and what is set up again ----------

await test('Vector Storage switched off as an extension is not flagged, though its chat setting stays saved', async () => {
    c.extensionSettings.vectors = { enabled_chats: true };
    await setup.check();
    assert.ok(ids().includes('vectors_chat'));
    c.extensionSettings.disabledExtensions = ['vectors'];
    await setup.check();
    assert.ok(!ids().includes('vectors_chat'));
    delete c.extensionSettings.vectors;
    delete c.extensionSettings.disabledExtensions;
});

const settle = () => until(() => !state().busy && !state().connecting, 5000);

await test('setting a model up again on load keeps what the player chose after Set up: a smaller context and their own system prompt', async () => {
    await connect(GEMMA, 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    assert.equal(await setup.setUp('heavy'), true);
    // keeping Outrider Heavy's samplers, the player lowers the context and picks their own system prompt
    fire('#max_context', 'input', { val: 12288 });
    fire('#sysprompt_select', 'change', { val: 'Neutral - Chat' });
    await setup.check();
    assert.deepEqual(mine().setups[GEMMA].kept, { maxContext: 12288, sysprompt: { name: 'Neutral - Chat', enabled: true } });
    // another model, set up its own way, then back
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(100);
    await settle();
    assert.equal(await setup.setUp(), true);
    assert.deepEqual([lists.textgenerationwebui.selected, pu.sysprompt.name, c.maxContext], ['Outrider Mistral', 'Outrider', 16384]);
    await connect(GEMMA, 'google-gemma-4-31B-it.jinja');
    await until(() => lists.textgenerationwebui.selected === 'Outrider Heavy', 5000);
    await settle();
    assert.equal(c.maxContext, 12288, 'the context the player chose');
    assert.deepEqual([pu.sysprompt.name, pu.sysprompt.enabled], ['Neutral - Chat', true]);
    assert.deepEqual([pu.instruct.preset, pu.context.preset], ['Gemma 4', 'Gemma 4'], 'the format still follows the model');
    // and a model with only that setup, swapped away and back, keeps them too
    await connect('koboldcpp/Never-Seen-12B', 'Qwen3.5-4B.jinja');
    await sleep(100);
    await settle();
    await connect(GEMMA, 'google-gemma-4-31B-it.jinja');
    await sleep(150);
    await settle();
    assert.deepEqual([c.maxContext, pu.sysprompt.name], [12288, 'Neutral - Chat']);
    // the next check still reads the kept context as the player's: Set up applied it, but it isn't Set up's own pick
    await setup.check();
    assert.equal(mine().setups[GEMMA].context, 16384, 'the context Set up picks on its own');
    assert.equal(mine().setups[GEMMA].kept?.maxContext, 12288);
});

await test('a model never set up is not set up because another one shares its template, and a stopped one stays stopped', async () => {
    // the player's own preset on a model never set up
    await connect('koboldcpp/Never-Seen-12B', 'Qwen3.5-4B.jinja');
    await sleep(100);
    await settle();
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(100);
    // another quant of the set-up Gemma: the same template, never set up
    const Q4 = 'koboldcpp/gemma-4-31B-it-Q4_K_M';
    commands.length = 0;
    await connect(Q4, 'google-gemma-4-31B-it.jinja');
    await sleep(150);
    await settle();
    assert.equal(commands.length, 0, commands.join(' | '));
    assert.equal(lists.textgenerationwebui.selected, 'Universal-Light');
    assert.equal(remembers(Q4), false);
    // KoboldCpp's generic name: the template's hash is all there is, so the Gemma setup applies
    const GEN = 'koboldcpp/ggml-model-Q4_K_M';
    await connect(GEN, 'google-gemma-4-31B-it.jinja');
    await until(() => lists.textgenerationwebui.selected === 'Outrider Heavy', 5000);
    await settle();
    // the player doesn't want it there: their own preset, and it stays stopped through a swap
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(150);
    assert.equal(mine().setups[GEN].off, true);
    await connect(Q4);
    await sleep(100);
    await settle();
    commands.length = 0;
    await connect(GEN);
    await sleep(150);
    await settle();
    assert.equal(lists.textgenerationwebui.selected, 'Universal-Light');
    assert.equal(commands.length, 0, commands.join(' | '));
});

await test('Keep my preset: Set up leaves the player\'s sampler preset and system prompt alone, adds nothing, and holds through their own picks', async () => {
    const Q5 = 'koboldcpp/gemma-4-31B-it-Q5_K_M';
    await connect(Q5, 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    selectSampler('textgenerationwebui', 'Universal-Light');
    fire('#sysprompt_select', 'change', { val: 'Neutral - Chat' });
    fire('#instruct_presets', 'change', { val: 'ChatML' });
    fire('#context_presets', 'change', { val: 'ChatML' });
    await sleep(100);
    await setup.check();
    assert.equal(state().tier, null);
    assert.match(setup.setupLine().text, /\. Not set up yet/);
    const details = setup.setupDetails();
    assert.ok(details.includes('data-fix="setup_own"'), 'offered next to Set up');
    assert.ok(details.includes('Or keep your own preset (Universal-Light): Tack picks only the Gemma 4 templates'), details);
    const before = saved.length;
    commands.length = 0;
    assert.equal(await setup.setUp('own'), true);
    assert.ok(!commands.some(x => /^\/(preset|sysprompt)\b/.test(x)), commands.join(' | '));
    assert.equal(saved.length, before, 'nothing added to the lists');
    assert.deepEqual([lists.textgenerationwebui.selected, pu.sysprompt.name], ['Universal-Light', 'Neutral - Chat']);
    assert.deepEqual([pu.instruct.preset, pu.context.preset, c.maxContext], ['Gemma 4', 'Gemma 4', 16384]);
    assert.equal(mine().setups[Q5].tier, 'own');
    assert.equal(setup.setupLine().text, 'Set up, keeping your preset.');
    state().notice = null;
    await setup.check();
    assert.match(setup.setupLine().text, /\. Set up with your own preset\.$/);
    assert.ok(setup.setupDetails().includes('Use Outrider Heavy instead'));
    // picking a sampler preset stops an Outrider setup, not this one
    selectSampler('textgenerationwebui', 'Universal-Light');
    await sleep(150);
    assert.equal(remembers(Q5), true);
    // swapped away and back, the templates follow the model again and the preset stays the player's
    await connect('koboldcpp/Never-Seen-12B', 'Qwen3.5-4B.jinja');
    await sleep(100);
    await settle();
    fire('#instruct_presets', 'change', { val: 'ChatML' });
    fire('#context_presets', 'change', { val: 'ChatML' });
    await connect(Q5, 'google-gemma-4-31B-it.jinja');
    await until(() => pu.instruct.preset === 'Gemma 4', 5000);
    await settle();
    assert.deepEqual([lists.textgenerationwebui.selected, pu.sysprompt.name, pu.context.preset], ['Universal-Light', 'Neutral - Chat', 'Gemma 4']);
    assert.equal(setup.setupLine().text, 'Back to your setup for Gemma 4 31B.');
    assert.equal(await setup.undo(), true);
});

await test('Undo never picks a different preset in place of one the player deleted, and puts back the rest', async () => {
    const MINE = 'Neutral - Chat (mine)';
    await connect('koboldcpp/gemma-4-26B-A4B-it-Q4_K_M', 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    lists.sysprompt.presets.push({ name: MINE, content: 'Mine.', post_history: '' });
    lists.sysprompt.names.push(MINE);
    fire('#sysprompt_select', 'change', { val: MINE });
    fire('#instruct_presets', 'change', { val: 'ChatML' });
    fire('#context_presets', 'change', { val: 'ChatML' });
    await setup.check();
    assert.deepEqual([state().pick.tier, state().pick.why], ['heavy', null], 'Gemma 4 26B-A4B at 16K gets Outrider Heavy');
    assert.equal(await setup.setUp(), true);
    assert.equal(lists.textgenerationwebui.selected, 'Outrider Heavy');
    const i = lists.sysprompt.names.indexOf(MINE);
    lists.sysprompt.names.splice(i, 1);
    lists.sysprompt.presets.splice(i, 1);
    commands.length = 0;
    toasts.length = 0;
    assert.equal(await setup.undo(), false);
    assert.ok(!commands.some(x => x.startsWith('/sysprompt ')), commands.join(' | '));
    assert.notEqual(pu.sysprompt.name, 'Neutral - Chat', 'no other prompt was picked in its place');
    assert.deepEqual([lists.textgenerationwebui.selected, pu.instruct.preset, pu.context.preset], ['Universal-Light', 'ChatML', 'ChatML'], 'the rest is back');
    assert.equal(mine().undo, null);
    assert.equal(toasts.at(-1)[0], 'warning');
    assert.equal(toasts.at(-1)[1], `Undo put back the settings Set up changed, except the system prompt "${MINE}", which SillyTavern no longer has or didn't take.`);
});

await test('the same model started again with more context: the context Set up picked is not taken for the player\'s', async () => {
    const Q5 = 'koboldcpp/gemma-4-31B-it-Q5_K_M';
    await connect(Q5, 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    assert.equal(await setup.setUp('heavy'), true);
    assert.deepEqual([c.maxContext, mine().setups[Q5].context], [16384, 16384]);
    // KoboldCpp restarted with the same model at 32K: no model swap, so nothing is set up again
    propsContext = 32768;
    await connect(Q5);
    await sleep(100);
    await settle();
    await setup.check();
    assert.equal(state().facts.nCtx, 32768);
    assert.equal(mine().setups[Q5].kept?.maxContext, undefined, 'Set up\'s own 16K is not a smaller context the player chose');
    // so the next time it loads, it gets the context the backend runs
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(100);
    await settle();
    await connect(Q5, 'google-gemma-4-31B-it.jinja');
    await until(() => c.maxContext === 32768, 5000);
    await settle();
    propsContext = 0;
});

await test('KoboldCpp\'s generic name with another model\'s template never takes that model\'s choices into the record', async () => {
    const GEN2 = 'koboldcpp/ggml-model-Q5_K_M';
    await connect(GEN2, 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    assert.equal(await setup.setUp('heavy'), true);
    const hashBefore = mine().setups[GEN2].hash;
    // another model under the same generic name: SillyTavern sees no new name, so Tack sets nothing up again
    await connect(GEN2, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    await sleep(100);
    await settle();
    fire('#max_context', 'input', { val: 12288 });
    await setup.check();
    assert.notEqual(state().facts.hash, hashBefore);
    assert.equal(mine().setups[GEN2].kept, undefined, 'the Mistral model\'s smaller context is not the Gemma record\'s');
    fire('#max_context', 'input', { val: 16384 });
    await useTemplate('google-gemma-4-31B-it.jinja');
});

await test('text/F1 and text/F8: another model forgets the last reread and reply start, and Set up and Undo forget Memory\'s measured room', async () => {
    await connect(GEMMA, 'google-gemma-4-31B-it.jinja');
    await sleep(100);
    await settle();
    // Speed's numbers for the model before
    setup.noteReread({ seconds: 12, tail: true });
    setup.noteStart({ text: '<|channel>thought\n<channel|>', from: 'template' });
    await connect(MISTRAL, 'Mistral-Small-3.2-24B-Instruct-2506.jinja');
    assert.deepEqual([state().reread, state().start], [null, null], 'nothing from the old model feeds the slow-reread check or the reply-start note');
    await sleep(100);
    await settle();
    // Memory's measured room is the prompt around the chat, which a system prompt or template change alters with no
    // preset event (SillyTavern sends none for those)
    const measure = () => { backend.keepRequest({ prompt: 'S'.repeat(9000), max_tokens: 300 }, { type: 'normal' }); memory.onRequest({}, false); };
    measure();
    assert.ok(memory.fit(), 'measured');
    selectSampler('textgenerationwebui', 'Outrider Mistral');
    await sleep(60);
    measure();
    assert.equal(await setup.setUp(), true);
    assert.equal(memory.fit(), null, 'Set up changed the prompt around the chat');
    measure();
    assert.equal(await setup.undo(), true);
    assert.equal(memory.fit(), null, 'and so did Undo');
    backend.forgetRequest();
});

// ---------- Tack off, and the connection notes ----------

await test('with Tack off, Setup reads nothing, sends nothing, and changes nothing', async () => {
    util.setMaster(false);
    const from = st.requests.length;
    commands.length = 0;
    await connect(MISTRAL);
    await sleep(100);
    await setup.check({ fresh: true });
    assert.equal(await setup.setUp(), false);
    assert.equal(await setup.undo(), false);
    assert.equal(st.since(from).length, 0);
    assert.equal(commands.length, 0);
    assert.deepEqual(setup.setupFindings(), []);
    util.setMaster(true);
});

await test('M13: home-network and mesh-VPN addresses are local; the cloud note shows only off them', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.5', '172.20.1.1', '100.64.0.1', '100.127.255.254', 'desktop.tail1234.ts.net', 'pc.lan', 'nas.home.arpa', 'box.local']) assert.ok(util.isLocalHost(h), h);
    for (const h of ['100.128.0.1', '100.63.1.1', 'ts.net', 'example.com', 'plan.lan.example.com', 'api.openrouter.ai']) assert.ok(!util.isLocalHost(h), h);
    assert.equal(util.cloudNote(), '');
    assert.equal(util.billing(['featherless']), 'local');
    c.textCompletionSettings.type = 'featherless';
    c.getTextGenServer = () => 'https://api.featherless.ai';
    assert.equal(util.billing(['featherless']), 'subscription');
    assert.equal(util.cloudNote(), 'On paid models, Scene and Memory make small extra requests.');
    c.textCompletionSettings.type = 'openrouter';
    assert.equal(util.billing(['featherless']), 'tokens');
    util.setMaster(false);
    assert.equal(util.cloudNote(), '', 'nothing to say with Tack off');
    util.setMaster(true);
    c.textCompletionSettings.type = 'koboldcpp';
    c.getTextGenServer = () => 'http://127.0.0.1:5001';
});

console.log(`\n${n} tests passed`);
process.exit(0);
