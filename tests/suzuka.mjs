// node tests/suzuka.mjs
// Speed and the model checks: core/suzuka.js and core/rules.js, then Speed's glue (pieces/suzuka.js) run against the
// fake SillyTavern in tests/fakest.mjs for what only the glue can get wrong (tack-audit H3, M7, M8, M12).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    commonPrefix, diagnose, explain, checkSetup, familyOfModel, familyOfTemplate, readPerf, injectionName, replyStart,
    classifyTemplate, thinkingClass, noThinkingStart, sizeOfModel, pickTier, planSetup, setupTier, tierOf, modelLabel,
    describeModel, replyStartNote, contextStep, ruleChars, formatMatch, listWords, laterChoices,
} from '../core/suzuka.js';
import { sentEffort, refusesNoThinking, TEMPLATE_FAMILIES } from '../core/rules.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };

const FIXTURES = fileURLToPath(new URL('./fixtures/templates/', import.meta.url));
const tpl = (file) => readFileSync(FIXTURES + file, 'utf8');

// Build a snapshot the way pieces/suzuka.js does: story block, then messages, then the reply start.
function snap({ system = 'SYSTEM RULES '.repeat(40), before = '', card = 'Mara is a courier. '.repeat(30), after = '', persona = 'You are Sam.', msgs, char = 'Mara', tail = '<|turn>model\n' }) {
    const story = [system, before, card, after, persona].filter(Boolean).join('\n') + '\n';
    const messages = msgs.map(m => (typeof m === 'string' ? { text: m, injected: [] } : { injected: [], ...m }));
    const chat = messages.map(m => m.injected.join('') + m.text).join('');
    return {
        prompt: story + chat + tail, story, char,
        parts: { main: system, worldInfoBefore: before, description: card, worldInfoAfter: after, persona },
        messages, injections: {},
    };
}
const line = (i) => `<|turn>user\nMessage number ${i} with enough words to be a real line of chat.<turn|>\n`;
const many = (from, to) => Array.from({ length: to - from }, (_, k) => line(from + k));

// ---------- reading what changed ----------

await test('commonPrefix', () => {
    assert.equal(commonPrefix('abc', 'abd'), 2);
    assert.equal(commonPrefix('x'.repeat(5000) + 'a', 'x'.repeat(5000) + 'b'), 5000);
    assert.equal(commonPrefix('same', 'same'), 4);
});

await test('a normal turn only moves the end', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ msgs: many(0, 32) });
    const d = diagnose(a, b);
    assert.equal(d.cause, 'tail');
    assert.equal(d.wasted, false);
    assert.equal(explain(d).ok, true);
});

// tack-audit section 4: this test used to say "a swipe sends the same prompt". In production a swipe carries Golshi's
// note at the end of the chat, so the swipe is the cheap case, not "same".
await test('a swipe: Golshi\'s note at the end is the cheap case', () => {
    const a = snap({ msgs: many(0, 30) });
    const swiped = many(0, 30).map((m, i, all) => (i === all.length - 1 ? { text: m, injected: ['[Write this reply differently: open on a sound.]\n'] } : m));
    const d = diagnose(a, snap({ msgs: swiped }));
    assert.equal(d.cause, 'tail');
    assert.equal(explain(d).ok, true);
});

await test('the same prompt again reads nothing new', () => {
    const a = snap({ msgs: many(0, 30) });
    assert.equal(diagnose(a, snap({ msgs: many(0, 30) })).cause, 'same');
});

await test('a lorebook entry before the card', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ before: 'The Gray Market is a night bazaar under the bridge.', msgs: many(0, 32) });
    const d = diagnose(a, b);
    assert.equal(d.cause, 'lore_before');
    assert.equal(d.wasted, true);
    assert.ok(d.rereadChars > b.prompt.length * 0.8);
});

await test('a lorebook entry after the card', () => {
    const a = snap({ after: 'The bridge closes at midnight.', msgs: many(0, 30) });
    const b = snap({ after: 'Couriers carry sealed tins, never open.', msgs: many(0, 32) });
    assert.equal(diagnose(a, b).cause, 'lore_after');
});

await test('a lorebook entry before the card that switched off', () => {
    const a = snap({ before: 'Sam: "What is the glade?" Seraphina: "A haven I have warded with old magic."', msgs: many(0, 30) });
    const b = snap({ msgs: many(0, 32) });
    assert.equal(diagnose(a, b).cause, 'lore_before');
});

await test('a system prompt that changes every turn', () => {
    const a = snap({ system: 'It is 10:41. ' + 'RULES '.repeat(60), msgs: many(0, 30) });
    const b = snap({ system: 'It is 10:43. ' + 'RULES '.repeat(60), msgs: many(0, 32) });
    assert.equal(diagnose(a, b).cause, 'system');
});

// The core rule only; the glue test further down reaches it the way production does (M7)
await test('a card swap: in a group, and after switching chats', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ card: 'Tyler is a bartender. '.repeat(30), char: 'Tyler', msgs: many(0, 32) });
    const d = diagnose(a, b, { group: true });
    assert.equal(d.cause, 'group_swap');
    assert.equal(explain(d).fix, 'group_join');
    assert.equal(diagnose(a, b, { group: false }).cause, 'card_switch');
});

await test('the chat is full and the oldest message drops', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ msgs: many(2, 32) });
    const d = diagnose(a, b);
    assert.equal(d.cause, 'context_full');
    assert.equal(d.wasted, true);
});

await test('old messages hidden while there is room', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ msgs: many(2, 32) });
    assert.equal(diagnose(a, b, { contextTokens: 16384, responseTokens: 450 }).cause, 'messages_hidden');
    assert.equal(diagnose(a, b, { contextTokens: 1500, responseTokens: 300 }).cause, 'context_full');
});

await test('L10: "is the context full" uses the measured characters per token', () => {
    const a = snap({ msgs: many(0, 30) });
    const b = snap({ msgs: many(2, 32) });
    // a context between the two estimates: full at 3.6 characters a token, not full at Gemma's measured 4.3
    const contextTokens = Math.round(b.prompt.length / 3.15);
    assert.equal(diagnose(a, b, { contextTokens }).cause, 'context_full', 'the old guess');
    assert.equal(diagnose(a, b, { contextTokens, charsPerToken: 4.3 }).cause, 'messages_hidden', 'the measured rate');
});

await test('text injected deep in the chat (Chat Completion: inside a message)', () => {
    const note = "[Author's Note: keep it tense, turn 12]\n";
    const note2 = "[Author's Note: keep it tense, turn 13]\n";
    const withNote = (msgs, depth, text) => msgs.map((m, i) => (i === msgs.length - depth ? { text: m, injected: [text] } : { text: m, injected: [] }));
    const a = snap({ msgs: withNote(many(0, 30), 12, note) });
    const b = snap({ msgs: withNote(many(0, 32), 12, note2) });
    b.injections = { '2_floating_prompt': note2 };
    const d = diagnose(a, b);
    assert.equal(d.cause, 'injection');
    assert.ok(explain(d).text.includes("Author's Note"));
});

// tack-audit M8: Text Completion puts text at a depth in a message of its own, flagged `injected` in finalMesSend
const deepNote = (count, depth, text) => {
    const msgs = many(0, count);
    msgs.splice(msgs.length - depth, 0, { text: `<|turn>system\n${text}<turn|>\n`, inj: true });
    return msgs;
};
await test('M8: a Text Completion depth injection that changes every turn is named, not green', () => {
    const a = snap({ msgs: deepNote(30, 8, "[Author's Note: it is turn 12]") });
    a.injections = { '2_floating_prompt': "[Author's Note: it is turn 12]" };
    const b = snap({ msgs: deepNote(32, 8, "[Author's Note: it is turn 13]") });
    b.injections = { '2_floating_prompt': "[Author's Note: it is turn 13]" };
    const d = diagnose(a, b);
    assert.equal(d.cause, 'injection');
    assert.equal(d.detail, '2_floating_prompt');
    const f = explain(d);
    assert.equal(f.ok, false, 'not the green "edited or removed"');
    assert.ok(f.text.startsWith("Text from the Author's Note sits"));
});

