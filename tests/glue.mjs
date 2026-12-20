// Scenario tests for the glue between Tack and SillyTavern: index.js, lib/turn.js, lib/queue.js, lib/backend.js, and
// Golshi's piece, run against the fake SillyTavern in tests/fakest.mjs. Each scenario is one the 0.4 audit found
// broken in the real thing (tack-audit.md: H1, H3, H4, M2, M3, M11, L1, L2, L3, L5, L7, L8).
// node tests/glue.mjs
import assert from 'node:assert/strict';
import { makeST, message, sleep, textData } from './fakest.mjs';

const st = makeST();
const c = st.ctx;
// Outrider's settings, switched off: the switch must show Off from the start (L1). Outrider 0.2's parts had switches of
// their own, and 0.3 kept their values under the same key; this player had Memory, the swipe direction note, and the
// swipe sampler changes off (safety/v03-piece-switches-ignored).
c.extensionSettings = { outrider: { enabled: false, open: {}, mcqueen: { enabled: false }, golshi: { enabled: true, bans: true, note: false, samplers: false } } };
const notices = [];
const info = toastr.info;
toastr.info = (text) => { notices.push(text); };

await import('../index.js');
const { turn, markOwn } = await import('../lib/turn.js');
const { queue } = await import('../lib/queue.js');
const backend = await import('../lib/backend.js');
const util = await import('../lib/util.js');
const golshi = await import('../pieces/golshi.js');
const suzuka = await import('../pieces/suzuka.js');
const mcqueen = await import('../pieces/mcqueen.js');
const { DIRECTIONS } = await import('../core/golshi.js');
await st.ready();
toastr.info = info;

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const on = (value = true) => { c.extensionSettings.tack.enabled = value; };
const TC = () => { c.mainApi = 'textgenerationwebui'; c.textCompletionSettings.type = 'koboldcpp'; };
const CC = () => { c.mainApi = 'openai'; };
const generateRoute = /\/generate$/;
const tackRequests = (from, test = null) => st.since(from, test).filter(r => r.by === 'tack');
const count = (text, part) => text.split(part).length - 1;

const PAIRS = [
    ['I push the door open.', 'Mara looks up from the counter. "We are closed, but sit."'],
    ['I sit at the bar.', 'She pours two cups of tea and slides one over.'],
];

await test('the switch shows the setting Outrider 0.3 left, off, before the panel reads it (L1)', () => {
    assert.equal(c.extensionSettings.tack?.enabled, false, 'carried over');
    const checked = st.$calls.filter(([k, a]) => k === 'prop' && a[0] === 'checked');
    assert.ok(checked.length >= 1);
    assert.equal(checked[0][1][1], false, 'the switch was drawn off');
    on(true);
});

await test('safety: a part an older Outrider had off is named once, since Tack has one switch', () => {
    assert.deepEqual(notices, ['Tack (formerly Outrider) has one switch. An older Outrider had a switch for each part, and you had Memory, the direction note on swipes, and the sampler changes on swipes turned off there; they run whenever Tack is on. Turn Tack off to stop them.']);
    assert.equal(util.carryOverNotice(['Scene']), 'Tack (formerly Outrider) has one switch. An older Outrider had a switch for each part, and you had Scene turned off there; it runs whenever Tack is on. Turn Tack off to stop it.');
    assert.equal(c.extensionSettings.tack.mcqueen.enabled, false, 'the settings themselves carried over as they were');
    assert.deepEqual(util.carryOverSettings(), [], 'once: Tack\'s own settings are there now');
    assert.deepEqual(util.partsTurnedOff({ enabled: true, open: {} }), []);
    assert.deepEqual(util.partsTurnedOff({ symboli: { enabled: false }, golshi: { enabled: false, samplers: false } }), ['Scene', 'Swipes']);
});

await test('the turn tracker: a turn runs from after the commands to its end, and a quiet generation is not one', async () => {
    TC();
    await st.newChat(PAIRS);
    const seen = [];
    const stop = turn.onChange((e) => seen.push(e));
    await st.emit('GENERATION_STARTED', 'normal', {}, true);
    assert.ok(turn.isDry() && !turn.inTurn(), 'a dry run is not a turn');
    const seq = turn.seq();
    await st.textTurn({ user: 'Hello.', reply: 'Hi.', beforeEnd: () => { assert.ok(turn.inTurn() && turn.sent() && turn.busy()); } });
    assert.equal(turn.type(), 'normal');
    assert.ok(!turn.inTurn() && !turn.isDry() && !turn.busy());
    assert.equal(turn.seq(), seq + 1);
    await st.quietText();
    assert.ok(turn.isQuiet() && !turn.inTurn(), 'a quiet generation never begins a turn');
    assert.equal(turn.seq(), seq + 1);
    await st.emit('GROUP_WRAPPER_STARTED', {});
    assert.ok(turn.inGroup() && turn.busy());
    await st.emit('GROUP_WRAPPER_FINISHED', {});
    assert.ok(!turn.inGroup() && !turn.busy());
    stop();
    assert.deepEqual(seen.filter(e => e !== 'others'), ['started', 'turn', 'sent', 'ended', 'started', 'ended', 'group-start', 'group-end']);
});

