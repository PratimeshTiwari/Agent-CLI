/**
 * What is in the composer, how it is emptied, and which button sends it.
 *
 * Reported from a work laptop: prompts not sent, and something else triggered.
 * Its composer is a `<textarea>`; every earlier test here used a `<div>`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { loadFunction } from '../load-content-script.js';

const SCRIPT = fileURLToPath(new URL('../../content-scripts/gemini-bridge.js', import.meta.url));
const src = readFileSync(SCRIPT, 'utf8');
const SELECTORS = { sendButton: new Function(`return ${/sendButton: (\[[\s\S]*?\n  \])/.exec(src)[1]}`)() };
const composerValue = loadFunction(SCRIPT, 'composerValue');
const holdsText = loadFunction(SCRIPT, 'composerHoldsText', { composerValue });
const PROMPT = 'You are the agent. Read the file and report what it says.';

function dom(html) {
  const { window } = new JSDOM(`<body>${html}</body>`);
  return { window, document: window.document };
}

test('an unsent prompt in a textarea is not accepted', () => {
  const { document } = dom('<textarea></textarea>');
  const input = document.querySelector('textarea');
  const holds = loadFunction(SCRIPT, 'composerStillHoldsPrompt', {
    lastTypedPrefix: PROMPT, findInputResilient: () => input, composerValue,
  });
  const accepted = loadFunction(SCRIPT, 'sendAccepted', {
    composerStillHoldsPrompt: holds, stopButtonVisible: () => false,
    getResponseCount: () => 0, initialResponseCount: 0,
  });
  input.value = PROMPT;
  assert.equal(accepted(), false);
  input.value = '';
  assert.equal(accepted(), true);
});

test('a prompt that opens with a zero-width space is still recognised', () => {
  const { document } = dom('<textarea></textarea>');
  const input = document.querySelector('textarea');
  input.value = `\u200B${PROMPT}`;
  const holds = loadFunction(SCRIPT, 'composerStillHoldsPrompt', {
    lastTypedPrefix: `\u200B${PROMPT}`, findInputResilient: () => input, composerValue,
  });
  assert.equal(holds(), true);
});

test('part of a prompt, or another text, is not the prompt', () => {
  const { document } = dom('<div></div>');
  const el = document.querySelector('div');
  const prompt = `${PROMPT}\n${'a line of text\n'.repeat(40)}`;
  const reads = (t) => { el.textContent = t; return holdsText(el, prompt); };
  assert.equal(reads(prompt.replace(/\n/g, '')), true, 'paragraphs joined');
  assert.equal(reads(PROMPT), false, 'only the first line');
  assert.equal(reads('an old draft '.repeat(90)), false);
  assert.equal(reads(''), false);
  el.textContent = '?';
  assert.equal(holdsText(el, '?'), true, 'a prompt with no letters');
});

test('clearing selects the box, wherever the selection had gone', () => {
  const { window, document } = dom('<p>page</p><div contenteditable="true">an old draft</div>');
  const input = document.querySelector('div');
  window.getSelection().selectAllChildren(document.querySelector('p'));
  // The browser's delete acts on the selection, so the fake one does too.
  document.execCommand = (cmd) => { if (cmd === 'delete') window.getSelection().deleteFromDocument(); };
  const clear = loadFunction(SCRIPT, 'clearComposer', { document, window, composerValue });
  assert.equal(clear(input), true);
  assert.equal(document.querySelector('p').textContent, 'page');
});

test('and says so when the text would not go', () => {
  const { window, document } = dom('<textarea></textarea>');
  const input = document.querySelector('textarea');
  input.value = 'an old draft';
  document.execCommand = () => false;
  assert.equal(loadFunction(SCRIPT, 'clearComposer', { document, window, composerValue })(input), false);
});

function sendLabel(html, hide) {
  const { document } = dom(html);
  for (const b of document.querySelectorAll('button')) b.checkVisibility = () => !hide?.test(b.className);
  const input = document.querySelector('textarea');
  const find = loadFunction(SCRIPT, 'findSendButton', {
    document, SELECTORS, findInputResilient: () => input,
  });
  return find(input)?.getAttribute('aria-label') ?? null;
}
const box = (inner) => `<main><div><textarea></textarea></div>${inner}</main>`;

test('the send button nearest the composer wins', () => {
  const stray = '<button aria-label="Send to phone"></button>';
  assert.equal(sendLabel(stray + box('<button aria-label="Submit prompt"></button>')), 'Submit prompt');
  assert.equal(sendLabel(stray + box('<button class="send-button" aria-label="Senden"></button>')), 'Senden');
});

test('before it mounts, nothing else is taken for it', () => {
  assert.equal(sendLabel(`<button aria-label="Send feedback"></button>${box('')}`), null);
  assert.equal(sendLabel(`<button aria-label="Send to phone"></button>${box('')}`), null);
  assert.equal(sendLabel(box('<model-response><button aria-label="Send to Docs"></button></model-response>')), null);
  assert.equal(sendLabel(box('<div role="dialog"><button aria-label="Submit"></button></div>')), null);
});

test('a hidden twin is passed over, and an icon resolves to its button', () => {
  assert.equal(sendLabel(box('<button class="gone" aria-label="Send message"></button>'
    + '<button aria-label="Submit prompt"></button>'), /gone/), 'Submit prompt');
  assert.equal(sendLabel(box('<button aria-label="Go"><mat-icon data-mat-icon-name="send"></mat-icon></button>')), 'Go');
});

test('a send button whose label is not English is found by its icon', () => {
  assert.equal(sendLabel(box('<button aria-label="アップロード"><mat-icon data-mat-icon-name="plus"></mat-icon></button>'
    + '<button aria-label="送信"><mat-icon data-mat-icon-name="arrow_upward"></mat-icon></button>')),
  "送信");
});

test('and the shape fallback never takes Upload or Dictate by their icons', () => {
  const veto = new RegExp(/const NOT_THE_SEND_BUTTON = \/(.*)\/i;/.exec(src)[1], 'i');
  for (const icon of ['plus', 'mic', 'keyboard_arrow_down']) assert.ok(veto.test(`Anything ${icon}`), icon);
  assert.ok(!veto.test('Nachricht senden arrow_upward'));
});

test('control: an exactly named button outside the composer is still found', () => {
  assert.equal(sendLabel(`${box('')}<button aria-label="Send message"></button>`), 'Send message');
});

test('the wiring: cleared before typing, checked before the click', () => {
  const at = (s, from = 0) => { const i = src.indexOf(s, from); assert.ok(i > -1, s); return i; };
  const inject = at('async function injectPrompt(');
  const cleared = at('[clear_composer]', inject);
  const checked = at('[prompt_partial]', inject);
  assert.ok(cleared < at('const pasteClaimed', inject));
  assert.ok(checked < at('sendBtn.click()', inject));
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /findElement\(SELECTORS\.sendButton\)|execCommand\('selectAll'/);
});
