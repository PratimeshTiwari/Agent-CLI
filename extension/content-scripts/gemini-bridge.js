/**
 * Wrapped in an IIFE so this file can be injected twice.
 *
 * Every `const` below used to be at the top level of the content-script world,
 * and that world **survives** the script that created it. So re-injecting into
 * a tab that already had a copy threw
 * `Uncaught SyntaxError: Identifier 'RESPONSE_IDLE_TIMEOUT' has already been
 * declared` on line one, and the fresh copy never evaluated at all.
 *
 * Which quietly disabled the repair that needed it most. `sendWithRepairs`'s
 * `reinject` stage exists for exactly one case — a content script orphaned by
 * an extension reload, "the commonest cause by far" — and that is precisely
 * the case where a copy is already there to collide with. The stage did
 * nothing, `waitForBridge` then burned its 3s budget waiting for a script that
 * had failed to load, and the only sign was an entry on
 * `chrome://extensions`. Seen twice.
 *
 * Function scope fixes the collision. The handover beside `invalidate()` fixes
 * the other half: skipping is not enough, because the goal is to *replace* an
 * orphan, and an orphan still owns live MutationObservers and timers in this
 * page. It already knows how to stop — `onInvalidated` — it was just never
 * told, because nothing tells it until its next `safeSend` notices.
 */