await test('M8: a static depth injection that moves down the chat is still an injection', () => {
    const a = snap({ msgs: deepNote(30, 8, '[Lore: the bridge closes at midnight.]') });
    a.injections = { customDepthWI_8_0: '[Lore: the bridge closes at midnight.]' };
    const b = snap({ msgs: deepNote(32, 8, '[Lore: the bridge closes at midnight.]') });
    b.injections = a.injections;
    const d = diagnose(a, b);
    assert.equal(d.cause, 'injection');
    assert.ok(explain(d).text.includes('a lorebook entry placed in the chat'));
});

await test('text injected near the end is the cheap case', () => {
    const withNote = (msgs, depth, text) => msgs.map((m, i) => (i === msgs.length - depth ? { text: m, injected: [text] } : { text: m, injected: [] }));
    const a = snap({ msgs: withNote(many(0, 30), 2, '[note 1]\n') });
    const b = snap({ msgs: withNote(many(0, 32), 2, '[note 2]\n') });
    assert.equal(diagnose(a, b).cause, 'tail');
});

await test('old messages shuffled by retrieval', () => {
    const base = many(0, 30);
    const moved = [...base.slice(0, 5), base[20], ...base.slice(5, 20), ...base.slice(21), line(30), line(31)];
    assert.equal(diagnose(snap({ msgs: base }), snap({ msgs: moved })).cause, 'reorder');
});

await test('an old message edited', () => {
    const base = many(0, 30);
    const edited = [...base];
    edited[8] = '<|turn>user\nA completely rewritten line that was not here before.<turn|>\n';
    assert.equal(diagnose(snap({ msgs: base }), snap({ msgs: [...edited, line(30), line(31)] })).cause, 'old_message_changed');
});

await test('nothing to compare', () => {
    assert.equal(diagnose(null, snap({ msgs: many(0, 3) })), null);
});

await test('injection names: Tack\'s own, numbered keys, and never a raw key (audit section 3)', () => {
    assert.equal(injectionName('1_memory'), 'Summarize');
    assert.equal(injectionName('tack_mcqueen'), "Tack's memory recall");
    assert.equal(injectionName('tack_golshi'), "Tack's swipe note");
    assert.equal(injectionName('customDepthWI_4_0'), 'a lorebook entry placed in the chat');
    assert.equal(injectionName('DEPTH_PROMPT_3'), "the card's character note");
    assert.equal(injectionName(null), 'another extension');
    assert.equal(injectionName('my_ext'), 'another extension');
});

await test('M9: the words follow how a reread is paid for', () => {
    const d = { cause: 'lore_after', wasted: true };
    assert.ok(explain(d).text.endsWith('the AI had to reread the whole chat.'));
    assert.ok(explain(d, { cloud: true }).text.endsWith('the whole chat was billed at full price.'));
    assert.ok(explain(d, { billing: 'subscription' }).text.endsWith('the host had to read the whole chat again.'));
    const tail = explain({ cause: 'tail' }, { billing: 'tokens' }).text;
    assert.ok(tail.includes('could come from the provider\'s cache'), 'a cache that may not exist is "could"');
    assert.ok(!/cache/.test(explain({ cause: 'tail' }, { billing: 'subscription' }).text), 'a subscription has no per-token bill');
});

await test('status lines stay short (audit section 3)', () => {
    const words = (t) => t.split(/\s+/).length;
    for (const cause of ['side_request', 'context_full', 'messages_hidden']) {
        const t = explain({ cause, wasted: true, detail: 'Summaryception' }).text;
        assert.ok(words(t) <= 22, `${cause}: ${words(t)} words`);
    }
});

// ---------- the model's own template ----------

await test('every fixture template gets the format, reasoning, and thinking it should', () => {
    const want = {
        'google-gemma-4-31B-it.jinja': ['gemma4', 'Gemma 4', 'Gemma 4', 'when_asked', '<|channel>thought\n<channel|>'],
        'gemma-4-12b-it.jinja': ['gemma4', 'Gemma 4', 'Gemma 4', 'when_asked', '<|channel>thought\n<channel|>'],
        'gemma-4-E4B-it.jinja': ['gemma4', 'Gemma 4', 'Gemma 4', 'when_asked', ''],
        'google-gemma-2-2b-it.jinja': ['gemma3', 'Gemma 2', null, 'never', ''],
        'Mistral-Small-3.2-24B-Instruct-2506.jinja': ['mistral-v7-tekken', 'Mistral V7-Tekken', null, 'never', ''],
        'mistralai-Ministral-3-14B-Reasoning-2512.jinja': ['mistral-v7-tekken', 'Mistral V7-Tekken', null, 'never', ''],
        'mistralai-Mistral-Nemo-Instruct-2407.jinja': ['mistral-v3-tekken', 'Mistral V3-Tekken', null, 'never', ''],
        'meta-llama-Llama-3.1-8B-Instruct.jinja': ['llama3', 'Llama 3 Instruct', null, 'never', ''],
        'Qwen-Qwen2.5-7B-Instruct.jinja': ['chatml', 'ChatML', null, 'never', ''],
        'Qwen-Qwen3-0.6B.jinja': ['chatml', 'ChatML', 'DeepSeek', 'unless_told', '<think>\n\n</think>\n\n'],
        'Qwen3.5-4B.jinja': ['chatml', 'ChatML', 'DeepSeek', 'unless_told', '<think>\n\n</think>\n\n'],
        'qwen3.5-q35.jinja': ['chatml', 'ChatML', 'DeepSeek', 'unless_told', '<think>\n\n</think>\n\n'],
        'qwen3.8-q38.jinja': ['chatml', 'ChatML', 'DeepSeek', 'unless_told', '<think>\n\n</think>\n\n'],
        'GLM-4.6.jinja': ['glm4', 'GLM-4', 'Think XML', 'unless_told', '<think></think>'],
        'GLM-4.7-Flash.jinja': ['glm4', 'GLM-4', 'Think XML', 'unless_told', '</think>'],
        'deepseek-ai-DeepSeek-R1-Distill-Llama-8B.jinja': ['deepseek', 'DeepSeek-V2.5', 'DeepSeek', 'always', ''],
        'openai-gpt-oss-120b.jinja': ['harmony', 'OpenAI Harmony', 'OpenAI Harmony', 'never', ''],
        'Kimi-K2-Instruct.jinja': ['moonshot', 'Moonshot AI', null, 'never', ''],
    };
    for (const [file, [family, instruct, reasoning, thinking, start]] of Object.entries(want)) {
        const c = classifyTemplate(tpl(file));
        assert.ok(c, `${file} is known`);
        assert.deepEqual([c.family, c.instruct, c.context, c.reasoning, c.thinking, c.noThinking], [family, instruct, instruct, reasoning, thinking, start], file);
    }
    // the llama.cpp copy of Nemotron Nano's template has its turn marks scrubbed: Tack says it doesn't know it
    assert.equal(classifyTemplate(tpl('NVIDIA-Nemotron-Nano-v2.jinja')), null);
    assert.equal(classifyTemplate(''), null);
    assert.equal(classifyTemplate('{{ messages }}'), null);
});