await test('other requests to the model are counted while they are out; Tack\'s own are not', async () => {
    let release;
    st.route(/other-ext-slow/, () => new Promise(r => { release = () => r({ results: [{ text: 'x' }] }); }));
    st.route(/\/api\/backends\/kobold\/generate/, () => ({ results: [{ text: 'x' }] }));
    const p = fetch('/api/backends/text-completions/generate?other-ext-slow', { method: 'POST', body: '{}' });
    await sleep(5);
    assert.equal(turn.othersInFlight(), 1);
    assert.ok(turn.busy());
    await fetch('/api/backends/kobold/generate', markOwn({ method: 'POST', body: '{}' }));
    assert.equal(turn.othersInFlight(), 1, 'a request marked as Tack\'s own is not counted');
    await fetch('/api/extra/perf');
    assert.equal(turn.othersInFlight(), 1, 'only the generate routes count');
    release();
    await p;
    await sleep(1);
    assert.equal(turn.othersInFlight(), 0);
});

await test('H4: a quiet Text Completion generation between turns does not replace the request Tack builds on', async () => {
    TC();
    await st.newChat(PAIRS);
    const sent = await st.textTurn({ user: 'What is in the tin?', reply: 'She taps the lid. "Jasmine."' });
    const kept = backend.lastPrompt();
    assert.ok(kept.startsWith(sent.prompt.slice(0, 200)) && kept.length > 100);
    const quiet = await st.quietText({ prompt: 'Classify the emotion of the last message.' });
    assert.equal(backend.lastPrompt(), kept, 'the quiet request was not kept');
    assert.ok(!quiet.banned_strings.some(b => /jasmine/i.test(b)), 'and Golshi did not touch it');
    const from = st.requests.length;
    await backend.ask({ instruction: 'List what changed.', reply: c.chat.at(-1).mes });
    const [side] = tackRequests(from, generateRoute);
    assert.ok(side.body.prompt.startsWith(kept), 'the side request is built on the player\'s request');
    assert.ok(!side.body.prompt.includes('Classify the emotion'));
});

await test('H3: Chat Completion generateRaw from another extension is not taken for the player\'s turn', async () => {
    CC();
    await st.newChat(PAIRS);
    const mine = await st.chatTurn({ user: 'Is the kettle on?', reply: 'It whistles.' });
    const kept = JSON.stringify(backend.lastMessages());
    assert.equal(kept, JSON.stringify(mine.messages));
    // Summaryception between turns, and Stand-In during a turn (from MESSAGE_RECEIVED, before GENERATION_ENDED)
    const raw = await st.rawChat();
    assert.equal(JSON.stringify(backend.lastMessages()), kept, 'the summarizer\'s request was not kept');
    assert.equal(raw.temperature, 0.7, 'and was left as it was');
    let during = null;
    await st.chatTurn({ user: 'And the tea?', reply: 'Gone cold.', beforeEnd: async () => {
        assert.ok(turn.inTurn() && turn.sent(), 'a prompt event now belongs to someone else');
        during = await st.rawChat({ by: 'stand-in' });
    } });
    assert.ok(backend.lastMessages().at(-1).content.includes('And the tea?'), 'the player\'s request is the one kept');
    assert.equal(during.temperature, 0.7);
});

await test('L7: a swipe stopped before its request leaves no plan for the next request', async () => {
    CC();
    await st.newChat(PAIRS);
    await st.emit('GENERATION_STARTED', 'swipe', {}, false);
    await st.emit('GENERATION_AFTER_COMMANDS', 'swipe', {}, false);
    assert.ok(golshi.pendingPlan()?.swipe, 'the swipe was planned');
    assert.ok(c.extensionPrompts.tack_golshi?.value, 'with its note');
    await st.emit('GENERATION_STOPPED');
    assert.equal(golshi.pendingPlan(), null);
    assert.equal(c.extensionPrompts.tack_golshi?.value, '', 'the note is gone too, so a quiet generation does not read it');
    const raw = await st.rawChat();
    assert.equal(raw.temperature, 0.7);
});

await test('M2: a slash command that ends the generation neither drops nor freezes the queue; group turns and other requests hold it', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.settle(200);
    const log = [];
    let finish;
    queue.add({ name: 'long', run: (signal) => new Promise((r) => { finish = r; signal.addEventListener('abort', () => r()); }), onDrop: (why) => log.push(`long:${why}`) });
    await sleep(5);
    assert.equal(queue.jobs.running, 'long');
    await st.slashCommand();
    assert.ok(!turn.inTurn() && !turn.busy(), 'a command is not a turn');
    assert.deepEqual(log, [], 'the running job was not dropped');
    finish();
    await sleep(5);
    let ran = false;
    queue.add({ name: 'after', run: async () => { ran = true; } });
    await st.settle(80);
    assert.ok(ran, 'the queue still runs after the command');

    // a group's members take their turns: nothing of Tack's runs between them
    ran = false;
    await st.emit('GROUP_WRAPPER_STARTED', {});
    queue.add({ name: 'group', run: async () => { ran = true; } });
    await st.settle(80);
    assert.ok(!ran, 'held while the group takes its turns');
    await st.emit('GROUP_WRAPPER_FINISHED', {});
    await st.settle(80);
    assert.ok(ran);

    // another extension's request is out: wait for it
    let release;
    st.route(/hold-me/, () => new Promise(r => { release = () => r({ choices: [{ text: 'x' }] }); }));
    const other = fetch('/api/backends/text-completions/generate?hold-me', { method: 'POST', body: '{}' });
    await sleep(5);
    ran = false;
    queue.add({ name: 'other', run: async () => { ran = true; } });
    await st.settle(80);
    assert.ok(!ran, 'held while another extension\'s request is out');
    release();
    await other;
    await st.settle(80);
    assert.ok(ran);
});