(() => {

/**
 * Gemini Bridge — Content Script
 *
 * Injected into gemini.google.com pages. Handles:
 * - Injecting prompts into Gemini's input field
 * - Extracting Gemini's responses from the DOM
 * - Detecting when Gemini finishes responding
 * - Creating new chat sessions
 */

// ── Constants & State ───────────────────────────────────────────────

const RESPONSE_IDLE_TIMEOUT = 15000; // 15s of no new text = response complete
/*
 * How long the send-button ladder gets before the structural fallback is
 * allowed to guess. The fallback is for a selector that *changed*; a button
 * that has not mounted yet is a different problem with a different answer.
 */
const SEND_LADDER_GRACE_MS = 1000;
const RESPONSE_MAX_TIMEOUT = 300000; // 5 min absolute max (safety net)
// Every completion path below needs `lastResponseText` to be non-empty, so a
// scrape that matches nothing used to sit here for the full 5 minutes with no
// signal at all. Give up much sooner when there is still nothing to report.
const NO_RESPONSE_TIMEOUT = 45000;

// ── Keeping a background tab awake ───────────────────────────────────
//
// There were two mechanisms for this and nobody had chosen between them.
//
// The one that lived here looped a silent WAV to stop Chrome throttling a
// background tab. It never worked in the case it existed for: Chrome's autoplay
// policy blocks playback without a user gesture or a high media-engagement
// score, and the fallback bound `click` and `keydown` with `{ once: true }` —
// events a **backgrounded** tab never receives. So it played in tabs that did
// not need it and stayed silent in the ones that did, while its own catch block
// logged the reason to a console nobody had open.
//
// (Both `EXTENSION-PLAN.md` and `HANDOFF.md` recorded the cause as the `<audio>`
// element never being appended to the document. That is true and it is not the
// bug — a detached `<audio>` plays fine in Chrome; that is what `new Audio()`
// is. The autoplay policy is the reason.)
//
// The Tab Wakeup Protocol in `src/background/content.js` is the one that works:
// it activates the tab before sending, which is a real user-visible cost paid
// deliberately, and hands focus back when the turn ends.

// ── DOM Selectors ────────────────────────────────────────────────────
// Centralized selectors — update these when Google changes the UI
/**
 * How long a paste may take to land before the text is inserted directly.
 * Observer-clocked, so it costs nothing when the paste arrives. The foreground
 * maximum measured over 265 turns was 2,450ms for a full 26k-character turn-0
 * prompt; this outlasts it, because giving up early double-inserts.
 */
const PASTE_LAND_BUDGET_MS = 5000;
/** How long the composer may take to empty before anything is typed. */
const CLEAR_BUDGET_MS = 1000;
/** How long inserted text is watched for the editor dropping it. */
const INSERT_SETTLE_MS = 600;

const SELECTORS = {
  // The control that opens the picker. Ordered by what actually matched on
  // gemini.google.com, not by what sounded likely: the first two guesses here
  // were `aria-label*="switch model"` and `aria-label*="model"`, and both find
  // nothing. Gemini calls it a **mode** picker, and labels it
  // "Open mode picker, currently Flash" — the model name is in the label, so
  // matching the whole label would break on every switch.
  modelTrigger: [
    '[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button',
    'button[aria-label*="mode picker" i]',
  ],

  // The options, once the picker is open: `<gem-menu-item>` elements. Read
  // live on 2026-11-06, a model and a thinking level are `menuitemradio` and
  // only the row that opens the levels is `menuitem`, so the role selector
  // matched that one row and worked only by falling through. The element name
  // goes first; the role stays for an older layout.
  modelMenuItem: [
    'gem-menu-item',
    '[role="menu"] [role="menuitem"]',
  ],

  // The main prompt input textarea
  inputField: [
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea div[contenteditable="true"]',
    '.text-input-field textarea',
    'textarea[aria-label*="prompt"]',
    'div[role="textbox"]',
  ],

  // The send/submit button
  sendButton: [
    'button[aria-label*="send" i]',
    'button[aria-label*="submit" i]',
    'button.send-button',
    'mat-icon[data-mat-icon-name="send" i]',
    // The icon is not translated and does not change with the layout; the label
    // is both. Live on 2026-11-29: Send is `arrow_upward`, Upload is `plus`.
    // Trusted only inside the composer (`findSendButton`).
    'mat-icon[data-mat-icon-name="arrow_upward"]',
    'button[data-test-id="send-button"]',
  ],

  // Container for response messages
  responseContainer: [
    'message-content',
    '.model-response-text',
    '.response-content',
    'model-response',
    '.conversation-container',
  ],

  // Individual response message
  responseMessage: [
    'model-response .model-response-text',
    'model-response message-content',
    '.response-container .model-response-text',
    'message-content',
  ],

  // New chat button
  newChatButton: [
    'button[aria-label*="New chat"]',
    'a[href="/app"]',
    '.new-chat-button',
  ],

  // Loading/streaming indicator
  streamingIndicator: [
    '.loading-indicator',
    '.streaming-indicator',
    'mat-progress-bar',
    '.response-loading',
  ],
};

// ── State ────────────────────────────────────────────────────────────
let isInjecting = false;
/**
 * A stop that arrived while a prompt was still going in (v9.9.9, 1.68.0).
 * The stop button does not exist yet then, so `stop_generation` clicked
 * nothing and the prompt was typed and sent after the person had stopped it.
 * `injectPrompt` reads this before typing and before sending.
 */
let injectStopped = false;
/** The inject in progress, so the next one can wait out a stopped one. */
let currentInject = null;
// Why the last injectPrompt returned false, for the worker's error (1.56.0).
let lastInjectError = null;

/**
 * A picker read that arrived while a prompt was going in.
 *
 * Set by the `discover_models` handler when it declines, drained when the
 * inject finishes. It is a boolean rather than a queue because the answer is
 * the picker's current state — two deferred reads want the same one reply.
 */
let pendingDiscover = false;

/**
 * A switch that arrived while a prompt was going in.
 *
 * The label rather than a boolean, because unlike a discovery a switch is not
 * idempotent — deferring it has to remember *what* was asked for. Last write
 * wins: two switches queued behind one inject want the second one, and applying
 * both would open the menu twice for a state only the last one describes.
 *
 * `discover_models` has had this guard since 1.30.0 and `switch_model` never
 * did, which is the one that matters more: a discovery over a live composer
 * costs a read, a switch over one costs the turn. The server defers a *main
 * lane* switch when the lane is busy, and that covered the reported case — but
 * the lane is the server's view of the tab, a **subagent** switch is dispatched
 * with no lane check at all on the grounds that its tab is its own, and its tab
 * is precisely the one about to be typed into. The composer is in the page, so
 * the page is the only thing that can answer for it.
 */
let pendingSwitch = null;

/**
 * The opening of the prompt we last typed, so "did it actually go?" can be
 * **observed** rather than inferred.
 *
 * Proposed by the owner: *"are we checking whether the prompt we typed was
 * sent? We can simply check whether Gemini's input box still has our pasted
 * text — if the text is there it was not sent, so retry."* That is strictly
 * better evidence than what the timeout path had. `neverSubmitted` was
 * `!isGenerating && !sawGenerating`, which is an **inference**: it is equally
 * true when generation started and a changed selector stopped us seeing it,
 * and a resend there asks a thread that already holds the answer.
 *
 * Gemini clears the composer when it accepts a prompt. So text still sitting
 * there is proof the submit did not happen, and an empty composer is proof the
 * text went somewhere — which is the half that prevents a double-send, not
 * just the half that enables a retry.
 *
 * A prefix, because the editor normalises what it holds: it splits pasted text
 * into paragraphs, so the whole string rarely compares equal while the opening
 * survives intact.
 */
let lastTypedPrefix = '';
const TYPED_PREFIX_CHARS = 120;

/**
 * Is Gemini generating right now — is its Stop button on screen?
 *
 * Lifted out of the completion check so the send confirmation can ask the same
 * question the same way. Two copies of "is it generating" would be two chances
 * to disagree about a turn, and the completion check is the one that decides
 * when a turn ends. Visibility rather than presence: the button is kept in the
 * DOM and hidden, and layout is sound in a hidden tab (CLAUDE.md, the table of
 * what is and is not throttled).
 */
function stopButtonVisible() {
  const stopBtn = findElement([
    'button[aria-label*="stop" i]',
    'button.stop-generating-button',
  ]);
  if (!stopBtn) return false;
  const rect = stopBtn.getBoundingClientRect();
  const style = window.getComputedStyle(stopBtn);
  return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
}

/**
 * What the composer holds. The one reader (1.73.0): a `<textarea>` (the work
 * account's) keeps its text in `.value` and its innerText is always empty, so a
 * reader without it took every unsent prompt there for an accepted one.
 */
function composerValue(el) {
  if (!el) return '';
  const raw = /^(TEXTAREA|INPUT)$/.test(el.tagName) ? el.value : (el.innerText || el.textContent);
  return String(raw || '').replace(/[\u200B\uFEFF]/g, '').trim();
}

/**
 * Does the composer hold this text: its opening, and nearly all of its length?
 * Letters and digits only, because the editor rewrites whitespace and may draw
 * an emoji as an image. Length, not an exact match, for the same reason.
 */
function composerHoldsText(el, text) {
  const bare = (t) => String(t || '').replace(/[^\p{L}\p{N}]/gu, '');
  const want = bare(text);
  if (!want) return Boolean(composerValue(el));
  const got = bare(composerValue(el));
  return got.includes(want.slice(0, 40)) && got.length >= want.length * 0.9;
}

/**
 * Empty the composer, and say whether it is empty. Gemini restores an unsent
 * draft on load, and text left behind was taken for the prompt having arrived.
 *
 * The selection is set on the box itself: `execCommand('selectAll')` follows
 * the selection rather than the focus, and one that had slipped out of the box
 * selected the whole page and deleted nothing (seen live 2026-11-25).
 */
function clearComposer(input) {
  input.focus();
  if (!composerValue(input)) return true;
  if (/^(TEXTAREA|INPUT)$/.test(input.tagName)) {
    input.select();
  } else {
    const range = document.createRange();
    range.selectNodeContents(input);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  document.execCommand('delete', false, null);
  return !composerValue(input);
}

/** Is the composer still holding the prompt we typed? null when unknowable. */
function composerStillHoldsPrompt() {
  if (!lastTypedPrefix) return null;
  const input = findInputResilient();
  if (!input) return null;
  const text = composerValue(input).replace(/\s+/g, ' ').trim();
  if (!text) return false;
  // Both sides read the same way: the agent's prompts open with a zero-width
  // space, which `composerValue` drops.
  return text.includes(lastTypedPrefix.replace(/[\u200B\uFEFF]/g, '').trim());
}
let responseObserver = null;
let lastResponseText = '';
let responseIdleTimer = null;
let initialResponseCount = 0;
/** The newest reply block before this turn's send, so its footer is never read as this turn's. */
let initialLastReply = null;

function lastModelResponse() {
  const all = document.querySelectorAll('model-response');
  return all.length ? all[all.length - 1] : null;
}

/*
 * Gemini's own "this reply is finished" (#104, read live 2026-11-08): the copy
 * and feedback row under a reply appears only once it is done. On a short
 * reply the Stop button went at 14.74 s, the text kept growing until 15.35 s —
 * which is why a shorter quiet rule once cut replies off — and the row came at
 * 15.99 s. The quiet rule waits ~2 s past the last text on every round; this
 * ends the wait when the page says so. Never on the block that was there before
 * the send, and the quiet rule still runs where the row never comes.
 */
function replyMarkedFinished() {
  const last = lastModelResponse();
  if (!last || last === initialLastReply) return false;
  return Boolean(last.querySelector('message-actions copy-button, message-actions button[aria-label*="copy" i]'));
}

/** How long the text must have been still when the row is there: it lands ~0.6 s after the last text. */
const FINISHED_ROW_QUIET_MS = 250;
let responseStartTime = 0;

/**
 * How long this turn spent in each stage of the browser.
 *
 * The extension has never recorded a *successful* turn's timings — only its
 * failures — so "the connection is slower than it used to be" could not be
 * answered from inside the product. Marks are taken as the turn passes them and
 * sent once, on completion; nothing here waits on anything.
 */
let turnTrace = null;
/**
 * The part of a turn's latency that happens before this tab has the prompt
 * (v6.6, #104 — "could be faster in between turns", which the stages below
 * could not answer: they all start here). `deliver` is the server's send to
 * this script receiving it: the worker, the tab coming forward, the bridge
 * handshake. `round_work` and `round_wait` are the server's reply → send,
 * split into its own time and the person's. Same machine, same wall clock.
 * A number outside ten minutes is a clock jump, not a measurement.
 */
const foldDeliveryIntoTrace = (req, text) => {
  if (!turnTrace) return;
  const sane = (ms) => Number.isFinite(ms) && ms >= 0 && ms < 600_000;
  const deliver = Number(req?.receivedAt) - Number(req?.sentAt);
  if (sane(deliver)) turnTrace.stages.deliver = deliver;
  if (sane(Number(req?.gap?.work))) turnTrace.stages.round_work = Number(req.gap.work);
  if (sane(Number(req?.gap?.wait))) turnTrace.stages.round_wait = Number(req.gap.wait);
  turnTrace.chars = String(text || '').length;
};
const traceStart = () => { turnTrace = { t0: Date.now(), last: Date.now(), stages: {} }; };
const traceMark = (stage) => {
  if (!turnTrace) return;
  const now = Date.now();
  turnTrace.stages[stage] = now - turnTrace.last;
  turnTrace.last = now;
};
let lastActivityTime = 0;
/**
 * How long the reply must stop growing before it counts as settled, and how
 * many consecutive checks must agree. See `quietStreak` for what went wrong
 * with one check and one second.
 */
const RESPONSE_SETTLE_MS = 1500;
const RESPONSE_SETTLE_CHECKS = 2;
/**
 * How many times a reply that ends mid-construct may hold the turn open.
 *
 * Bounded so a reply that genuinely ends on an unclosed backtick is still
 * delivered rather than waiting out the five-minute cap. At the confirming
 * cadence this is a few seconds, which is the length of a code-block render and
 * far short of the model actually stopping.
 */
const UNFINISHED_GRACE_CHECKS = 6;

let activityCheckTimer = null;
/** The in-flight turn's completion check, or null between turns. */
let completionCheck = null;
/** Whether the in-flight turn is one observation short of settled. */
let quietPending = () => false;
let currentRequestData = null;
/**
 * The prompt the running response observer belongs to (v9.9.9, 1.68.0).
 *
 * Every reply, stream chunk and timeout carries its `sendId`, so the server
 * can tell an answer to the prompt it is waiting for from a late one to a
 * prompt it has moved past. Taken when the observer starts, not read from
 * `currentRequestData` at send time: the next inject replaces that while the
 * last observer may still be finishing.
 */
let observedSend = null;
const replyTag = () => ({
  ...(observedSend?.sendId ? { sendId: observedSend.sendId } : {}),
  ...(observedSend?.isSubagent ? { isSubagent: true } : {}),
});
/**
 * How long a prompt waits for a reply still being written before it is typed
 * (v9.9.9). The send button does not exist while Gemini writes, so typing
 * earlier only moved the wait into `waitForSendButton` and its Enter fallback.
 */
const BUSY_COMPOSER_BUDGET_MS = 60000;
let sawGenerating = false;
/**
 * When Gemini was last seen generating (its Stop button visible).
 *
 * The give-up clocks count from here, not from the start of the turn. They
 * used to count from the start, so a turn whose prompt took 46s to type and
 * whose model then *thought* for 36s before writing a word — Gemini Pro does —
 * hit the 45s "nothing scraped" timeout while the Stop button was on screen,
 * and the reply that arrived seconds later was thrown away (2026-10-24 20:59).
 */
let lastBusyAt = 0;

/**
 * Talking to the extension, when the extension may no longer be there.
 *
 * Reloading the extension orphans every content script already running in a
 * page: the page keeps executing this code, but its link to the extension is
 * severed and **`chrome.runtime.sendMessage` throws synchronously** —
 * `Uncaught Error: Extension context invalidated.` A `.catch()` does not catch
 * it, because nothing was ever returned to reject.
 *
 * That is how a reload silently broke a live turn: Gemini answered, the scrape
 * worked, `onResponseComplete` called `sendMessage`, it threw, and the agent
 * sat on "Thinking…" until the five-minute watchdog. Nothing said why.
 *
 * So every call goes through here. When the context is gone we stop the timers
 * and observers this page owns rather than throwing once per tick forever — and
 * the service worker re-injects a fresh copy on startup, which is what actually
 * repairs the tab.
 */
let bridgeInvalidated = false;
const onInvalidated = [];

/** The id disappears the moment this context is orphaned. */
function bridgeAlive() {
  try {
    return !bridgeInvalidated && Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

function invalidate() {
  if (bridgeInvalidated) return;
  bridgeInvalidated = true;
  // `console.info`, not `console.warn`, and the level is the whole point.
  //
  // Chrome's extension **Errors** panel collects `warn` and `error` from content
  // scripts, so warning here put a routine, expected, self-repairing event in a
  // list labelled Errors — one entry per open model tab, persisting until
  // someone clears it. It was reported twice as "is this a problem?", which is
  // the answer: the message was fine and the level was making it look like a
  // fault.
  //
  // Expected, because reloading the extension orphans every content script by
  // definition. Self-repairing, because `reinjectModelTabs()` runs on every
  // service-worker start and injects a fresh copy. Once, because
  // `bridgeInvalidated` guards it and the nudge timer is cleared below.
  //
  // Still logged, because "why did the agent go quiet?" is a real question and
  // this is its answer — it just belongs in the console for whoever is looking,
  // not in an alarm list for everyone who ever pressed Reload.
  console.info('[Agent CLI] Extension was reloaded; this content script is orphaned. '
    + 'A fresh one is injected on the extension\'s next start, or reload this tab.');
  for (const stop of onInvalidated) {
    try { stop(); } catch {}
  }
}

/*
 * Take over from a copy already in this page.
 *
 * The isolated world persists across injections, so a previous bridge may
 * still be observing the DOM and running timers. Its `chrome.runtime.id` is
 * already gone — `bridgeAlive()` knows — but nothing had told it to stop, so
 * it kept ticking until something happened to call `safeSend`.
 *
 * Calling the previous `invalidate` here runs its `onInvalidated` hooks
 * immediately: observers disconnected, timers cleared. Then we register ours
 * for whoever replaces us. Order matters — stop the old one before overwriting
 * the handle, or it can never be reached again.
 */
try { window.__agentBridgeStop?.(); } catch { /* an orphan that cannot stop is still stopped */ }
window.__agentBridgeStop = invalidate;

/** Send, or quietly give up. Never throws, never rejects. */
function safeSend(message) {
  if (!bridgeAlive()) { invalidate(); return Promise.resolve(undefined); }
  try {
    const p = chrome.runtime.sendMessage(message);
    return p && typeof p.catch === 'function' ? p.catch(() => undefined) : Promise.resolve(undefined);
  } catch (err) {
    if (/context invalidated/i.test(err?.message || '')) invalidate();
    return Promise.resolve(undefined);
  }
}

// ── DOM Helpers ─────────────────────────────────────────────────────

/**
 * Try multiple selectors and return the first match.
 */
function findElement(selectorList) {
  for (const selector of selectorList) {
    let el = document.querySelector(selector);
    if (el) return el;
  }
  return null;
}

/**
 * Finding the page's furniture when the selectors stop matching.
 *
 * 22 selectors in 6 ladders, against a page Google redesigns without warning.
 * When a ladder misses, `describeScrapeFailure` writes a good error and the turn
 * is lost — and every turn stays lost until someone notices and ships a new
 * selector. The element is usually still there and still findable by *what it
 * is*, which is slower than a selector and far better than a dead turn.
 *
 * The rule learned building the mode picker's fallback: **a fallback that cannot
 * fire is worse than none**, because the ladder looks like it has a safety net.
 * Each of these was checked against gemini.google.com with the real ladder
 * disabled, and each is reported when it fires — a recovery is still news, and
 * `/logs extension` is where you would find out that the DOM moved.
 */

/**
 * The send button, looked for outwards from the composer (1.73.0).
 *
 * It was the first button in the document whose label contained "send" or
 * "submit", so "Send feedback" earlier in the page was clicked instead. Nearest
 * the composer wins; outside it only a name that can mean nothing else does.
 *
 * Rendered means `display`, never opacity or box size: a hidden tab's
 * animations do not run, and a button fading in would stay invisible there.
 */
function findSendButton(input = findInputResilient()) {
  const usable = (el) => {
    const b = el.closest('button') || el;
    if (b.checkVisibility && !b.checkVisibility()) return null;
    const label = b.getAttribute('aria-label') || '';
    if (/feedback|report|share|e-?mail|stop|cancel|resend/i.test(label)) return null;
    // A reply's own controls, or a dialog the composer is not inside.
    const scope = b.closest('model-response, user-query, [role="dialog"]');
    return scope && !(input && scope.contains(input)) ? null : b;
  };
  const search = (root, accept = () => true) => {
    for (const selector of SELECTORS.sendButton) {
      for (const el of root.querySelectorAll(selector)) {
        const b = usable(el);
        if (b && accept(b)) return b;
      }
    }
    return null;
  };

  let node = input?.parentElement;
  for (let level = 0; node && level < 8; level += 1) {
    if (node === document.body || node === document.documentElement) break;
    const hit = search(node);
    if (hit) return hit;
    node = node.parentElement;
  }
  return search(document, (b) => (
    /^(send|submit)( (message|prompt))?$/i.test((b.getAttribute('aria-label') || '').trim())
    || b.matches('.send-button, [data-test-id="send-button"]')
  ));
}

/** Visible, and big enough to be the thing rather than a decoration. */
function isVisible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

const area = (el) => {
  const r = el.getBoundingClientRect();
  return r.width * r.height;
};

/**
 * The prompt box: the largest visible editable region on the page.
 *
 * Gemini's is a Quill editor, so it is a `contenteditable` div rather than a
 * textarea, and any rename of its classes leaves that unchanged. Size is what
 * separates it from the small editable bits a chat page collects — a rename
 * box, an inline edit on a previous turn.
 */
function findInputStructurally() {
  const candidates = [...document.querySelectorAll('[contenteditable="true"], textarea')]
    .filter(isVisible);
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => area(b) - area(a))[0];
}

/**
 * Send: the control that appears when there is something to send.
 *
 * Neither position nor `type` identifies it. Measured on gemini.google.com with
 * the composer focused and text in it, the nearest enabled buttons to the prompt
 * box are the **mode picker** (37px) and **Dictate** (122px) before send ever
 * shows at 163px — and `type` reads `submit` on Dictate, Upload & tools,
 * Temporary chat, Settings and Close sidebar alike. A first attempt at this
 * selected the microphone, because the exclusion list said `mic|voice|record`
 * and the label is "Dictate".
 *
 * What does identify it is behaviour rather than appearance: **send is the
 * button that was not available before the prompt had text and is after.**
 * Measured, with the box emptied and then one character inserted: ten enabled
 * buttons became eleven, and the one that appeared was "Send message". Nothing
 * else on the page reacts to the composer having content.
 *
 * That survives a rename, a reskin and a move, which is the whole point — and
 * it degrades to *nothing* rather than to the wrong button, because if no
 * button appeared there is no candidate to pick.
 */
function enabledButtons() {
  return new Set([...document.querySelectorAll('button')].filter((b) => {
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    const rect = b.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = window.getComputedStyle(b);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }));
}

/**
 * @param {Set<Element>} before  enabled buttons as they were before typing
 * @param {Element} input        the prompt box, for the tie-break
 */
/**
 * Controls this must never return, however the page churns.
 *
 * **It clicked the microphone.** Reported with two screenshots on 2026-09-26:
 * the dictation waveform running, a stop button where send had been, and the
 * prompt still sitting in the composer unsent — and it stays that way until
 * dictation is stopped by hand. `/logs extension` had been saying so since
 * 11:22 that morning, twice, in as many words:
 *
 *     SELECTORS.sendButton matched nothing; found
 *     <button aria-label="Dictate (⌘⇧D)"> by shape instead.
 *
 * "Appeared after the text did" is a good signal and it is not a sufficient
 * one. The composer re-renders while Angular settles, so a control that was
 * always there can arrive as a *new node* and read as having appeared — and
 * with the real send button not yet mounted it is then the only candidate.
 *
 * `findModelTriggerStructurally` has had a veto like this since it was
 * written, for the same reason, and this function was left without one.
 * Matched on the label because that is what the page gives us; a send button
 * has never been called any of these.
 */
// `expand` / `fullscreen`: "Expand input to Fullscreen" appears exactly when
// a long prompt goes in, so it passes "appeared after the text" — picked on
// 09-27 and on the work laptop 10-23.
// The icons (1.73.0) for a page whose labels the words above do not cover —
// another language, or a narrower layout: Upload is `plus`, Dictate `mic`, the
// mode picker `keyboard_arrow_down`. Reported: Upload clicked on the work laptop
// with Chrome's vertical tabs on.
const NOT_THE_SEND_BUTTON = /\bplus\b|\badd\b|\bmic\b|keyboard_arrow|arrow_drop|attach|tune|more_vert|dictate|microphone|\bmic\b|voice|speech|listen|attach|upload|file|image|photo|camera|canvas|research|settings|menu|more|close|open|toggle|sidebar|cancel|stop|expand|collapse|full\s*screen|minimi[sz]e|maximi[sz]e/i;

/**
 * @param {Set<Element>} before  enabled buttons as they were before typing
 * @param {Element} input        the prompt box, for the tie-break
 */
function findSendButtonStructurally(before, input) {
  if (!before) return null;

  const vetoed = (b) => NOT_THE_SEND_BUTTON.test(
    `${b.getAttribute('aria-label') || ''} ${b.getAttribute('data-test-id') || ''} `
    + `${b.querySelector('mat-icon')?.getAttribute('data-mat-icon-name') || ''}`,
  );

  let appeared = [...enabledButtons()].filter((b) => !before.has(b) && !vetoed(b));

  /*
   * **And it has to be in the composer.**
   *
   * The veto above is a denylist, so it is only ever as good as its list — a
   * test of every control the live page offers found `Temporary chat` walking
   * straight through it, and that one lives in the sidebar. Anything in the
   * page can churn and look new; only a handful of things are in the box you
   * are typing into.
   *
   * So the candidates are narrowed to the input's own subtree first, walking
   * up until an ancestor contains one. That is exactly what
   * `findModelTriggerStructurally` does to find the mode picker, and for the
   * same reason: containment is a fact about the page, where a name is a
   * guess about the page's vocabulary.
   *
   * Falls back to the unnarrowed list when there is no input to walk from —
   * the veto still applies, and half a signal beats none.
   */
  if (input && appeared.length > 0) {
    let narrowed = false;
    let node = input;
    for (let level = 0; node && level < 8; level += 1) {
      /*
       * Never `body`, and never the root.
       *
       * Walk up far enough and *everything* is contained, so the walk finds a
       * sidebar button as readily as a composer one and containment stops
       * meaning anything. The regions of a page are siblings, so an ancestor
       * that holds both the prompt box and the navigation is already past the
       * composer — stopping short of it is what keeps this a statement about
       * the composer rather than about the document.
       */
      if (node === document.body || node === document.documentElement) break;
      const inside = appeared.filter((b) => node.contains(b));
      if (inside.length > 0) { appeared = inside; narrowed = true; break; }
      node = node.parentElement;
    }

    /*
     * Nothing in the composer, so there is no candidate — not "fall back to
     * whatever was left".
     *
     * Leaving the unnarrowed list in place here was the first version of this,
     * and it defeated the whole check: a lone sidebar button that had churned
     * was still the only entry, so it was returned exactly as before. The
     * containment test has to be able to say *no*, or it is not a test.
     */
    if (!narrowed) return null;
  }

  if (appeared.length === 0) return null;
  if (appeared.length === 1) return appeared[0];

  // More than one reacted to the text. Proximity is a poor signal on its own but
  // an acceptable tie-break between buttons that all passed the real test.
  if (!input) return null;
  const from = input.getBoundingClientRect();
  return appeared
    .map((b) => {
      const r = b.getBoundingClientRect();
      return { b, d: Math.hypot(r.left - from.right, r.top - from.bottom) };
    })
    .sort((a, b) => a.d - b.d)[0].b;
}

/**
 * Tell the server the ladder missed but the page was still usable.
 *
 * Not silent: a selector that has drifted is a bug with a deadline, and the only
 * warning is that a fallback had to do the work. The bridge lifts `[stage]` out
 * of the message into `op`, so this reads as `selector_drift` in
 * `/logs extension` rather than as noise.
 */
function reportDrift(what, found) {
  const describe = (el) => {
    if (!el) return 'nothing';
    const label = el.getAttribute('aria-label');
    return `<${el.tagName.toLowerCase()}${label ? ` aria-label="${label}"` : ''}${el.className && typeof el.className === 'string' ? ` class="${el.className.split(' ').slice(0, 2).join(' ')}"` : ''}>`;
  };
  safeSend({
    type: 'error',
    payload: {
      op: 'selector_drift',
      message: `[selector_drift] SELECTORS.${what} matched nothing; found ${describe(found)} by shape instead. `
        + 'The turn continued — update the selector before it stops working.',
    },
  });
}

/** The ladder, then the shape, then give up — and say which happened. */
function findInputResilient() {
  const byLadder = findElement(SELECTORS.inputField);
  if (byLadder) return byLadder;
  const byShape = findInputStructurally();
  if (byShape) reportDrift('inputField', byShape);
  return byShape;
}


/**
 * Get the current number of response blocks in the DOM.
 */
function getResponseCount() {
  for (const selector of SELECTORS.responseMessage) {
    const els = document.querySelectorAll(selector);
    if (els.length > 0) return els.length;
  }
  return 0;
}

// ── Prompt Injection ────────────────────────────────────────────────

/**
 * Inject a prompt into Gemini's input field and send it.
 */
async function injectPrompt(text, { thinking = null } = {}) {
  if (isInjecting) {
    console.warn('[Gemini Bridge] Already injecting a prompt');
    lastInjectError = 'the tab was still typing the previous prompt';
    return false;
  }

  isInjecting = true;
  /*
   * A switch still running owns its menu, so let it finish first.
   *
   * Otherwise the cleanup below takes the switch's open menu for an abandoned
   * one and closes it mid-switch — which is how a subagent came to run on Pro.
   * `isInjecting` is already set, so nothing *new* can start while we wait;
   * this only lets what was already running land. See `trackPicker`.
   */
  const pickerWaitStart = Date.now();
  const waitedForPicker = await waitForPickerIdle();
  const pickerWaitMs = Date.now() - pickerWaitStart;
  /*
   * Before `traceStart`, so a stuck menu is not charged to `find_input`.
   *
   * Set `isInjecting` first: dismissing dispatches a key event, and a
   * `discover_models` or `switch_model` arriving in that window must see a busy
   * composer and defer rather than re-open the menu we are closing.
   */
  dismissStuckMenu();
  // The thinking level the agent asked for (1.65.0), before the clock starts so
  // a menu opened here is not charged to `find_input`.
  const thinkingStart = Date.now();
  await applyThinking(thinking);
  const thinkingMs = Date.now() - thinkingStart;
  /*
   * A reply still being written (v9.9.9): wait for it, on the DOM's clock.
   * The server now stops a reply it no longer wants, so this is usually short;
   * typing under it found no send button and waited 30 s, then pressed Enter.
   */
  let busyMs = 0;
  if (stopButtonVisible()) {
    const busyStart = Date.now();
    await waitForDom(() => (injectStopped || !stopButtonVisible() ? true : null), BUSY_COMPOSER_BUDGET_MS);
    busyMs = Date.now() - busyStart;
  }
  traceStart();
  if (busyMs && turnTrace) turnTrace.stages.busy_wait = busyMs;
  if (thinking && thinkingMs > 50 && turnTrace) turnTrace.stages.thinking = thinkingMs;
  // Its own stage, only when it happened: a subagent turn waiting on its
  // model switch is normal, and folding the wait into `find_input` would send
  // the next reader after a selector that is fine.
  if (waitedForPicker && turnTrace) turnTrace.stages.picker_wait = pickerWaitMs;
  foldDeliveryIntoTrace(currentRequestData, text);
  // Without the images: they never sit in the composer as text.
  lastTypedPrefix = String(text || '').replace(/<image_data>[\s\S]*?<\/image_data>/g, '').replace(/\s+/g, ' ').trim().slice(0, TYPED_PREFIX_CHARS);

  // What was clickable before the prompt had anything in it. Send is whatever is
  // clickable afterwards and was not — see findSendButtonStructurally.
  const buttonsBeforeText = enabledButtons();

  try {
    if (injectStopped) return 'cancelled';
    // The ladder first, then the shape — a redesigned class name should
    // cost a log line, not the turn.
    const input = findInputResilient();
    if (!input) {
      throw new Error('[find_input] Could not find the Gemini input field — the editor selector has probably changed');
    }
    traceMark('find_input');
    // Whether the tab was in front while typing (#104): a hidden tab is where
    // page work is slowest, and nothing recorded it.
    if (turnTrace) turnTrace.hidden = Boolean(document.hidden);

    // Record how many responses exist BEFORE we send
    initialResponseCount = getResponseCount();
    initialLastReply = lastModelResponse();

    // Text left behind would read as the prompt having arrived.
    if (!clearComposer(input)
      && !(await waitForDom(() => (clearComposer(input) ? true : null), CLEAR_BUDGET_MS))) {
      throw new Error('[clear_composer] The composer still holds other text — nothing was typed');
    }

    /*
     * Images go in first, on a paste of their own; the text follows on the
     * path every prompt takes.
     *
     * They were one paste event carrying both, and Gemini stopped taking pasted
     * text around 2026-09-25 (see below). So the text never landed, and because
     * an image was in the event the code waited out the whole
     * `PASTE_LAND_BUDGET_MS` for it before inserting it directly — five seconds
     * on every image turn, seen as "a good lag between the image paste and the
     * prompt paste" (reported 2026-10-26). Apart, the image paste is the page's
     * to take, and the text is never waited for unless something claims it.
     *
     * Every `<image_data>` block is taken, not only the first: a prompt can carry
     * `[Image #1]` and `[Image #2]`, and a block left behind would be pasted
     * into the chat as a wall of base64.
     */
    const IMAGE_BLOCK = /<image_data>\n(data:image\/[^;]+;base64,[^\n]+)\n<\/image_data>\n?/g;
    const dataUrls = [...text.matchAll(IMAGE_BLOCK)].map((m) => m[1]);
    text = text.replace(IMAGE_BLOCK, '').trim();
    let hasImage = false;

    if (dataUrls.length) {
      const images = new DataTransfer();
      for (const [i, dataUrl] of dataUrls.entries()) {
        try {
          const blob = await (await fetch(dataUrl)).blob();
          const ext = blob.type.split('/')[1] || 'png';
          images.items.add(new File([blob], `image-${i + 1}.${ext}`, { type: blob.type }));
          console.log(`[Gemini Bridge] Attached image ${i + 1}: ${Math.round(blob.size / 1024)}KB`);
        } catch (err) {
          console.error('[Gemini Bridge] Failed to convert image data URL to Blob', err);
        }
      }
      if (images.items.length) {
        input.focus();
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: images, bubbles: true, cancelable: true }));
        hasImage = true;
      }
    }

    const dataTransfer = new DataTransfer();
    if (text) {
      dataTransfer.setData('text/plain', text);
    }

    const pasteEvent = new ClipboardEvent('paste', {
      clipboardData: dataTransfer,
      bubbles: true,
      cancelable: true
    });

    // Focus before pasting
    input.focus();
    const pasteClaimed = text ? !input.dispatchEvent(pasteEvent) : false;

    /*
     * `preventDefault()` is not evidence that the text arrived.
     *
     * This was `const pasteHandled = !input.dispatchEvent(pasteEvent)` — true
     * whenever *somebody* called `preventDefault`. Gemini's editor always does:
     * it takes the paste and inserts the text itself, on a later tick. So the
     * flag meant "a handler ran", and the `insertText` fallback was skipped on
     * exactly the runs where that handler ran and then lost the text — a
     * composer re-mounted mid-paste, a paste landing during navigation. The
     * editor stayed empty and nothing tried again.
     *
     * Reported from use: *"the prompt is pasted on the searchbar but the send
     * is not clicked, I manually click"*.
     *
     * Measured against the live page, 2026-09-24: Gemini renders
     * `button[aria-label="Send message"]` **only once the composer has
     * content** — 0 matches on an empty composer, 1 with text. So
     * `send button found: false` in `resend_unsubmitted` was never a stale
     * selector. It was this: an empty composer, correctly reporting that there
     * is no send button, after a paste that was "handled" and dropped. The
     * turn then spent `waitForSendButton`'s full 30s budget waiting for a
     * control that cannot exist until the text does.
     *
     * The composer's own contents answer it directly, and are the same thing
     * the button is keyed on. Polled rather than read once, because Quill
     * inserts asynchronously and reading immediately would see empty and paste
     * a second copy — which is the opposite failure and a worse one, since a
     * doubled system prompt is what trips Gemini's repetition filters.
     *
     * `!text` counts as landed so the image-only path is untouched: there the
     * composer legitimately holds nothing and the button is enabled by the
     * attachment.
     */
    const composerText = () => composerValue(input);
    /*
     * Waited for on the DOM's clock, not a page timer's.
     *
     * This was twelve `setTimeout(…, 50)` sleeps — 600ms nominal. Gemini inserts
     * a paste on a later tick, so the first look almost always finds the
     * composer empty and sleeps, and in a hidden tab a page timer delivers about
     * **2%** of its ticks (CLAUDE.md's measured table). So "50ms" was roughly a
     * second: the `type` stage went from a **27ms** median over 376 turns to
     * **994ms** on 09-27, one second added to every round trip of every turn,
     * and one turn-0 paste took **22 seconds** to be noticed.
     *
     * The paste landing is a DOM mutation, so a MutationObserver sees it the
     * moment it happens. The budget can therefore be generous at no cost: it is
     * only ever spent when the paste really did not land, and giving up too
     * early is the worse error — the fallback below inserts the text a second
     * time, and a paste that then lands late leaves two copies of the prompt.
     */
    /*
     * **But a paste nobody claimed will never land, so do not wait for it.**
     *
     * The comment above is right that a claim is not evidence of arrival. The
     * converse is a fact, not a guess: a browser does nothing by default with
     * an untrusted paste event, so if no handler called `preventDefault`, no
     * code is going to insert this text later — and inserting now cannot leave
     * a second copy.
     *
     * Gemini's composer stopped claiming the paste around 2026-09-25 (checked
     * on the live page 10-24: `defaultPrevented` false, nothing lands, and
     * `insertText` puts 34,615 characters in exactly, one paragraph per line,
     * in 1.2 s). The work account's composer is a `<textarea>`, which never
     * claimed it. Either way every prompt waited out the whole 5 s budget
     * first: the `type` stage went from ~30 ms to a 6.5 s median, every round
     * trip of every turn.
     *
     * Images no longer wait here: they are pasted on their own above, so the
     * text is waited for exactly when something claimed it.
     */
    let landed = !text || Boolean(composerText());
    // Which path typed it, for #104: `pasted` at once, `pasted_late` after a
    // claimed paste was waited for, `inserted` by the fallback.
    let typedBy = landed ? 'pasted' : '';
    if (!landed && pasteClaimed) {
      landed = Boolean(await waitForDom(() => (composerText() ? true : null), PASTE_LAND_BUDGET_MS));
      if (landed) typedBy = 'pasted_late';
    }
    if (turnTrace && text) {
      turnTrace.typed = landed ? typedBy : 'inserted';
      turnTrace.lines = String(text).split('\n').length;
    }

    if (!landed && text) {
      console.warn('[Gemini Bridge] [type] paste left the composer empty; inserting directly');
      input.focus(); // Re-focus to prevent selection loss
      document.execCommand('insertText', false, text);
      // The editor can drop what was inserted a moment later, all but its first
      // line. Returns early when it does; the check before send decides.
      if (input.tagName !== 'TEXTAREA') {
        await waitForDom(() => (composerHoldsText(input, text) ? null : true), INSERT_SETTLE_MS);
      }
    }

    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));

    // Wait for the send button to become enabled (Gemini validates input and uploads images)
    // Extra wait for image upload to complete if we pasted an image
    if (hasImage) {
      console.log('[Gemini Bridge] Waiting extra time for image upload to complete...');
      await new Promise(r => setTimeout(r, 1500));
    }

    // Wait for the send button to become enabled (Gemini validates input and uploads images)
    traceMark('type');

    // Stopped while it was being typed: take it back out, send nothing.
    if (injectStopped) {
      clearComposer(input);
      return 'cancelled';
    }

    let sendBtn = await waitForSendButton(input, 30000, buttonsBeforeText);

    /*
     * The prompt, not just some text (1.73.0): a truncated prompt used to be
     * sent as if it were whole. Typed again once, then an honest failure.
     * Empty is left alone: the text was there, so someone sent it, and typing
     * it again would ask twice.
     */
    const partial = () => Boolean(text && composerText() && !composerHoldsText(input, text));
    if (sendBtn && sendBtn !== 'submitted' && partial()) {
      await waitForDom(() => (partial() ? null : true), INSERT_SETTLE_MS);
      if (partial()) {
        if (clearComposer(input)) {
          document.execCommand('insertText', false, text);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await waitForDom(() => (partial() ? true : null), INSERT_SETTLE_MS);
        }
        if (!composerHoldsText(input, text)) {
          throw new Error('[prompt_partial] The composer does not hold the whole prompt — it was not sent');
        }
        safeSend({
          type: 'error',
          payload: {
            op: 'prompt_retyped',
            stage: 'type',
            level: 'notice',
            message: '[prompt_retyped] the composer held part of the prompt; typed it again before sending',
          },
        });
      }
      if (injectStopped) {
        clearComposer(input);
        return 'cancelled';
      }
      sendBtn = await waitForSendButton(input, 30000, buttonsBeforeText);
    }

    if (sendBtn === 'submitted') {
      console.log('[Gemini Bridge] Proceeding since prompt was manually submitted.');
    } else if (sendBtn) {
      sendBtn.click();
      traceMark('send');
      console.log('[Gemini Bridge] Send button clicked');
      // A click is a claim; the composer clearing is the observation.
      await confirmSend(sendBtn);
      traceMark('accepted');
    } else {
      // Fallback 1: Try submitting the closest form
      const form = input.closest('form');
      if (form) {
        try { form.requestSubmit(); console.log('[Gemini Bridge] Form submitted via fallback'); }
        catch { /* requestSubmit not supported */ }
      }

      // Fallback 2: Dispatch Enter key
      console.warn('[Gemini Bridge] Send button not found or still disabled, pressing Enter as last resort');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      
      // Wait a moment to see if the fallbacks worked by checking if input cleared
      await new Promise(r => setTimeout(r, 1000));
      if (composerText()) {
        throw new Error("[send_button] Send button never became active — an image upload may be stuck, or the button selector has changed");
      }
    }

    // Start watching for the response
    startResponseObserver();
    /*
     * Gemini has the prompt (v9.9.9). The server's two-minute silence clock
     * starts again from here, so the queue, the picker and typing a long
     * prompt into a hidden tab are no longer charged to Gemini's silence.
     */
    if (observedSend?.sendId) {
      safeSend({
        type: 'gemini_response_stream',
        payload: { content: '', complete: false, accepted: true, ...replyTag() },
      }).catch(() => {});
    }

    return true;
  } catch (err) {
    console.error('[Gemini Bridge] Injection failed:', err);
    lastInjectError = err?.message || null;
    return false;
  } finally {
    isInjecting = false;
    /*
     * The composer is free again, so what was turned away can run.
     *
     * A switch goes first. If both are pending the switch changes the very
     * thing a discovery reports, so reading before switching publishes a list
     * that is about to be wrong — and the server compares that list against the
     * rung to decide whether to warn about a mismatch. `selectModelByLabel`
     * returns the options it already had in hand from its own menu open, so the
     * switch answers the discovery too and there is no second menu.
     */
    if (pendingSwitch) {
      const label = pendingSwitch;
      pendingSwitch = null;
      pendingDiscover = false; // answered by the switch's own read
      runSwitchModel(label);
    } else if (pendingDiscover) {
      pendingDiscover = false;
      readModelOptions()
        .then((models) => safeSend({ type: 'model_options', payload: { models } }))
        .catch((err) => safeSend({
          type: 'error',
          payload: { op: 'discover_models', message: err.message },
        }));
    }
  }
}

