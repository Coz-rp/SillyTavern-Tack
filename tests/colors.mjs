// node tests/colors.mjs
import assert from 'node:assert/strict';
import { splitText, namesFor, attribute, learnGenders, colorFor, subjectAtStart, PALETTE } from '../core/colors.js';

let n = 0;
const test = (name, fn) => {
    const done = () => { n++; console.log('ok', name); };
    const r = fn();
    return r?.then ? r.then(done) : done();
};
const crew = namesFor({ cast: ['Ruth', 'Sol', 'Benny', 'the Warden', 'Teo'], user: 'Alex', char: 'the Kettle crew' });
const who = (text, opts = {}) => attribute(splitText(text), { names: crew, ...opts }).map(x => x.speaker);

test('quotes split the way SillyTavern wraps them', () => {
    const p = splitText('*She nods.* "Fine." Then: “Go.”\n\n"Next line"');
    assert.equal(p.length, 2);
    assert.deepEqual(p[0].filter(s => s.quote).map(s => s.text), ['"Fine."', '“Go.”']);
});

test('an action before a line names its speaker', () => {
    assert.deepEqual(who('*Ruth taps the map.* "Basement." *Sol sets down a pin.* "Ninety minutes."'), ['Ruth', 'Sol']);
    assert.deepEqual(who('*Benny\'s eyes go wide.* "Wait, a car?"'), ['Benny']);
});

test('a speech tag after a line names its speaker', () => {
    assert.deepEqual(who('"Shut up, Benny," Ruth says.'), ['Ruth']);
    assert.deepEqual(who('"Stay here," says Sol.'), ['Sol']);
});

test('an interrupted line keeps its speaker (the Voyage report)', () => {
    assert.deepEqual(who('"Woah! I can\'t believe it..." she whispered. "You really did that?"', { fallback: 'Teo' }), ['Teo', 'Teo']);
    assert.deepEqual(who('*Benny leans in.* "The guard is Marcus." *He grins.* "I\'ve been watching."'), ['Benny', 'Benny']);
});

test('she means the newest person who can be she', () => {
    const g = learnGenders('Ruth folds her arms. Ruth taps her pen. Benny bounces his knee. Benny rubs his neck.', crew);
    assert.deepEqual(g, { Ruth: 'f', Benny: 'm' });
    assert.deepEqual(who('*Ruth looks at Benny.* *She sighs.* "Sit down."', { genders: g }), ['Ruth']);
    assert.deepEqual(who('*Ruth looks at Benny.* *He sighs.* "Sorry."', { genders: g }), ['Benny']);
});

test('he means the subject before him, not a name met as a possessive', () => {
    // no genders known: "Ruth's mugs" and "Ruth's piles" must not beat Sol, who is doing the acting
    assert.deepEqual(who('*Sol drags one of Ruth\'s mugs across the plan, looks into it, and drinks the cold coffee anyway. He makes a face at it.*\n\n"Twenty-two years, not twenty." *He sets the mug down on the boiler square.* "She counts the money twice."'), ['Sol', 'Sol']);
    assert.deepEqual(who('*Sol takes a while. He picks a single loose stone off the felt, a small one that rolled clear of Ruth\'s piles, and holds it up to the bare bulb.*\n\n"Problem\'s the wrong word." *He sets the stone back in your pile, not his.* "You didn\'t name that panel."'), ['Sol', 'Sol']);
});

test('she means the subject, not a name inside "before Nadia can"', () => {
    const bakery = namesFor({ cast: ['Nadia', 'Hazel'], user: 'Alex', char: 'Nadia' });
    const said = attribute(splitText('*Hazel answers before Nadia can, sliding a dollar\'s change across to the man behind you without taking her eyes off the register.*\n\n"Every morning. Heel, toe, heel, toe." *She snaps the drawer shut.* "I put a jar of flour on it yesterday."'),
        { names: bakery, genders: { Hazel: 'f', Nadia: 'f' }, fallback: 'Nadia' }).map(x => x.speaker);
    assert.deepEqual(said, ['Hazel', 'Hazel']);
});

