// Tack: better roleplay on any model, local or cloud, with one switch. Four parts work in the background:
//   Speed   (Suzuka)  says how much of each prompt was new to the model and what caused the rest; checks the setup
//   Scene   (Symboli) keeps a hidden sheet of what is true in the scene
//   Memory  (McQueen) cuts long chats in blocks and keeps them as chapters of facts
//   Swipes  (Golshi)  makes a swipe come out different from the tries before it, and keeps worn-out phrases out
//   Colors            gives each speaker's lines their own color, on the page only
//   Story             the Outrider presets' switches (reply length, view, thoughts, narration) as chips, on Chat
//                     Completion too when the preset carries them
//
// What SillyTavern is generating right now (the player's turn, a quiet generation for another extension, a dry run)
// is tracked in one place, lib/turn.js. Only the player's own turns change a request or are kept to build on.
import { ctx, esc, save, panelState, masterOn, setMaster, active, supported, isTextCompletion, isChatCompletion, carryOverSettings, carryOverNotice, cloudNote } from './lib/util.js';
import { turn, startTurn } from './lib/turn.js';
import { queue, startQueue } from './lib/queue.js';
import { keepRequest, keepChatRequest, forgetRequest, measure } from './lib/backend.js';
import * as suzuka from './pieces/suzuka.js';
import * as symboli from './pieces/symboli.js';
import * as mcqueen from './pieces/mcqueen.js';
import * as golshi from './pieces/golshi.js';
import * as colors from './pieces/colors.js';
import * as options from './pieces/options.js';
import * as cozzene from './pieces/cozzene.js';

const PIECES = [options, symboli, mcqueen, golshi, colors, suzuka];
const VERSION = '0.5.1';

// One hook for everything that changes what is sent. Memory goes first, so the scene markers go into what is left.
globalThis.tackIntercept = async function (chat) {
    for (const piece of [mcqueen, symboli]) {
        try { piece.intercept(chat); } catch (e) { console.warn(`[Tack] ${piece.role} skipped a turn`, e); }
    }
};

const step = (what, fn) => { try { fn(); } catch (e) { console.warn(`[Tack] ${what} failed`, e); } };

/**
 * Is this request the player's own? Only while a turn of theirs runs, and not a quiet one (another extension's, or
 * /gen) or an impersonation (that writes the player's line, not a reply to build on).
 */
const playersTurn = (type) => turn.inTurn() && type !== 'quiet' && type !== 'impersonate';

/** After a Continue, the reply as it stood before: the request ends on it. */
function partialReply(type) {
    if (type !== 'continue') return null;
    const m = ctx().chat.at(-1);
    return m && !m.is_user ? String(m.mes ?? '') : null;
}

// The request is about to leave. The reply start and the swipe changes go first; then a copy is kept for the parts
// that ask the model something between turns; then Memory measures it.
function onTextRequest(data, dryRun) {
    if (dryRun || !data || !active() || !isTextCompletion()) return;
    // the reply start goes on every request SillyTavern builds, other extensions' quiet ones too, or a model that
    // thinks first writes its thinking into their answers
    step('the reply start', () => suzuka.onRequest(data, false));
    const type = turn.type();
    // the turn's own request only: a quiet generation started inside the turn can send its request after it
    if (!playersTurn(type) || !turn.isTurnRequest(data)) return;
    step('the swipe changes', () => golshi.onRequest(data, false));
    step('keeping the request', () => keepRequest(data, { type, partial: partialReply(type) }));
    step('measuring the request', () => mcqueen.onRequest(data, false));
}

// Chat Completion. Other extensions' requests come through here too (generateRaw, and quiet generations): SillyTavern
// marks them 'quiet' in the request itself.
function onChatRequest(data) {
    if (!data || !active() || !isChatCompletion()) return;
    const type = data.type || turn.type();
    if (!playersTurn(type)) return;
    step('the swipe changes', () => golshi.onRequest(data, false));
    step('keeping the request', () => keepChatRequest(data, { type, partial: partialReply(type) }));
    step('measuring the request', () => mcqueen.onRequest(data, false));
}

// ---------- the panel ----------