await test('a chapter that is due goes ahead of the scene update from the same reply (Reddit: no chapter was ever saved)', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.settle(200);
    // after a reply, Scene's listener queues its update before Memory's queues the chapter. If the update went first,
    // a player who answers before both are done would cancel the chapter every time, and none would ever be saved
    const order = [];
    queue.add({ name: 'symboli', run: async () => { order.push('scene'); } });
    queue.add({ name: 'mcqueen', first: true, run: async () => { order.push('chapter'); } });
    queue.add({ name: 'other', run: async () => { order.push('other'); } });
    await st.settle(80);
    assert.deepEqual(order, ['chapter', 'scene', 'other']);
});

await test('L5: a dropped job hears why: the player, a chat change, Stop, Tack off, or a newer job', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.settle(200);
    const log = [];
    const hold = (name) => ({ name, run: (signal) => new Promise((r) => signal.addEventListener('abort', () => r())), onDrop: (why) => log.push(`${name}:${why}`) });
    queue.add(hold('a'));
    queue.add(hold('b'));
    queue.add(hold('b'));
    await sleep(5);
    await st.emit('GENERATION_STARTED', 'normal', {}, false);
    await st.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
    await sleep(5);
    assert.deepEqual(log.splice(0), ['b:replaced', 'b:player', 'a:player']);
    await st.emit('GENERATION_ENDED', c.chat.length);
    await st.settle(80);
    queue.add(hold('c'));
    await sleep(5);
    await st.emit('GENERATION_STOPPED');
    await sleep(5);
    assert.deepEqual(log.splice(0), ['c:stopped']);
    queue.add(hold('d'));
    await sleep(5);
    await st.emit('CHAT_CHANGED', 'chat-2');
    await sleep(5);
    assert.deepEqual(log.splice(0), ['d:chat']);
    await st.settle(200);
});

