// Facts about models and connections that Tack's checks are built on, each with where it came from.
// Code looks things up here instead of guessing. When a provider or a model family changes, the fact changes here and
// nowhere else. No SillyTavern and no DOM, so Node can test it.

export const RULES = [
    {
        id: 'openrouter_refuses_none',
        // tested 2026-12-17 on OpenRouter: reasoning effort "none" came back as 400 "Reasoning is mandatory for this
        // endpoint and cannot be disabled" for all of these. DeepSeek V4 Pro took it and thought 0 tokens.
        source: 'openrouter',
        models: [/claude/i, /gemini/i, /glm/i, /^openai\/|gpt/i],
    },
    {
        id: 'sillytavern_min_is_none',
        // SillyTavern (openai.js, getReasoningEffort): "min" is sent to OpenRouter as "none" when Request model
        // reasoning is off, and as "low" when it is on.
        source: 'openrouter',
    },
    {
        id: 'deepseek_any_is_high',
        // SillyTavern (openai.js, getReasoningEffort): on DeepSeek's own connection every level but Auto and Max is sent
        // as "high". With Request model reasoning off, SillyTavern sends thinking: disabled instead.
        source: 'deepseek',
    },
];

const rule = (id) => RULES.find(r => r.id === id);

/** Will this model on this connection refuse "no thinking"? */
export const refusesNoThinking = (source, model) => source === 'openrouter' && rule('openrouter_refuses_none').models.some(re => re.test(String(model || '')));

/**
 * What SillyTavern will actually ask for, given its settings. Returns 'none', 'low', 'high', 'default' (no effort sent),
 * 'off' (thinking switched off), or the level itself. Each branch is one of the rules above.
 */
export function sentEffort({ source, effort, showThoughts }) {
    const e = String(effort || 'auto');
    if (source === 'deepseek') return !showThoughts ? 'off' : e === 'auto' ? 'default' : e === 'max' ? 'max' : 'high';  // deepseek_any_is_high
    if (e === 'auto') return 'default';
    if (e === 'min') return source === 'openrouter' && !showThoughts ? 'none' : 'low';                                    // sillytavern_min_is_none
    if (e === 'max') return 'high';
    return e;
}

// ---------- hosted Text Completion services ----------

/**
 * Text Completion hosts sold as a subscription, not per token: a full reread costs them time, not the player money.
 * Featherless and Infermatic sell monthly plans with no per-token bill (their pricing pages, checked for the 1.1 audit,
 * 2026-12-19). Every other hosted type is billed per token.
 */
export const SUBSCRIPTION_HOSTS = ['featherless', 'infermaticai'];

