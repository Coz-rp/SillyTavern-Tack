# Tack

A SillyTavern extension for roleplay, built for local models and just as happy on cloud ones. It's the companion to the Outrider presets, but it works with any preset, and the presets work without it. Version 0.5.0.

It has one switch. With it on, these parts work in the background, and the panel says in one line what each did last time. The (?) next to a part explains it in plain words.

| Part | What it does | Calls the model? |
|---|---|---|
| **Setup** | Reads the loaded model's own chat template and sets SillyTavern up for it in one click: the Outrider preset that fits, the instruct and context templates, the context size, and how the model thinks. **Keep my preset** does the same without touching your own preset. Undo puts back the settings it changed, except changes to your sampler preset you never saved; presets it added stay in your lists. Also checks for settings that quietly make replies worse | No |
| **Story** | The Outrider presets' switches as buttons (on Chat Completion too, when the preset carries them): reply length, point of view and tense, inner thoughts, and narration style, plus colored dialogue on Outrider Heavy for Text Completion | No |
| **Speed** (Suzuka) | Finds the first place each prompt differs from the one before, which is where a local model starts rereading and where a cloud prompt cache stops paying off, and names what caused it | No |
| **Scene** (Symboli) | Keeps a hidden sheet of where everyone is, what they wear and hold, and (on larger models and in the cloud) what they know and want | Only when something the sheet tracks may have changed |
| **Memory** (McQueen) | Keeps the recent chat word for word, cuts older stretches off in blocks, and keeps them as chapters of short facts. **Fresh start** saves everything before your last message as chapters at once, for when replies keep falling into the same phrases and patterns | Only when a block is cut, or when you press Catch up or Fresh start |
| **Swipes** (Golshi) | Makes a swipe or regenerate go somewhere new: a note naming a different direction that fits the scene, a slightly higher temperature, and on KoboldCpp and TabbyAPI a ban on how the earlier tries opened. On those two it also keeps phrases the AI keeps repeating, or copies from your messages, out of the next few replies, at no cost to the prompt | No |
| **Colors** | Gives each speaker's lines their own color, on the page only | No |