test('he is not the object of a verb or preposition', () => {
    assert.deepEqual(who('*From the dark landing outside, Benny pokes his head back around the doorframe.* "Wait, why?" *He looks at Sol\'s fist knotted in your collar, then takes a step back.* "Listen, I\'m not walking down there."'), ['Benny', 'Benny']);
    assert.deepEqual(who('*Sol doesn\'t take his fingers off the laptop. He stops humming, then thinks about it long enough that Benny shifts in the corner.*\n\n"Ruth told you I don\'t like anyone." *He says it flatly.*'), ['Sol']);
});

test('someone acting without opening the sentence still takes over from the last subject', () => {
    const g = { Sol: 'm', Benny: 'm' };
    assert.deepEqual(who('*Sol slides two pouches back toward himself.* "She\'s generous."\n\n*At the window Benny lowers the phone to his knee, the screen still lit.*\n\n"She told Gil," *he says, staring at the floor.*', { genders: g }), ['Sol', 'Benny']);
    // the player acting on someone: the next "she" is that someone, not the last one acting before the player
    assert.deepEqual(who('*Sol sits down. You hand Ruth the folder.* "Thanks," she says.'), ['Ruth']);
});

test('an opening pronoun stays the subject when a later name is a possessive', () => {
    assert.deepEqual(subjectAtStart('She scrapes a thumbnail across the wax, where the Warden\'s crossed-keys mark sits deep.', crew), { pronoun: 'she' });
    assert.deepEqual(subjectAtStart('He looks at Ruth\'s ledger.', crew), { pronoun: 'he' });
    assert.equal(subjectAtStart('The Warden\'s seal is cracked.', crew), null, 'a possessive that opens the sentence still counts against it');
    assert.deepEqual(who('*Teo steps into the shadow of the canopy.*\n\n*She scrapes a thumbnail across the green wax, where the Warden\'s crossed-keys mark sits deep and unbroken.* "If that\'s Harker\'s syndicate, he\'ll seize every boat."'), ['Teo']);
});

test('a sentence with only a possessive name still resolves sensibly', () => {
    // nobody else around: "she" is the owner of the mug
    assert.deepEqual(who('*Ruth\'s mug sits cold on the plan. She pushes it away.* "Leave it."'), ['Ruth']);
    // the possessive does not unseat the one acting, but is there when the pronoun can't be him
    const g = { Sol: 'm', Ruth: 'f' };
    assert.deepEqual(who('*Sol leans back. Ruth\'s mug sits cold on the plan. He pushes it away.* "Leave it."', { genders: g }), ['Sol']);
    assert.deepEqual(who('*Sol leans back. Ruth\'s mug sits cold on the plan. She pushes it away.* "Leave it."', { genders: g }), ['Ruth']);
});

test('a line no one can be placed for stays uncolored', () => {
    assert.deepEqual(who('"Benny."'), [null]);
    assert.deepEqual(who('*The seal of the Warden\'s office is cracked.* "Who broke it?"').length, 1);
    assert.equal(who('*The Warden\'s seal is cracked.* "Who broke it?"')[0], null, 'a possession that is not a body part is not the person acting');
});

test('the player is never guessed', () => {
    assert.deepEqual(who('*You lean back.* "Fine."'), [null]);
    assert.deepEqual(attribute(splitText('"Fine," I say.'), { names: crew, isUser: true }).map(x => x.speaker), ['Alex']);
});

test('colors stay with their person and never repeat while there are free ones', () => {
    const map = {};
    const a = colorFor('Ruth', map), b = colorFor('Sol', map), c = colorFor('Ruth', map);
    assert.equal(a, c);
    assert.notEqual(a, b);
    assert.equal(a, PALETTE.dark[0]);
    assert.equal(colorFor('', map), null);
});

