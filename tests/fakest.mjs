// A small stand-in for SillyTavern, for scenario tests of Tack's glue (index.js, lib/, pieces/) in Node. It has no
// tests of its own: tests/glue.mjs uses it. Nothing here reaches a network, a server, or a GPU.
//
// What it gives:
//   an event bus with SillyTavern's event names; emit awaits each listener in turn and logs a listener's error, like
//     SillyTavern's own (public/lib/eventemitter.js)
//   getContext() with a chat, the settings Tack reads, and the SillyTavern helpers Tack calls
//   a fake fetch that records every request and answers from routes a test sets
//   just enough of jQuery and the page for the panel code to run as a no-op ($ calls are recorded)
//   generations driven in the order SillyTavern's Generate() fires its events (script.js, 1.18):
//     GENERATION_STARTED, then slash commands (a command can end it here), GENERATION_AFTER_COMMANDS, the player's
//     message leaves the input box and joins the chat (USER_MESSAGE_RENDERED: `inside` runs here, as a Quick Reply set
//     to run on the player's message would), the prompt events, GENERATE_AFTER_DATA (Text Completion) or
//     CHAT_COMPLETION_PROMPT_READY and CHAT_COMPLETION_SETTINGS_READY (Chat Completion), the request, then
//     MESSAGE_RECEIVED and GENERATION_ENDED. With `streaming: true` GENERATION_ENDED comes first, as it does when the
//     reply is streamed (script.js finalizeIntermediaryMessage: the stop button hides before the message is reported);
//     streamedTextTurn and streamedChatTurn are those turns streamed
//
//   const st = makeST();                 // installs SillyTavern, fetch, window, document, $, jQuery, toastr
//   await import('../index.js');
//   await st.ready();                    // runs the extension's jQuery(() => ...) start
//   await st.textTurn({ user: 'Hi.', reply: 'Hello.' });

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const EVENTS = {
    MESSAGE_SWIPED: 'message_swiped', MESSAGE_SENT: 'message_sent', MESSAGE_RECEIVED: 'message_received', MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted', MESSAGE_UPDATED: 'message_updated', MORE_MESSAGES_LOADED: 'more_messages_loaded', CHAT_CHANGED: 'chat_id_changed',
    GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS', GENERATION_STARTED: 'generation_started', GENERATION_STOPPED: 'generation_stopped',
    GENERATION_ENDED: 'generation_ended', SETTINGS_UPDATED: 'settings_updated', OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered', GENERATE_BEFORE_COMBINE_PROMPTS: 'generate_before_combine_prompts',
    GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts', GENERATE_AFTER_DATA: 'generate_after_data',
    GROUP_WRAPPER_STARTED: 'group_wrapper_started', GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
    TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready', CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready', ONLINE_STATUS_CHANGED: 'online_status_changed',
    PRESET_CHANGED: 'preset_changed', MAIN_API_CHANGED: 'main_api_changed', CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
    CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
};

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ChatML, as SillyTavern ships it
export const CHATML = {
    enabled: true, wrap: true, macro: true, names_behavior: 'none',
    input_sequence: '<|im_start|>user', output_sequence: '<|im_start|>assistant', last_output_sequence: '',
    input_suffix: '<|im_end|>\n', output_suffix: '<|im_end|>\n', system_sequence: '<|im_start|>system', system_suffix: '<|im_end|>\n',
    stop_sequence: '<|im_end|>',
};

function bus() {
    const map = new Map();
    const list = (e) => { if (!map.has(e)) map.set(e, []); return map.get(e); };
    return {
        on(e, fn) { list(e).push(fn); },
        once(e, fn) { const w = (...a) => { this.removeListener(e, w); return fn(...a); }; list(e).push(w); },
        removeListener(e, fn) { const l = list(e); const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); },
        async emit(e, ...args) {
            for (const fn of [...list(e)]) {
                try { await fn(...args); } catch (err) { console.error(`[fakest] a listener for ${e} failed`, err); }
            }
        },
        count: (e) => list(e).length,
    };
}