await test('H1: a backend failure that comes back as HTTP 200 is an error, and every answer format is read', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.textTurn({ user: 'Hm?', reply: 'She shrugs.' });
    st.route(/text-completions\/generate/, () => ({ error: true, status: 503, response: 'KoboldCpp is busy with another request' }));
    await assert.rejects(backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' }), /busy with another request/);
    st.route(/text-completions\/generate/, () => ({ response: 'Ollama notes' }));
    assert.equal(await backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' }), 'Ollama notes');
    st.route(/text-completions\/generate/, () => ({ choices: [{ message: { content: 'OpenRouter notes' } }] }));
    assert.equal(await backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' }), 'OpenRouter notes');
    st.route(/text-completions\/generate/, () => ({ choices: [{ text: 'KoboldCpp notes' }] }));
    assert.equal(await backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' }), 'KoboldCpp notes');
    st.route(/text-completions\/generate/, () => new Response('Bad gateway', { status: 502 }));
    await assert.rejects(backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' }), /502/);
    st.route(/text-completions\/generate/, () => ({ choices: [{ text: 'OK' }] }));
});

await test('M3: side requests take the connection, not the player\'s samplers and extras', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.textTurn({ user: 'Hm?', reply: 'She shrugs.' });
    let from = st.requests.length;
    await backend.ask({ instruction: 'Notes?', reply: 'She shrugs.', grammar: 'root ::= "x"', maxTokens: 300 });
    const tc = tackRequests(from, generateRoute)[0].body;
    for (const k of ['n', 'ban_eos_token', 'ignore_eos', 'min_tokens', 'json_schema', 'logprobs', 'banned_strings', 'sampler_order', 'mirostat_tau']) assert.ok(!(k in tc), `${k} left out`);
    assert.equal(tc.mirostat_mode, 0);
    assert.equal(tc.temperature, 0.2);
    assert.equal(tc.dry_multiplier, 0);
    assert.equal(tc.max_tokens, 300);
    assert.equal(tc.num_predict, 300);
    assert.equal(tc.grammar, 'root ::= "x"');
    for (const k of ['api_type', 'api_server', 'model', 'stop', 'truncation_length', 'num_ctx', 'cache_prompt', 'add_bos_token']) assert.ok(k in tc, `${k} kept`);

    CC();
    await st.newChat(PAIRS);
    await st.chatTurn({ user: 'Hm?', reply: 'She shrugs.' });
    from = st.requests.length;
    await backend.ask({ instruction: 'Notes?', reply: 'She shrugs.' });
    const cc = tackRequests(from, generateRoute)[0].body;
    for (const k of ['enable_web_search', 'request_images', 'assistant_prefill', 'verbosity', 'stop']) assert.ok(!(k in cc), `${k} left out`);
    assert.equal(cc.reasoning_effort, 'low');
    assert.equal(cc.include_reasoning, false);
    assert.equal(cc.n, 1);
});

await test('M11: after a Continue, a local side request reads the reply once', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.textTurn({ user: 'What now?', reply: 'She opens the door' });
    const sent = await st.textTurn({ type: 'continue', reply: ' and steps out into the rain.' });
    assert.ok(sent.prompt.endsWith('She opens the door'), 'the Continue request ended on the unfinished reply');
    const from = st.requests.length;
    await backend.ask({ instruction: 'List what changed.', reply: c.chat.at(-1).mes });
    const side = tackRequests(from, generateRoute)[0].body.prompt;
    assert.ok(side.startsWith(sent.prompt));
    assert.equal(count(side, 'She opens the door'), count(sent.prompt, 'She opens the door'), 'the start of the reply is not read twice');
    assert.ok(side.includes('She opens the door and steps out into the rain.<|im_end|>\n<|im_start|>user\nList what changed.<|im_end|>\n\n<|im_start|>assistant\n'),
        'the reply closes and the instruction is laid out the way SillyTavern lays out a turn (L6)');

    CC();
    await st.newChat(PAIRS);
    await st.chatTurn({ user: 'What now?', reply: 'She opens the door' });
    await st.chatTurn({ type: 'continue', reply: ' and steps out into the rain.' });
    const at = st.requests.length;
    await backend.ask({ instruction: 'List what changed.', reply: c.chat.at(-1).mes });
    const msgs = tackRequests(at, generateRoute)[0].body.messages;
    assert.equal(msgs.filter(m => m.role === 'assistant' && String(m.content).startsWith('She opens the door')).length, 1);
    assert.deepEqual(msgs.slice(-2).map(m => m.role), ['assistant', 'user']);
    assert.equal(msgs.at(-2).content, 'She opens the door and steps out into the rain.');
});

await test('L2: with the switch off, Tack keeps nothing, changes nothing, and asks nothing', async () => {
    TC();
    await st.newChat(PAIRS);
    on(false);
    backend.forgetRequest();
    const from = st.requests.length;
    const sent = await st.textTurn({ user: 'Hello?', reply: 'She waves.' });
    await st.textTurn({ type: 'swipe', reply: 'She waves again.' });
    CC();
    await st.chatTurn({ user: 'Hi again.', reply: 'She smiles.' });
    await st.settle(300);
    assert.deepEqual(tackRequests(from), [], 'no request of Tack\'s');
    assert.ok(!backend.hasRequest(), 'no copy of the request kept');
    assert.deepEqual(sent.banned_strings, ['somehow', 'Shivers down'], 'the request went out as SillyTavern built it');
    assert.equal(sent.temperature, 0.9);
    assert.ok(!c.extensionPrompts.tack_golshi?.value);
    on(true);
});

await test('L3: the backend\'s counters are read once per reply and shared', async () => {
    TC();
    await st.newChat(PAIRS);
    await st.textTurn({ user: 'One more?', reply: 'One more.' });
    const first = backend.replyPerf();
    const from = st.requests.length;
    assert.equal(backend.replyPerf(), first, 'the same read for everyone this reply');
    assert.equal((await first)?.last_input_count, 1000);
    assert.deepEqual(st.since(from, /\/api\/extra\/perf/), [], 'no second read');
    await st.textTurn({ user: 'And another?', reply: 'Another.' });
    assert.notEqual(backend.replyPerf(), first, 'a new reply gets a new read');
});

// ---------- Golshi ----------

const STOCK = [
    '*She leans in close, her voice barely above a whisper.* "Stay."',
    'Mara shrugs and turns to the window. Her voice barely above a whisper, she counts the boats.',
    '"Fine." The words come out with her voice barely above a whisper as the rain picks up.',
];

await test('adaptive bans on a normal KoboldCpp turn: merged after the preset\'s, nothing twice, nothing in the prompt (item 8, L8)', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]]]);
    const prompts = JSON.stringify(c.extensionPrompts);
    const sent = await st.textTurn({ user: 'Is it late?', reply: 'It is.' });
    assert.deepEqual(sent.banned_strings, ['somehow', 'Shivers down', 'voice barely above a whisper']);
    assert.ok(!('banned_tokens' in sent), 'the phrases are not sent a second time under another name');
    assert.equal(golshi.line().text, 'Kept 1 repeated phrase out of the last reply.');
    assert.ok(golshi.details().includes('voice barely above a whisper') && golshi.details().includes('without adding anything to the prompt'));
    assert.equal(JSON.stringify(c.extensionPrompts).includes('whisper'), false);
    assert.equal(prompts.includes('whisper'), false);

    const covered = await st.textTurn({ user: 'And now?', reply: 'Now.', data: { banned_strings: ['barely above a whisper'] } });
    assert.deepEqual(covered.banned_strings, ['barely above a whisper'], 'a phrase the preset\'s list covers is not added');

    c.textCompletionSettings.type = 'llamacpp';
    const llama = await st.textTurn({ user: 'Hm.', reply: 'Hm.', data: { api_type: 'llamacpp' } });
    assert.deepEqual(llama.banned_strings, ['somehow', 'Shivers down'], 'llama.cpp ignores phrase bans, so none are added');
    c.textCompletionSettings.type = 'tabby';
    const tabby = await st.textTurn({ user: 'Hm?', reply: 'Hm!', data: { api_type: 'tabby' } });
    assert.ok(tabby.banned_strings.includes('voice barely above a whisper'), 'TabbyAPI takes them');
    TC();
});