await test('every row of the table names stock SillyTavern templates', () => {
    const ST = fileURLToPath(new URL('../../../../ST AI/SillyTavern/default/content/presets/', import.meta.url));
    let names = null;
    try {
        names = {
            instruct: readdirSync(ST + 'instruct').map(f => JSON.parse(readFileSync(ST + 'instruct/' + f, 'utf8')).name),
            context: readdirSync(ST + 'context').map(f => JSON.parse(readFileSync(ST + 'context/' + f, 'utf8')).name),
            reasoning: readdirSync(ST + 'reasoning').map(f => JSON.parse(readFileSync(ST + 'reasoning/' + f, 'utf8')).name),
        };
    } catch { names = null; }
    if (!names) { console.log('   (SillyTavern not found next to this folder; names not checked)'); return; }
    for (const row of TEMPLATE_FAMILIES) {
        assert.ok(names.instruct.includes(row.instruct), `${row.family}: instruct ${row.instruct}`);
        assert.ok(names.context.includes(row.context), `${row.family}: context ${row.context}`);
        for (const r of [typeof row.reasoning === 'function' ? row.reasoning('<think>') : row.reasoning].filter(Boolean)) assert.ok(names.reasoning.includes(r), `${row.family}: reasoning ${r}`);
    }
});

await test('thinking classes and the empty block come from the generation branch', () => {
    assert.equal(thinkingClass('{% if add_generation_prompt %}<|im_start|>assistant\n<think>\n{% endif %}<|im_start|>'), 'always');
    assert.equal(noThinkingStart(tpl('gemma-4-E4B-it.jinja')), '', 'E4B has no empty block, only a tool branch');
    assert.equal(noThinkingStart(tpl('gemma-4-12b-it.jinja')), '<|channel>thought\n<channel|>');
});

await test('model sizes from file names', () => {
    assert.deepEqual(sizeOfModel('koboldcpp/gemma-4-31B-it-Q6_K'), { total: 31, active: null, effective: null });
    assert.deepEqual(sizeOfModel('gemma-4-E4B-it-Q4_K_M'), { total: null, active: null, effective: 4 });
    assert.deepEqual(sizeOfModel('Boulesis-26B-A4B-Q4_K_M'), { total: 26, active: 4, effective: null });
    assert.equal(sizeOfModel('Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M').total, 24);
    assert.equal(sizeOfModel('Qwen2.5-1.5B-Instruct').total, 1.5);
    assert.equal(sizeOfModel('MeroMero-Q4_K_M').total, null);
});

// ---------- model names: the fallback (tc-ux-design bugs 1 to 3, tack-audit M4) ----------

await test('model families from names', () => {
    assert.equal(familyOfModel('TheDrummer_Cydonia-24B-v4.3-Q4_K_M').family, 'mistral-v7-tekken');
    assert.equal(familyOfModel('TheDrummer_Skyfall-31B-v4.2-Q4_K_M').family, 'mistral-v7-tekken');
    assert.equal(familyOfModel('TheDrummer_Rocinante-X-12B-v1-Q4_K_M').family, 'mistral-v3-tekken');
    assert.equal(familyOfModel('MN-12B-Mag-Mell-R1-Q4_K_M').family, 'chatml');
    assert.equal(familyOfModel('Mistral-Nemo-Instruct-2407-Q4_K_M').family, 'mistral-v3-tekken');
    assert.equal(familyOfModel('L3-8B-Stheno-v3.2-Q4_K_M').family, 'llama3');
    assert.equal(familyOfModel('gemma-4-31B-it-Q6_K').family, 'gemma4');
    assert.equal(familyOfModel('Glistening-Gem-31B-v2.2.i1-Q6_K').family, 'gemma4');
    assert.equal(familyOfModel('Glistening-Gem-31B-v2.2.i1-Q6_K').family, 'gemma4');
    assert.equal(familyOfModel('Qwen3.8-27B-UD-Q4_K_M').family, 'chatml');
    assert.equal(familyOfModel('some-unknown-model'), null);
});

await test('bug 1: the Gemma 4 finetunes Reddit names are Gemma 4', () => {
    for (const name of ['Gembrain-31B-v1.Q4_K_M', 'MeroMero-31B-Q4_K_M', 'Spectre-31B-Q3_K_M', 'Irrlicht-31B-Q4_K_M', 'Boulesis-26B-A4B-Q4_K_M', 'GemStrike-31B-Q4_K_M', 'Heimdallr-v0.02-31B-Q4_K_M', 'G4-Alice-v1.1-31B-Q4_K_M']) {
        assert.equal(familyOfModel(name)?.family, 'gemma4', name);
    }
    assert.equal(familyOfModel('orion-31b-v1-q4_k_m')?.family, 'gemma4');
    assert.equal(familyOfModel('orion-14b-chat-q4_k_m'), null, '"orion" alone is not Gemma');
});

await test('bug 2: Nemotron is not Mistral Nemo, and Setup gives it no Mistral advice', () => {
    assert.equal(familyOfModel('Llama-3_3-Nemotron-Super-49B-v1_5-Q4_K_M')?.family, 'llama3');
    assert.equal(familyOfModel('Llama-3.1-Nemotron-70B-Instruct-HF-Q4_K_M')?.family, 'llama3');
    assert.notEqual(familyOfModel('NVIDIA-Nemotron-Nano-9B-v2-Q4_K_M')?.family, 'mistral-v3-tekken');
    const llama = { input_sequence: '<|start_header_id|>user<|end_header_id|>\n\n', output_sequence: '<|start_header_id|>assistant<|end_header_id|>\n\n' };
    const s = { api: 'textgenerationwebui', backend: 'koboldcpp', model: 'Llama-3_3-Nemotron-Super-49B-v1_5-Q4_K_M', instructOn: true, syspromptOn: true, instruct: llama, temperature: 0.9 };
    assert.deepEqual(checkSetup(s).map(f => f.id), []);
});

const gemma = { input_sequence: '<|turn>user\n', output_sequence: '<|turn>model\n', system_sequence: '<|turn>system\n' };
const chatml = { input_sequence: '<|im_start|>user', output_sequence: '<|im_start|>assistant' };

await test('the start of the reply, from the name (no template)', () => {
    assert.equal(replyStart({ prompt: 'x<|turn>model\n', model: 'koboldcpp/gemma-4-31B-it-Q6_K', instruct: gemma }).text, '<|channel>thought\n<channel|>');
    assert.equal(replyStart({ prompt: 'x<|turn>model\n', model: 'gemma-4-E4B-it-Q4_K_M', instruct: gemma }), null, 'E4B is trained without it');
    assert.equal(replyStart({ prompt: '<|think|>x<|turn>model\n', model: 'gemma-4-31B-it', instruct: gemma }), null, 'thinking asked for');
    assert.equal(replyStart({ prompt: 'x<|turn>model\n<|channel>thought\n<channel|>', model: 'gemma-4-31B-it', instruct: gemma }), null, 'already there');
    assert.equal(replyStart({ prompt: 'x<|im_start|>assistant\n', model: 'Qwen3.5-9B-Q6_K', instruct: chatml }).text, '<think>\n\n</think>\n\n');
    assert.equal(replyStart({ prompt: 'x<|im_start|>assistant\n', model: 'Qwen3-30B-A3B-Instruct-2507-Q4_K_M', instruct: chatml }), null, '2507 has no hybrid switch');
    assert.equal(replyStart({ prompt: 'x<|im_start|>assistant\n', model: 'MN-12B-Mag-Mell-R1', instruct: chatml }), null);
    // M4: a finetune whose name says nothing still gets it, from SillyTavern's Gemma 4 template
    assert.equal(replyStart({ prompt: 'x<|turn>model\n', model: 'koboldcpp/MeroMero-Q4_K_M', instruct: gemma })?.text, '<|channel>thought\n<channel|>');
});