// SillyTavern's extractMessageFromData (script.js), for the two kinds of connection Tack works with
function extractMessageFromData(data, api) {
    if (typeof data === 'string') return data;
    if (api === 'textgenerationwebui') return data.choices?.[0]?.text ?? data.choices?.[0]?.message?.content ?? data.content ?? data.response ?? data[0]?.content ?? '';
    if (api === 'openai') return data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.text ?? '';
    return '';
}

/** A message as SillyTavern keeps it in the chat. */
export const message = (name, mes, isUser = false, extra = {}) => ({
    name, is_user: isUser, is_system: false, mes, send_date: `${Date.now()}-${Math.random()}`,
    swipes: isUser ? undefined : [mes], swipe_id: isUser ? undefined : 0, swipe_info: isUser ? undefined : [{ extra: {} }], extra: { ...extra },
});

/** The request body SillyTavern's Text Completion builds (textgen-settings.js), with a few of the player's choices a side request must not inherit. */
export function textData(prompt, more = {}) {
    return {
        prompt, model: 'Mara-12B', max_new_tokens: 400, max_tokens: 400, temperature: 0.9, top_p: 0.95, typical_p: 1, min_p: 0.05, top_k: 40,
        repetition_penalty: 1.05, rep_pen: 1.05, frequency_penalty: 0, presence_penalty: 0, dry_multiplier: 0.8, dry_base: 1.75, xtc_probability: 0,
        stop: ['<|im_end|>', '\nSam:'], stopping_strings: ['<|im_end|>', '\nSam:'], truncation_length: 16384, num_ctx: 16384, add_bos_token: true,
        skip_special_tokens: true, ban_eos_token: true, ignore_eos: true, n: 3, min_tokens: 50, mirostat_mode: 2, mirostat: 2, mirostat_tau: 5,
        json_schema: { type: 'object' }, logprobs: 5, sampler_order: [6, 0, 1, 3, 4, 2, 5], cache_prompt: true, trim_stop: true,
        banned_strings: ['somehow', 'Shivers down'], custom_token_bans: '', api_type: 'koboldcpp', api_server: 'http://127.0.0.1:5001',
        parseSequenceBreakers() { return ['\n']; },
        ...more,
    };
}

/** The request body SillyTavern's Chat Completion builds (openai.js createGenerationParameters). */
export function chatData(type, messages, more = {}) {
    return {
        type, messages, model: 'local-model', temperature: 1, frequency_penalty: 0.1, presence_penalty: 0.1, top_p: 1, max_tokens: 400,
        stream: true, stop: ['\nSam:'], chat_completion_source: 'custom', n: undefined, user_name: 'Sam', char_name: 'Mara',
        include_reasoning: true, reasoning_effort: 'high', enable_web_search: true, request_images: true, request_image_resolution: '1k',
        request_image_aspect_ratio: '1:1', verbosity: 'high', assistant_prefill: 'Sure, here is the next part:',
        custom_url: 'http://127.0.0.1:5001/v1',
        ...more,
    };
}