const ROWS = [
    ...PIECES.map(p => ({ id: p.id, icon: p.icon, role: p.role, uma: p.name, help: p.help, line: p.line, details: p.details || (() => ''), hasDetails: p.hasDetails, bind: p.bind || (() => {}) })),
    {
        id: 'setup', icon: 'fa-screwdriver-wrench', role: 'Setup', uma: '', line: suzuka.setupLine, details: suzuka.setupDetails, hasDetails: () => true, bind: suzuka.bind,
        help: ['Checks your settings for common mistakes that quietly make replies worse, and fixes them in one click.', '"Set up" picks Outrider\'s presets and SillyTavern\'s templates for the model you loaded, and remembers them for that model. Undo puts back the settings it changed, except changes to your sampler preset you never saved. Presets it added stay in your lists.'],
    },
];

function rowHtml(r) {
    return `
    <div class="tack-part" data-part="${r.id}">
      <div class="tack-part-head">
        <i class="tack-part-icon fa-solid ${r.icon}"></i>
        <b class="tack-part-name">${esc(r.role)}</b>${r.uma ? `<span class="tack-uma">${esc(r.uma)}</span>` : ''}
        <i class="tack-help fa-solid fa-circle-question" data-act="help" title="Explain"></i>
        <i class="tack-chevron fa-solid fa-chevron-down" data-act="open" title="Show more"></i>
      </div>
      <div class="tack-helptext">${[].concat(r.help).map(p => `<p>${esc(p)}</p>`).join('')}</div>
      <div class="tack-status"><span class="tack-dot"></span><span class="tack-status-text"></span></div>
      <div class="tack-details"></div>
    </div>`;
}

function renderRow(r) {
    const el = document.querySelector(`#tack .tack-part[data-part="${r.id}"]`);
    if (!el) return;
    const on = active();
    let st;
    try { st = on ? r.line() : { text: '', tone: 'quiet' }; } catch (e) { st = { text: 'Could not read its state.', tone: 'bad' }; console.warn('[Tack]', e); }
    const text = el.querySelector('.tack-status-text');
    text.innerHTML = esc(st.text) + (st.action ? ` <span class="menu_button tack-button is-small" data-act="${esc(st.action.act)}">${esc(st.action.label)}</span>` : '');
    el.querySelector('.tack-status').dataset.tone = st.tone;
    const open = !!panelState()[r.id];
    const details = el.querySelector('.tack-details');
    // Details are built only for an open row: a closed one asks the piece whether it has any, which is cheap
    let more = false;
    if (on && open && details.contains(document.activeElement)) more = true;          // don't redraw under the player's cursor
    else if (on && open) {
        let inner = '';
        try { inner = r.details() || ''; } catch (e) { console.warn('[Tack]', e); }
        details.innerHTML = inner;
        more = !!inner;
    } else if (on) {
        try { more = r.hasDetails ? !!r.hasDetails() : true; } catch { more = true; }
    }
    el.classList.toggle('has-more', more);
    el.classList.toggle('is-open', open && more);
    cozzene.render();
}

function renderAll() {
    const $root = $('#tack');
    if (!$root.length) return;
    const on = masterOn();
    $root.toggleClass('is-off', !on);
    // no standing explanation: a notice only when something is unusual (what each part does is behind its (?))
    let note = '';
    if (on && !supported()) note = 'Tack needs a Text Completion or Chat Completion connection.';
    else if (on) note = cloudNote();
    $root.find('.tack-intro').text(note);
    $root.find('.tack-parts').toggle(active());
    ROWS.forEach(renderRow);
    cozzene.render();
}