await test('the start of the reply, from the model\'s template (bug 3: E4B by template, not name)', () => {
    const t31 = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const e4b = classifyTemplate(tpl('gemma-4-E4B-it.jinja'));
    const p = 'x<|turn>model\n';
    assert.equal(replyStart({ prompt: p, model: 'koboldcpp/Irrlicht-31B', instruct: gemma, template: t31 }).text, '<|channel>thought\n<channel|>');
    // an E4B finetune with no "E4B" in its name: its template has no block, so nothing is added
    assert.equal(replyStart({ prompt: p, model: 'koboldcpp/TinyGem-v2-Q8_0', instruct: gemma, template: e4b }), null);
    // the template decides even against the name
    assert.equal(replyStart({ prompt: p, model: 'gemma-4-E4B-it', instruct: gemma, template: t31 })?.text, '<|channel>thought\n<channel|>');
    assert.equal(replyStart({ prompt: '<|turn>system\n<|think|>' + p, model: 'x', instruct: gemma, template: t31 }), null, 'thinking asked for');
    // SillyTavern writing another format: adding Gemma's block to it would help nothing
    assert.equal(replyStart({ prompt: 'x<|im_start|>assistant\n', model: 'x', instruct: chatml, template: t31 }), null);
    const glm = classifyTemplate(tpl('GLM-4.6.jinja'));
    const glmST = { input_sequence: '<|user|>\n', output_sequence: '<|assistant|>\n', story_string_prefix: '[gMASK]<sop>' };
    assert.equal(replyStart({ prompt: 'x<|assistant|>\n', model: 'GLM-4.6', instruct: glmST, template: glm }).text, '<think></think>');
    const qwen = classifyTemplate(tpl('Qwen-Qwen3-0.6B.jinja'));
    assert.equal(replyStart({ prompt: 'x<|im_start|>assistant\n', model: 'some-qwen-tune', instruct: chatml, template: qwen }).text, '<think>\n\n</think>\n\n');
    assert.equal(replyStart({ prompt: 'x /think<|im_start|>assistant\n', model: 'q', instruct: chatml, template: qwen }), null, '/think asks for it');
    // the plain words for it (audit section 3)
    assert.equal(replyStartNote(replyStart({ prompt: p, model: 'x', instruct: gemma, template: t31 })), 'Tack keeps Gemma 4 from thinking out loud, as its makers intended.');
});

await test('template families SillyTavern writes', () => {
    assert.equal(familyOfTemplate(gemma), 'gemma4');
    assert.equal(familyOfTemplate(chatml), 'chatml');
    assert.equal(familyOfTemplate({ input_sequence: '[INST]', output_sequence: '', system_sequence: '[SYSTEM_PROMPT]' }), 'mistral-v7-tekken');
    assert.equal(familyOfTemplate({ input_sequence: '[INST] ', output_sequence: ' ', system_sequence: '[SYSTEM_PROMPT] ' }), 'mistral-v7');
    assert.equal(familyOfTemplate({ input_sequence: '[INST]', output_sequence: '[/INST]', story_string_prefix: '[INST]' }), 'mistral-v3-tekken');
    assert.equal(familyOfTemplate({ input_sequence: '[INST] ', output_sequence: '[/INST] ' }), 'mistral-v2');
    assert.equal(familyOfTemplate({ input_sequence: '<|start_header_id|>user<|end_header_id|>', output_sequence: '' }), 'llama3');
    assert.equal(familyOfTemplate({ input_sequence: '<start_of_turn>user', output_sequence: '<start_of_turn>model' }), 'gemma3');
    assert.equal(formatMatch('mistral-v7-tekken', 'mistral-v7'), 'close');
    assert.equal(formatMatch('gemma4', 'chatml'), 'different');
});

// ---------- the setup checks ----------

const mistralST = { input_sequence: '[INST]', output_sequence: '', system_sequence: '[SYSTEM_PROMPT]' };
const good = {
    api: 'textgenerationwebui', backend: 'koboldcpp', model: 'Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M', instructOn: true, syspromptOn: true,
    instruct: mistralST, contextST: 16384, contextBackend: 16384, presetName: 'Outrider Mistral', presetHasScripts: true, presetScriptsAllowed: true,
    group: false, groupMode: 0, vectorsChat: false, temperature: 0.4,
};
const ids = (s) => checkSetup(s).map(f => f.id);
const find = (s, id) => checkSetup(s).find(f => f.id === id);

await test('a clean setup has no findings', () => assert.deepEqual(ids(good), []));
await test('switches off', () => assert.deepEqual(ids({ ...good, instructOn: false, syspromptOn: false }), ['instruct_off', 'sysprompt_off']));

await test('wrong template: red only on the model\'s own template, a tip from its name', () => {
    const byName = find({ ...good, model: 'TheDrummer_Skyfall-31B-v4.2-Q4_K_M', instruct: gemma }, 'template_mismatch');
    assert.equal(byName.level, 'tip');
    assert.ok(byName.text.startsWith('From its name, this looks like'));
    assert.deepEqual(ids({ ...good, model: 'TheDrummer_Rocinante-X-12B-v1' }), ['template_mismatch']);
    assert.deepEqual(ids({ ...good, model: 'TheDrummer_Rocinante-X-12B-v1', instruct: { input_sequence: '[INST]', output_sequence: '[/INST]' } }), []);
    const t = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const byTemplate = find({ ...good, model: 'koboldcpp/Anything', template: t, instruct: chatml }, 'template_mismatch');
    assert.equal(byTemplate.level, 'bad');
    assert.equal(byTemplate.text, 'This model\'s template is Gemma 4, but SillyTavern is writing ChatML.');
    assert.equal(byTemplate.fix, 'use_templates');
    // the template wins over a misleading name
    assert.deepEqual(ids({ ...good, model: 'TheDrummer_Skyfall-31B', template: t, instruct: gemma, temperature: 0.9 }), []);
});

await test('Mistral V7 with the spaces of the other variant is a warning', () => {
    const t = classifyTemplate(tpl('Mistral-Small-3.2-24B-Instruct-2506.jinja'));
    const f = find({ ...good, template: t, instruct: { input_sequence: '[INST] ', output_sequence: ' ', system_sequence: '[SYSTEM_PROMPT] ' } }, 'template_close');
    assert.equal(f.level, 'warn');
    assert.equal(f.fix, 'use_templates');
});

await test('an unrecognized template on a known model', () => {
    assert.deepEqual(ids({ ...good, instruct: { preset: 'Alpaca', input_sequence: '### Instruction:', output_sequence: '### Response:' } }), ['template_mismatch']);
    assert.deepEqual(ids({ ...good, model: 'some-unknown-model', instruct: { input_sequence: '### Instruction:', output_sequence: '### Response:' } }), []);
});

await test('context sizes', () => {
    assert.deepEqual(ids({ ...good, contextST: 32768 }), ['context_too_big']);
    assert.deepEqual(ids({ ...good, contextST: 8192 }), ['context_unused']);
});
await test('preset scripts, group, vectors', () => {
    assert.deepEqual(ids({ ...good, presetScriptsAllowed: false, group: true, vectorsChat: true }), ['preset_scripts', 'group_swap', 'vectors_chat']);
});
await test('a clean Gemma 4 setup has no findings', () => {
    assert.deepEqual(ids({ ...good, model: 'gemma-4-31B-it-Q6_K', instruct: gemma }), []);
    assert.deepEqual(ids({ ...good, model: 'koboldcpp/x', template: classifyTemplate(tpl('google-gemma-4-31B-it.jinja')), instruct: gemma, temperature: 0.9 }), []);
});
await test('other connection modes', () => assert.deepEqual(ids({ ...good, api: 'kobold' }), ['unsupported']));