/**
 * Did Gemini take the prompt? Evidence, not the click.
 *
 * `sendBtn.click()` was followed by `traceMark('send')` and nothing else — so a
 * click that did not submit was recorded as a send, and the turn then waited on
 * a reply to a prompt still sitting in the composer. Reported with a
 * screenshot: tool results pasted, the send button lit, nothing sent, and no
 * retry until the prompt was sent by hand.
 *
 * Why a click is swallowed is **not established**, and this is written so that
 * it does not need to be. The traces cannot tell a swallowed click from a slow
 * model: both are a fast `send` followed by a long silence, and 09-17 had 18 of
 * those before the change most likely to blame was made. What *is* observable
 * is the outcome. Gemini clears the composer the moment it accepts a prompt, so
 * our text still sitting there proves the submit did not happen, whatever the
 * reason — and the Stop button, or a new response block, proves it did.
 *
 * Three rules keep this from becoming the double-send it guards against:
 *
 *   - **Retry only on proof it was not sent.** `composerStillHoldsPrompt()`
 *     answers null when it cannot tell — the composer re-mounted, say — and
 *     null counts as accepted. Uncertainty never earns a second click.
 *   - **Any sign of generation ends it.** A Stop button or a new response block
 *     means the prompt is in, even if the composer has not cleared yet.
 *   - **Bounded.** Two retries, then an honest failure (`[send_unconfirmed]`),
 *     which the worker's repair ladder answers by typing the prompt again into
 *     a cleared composer — correct precisely because it never went.
 *
 * Clocked by `waitForDom`, not a page timer: the composer clearing, the Stop
 * button appearing and a response block arriving are all DOM mutations, and a
 * MutationObserver runs at full rate in a hidden tab where `setTimeout` does
 * not. Every retry is logged, because how often this fires is the number that
 * says whether the swallowed click is real and how common — the thing nobody
 * could measure before.
 */
const SEND_CONFIRM_MS = 2500;
const SEND_RETRIES = 2;

function sendAccepted() {
  return composerStillHoldsPrompt() !== true
    || stopButtonVisible()
    || getResponseCount() > initialResponseCount;
}

async function confirmSend(clicked) {
  for (let attempt = 0; attempt <= SEND_RETRIES; attempt += 1) {
    if (await waitForDom(() => (sendAccepted() ? true : null), SEND_CONFIRM_MS)) {
      if (attempt > 0) {
        safeSend({
          type: 'error',
          payload: {
            op: 'send_retried',
            stage: 'send',
            // The turn went ahead, so there is nothing to act on now; the rate
            // over days is what is worth reading.
            level: 'notice',
            message: `[send_retried] the first click did not submit; retry ${attempt} did`,
          },
        });
      }
      return attempt;
    }
    if (attempt === SEND_RETRIES) break;

    // The element can be replaced between renders, so find it again rather than
    // clicking a node that may no longer be in the page. The ladder only — never
    // the structural fallback, which is the path that once found the microphone.
    const again = findSendButton() || (clicked?.isConnected ? clicked : null);
    const enabled = again && !(again.disabled || again.getAttribute('aria-disabled') === 'true');
    if (enabled) {
      again.click();
    } else {
      const input = findInputResilient();
      if (input) {
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true,
        }));
      }
    }
  }
  throw new Error(`[send_unconfirmed] clicked send ${SEND_RETRIES + 1} times and the prompt is still in the composer`);
}

/**
 * Wait for the send button to appear and become enabled.
 * Polls every 200ms up to maxWait ms.
 */
function waitForSendButton(input, maxWait = 30000, buttonsBeforeText = null) {
  return new Promise((done) => {
    const startTime = Date.now();
    let settled = false;
    let observer = null;
    let graceTimer = null;
    let backstop = null;
    const resolve = (value) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      clearTimeout(graceTimer);
      clearTimeout(backstop);
      done(value);
    };

    /*
     * Has the composer ever actually held our text?
     *
     * The empty-composer test below means "the user pressed send themselves",
     * and that reading is only valid once the text has been seen there. Before
     * it, an empty composer means the paste has not been processed yet — which
     * is the race the old unconditional 500ms delay was there to avoid, at the
     * cost of 500ms on **every round of every turn**.
     *
     * Tracking it is the readiness check that sleep was standing in for, and it
     * is strictly safer: the sleep was a guess that 500ms is enough, and this
     * cannot be wrong in either direction.
     */
    let sawText = false;

    function check() {
      if (settled) return;
      const empty = !composerValue(input);
      if (!empty) sawText = true;
      // If the user manually clicked send, the input clears! We can stop waiting.
      if (sawText && empty) {
        console.log('[Gemini Bridge] Detected manual submission (input cleared).');
        resolve('submitted');
        return;
      }

      const btn = findSendButton(input);

      /*
       * The ladder found nothing. Ask which control the text brought with it —
       * **but not yet.**
       *
       * This fallback exists for a *changed selector*, which is a permanent
       * condition: if the ladder is going to match, it matches on the first
       * check. Running the fallback immediately meant it also covered "the
       * button has not rendered yet", which is a transient one — and in that
       * window the real send button does not exist, so the only candidates are
       * whatever the composer churned while Angular settled.
       *
       * That is how it came to click the microphone (see
       * `NOT_THE_SEND_BUTTON`). The veto makes that specific mistake
       * impossible; this makes the whole class unlikely, by letting the page
       * finish before concluding the page has changed.
       *
       * Measured against the live composer: `aria-label="Send message"` mounts
       * within a few hundred milliseconds of the text landing, and the ladder
       * matches it. A second is several times that and still a twentieth of
       * this function's budget.
       */
      const ladderHadAChance = Date.now() - startTime >= SEND_LADDER_GRACE_MS;
      if (!btn && buttonsBeforeText && ladderHadAChance) {
        const byShape = findSendButtonStructurally(buttonsBeforeText, input);
        if (byShape) {
          reportDrift('sendButton', byShape);
          resolve(byShape);
          return;
        }
      }

      if (btn) {
        // Check if button is visually enabled (not disabled, not aria-disabled)
        const isDisabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true';
        if (!isDisabled) {
          resolve(btn);
          return;
        }
      }

      if (Date.now() - startTime >= maxWait) {
        console.warn(`[Gemini Bridge] Timed out waiting for send button after ${maxWait}ms`);
        // Time's up — return null because the button is still disabled
        resolve(null);
        return;
      }
    }

    /*
     * Driven by the page changing, not by a timer.
     *
     * This polled with `setTimeout(check, 60)` against a 30s wall-clock
     * deadline — and in a hidden tab a page timer collapses to about one tick
     * a minute (CLAUDE.md's measured table). The first check runs before Gemini
     * has rendered the send button, which only appears once the composer holds
     * text; the *next* check arrived after the deadline had passed and gave up,
     * with the button sitting right there. That is one way a prompt ends up
     * pasted and never sent.
     *
     * Everything this waits for — the button rendering, its `disabled` or
     * `aria-disabled` flipping, the composer emptying on a manual send — is a
     * DOM mutation, and a MutationObserver is not throttled. Two timers remain,
     * each for something no mutation announces: the structural fallback only
     * becomes eligible after `SEND_LADDER_GRACE_MS`, which a quiet page would
     * otherwise never re-check after; and the backstop, which only settles the
     * promise when the answer is already "no".
     *
     * The first check is still a direct call, so a button that is already there
     * costs nothing — the reason the old 500ms sleep went on 2026-09-20.
     */
    observer = new MutationObserver(check);
    observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, characterData: true,
    });
    graceTimer = setTimeout(check, SEND_LADDER_GRACE_MS);
    backstop = setTimeout(() => { check(); resolve(null); }, maxWait);
    check();
  });
}