function buildPanel() {
    if (document.getElementById('tack')) return;
    $('#extensions_settings2').append(`
    <div id="tack">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b class="tack-title"><i class="fa-solid fa-horse-head tack-mark"></i> Tack</b>
          <label class="tack-switch tack-master" title="Turn Tack on or off"><input type="checkbox" id="tack_master"><span></span></label>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="tack-hello"><img class="tack-cozzene" alt=""><div class="tack-bubble" aria-live="polite"><span class="tack-says"></span></div></div>
          <div class="tack-intro"></div>
          <div class="tack-parts">${ROWS.map(rowHtml).join('')}</div>
          <div class="tack-foot"><span class="tack-link" data-act="cozzene">Hide Cozzene</span><span class="tack-version">Tack ${VERSION}</span></div>
        </div>
      </div>
    </div>`);
    const $root = $('#tack');
    // the switch sits in the drawer's header: using it must not open or close the drawer
    $root.find('#tack_master').prop('checked', masterOn());
    $root.find('.tack-master').on('click', (e) => e.stopPropagation());
    $root.find('#tack_master').on('input', function () { switchTo(this.checked); });
    // Cozzene, the mascot: a picture that fails to load just stays hidden
    $root.find('.tack-cozzene').on('error', function () { this.classList.add('is-missing'); cozzene.render(); });
    $root.find('[data-act="cozzene"]').on('click', () => cozzene.toggle());
    for (const r of ROWS) {
        const $part = $root.find(`.tack-part[data-part="${r.id}"]`);
        const toggleOpen = () => { const s = panelState(); s[r.id] = !s[r.id]; save(); renderRow(r); };
        $part.on('click', '[data-act="open"], .tack-part-name', toggleOpen);
        // the (?) shows what the part does, and the explanations in its open section
        $part.on('click', '[data-act="help"]', () => { $part.find('.tack-helptext').toggleClass('is-open'); $part.toggleClass('is-explained'); });
        r.bind($part);
    }
}

/** The one switch. Off: nothing waits, nothing is kept, and no piece adds or asks anything. */
function switchTo(on) {
    setMaster(on);
    save();
    for (const piece of PIECES) { try { piece.onSwitch?.(); } catch (e) { console.warn(`[Tack] ${piece.role} did not switch cleanly`, e); } }
    if (!on) { queue.dropAll('off'); forgetRequest(); }
    renderAll();
}

jQuery(() => {
    const c = ctx();
    const ev = c.eventTypes;
    // Outrider's settings (0.3's, under the key 0.2 used too) carry over before anything reads the switch. Outrider 0.2's
    // parts had switches of their own, still saved there; Tack has one, so a player who had a part off is told once that
    // it runs whenever Tack is on.
    const wereOff = carryOverSettings();
    if (wereOff.length) toastr.info(carryOverNotice(wereOff), 'Tack', { timeOut: 20000, extendedTimeOut: 10000 });
    // the generation tracker listens first, so every listener after it sees this generation's state
    startTurn();
    startQueue();
    buildPanel();
    cozzene.start();
    c.eventSource.on(ev.GENERATE_AFTER_DATA, onTextRequest);
    c.eventSource.on(ev.CHAT_COMPLETION_SETTINGS_READY, onChatRequest);
    c.eventSource.on(ev.CHAT_CHANGED, forgetRequest);
    // another connection: nothing is built on a request that went somewhere else (lib/backend.js hasRequest checks too,
    // for changes SillyTavern sends no event for, like a new proxy address)
    for (const n of ['MAIN_API_CHANGED', 'CHATCOMPLETION_SOURCE_CHANGED', 'CONNECTION_PROFILE_LOADED', 'ONLINE_STATUS_CHANGED']) if (ev[n]) c.eventSource.on(ev[n], forgetRequest);
    // registered before the pieces, so the token rate is read before any of them sends the backend something else
    c.eventSource.on(ev.MESSAGE_RECEIVED, () => { if (active()) measure(); });
    for (const piece of PIECES) {
        const row = ROWS.find(r => r.id === piece.id);
        try { piece.start(() => { renderRow(row); if (piece === suzuka) renderRow(ROWS.at(-1)); if (piece === symboli) step('coloring new people', () => colors.onCast()); }); } catch (e) { console.error(`[Tack] ${piece.role} did not start`, e); }
    }
    for (const n of ['MAIN_API_CHANGED', 'ONLINE_STATUS_CHANGED', 'CHAT_CHANGED']) if (ev[n]) c.eventSource.on(ev[n], () => setTimeout(renderAll, 150));
    renderAll();
    window.Tack = { suzuka, symboli, mcqueen, golshi, colors, options, cozzene, queue, turn, version: VERSION };
});