await test('bug 4: Mistral at a high temperature names the preset that ships', () => {
    const f = find({ ...good, temperature: 0.8 }, 'mistral_temp');
    assert.ok(f.text.includes('The Outrider Mistral sampler preset uses 0.4'));
    assert.equal(f.fix, 'mistral_preset');
    assert.equal(f.fix2, 'mistral_temp');
    assert.deepEqual(ids({ ...good, model: 'gemma-4-31B-it-Q6_K', instruct: gemma, temperature: 0.8 }), []);
});

await test('a model that always thinks', () => {
    const r1 = classifyTemplate(tpl('deepseek-ai-DeepSeek-R1-Distill-Llama-8B.jinja'));
    const f = find({ ...good, model: 'R1-Distill', template: r1, instruct: { input_sequence: '<｜User｜>', output_sequence: '<｜Assistant｜>' } }, 'always_thinks');
    assert.equal(f.level, 'warn');
    assert.ok(f.tip.includes('DeepSeek reasoning template'));
    assert.equal(find({ ...good, template: classifyTemplate(tpl('Qwen-Qwen3-0.6B.jinja')), instruct: chatml, model: 'q' }, 'always_thinks'), undefined, 'Tack switches Qwen 3 off');
});

await test('the card replaces the system prompt or its post-history', () => {
    const s = { ...good, syspromptName: 'Outrider', postHistory: true, preferPrompt: true, preferJailbreak: true };
    assert.deepEqual(ids({ ...s, card: { system: false, postHistory: false } }), []);
    const sys = find({ ...s, card: { system: true, postHistory: false } }, 'card_system');
    assert.equal(sys.text, 'This card brings its own system prompt, and SillyTavern sends it instead of "Outrider".');
    assert.deepEqual([sys.level, sys.fix, sys.fix2], ['warn', 'prefer_prompt_off', 'card_leave']);
    const ph = find({ ...s, card: { system: false, postHistory: true, group: true } }, 'card_post_history');
    assert.equal(ph.text, 'A card in this group brings its own post-history instructions, and SillyTavern sends them instead of "Outrider"\'s.');
    assert.deepEqual(ids({ ...s, preferPrompt: false, preferJailbreak: false, card: { system: true, postHistory: true } }), [], 'SillyTavern told to prefer the player\'s');
    assert.deepEqual(ids({ ...s, postHistory: false, card: { system: false, postHistory: true } }), [], 'nothing of the player\'s to replace');
});

await test('H7: Outrider Heavy at a small context, counted in exchanges', () => {
    const rules = { heavy: 17300, small: 3540, heavyAfter: 3625, smallAfter: 1638, heavyReply: 1024, smallReply: 600 };
    // 8K, Heavy: Memory measured 5,500 tokens of rules and card, replies 1,024, exchanges of about 400 tokens
    const fit = { overhead: 5500, chat: 8192 - 5500 - 1024, exchange: 400, exchanges: Math.floor((8192 - 5500 - 1024) / 400), works: false };
    const s = { ...good, model: 'gemma-4-31B-it', instruct: gemma, temperature: 0.9, contextST: 8192, contextBackend: 8192, tier: 'heavy', rules, fit, charsPerToken: 3.6 };
    const f = find(s, 'heavy_small_context');
    assert.equal(f.level, 'warn');
    assert.equal(f.fix, 'use_small');
    assert.match(f.text, /^At this context, Outrider Heavy leaves room for about 4 exchanges before old messages drop off\. Outrider leaves room for about 1\d\.$/);
    // not measured yet: the plain rule
    assert.equal(find({ ...s, fit: null }, 'heavy_small_context').text, 'Outrider Heavy is made for 16K context or more, and this one is 8,192.');
    assert.equal(find({ ...s, contextST: 16384, contextBackend: 16384, fit: { ...fit, overhead: 5500, works: true } }, 'heavy_small_context'), undefined);
    assert.equal(find({ ...s, tier: 'small' }, 'heavy_small_context'), undefined);
});

await test('a slow reread after the chat, when KoboldCpp reports it', () => {
    const rules = { heavy: 17300, small: 3540, heavyAfter: 3625, smallAfter: 1638 };
    const s = { ...good, model: 'gemma-4-31B-it', instruct: gemma, temperature: 0.9, tier: 'heavy', rules, charsPerToken: 3.6 };
    const f = find({ ...s, reread: { seconds: 11.2, tail: true } }, 'slow_reread');
    assert.equal(f.text, 'Each reply rereads the end of the prompt, and last time that took 11.2 s.');
    assert.equal(f.fix, 'use_small');
    assert.equal(find({ ...s, reread: { seconds: 11.2, tail: false } }, 'slow_reread'), undefined, 'a full reread says nothing about the end');
    assert.equal(find({ ...s, reread: { seconds: 3, tail: true } }, 'slow_reread'), undefined);
});

await test('phrase bans on llama.cpp', () => {
    const f = find({ ...good, backend: 'llamacpp', phraseBans: 34 }, 'llamacpp_bans');
    assert.equal(f.text, 'llama.cpp can\'t ban phrases, so the 34 phrases your sampler preset bans are not used.');
    assert.equal(find({ ...good, backend: 'koboldcpp', phraseBans: 34 }, 'llamacpp_bans'), undefined);
});

const cc = { api: 'openai', source: 'openrouter', model: 'anthropic/claude-opus-5.5', replyLength: 2048, systemAfterChat: 0, presetName: 'Outrider (Chat Completion)', presetHasScripts: true, presetScriptsAllowed: true, group: false, groupMode: 1, vectorsChat: false };
await test('Chat Completion setups', () => {
    assert.deepEqual(ids(cc), []);
    assert.deepEqual(ids({ ...cc, systemAfterChat: 3 }), ['system_moved']);
    assert.deepEqual(ids({ ...cc, source: 'claude', systemAfterChat: 3 }), [], 'SillyTavern keeps them in place on its own Claude connection');
    assert.deepEqual(ids({ ...cc, replyLength: 600 }), ['thinking_room']);
    assert.deepEqual(ids({ ...cc, model: 'mistralai/mistral-nemo', replyLength: 600 }), []);
    // Claude thinks only when asked: on Auto, SillyTavern's own Claude connection asks for no thinking
    // (calculateClaudeBudgetTokens returns null), while OpenRouter makes reasoning mandatory for it
    const claude = { ...cc, source: 'claude', model: 'claude-sonnet-4-5', replyLength: 300 };
    assert.deepEqual(ids({ ...claude, reasoningEffort: 'auto' }), []);
    assert.deepEqual(ids({ ...claude, reasoningEffort: 'low' }), ['thinking_room']);
    assert.deepEqual(ids({ ...claude, reasoningEffort: 'min' }), ['thinking_room']);
    assert.deepEqual(ids({ ...cc, model: 'anthropic/claude-sonnet-4.5', replyLength: 300, reasoningEffort: 'auto' }), ['thinking_room']);
    assert.deepEqual(ids({ ...claude, model: 'gemini-2.5-pro', source: 'makersuite', reasoningEffort: 'auto' }), ['thinking_room'], 'models that always think');
    assert.deepEqual(ids({ ...cc, presetScriptsAllowed: false }), ['preset_scripts']);
    assert.ok(!ids({ ...cc, instructOn: false }).includes('instruct_off'), 'no Text Completion checks');
});