await test('a swipe bans the opening and the repeats together, once each', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]], ['Well?', 'Mara looks up from the ledger and sighs.']]);
    const sent = await st.textTurn({ type: 'swipe', reply: 'She sighs.' });
    assert.deepEqual(sent.banned_strings, ['somehow', 'Shivers down', 'Mara looks up from', 'voice barely above a whisper']);
    assert.ok(sent.temperature > 0.9, 'the samplers loosen');
    assert.equal(golshi.line().text, 'Swipe 2 was steered somewhere new.');
});

const idOf = (text) => DIRECTIONS.find(d => d.text === text)?.id;

await test('item 7: in a one-on-one scene with short tries, a swipe never asks for another person or a shorter reply', async () => {
    CC();
    const short = 'She nods.';
    await st.newChat([['a', 'x '.repeat(80)], ['b', 'y '.repeat(80)], ['c', 'z '.repeat(80)], ['Well?', short]]);
    const given = [];
    const swipe = async (reply) => { await st.chatTurn({ type: 'swipe', reply }); given.push(idOf(golshi.lastSwipe().direction)); };
    for (let i = 0; i < 10; i++) await swipe(short);
    assert.ok(!given.includes('other_person') && !given.includes('shorter'), given.join(', '));
    for (let i = 1; i < given.length; i++) assert.notEqual(given[i], given[i - 1]);

    c.groupId = 'g1';
    c.groups = [{ id: 'g1', members: ['mara.png', 'priya.png', 'denny.png'] }];
    c.characters.push({ name: 'Priya', avatar: 'priya.png' }, { name: 'Denny', avatar: 'denny.png' });
    await st.newChat([['a', 'x'], ['b', 'y'], ['c', 'z'], ['Well?', 'Priya and Denny argue while Mara pours. '.repeat(20)]]);
    await st.emit('GROUP_WRAPPER_STARTED', {});
    given.length = 0;
    for (let i = 0; i < 12; i++) await swipe('Priya and Denny argue while Mara pours. '.repeat(20));
    await st.emit('GROUP_WRAPPER_FINISHED', {});
    const group = [...given];
    assert.ok(group.includes('other_person'), 'three people besides the player: another may go first');
    assert.ok(group.includes('shorter'), 'tries far longer than the chat\'s replies: shorter is offered');
    c.groupId = null;
    c.groups = [];
    c.characters = c.characters.slice(0, 1);
});

// ---------- 0.5 review ----------

await test('requests/F2: with streaming on, the reply is matched to its turn and the backend\'s counters are read', async () => {
    CC();
    await st.newChat(PAIRS);
    await st.streamedChatTurn({ user: 'Tea?', reply: 'Yes.' });
    await st.streamedChatTurn({ user: 'More tea?', reply: 'Of course.' });
    await sleep(5);
    assert.ok(suzuka.lastTurn()?.perf, 'the counters were read after the turn ended');
    assert.match(suzuka.line().text, /\(0\.5 s\)$/);
    // a message a command adds later is not a reply of this turn's
    await st.chatTurn({ user: 'And now?', reply: 'Now.' });
    const t = suzuka.lastTurn();
    t.perf = null;
    const from = st.requests.length;
    await st.emit('MESSAGE_RECEIVED', c.chat.length - 1, 'command');
    await sleep(5);
    assert.equal(t.perf, null);
    assert.deepEqual(st.since(from, /\/api\/extra\/perf/), []);
});

await test('requests/F3: a quiet generation inside the player\'s turn (a Quick Reply\'s /gen) does not end the turn', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]]]);
    await st.settle(200);
    const seen = [];
    const stop = turn.onChange((e) => { if (e !== 'others') seen.push(e); });
    let during = null;
    const quiet = async () => {
        const q = await st.quietText({ prompt: 'Describe the weather in one word.' });
        during = { inTurn: turn.inTurn(), type: turn.type(), busy: queue.busy, quietKept: backend.lastPrompt().includes('weather in one word') };
        return q;
    };
    const sent = await st.textTurn({ user: 'Is it late?', reply: 'It is.', inside: quiet, beforeEnd: () => assert.ok(turn.inTurn() && turn.sent()) });
    stop();
    assert.deepEqual(during, { inTurn: true, type: 'normal', busy: true, quietKept: false });
    assert.ok(backend.lastPrompt().includes('Is it late?'), 'the player\'s request is the one kept');
    assert.ok(sent.banned_strings.includes('voice barely above a whisper'), 'and it got its phrase bans');
    assert.deepEqual(seen, ['started', 'turn', 'started', 'quiet-ended', 'sent', 'ended'], 'the quiet one\'s end is not the turn\'s');
    assert.ok(!turn.inTurn(), 'the turn ends with the player\'s reply');
    // a swipe keeps its note and its sampler changes through one
    const swiped = await st.textTurn({ type: 'swipe', reply: 'It is very late.', inside: quiet });
    assert.ok(swiped.temperature > 0.9, 'the swipe was still steered');
});