// ── Response Extraction ─────────────────────────────────────────────

/**
 * Start observing for Gemini's response.
 */
function startResponseObserver() {
  stopResponseObserver();
  observedSend = {
    sendId: currentRequestData?.sendId || null,
    isSubagent: Boolean(currentRequestData?.isSubagent),
  };
  lastResponseText = '';
  responseStartTime = Date.now();
  lastActivityTime = Date.now();
  sawGenerating = false;
  lastBusyAt = Date.now();

  let lastStreamedText = '';
  let streamingUpdateTimer = null;
  /**
   * Consecutive checks that saw no Stop button.
   *
   * One sample was enough to end the turn, and that was only safe while the
   * check was being throttled to roughly once a minute in a hidden tab — a
   * transient gap was almost never *sampled*. Now the service worker drives
   * this on a reliable 2s cadence, so those gaps get caught, and a reply was
   * truncated mid-token ("output a single `") while Gemini was still writing.
   *
   * Gemini pauses longer than a second between sections, and the Stop button
   * is absent for a moment while the composer re-renders. Either alone looks
   * exactly like "finished". Requiring the condition to hold across two
   * consecutive checks costs a couple of seconds at the end of a turn and
   * makes both transients unrepresentable.
   */
  let quietStreak = 0;
  let unfinishedHolds = 0;
  // Read by the `tick_completion` reply so the worker can come back quickly
  // for the confirming observation instead of waiting out a whole interval.
  quietPending = () => quietStreak > 0 && quietStreak < RESPONSE_SETTLE_CHECKS;

  responseObserver = new MutationObserver((mutations) => {
    /*
     * When generation really started (v7.2, #104). The completion check skips
     * its first 3 s and runs on a 2 s tick, so `generating_start` could never
     * read below ~4 s and looked like a fixed delay in 20 of 29 traces. The
     * observer runs at full rate, so it marks it here; measurement only — the
     * resend decision still reads `sawGenerating` from the check, as before.
     */
    if (turnTrace && !turnTrace.stages.generating_start && stopButtonVisible()) {
      traceMark('generating_start');
    }
    // Only process if a NEW response element has appeared
    const currentCount = getResponseCount();
    if (currentCount <= initialResponseCount) {
      return; // Still waiting for Gemini to start replying
    }

    const currentResponse = extractLatestResponse();
    // The finished row landing is a mutation: look now, not on the next 2 s tick.
    if (lastResponseText && currentResponse === lastResponseText && replyMarkedFinished()) {
      queueMicrotask(() => completionCheck?.());
    }

    if (currentResponse && currentResponse !== lastResponseText) {
      /**
       * The first text Gemini actually produced.
       *
       * This was marked in `startResponseObserver`, one line after the send —
       * so it measured the gap between two adjacent statements and read 0ms
       * or 1ms on all 74 recorded turns. The number it was named for, and the
       * only one that separates *Gemini thinking* from *our overhead*, was
       * never captured: everything went into `complete`.
       */
      if (!lastResponseText) traceMark('first_token');
      lastResponseText = currentResponse;
      lastActivityTime = Date.now(); // Reset activity timer

      // We rely on the activityCheckTimer to determine completion based on the Stop button
      // No need for a blind 15-second idle timer here.

      // Send streaming update every 2 seconds so CLI can show partial text
      if (!streamingUpdateTimer) {
        streamingUpdateTimer = setInterval(() => {
          if (lastResponseText && lastResponseText !== lastStreamedText) {
            lastStreamedText = lastResponseText;
            safeSend({
              type: 'gemini_response_stream',
              payload: {
                content: lastResponseText,
                complete: false,
                streaming: true,
                ...replyTag(),
              },
            }).catch(() => {}); // Side panel may not be open
          }
        }, 2000);
      }
    }
  });

  responseObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  // Activity checker: runs every 2s to dynamically detect completion
  // We add an initial delay of 3 seconds before checking for the stop button,
  // because the stop button takes a moment to appear after clicking send.
/**
 * The completion check, callable by whoever still has a working clock.
 *
 * Measured in a genuinely hidden tab (example.com, 30s window, Chrome 152):
 * a page `setInterval(100ms)` delivered **0.98/s**, and by 90s hidden it was
 * down to **0.03/s** — roughly one tick per half-minute. Over the same window
 * a `MutationObserver` delivered **9.97/s** and `getBoundingClientRect()`
 * returned a real box 296 times out of 296.
 *
 * So the evidence is fine and the predicate is fine. The *clock* is the only
 * thing Chrome throttles, and it is the whole reason this bridge activates
 * the model tab and holds your focus for the length of a turn.
 *
 * The service worker is not a tab and is not throttled, so it drives this at
 * full rate over `tick_completion`. The local interval stays as a backstop
 * for the case the worker has been evicted mid-turn — throttled to uselessness
 * while hidden, correct when the tab is in front, and free either way.
 */
  const runCompletionCheck = () => {
    const now = Date.now();
    const totalElapsed = now - responseStartTime;
    const silenceDuration = now - lastActivityTime;

    // Do not check for completion in the first 3 seconds to allow the DOM to update
    if (totalElapsed < 3000) return;

    // Gemini's A/B modal blocks the turn until something is chosen.
    if (dismissChoiceDialog()) {
      lastActivityTime = Date.now(); // reset timeout to allow extraction
    }

    // Check if the "Stop Generating" button exists in the DOM and is visible
    let isGenerating = stopButtonVisible();
    /*
     * The two moments the Stop button marks, recorded rather than only reasoned
     * about.
     *
     * `sawGenerating` has always gated the resend decision — generation
     * started means the model *has* an answer, so a resend asks twice — but it
     * was never written down. So `response_timeout` could not say which of
     * three things happened: our send failed, Gemini never started, or it
     * started and we lost the scrape. Each wants a different repair and the
     * log could not tell them apart.
     *
     * Both are marked once. `generating_start` is the first sighting of the
     * Stop button, which is the honest "first token" — the existing
     * `first_token` mark fires on the first *scraped text*, one observer tick
     * later. `generating_end` is the first sighting of it gone after it was
     * there, so a timeout that recorded a start and no end is a scrape that
     * lost a reply still being written.
     */
    if (isGenerating && !sawGenerating && !turnTrace?.stages?.generating_start) traceMark('generating_start');
    if (!isGenerating && sawGenerating && !turnTrace?.stages?.generating_end) {
      traceMark('generating_end');
    }
    if (isGenerating) sawGenerating = true;
    if (isGenerating) lastBusyAt = now;

    // Gemini says the reply is done: take the text as it stands now.
    if (!isGenerating && lastResponseText && silenceDuration >= FINISHED_ROW_QUIET_MS && replyMarkedFinished()) {
      const fresh = extractLatestResponse();
      if (fresh && fresh === lastResponseText) {
        console.log('[Gemini Bridge] Generation finished (the reply\'s own finished row)');
        if (turnTrace) turnTrace.finishedBy = 'row';
        clearInterval(streamingUpdateTimer);
        onResponseComplete(lastResponseText);
        return;
      }
      if (fresh) { lastResponseText = fresh; lastActivityTime = now; }
    }

    // Finished means: no Stop button, the text has stopped growing, and both
    // were still true on the next check. `silenceDuration` is time since the
    // observer last saw the response change, so it is already "the text
    // stopped growing" — it was just far too short on its own.
    quietStreak = nextQuietStreak(quietStreak, {
      isGenerating,
      hasText: Boolean(lastResponseText),
      silenceMs: silenceDuration,
    });

    /*
     * A reply that stops mid-construct is a pause, not an ending — but only
     * for so long. `UNFINISHED_GRACE_CHECKS` bounds it, because a reply that
     * genuinely ends on an unclosed backtick must still be delivered rather
     * than waiting out the five-minute cap. Past the grace it is accepted as
     * it stands, which is what happened before this existed.
     */
    if (quietStreak >= RESPONSE_SETTLE_CHECKS && looksUnfinished(lastResponseText)) {
      unfinishedHolds += 1;
      if (unfinishedHolds <= UNFINISHED_GRACE_CHECKS) {
        console.log(`[Gemini Bridge] Quiet, but the reply ends mid-construct — waiting (${unfinishedHolds}/${UNFINISHED_GRACE_CHECKS})`);
        quietStreak = 0;
      } else if (unfinishedHolds === UNFINISHED_GRACE_CHECKS + 1) {
        /*
         * Every hold was spent and the reply never changed: the wait bought
         * nothing, and it is roughly **12 seconds** on the confirming cadence.
         * Three turns on 2026-09-27 ended exactly that way — `complete` at
         * 12000, 12001 and 11998ms — after Gemini had already stopped.
         *
         * The cause is not known. The one hold ever diagnosed (a lone inline
         * backtick after a closing fence) is fixed and tested, and the real
         * extractor over a tool-call block clears the check. The handover's
         * "0 of 62 stored replies held" cannot speak to it either: stored
         * replies have their tool calls stripped, which is exactly the
         * construct this check is about. So this records the one thing that
         * would settle it — the text the check actually saw — instead of
         * guessing at a third fix.
         */
        safeSend({
          type: 'error',
          payload: {
            op: 'unfinished_hold_expired',
            stage: 'complete',
            level: 'notice',
            message: `[unfinished_hold_expired] held ${UNFINISHED_GRACE_CHECKS} checks for a reply that never changed`,
            detail: String(lastResponseText).slice(-240),
          },
        });
      }
    }

    if (quietStreak >= RESPONSE_SETTLE_CHECKS) {
      console.log(`[Gemini Bridge] Generation finished (quiet for ${quietStreak} checks)`);
      clearInterval(streamingUpdateTimer);
      onResponseComplete(lastResponseText);
      return;
    }

    // Nothing scraped at all. Waiting out the 5-minute cap tells the user
    // nothing they can act on, so report what actually broke instead.
    if (noResponseExpired({ now, responseStartTime, lastBusyAt, isGenerating, hasText: Boolean(lastResponseText) })) {
      const diagnosis = describeScrapeFailure(isGenerating);
      console.warn(`[Gemini Bridge] ${diagnosis}`);
      clearInterval(streamingUpdateTimer);
      stopResponseObserver();
      // Whatever was measured before it stalled — this is the case the
      // generating marks exist to explain.
      sendTurnTrace('timeout');
      safeSend({
        type: 'gemini_response',
        payload: {
          content: diagnosis,
          complete: false,
          timedOut: true,
          /**
           * Did the model ever see this turn?
           *
           * `sawGenerating` was the honest answer while it was the only one
           * available, and it decides whether the agent may retry. Generation
           * started and we failed to read it -> the model HAS an answer, and
           * resending would ask it twice into a thread that already holds the
           * first reply. Generation never started and nothing was scraped ->
           * the submit did not happen, so sending again is the first attempt
           * landing, not a repeat.
           *
           * **But it is an inference, and the composer is a fact.** Gemini
           * clears the composer when it accepts a prompt, so our text still
           * sitting in it proves the submit did not happen, and an empty
           * composer proves the text went somewhere. The second half is the
           * one that matters most: it stops a resend in the case
           * `sawGenerating` gets wrong — generation started and a changed
           * selector hid it — which is the case that asks twice.
           *
           * So the observation wins where there is one, and the inference is
           * the fallback for a composer we cannot find or a turn where nothing
           * was recorded as typed.
           */
          neverSubmitted: composerStillHoldsPrompt() ?? (!isGenerating && !sawGenerating),
          composerStillHolds: composerStillHoldsPrompt(),
          ...replyTag(),
        },
      });
      return;
    }

    // Absolute max timeout (5 minutes)
    if (totalElapsed >= RESPONSE_MAX_TIMEOUT) {
      console.warn('[Gemini Bridge] Absolute max timeout reached (5 min)');
      clearInterval(streamingUpdateTimer);
      stopResponseObserver();
      // Whatever was measured before it stalled — this is the case the
      // generating marks exist to explain.
      sendTurnTrace('timeout');
      safeSend({
        type: 'gemini_response',
        payload: {
          content: lastResponseText || '[No response received — max timeout reached]',
          complete: false,
          timedOut: true,
          ...replyTag(),
        },
      });
      return;
    }

    // Fallback: If for some reason the Stop button check fails but it has been silent for 15s
    if (idleFallbackExpired({ now, lastActivityTime, lastBusyAt, isGenerating, hasText: Boolean(lastResponseText) })) {
      console.warn('[Gemini Bridge] Fallback idle timeout reached (15s silence)');
      clearInterval(streamingUpdateTimer);
      onResponseComplete(lastResponseText);
    }
  };

  completionCheck = runCompletionCheck;
  activityCheckTimer = setInterval(runCompletionCheck, 2000);
}

/**
 * Has a turn that produced no text waited long enough to give up?
 *
 * Never while Gemini is generating: a model that is thinking has shown no text
 * yet, and that is not a failed scrape. The clock runs from whichever is later,
 * the start of the turn or the last moment the Stop button was seen.
 */
function noResponseExpired(at) {
  // One plain parameter: the test loader lifts functions by brace-matching.
  const { now, responseStartTime, lastBusyAt, isGenerating, hasText } = at;
  if (hasText || isGenerating) return false;
  return now - Math.max(responseStartTime, lastBusyAt) >= NO_RESPONSE_TIMEOUT;
}

/**
 * The silence fallback: text exists and nothing has changed for a while.
 *
 * Also never while Gemini is generating. It was written for a Stop button the
 * selectors could not find; with the button *visible*, a long silence is the
 * model thinking mid-reply — Argon pauses inside a reply to reason — and
 * ending the turn there delivered half an answer.
 */
function idleFallbackExpired(at) {
  const { now, lastActivityTime, lastBusyAt, isGenerating, hasText } = at;
  if (!hasText || isGenerating) return false;
  return now - Math.max(lastActivityTime, lastBusyAt) >= RESPONSE_IDLE_TIMEOUT;
}

/**
 * How many consecutive checks have now seen a finished reply.
 *
 * Pulled out as a function because it is the whole of the fix and the
 * regression is invisible in review: setting `RESPONSE_SETTLE_CHECKS` back to
 * 1 reads like a harmless tightening and silently restores truncated replies.
 *
 * @param {number} streak  the count so far
 * @param {{isGenerating: boolean, hasText: boolean, silenceMs: number}} now
 * @returns {number} the new count; 0 means "still going"
 */
function nextQuietStreak(streak, now) {
  const settled = !now.isGenerating && now.hasText && now.silenceMs >= RESPONSE_SETTLE_MS;
  return settled ? streak + 1 : 0;
}

/**
 * Does this reply stop in the middle of something?
 *
 * The quiet rule watches the *page*: no Stop button, and text that has not
 * changed for 1.5s, twice over. A code block starting to render looks exactly
 * like that — the Stop button flickers while the composer re-renders and the
 * text pauses while the fence is built. Observed three times in one turn, each
 * reply ending at a backtick, each followed by the model carrying on into a
 * `stale_response`.
 *
 * So the *content* gets a veto the page cannot give: an odd number of code
 * fences, or a trailing unclosed inline backtick, means Gemini was mid-construct
 * and the silence was a pause rather than an ending.
 *
 * Deliberately narrow. Prose that merely stops abruptly is not detectable and
 * is not claimed to be — this only catches the case where the markup itself
 * says the text is incomplete, which is the case that was happening.
 */