await test('the rules table: what SillyTavern really sends, and who refuses no thinking', () => {
    assert.equal(sentEffort({ source: 'openrouter', effort: 'min', showThoughts: false }), 'none');
    assert.equal(sentEffort({ source: 'openrouter', effort: 'min', showThoughts: true }), 'low');
    assert.equal(sentEffort({ source: 'openrouter', effort: 'low', showThoughts: false }), 'low');
    assert.equal(sentEffort({ source: 'deepseek', effort: 'low', showThoughts: true }), 'high');
    assert.equal(sentEffort({ source: 'deepseek', effort: 'low', showThoughts: false }), 'off');
    assert.ok(refusesNoThinking('openrouter', 'anthropic/claude-opus-5.5') && refusesNoThinking('openrouter', 'google/gemini-4-argon'));
    assert.ok(!refusesNoThinking('openrouter', 'deepseek/deepseek-v4-pro') && !refusesNoThinking('claude', 'claude-opus-5-5'));
});

await test('setup: a reasoning setting the model refuses, and DeepSeek turning Low into High', () => {
    const base = { api: 'openai', source: 'openrouter', model: 'anthropic/claude-opus-5.5', replyLength: 2048, systemAfterChat: 0, presetName: 'x', presetHasScripts: false };
    assert.equal(checkSetup({ ...base, reasoningEffort: 'min', showThoughts: false }).find(f => f.id === 'reasoning_none')?.fix, 'reasoning_low');
    assert.ok(!checkSetup({ ...base, reasoningEffort: 'low', showThoughts: false }).some(f => f.id === 'reasoning_none'));
    assert.ok(!checkSetup({ ...base, model: 'deepseek/deepseek-v4-pro', reasoningEffort: 'min', showThoughts: false }).some(f => f.id === 'reasoning_none'));
    const ds = { ...base, source: 'deepseek', model: 'deepseek-v4-pro' };
    assert.equal(checkSetup({ ...ds, reasoningEffort: 'low', showThoughts: true }).find(f => f.id === 'deepseek_high')?.fix, 'reasoning_off');
    assert.ok(!checkSetup({ ...ds, reasoningEffort: 'low', showThoughts: false }).some(f => f.id === 'deepseek_high'));
});

// ---------- the tier and the Set up plan ----------

await test('picking the tier (tc-ux-design section 9)', () => {
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-31B-it'), context: 16384 }).tier, 'heavy');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-31B-it'), context: 8192 }).tier, 'small');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-31B-it'), context: 16384, rereadSeconds: 11 }).tier, 'small');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-31B-it'), context: 16384, rereadSeconds: 4 }).tier, 'heavy');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-E4B-it'), context: 16384 }).tier, 'small');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-12b-it'), context: 32768 }).tier, 'small');
    // Gemma 4 26B-A4B, a mixture of experts: Heavy won the blind tests there too, under the same context and reread rules
    const moe = sizeOfModel('koboldcpp/gemma-4-26B-A4B-it-Q4_K_M');
    assert.deepEqual(pickTier({ family: 'gemma4', size: moe, context: 16384 }), { tier: 'heavy', alt: 'small', why: null });
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('Boulesis-26B-A4B'), context: 32768 }).tier, 'heavy', 'a finetune of it');
    assert.equal(pickTier({ family: 'gemma4', size: moe, context: 8192 }).why, 'Outrider Heavy needs about 16K context or more.');
    assert.equal(pickTier({ family: 'gemma4', size: moe, context: 16384, rereadSeconds: 9 }).tier, 'small', 'slow to reread');
    assert.equal(pickTier({ family: 'gemma4', size: moe, context: 16384, rereadSeconds: 5 }).tier, 'heavy');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-26B-it'), context: 16384 }).tier, 'small', 'a dense 26B is under 27B');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('Some-Gemma4-12B-A2B'), context: 16384 }).tier, 'small', 'a smaller mixture of experts');
    assert.equal(pickTier({ family: 'chatml', size: sizeOfModel('Qwen3-30B-A3B'), context: 32768 }).why, 'Outrider Heavy is made for Gemma 4 26B-A4B and for dense Gemma 4 models of about 27B or more.');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('gemma-4-12b-it'), context: 32768 }).why, 'Outrider Heavy is made for Gemma 4 26B-A4B and for dense Gemma 4 models of about 27B or more.');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('MeroMero'), context: 32768 }).tier, 'small', 'no size in the name');
    assert.equal(pickTier({ family: 'gemma4', size: sizeOfModel('MeroMero'), context: 32768 }).why, 'The file name doesn\'t say how large this model is, and Outrider Heavy is made for Gemma 4 26B-A4B and for dense models of about 27B or more.');
    const m = pickTier({ family: 'mistral-v7-tekken', size: sizeOfModel('Cydonia-24B'), context: 32768 });
    assert.deepEqual([m.tier, m.alt], ['mistral', 'heavy']);
    assert.equal(pickTier({ family: 'llama3', size: { total: 70 }, context: 32768 }).tier, 'small');
    assert.equal(pickTier({ family: 'gemma4', size: { total: 31 }, context: 16384 }).alt, 'small');
});

const chatmlState = {
    preset: 'Universal-Light', maxContext: 8192, maxContextUnlocked: false, sysprompt: { name: 'Neutral - Chat', enabled: true },
    instruct: { preset: 'ChatML', enabled: true }, context: 'ChatML', reasoning: { name: 'DeepSeek', auto_parse: false, add_to_prompts: true }, tokenizer: 12,
};

await test('the Set up plan: what changes, in SillyTavern\'s order', () => {
    const format = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const { target, steps } = planSetup({ format, tier: 'heavy', nCtx: 16384, current: chatmlState });
    assert.deepEqual(steps.map(s => s.id), ['preset', 'context_size', 'sysprompt', 'instruct', 'context_template', 'reasoning', 'tokenizer']);
    assert.deepEqual([target.sampler, target.sysprompt, target.maxContext, target.instruct, target.context, target.reasoning, target.tokenizer], ['Outrider Heavy', 'Outrider Heavy', 16384, 'Gemma 4', 'Gemma 4', 'Gemma 4', 99]);
    // Mistral: the small tier's system prompt with the Mistral samplers; no reasoning template; Mistral's own tokenizer is left alone
    const mf = classifyTemplate(tpl('Mistral-Small-3.2-24B-Instruct-2506.jinja'));
    const mp = planSetup({ format: mf, tier: 'mistral', nCtx: 32768, current: { ...chatmlState, tokenizer: 17 } });
    assert.deepEqual([mp.target.sampler, mp.target.sysprompt, mp.target.instruct, mp.target.reasoning, mp.target.tokenizer], ['Outrider Mistral', 'Outrider', 'Mistral V7-Tekken', null, null]);
    // nothing to do when it already matches
    const done = { preset: 'Outrider Heavy', maxContext: 16384, sysprompt: { name: 'Outrider Heavy', enabled: true }, instruct: { preset: 'Gemma 4', enabled: true }, context: 'Gemma 4', reasoning: { name: 'Gemma 4', auto_parse: true, add_to_prompts: false }, tokenizer: 99 };
    assert.deepEqual(planSetup({ format, tier: 'heavy', nCtx: 16384, current: done }).steps, []);
    // without the model's template, Set up leaves the templates alone
    assert.deepEqual(planSetup({ format: null, tier: 'small', nCtx: null, current: chatmlState }).steps.map(s => s.id), ['preset', 'sysprompt']);
});