// requests/F3 (a): a quiet generation started inside the turn and not waited for. Its request leaves while the player's
// is out, and SillyTavern announces one end for both (the stop button hides once).
await test('requests/F3: a quiet generation whose request leaves after the player\'s does not take the player\'s place', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]]]);
    await st.settle(200);
    const ask = 'Describe the weather in one word, {{char}}.';
    let quietSent = null;
    let armed = true;
    st.route(/\/api\/backends\/text-completions\/generate/, async (e) => {
        if (armed && e.by === 'st') {
            armed = false;
            quietSent = textData(`${c.chat.map(m => m.mes).join('\n')}\n<|im_start|>user\n${c.substituteParams(ask)}<|im_end|>\n`, { n: 1 });
            await st.emit('GENERATE_AFTER_DATA', quietSent, false);
        }
        return { choices: [{ text: 'OK' }] };
    });
    const seen = [];
    const stop = turn.onChange((e) => { if (e !== 'others') seen.push(e); });
    const start = async () => {
        await st.emit('GENERATION_STARTED', 'quiet', { quiet_prompt: ask }, false);
        await st.emit('GENERATION_AFTER_COMMANDS', 'quiet', { quiet_prompt: ask }, false);
    };
    const sent = await st.textTurn({ user: 'Is it late?', reply: 'It is.', inside: start });
    stop();
    assert.ok(quietSent, 'the quiet request left during the player\'s');
    assert.deepEqual(seen, ['started', 'turn', 'started', 'sent', 'ended'], 'one end, and it is the turn\'s');
    assert.ok(!turn.inTurn());
    assert.ok(sent.banned_strings.includes('voice barely above a whisper'), 'the player\'s request got its phrase bans');
    assert.ok(!quietSent.banned_strings.includes('voice barely above a whisper'), 'the quiet one did not');
    assert.ok(backend.lastPrompt().includes('Is it late?') && !backend.lastPrompt().includes('weather'), 'and the player\'s is the one kept');
});

// requests/F3 (b): a quiet generation that started inside the turn and failed before it sent anything; nothing says it ended
await test('requests/F3: a quiet generation that never sends does not hold the turn open or take its request', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]]]);
    await st.settle(200);
    const ask = 'Write a caption for a picture of the last scene.';
    const failed = async () => { await st.emit('GENERATION_STARTED', 'quiet', { quiet_prompt: ask }, false); };
    const seen = [];
    const stop = turn.onChange((e) => { if (e !== 'others') seen.push(e); });
    const sent = await st.textTurn({ user: 'Is it late?', reply: 'It is.', inside: failed, beforeEnd: () => assert.ok(turn.inTurn() && turn.sent() && turn.type() === 'normal') });
    stop();
    assert.deepEqual(seen, ['started', 'turn', 'started', 'sent', 'ended']);
    assert.ok(!turn.inTurn(), 'the player\'s reply ends the turn');
    assert.ok(sent.banned_strings.includes('voice barely above a whisper'));
    assert.ok(backend.lastPrompt().includes('Is it late?'));
    await st.settle(200);
    assert.ok(!queue.busy, 'nothing waits on the quiet one');
});

await test('requests/F4: a phrase the player is sending is never kept out of the reply to it', async () => {
    TC();
    const replies = ['Mara sighs and points past the old lighthouse on the cliff, its lamp long dead.', 'Rain lashes the harbor; beyond it the old lighthouse on the cliff stands dark.', 'Wind howls around the old lighthouse on the cliff as Mara pulls her coat tight.'];
    await st.newChat([['a', replies[0]], ['b', replies[1]], ['c', replies[2]]]);
    const sent = await st.textTurn({ user: 'Let\'s go to the old lighthouse on the cliff.', reply: 'We go.' });
    assert.ok(!sent.banned_strings.some(b => /lighthouse/i.test(b)), sent.banned_strings.join(' | '));
    await st.newChat([['a', replies[0]], ['b', replies[1]], ['c', replies[2]]]);
    const other = await st.textTurn({ user: 'Let\'s stay inside.', reply: 'We stay.' });
    assert.ok(other.banned_strings.includes('old lighthouse on the cliff'), 'a phrase the player is not using still is');
});