export function makeST() {
    const eventSource = bus();
    const ready = [];
    const $calls = [];
    const requests = [];
    const routes = [];

    // ---------- the page ----------
    const chain = new Proxy(function () {}, {
        get(_t, key) {
            if (key === 'length') return 0;
            if (key === 'then' || typeof key === 'symbol') return undefined;
            return (...args) => { $calls.push([key, args]); return chain; };
        },
        apply: () => chain,
    });
    const $ = (x) => { if (typeof x === 'function') ready.push(x); return chain; };
    globalThis.$ = globalThis.jQuery = $;
    globalThis.window = globalThis;
    // the input box the player types in (#send_textarea); nothing else is on the page
    const elements = { send_textarea: { value: '' } };
    globalThis.document = {
        getElementById: (id) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => [], body: {}, activeElement: null,
        addEventListener() {}, removeEventListener() {},
    };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    globalThis.toastr = { info() {}, success() {}, error() {}, warning() {} };

    // ---------- requests ----------
    const urlOf = (input) => (typeof input === 'string' ? input : String(input?.url ?? input?.href ?? input));
    const defaults = () => [
        { test: /\/api\/backends\/text-completions\/generate/, answer: () => ({ choices: [{ text: 'OK' }] }) },
        { test: /\/api\/backends\/chat-completions\/generate/, answer: () => ({ choices: [{ message: { content: 'OK' } }] }) },
        { test: /\/api\/extra\/perf/, answer: () => ({ last_input_count: 1000, last_process: 0.5, last_eval: 4, last_token_count: 40 }) },
        { test: /\/api\/extra\/true_max_context_length/, answer: () => ({ value: 16384 }) },
        // the extension's own files, as the browser would serve them
        { test: /^file:/, answer: async (e) => { try { return new Response(await readFile(fileURLToPath(e.url))); } catch { return new Response('', { status: 404 }); } } },
    ];
    routes.push(...defaults());
    globalThis.fetch = async function (input, init = {}) {
        const url = urlOf(input);
        let body = null;
        try { body = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { body = init.body; }
        const entry = { url, init, body, by: init.headers?.['x-by'] || 'tack', at: Date.now() };
        requests.push(entry);
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        const route = [...routes].reverse().find(r => r.test.test(url));
        if (!route) return new Response('not found', { status: 404 });
        const out = await route.answer(entry, init.signal);
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        if (out instanceof Response) return out;
        return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    // ---------- SillyTavern's context ----------
    const c = {
        eventSource, eventTypes: EVENTS,
        mainApi: 'textgenerationwebui',
        name1: 'Sam', name2: 'Mara', characterId: 0, groupId: null, groups: [],
        characters: [{ name: 'Mara', avatar: 'mara.png', description: 'Mara runs a tea shop by the docks.', scenario: '' }],
        chat: [],
        chatMetadata: {},
        extensionSettings: { tack: { enabled: true, open: {} } },
        extensionPrompts: {},
        textCompletionSettings: { type: 'koboldcpp', temp: 0.9 },
        chatCompletionSettings: { chat_completion_source: 'custom', custom_url: 'http://127.0.0.1:5001/v1', openai_max_tokens: 400, openai_max_context: 16384, temp_openai: 1 },
        powerUserSettings: { instruct: { ...CHATML }, sysprompt: { enabled: true }, persona_description: '' },
        maxContext: 16384,
        onlineStatus: 'koboldcpp/Mara-12B',
        getTextGenServer: () => 'http://127.0.0.1:5001',
        getChatCompletionModel: () => 'local-model',
        getCurrentChatId: () => 'chat-1',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        substituteParams: (s) => String(s ?? '').replace(/{{user}}/gi, c.name1).replace(/{{char}}/gi, c.name2),
        extractMessageFromData,
        setExtensionPrompt(key, value, position, depth, scan, role) { c.extensionPrompts[key] = { value, position, depth, scan, role }; },
        saveSettingsDebounced() {}, saveMetadataDebounced() {}, saveChat: async () => {},
        getPresetManager: () => ({
            apiId: c.mainApi, getSelectedPresetName: () => 'Outrider', readPresetExtensionField: () => [],
            getPresetList: () => ({ presets: [], preset_names: {} }), isKeyedApi: () => false,
        }),
    };
    globalThis.SillyTavern = { getContext: () => c };

    const emit = (name, ...args) => eventSource.emit(EVENTS[name], ...args);
    const lastAI = () => { const m = c.chat.at(-1); return m && !m.is_user ? m : null; };
    /** The reply is in: reported, and the generation ends, in the order SillyTavern uses with or without streaming. */
    async function finish(index, type, streaming, beforeEnd) {
        if (streaming) await emit('GENERATION_ENDED', c.chat.length);
        await emit('MESSAGE_RECEIVED', index, type);
        if (beforeEnd) await beforeEnd();
        if (!streaming) await emit('GENERATION_ENDED', c.chat.length);
    }
    /** The player's message, typed into the box before the turn, leaves it and joins the chat. Then `inside` runs. */
    async function sendMessage(type, user, inside) {
        if (type === 'normal' && user != null) { elements.send_textarea.value = ''; c.chat.push(message('Sam', user, true)); }
        if (inside) await inside();
    }

    const st = {
        ctx: c, requests, $calls, emit, eventSource, elements,
        /** Runs the extension's start, as SillyTavern does once the page is ready. */
        async ready() { for (const fn of ready.splice(0)) await fn(); },
        /** Answers requests whose URL matches `test` with answer(entry, signal): an object (sent as JSON), or a Response. The newest route wins. */
        route(test, answer) { routes.push({ test, answer }); },
        /** Waits for timers SillyTavern's side would have run by now (the queue starts a job 50 ms after a turn ends). */
        settle: (ms = 120) => sleep(ms),
        /** Requests made since `from` (an index into requests), optionally only to URLs matching `test`. */
        since(from, test = null) { return requests.slice(from).filter(r => !test || test.test(r.url)); },
        /** A fresh chat: the greeting, then pairs of [player, reply]. */
        async newChat(pairs = [], { greeting = '*The bell over the door rings.* "We\'re closed," Mara says.' } = {}) {
            c.chat = [message('Mara', greeting)];
            for (const [said, reply] of pairs) { c.chat.push(message('Sam', said, true)); c.chat.push(message('Mara', reply)); }
            c.chatMetadata = {};
            c.extensionPrompts = {};
            await emit('CHAT_CHANGED', 'chat-1');
            await sleep(200);
        },

        /** The player sends a message that is a slash command: SillyTavern starts a generation and the command ends it. */
        async slashCommand() {
            await emit('GENERATION_STARTED', 'normal', {}, false);
            // processCommands() returned true: unblockGeneration() runs, and since the stop button was never shown,
            // no GENERATION_ENDED follows (script.js 4251-4258, 3473-3478)
        },

        /**
         * A Text Completion turn. type: 'normal' (with `user`, the player's message), 'swipe', or 'continue'.
         * prompt: what SillyTavern built; reply: what the model writes (for a continue, what it adds).
         * Returns the request data the extension saw at GENERATE_AFTER_DATA.
         */
        async textTurn({ type = 'normal', user = null, prompt = null, reply = 'She nods.', data = {}, beforeEnd = null, inside = null, streaming = false } = {}) {
            if (type === 'normal' && user != null) elements.send_textarea.value = user;
            await emit('GENERATION_STARTED', type, {}, false);
            await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
            await sendMessage(type, user, inside);
            if (type === 'swipe') { const m = lastAI(); m.swipes.push(''); m.swipe_id = m.swipes.length - 1; m.swipe_info.push({ extra: {} }); m.mes = ''; }
            const text = prompt ?? `${c.chat.map(m => `${m.is_user ? '<|im_start|>user' : '<|im_start|>assistant'}\n${m.mes}`).join('<|im_end|>\n')}${type === 'continue' ? '' : '<|im_end|>\n\n<|im_start|>assistant\n'}`;
            const sent = textData(text, data);
            await emit('GENERATE_AFTER_DATA', sent, false);
            await fetch('/api/backends/text-completions/generate', { method: 'POST', headers: { 'x-by': 'st' }, body: JSON.stringify(sent) });
            let index;
            if (type === 'continue') { const m = lastAI(); m.mes += reply; m.swipes[m.swipe_id] = m.mes; index = c.chat.length - 1; }
            else if (type === 'swipe') { const m = lastAI(); m.mes = reply; m.swipes[m.swipe_id] = reply; index = c.chat.length - 1; }
            else { c.chat.push(message('Mara', reply)); index = c.chat.length - 1; }
            await finish(index, type, streaming, beforeEnd);
            return sent;
        },

        /** textTurn, streamed: GENERATION_ENDED comes before MESSAGE_RECEIVED, as SillyTavern sends them with streaming on. */
        streamedTextTurn(opts = {}) { return st.textTurn({ ...opts, streaming: true }); },

        /** A quiet Text Completion generation, as Summarize, Expressions, or image prompts run between turns (Generate('quiet')). */
        async quietText({ prompt = 'Classify the emotion of the last message.' } = {}) {
            // inside the player's turn too (a Quick Reply's /gen): its stop button hides when it is done, and that ends it
            await emit('GENERATION_STARTED', 'quiet', { quiet_prompt: prompt }, false);
            await emit('GENERATION_AFTER_COMMANDS', 'quiet', { quiet_prompt: prompt }, false);
            const sent = textData(`${c.chat.map(m => m.mes).join('\n')}\n${prompt}\n`, { n: 1 });
            await emit('GENERATE_AFTER_DATA', sent, false);
            await fetch('/api/backends/text-completions/generate', { method: 'POST', headers: { 'x-by': 'expressions' }, body: JSON.stringify(sent) });
            // the stop button was shown and hidden, so SillyTavern says the generation ended
            await emit('GENERATION_ENDED', c.chat.length);
            return sent;
        },

        /** A Chat Completion turn: the messages SillyTavern built, then the request. Returns the request data. */
        async chatTurn({ type = 'normal', user = null, messages = null, reply = 'She nods.', data = {}, beforeEnd = null, inside = null, streaming = false } = {}) {
            if (type === 'normal' && user != null) elements.send_textarea.value = user;
            await emit('GENERATION_STARTED', type, {}, false);
            await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
            await sendMessage(type, user, inside);
            if (type === 'swipe') { const m = lastAI(); m.swipes.push(''); m.swipe_id = m.swipes.length - 1; m.swipe_info.push({ extra: {} }); m.mes = ''; }
            const built = typeof messages === 'function' ? messages() : messages;
            const msgs = built ?? [{ role: 'system', content: 'You are Mara.' }, ...c.chat.map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes }))];
            await emit('CHAT_COMPLETION_PROMPT_READY', { chat: msgs, dryRun: false });
            const sent = chatData(type, msgs, data);
            await emit('CHAT_COMPLETION_SETTINGS_READY', sent);
            await fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: { 'x-by': 'st' }, body: JSON.stringify(sent) });
            let index;
            if (type === 'continue') { const m = lastAI(); m.mes += reply; m.swipes[m.swipe_id] = m.mes; index = c.chat.length - 1; }
            else if (type === 'swipe') { const m = lastAI(); m.mes = reply; m.swipes[m.swipe_id] = reply; index = c.chat.length - 1; }
            else { c.chat.push(message('Mara', reply)); index = c.chat.length - 1; }
            await finish(index, type, streaming, beforeEnd);
            return sent;
        },

        /** chatTurn, streamed: GENERATION_ENDED comes before MESSAGE_RECEIVED. */
        streamedChatTurn(opts = {}) { return st.chatTurn({ ...opts, streaming: true }); },

        /**
         * Another extension's generateRaw on Chat Completion (Summaryception, Stand-In, Summarize's raw mode): no
         * GENERATION_STARTED, but the prompt and settings events fire, with the request typed 'quiet' (script.js 3941-4035).
         */
        async rawChat({ messages = [{ role: 'system', content: 'Summarize the story so far.' }, { role: 'user', content: 'The story...' }], by = 'summaryception' } = {}) {
            const eventData = { chat: messages, dryRun: false };
            await emit('CHAT_COMPLETION_PROMPT_READY', eventData);
            const sent = chatData('quiet', eventData.chat, { stream: false, temperature: 0.7 });
            await emit('CHAT_COMPLETION_SETTINGS_READY', sent);
            await fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: { 'x-by': by }, body: JSON.stringify(sent) });
            return sent;
        },
    };
    return st;
}