test('a speech verb in its base form tags the line: "you ask", "I say"', () => {
    // the player's own line is a tag, so it is the player's (and the page leaves it uncolored), never the last one acting
    assert.deepEqual(who('*Ruth taps the map.* "Basement?" you ask.'), ['Alex']);
    assert.deepEqual(who('*Ruth taps the map.* You ask, "Basement?"'), ['Alex'], 'a tag before the line too');
    assert.deepEqual(who('"We go down," Ruth says. "Basement?" you ask.'), ['Ruth', 'Alex']);
    // a first-person narrator's line is the narrator's
    assert.deepEqual(who('*Benny taps the map.* "Basement," I say.', { narrator: 'Ruth' }), ['Ruth']);
    assert.deepEqual(who('"Go," Ruth whispers. "Now," Sol whispered.'), ['Ruth', 'Sol'], 'the -s and past forms still work');
});

test('a base form after a name is a noun, not a speech tag: "Benny\'s nod", "Sol\'s answer"', () => {
    assert.deepEqual(who('"Go," Ruth says. "Now." Benny\'s nod is all she gets.'), ['Ruth', 'Ruth']);
    assert.deepEqual(who('*Ruth turns to Sol.* "Well?" Sol\'s answer is a shrug.'), ['Ruth']);
    assert.deepEqual(who('*Benny ignores Ruth\'s call,* "Come on."'), ['Benny']);
    assert.deepEqual(who('*Benny lets Ruth answer,* "Ask her."'), ['Benny']);
    assert.deepEqual(who('*Ruth looks at the door.* "Basement?" Benny\'s laugh cuts her off.'), ['Ruth']);
});

test('a tag before a line is the speech verb next to it, not an earlier action joined by "and"', () => {
    assert.deepEqual(who('*Benny nods and Ruth says,* "Basement."'), ['Ruth']);
    assert.deepEqual(who('*Benny laughs and Ruth says,* "Basement."'), ['Ruth']);
    assert.deepEqual(who('*Benny nods, and Ruth says,* "Basement."'), ['Ruth']);
    assert.deepEqual(who('*Ruth turns to Benny and says,* "Go."'), ['Ruth'], 'one subject for both verbs: still the one acting');
});

// ---------- the piece, on the page ----------
// SillyTavern shows a reply as HTML (script.js messageFormatting): straight and curly quotes on one line become <q>, then
// showdown with simpleLineBreaks makes a <p> per paragraph and a <br> per single line break. The HTML below is what
// SillyTavern 1.18's showdown gives for each raw text. A small DOM stands in for the browser's.