await test('requests/F5: after a switch to another backend, nothing is built on the request that went to the old one', async () => {
    CC();
    const cc = c.chatCompletionSettings, model = c.getChatCompletionModel;
    cc.chat_completion_source = 'openrouter';
    c.getChatCompletionModel = () => 'anthropic/claude-sonnet';
    await st.newChat(PAIRS);
    await st.chatTurn({ user: 'Hi.', reply: 'Hello.' });
    assert.ok(backend.hasRequest());
    // to a local model, sending nothing yet: Catch up or a sheet rebuild would have gone to OpenRouter
    cc.chat_completion_source = 'custom';
    c.getChatCompletionModel = model;
    assert.ok(!backend.hasRequest(), 'the kept request went to OpenRouter');
    const from = st.requests.length;
    await assert.rejects(backend.ask({ instruction: 'Notes?', reply: 'Hello.' }), /no request/);
    assert.deepEqual(tackRequests(from), []);
    await st.chatTurn({ user: 'Hi again.', reply: 'Hello again.' });
    assert.ok(backend.hasRequest(), 'the next turn keeps the new one');
    cc.reverse_proxy = 'https://proxy.example';
    assert.ok(!backend.hasRequest(), 'a new proxy address, which SillyTavern sends no event for');
    delete cc.reverse_proxy;

    // Text Completion: a hosted service to KoboldCpp, and a new model on the same service
    TC();
    const server = c.getTextGenServer;
    c.textCompletionSettings.type = 'featherless';
    c.textCompletionSettings.featherless_model = 'org/model-a';
    c.getTextGenServer = () => 'https://api.featherless.ai/v1';
    await st.textTurn({ user: 'Hm?', reply: 'Hm.' });
    assert.ok(backend.hasRequest());
    c.textCompletionSettings.featherless_model = 'org/model-b';
    assert.ok(!backend.hasRequest(), 'another model on the same service');
    c.textCompletionSettings.featherless_model = 'org/model-a';
    assert.ok(backend.hasRequest());
    TC();
    c.getTextGenServer = server;
    assert.ok(!backend.hasRequest(), 'KoboldCpp now');
    // the events SillyTavern sends on a switch forget it outright
    await st.textTurn({ user: 'Hm!', reply: 'Hm.' });
    assert.ok(backend.hasRequest());
    await st.emit('CONNECTION_PROFILE_LOADED', 'Local');
    assert.ok(!backend.hasRequest());
    delete c.textCompletionSettings.featherless_model;
});

await test('requests/F6: another extension\'s generateRaw inside the player\'s turn is not compared as the player\'s prompt', async () => {
    CC();
    await st.newChat(PAIRS);
    await st.chatTurn({ user: 'Hi.', reply: 'Hello.' });
    await st.chatTurn({ user: 'Tea?', reply: 'Yes.', inside: () => st.rawChat({ by: 'summarizer' }) });
    const f = suzuka.lastTurn()?.finding;
    assert.equal(f?.cause, 'side_request', JSON.stringify(f));
});

await test('safety: a page on another network never asks a home-network backend for its counters', async () => {
    TC();
    const server = c.getTextGenServer;
    try {
        c.getTextGenServer = () => 'http://10.0.0.20:5001';
        await st.newChat(PAIRS);
        globalThis.location = { hostname: '100.101.102.103', protocol: 'http:' };       // a phone on a mesh VPN
        let from = st.requests.length;
        await st.textTurn({ user: 'Hi.', reply: 'Hello.' });
        assert.equal(await backend.replyPerf(), null);
        assert.deepEqual(st.since(from, /\/api\/extra\/perf/), []);
        c.getTextGenServer = () => 'http://0.0.0.0:5001';
        from = st.requests.length;
        await st.textTurn({ user: 'Hi?', reply: 'Hello?' });
        assert.deepEqual(st.since(from, /\/api\/extra\/perf/), [], 'nor this machine\'s own address, which is the phone there');
        c.getTextGenServer = () => 'http://10.0.0.20:5001';
        globalThis.location = { hostname: '10.0.0.10', protocol: 'http:' };          // the same home network
        from = st.requests.length;
        await st.textTurn({ user: 'Hi!', reply: 'Hello!' });
        assert.equal(st.since(from, /\/api\/extra\/perf/).length, 1);
        globalThis.location = { hostname: '127.0.0.1', protocol: 'http:' };             // SillyTavern's own machine
        from = st.requests.length;
        await st.textTurn({ user: 'Hey.', reply: 'Hey.' });
        assert.equal(st.since(from, /\/api\/extra\/perf/).length, 1);
    } finally {
        delete globalThis.location;
        c.getTextGenServer = server;
    }
});

await test('text/F1: another model or connection starts Speed over', async () => {
    CC();
    await st.newChat(PAIRS);
    await st.chatTurn({ user: 'Hi.', reply: 'Hello.' });
    await st.chatTurn({ user: 'Tea?', reply: 'Yes.' });
    assert.ok(suzuka.lastTurn());
    await st.emit('ONLINE_STATUS_CHANGED', 'another-model');
    assert.equal(suzuka.lastTurn(), null);
    assert.equal(suzuka.line().text, 'Starts after the next reply.');
    await st.chatTurn({ user: 'And now?', reply: 'Now.' });
    assert.equal(suzuka.lastTurn(), null, 'the first prompt on the new model is compared with nothing');
    await st.chatTurn({ user: 'And then?', reply: 'Then.' });
    assert.equal(suzuka.lastTurn()?.finding.cause, 'tail');
});

await test('text/F2: Speed offers "Turn it off for chats" only while Vector Storage runs', async () => {
    const t = suzuka.lastTurn();
    const finding = t.finding;
    t.finding = { ok: false, cause: 'reorder', text: 'Text in the middle of the chat, 6 messages back, was moved or inserted.', tip: 'Vector Storage pulls old messages back out of order.', fix: 'vectors_off', rereadChars: 100, rereadTokens: 30, totalTokens: 300 };
    try {
        c.extensionSettings.vectors = { enabled_chats: true };
        assert.ok(suzuka.details().includes('data-fix="vectors_off"'));
        // switched off as an extension: it keeps its settings but never loads (extensions.js), so the button would do nothing
        c.extensionSettings.disabledExtensions = ['vectors'];
        assert.ok(!suzuka.details().includes('data-fix="vectors_off"'), suzuka.details());
        c.extensionSettings.disabledExtensions = [];
        c.extensionSettings.vectors.enabled_chats = false;
        assert.ok(!suzuka.details().includes('data-fix="vectors_off"'));
    } finally {
        t.finding = finding;
        delete c.extensionSettings.vectors;
        delete c.extensionSettings.disabledExtensions;
    }
});