await test('set up again on load: what the player chose after Set up stays, and only what still suits the model', () => {
    const format = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const done = { preset: 'Outrider Heavy', maxContext: 16384, sysprompt: { name: 'Outrider Heavy', enabled: true }, instruct: { preset: 'Gemma 4', enabled: true }, instructSequences: gemma, context: 'Gemma 4', reasoning: { name: 'Gemma 4', auto_parse: true, add_to_prompts: false }, tokenizer: 99 };
    // after Set up the player lowers the context, picks their own system prompt, and their own Gemma 4 templates
    const theirs = { ...done, maxContext: 12288, sysprompt: { name: 'Mine', enabled: true }, instruct: { preset: 'Gemma 4 (mine)', enabled: true }, context: 'Gemma 4 (mine)' };
    const kept = laterChoices(planSetup({ format, tier: 'heavy', nCtx: 16384, current: theirs }), theirs, format);
    assert.deepEqual(kept, { maxContext: 12288, sysprompt: { name: 'Mine', enabled: true }, instruct: { preset: 'Gemma 4 (mine)', enabled: true }, context: 'Gemma 4 (mine)' });
    // a larger context than Set up's, or templates for another format, are never kept
    assert.deepEqual(laterChoices(planSetup({ format, tier: 'heavy', nCtx: 16384, current: { ...done, maxContext: 32768, maxContextUnlocked: true } }), { ...done, maxContext: 32768 }, format), {});
    const wrong = { ...done, instruct: { preset: 'ChatML', enabled: true }, instructSequences: chatml, context: 'ChatML' };
    assert.deepEqual(laterChoices(planSetup({ format, tier: 'heavy', nCtx: 16384, current: wrong }), wrong, format), {});
    // coming back from another model's setup, the plan keeps them and still fixes the rest
    const mistralSet = { preset: 'Outrider Mistral', maxContext: 32768, maxContextUnlocked: true, sysprompt: { name: 'Outrider', enabled: true }, instruct: { preset: 'Mistral V7-Tekken', enabled: true }, context: 'Mistral V7-Tekken', reasoning: { name: 'Gemma 4', auto_parse: true, add_to_prompts: false }, tokenizer: 99 };
    const p = planSetup({ format, tier: 'heavy', nCtx: 16384, current: mistralSet, keep: kept });
    assert.deepEqual([p.target.sampler, p.target.maxContext, p.target.sysprompt, p.target.syspromptOn, p.target.instruct, p.target.context], ['Outrider Heavy', 12288, 'Mine', true, 'Gemma 4 (mine)', 'Gemma 4 (mine)']);
    assert.deepEqual(p.steps.map(s => s.id), ['preset', 'context_size', 'sysprompt', 'instruct', 'context_template']);
    // nothing to do when it is still how the player left it
    assert.deepEqual(planSetup({ format, tier: 'heavy', nCtx: 16384, current: theirs, keep: kept }).steps, []);
    // the backend now runs less than the kept context: the backend's wins
    assert.equal(planSetup({ format, tier: 'heavy', nCtx: 8192, current: mistralSet, keep: kept }).target.maxContext, 8192);
    // the System Prompt switched off stays off
    const off = { ...done, sysprompt: { name: 'Outrider Heavy', enabled: false } };
    const keptOff = laterChoices(planSetup({ format, tier: 'heavy', nCtx: 16384, current: off }), off, format);
    assert.deepEqual(keptOff, { sysprompt: { name: 'Outrider Heavy', enabled: false } });
    assert.deepEqual(planSetup({ format, tier: 'heavy', nCtx: 16384, current: off, keep: keptOff }).steps, []);
});

await test('the context goes to a value SillyTavern\'s slider holds, never above the backend\'s', () => {
    assert.equal(contextStep(16384), 16384);
    assert.equal(contextStep(12100), 11776);
    assert.equal(contextStep(8000), 8000);
    assert.equal(contextStep(8000, true), 7680);
    assert.equal(contextStep(131072), 131072);
    assert.equal(planSetup({ format: null, tier: 'small', nCtx: 12100, current: chatmlState }).target.maxContext, 11776);
});

await test('is SillyTavern set up for Outrider on this model?', () => {
    const format = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const set = { preset: 'Outrider Heavy', sysprompt: { name: 'Outrider Heavy', enabled: true }, instruct: { preset: 'Gemma 4', enabled: true }, instructSequences: gemma };
    assert.equal(setupTier(set, format), 'heavy');
    assert.equal(setupTier({ ...set, instructSequences: chatml }, format), null, 'wrong format');
    assert.equal(setupTier({ ...set, sysprompt: { name: 'Outrider', enabled: true } }, format), null, 'tiers mixed');
    assert.equal(setupTier({ ...set, preset: 'Outrider Mistral', sysprompt: { name: 'Outrider', enabled: true }, instructSequences: mistralST }, null), 'mistral');
    assert.equal(tierOf('Universal-Light'), null);
    // kept their own preset on this model ("Keep my preset"): set up while the templates write its format
    const mine = { ...set, preset: 'Universal-Light', sysprompt: { name: 'Neutral - Chat', enabled: false } };
    assert.equal(setupTier(mine, format), null);
    assert.equal(setupTier(mine, format, { own: true }), 'own');
    assert.equal(setupTier({ ...mine, instructSequences: chatml }, format, { own: true }), null, 'wrong format');
    assert.equal(setupTier(set, format, { own: true }), 'heavy', 'an Outrider tier picked later is named as such');
});

await test('Keep my preset plans only what fits the model: never the sampler preset or the system prompt', () => {
    const format = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    const plan = planSetup({ format, tier: 'own', nCtx: 16384, current: chatmlState });
    assert.ok(!plan.steps.some(s => s.id === 'preset' || s.id === 'sysprompt'), plan.steps.map(s => s.id).join());
    assert.deepEqual(plan.steps.map(s => s.id).filter(id => ['instruct', 'context_template', 'context_size'].includes(id)).sort(), ['context_size', 'context_template', 'instruct']);
    assert.deepEqual([plan.target.sampler, plan.target.sysprompt], [chatmlState.preset, chatmlState.sysprompt.name]);
});

await test('how the panel names the model and what it sees', () => {
    const format = classifyTemplate(tpl('google-gemma-4-31B-it.jinja'));
    assert.equal(modelLabel({ format, size: sizeOfModel('koboldcpp/gemma-4-31B-it-Q6_K'), name: 'koboldcpp/gemma-4-31B-it-Q6_K' }), 'Gemma 4 31B');
    assert.equal(modelLabel({ format, size: sizeOfModel('gemma-4-E4B-it'), name: 'x' }), 'Gemma 4 E4B');
    assert.equal(modelLabel({ format: null, size: {}, name: 'koboldcpp/MeroMero-31B-Q4_K_M' }), 'MeroMero-31B');
    assert.equal(describeModel({ format, from: 'template', size: { total: 31 }, nCtx: 16384, backendName: 'KoboldCpp' }),
        'What Tack sees: Gemma 4 (from the model\'s own template), about 31B, and 16,384 tokens of context in KoboldCpp. It thinks only when asked.');
    assert.equal(listWords(['a', 'b', 'c']), 'a, b, and c');
});

await test('Outrider\'s rule sizes, counted with the switches at their defaults', async () => {
    const heavy = JSON.parse(readFileSync(new URL('../presets/Outrider Heavy (Text Completion).json', import.meta.url), 'utf8')).sysprompt;
    const small = JSON.parse(readFileSync(new URL('../presets/Outrider (Text Completion).json', import.meta.url), 'utf8')).sysprompt;
    const h = ruleChars(heavy.content) + ruleChars(heavy.post_history), s = ruleChars(small.content) + ruleChars(small.post_history);
    assert.ok(h > s * 3, 'Heavy\'s rules are several times the size of Outrider\'s');
    assert.ok(ruleChars(heavy.post_history) < heavy.post_history.length, 'switched-off parts and comments are not counted');
    assert.equal(ruleChars('a{{// note}}b{{if $x}}ccc{{else}}dd{{/if}}e{{if $y}}{{if $z}}q{{/if}}{{/if}}'), 'abdde'.length);
});