const VOID = new Set(['br', 'img', 'hr', 'wbr', 'input']);
const decode = (s) => s.replace(/&(quot|amp|lt|gt|#39|nbsp);/g, (_, e) => ({ quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'", nbsp: '\u00a0' }[e]));
function parseSelector(sel) {
    return sel.split(',').map(s => s.trim().split(/\s+/).map(part => {
        const m = /^([a-z0-9]*)(?:\[([\w-]+)(?:="([^"]*)")?\])?(?:\.([\w-]+))?$/i.exec(part);
        if (!m) throw new Error(`the test DOM can't read ${part}`);
        return { tag: m[1].toUpperCase(), attr: m[2], value: m[3], cls: m[4] };
    }));
}
const fits = (el, s) => el?.nodeType === 1 && (!s.tag || el.tagName === s.tag) && (!s.attr || (el.hasAttribute(s.attr) && (s.value === undefined || el.getAttribute(s.attr) === s.value))) && (!s.cls || el.classList.contains(s.cls));
function matches(el, chain) {
    if (!fits(el, chain.at(-1))) return false;
    let i = chain.length - 2;
    for (let a = el.parentNode; a && i >= 0; a = a.parentNode) if (fits(a, chain[i])) i--;
    return i < 0;
}
class Text {
    constructor(v) { this.nodeType = 3; this.nodeValue = v; this.parentNode = null; }
    get textContent() { return this.nodeValue; }
}
class Element {
    constructor(tag, attrs = {}) {
        this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = attrs; this.childNodes = []; this.parentNode = null;
        this.style = { removeProperty(k) { delete this[k]; } };
        const names = () => String(this.attrs.class || '').split(/\s+/).filter(Boolean);
        const put = (list) => { this.attrs.class = list.join(' '); };
        this.classList = {
            contains: (c) => names().includes(c),
            add: (c) => { if (!names().includes(c)) put([...names(), c]); },
            remove: (c) => put(names().filter(x => x !== c)),
            toggle: (c, on) => (on ?? !names().includes(c) ? this.classList.add(c) : this.classList.remove(c)),
        };
    }
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    get title() { return this.attrs.title ?? ''; }
    set title(v) { this.attrs.title = String(v); }
    get textContent() { return this.childNodes.map(x => x.textContent).join(''); }
    append(child) { child.parentNode = this; this.childNodes.push(child); }
    *all() { for (const x of this.childNodes) if (x.nodeType === 1) { yield x; yield* x.all(); } }
    querySelectorAll(sel) { const chains = parseSelector(sel); return [...this.all()].filter(e => chains.some(ch => matches(e, ch))); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    closest(sel) { const chains = parseSelector(sel); for (let e = this; e?.nodeType === 1; e = e.parentNode) if (chains.some(ch => matches(e, ch))) return e; return null; }
}
/** HTML (the small part SillyTavern's messages use) to a .mes_text element. */
function parseHtml(html) {
    const root = new Element('div', { class: 'mes_text' });
    const stack = [root];
    for (const m of html.matchAll(/<\/?([a-z0-9]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|[^<]+/gi)) {
        const top = stack.at(-1);
        if (!m[1]) { top.append(new Text(decode(m[0]))); continue; }
        if (m[0].startsWith('</')) { const i = stack.map(e => e.tagName).lastIndexOf(m[1].toUpperCase()); if (i > 0) stack.length = i; continue; }
        const attrs = {};
        for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = decode(a[2] ?? '');
        const el = new Element(m[1], attrs);
        top.append(el);
        if (!VOID.has(m[1].toLowerCase()) && !m[0].endsWith('/>')) stack.push(el);
    }
    return root;
}

const { makeST, message, sleep } = await import('./fakest.mjs');
const st = makeST();
const c = st.ctx;
// SillyTavern 1.18's names for the reasoning events (events.js)
c.eventTypes = { ...c.eventTypes, MESSAGE_REASONING_EDITED: 'message_reasoning_edited', MESSAGE_REASONING_DELETED: 'message_reasoning_deleted' };
const pages = new Map();
globalThis.document.querySelector = (sel) => { const m = /mesid="(\d+)"\] \.mes_text$/.exec(sel); return m ? pages.get(Number(m[1])) ?? null : null; };
globalThis.document.querySelectorAll = (sel) => (sel === '#chat .mes[mesid]' ? [...pages.keys()].map(id => ({ getAttribute: () => String(id) })) : []);
// a group: Ruth, Mara, and Benny are the people the chat knows; the player is Alex
c.name1 = 'Alex';
c.name2 = 'Ruth';
c.characters = ['Ruth', 'Mara', 'Benny'].map(name => ({ name, avatar: `${name.toLowerCase()}.png`, description: '' }));
c.groupId = 'g1';
c.groups = [{ id: 'g1', members: ['ruth.png', 'mara.png', 'benny.png'], disabled_members: [] }];
let saves = 0;
c.saveMetadataDebounced = () => { saves++; };
const colors = await import('../pieces/colors.js');
colors.start(() => {});
await sleep(80);

/** A reply shown on the page: its raw text in the chat, its HTML in #chat. Returns who each line was given to (null: uncolored). */
async function shown(text, html, event = 'CHARACTER_MESSAGE_RENDERED') {
    c.chat.push(message('Ruth', text));
    const id = c.chat.length - 1;
    pages.set(id, parseHtml(html));
    await st.emit(event, id);
    await sleep(80);
    return painted(id);
}
const painted = (id) => pages.get(id).querySelectorAll('q').map(q => (q.classList.contains('tack-said') ? q.title : null));
const chat = async (meta = {}) => { c.chat = []; c.chatMetadata = meta; pages.clear(); await st.emit('CHAT_CHANGED', 'chat-2'); await sleep(80); };

await chat();

const raw = () => attribute(splitText(c.chat.at(-1).mes), { names: namesFor({ cast: ['Ruth', 'Mara', 'Benny'], user: 'Alex' }) }).map(x => x.speaker);

await test('on the page, a paragraph with no dialogue still says who is acting', async () => {
    const said = await shown('*Ruth taps the map.* "Basement."\n\n*Mara walks in and drops her bag on the table.*\n\n"Fine," she says.',
        '<p><em>Ruth taps the map.</em> <q>"Basement."</q></p>\n<p><em>Mara walks in and drops her bag on the table.</em></p>\n<p><q>"Fine,"</q> she says.</p>');
    assert.deepEqual(said, ['Ruth', 'Mara']);
    assert.deepEqual(said, raw(), 'the page reads the reply the way the raw text reads');
});

await test('on the page, a single line break ends a line the way it does in the raw text', async () => {
    // a lone line with no one named stays uncolored, as in core/colors.js
    const said = await shown('"We go down," Ruth says.\n"No way."\n*Benny folds his arms.*',
        '<p><q>"We go down,"</q> Ruth says.<br />\n<q>"No way."</q><br />\n<em>Benny folds his arms.</em></p>');
    assert.deepEqual(said, ['Ruth', null]);
    assert.deepEqual(said, raw());
    // with Collapse Consecutive Newlines, a whole reply is one <p>: the first line's speaker doesn't carry through it
    assert.deepEqual(await shown('"We go down," Ruth says.\n*The lights flicker.* "No way."',
        '<p><q>"We go down,"</q> Ruth says.<br />\n<em>The lights flicker.</em> <q>"No way."</q></p>'), ['Ruth', null]);
    assert.deepEqual(raw(), ['Ruth', null]);
    // a line break inside italics (showdown leaves it as a line break, not <br>) ends a line too
    assert.deepEqual(await shown('*Mara sets down the cup.\nRuth looks up.* "Basement."',
        '<p><em>Mara sets down the cup.\nRuth looks up.</em> <q>"Basement."</q></p>'), ['Ruth']);
});

await test('on the page, a preset\'s own colored lines are kept, and their dialogue is not read as narration', async () => {
    // Tagged lines: the preset's display regex turns <say coral>"..."</say> into <font color="coral">&quot;...&quot;</font>,
    // which SillyTavern does not wrap in <q>; the untagged line after a line break gets no color of Tack's
    const said = await shown('<say coral>"Where\'s Mara?"</say> *She frowns at the map.*\n"Basement."',
        '<p><font color="coral">&quot;Where\'s Mara?&quot;</font> <em>She frowns at the map.</em><br />\n<q>"Basement."</q></p>');
    assert.deepEqual(said, [null]);
    // an interrupted line in the same paragraph takes the preset's color of the line before it
    const id = c.chat.length;
    await shown('<say teal>"Fine,"</say> she says. "Go."', '<p><font color="teal">&quot;Fine,&quot;</font> she says. <q>"Go."</q></p>');
    const q = pages.get(id).querySelector('q');
    assert.equal(q.style.color, 'teal');
    assert.equal(pages.get(id).querySelector('font').style.color, undefined, 'the preset\'s own line is left as it is');
});

await test('on the page, a folded block (a preset\'s plan) is not read as the story', async () => {
    const said = await shown('<details><summary>Plan</summary>Mara argues.</details>\n\n*Ruth taps the map.* "Basement."',
        '<details><summary>Plan</summary><p>Mara argues. <q>"Later,"</q> Mara says.</p></details>\n<p><em>Ruth taps the map.</em> <q>"Basement."</q></p>');
    assert.deepEqual(said, [null, 'Ruth']);
});

await test('editing or deleting a reply\'s reasoning draws it again, and its colors come back', async () => {
    const id = c.chat.length;
    assert.deepEqual(await shown('*Mara nods.* "Yes."', '<p><em>Mara nods.</em> <q>"Yes."</q></p>'), ['Mara']);
    for (const event of ['MESSAGE_REASONING_EDITED', 'MESSAGE_REASONING_DELETED']) {
        pages.set(id, parseHtml('<p><em>Mara nods.</em> <q>"Yes."</q></p>'));    // updateMessageBlock replaces the HTML
        assert.deepEqual(painted(id), [null]);
        await c.eventSource.emit(c.eventTypes[event], id);
        await sleep(80);
        assert.deepEqual(painted(id), ['Mara'], event);
    }
});

await test('the chat gets its colors key only when a line is colored, and never while Tack or Colors is off', async () => {
    c.extensionSettings.tack.enabled = false;
    await chat();
    await shown('*Mara nods.* "Yes."', '<p><em>Mara nods.</em> <q>"Yes."</q></p>');
    assert.ok(!('tack_colors' in c.chatMetadata), 'Tack off: nothing added to the chat');
    c.extensionSettings.tack.enabled = true;
    c.extensionSettings.tack.colorsOff = true;
    await chat();
    await shown('*Mara nods.* "Yes."', '<p><em>Mara nods.</em> <q>"Yes."</q></p>');
    assert.ok(!('tack_colors' in c.chatMetadata), 'Colors off: nothing added');
    delete c.extensionSettings.tack.colorsOff;
    await chat();
    saves = 0;
    await shown('*The rain keeps on.*', '<p><em>The rain keeps on.</em></p>');
    await shown('"Hello?"', '<p><q>"Hello?"</q></p>');
    assert.ok(!('tack_colors' in c.chatMetadata) && saves === 0, 'no line colored: nothing added');
    await shown('*Mara nods.* "Yes."', '<p><em>Mara nods.</em> <q>"Yes."</q></p>');
    assert.deepEqual(c.chatMetadata.tack_colors, { Mara: 0 });
    assert.equal(saves, 1);
    // an old chat keeps its colors
    await chat({ tack_colors: { Benny: 0, Mara: 1 } });
    assert.match(colors.line().text, /^2 people have a color/);
    await shown('*Mara nods.* "Yes."', '<p><em>Mara nods.</em> <q>"Yes."</q></p>');
    assert.equal(pages.get(c.chat.length - 1).querySelector('q').style.color, PALETTE.dark[1]);
});

await test('someone Scene adds after the reply showed gets their lines colored then (Reddit: lines left uncolored, or all one color)', async () => {
    await chat();
    const said = await shown('*Nadia slams the door.* "Out."\n\n*Mara laughs.* "Make me."',
        '<p><em>Nadia slams the door.</em> <q>"Out."</q></p>\n<p><em>Mara laughs.</em> <q>"Make me."</q></p>');
    assert.deepEqual(said, [null, 'Mara'], 'Nadia is no one yet');
    colors.onCast();
    assert.deepEqual(painted(c.chat.length - 1), [null, 'Mara'], 'nothing changed: nothing painted again');
    c.characters.push({ name: 'Nadia', avatar: 'nadia.png', description: '' });
    c.groups[0].members.push('nadia.png');
    colors.onCast();
    assert.deepEqual(painted(c.chat.length - 1), ['Nadia', 'Mara']);
});

console.log(`${n} tests passed`);
process.exit(0);