await test('text/F9: Speed names a dropped chapter, not a cut, when that is what changed the notes', async () => {
    CC();
    await st.newChat([...PAIRS, ['I wait.', 'She waits too.'], ['Well?', 'Well.']]);
    c.chatMetadata.tack_memory = { v: 1, cut: 4, chapters: [{ id: 1, from: 0, to: 4, end: c.chat[3].send_date, title: 'The Shop', when: '', facts: [{ who: ['Mara'], text: 'Mara let Sam in after closing.' }], state: [] }] };
    mcqueen.takeCutFlag();
    const notes = (text) => () => [{ role: 'system', content: 'You are Mara.' }, { role: 'user', content: text }, ...c.chat.slice(4).map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes }))];
    await st.chatTurn({ user: 'Hi.', reply: 'Hello.', messages: notes('[The story so far: Mara let Sam in after closing.]') });
    c.chat.splice(3, 1);                                   // the chapter's last message
    await st.emit('MESSAGE_DELETED', 3);
    assert.equal(mcqueen.memory().chapters.length, 0);
    await st.chatTurn({ user: 'Tea?', reply: 'Yes.', messages: () => [{ role: 'system', content: 'You are Mara.' }, ...c.chat.map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes }))] });
    const f = suzuka.lastTurn()?.finding;
    assert.equal(f?.cause, 'memory_cut', JSON.stringify(f));
    assert.match(f.text, /^Memory dropped a chapter whose last message is gone, with any after it, so /);
});

await test('text/F7: a full context while Memory waits for Catch up points at Catch up', async () => {
    CC();
    const cc = c.chatCompletionSettings;
    const keep = { ctx: cc.openai_max_context, tokens: cc.openai_max_tokens };
    cc.openai_max_context = 4000;
    cc.openai_max_tokens = 200;
    try {
        const long = (i) => `${'The rain keeps on and the tea goes cold while the harbor bells ring out over the water. '.repeat(9)}(${i})`;
        const pairs = Array.from({ length: 12 }, (_, i) => [long(`said ${i}`), long(`reply ${i}`)]);
        await st.newChat(pairs);
        const sentFrom = (k) => () => [{ role: 'system', content: 'You are Mara.' }, ...c.chat.slice(k).map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes }))];
        await st.chatTurn({ user: long('a'), reply: long('b'), messages: sentFrom(0) });
        assert.equal(mcqueen.roomStateNow(), 'behind', mcqueen.line().text);
        await st.chatTurn({ user: long('c'), reply: long('d'), messages: sentFrom(2) });      // the oldest exchange dropped off
        const f = suzuka.lastTurn()?.finding;
        assert.equal(f?.cause, 'context_full', JSON.stringify(f));
        assert.match(f.tip, /^Press Catch up under Memory/);
    } finally { cc.openai_max_context = keep.ctx; cc.openai_max_tokens = keep.tokens; }
});

await test('a quiet generation whose prompt has a scoped {{if}} is counted, not matched by text, so the player keeps their request', async () => {
    TC();
    await st.newChat([['I wait.', STOCK[0]], ['I wait more.', STOCK[1]], ['Still waiting.', STOCK[2]]]);
    await st.settle(200);
    const raw = '{{if description}}Describe the whole room in a single line.{{/if}}Answer in one word.';
    const substituted = 'Answer in one word.';
    const seen = [];
    const stop = turn.onChange((e) => { if (e !== 'others') seen.push(e); });
    let quietData = null;
    const quiet = async () => {
        await st.emit('GENERATION_STARTED', 'quiet', { quiet_prompt: raw }, false);
        await st.emit('GENERATION_AFTER_COMMANDS', 'quiet', { quiet_prompt: raw }, false);
        quietData = textData(`${c.chat.map(m => m.mes).join('\n')}\n${substituted}\n`, { n: 1 });
        await st.emit('GENERATE_AFTER_DATA', quietData, false);
        await fetch('/api/backends/text-completions/generate', { method: 'POST', headers: { 'x-by': 'qr' }, body: JSON.stringify(quietData) });
        await st.emit('GENERATION_ENDED', c.chat.length);
    };
    const sent = await st.textTurn({ user: 'Is it late?', reply: 'It is.', inside: quiet });
    stop();
    assert.deepEqual(seen, ['started', 'turn', 'started', 'quiet-ended', 'sent', 'ended']);
    assert.ok(sent.banned_strings.includes('voice barely above a whisper'), 'the player\'s request gets the bans');
    assert.ok(!(quietData.banned_strings || []).includes('voice barely above a whisper'), 'the quiet one gets none');
    assert.ok(backend.lastPrompt().includes('Is it late?') && !backend.lastPrompt().includes('Answer in one word'), 'the player\'s request is the one kept');
});

await st.settle(300);
console.log(`\n${n} tests passed`);
process.exit(0);