await test('perf numbers', () => {
    const p = readPerf({ last_process: 2.14, last_process_speed: 3150, last_eval: 6.2, last_token_count: 180, last_input_count: 7750 });
    assert.equal(p.rereadTokens, null, 'the backend gives no count of tokens reread');
    assert.equal(p.rereadSeconds, 2.14);
    assert.equal(p.promptTokens, 7750);
    assert.equal(readPerf({ last_process: 1 }).rereadTokens, null);
    assert.equal(readPerf(null), null);
});

// ---------- Speed's glue, against the fake SillyTavern ----------

const { makeST, message, textData, sleep } = await import('./fakest.mjs');
const st = makeST();
const c = st.ctx;
c.powerUserSettings.instruct = { ...gemma, enabled: true, preset: 'Gemma 4' };
const { startTurn } = await import('../lib/turn.js');
const speed = await import('../pieces/suzuka.js');
startTurn();
speed.start(() => {});
await sleep(50);

/** A Text Completion turn the way SillyTavern's Generate() fires it, with the prompt pieces Speed reads. */
async function tcTurn({ msgs, card = 'Mara runs a tea shop by the docks. '.repeat(20), char = 'Mara', injections = {}, type = 'normal', between = null }) {
    await st.emit('GENERATION_STARTED', type, {}, false);
    await st.emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    c.extensionPrompts = Object.fromEntries(Object.entries(injections).map(([k, v]) => [k, { value: v }]));
    const s = snap({ msgs, card, char });
    await st.emit('GENERATE_BEFORE_COMBINE_PROMPTS', {
        char, main: s.parts.main, description: card, persona: s.parts.persona, worldInfoBefore: '', worldInfoAfter: '', personality: '', scenario: '', mesExmString: '',
        finalMesSend: s.messages.map(m => ({ message: m.text, extensionPrompts: m.injected, injected: !!m.inj })),
    });
    const after = { prompt: s.prompt, dryRun: false };
    await st.emit('GENERATE_AFTER_COMBINE_PROMPTS', after);
    const data = textData(after.prompt);
    await st.emit('GENERATE_AFTER_DATA', data, false);
    await fetch('/api/backends/text-completions/generate', { method: 'POST', headers: { 'x-by': 'st' }, body: JSON.stringify(data) });
    c.chat.push(message(char, 'She nods.'));
    if (between) await between();
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, type);
    await st.emit('GENERATION_ENDED', c.chat.length);
    return data;
}

await test('M7: in a group, a new speaker is compared with the last turn, and the card swap is named', async () => {
    await st.newChat();
    c.groupId = 'g1';
    c.groups = [{ id: 'g1', generation_mode: 0, members: ['mara.png', 'tyler.png'] }];
    c.characters = [{ name: 'Mara', avatar: 'mara.png' }, { name: 'Tyler', avatar: 'tyler.png' }];
    c.characterId = 0;
    await tcTurn({ msgs: many(0, 30), char: 'Mara' });
    c.characterId = 1;
    await tcTurn({ msgs: many(0, 32), char: 'Tyler', card: 'Tyler is a bartender with a scar. '.repeat(20) });
    const t = speed.lastTurn();
    assert.ok(t, 'not "Starts after the next reply"');
    assert.equal(t.finding.cause, 'group_swap');
    assert.equal(t.finding.fix, 'group_join');
    c.groupId = null; c.groups = []; c.characterId = 0;
});

await test('M8 through the glue: SillyTavern\'s `injected` flag reaches the comparison', async () => {
    await st.newChat();
    await tcTurn({ msgs: deepNote(30, 8, "[Author's Note: it is turn 12]"), injections: { '2_floating_prompt': "[Author's Note: it is turn 12]" } });
    await tcTurn({ msgs: deepNote(32, 8, "[Author's Note: it is turn 13]"), injections: { '2_floating_prompt': "[Author's Note: it is turn 13]" } });
    assert.equal(speed.lastTurn().finding.cause, 'injection');
    assert.ok(speed.line().text.includes("the Author's Note"));
    assert.equal(speed.line().tone, 'bad');
});

await test('H3: another extension\'s prompt events, between turns or after the turn\'s request, are not a turn', async () => {
    await st.newChat();
    await tcTurn({ msgs: many(0, 30) });
    const before = speed.lastTurn();
    // generateRaw on Text Completion fires the combine event with no generation around it (script.js generateRaw)
    await st.emit('GENERATE_AFTER_COMBINE_PROMPTS', { prompt: 'Summarize the story so far.', dryRun: false });
    c.mainApi = 'openai';
    await st.rawChat();
    c.mainApi = 'textgenerationwebui';
    assert.equal(speed.lastTurn(), before, 'nothing compared');
    // the raw request itself did reach the model between turns: the next turn says so, and compares with the real turn
    await tcTurn({ msgs: many(0, 32) });
    assert.equal(speed.lastTurn().finding.cause, 'side_request');
    // one fired from MESSAGE_RECEIVED inside the turn, after its request left, with no request of its own
    await tcTurn({ msgs: many(0, 34), between: () => st.emit('GENERATE_AFTER_COMBINE_PROMPTS', { prompt: 'Classify the emotion.', dryRun: false }) });
    await tcTurn({ msgs: many(0, 36) });
    assert.equal(speed.lastTurn().finding.cause, 'tail', 'the real turn was compared with the real turn before it');
});

await test('M12: who asked between turns, including callers the stack doesn\'t name', async () => {
    assert.equal(speed.whoCalled('at x (http://h/scripts/extensions/memory/index.js:1:2)'), 'Summarize');
    assert.equal(speed.whoCalled('at x (http://h/scripts/extensions/third-party/tack/lib/backend.js:1:2)\nat y (http://h/scripts/extensions/third-party/SillyTavern-Summaryception/index.js:3:4)'), 'Summaryception');
    assert.equal(speed.whoCalled('at x (http://h/scripts/extensions/third-party/tack/pieces/mcqueen.js:1:2)'), null, 'Tack\'s own folder, from import.meta.url');
    assert.equal(speed.whoCalled('at x (http://h/script.js:1:2)'), null);
    await st.newChat();
    await tcTurn({ msgs: many(0, 30) });
    // a quiet generation with its own prompt: the stack names no extension (here, nor in Firefox's async frames)
    await st.quietText({ prompt: 'Describe the room in one word.' });
    await tcTurn({ msgs: many(0, 32) });
    const f = speed.lastTurn().finding;
    assert.equal(f.cause, 'side_request');
    assert.equal(f.text, 'Another extension or SillyTavern asked the model something between your turns, so this turn reread everything.');
});

await test('Tack\'s own requests and the player\'s own request are never side requests', async () => {
    const { markOwn } = await import('../lib/turn.js');
    await st.newChat();
    await tcTurn({ msgs: many(0, 30) });
    await fetch('/api/backends/text-completions/generate', markOwn({ method: 'POST', body: JSON.stringify({ prompt: 'Scene sheet question.' }) }));
    await tcTurn({ msgs: many(0, 32) });
    assert.equal(speed.lastTurn().finding.cause, 'tail');
});

await test('M9 in the details: a subscription host speaks of time, a paid one of "could"', async () => {
    await st.newChat();
    c.textCompletionSettings.type = 'featherless';
    c.getTextGenServer = () => 'https://api.featherless.ai';
    await tcTurn({ msgs: many(0, 30) });
    await tcTurn({ msgs: many(0, 32) });
    assert.ok(speed.details().includes('were new to the host'));
    c.textCompletionSettings.type = 'openrouter';
    c.getTextGenServer = () => 'https://openrouter.ai/api';
    await tcTurn({ msgs: many(0, 34) });
    assert.ok(speed.details().includes('could come from its cache'));
    c.textCompletionSettings.type = 'koboldcpp';
    c.getTextGenServer = () => 'http://127.0.0.1:5001';
});

console.log(`\n${n} tests passed`);
process.exit(0);