function looksUnfinished(text) {
  const t = String(text || '');
  if (!t) return false;
  if ((t.match(/```/g) || []).length % 2 === 1) return true;
  /*
   * A lone *inline* backtick on the final line — and the fences have to come
   * out first.
   *
   * `extractTextContent` ends with `.trim()`, so a reply that ends in a code
   * block ends on its closing fence. Three backticks is an odd count, so this
   * rule vetoed **every reply that ended in a code block** — which is every
   * tool call, and therefore every round of the agent loop. Each veto reset
   * `quietStreak`, and six grace holds at the confirming cadence is roughly
   * twenty seconds added to a turn that had already finished. Reported from
   * use as "a considerable delay between Gemini sending the JSON block and us
   * sending back the tool result", at 28s on a `list_directory` call.
   *
   * The old test missed it by ending its fixture `\n\`\`\`\nDone.` — the
   * block followed by prose, so the last line was never the fence. Real
   * replies end on it.
   */
  const outside = t.replace(/```[\s\S]*?```/g, '');
  const lastLine = outside.slice(outside.lastIndexOf('\n') + 1);
  return (lastLine.match(/`/g) || []).length % 2 === 1;
}

/**
 * Gemini's "Which response is more helpful?" modal, answered so the turn ends.
 *
 * The modal holds two complete replies and will not resolve to one until a
 * button is pressed, so a turn that meets it simply never finishes. It shows
 * up most on large prompts — which is why `PromptBuilder` tiers them at all.
 *
 * **Choosing beats retrying.** Re-sending the prompt costs a whole turn, can
 * raise the same modal again, and leaves two half-answers in the thread. One
 * click resolves it to a single reply that the existing scrape then reads
 * normally — and "one answer per turn" is a standing product decision, so
 * surfacing both to the user was never an option either.
 *
 * It takes the **first** choice, deliberately: there is no signal available
 * here that would make a quality judgement anything but a coin toss dressed
 * up as one, and a deterministic pick is at least reproducible.
 *
 * Two faults this had, both of which meant it never fired:
 *
 *  - `document.querySelector('h2, .title')` returns the FIRST such node in the
 *    document, not the dialog's. Any other heading above it and the check was
 *    answered by the wrong element.
 *  - It hunted for a button reading `Choice A`. The real control is labelled
 *    **"This response is more helpful"**, with the text down in a nested
 *    `<span>`. No selector matched, so nothing was ever clicked.
 *
 * The earlier repair here fixed a `:has-text()` SyntaxError and stopped there,
 * because the actual DOM had not been seen. It has now.
 *
 * @returns {boolean} whether a choice was made
 */
function dismissChoiceDialog() {
  const asks = (el) => (el.textContent || '').toLowerCase().includes('which response is more helpful');
  const heading = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], .title'))
    .find(asks);
  if (!heading) return false;

  const buttons = Array.from(document.querySelectorAll('button'));
  const labelled = (b) => (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();

  // DOM order is left-to-right, so the first match is Choice A.
  let pick = buttons.find((b) => labelled(b).includes('this response is more helpful'));

  // Older or differently-bucketed variants, kept as fallbacks rather than
  // removed: this modal is an experiment and its markup has changed before.
  if (!pick) {
    pick = buttons.find((b) => {
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      return aria.includes('choice a') || aria.includes('choice 1');
    });
  }
  if (!pick) pick = document.querySelector('.choice-a');
  if (!pick) return false;

  console.warn('[Gemini Bridge] A/B modal — taking the first choice to unblock the turn.');
  pick.click();
  return true;
}

/**
 * Say which half of the bridge broke, so the failure names its own cause
 * instead of arriving as a blank timeout. Gemini's DOM changes regularly and
 * the selector tables above are the first thing to go stale.
 */
function describeScrapeFailure(isGenerating) {
  if (isGenerating) {
    return (
      '[Gemini is still generating but no response text could be read. ' +
      'SELECTORS.responseMessage in gemini-bridge.js no longer matches the page.]'
    );
  }

  if (sawGenerating) {
    const counts = SELECTORS.responseMessage
      .map((sel) => `${sel} -> ${document.querySelectorAll(sel).length}`)
      .join(', ');
    return (
      '[Gemini finished replying but no response text could be read. ' +
      `SELECTORS.responseMessage matched nothing: ${counts}]`
    );
  }

  const hasInput = !!findElement(SELECTORS.inputField);
  const hasSendButton = !!findSendButton();
  return (
    '[Gemini never started replying — the prompt probably was not submitted. ' +
    `input field found: ${hasInput}, send button found: ${hasSendButton}.]`
  );
}

function stopResponseObserver() {
  if (responseObserver) {
    responseObserver.disconnect();
    responseObserver = null;
  }
  clearInterval(activityCheckTimer);
  activityCheckTimer = null;
  completionCheck = null;
  quietPending = () => false;
}

/**
 * Extract the latest response text from the DOM.
 */
function extractLatestResponse() {
  // Try each selector
  for (const selector of SELECTORS.responseMessage) {
    const elements = document.querySelectorAll(selector);
    if (elements.length > 0) {
      const lastEl = elements[elements.length - 1];
      return extractTextContent(lastEl);
    }
  }

  // Fallback: get all model-response or message-content elements
  const responses = document.querySelectorAll('model-response, .model-response-text, message-content');
  if (responses.length > 0) {
    const lastResponse = responses[responses.length - 1];
    return extractTextContent(lastResponse);
  }

  return null;
}

/**
 * Opening and closing the mode picker, which is fussier than it looks.
 *
 * Both of these were learned by running against gemini.google.com rather than
 * reasoned about, and both corrections matter:
 *
 * - **The trigger toggles.** Clicking it while the menu is open closes it. So a
 *   blind click is only right half the time; `aria-expanded` says which half
 *   you are in, and is checked first.
 * - **Escape must not be used.** Dispatching it on `document.body` removes the
 *   menu items but leaves `aria-expanded="true"` on the trigger — the component
 *   ends up desynchronised, and the *next* open then reads as "already open",
 *   does not click, finds nothing and fails. The first version of this closed
 *   in a `finally` with Escape and broke every discovery after the first.
 *   Clicking the trigger closes it cleanly, in under 60ms, with the attribute
 *   and the DOM agreeing.
 *
 * **And neither may wait on a page timer.** This is the same fault CLAUDE.md
 * records for completion detection, one level down and never fixed with it.
 * Both of these polled with a chained `setTimeout`, and a chained timeout in a
 * hidden tab is clamped to 1/second — 1/minute once Chrome's intensive
 * throttling starts. The picker is *always* read in a hidden tab: discovery is
 * a message to the tab, not a turn, so nothing brings it to the front first.
 *
 * So the 20 × 50ms open budget was really ≥20 seconds, and the 8 × 50ms
 * close-confirmation — which the answer waits behind, in a `finally` — another
 * ≥8. Against a server watchdog of 8 seconds. Measured in the errors log:
 * 36 × `model_options_unanswered`, of which only 13 were "no tab to ask";
 * the other 23 reached a tab and the reply arrived too late to count.
 *
 * `waitForDom` replaces the clock with the evidence. A `MutationObserver`
 * delivers at full rate in a hidden tab (9.97/s measured, in the table above),
 * the menu opening *is* a mutation, and `performance.now()` is a clock read
 * rather than a timer, so the deadline is honest too. The `setTimeout` backstop
 * is the one throttled thing left and it only ever makes a *failure* late.
 */
/*
 * **The old budget was never the number it said.** `20 × 50ms` reads as one
 * second and, chained through a hidden tab's clamped timers, actually waited
 * twenty-plus. Replacing it with a *real* one-second deadline was a 20×
 * shortening nobody asked for — the throttling had been paying for a budget
 * the code never declared. Three seconds is the honest version: an order of
 * magnitude over a normal render, and still comfortably inside the server's
 * 8s watchdog, so a picker that genuinely will not open still fails while
 * someone is waiting rather than after they have given up.
 */
const MENU_OPEN_BUDGET_MS = 3000;
/*
 * How long a *freshly opened* tab gets to render its mode picker.
 *
 * Longer than the menu budget because this waits on Angular mounting the
 * control at all, not on a menu animating open, and it is only ever reached on
 * a tab that was opened a moment ago — on a warm one the trigger is already
 * there and nothing waits.
 */
const PICKER_READY_BUDGET_MS = 8000;
const MENU_CLOSE_BUDGET_MS = 3000;
const MODEL_SETTLE_BUDGET_MS = 2000;

/**
 * Wait for the page to satisfy `predicate`, on mutations rather than on a timer.
 *
 * @param {() => any} predicate returns a truthy value to resolve with, else falsy
 * @param {number} budgetMs ceiling, enforced on each mutation and by a backstop
 * @returns {Promise<any|null>} what the predicate returned, or null on timeout
 */
function waitForDom(predicate, budgetMs) {
  return new Promise((resolve) => {
    const first = predicate();
    if (first) { resolve(first); return; }

    const deadline = performance.now() + budgetMs;
    let settled = false;
    let observer = null;
    let backstop = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      clearTimeout(backstop);
      resolve(value || null);
    };

    const test = () => {
      const hit = predicate();
      if (hit) finish(hit);
      else if (performance.now() >= deadline) finish(null);
    };

    observer = new MutationObserver(test);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    // A page that goes completely still never fires the observer again, so the
    // promise still needs one timer to settle it. Throttled, and that is fine:
    // it is only reached when the answer is "no".
    backstop = setTimeout(() => finish(predicate()), budgetMs);
  });
}

/**
 * Which entries are models, and which are modes — asked of the DOM, not of a
 * word list.
 *
 * The picker separates the two with a rule, and that rule is a real element:
 *
 *     3.5 Flash-Lite
 *     3.8 Flash
 *     3.1 Pro
 *     ──────────────   <mat-divider>
 *     Extended thinking
 *
 * Verified against the live menu, walking it in DOM order. It agrees exactly
 * with what Gemini's own `⌘⇧M` shortcut does: that cycles the three entries
 * above the line — `Flash-Lite → Flash → Pro → Flash-Lite` — and never lands on
 * Extended thinking. Two independent views of the same boundary.
 *
 * This is what lets the server stop knowing any product names. It had to veto
 * `extended` and `complex` by hand in every rung's `avoid` list, which is a
 * guess about English that breaks the moment Google ships a fourth mode or
 * renames this one. The divider cannot be renamed, because it says nothing.
 *
 * `isMode` is reported rather than filtered out here: the server decides what a
 * rung means, and throwing information away at the edge is how a consumer ends
 * up guessing it back.
 */
function describeMenu(items) {
  const menu = items[0]?.closest('[role="menu"]') || document.querySelector('[role="menu"]');
  const isSeparator = (el) => el.getAttribute?.('role') === 'separator'
    || /(^|\s)mat-divider(\s|$)/.test(el.className || '')
    || el.tagName?.toLowerCase() === 'mat-divider';

  // Walk in DOM order so "after the rule" is positional rather than inferred.
  const order = [];
  const visit = (el) => {
    for (const child of el.children || []) {
      if (child.getAttribute('role') === 'menuitem' || items.includes(child)) order.push(child);
      else if (isSeparator(child)) order.push('rule');
      else visit(child);
    }
  };
  if (menu) visit(menu);

  let seenRule = false;
  const modeOf = new Map();
  for (const entry of order) {
    if (entry === 'rule') { seenRule = true; continue; }
    modeOf.set(entry, seenRule);
  }

  /*
   * A model carries `data-mode-id`; the Thinking level row and its levels do
   * not (read live, 2026-11-06, on two accounts). Where any entry has one, an
   * entry without one is a mode whatever the rule says, so a build that drops
   * the divider cannot make High a model. Where none has one, the rule alone
   * decides, as before.
   */
  const ids = items.some((el) => el.hasAttribute?.('data-mode-id'));
  const described = items.map((el) => {
    // No rule found at all — an older layout, or a plan with no modes. Then
    // nothing is a mode, and the server's word veto is still there behind this.
    const isMode = modeOf.get(el) === true || (ids && !el.hasAttribute('data-mode-id'));
    const submenu = el.getAttribute?.('aria-haspopup') === 'true';
    return {
      ...describeModelOption(el),
      isMode,
      // Thinking level (1.65.0): the row that opens the submenu, and the levels
      // in it — radio items that are modes. Read live 2026-11-08: Low, Medium,
      // High, the same on every model, in the DOM as soon as the picker opens.
      submenu,
      level: isMode && !submenu && el.getAttribute?.('role') === 'menuitemradio',
    };
  });
  const levels = described.filter((m) => m.level && m.label).map((m) => m.label);
  if (levels.length) {
    knownLevels = levels;
    noteTickedLevel(described.find((m) => m.level && m.selected)?.label || null);
  }
  return described;
}

/*
 * Thinking level, as the trigger shows it (1.65.0).
 *
 * Read live 2026-11-08: the trigger's label names the level after the model —
 * "currently Pro Medium" — except the lightest, which adds nothing
 * ("currently Flash-Lite"). So a level is readable with one query and no menu,
 * and the model watcher must take it off before matching, or a hand-picked
 * Medium made the model read as "Flash-Lite Medium".
 *
 * The levels are remembered from the last menu read, lightest first. Before the
 * first read, the three words Gemini uses stand in for them.
 */
let knownLevels = [];
const LEVEL_WORDS = ['low', 'medium', 'high'];

/*
 * Not every account's trigger names the level (1.65.0, read live 2026-11-08).
 * On "Gemini Auto" it says "currently Gemini Auto" at every level, so a set
 * that worked was read back as Low, reported as failed and never asked again
 * (owner: "thinking levels do not change"). So the menu is the record: the
 * level ticked when it was last read, and whether this page's trigger names a
 * level at all — learnt when a level other than the lightest is ticked.
 */
let lastTickedLevel = null;
let triggerNamesLevels = null;

function noteTickedLevel(level) {
  lastTickedLevel = level;
  if (!level || norm(level) === norm(knownLevels[0])) return;
  const named = splitTriggerLabel(currentTriggerText()).level;
  triggerNamesLevels = Boolean(named) && norm(named) === norm(level);
}

function splitTriggerLabel(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const levels = knownLevels.length ? knownLevels.map(norm) : LEVEL_WORDS;
  for (let n = Math.min(2, words.length - 1); n >= 1; n--) {
    const tail = words.slice(-n).join(' ');
    if (levels.includes(norm(tail))) return { model: words.slice(0, -n).join(' '), level: tail };
  }
  return { model: words.join(' '), level: null };
}

/** The trigger's whole "currently …" text, model and level together. */
function currentTriggerText() {
  const trigger = findElement(SELECTORS.modelTrigger) || findModelTriggerStructurally();
  const label = trigger?.getAttribute('aria-label') || '';
  const m = label.match(/currently\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * The level in the tab, or null when it cannot be told without opening the menu.
 * A level the trigger names is the answer. Where the trigger is known to name
 * levels, naming none means the lightest; otherwise the menu's last tick is.
 */
function currentThinkingLabel() {
  const text = currentTriggerText();
  if (!text) return null;
  const named = splitTriggerLabel(text).level;
  if (named) { triggerNamesLevels = true; return named; }
  if (triggerNamesLevels === true) return knownLevels[0] || null;
  return lastTickedLevel;
}

/**
 * Set the thinking level by clicking it, and read it back (1.65.0).
 *
 * The way a model switch works, never keys: open the picker, open the Thinking
 * level row (a synthetic click opens it, read live), click the level, which
 * closes the whole menu by itself, then read the trigger. A locked level is
 * refused, as a locked model is.
 */
async function selectThinkingLevel(wanted) {
  const want = norm(wanted);
  const trigger = await findModelTrigger();
  if (!trigger) throw noTriggerError('set_thinking');
  let items = await openModelMenu(trigger);
  let described = describeMenu(items);
  let hitAt = described.findIndex((m) => m.level && norm(m.label) === want);
  if (hitAt === -1) {
    closeModelMenu(trigger);
    items = await openModelMenu(trigger);
    described = describeMenu(items);
    hitAt = described.findIndex((m) => m.level && norm(m.label) === want);
  }
  const rowAt = described.findIndex((m) => m.submenu);
  if (hitAt === -1) {
    closeModelMenu(trigger);
    const offered = described.filter((m) => m.level).map((m) => m.label);
    throw new Error(offered.length
      ? `[set_thinking] no level called "${wanted}" (it offered: ${offered.join(', ')})`
      : '[set_thinking] the picker has no Thinking level');
  }
  if (described[hitAt].locked) {
    closeModelMenu(trigger);
    throw new Error(`[set_thinking] "${wanted}" is locked on this account`);
  }
  if (described[hitAt].selected) {
    closeModelMenu(trigger);
    return described[hitAt].label;
  }
  const row = rowAt === -1 ? null : items[rowAt];
  if (row && row.getAttribute('aria-expanded') !== 'true') row.click();
  await waitForDom(() => (items[hitAt].offsetWidth > 0 ? true : null), MENU_OPEN_BUDGET_MS);
  const hit = items[hitAt];
  hit.click();
  // The clicked level ticks itself within 50 ms (read live), before the menu
  // closes; the trigger says so only on accounts whose trigger names levels.
  const got = await waitForDom(() => {
    if (hit.getAttribute('aria-checked') === 'true' || hit.classList.contains('selected')) return described[hitAt].label;
    const named = splitTriggerLabel(currentTriggerText()).level;
    return named && norm(named) === want ? named : null;
  }, MODEL_SETTLE_BUDGET_MS);
  // The tick only: the trigger may lag the click, so what it names is learnt from a menu read.
  if (got) lastTickedLevel = got;
  // A level click closes the menu itself; this only acts if it did not.
  closeModelMenu(trigger);
  if (!got) throw new Error(`[set_thinking] clicked "${wanted}", and the picker still says ${currentThinkingLabel() || 'nothing'}`);
  return got;
}

/**
 * Before a prompt is typed: make the level the one the agent asked for.
 *
 * Checked from the trigger first, which costs nothing, so the menu opens only
 * when the level is wrong — after a page load, where it resets to the lightest
 * (read live). A failure is a notice and the prompt still goes: a level is
 * never worth a lost turn.
 */
async function applyThinking(wanted) {
  if (!wanted) return;
  const now = currentThinkingLabel();
  if (now && norm(now) === norm(wanted)) return;
  try {
    const got = await selectThinkingLevel(wanted);
    // Waits for the menu to be shut before anything is typed.
    const trigger = findElement(SELECTORS.modelTrigger) || findModelTriggerStructurally();
    await waitForDom(() => (trigger?.getAttribute('aria-expanded') === 'true' ? null : true), MENU_CLOSE_BUDGET_MS);
    safeSend({ type: 'model_selected', payload: { label: splitTriggerLabel(currentTriggerText()).model, level: got } });
  } catch (err) {
    safeSend({
      type: 'error',
      payload: { op: 'set_thinking', level: 'notice', wanted, stays: currentThinkingLabel(), message: err.message },
    });
  }
}

/**
 * The mode picker's trigger, waiting for it to mount if it has not yet.
 *
 * **Both callers need this and only one had it.** 1.37.0 taught
 * `readModelOptions` to wait, because a tab reports ready on `canType` — the
 * composer being in the DOM — while Angular mounts the picker a beat later.
 * `selectModelByLabel` was left looking once and throwing.
 *
 * That is the path a *subagent* takes. Its tab is always brand new, so it is
 * the one caller guaranteed to hit the race — and it did, twice in four
 * minutes on 2026-09-26:
 *
 *     20:44:04  switch_model  no control that opens the mode picker
 *     20:45:48  switch_model  no control that opens the mode picker
 *
 * When that throw happens the subagent keeps whatever model the tab opened
 * with, which is the account's current one. So on a Pro session every
 * subagent silently ran on **Pro** — reported as "on pro model subagent is not
 * working well, on flash-lite it worked fine", which is the same observation
 * from the other side: a cheap tab opens cheap, so the bug was invisible
 * there.
 *
 * Returns null rather than throwing, so each caller keeps its own message.
 */
/*
 * The selectors first, for the whole budget; the structural search only after
 * (1.67.0). Racing the two on a fresh tab let the search answer before the
 * picker had mounted, with the one popup button already there: the "+" menu.
 * Reported 2026-11-14 from a work account: `/effort` offered "Upload files",
 * "Add from Drive" and "More uploads" as models. A page where the selectors
 * never match pays the wait once, not on every read.
 */
let selectorsMissed = false;

async function findModelTrigger() {
  const bySelector = () => findElement(SELECTORS.modelTrigger);
  const hit = bySelector()
    || (selectorsMissed ? null : await waitForDom(bySelector, PICKER_READY_BUDGET_MS));
  if (hit) { selectorsMissed = false; return hit; }
  selectorsMissed = true;
  return findModelTriggerStructurally();
}

/*
 * A menu that is not the mode picker (1.67.0): no entry carries a
 * `data-mode-id`, and an entry offers to upload or attach. Refused by name, so
 * the log says which control was opened instead of the server taking
 * "Upload files" for a model.
 */
const NOT_MODELS = /upload|drive|file|photo|camera|import|notebook|attach/i;

function foreignMenu(items) {
  if (items.some((el) => el.hasAttribute?.('data-mode-id'))) return null;
  const labels = items.map((el) => describeModelOption(el).label).filter(Boolean);
  return labels.some((l) => NOT_MODELS.test(l)) ? labels : null;
}

/** The composer's menu buttons, by label: what a missed picker leaves in the log. */
function composerMenuButtons() {
  return [...document.querySelectorAll('button[aria-haspopup="true"], button[aria-haspopup="menu"]')]
    .map((b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).slice(0, 8);
}

function noTriggerError(op) {
  const seen = composerMenuButtons();
  return new Error(`[${op}] no control that opens the mode picker`
    + (seen.length ? ` (menu buttons on the page: ${seen.join(', ')})` : ''));
}

function modelMenuItems() {
  for (const selector of SELECTORS.modelMenuItem) {
    const found = [...document.querySelectorAll(selector)];
    if (found.length > 1) return found;
  }
  return [];
}

async function openModelMenu(trigger) {
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  const items = await waitForDom(() => {
    const found = modelMenuItems();
    return found.length > 1 ? found : null;
  }, MENU_OPEN_BUDGET_MS);
  const foreign = items && foreignMenu(items);
  if (foreign) {
    closeModelMenu(trigger);
    const name = (trigger.getAttribute('aria-label') || trigger.textContent || '').trim();
    throw new Error(`[open_model_menu] "${name}" opened another menu (${foreign.join(', ')}), not the mode picker`);
  }
  return items || [];
}

/**
 * Close it — including when it opens *after* we stopped waiting for it.
 *
 * The old confirmation loop never retried and never reported: it polled until
 * the attribute flipped and then returned either way, so every tick was spent
 * on a value nobody read, inside the `finally` the model list returns through.
 * That part is gone and stays gone; the answer is not held behind cleanup.
 *
 * **But "click only if it is open right now" is a trap, and it is the one this
 * file's own comment describes.** The open budget can expire before the
 * component has set `aria-expanded`, and then the menu renders a moment later
 * with nobody left to close it. A menu left open swallows the next click — so
 * the *following* turn types its prompt into the composer and the send lands
 * on the menu's backdrop instead. That looks exactly like a dead tab, two
 * turns away from the discovery that caused it.
 *
 * So this is asynchronous and deliberately **not awaited**: it waits for the
 * menu to be open, then closes it, and gives up quietly if it never opens.
 * Nothing reads the result, which is why it must not be able to throw.
 */
async function closeModelMenu(trigger) {
  try {
    const open = await waitForDom(
      () => trigger.getAttribute('aria-expanded') === 'true' || null,
      MENU_CLOSE_BUDGET_MS,
    );
    if (open) trigger.click();
  } catch { /* cleanup, and nobody is waiting on it */ }
}

/**
 * Which picker operations are still running in this page.
 *
 * `dismissStuckMenu` (1.41.0) closed any menu it found open before typing, on
 * the assumption that a menu open at that moment was *stuck*. It was not always:
 * a subagent's tab is switched to its model and then typed into, the worker
 * gives that switch **5 seconds**, and in a freshly opened tab the switch's own
 * waits add up to about **14** — 8 for the picker to mount, 3 to open, 3 for the
 * retry. So the inject arrived mid-switch, found the switch's own menu open, and
 * closed it. The switch failed and the subagent ran on whatever the tab had
 * defaulted to. Reported with a screenshot: a subagent on **Pro**, and the
 * `menu_left_open` notice that proved the collision.
 *
 * The page is the one place that knows when a switch has finished; the worker's
 * 5s is a guess about it. So operations register here, and an inject waits for
 * them (`waitForPickerIdle`) before deciding that an open menu is abandoned.
 *
 * `closeModelMenu` is registered too, although nobody awaits it. It is
 * fire-and-forget by design — the list returns before cleanup — so without it
 * the count reaches zero while a close is still pending, and the inject then
 * races a close that is about to click the trigger: a toggle, which would
 * re-open the menu the cleanup had just shut.
 */
let pickerInFlight = 0;
let pickerIdle = Promise.resolve();

function trackPicker(op) {
  pickerInFlight += 1;
  const done = Promise.resolve(op).finally(() => { pickerInFlight -= 1; });
  // Settled, never rejected: this is something to wait *for*, not an answer.
  pickerIdle = Promise.allSettled([pickerIdle, done]);
  return done;
}

/*
 * Wrapped once, here, rather than at every call site — there are six, two of
 * them are deferred drains, and a seventh added later would slip past a list.
 * The declarations above are left exactly as they are: every internal call
 * (`selectModelByLabel` → `closeModelMenu`) resolves through these bindings at
 * call time, so nested operations are counted as well.
 */
{
  const read = readModelOptions;
  const select = selectModelByLabel;
  const close = closeModelMenu;
  // Guarded: tests lift this block out of the file on its own.
  const thinking = typeof selectThinkingLevel === 'function' ? selectThinkingLevel : null;
  readModelOptions = (...args) => trackPicker(read(...args));
  selectModelByLabel = (...args) => trackPicker(select(...args));
  closeModelMenu = (...args) => trackPicker(close(...args));
  if (thinking) selectThinkingLevel = (...args) => trackPicker(thinking(...args));
}

/**
 * How long an inject may wait for a running picker operation.
 *
 * Derived, never typed: the rule is that a timeout must outlast the work it
 * waits on, and the one it replaces (the worker's 5s) is what broke that rule.
 * The longest an operation can take is the picker mounting, the menu opening,
 * one close-and-reopen retry, and the close.
 */
const PICKER_YIELD_BUDGET_MS = PICKER_READY_BUDGET_MS + 2 * MENU_OPEN_BUDGET_MS
  + MENU_CLOSE_BUDGET_MS;

/**
 * Wait until no picker operation is running, or the budget is spent.
 *
 * A loop, not one await: an operation that finishes can start its tracked
 * close *after* the promise we were holding settled, and that close is exactly
 * the one that matters. Returns whether it waited at all, so the trace can say.
 *
 * The timer here is a page timer and is throttled in a hidden tab, which is
 * acceptable for once: the worker activates the tab before every inject, and
 * the picker operations themselves are clocked by `waitForDom`, so this only
 * bounds how long we are prepared to wait, never how soon we notice.
 */
async function waitForPickerIdle(budgetMs = PICKER_YIELD_BUDGET_MS) {
  if (pickerInFlight === 0) return false;
  const deadline = performance.now() + budgetMs;
  while (pickerInFlight > 0 && performance.now() < deadline) {
    const left = Math.max(0, deadline - performance.now());
    await Promise.race([pickerIdle, new Promise((r) => setTimeout(r, left))]);
  }
  return true;
}

/**
 * Clear a picker menu that is still open, before a prompt is typed under it.
 *
 * **This is the containment, and it is the half the picker has never had.**
 * Everything else about the picker is a *veto* — don't open a menu over a live
 * composer, don't act on a half-read list — and a veto only works while every
 * path that could leave a menu open is known. There are eight selector ladders
 * against a page Google redesigns without telling anyone, so that assumption
 * expires without warning. The turn should not depend on it.
 *
 * So the turn stops trusting the picker to have cleaned up and checks for
 * itself. An open menu puts an overlay across the composer: the send button is
 * behind it, `waitForSendButton` finds a control it cannot click and burns its
 * whole budget, and the turn is lost — two turns away from the picker operation
 * that actually caused it, which is what made this so expensive to diagnose.
 *
 * Three properties make it safe to put on the hot path of every turn:
 *
 *   - **Synchronous and unbudgeted.** No `waitForDom`, no `findModelTrigger`
 *     (which waits up to 8s for a picker to *appear* — right for reading one,
 *     absurd before typing). With no menu open this is a couple of DOM reads
 *     and returns false, which is the overwhelmingly common case.
 *   - **It cannot throw.** A prompt must never fail to send because the cleanup
 *     before it went wrong; that would make this a *cause* of the thing it
 *     exists to prevent, which is the shape CLAUDE.md records twice ("the
 *     repair caused the next bug, twice").
 *   - **Escape as well as the trigger**, because they fail differently. The
 *     trigger click is what `closeModelMenu` uses and is known to work; Escape
 *     goes through Angular Material's overlay keydown handler and needs no
 *     selector at all, so it still closes a menu whose trigger selector is the
 *     thing that changed.
 *
 * It reports, because a menu found open here means a picker path failed to
 * clean up and that is worth knowing even though the turn now survives it. A
 * silent repair is how the microphone click went unnoticed.
 */
function dismissStuckMenu() {
  try {
    const trigger = findElement(SELECTORS.modelTrigger);
    const open = trigger?.getAttribute('aria-expanded') === 'true'
      || modelMenuItems().length > 1;
    if (!open) return false;

    safeSend({
      type: 'error',
      payload: {
        op: 'menu_left_open',
        stage: 'inject',
        // A notice: the turn is about to proceed normally, so there is nothing
        // to act on *now*. It is recorded because a picker path failed to clean
        // up, which is a real thing to fix and invisible without this row.
        level: 'notice',
        /*
         * "Tried to", not "closed it". This runs *before* the attempt and does
         * not re-check afterwards, deliberately: Angular Material animates the
         * overlay out, so a synchronous look straight after Escape can still see
         * it open on the live page, and escalating on that would put a false
         * failure in the log for every stuck menu — the noise the log levels
         * exist to remove. Whether the prompt then landed is already observed,
         * properly, by the send path (`composerStillHoldsPrompt`), which reports
         * its own failure. A message that claimed success here would be the
         * `switchedTo` mistake again: a claim where an observation belongs.
         */
        message: '[menu_left_open] the mode picker was still open before typing; tried to close it',
      },
    });

    // Escape first: no selector, and it is what a person would press.
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
    }));
    if (trigger?.getAttribute('aria-expanded') === 'true') trigger.click();
    return true;
  } catch {
    // Best effort. The send below is still attempted, and its own failure path
    // reports properly — swallowing here only means we did not make it worse.
    return false;
  }
}

/**
 * Perform a switch and report what the picker *reads* back.
 *
 * Extracted because there are now two callers — the message handler, and the
 * drain that runs a switch which was deferred past a live composer. Two copies
 * of this would be two copies of the `switchedTo`-is-an-observation-not-a-claim
 * reasoning, and the deferred one is the copy nobody would look at again.
 */
function runSwitchModel(label) {
  selectModelByLabel(label)
    .then((models) => safeSend({
      type: 'model_options',
      payload: {
        models,
        // A model, never a level: with no model ticked, the ticked `Low` was
        // reported as "it stayed on Low" (2026-11-13).
        switchedTo: (models.find((m) => m.selected && !m.isMode) || {}).label || null,
        requested: label ?? null,
      },
    }))
    .catch((err) => safeSend({
      type: 'error',
      payload: { op: 'switch_model', message: err.message },
    }));
}

/**
 * Read the mode picker, without deciding anything.
 *
 * What Gemini offers depends on the subscription: the version numbers move, and
 * a plan can be missing a tier entirely. So the list is read from the page and
 * sent to the server, which matches it against the effort rung
 * (`core/models/model-match.js`). Nothing here knows what "deep" means.
 */
async function readModelOptions() {
  /*
   * Wait for the picker to exist, because a freshly opened tab does not have
   * one yet.
   *
   * `waitForBridge` gates on `canType` — the composer being in the DOM — and
   * that is the right precondition for an *inject*. The mode picker is a
   * different control and Angular renders it a beat later, so a read fired the
   * moment the tab is ready finds no trigger, or finds one whose menu has no
   * items yet.
   *
   * Reported from use exactly that way: the first `/effort` after the tab was
   * opened failed with "[open_model_menu] the picker did not open, or has no
   * options", and the second, seconds later, worked. That is a race, not a
   * broken selector, and it is why the tab had to be opened by hand once
   * before the feature would work at all.
   *
   * Observer-based, so it costs nothing on a warm tab — the trigger is almost
   * always already there and `waitForDom` returns on its first check.
   */
  const trigger = await findModelTrigger();
  if (!trigger) throw noTriggerError('find_model_trigger');

  try {
    let items = await openModelMenu(trigger);
    /*
     * One retry, for the same race one level down: the trigger can be mounted
     * while the menu it opens is still empty. Cheap — `openModelMenu` returns
     * on the first mutation that produces items — and the alternative is
     * telling the user the picker does not work when it simply was not ready.
     */
    if (items.length === 0) {
      closeModelMenu(trigger);
      items = await openModelMenu(trigger);
    }
    if (items.length === 0) throw new Error('[open_model_menu] the picker did not open, or has no options');
    const described = describeMenu(items).filter((m) => m.label);

    /*
     * Which one is selected, from the trigger when the menu will not say.
     *
     * `describeModelOption` reads a `selected` class and `aria-checked` (both
     * on the page since at least 2026-11-06; only the class before).
     * In a tab that has just mounted the class can be missing on every item,
     * and the server then logs `model_picker_unreadable`: a list it cannot
     * compare against the rung, which is the same as no list at all. Observed
     * on 2026-09-26, minutes after a subagent tab opened.
     *
     * The trigger's own label carries the answer — "Open mode picker, currently
     * Pro" — with no interaction, and `markSelected` already resolves it by
     * position for `switch_model`. Used only when the class says nothing, so
     * the DOM's own marker still wins wherever it exists.
     */
    // A model, not a level: a ticked `Low` used to answer this and skip the
    // trigger, on exactly the read that had no model ticked.
    return described.some((m) => m.selected && !m.isMode)
      ? described
      : markSelected(described, currentModelLabel());
  } finally {
    // Always: a menu left open swallows the next click, and the turn after that
    // looks like a dead tab — a failure surfacing nowhere near its cause.
    closeModelMenu(trigger);
  }
}

/**
 * The trigger, found by shape when no selector matches.
 *
 * EXTENSION-PLAN phase 7's argument: a ladder that misses loses the turn, and
 * the element is usually still findable by what it *is*.
 *
 * The first version of this looked for short-labelled buttons inside "the
 * composer", taken as the input's great-grandparent. Run against the real page
 * it returned nothing at all — that ancestor does not contain the picker, which
 * sits six levels up. Recorded because a fallback that cannot fire is worse than
 * none: it makes the ladder look like it has a safety net.
 *
 * What does hold is `aria-haspopup`. The picker is the popup-button nearest the
 * prompt box that is not one of the composer's own controls, so this walks up
 * from the input until an ancestor contains one. Verified to select the mode
 * picker and nothing else.
 */
function findModelTriggerStructurally() {
  const input = findInputResilient();
  if (!input) return null;

  // Everything else in the composer that opens a menu — attachments, canvas,
  // the mic — by the words their labels use.
  const NOT_THE_PICKER = /send|submit|attach|upload|mic|voice|image|canvas|research|tool|add|file|drive|notebook|setting/i;
  // A button that says what it is wins over the first one left (1.67.0).
  const SAYS_PICKER = /mode|model|currently/i;
  const text = (b) => `${b.getAttribute('aria-label') || ''} ${b.textContent || ''}`;

  let node = input;
  for (let level = 0; node && level < 8; level++) {
    const buttons = [...node.querySelectorAll('button[aria-haspopup="true"], button[aria-haspopup="menu"]')]
      .filter((b) => !NOT_THE_PICKER.test(text(b)));
    if (buttons.length > 0) return buttons.find((b) => SAYS_PICKER.test(text(b))) || buttons[0];
    node = node.parentElement;
  }
  return null;
}

/**
 * Which model the picker says is selected, without opening it.
 *
 * The trigger's own label carries it — "Open mode picker, currently Pro" —
 * measured against the live page on 2026-09-24. That makes it readable with a
 * single DOM query and no menu interaction, which is what lets the worker
 * *confirm* a switch instead of sleeping and hoping.
 *
 * Deliberately not `readModelOptions()`: that opens the menu, and opening the
 * menu over a composer is the bug `switch_model` was just laned to avoid.
 */
function currentModelLabel() {
  const text = currentTriggerText();
  // The model only: "Pro Medium" is Pro at Medium (1.65.0).
  return text ? splitTriggerLabel(text).model || null : null;
}

/*
 * A model chosen by hand in the tab, reported when it happens (1.55.0).
 *
 * The list was read at connect, when a tab opens, and once at the end of each
 * turn, so a model picked by hand was noticed only after the next reply:
 * "it picked up almost a minute later". The trigger's label says what is
 * selected with one query and no menu (`currentModelLabel`), so it is watched.
 * A page timer: the person changing it is looking at this tab, where timers
 * run, and leaving the tab checks once more. The first reading is not a change.
 */
let lastSeenModel = null;
function reportModelIfChanged() {
  if (bridgeInvalidated) return;
  // The whole text, so a level picked by hand is reported too (1.65.0).
  const now = currentTriggerText();
  if (!now || now === lastSeenModel) return;
  const first = lastSeenModel === null;
  lastSeenModel = now;
  if (!first) {
    const { model } = splitTriggerLabel(now);
    safeSend({ type: 'model_selected', payload: { label: model, level: currentThinkingLabel() } });
  }
}
const modelWatch = setInterval(reportModelIfChanged, 1500);
document.addEventListener('visibilitychange', reportModelIfChanged);
onInvalidated.push(() => {
  clearInterval(modelWatch);
  document.removeEventListener('visibilitychange', reportModelIfChanged);
});

/** One option's label, its own description, and whether it is the current one. */
/**
 * An entry's text pieces, by element rather than by line: the name, then the
 * purpose under it. Unwraps single-child wrappers until the entry splits into
 * more than one text-bearing child, so markup inside the name stays whole.
 * Icons are skipped — the selected entry's tick is a ligature (`check`).
 */
function modelOptionPieces(el) {
  const isIcon = (n) => n.matches?.('mat-icon, svg, [aria-hidden="true"]');
  let node = el;
  for (let depth = 0; depth < 8 && node; depth++) {
    const kids = [...(node.children || [])].filter((c) => !isIcon(c) && (c.textContent || '').trim());
    if (kids.length === 1) { node = kids[0]; continue; }
    return kids.map((c) => c.textContent.replace(/\s+/g, ' ').trim());
  }
  return [];
}

function describeModelOption(el) {
  let lines = (el.innerText || el.textContent || '')
    .split('\n').map((l) => l.trim()).filter(Boolean);
  /*
   * `innerText` puts a line break between the name and the purpose only when
   * the entry is laid out as two blocks. When it is not — a closing menu, a
   * tab Chrome is not painting, or `textContent` here — the two came back as
   * one line, and the status bar read "3.8 Flash All-around help" (reported
   * 2026-10-27). Then the elements say where one ends and the other begins.
   */
  if (lines.length < 2) {
    const pieces = modelOptionPieces(el);
    if (pieces.length >= 2) lines = pieces;
  }

  /*
   * Name first, whichever line Gemini puts it on (1.67.0). Read live
   * 2026-11-13: the picker turned round, the purpose on top and the model
   * under it — "Code and analysis / 4 Argon" where it was "4 Argon / Complex
   * tasks". Taking the top line made the server match on purposes, find no
   * Pro to anchor on, and the trigger ("currently Pro") match nothing, so
   * every switch read back as failed. A model name starts with its version
   * ("3.1 Pro", "4 Argon"); a purpose never does, and "Auto / Adapts to your
   * needs" has no version on either line, so it stays as it is.
   */
  const versioned = (s) => /^\d+(\.\d+)*\s+\S/.test(s || '');
  if (lines.length >= 2 && versioned(lines[1]) && !versioned(lines[0])) {
    lines = [lines[1], lines[0], ...lines.slice(2)];
  }

  return {
    label: lines[0] || '',
    // Gemini writes a one-line purpose under each name — "Fastest answers",
    // "Advanced reasoning". That is what the server matches on, so it survives
    // the names changing.
    description: lines[1] || '',
    // The current option has a `selected` class and, since at least
    // 2026-11-06, `aria-checked="true"` too. Either counts.
    //
    // `active` is NOT selection. It is on whichever item the menu opened
    // focused, which is the first one, so reading it would report the top of
    // the list as current every time.
    selected: el.classList.contains('selected')
      || el.getAttribute('aria-checked') === 'true'
      || el.getAttribute('aria-selected') === 'true',
    /*
     * A model this account cannot use. The page marks it with a lock icon and
     * nothing else: `aria-disabled` stays "false" on it (read live, 2026-11-06,
     * an account on Auto with 3.1 Pro and 4 Argon locked). Clicking one does
     * nothing useful at best, so the server never picks it and the switch
     * refuses it. The icon's name is matched however it is drawn: attribute or
     * ligature text.
     */
    locked: el.getAttribute('aria-disabled') === 'true'
      || [...(el.querySelectorAll?.('mat-icon') || [])].some((i) => (
        i.getAttribute('fonticon') === 'lock'
        || i.getAttribute('data-mat-icon-name') === 'lock'
        || (i.textContent || '').trim() === 'lock')),
  };
}

/**
 * Switch to a named option, by the label the server saw.
 *
 * Matched on the label rather than an index: the menu can reorder, and picking
 * position N of a list that moved is how you end up on a model nobody chose.
 */
async function selectModelByLabel(label) {
  const wanted = String(label || '').trim().toLowerCase();
  if (!wanted) throw new Error('[switch_model] no model named');

  const trigger = await findModelTrigger();
  if (!trigger) throw noTriggerError('find_model_trigger');

  const matches = (el) => describeModelOption(el).label.trim().toLowerCase() === wanted;

  /*
   * A menu that opened *enough* is not a menu that opened.
   *
   * `openModelMenu` returns as soon as it sees more than one item, which is
   * the right bar for "it opened" and the wrong one for "the option I want is
   * in there". Angular fills the list in, so a menu read a moment early holds
   * a prefix of it — and the entry being asked for is very often the one still
   * missing.
   *
   * That is what a subagent hits, because its tab is seconds old:
   *
   *     08:14:22  switch_model  the picker has no option called "3.5 Flash-Lite"
   *
   * The throw leaves the tab on whatever it opened with, so the subagent ran
   * on the main session's model — reported as "I saw subagent on pro while it
   * should have been on lite". Same shape as the trigger race fixed in 1.39.0,
   * one level further in.
   *
   * Retried by closing and reopening rather than re-reading: the list is built
   * when the menu opens, so looking at the same open menu again finds the same
   * prefix.
   */
  let items = await openModelMenu(trigger);
  if (!items.find(matches)) {
    closeModelMenu(trigger);
    items = await openModelMenu(trigger);
  }

  /*
   * Describe them *now*, while the menu we already opened is on screen.
   *
   * The caller needs the option list to report the switch, and it used to get
   * it by calling `readModelOptions()` afterwards — a **second** open of the
   * same menu, moments after this one closed. `currentModelLabel`'s comment,
   * twenty lines up, already says why that is wrong: opening the menu over a
   * composer is the bug `switch_model` was given its own lane to avoid.
   *
   * Reported with two screenshots on 2026-09-25 — the picker open over a
   * composer holding an unsent prompt, and `3.1 Pro` correctly ticked behind
   * it. The switch had *worked*; the second open is what swallowed the send.
   */
  const described = describeMenu(items).filter((m) => m.label);
  const hit = items.find(matches);

  if (hit && describeModelOption(hit).locked) {
    closeModelMenu(trigger);
    throw new Error(`[switch_model] "${label}" is locked on this account`);
  }

  if (!hit) {
    closeModelMenu(trigger);
    // Naming what it *did* offer: "no option called X" reads as a wrong label,
    // and the list is what tells a half-built menu from a real rename.
    throw new Error(`[switch_model] the picker has no option called "${label}" `
      + `(it offered: ${described.map((m) => m.label).join(', ') || 'nothing'})`);
  }

  // What the trigger said before, so "has it settled" can be asked without
  // knowing any product names — see the wait below.
  const labelBefore = currentModelLabel();

  // Clicking an option closes the menu itself — no close needed, and calling
  // one would re-open it.
  hit.click();

  /*
   * Wait for the trigger to change, not for 300ms and not for a name.
   *
   * The sleep it replaced was a guess at how long the component takes, and in
   * a hidden tab it is not 300ms — chained page timers are clamped to a second
   * or worse.
   *
   * It then compared the new label against the one we asked for, which needed
   * a loose name match because the picker says "3.1 Pro" where the server said
   * "Pro". That comparison is gone: `markSelected` below answers *which* option
   * is selected, authoritatively and by position, so all this needs is to know
   * the component has finished moving. "Different from before" says that
   * without knowing a single product name, which is the same footing
   * everything else here now stands on.
   *
   * A timeout is not a failure — the trigger is read either way, so what goes
   * back is what the picker says rather than what we asked for.
   */
  await waitForDom(
    () => {
      const now = currentModelLabel();
      return now && now !== labelBefore ? now : null;
    },
    MODEL_SETTLE_BUDGET_MS,
  );

  /*
   * The selection, re-derived from the trigger rather than from a second menu.
   *
   * `describeModelOption` read `selected` off the menu items *before* the
   * click, so that flag is one state stale. The trigger's own `aria-label` —
   * "Open mode picker, currently Pro" — carries the answer with a single DOM
   * query and no interaction, which is the entire reason `currentModelLabel`
   * exists. Verified against the live page: the label updates with the click.
   */
  return markSelected(described, currentModelLabel());
}

/** Lower-cased and trimmed, the only normalisation any of this needs. */
const norm = (s) => String(s || '').trim().toLowerCase();

/**
 * Which option is the trigger's label naming — exactly one, or none.
 *
 * **Substring alone is ambiguous here and gets it wrong.** The trigger says
 * `Flash`; the menu offers `3.8 Flash` *and* `3.5 Flash-Lite`, and both
 * contain it. `find` would then return whichever is first in the DOM, which is
 * `3.5 Flash-Lite` — so switching to Flash would confirm the lite model, on a
 * path whose entire purpose is to report the truth rather than the request.
 *
 * The version prefix is what makes this decidable: dropping the leading
 * `3.1`-style token turns `3.1 Pro` into `Pro` and `3.5 Flash-Lite` into
 * `Flash-Lite`, and then an exact comparison separates them. Substring is kept
 * as a fallback for a vocabulary that does not look like today's, and there it
 * follows `pickModelFor`'s rule for pins: **one hit is an answer, several are
 * not**. Nothing selected is an honest outcome — the CLI already has a row for
 * "still on X, asked for Y".
 */
function markSelected(described, triggerLabel) {
  const wanted = norm(triggerLabel);
  const stripVersion = (s) => norm(s).replace(/^\d+(\.\d+)*\s+/, '');
  // Only models: a thinking level keeps its own tick, and a trigger never
  // names one.
  const models = described.map((m, i) => i).filter((i) => !described[i].isMode);
  const only = (hits) => (hits.length === 1 ? hits[0] : -1);

  let index = models.find((i) => stripVersion(described[i].label) === wanted) ?? -1;
  if (index === -1) {
    index = only(models.filter((i) => wanted && norm(described[i].label).includes(wanted)));
  }
  /*
   * The other way round: the trigger reads "Gemini Auto" where the entry is
   * "Auto" (live, 2026-11-06). Without this a read that missed the tick had no
   * second chance on that account and marked nothing.
   */
  if (index === -1) {
    index = only(models.filter((i) => {
      const name = stripVersion(described[i].label);
      return name && wanted.endsWith(` ${name}`);
    }));
  }
  // A trigger that names the purpose ("Code and analysis") rather than the model.
  if (index === -1) {
    index = only(models.filter((i) => wanted && norm(described[i].description) === wanted));
  }
  return described.map((m, i) => (m.isMode ? m : { ...m, selected: i === index }));
}

/*
 * A Canvas chip's title (v9.9.4). Read live on a test account: the chip's
 * text is "Fruit Stand Design Document\nCode\nPreview\nExport" — the title,
 * then its buttons' labels. `innerText` keeps those line breaks; jsdom and a
 * hidden tab may not, so the labels are also cut off the end.
 */
const CANVAS_LABELS = /(?:\s*(?:Code|Preview|Export|Share|Open|Close))+\s*$/;

function canvasTitle(chip) {
  const raw = String(chip?.innerText || chip?.textContent || '').trim();
  // With line breaks the title is the first line, whole ("Source Code" keeps
  // its last word); welded on, the labels are cut off the end.
  const title = raw.includes('\n')
    ? raw.split('\n').map((s) => s.trim()).find(Boolean)
    : raw.replace(CANVAS_LABELS, '');
  return String(title || '').trim() || 'untitled';
}

/** The words the server's `CANVAS_MARKER` matches; change both or neither. */
function canvasMarker(title) {
  return `[Gemini Canvas: "${String(title).replace(/"/g, "'")}" — written in Gemini's Canvas, not in this reply]`;
}

/**
 * Turn the reply's DOM into markdown.
 *
 * **Why this is a walker and not a list of fixes.** It used to be a series of
 * `querySelectorAll` passes — one for code, one for bold, one for lists — over
 * a clone, finishing with `clone.textContent`. That works for the tags someone
 * thought of and silently mangles everything else, because `textContent`
 * concatenates with no separator. Measured on the old version:
 *
 * ```
 * <blockquote>      the quote marker vanished
 * <hr>              vanished entirely
 * <del>wrong</del>  read as ordinary text — the meaning inverted
 * <img>             vanished
 * <details>         "MoreHidden detail"
 * <dl><dt><dd>      "TermDefinition.After."
 * <table>           "FactorNative API AgentsCostMetered token costs..."
 * ```
 *
 * The reported table bug was not a special case; it was the default. So the
 * question worth answering is not "which tags are missing" but "what happens to
 * a tag nobody listed", and the answer here is: block elements get separated,
 * inline elements do not. A tag this does not know still comes out readable,
 * which is the property the old version could not have.
 *
 * Nothing is dropped silently. Anything with no markdown equivalent falls
 * through to its own text, in the right place.
 */

function extractTextContent(element) {
  if (!element) return '';

  // Declared inside, not at module scope. `test/load-content-script.js` lifts
  // one function out of this file by brace matching — deliberately, so the
  // tests run the shipped source with nothing mocked — which means anything
  // this closes over at module scope is invisible to it. A helper the tests
  // cannot reach is a helper the tests do not cover.
  /** Elements that end the line they are on. Everything else flows inline. */
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV',
    'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2',
    'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL',
    'P', 'PRE', 'SECTION', 'TABLE', 'UL',
  ]);

  /** Never part of a reply, whatever it contains. */
  const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'BUTTON']);

  /** The language of a code block, wherever this site happens to keep it. */
  function codeLanguage(el) {
    if (!el) return '';
    const attr = el.getAttribute && el.getAttribute('data-language');
    if (attr) return attr;
    const cls = el.className && typeof el.className === 'string' ? el.className : '';
    return (cls.match(/language-(\w+)/) || [])[1] || '';
  }

  /** One table, as markdown pipe rows. */
  function tableToMarkdown(table, render) {
    const rows = [...table.querySelectorAll('tr')];
    if (rows.length === 0) return '';

    const cellsOf = (tr) => [...tr.children]
      .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
      // Flattened to one line: a newline inside a pipe row ends the row, so a
      // cell containing a list would silently truncate the table.
      .map((c) => render(c).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());

    const body = rows.map(cellsOf).filter((cells) => cells.length > 0);
    if (body.length === 0) return '';

    const width = Math.max(...body.map((cells) => cells.length));
    const line = (cells) => {
      const out = cells.slice(0, width);
      while (out.length < width) out.push('');
      return `| ${out.join(' | ')} |`;
    };

    // A table with no <th> still needs a header row, or it is not markdown.
    const lines = [line(body[0]), `|${' --- |'.repeat(width)}`];
    for (const cells of body.slice(1)) lines.push(line(cells));
    return `\n\n${lines.join('\n')}\n\n`;
  }

  /**
   * @param {Node} node
   * @param {{pre: boolean}} ctx
   */
  const render = (node, ctx = { pre: false }) => {
    if (!node) return '';

    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      // Source indentation is not content. Inside <pre> it is.
      return ctx.pre ? text : text.replace(/\s+/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName;
    if (DROP_TAGS.has(tag)) return '';

    const children = (over = {}) => [...node.childNodes]
      .map((child) => render(child, { ...ctx, ...over })).join('');

    // Maths, once (v7.1). KaTeX draws a formula three times — MathML, the TeX
    // as an annotation, and the glyphs — and walking it read all three
    // (`≥80%\ge 80\%≥80%`). The TeX is what the model wrote, so it is kept.
    const cls = node.classList;
    if (cls && (cls.contains('katex') || cls.contains('katex-display') || node.hasAttribute('data-math'))) {
      const display = cls.contains('katex-display') || cls.contains('math-block');
      const annotation = node.querySelector('annotation[encoding="application/x-tex"]');
      const tex = (node.getAttribute('data-math') || annotation?.textContent || '').trim();
      if (tex) return display ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
      const glyphs = node.querySelector('.katex-html');
      if (glyphs) return glyphs.textContent.replace(/\s+/g, ' ').trim();
    }

    switch (tag) {
      // A Canvas (v9.9.4). Gemini writes the document into an iframe beside
      // the reply and leaves a chip here whose text is "Title Code Preview
      // Export", so the agent saw a title welded to three button labels and
      // no document. Said as what it is, so the loop can ask for a file.
      case 'IMMERSIVE-ENTRY-CHIP': {
        return `\n\n${canvasMarker(canvasTitle(node))}\n\n`;
      }
      case 'INLINE-PREVIEW':
      case 'WEB-PREVIEW':
        return '';

      case 'CODE-BLOCK':
      case 'PRE': {
        const pre = tag === 'PRE' ? node : node.querySelector('pre');
        const code = (pre || node).querySelector('code');
        const source = code || pre || node;
        const lang = codeLanguage(code) || codeLanguage(pre) || codeLanguage(node);
        // `textContent` of the source, not of the wrapper: Gemini's wrapper
        // holds a header chip whose label and copy button would otherwise be
        // welded onto the first line of code.
        return `\n\n\`\`\`${lang}\n${source.textContent.replace(/\n+$/, '')}\n\`\`\`\n\n`;
      }

      // Inline code, but only when it is not the body of a block handled above.
      case 'CODE':
        return `\`${node.textContent}\``;

      case 'STRONG':
      case 'B':
        return `**${children()}**`;
      case 'EM':
      case 'I':
        return `*${children()}*`;
      case 'DEL':
      case 'S':
      case 'STRIKE':
        // Not cosmetic: without it, struck-through text reads as an assertion.
        return `~~${children()}~~`;

      case 'BR':
        return '\n';
      case 'HR':
        return '\n\n---\n\n';

      case 'A': {
        const href = node.getAttribute('href') || '';
        const text = children();
        return href ? `[${text}](${href})` : text;
      }
      case 'IMG': {
        const alt = node.getAttribute('alt') || '';
        const src = node.getAttribute('src') || '';
        return src ? `![${alt}](${src})` : '';
      }

      case 'H1': case 'H2': case 'H3':
      case 'H4': case 'H5': case 'H6':
        return `\n\n${'#'.repeat(Number(tag[1]))} ${children().trim()}\n\n`;

      case 'BLOCKQUOTE': {
        const body = children().trim();
        if (!body) return '';
        return `\n\n${body.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')}\n\n`;
      }

      case 'TABLE':
        return tableToMarkdown(node, (cell) => render(cell, ctx));

      case 'UL':
      case 'OL':
        // The items add their own leading newlines; the list closes itself so
        // whatever follows is not swallowed by the last item.
        return `${children()}\n`;

      case 'LI': {
        const parent = node.parentElement;
        const ordered = parent && parent.tagName === 'OL';
        const index = ordered
          ? [...parent.children].filter((c) => c.tagName === 'LI').indexOf(node) + 1
          : 0;
        const marker = ordered ? `${index}. ` : '- ';

        // A checkbox in an item is a task list, and the state is the point.
        const box = node.querySelector('input[type="checkbox"]');
        const tick = box ? (box.checked || box.hasAttribute('checked') ? '[x] ' : '[ ] ') : '';

        // Leading newlines go too, not just spaces. A *loose* item holds block
        // children (`<li><p>text</p><pre>…</pre></li>`), and those open with a
        // newline — which lands straight after the marker, leaving an empty
        // item and orphaning its own content as a sibling of the list.
        const body = children().replace(/^\s+/, '').trimEnd();

        // Continuation lines are indented to *this item's* content column, not
        // by a constant. `- ` is two columns, `1. ` is three, `10. ` is four,
        // and a task box adds four more. Two spaces under a `1. ` parent is
        // below the content column, so the nested list closed the parent and
        // reopened as a sibling: every list nested under a numbered item came
        // out flat. Blank lines stay blank rather than becoming trailing space.
        const pad = ' '.repeat(marker.length + tick.length);
        return `\n${marker}${tick}${body.replace(/\n(?=[^\n])/g, `\n${pad}`)}`;
      }

      case 'DT':
        return `\n\n**${children().trim()}**`;
      case 'DD':
        return `\n: ${children().trim()}`;

      case 'SUMMARY':
        return `\n\n**${children().trim()}**\n`;

      default:
        // The whole point: a tag nobody listed still comes out readable.
        // Block elements are separated, inline ones flow.
        return BLOCK_TAGS.has(tag) ? `\n${children()}\n` : children();
    }
  };

  return render(element)
    // Trailing spaces left by collapsed whitespace at a line end.
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Send the turn's timings, whatever the outcome.
 *
 * This used to be inline in `onResponseComplete`, which meant **a turn that
 * timed out recorded nothing at all** — and the timeout is the one case the
 * timings were wanted for. `response_timeout` could not say whether our send
 * failed, Gemini never started, or it started and the scrape was lost; the
 * marks that answer that were being taken and then thrown away.
 *
 * `outcome` is what makes the two comparable: a `complete` trace is the
 * baseline a `timeout` trace is read against.
 */
function sendTurnTrace(outcome) {
  if (!turnTrace) return;
  // Sent separately from the reply, so a trace can never delay or break one.
  safeSend({ type: 'turn_trace', payload: {
    model: 'gemini', outcome, stages: turnTrace.stages, chars: turnTrace.chars,
    typed: turnTrace.typed, lines: turnTrace.lines, hidden: turnTrace.hidden,
  } });
  turnTrace = null;
}

/**
 * Called when the response appears to be complete.
 */
function onResponseComplete(responseText) {
  stopResponseObserver();

  traceMark('complete');
  sendTurnTrace('complete');

  // Send to service worker
  safeSend({
    type: 'gemini_response',
    payload: {
      content: responseText,
      complete: true,
      timedOut: false,
      requestId: currentRequestData?.requestId,
      isSubagent: currentRequestData?.isSubagent,
      ...replyTag(),
    },
  });
}

// ── Message Handler ─────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  /*
   * A copy that a newer one has stopped answers nothing (1.72.0). The worker
   * injects a fresh copy into every Gemini tab when it starts, and the newer
   * copy stops this one (`__agentBridgeStop`) — but with the extension still
   * alive this listener kept answering beside it: tabrig showed one prompt
   * typed and sent twice, and a `ping` answered `ready: false` by the stopped
   * copy, first, for a tab that was fine.
   */
  if (bridgeInvalidated) return false;
  const { type, payload } = message;

  switch (type) {
    /**
     * Readiness probe. The service worker polls this instead of sleeping a
     * fixed number of milliseconds after opening or re-injecting into a tab.
     *
     * Two answers, because they fail differently. `ready` means this script is
     * listening and not orphaned. `canType` means the composer is actually in
     * the DOM — which is the real precondition for an inject, and the reason
     * the old waits were seconds long rather than milliseconds.
     */
    /**
     * The service worker driving the completion check on its own clock.
     *
     * `watching` tells it whether a turn is still in flight, so it can stop
     * ticking the moment there is nothing to check rather than on a timer of
     * its own. Message delivery is an event, not a timer, so this arrives at
     * full rate in a hidden tab — which a `setInterval` in this page does not.
     */
    case 'tick_completion':
      if (completionCheck) completionCheck();
      sendResponse({
        watching: !!completionCheck,
        /**
         * "I am one observation away from done — come back sooner."
         *
         * Measured over 74 real turns: every `complete` lands on a ~2000ms
         * boundary (6004, 8966, 10001, 16002, 30064…), because the answer is
         * only noticed on the next tick. A reply that truly finished at 4.2s
         * is delivered at 6s, and the debounce that stopped replies being
         * truncated added a second whole tick on top.
         *
         * The debounce is not the problem — two independent observations is
         * the right rule. Waiting a *slow* interval for the second one is.
         */
        confirmSoon: quietPending(),
      });
      break;

    case 'ping':
      sendResponse({
        ready: bridgeAlive(),
        canType: bridgeAlive() && !!findElement(SELECTORS.inputField),
      });
      break;

    case 'inject_prompt':
      (async () => {
        // A prompt that was stopped mid-typing is backing out; the next one
        // waits for that rather than being refused (v9.9.9).
        if (isInjecting && injectStopped && currentInject) await currentInject.catch(() => {});
        /*
         * Refused before anything is recorded (v9.9.9). `currentRequestData`
         * was overwritten first, so the prompt still going in started its
         * observer under the refused prompt's id, and its reply was taken as
         * that prompt's answer.
         */
        if (isInjecting) {
          sendResponse({ success: false, error: 'the tab was still typing the previous prompt' });
          return;
        }
        currentRequestData = {
          requestId: payload.requestId,
          sendId: payload.sendId || null,
          isSubagent: payload.isSubagent,
          // Between turns (v6.6, #104): when the server sent this, when it got
          // here, and the server's own share of the gap. Folded into the trace.
          sentAt: payload.sentAt,
          receivedAt: Date.now(),
          gap: payload.gap,
        };
        lastInjectError = null;
        injectStopped = false;
        currentInject = injectPrompt(payload.prompt, { thinking: payload.thinking || null });
        const success = await currentInject;
        // Stopped before it was sent: nothing is owed and nothing failed, so it
        // is not reported as a failure (which would reopen the tab).
        if (success === 'cancelled') { sendResponse({ success: true, cancelled: true }); return; }
        // The reason travels with a failure: the worker used to say only
        // "Content script reported failure" (1.56.0).
        sendResponse(success ? { success } : { success, error: lastInjectError || undefined });
      })().catch(err => {
        console.error('[Gemini Bridge] injectPrompt threw:', err);
        sendResponse({ success: false, error: err.message });
      });
      return true; // Async response

    case 'stop_generation':
      // A prompt still going in is taken back before it is sent (v9.9.9).
      if (isInjecting) injectStopped = true;
      // Try to find the stop generating button
      const stopBtn = findElement([
        'button[aria-label*="Stop"]',
        'button[aria-label*="stop"]',
        'button.stop-generating-button',
        'button[mattooltip*="Stop"]'
      ]);
      
      if (stopBtn) {
        stopBtn.click();
        console.log('[Gemini Bridge] Stop button clicked.');
      }
      stopResponseObserver();
      sendResponse({ success: true });
      break;

    case 'new_chat':
      // Navigate to new chat
      window.location.href = 'https://gemini.google.com/app';
      sendResponse({ success: true });
      break;

    case 'discover_models':
      /*
       * Never over a live composer.
       *
       * Reading the picker means opening a menu, and an open menu swallows the
       * next click — including the send. That is the failure this file's own
       * header describes and the reason `switch_model` was given its own lane.
       * Discovery now also fires the moment a tab is created, which is closer
       * to an inject than it has ever been, so the cheap guard is worth having:
       * `isInjecting` is already the flag for "a prompt is going in right now".
       *
       * Declining is free. The end-of-turn poll asks again a few seconds later,
       * when the composer is no longer in use.
       */
      /*
       * Deferred, never dropped.
       *
       * The first cut of this guard answered `{success: false}` to the *worker*
       * and sent nothing to the server — so the server, which is waiting on a
       * `model_options` message, waited out its entire budget and reported that
       * the browser never answered. CLAUDE.md names this exactly: dropping a
       * notification costs a line, dropping a **request** deadlocks whoever is
       * waiting on the answer. I added a request that could be silently
       * declined, which is the thing that rule exists to prevent.
       *
       * Declining is still right — a menu over a live composer swallows the
       * send — but the ask has to survive it. `pendingDiscover` runs the read
       * the moment the inject finishes, which is a second or two later and is
       * the answer the caller actually wanted.
       */
      if (isInjecting) {
        pendingDiscover = true;
        sendResponse({ success: true, deferred: true });
        return false;
      }
      // A read already running answers this one too (v9.9.9.1): a new tab is
      // asked both when it is created and when it says it is ready.
      if (pickerInFlight > 0) {
        sendResponse({ success: true, coalesced: true });
        return false;
      }
      readModelOptions()
        .then((models) => safeSend({ type: 'model_options', payload: { models } }))
        .catch((err) => safeSend({
          type: 'error',
          payload: { op: 'discover_models', message: err.message },
        }));
      sendResponse({ success: true });
      return true;

    case 'switch_model':
      /*
       * Report what the picker *reads*, not what we asked it to read.
       *
       * `switchedTo` used to echo `payload.label` straight back, so the CLI
       * said "Browser mode switched to X" whenever the click did not throw —
       * which is a claim, not an observation.
       *
       * **And it used to buy that observation with a second menu open.** This
       * chained `.then(() => readModelOptions())`, re-opening the picker
       * moments after the click closed it, purely to read `selected` off the
       * items. `selectModelByLabel` already had them in hand from the open it
       * performed itself, and the trigger's `aria-label` carries the current
       * model with no interaction at all — which is what `currentModelLabel`
       * was written for, and what its comment says to use *instead of* this.
       *
       * The cost of ignoring that was a menu left open across the composer
       * while the first prompt of the session was being typed into it, so the
       * send landed on the backdrop. Reported with two screenshots: the picker
       * open over an unsent prompt, with `3.1 Pro` correctly ticked behind it.
       * The switch had worked; the confirmation is what broke the turn.
       */
      /*
       * Never over a live composer — the guard `discover_models` has had since
       * 1.30.0, and the one this arm needed more.
       *
       * Opening the picker puts an overlay across the composer, so the send
       * button sits behind it: `waitForSendButton` finds a control it cannot
       * click, burns its budget, and the turn is lost. Reported with two
       * screenshots — the turn-0 prompt in the composer, the picker open on top
       * of it, nothing sent.
       *
       * The server already defers a **main lane** switch while the lane is
       * busy, which is what fixed that report. It is not enough on its own: a
       * *subagent* switch is dispatched with no lane check, deliberately, on
       * the grounds that its tab is its own — and its tab is exactly the one
       * about to be typed into. The lane is also the server's model of the tab,
       * while `isInjecting` is the tab's own answer, and only one of those two
       * can be wrong about a composer.
       *
       * Deferred, never dropped, for the reason CLAUDE.md gives: dropping a
       * notification costs a line, dropping a *request* leaves whoever is
       * waiting on it waiting. The worst case here is a switch that lands one
       * turn later than asked, which is what the mismatch row exists to say.
       */
      if (isInjecting) {
        pendingSwitch = payload?.label ?? null;
        sendResponse({ success: true, deferred: true });
        return false;
      }
      runSwitchModel(payload?.label);
      sendResponse({ success: true });
      return true;

    case 'set_thinking':
      /*
       * A level chosen in `/effort`, set now (1.65.0). Reported: "thinking
       * levels do not change" — it rode only on the next prompt. Mid-prompt it
       * is left: that prompt, or the next, carries the level anyway. It waits
       * for a model switch sent just before it, since both open the picker.
       */
      if (isInjecting) {
        sendResponse({ success: true, deferred: true });
        return false;
      }
      waitForPickerIdle().then(() => applyThinking(payload?.level)).catch(() => {});
      sendResponse({ success: true });
      return false;

    case 'get_page_status':
      sendResponse({
        success: true,
        url: window.location.href,
        hasInput: !!findElement(SELECTORS.inputField),
        hasSendButton: !!findSendButton(),
        // So a caller can confirm a switch landed. `switch_model` answers
        // `{success:true}` the moment it is *dispatched* — the click and the
        // menu animation are still ahead of it — so the ack cannot be the
        // confirmation, and this is what the worker polls instead.
        model: currentModelLabel(),
      });
      break;

    default:
      sendResponse({ success: false, error: 'Unknown message type' });
  }

  return false;
});

