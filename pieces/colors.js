// Colors: each speaker's lines in their own color, on the page only. Nothing is added to the prompt and nothing is asked of
// the model; code reads the words around each quote (core/colors.js). Runs once per finished message, never while a
// reply streams in, so long chats don't lag.
import { splitText, namesFor, attribute, colorFor, PALETTE, learnGenders } from '../core/colors.js';
import { currentSheet } from './symboli.js';
import { active, ctx, esc } from '../lib/util.js';

export const id = 'colors';
export const name = '';
export const role = 'Colors';
export const icon = 'fa-palette';
export const help = [
    "Gives each person's spoken lines their own color, so you can tell who is talking at a glance. Tack works out the speaker from the story itself, so it adds nothing to the prompt.",
    "A line it can't place keeps your theme's usual quote color.",
];

const META = 'tack_colors';
const state = { colored: 0, unsure: 0, people: [] };
let redraw = () => {};

const isOff = () => ctx().extensionSettings?.tack?.colorsOff === true;

function palette() {
    // the theme's text color says whether the chat background is dark or light
    const body = getComputedStyle(document.body).getPropertyValue('--SmartThemeBodyColor').trim();
    const rgb = (body.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
    const light = rgb.length === 3 ? (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5 : false;
    return light ? PALETTE.light : PALETTE.dark;
}

/** The colors this chat has given out ({ name: index }), read only: the chat gets the key when a line is first colored. */
const colorMap = () => ctx().chatMetadata?.[META] || {};

/** The people this chat knows: the scene sheet's cast, the card, a group's members. */
function cast() {
    const c = ctx();
    const sheet = currentSheet();
    const names = [...Object.keys(sheet?.people || {}), ...(sheet?.here || [])];
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    for (const av of group?.members || []) names.push(c.characters?.find(x => x.avatar === av)?.name);
    return [...new Set(names.filter(n => n && n !== c.name1))];
}

// he or she for each person, read from the card and the recent chat ("Ruth ... she"), so a "he" can't go to Ruth.
// Learned again when the chat or its cast changes, and every ten messages.
let learned = { key: '', genders: {} };
function gendersFor(names, people) {
    const c = ctx();
    const chat = c.chat || [];
    const key = `${c.getCurrentChatId?.() || ''}|${people.join(',')}|${Math.floor(chat.length / 10)}`;
    if (learned.key === key) return learned.genders;
    const group = c.groupId ? (c.groups || []).find(g => String(g.id) === String(c.groupId)) : null;
    const cards = group ? (group.members || []).map(av => c.characters?.find(x => x.avatar === av)) : [c.characters?.[c.characterId]];
    const about = cards.filter(Boolean).map(ch => String(ch.description || '').replace(/\{\{char\}\}/gi, ch.name || ''));
    const text = [...about, ...chat.slice(-60).filter(m => !m.is_system && !m.is_user).map(m => m.mes || '')].join('\n');
    learned = { key, genders: learnGenders(text, names) };
    return learned.genders;
}

/**
 * The paragraphs of a shown message, as lists of { quote, text, el }: one per line, the way core/colors.js splitText reads
 * the raw text (SillyTavern shows a single line break as <br>). Lines with no quote stay: they say who acts and who was
 * named last. A line the preset already colored (<font color>"..."</font>) counts as a quote. Folded blocks (<details>,
 * like a preset's plan) are not the story and are left out.
 */
function paragraphsOf(root) {
    const blocks = root.querySelectorAll('p, li, blockquote, h1, h2, h3, h4, td');
    const list = blocks.length ? [...blocks].filter(b => !b.querySelector('p, li') && !b.closest('details')) : [root];
    const out = [];
    let segs = [];
    const end = () => { if (segs.some(s => s.quote || s.text.trim())) out.push(segs); segs = []; };
    const text = (t) => { if (segs.length && !segs.at(-1).quote) segs.at(-1).text += t; else segs.push({ quote: false, text: t }); };
    const walk = (node) => {
        for (const n of node.childNodes) {
            if (n.nodeType === 3) n.nodeValue.split('\n').forEach((t, i) => { if (i) end(); if (t) text(t); });
            else if (n.nodeType !== 1) continue;
            else if (n.tagName === 'BR') end();
            else if (n.tagName === 'Q' || (n.tagName === 'FONT' && n.getAttribute('color') && /^\s*["“]/.test(n.textContent))) segs.push({ quote: true, text: n.textContent, el: n });
            else if (!/^(CODE|PRE|STYLE|SCRIPT|DETAILS)$/.test(n.tagName)) walk(n);
        }
    };
    for (const block of list) { walk(block); end(); }
    return out;
}

function paint(mesId) {
    const c = ctx();
    const m = c.chat?.[mesId];
    const el = document.querySelector(`#chat .mes[mesid="${mesId}"] .mes_text`);
    if (!el || !m) return;
    for (const q of el.querySelectorAll('q.tack-said')) { q.classList.remove('tack-said'); q.style.removeProperty('color'); q.removeAttribute('title'); }
    if (!active() || isOff() || m.is_user || m.is_system) return;
    const paras = paragraphsOf(el);
    if (!paras.some(segs => segs.some(s => s.quote))) return;
    // a preset that colors lines itself (<font color>): keep its colors, and give an interrupted line the color of the
    // line before it in the same paragraph
    if (el.querySelector('font[color] q, q font[color]') || paras.some(segs => segs.some(s => s.quote && s.el.tagName === 'FONT'))) {
        for (const segs of paras) {
            let last = null;
            for (const s of segs.filter(x => x.quote)) {
                const own = s.el.closest('font[color]')?.getAttribute('color') || s.el.querySelector('font[color]')?.getAttribute('color');
                if (own) last = own;
                else if (last) { s.el.style.color = last; s.el.classList.add('tack-said'); }
            }
        }
        return;
    }
    const people = cast();
    if (mesId === c.chat.length - 1) paintedWith = people.join('|');
    const names = namesFor({ cast: people, user: c.name1, char: c.groupId ? '' : c.name2 });
    const genders = gendersFor(names, [...people, c.groupId ? '' : c.name2]);
    const one = !c.groupId && c.name2 && !/^(the|a)\s|\b(crew|gang|party|family|club|team|squad|house|academy|school|world|narrator|game|rpg|simulator|scenario)\b/i.test(c.name2);
    const said = attribute(paras, { names, genders, fallback: one ? c.name2 : '', narrator: one ? c.name2 : '' });
    const pal = palette();
    const stored = c.chatMetadata?.[META];
    const map = stored || {};
    const before = JSON.stringify(map);
    let i = 0, colored = 0, unsure = 0;
    for (const segs of paras) for (const s of segs) {
        if (!s.quote) continue;
        const who = said[i++];
        if (!who?.speaker || who.speaker === c.name1) { unsure += who?.speaker ? 0 : 1; continue; }
        s.el.style.color = colorFor(who.speaker, map, pal);
        s.el.classList.add('tack-said');
        s.el.title = who.speaker;
        colored++;
    }
    if (JSON.stringify(map) !== before) {
        if (!stored && c.chatMetadata) c.chatMetadata[META] = map;
        c.saveMetadataDebounced?.();
    }
    if (mesId === c.chat.length - 1) { state.colored = colored; state.unsure = unsure; state.people = Object.keys(map); redraw(); }
}

function paintAll() {
    const chat = ctx().chat || [];
    for (const el of document.querySelectorAll('#chat .mes[mesid]')) {
        const id = Number(el.getAttribute('mesid'));
        if (chat[id]) paint(id);
    }
}

const later = (fn) => setTimeout(fn, 60);

// The cast the newest reply was painted with. A reply is painted as soon as it shows, before Scene's update adds anyone
// it brought in, so that person's lines were left uncolored or given to whoever "she" was then.
let paintedWith = '';
/** Scene's sheet changed: when its cast did, the newest messages are painted again with the people it knows now. */
export function onCast() {
    if (!active() || isOff()) return;
    const key = cast().join('|');
    if (key === paintedWith) return;
    paintedWith = key;
    const chat = ctx().chat || [];
    for (let id = Math.max(0, chat.length - 3); id < chat.length; id++) paint(id);
}

export function line() {
    if (isOff()) return { text: 'Off. Lines keep your theme\'s quote color.', tone: 'quiet', action: { act: 'colors-on', label: 'Turn on' } };
    if (!state.people.length) return { text: 'Starts with the next reply that has dialogue.', tone: 'quiet' };
    return { text: `${state.people.length} ${state.people.length === 1 ? 'person has' : 'people have'} a color in this chat.`, tone: 'ok' };
}

export function details() {
    if (isOff()) return '';
    const map = colorMap();
    const pal = palette();
    const swatches = Object.keys(map).map(n => `<span class="tack-swatch" style="color:${esc(colorFor(n, map, pal))}">${esc(n)}</span>`).join(' ');
    return `${swatches ? `<div>${swatches}</div>` : ''}<div class="tack-quiet tack-why">Hover a colored line to see who Tack thinks said it.</div><div class="tack-links"><span class="tack-link" data-act="colors-off">Turn colors off</span></div>`;
}

export function bind($el) {
    const set = (off) => { const all = ctx().extensionSettings; all.tack = all.tack || {}; all.tack.colorsOff = off; ctx().saveSettingsDebounced(); paintAll(); redraw(); };
    $el.on('click', '[data-act="colors-off"]', () => set(true));
    $el.on('click', '[data-act="colors-on"]', () => set(false));
}

export function onSwitch() { paintAll(); }

export function start(render) {
    redraw = render;
    const c = ctx();
    const ev = c.eventTypes;
    c.eventSource.on(ev.CHARACTER_MESSAGE_RENDERED, (id) => later(() => paint(Number(id))));
    // editing or deleting a reply's reasoning draws the message again (reasoning.js, updateMessageBlock)
    for (const n of ['MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_REASONING_EDITED', 'MESSAGE_REASONING_DELETED']) if (ev[n]) c.eventSource.on(ev[n], (id) => later(() => paint(Number(id))));
    for (const n of ['CHAT_CHANGED', 'MORE_MESSAGES_LOADED']) if (ev[n]) c.eventSource.on(ev[n], () => later(() => { state.people = Object.keys(colorMap()); paintAll(); redraw(); }));
    later(paintAll);
}