**Cozzene**, the Outrider mascot, sits at the top of the drawer and reacts to what Tack is doing: she runs while the AI writes, gives a thumbs-up after a fast reply, looks worried when something made the model reread more than it needed, and sleeps while Tack is off. A line beside her says what just happened. **Hide Cozzene** at the bottom of the drawer puts her away. Her bubble uses Fredoka SemiBold, Copyright 2016 The Fredoka Project Authors (https://github.com/hafontia/Fredoka-One), under the SIL Open Font License 1.1 (https://openfontlicense.org). Tack carries the font file itself, so nothing is loaded from the web.

It works with Text Completion and Chat Completion, local or cloud. Nothing is added to the replies, and Tack never edits your messages; it keeps its notes inside the chat.

## Install

1. In SillyTavern, open Extensions, then Install extension, and paste `https://github.com/Coz-rp/SillyTavern-Tack`.
2. Connect to your model as usual.
3. Open the Tack drawer. On Text Completion, click **Set up** under Setup: it adds Outrider's Text Completion presets and system prompts, picks the ones that fit the model, and sets everything up for it. **Undo** puts back the settings Set up changed, except changes to your sampler preset you never saved, and leaves the added presets in your lists. On Chat Completion, Setup offers to add the Outrider presets instead (**Add them**), without selecting any. The first time, nothing is changed until you click.

**Using your own preset?** Click **Keep my preset** instead of Set up. Tack sets only what fits the model (the instruct and context templates, the context size, and the reasoning template), leaves your sampler preset and system prompt alone, and adds nothing to your lists. Every other part works the same with any preset; the Story row only shows for presets that have switches.

Tack remembers the setup for each model, so loading that model again later sets it up again by itself (with Undo), and keeps what you changed after Set up: a smaller context, your own system prompt, templates that still fit the model, and your reasoning settings. If you have an older copy of the presets, Setup offers **Update them**. That brings in the new prompt text, switches, regex scripts, and banned phrases, and keeps what you chose: blocks you switched on or off, scripts and bans you added, and every sampler number. Text you edited inside Outrider's own blocks is replaced.

## Text Completion, as easy as Chat Completion

Text Completion is faster and cheaper on local models, but it has always meant picking templates by hand and editing prompts to change anything. Tack takes both away while everything stays Text Completion underneath.

- **The model says what it is.** KoboldCpp and llama.cpp hand out the chat template stored in the model file. Tack reads it through SillyTavern (so it also works from a phone), and picks the matching instruct and context templates from that, not from the file name. A finetune with an odd name gets the right templates. When only the name is there to go on, Tack says so and leaves your templates alone.
- **The right size of preset.** Outrider Heavy goes to Gemma 4 26B-A4B and to dense Gemma 4 models of about 27B and up, with at least 16K of context, unless rereading its rules after the chat takes about 8 seconds or more on your machine (where KoboldCpp reports it). Everything else gets Outrider, and Mistral models get Outrider Mistral. The other one is one click away ("Use Outrider instead", or "Use Outrider Heavy instead").
- **Switches instead of edits.** The Story row shows the preset's switches as buttons. A choice applies from the next reply, and because the switches only touch the part of the prompt after the chat, flipping one never makes the model reread anything.
- **No thinking out loud.** On models whose own template starts replies with an empty thinking block (Gemma 4 12B and up, Qwen 3 hybrids, GLM-4.5 and later), Tack starts every reply, and its own side requests, the same way.

## Code decides, the model writes

Like a game, Tack keeps the facts in code and asks the model only for what only a reader can tell.

- **Who is a person is code's call.** Scene may only write about the card's characters, the player, and names the story itself uses as names. Anything else is refused, and older sheets lose it.
- **A bad answer is thrown out whole.** If the model writes its thinking, or makes up three or more lines it can't back with a quote from the story (and more than it gets right), none of the update is kept, and the next reply tries again.
- **Scene asks mostly when something changed.** Code looks for words that move people, change clothes, or pass things around, and for a name the chat hasn't used before, and checks anyway every third reply. On a recorded 31B chat it skipped 13 of 33 replies, about 4 in 10 (tests/replay.mjs).
- **Swipes draw from a bag of directions that fit.** Each swipe of a reply gets a direction it hasn't had yet, and the same one never comes twice in a row. Code decides which fit: "let someone else go first" only when two or more people besides you are in the scene, and "shorter" only when the earlier tries ran long.
- **Worn-out phrases are found by counting, not by asking.** A phrase of four to six words that three of the last six replies used, or a run of six of your own words the AI copied back, is banned for the next few replies on KoboldCpp and TabbyAPI. Names and phrases of only common words are never banned, a repeated phrase you also use yourself isn't either, and nothing is added to the prompt.
- **Colors reads the story like a person would.** The speaker of a line is the person the narration has acting around it: the subject of the sentence, not a name that only shows up as "Ruth's mug" or "before Nadia can". He and she are matched to people from the card and the chat. A line it can't place keeps your theme's quote color. On three-person scenes it wasn't tuned on, about 99 in 100 of the lines it colors are right, and it leaves about 1 line in 7 uncolored rather than guess.
- **Facts about providers and templates live in one table** (`core/rules.js`), with when and how each was checked.
- **Replays.** `tests/replay.mjs` puts a real recorded 31B chat back through the code. Test runs can record every side request and answer with `window.Tack.record = true` (they collect in `window.Tack.recorded`).

## Local and cloud

- On a local model, Scene and Memory ask their question at the end of the prompt the model has already read, so the backend reads only the question.
- On a cloud model they send a small request of their own with only the recent messages, so nothing large is paid for twice.
- In Chat Completion, Scene's notes and the swipe note go in as user messages, because some providers (OpenRouter among them) move every system message to the top of the prompt, which would break the cache. Memory's chapters go in as a system message, but they only change when a block is cut, so a provider that moves them still keeps its cache between cuts.
- Speed's wording follows how you pay: a local model "had to reread", a per-token provider "billed at full price", and a subscription host (Featherless, Infermatic) "had to read the whole chat again".

## How the parts work together

- What SillyTavern is generating right now (your turn, another extension's quiet request, a dry run) is tracked in one place, `lib/turn.js`. Only your own turns change a request or are kept to build on.
- One queue runs Scene and Memory's requests one at a time, never during a reply or while another extension is asking the model something. If you send a message, the running one is stopped and folded into the next.
- Scene tells Memory where scenes break, and Memory takes what people know from the scene sheet into each chapter.
- Memory steps back when SillyTavern's Summarize, Summaryception, or Memory Books is already keeping a chat's memory, so the two don't repeat each other.
- Speed reports the one reread after a Memory cut, or after a fresh start you asked for, as expected.
- **Fresh start** is the same thing Summaryception's Slop Breaker does, done Tack's way: everything before your last message becomes chapters, so the next reply works from what happened instead of rereading its own recent wording. The model rereads the story once, because you asked. Undo puts the chapters back as they were, until something else changes them.
- Chapters move with the chat when you delete messages. If a chapter's last message is gone (you deleted it, or branched from before it), that chapter and the ones after it are dropped, and what is left of their messages is cut and written again later.

## Layout

- `index.js`: the panel, and the hooks into what SillyTavern sends.
- `pieces/`: the SillyTavern side of each part.
- `core/`: each part's logic, with no SillyTavern in it, plus `rules.js`, the table of provider and template facts.
- `lib/`: the turn tracker, the queue, the way of asking the model, reading the model's template, the preset installer, and small shared things.
- `presets/`: the five presets Setup can add, three for Text Completion (with their system prompts) and two for Chat Completion.
- `tests/`: `node tests/suzuka.mjs` and so on, one file per part, plus `replay.mjs`. `tests/fakest.mjs` is a small stand-in for SillyTavern that the glue tests run the pieces in.

## Checking it without a model

`tools/mock-kobold.cjs` stands in for KoboldCpp, on both its own API and its OpenAI-compatible one, including `/props` with a real model template. It keeps the last prompt the way a real cache does and reports how much of each new prompt it had to reread. `window.Tack.forceCloud = true` makes Tack treat the backend as a cloud model, for checking the cloud path.

## License

Tack is public domain (see LICENSE). The font in `fonts/` is Fredoka, under the SIL Open Font License 1.1 (see `fonts/OFL.txt`).