// ── Initialization ──────────────────────────────────────────────────
/*
 * The agent's mark on a link it opened (1.72.0): `#g7k=<32 hex>` for a
 * profile pairing, `#g7k=o` for the tab it opens at start (`#agent-pair=` from
 * older agents too). Read once, handed to the worker with the ready message,
 * then taken out of the address: a fragment is never sent in a request, but
 * the page's own scripts can read it and it would sit in the history.
 */
function takeAgentMark(loc, hist) {
  const mark = String(loc.hash || '').match(/^#(?:g7k|agent-pair)=([0-9a-f]{32}|o)$/)?.[1] || null;
  if (mark) {
    try {
      hist.replaceState(hist.state, '', loc.pathname + loc.search);
    } catch { /* the worker still has it; the address keeps the mark */ }
  }
  return mark;
}
const agentMark = takeAgentMark(window.location, history);
console.log('[Agent CLI] Content script loaded on:', window.location.origin + window.location.pathname);

// Notify service worker that we're ready
safeSend({
  type: 'content_script_ready',
  payload: {
    url: window.location.origin + window.location.pathname,
    ...(agentMark ? { agentMark } : {}),
    timestamp: Date.now(),
  },
});

/**
 * Keep the bridge connected, from the one place that is allowed to persist.
 *
 * The service worker cannot do this for itself. Measured in Chrome 152 against
 * the real extension, refusing every handshake so each attempt is visible: the
 * server sees exactly **two attempts in 75 seconds, 30.0s apart** — and the same
 * 30.0s whether the worker schedules `setTimeout` retries, pings
 * `chrome.runtime.getPlatformInfo()` every five seconds, or holds this port
 * open. Chrome terminates the idle worker regardless, its timers die with it,
 * and `chrome.alarms` clamps to a 30-second floor. That floor was the entire
 * reconnect cadence.
 *
 * A content script is not a service worker. It lives as long as its page, so it
 * can hold the clock. `chrome.runtime.sendMessage` *wakes* the worker, which is
 * the part a port does not do — so this nudges rather than waits.
 *
 * It is well targeted: this only runs in a model tab, and without a model tab
 * there is nothing for the bridge to connect *for*. The worker returns early
 * when the socket is already open, so the steady-state cost is one no-op
 * message every few seconds.
 */
const CONNECT_NUDGE_MS = 3000;
/** Once connected there is nothing to nudge for; this is only a backstop. */
const CONNECT_NUDGE_IDLE_MS = 30000;
let keepAlivePort = null;

function connectToServiceWorker() {
  if (!bridgeAlive()) return;
  try {
    keepAlivePort = chrome.runtime.connect({ name: 'keepAlive' });
    keepAlivePort.onDisconnect.addListener(() => {
      setTimeout(connectToServiceWorker, 1000);
    });
  } catch (err) {
    // Context invalidated — the extension was reloaded under this page.
  }
}
connectToServiceWorker();

/**
 * Nudge hard while disconnected, barely at all once connected.
 *
 * This was a flat 3-second `setInterval` that ran for the life of the page, so
 * an open Gemini tab woke the service worker twenty times a minute forever —
 * a worker that is never allowed to go idle, to solve a problem that only
 * exists while there is nothing to connect to. The fast cadence is worth
 * paying when the agent has just started and the bridge is down; it buys
 * nothing at all when the socket is already open.
 *
 * So the worker answers `connect` with whether it is connected, and the tab
 * backs off to a slow heartbeat when the answer is yes. A `setTimeout` chain
 * rather than an interval, because the delay changes between ticks.
 */
let nudgeTimer = null;

function scheduleConnectNudge(delay) {
  nudgeTimer = setTimeout(async () => {
    const res = await safeSend({ type: 'connect' });
    // No answer means the worker did not reply — treat that as disconnected
    // and keep the fast cadence, which is the case this exists for.
    scheduleConnectNudge(res?.connected ? CONNECT_NUDGE_IDLE_MS : CONNECT_NUDGE_MS);
  }, delay);
}

scheduleConnectNudge(CONNECT_NUDGE_MS);
onInvalidated.push(() => clearTimeout(nudgeTimer));

})();
