// A stand-in for KoboldCpp, for checking Tack without loading a model.
// It speaks the parts of the API SillyTavern and the suite use, keeps the last prompt like a real cache would,
// and reports how much of each new prompt it "had to reread" (first difference to the end).
//
//   node tools/mock-kobold.cjs [port] [context]
//
// GET /mock/log returns every prompt it was sent, newest last. POST /mock/reply {"text": "..."} sets the next replies.
//
// /props answers the way KoboldCpp does for SillyTavern's /api/backends/text-completions/props: the model's chat
// template and the context it runs. The template is a real one from tests/fixtures/templates (Gemma 4 31B unless
// MOCK_TEMPLATE names another file there, or a path). POST /mock/template {"file": "..."} or {"text": "..."} swaps it.
// /api/extra/tokencount also takes {"messages": [...]} and lays them out in Gemma 4's format with the generation prompt.
// Which field the real KoboldCpp returns the laid-out text in is not checked (tc-ux-design section 10, item 2); the
// mock calls it "prompt".
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2]) || 5097;
const CONTEXT = Number(process.argv[3]) || 16384;
const MODEL = process.env.MOCK_MODEL || 'koboldcpp/gemma-4-31B-it-Q6_K';
const CHARS_PER_TOKEN = 3.6;
const SPEED = 3150;                    // pretend tokens per second, the 5090's measured rate
const TEMPLATES = path.join(__dirname, '..', 'tests', 'fixtures', 'templates');

function readTemplate(name) {
    const file = fs.existsSync(String(name)) ? String(name) : path.join(TEMPLATES, String(name));
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}
let template = readTemplate(process.env.MOCK_TEMPLATE || 'google-gemma-4-31B-it.jinja');

// Gemma 4's layout (its chat template, without tools or thinking): what a backend renders for a list of messages
function gemma4(messages) {
    const role = (r) => (r === 'assistant' ? 'model' : r === 'developer' ? 'system' : r);
    const text = (c) => (typeof c === 'string' ? c : (c || []).map(p => p.text || '').join(''));
    const turns = (messages || []).map(m => `<|turn>${role(m.role)}\n${text(m.content).trim()}<turn|>\n`).join('');
    return `<bos>${turns}<|turn>model\n<|channel>thought\n<channel|>`;
}

let lastPrompt = '';
let perf = { last_process: 0, last_eval: 0, last_token_count: 0, last_input_count: 0, last_process_time: 0, last_eval_time: 0, last_process_speed: 0, last_eval_speed: 0, total_gens: 0, queue: 0, idle: 1 };
const log = [];
let replies = [];
let notes = [];                        // answers for requests that ask for chapter notes
let sheets = [];                       // answers for requests that ask for scene sheet changes
let counter = 0;
let sheetDelay = 0;                    // ms to wait before answering a sheet request, to test the player sending first

const tokens = (s) => Math.round(String(s || '').length / CHARS_PER_TOKEN);
function commonPrefix(a, b) { const n = Math.min(a.length, b.length); let i = 0; while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++; return i; }

function take(body) {
    const prompt = String(body.prompt || '');
    const at = commonPrefix(lastPrompt, prompt);
    const reread = tokens(prompt.slice(at));
    const end = prompt.slice(-6000);
    const kind = /keeping the scene sheet/.test(end) ? 'sheet' : /writing notes on an earlier part/.test(end) ? 'notes' : 'chat';
    const text = kind === 'sheet' ? (sheets.length ? sheets.shift() : 'none')
        : kind === 'notes' ? (notes.length ? notes.shift() : ['title = A quiet stretch', 'fact = Seraphina | Seraphina tended the fire.', 'fact = Seraphina | Seraphina answered a question about the road.', 'fact = Seraphina | Seraphina counted the turns aloud.', ''].join(String.fromCharCode(10)))
        : replies.length ? replies.shift() : `*She looks up from the counter.* "That makes ${++counter}. Keep going."`;
    const seconds = reread / SPEED;
    perf = { ...perf, last_process: seconds, last_process_time: seconds, last_process_speed: SPEED, last_eval: 1.5, last_eval_time: 1.5, last_eval_speed: tokens(text) / 1.5, last_token_count: tokens(text), last_input_count: tokens(prompt), total_gens: perf.total_gens + 1 };
    log.push({ at, reread, total: tokens(prompt), kind, grammar: body.grammar || body.grammar_string || null, answer: text, banned: body.banned_tokens || body.banned_strings || null, max: body.max_tokens ?? body.max_length, temp: body.temperature, xtc: body.xtc_probability, prompt });
    lastPrompt = prompt + text;        // a real cache also holds what it just wrote
    return text;
}