// ---------- prompt formats, read from the model's own chat template ----------
//
// KoboldCpp and llama.cpp hand out the chat template stored in the model file (GET /props), and SillyTavern passes it
// through (POST /api/backends/text-completions/props). The template is Jinja source, so a newline inside a quoted
// string is written as backslash-n; both forms are searched. The first row whose test passes wins.
//
// Sources, checked 2026-12-19:
//   - the real templates in llama.cpp's models/templates, copied to tests/fixtures/templates
//   - Gemma 4 12B against E4B (their model files' templates, 2026-11-11): they differ by exactly the empty thinking
//     block in the generation branch, so E2B and E4B are told apart by the template, not the file name
//   - Qwen 3.5 and 3.8 (their model files' templates, the enable_thinking branches): an undefined
//     enable_thinking means thinking ON, so the literal comes from the "is false" branch
//   - KoboldCpp's AutoGuess.json: its Gemma 4 "26B and 31B" adapter starts replies with <|turn>model\n<|channel>thought\n<channel|>
//   - SillyTavern 1.18.0 stock templates (default/content/presets/instruct, context, reasoning): the names below are
//     the "name" field of each file. "Mistral V7" puts a space after [INST] and [SYSTEM_PROMPT]; Mistral Small 3.x and
//     its finetunes are trained without one, so they get "Mistral V7-Tekken"
//   - GLM-4.5 and 4.6 (llama.cpp GLM-4.6.jinja:104-106): the "off" branch writes \n<think></think> after <|assistant|>
//
// Each row:
//   family     Tack's id for the format              label, short   how the panel names it
//   test(t)    does the template text belong here     instruct, context   SillyTavern's stock templates for it
//   reasoning  SillyTavern's stock reasoning template, or a function of the template text (null: none)
//   cue        how SillyTavern's template ends a prompt, where the reply starts
//   noThinking the empty thinking block: `find` is searched in the template's generation branch, `start` is what Tack
//              adds after the cue
//   asks       a prompt that matches asks for thinking on purpose: add nothing
//   thinking   a fixed thinking class, for a format whose template does not show it (none needs one today)
//   tokenizer  SillyTavern's tokenizer id for the family (tokenizers.js), when one fits the whole family
const has = (t, s) => t.includes(s) || t.includes(s.replace(/\n/g, '\\n'));
const spacedInst = (t) => /\[INST\] ['"]/.test(t);

export const TEMPLATE_FAMILIES = [
    {
        family: 'gemma4', label: 'Gemma 4', short: 'Gemma 4', test: (t) => has(t, '<|turn>') && has(t, '<turn|>'),
        instruct: 'Gemma 4', context: 'Gemma 4', reasoning: 'Gemma 4', cue: '<|turn>model\n',
        noThinking: [{ find: '<|channel>thought\n<channel|>', start: '<|channel>thought\n<channel|>' }],
        asks: /<\|think\|>/, tokenizer: 13,
    },
    {
        family: 'gemma3', label: 'Gemma 3', short: 'Gemma', test: (t) => has(t, '<start_of_turn>') && has(t, '<end_of_turn>'),
        // SillyTavern's "Gemma 2" template is the one for Gemma 2 and 3 (chat-templates.js maps gemma-3 to it)
        instruct: 'Gemma 2', context: 'Gemma 2', reasoning: null, cue: '<start_of_turn>model\n', tokenizer: 13,
    },
    {
        family: 'llama4', label: 'Llama 4', short: 'Llama 4', test: (t) => has(t, '<|header_start|>'),
        instruct: 'Llama 4 Instruct', context: 'Llama 4 Instruct', reasoning: null, cue: '<|header_start|>assistant<|header_end|>\n\n',
    },
    {
        family: 'llama3', label: 'Llama 3', short: 'Llama 3', test: (t) => has(t, '<|start_header_id|>') && has(t, '<|eot_id|>'),
        instruct: 'Llama 3 Instruct', context: 'Llama 3 Instruct', reasoning: null, cue: '<|start_header_id|>assistant<|end_header_id|>\n\n', tokenizer: 12,
    },
    {
        family: 'harmony', label: 'OpenAI Harmony', short: 'gpt-oss', test: (t) => has(t, '<|start|>') && has(t, '<|channel|>'),
        // SillyTavern's stock template starts each reply in the final channel, so the model skips its analysis there
        instruct: 'OpenAI Harmony', context: 'OpenAI Harmony', reasoning: 'OpenAI Harmony',
    },
    {
        family: 'moonshot', label: 'Moonshot AI', short: 'Kimi', test: (t) => has(t, '<|im_user|>'),
        instruct: 'Moonshot AI', context: 'Moonshot AI', reasoning: null,
    },
    {
        // DeepSeek V2.5 and V3, and the R1 distills (which think before every reply: their generation branch opens <think>)
        family: 'deepseek', label: 'DeepSeek', short: 'DeepSeek', test: (t) => has(t, '<｜Assistant｜>'),
        instruct: 'DeepSeek-V2.5', context: 'DeepSeek-V2.5', reasoning: 'DeepSeek', cue: '<｜Assistant｜>',
    },
    {
        family: 'chatml', label: 'ChatML', short: 'ChatML', test: (t) => has(t, '<|im_start|>') && has(t, '<|im_end|>'),
        instruct: 'ChatML', context: 'ChatML', reasoning: (t) => (has(t, '<think>') ? 'DeepSeek' : null), cue: '<|im_start|>assistant\n',
        noThinking: [{ find: '<think>\n\n</think>\n\n', start: '<think>\n\n</think>\n\n' }],
        asks: /\/think\b/,
    },
    {
        family: 'mistral-v7', label: 'Mistral V7', short: 'Mistral', test: (t) => has(t, '[SYSTEM_PROMPT]') && spacedInst(t),
        instruct: 'Mistral V7', context: 'Mistral V7', reasoning: null,
    },
    {
        family: 'mistral-v7-tekken', label: 'Mistral V7-Tekken', short: 'Mistral', test: (t) => has(t, '[SYSTEM_PROMPT]') && has(t, '[INST]'),
        instruct: 'Mistral V7-Tekken', context: 'Mistral V7-Tekken', reasoning: null, tokenizer: 17,
    },
    {
        family: 'mistral-v2', label: 'Mistral V2 & V3', short: 'Mistral', test: (t) => spacedInst(t),
        instruct: 'Mistral V2 & V3', context: 'Mistral V2 & V3', reasoning: null, tokenizer: 7,
    },
    {
        family: 'mistral-v3-tekken', label: 'Mistral V3-Tekken', short: 'Mistral', test: (t) => has(t, '[INST]') && has(t, '[/INST]'),
        instruct: 'Mistral V3-Tekken', context: 'Mistral V3-Tekken', reasoning: null, tokenizer: 17,
    },
    {
        family: 'glm4', label: 'GLM-4', short: 'GLM', test: (t) => has(t, '[gMASK]<sop>') && has(t, '<|user|>'),
        instruct: 'GLM-4', context: 'GLM-4', reasoning: (t) => (has(t, '<think>') ? 'Think XML' : null), cue: '<|assistant|>\n',
        // GLM-4.5 and 4.6 write \n<think></think> when thinking is off; GLM-4.7 writes </think> alone (llama.cpp GLM-4.7-Flash.jinja)
        noThinking: [{ find: '\n<think></think>', start: '<think></think>' }, { find: "'</think>'", start: '</think>' }],
        asks: /\/think\b/,
    },
];

export const familyRow = (family) => TEMPLATE_FAMILIES.find(r => r.family === family) || null;

/**
 * SillyTavern's tokenizer ids (public/scripts/tokenizers.js, 1.18.0). "Best match" uses the backend's own tokenizer on
 * KoboldCpp and llama.cpp (tokenizers.js:301-317), which keeps SillyTavern's count exact. The API ones and Best match
 * follow the model; the rest are fixed to one family.
 */
export const TOKENIZERS = { NONE: 0, API_CURRENT: 6, API_TEXTGENERATIONWEBUI: 9, API_KOBOLD: 10, BEST_MATCH: 99 };
export const isFixedTokenizer = (id) => Number.isFinite(Number(id)) && ![0, 6, 9, 10, 99].includes(Number(id));

// ---------- Outrider's tiers ----------
//
// Heavy is recommended only for Gemma 4 at 16K context or more, either dense at about 27B or more or the 26B-A4B
// mixture of experts, and only when the reread after the chat is under about 8 s where KoboldCpp reports it. Everything
// else gets Outrider (small), with the Outrider Mistral sampler preset on every Mistral format. Sources: our blind
// test rounds on KoboldCpp (2026-12-19: E4B, 12B, 31B, and Mistral): small
// Outrider beat the large prompt 5 to 1 on E4B and 4 to 2 on Mistral Small; Heavy has had long chats on 31B. Blind
// tests on Gemma 4 26B-A4B, three whole chats each: Heavy beat small Outrider 3 to 0 and SillyTavern's Neutral prompt
// 2 to 1, and small Outrider beat Neutral 3 to 0. At 8K, Heavy's rules leave about 5 exchanges of chat against about
// 14 for small Outrider.
export const TIER = {
    heavyMinSize: 27,            // billions of parameters, dense
    heavyMinMoE: 26,             // billions in all, for a mixture of experts (Gemma 4 26B-A4B)
    heavyMinContext: 16384,      // tokens
    slowReread: 8,               // seconds for the part after the chat, as KoboldCpp reports it
    heavyShare: 0.55,            // the rules, card, and reply room take more than this share of the context: too small
};

/** The presets Outrider ships, by tier. The sampler preset is chosen per family; the system prompt per tier. */
export const OUTRIDER = {
    heavy: { sampler: 'Outrider Heavy', sysprompt: 'Outrider Heavy', label: 'Outrider Heavy' },
    small: { sampler: 'Outrider', sysprompt: 'Outrider', label: 'Outrider' },
    mistral: { sampler: 'Outrider Mistral', sysprompt: 'Outrider', label: 'Outrider' },
};