function read(req) {
    return new Promise((resolve) => { let s = ''; req.on('data', c => s += c); req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
}

async function handler(req, res) {
    const url = req.url.split('?')[0].replace(/\/+$/, '');
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
    const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const body = req.method === 'POST' ? await read(req) : {};

    if (url === '/v1/models' || url === '/api/v1/models') return json({ object: 'list', data: [{ id: MODEL, object: 'model' }] });
    if (url === '/api/v1/model') return json({ result: MODEL });
    if (url === '/api/extra/version') return json({ result: 'KoboldCpp', version: '1.124.2' });
    if (url === '/api/v1/info/version') return json({ result: '1.2.5' });
    if (url === '/api/extra/true_max_context_length' || url === '/api/v1/config/max_context_length') return json({ value: CONTEXT });
    if (url === '/api/extra/perf') return json(perf);
    if (url === '/api/extra/tokencount') {
        if (Array.isArray(body.messages)) { const prompt = gemma4(body.messages); return json({ value: tokens(prompt), ids: [], prompt }); }
        return json({ value: tokens(body.prompt), ids: [] });
    }
    if (url === '/props') {
        return json({
            chat_template: template, default_generation_settings: { n_ctx: CONTEXT }, n_ctx: CONTEXT,
            model_path: MODEL.replace(/^koboldcpp\//, '') + '.gguf', total_slots: 1, build_info: 'mock',
        });
    }
    if (url === '/mock/template') { template = body.text != null ? String(body.text) : readTemplate(body.file || ''); return json({ chars: template.length }); }
    if (url === '/api/extra/abort') return json({ success: true });
    if (url === '/mock/log') return json(log);
    if (url === '/mock/reply') { replies = replies.concat(body.texts || [body.text]); return json({ queued: replies.length }); }
    if (url === '/mock/delay') { sheetDelay = Number(body.ms) || 0; return json({ sheetDelay }); }
    if (url === '/mock/notes') { notes = notes.concat(body.texts || [body.text]); return json({ queued: notes.length }); }
    if (url === '/mock/sheet') { sheets = sheets.concat(body.texts || [body.text]); return json({ queued: sheets.length }); }
    if (url === '/mock/reset') { log.length = 0; lastPrompt = ''; replies = []; sheets = []; counter = 0; return json({ ok: true }); }

    // Chat Completion, as KoboldCpp serves it: the messages are laid out flat so the cache check works the same way
    if (url === '/v1/chat/completions') {
        const flat = (body.messages || []).map(m => `<${m.role}>\n${typeof m.content === 'string' ? m.content : (m.content || []).map(p => p.text || '').join('')}`).join('\n');
        const text = take({ ...body, prompt: flat + '\n<assistant>\n' });
        log.at(-1).chat = true;
        log.at(-1).messages = body.messages;
        if (!body.stream) return json({ id: 'mock', object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: tokens(flat), completion_tokens: tokens(text) } });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...cors });
        for (const w of text.split(/(?<=\s)/)) { res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })}\n\n`); await new Promise(r => setTimeout(r, 8)); }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
    }

    if (url === '/v1/completions' || url === '/api/v1/generate') {
        const text = take(body);
        if (sheetDelay && log.at(-1).kind === 'sheet') {
            let closed = false; req.on('close', () => { closed = true; }); res.on('close', () => { closed = true; });
            await new Promise(r => setTimeout(r, sheetDelay));
            if (closed || res.destroyed) { log.at(-1).aborted = true; return; }
        }
        if (url === '/api/v1/generate') return json({ results: [{ text }] });
        if (!body.stream) return json({ choices: [{ text, index: 0, finish_reason: 'stop' }] });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...cors });
        const words = text.split(/(?<=\s)/);
        for (const w of words) { res.write(`data: ${JSON.stringify({ choices: [{ text: w, index: 0, finish_reason: null }] })}\n\n`); await new Promise(r => setTimeout(r, 8)); }
        res.write(`data: ${JSON.stringify({ choices: [{ text: '', index: 0, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
    }
    json({ error: 'not found', url }, 404);
}

// Required as a module (Tack's tests call the handler directly, with no server), it only hands out its parts.
module.exports = { handler, gemma4, readTemplate };
if (require.main === module) {
    http.createServer(handler).listen(PORT, '127.0.0.1', () => console.log(`mock KoboldCpp on http://127.0.0.1:${PORT} (context ${CONTEXT}, model ${MODEL})`));
}
