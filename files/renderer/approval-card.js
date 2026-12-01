/*
 * Renderer for the Codex-style floating approval / notice cards.
 *
 * The main process owns every decision; this document only paints the given
 * card stack and reports the chosen action id back. A stale revision is
 * ignored by the main process, so a double click can never answer twice.
 */

const api = window.dshApprovalCard;
const stack = document.getElementById('stack');
const template = document.getElementById('card-template');

const ENTER = 160;

let state = { revision: -1, cards: [] };
let current = [];
let measured = -1;
let reportTimer = 0;

/** Codex's six-petal mark, drawn as an SVG mask so it inherits text colour. */
function markMask() {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<path fill="#000" fill-rule="evenodd" d="M12 2.4c1.6 0 3.1.6 4.2 1.7l.6.6.8-.1a4.3 4.3 0 0 1 4.8 3.5l.1.8.7.4a4.3 4.3 0 0 1 1.8 5.8l-.4.7.1.8a4.3 4.3 0 0 1-3.5 4.8l-.8.1-.4.7a4.3 4.3 0 0 1-5.8 1.8l-.7-.4-.8.1a4.3 4.3 0 0 1-4.8-3.5l-.1-.8-.7-.4a4.3 4.3 0 0 1-1.8-5.8l.4-.7-.1-.8a4.3 4.3 0 0 1 3.5-4.8l.8-.1.4-.7A4.3 4.3 0 0 1 12 2.4Zm0 3.1a2.9 2.9 0 0 0-2.9 2.9v.5h-.5a2.9 2.9 0 0 0 0 5.8h.5v.5a2.9 2.9 0 0 0 5.8 0v-.5h.5a2.9 2.9 0 0 0 0-5.8h-.5v-.5A2.9 2.9 0 0 0 12 5.5Z" ' +
    'transform="scale(1)"/></svg>';
  return 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + '")';
}

const MARK = markMask();

function scheduleReport() {
  clearTimeout(reportTimer);
  reportTimer = setTimeout(report, 40);
}

function report() {
  if (!api || typeof api.resize !== 'function') return;
  if (state.revision < 0) return;
  const height = Math.ceil(stack.getBoundingClientRect().height);
  if (height === measured) return;
  measured = height;
  api.resize(state.revision, height);
}

function respond(id, action) {
  if (!api) return;
  const actions = id.querySelector('.actions');
  if (actions?.classList.contains('busy')) return;
  if (actions) {
    actions.classList.add('busy');
    for (const button of actions.querySelectorAll('.action')) {
      if (button.dataset.action === action) button.classList.add('chosen');
      button.disabled = true;
    }
  }
  Promise.resolve(api.respond(state.revision, id.dataset.key, action)).catch(() => {
    actions?.classList.remove('busy');
    for (const button of actions?.querySelectorAll('.action') ?? []) {
      button.classList.remove('chosen');
      button.disabled = false;
    }
  });
}

function primaryAction(card) {
  const list = Array.isArray(card.actions) ? card.actions : [];
  return (list.find((action) => action.tone === 'primary') ?? list[0])?.id;
}

function paintCard(node, card) {
  node.dataset.key = card.key;
  const markNode = node.querySelector('.mark');
  markNode.style.setProperty('--mark-mask', MARK);
  markNode.hidden = card.showMark === false;

  const appNode = node.querySelector('.app');
  appNode.textContent = card.app ?? '';
  appNode.hidden = appNode.textContent === '';

  const titleNode = node.querySelector('.title');
  titleNode.textContent = card.title ?? '';
  titleNode.hidden = titleNode.textContent === '';

  const questionNode = node.querySelector('.question');
  questionNode.textContent = card.question ?? '';

  const moreNode = node.querySelector('.more');
  node.querySelector('.close').hidden = card.closable === false;

  /* The reference card carries no inline "show details" link: the command text
   * lives behind the header overflow button, exactly like Codex's "..." menu. */
  const revealNode = node.querySelector('.reveal');
  const detailNode = node.querySelector('.detail');
  const detail = card.detail ?? '';
  /* No detail means no menu: an overflow button that opens nothing is a dead control. */
  moreNode.hidden = card.showMore === false || detail === '';
  revealNode.hidden = true;
  revealNode.onclick = null;
  detailNode.hidden = true;
  detailNode.textContent = '';
  moreNode.onclick = detail === ''
    ? null
    : () => {
        const open = detailNode.hidden;
        detailNode.hidden = !open;
        detailNode.textContent = open ? detail : '';
        moreNode.setAttribute('aria-expanded', open ? 'true' : 'false');
        scheduleReport();
      };

  const actionsNode = node.querySelector('.actions');
  actionsNode.textContent = '';
  actionsNode.classList.remove('busy');
  const list = Array.isArray(card.actions) ? card.actions : [];
  for (const action of list) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'action';
    button.dataset.action = action.id;
    if (action.tone) button.dataset.tone = action.tone;
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = action.label;
    button.append(label);
    button.addEventListener('click', () => respond(node, action.id));
    actionsNode.append(button);
  }
  actionsNode.hidden = list.length === 0;

  node.querySelector('.close').onclick = () => {
    if (card.cancelAction) respond(node, card.cancelAction);
    else api?.dismiss?.(state.revision, card.key);
  };

  node.classList.toggle('notice', card.kind === 'notice');
}

/** Reconcile the painted cards with the incoming stack, keyed by `key`. */
function render(next) {
  state = next ?? { revision: -1, cards: [] };
  measured = -1;
  const wanted = Array.isArray(state.cards) ? state.cards : [];
  const seen = new Set();

  for (const card of wanted) {
    seen.add(card.key);
    let node = stack.querySelector(`[data-key="${CSS.escape(card.key)}"]`);
    const fresh = node === null;
    if (fresh) {
      node = template.content.firstElementChild.cloneNode(true);
      paintCard(node, card);
      stack.append(node);
      requestAnimationFrame(() => node.classList.add('visible'));
    } else {
      paintCard(node, card);
    }
  }

  for (const node of [...stack.children]) {
    if (seen.has(node.dataset.key)) continue;
    node.classList.add('leaving');
    node.classList.remove('visible');
    setTimeout(() => node.remove(), ENTER);
  }

  requestAnimationFrame(scheduleReport);
}

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const first = stack.querySelector('.card:not(.leaving)');
  const card = state.cards.find((entry) => entry.key === first?.dataset.key);
  if (card === undefined) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (card.cancelAction) respond(first, card.cancelAction);
    else api?.dismiss?.(state.revision, card.key);
    return;
  }
  if (event.key === 'Enter' && !event.repeat) {
    const id = primaryAction(card);
    if (id !== undefined) {
      event.preventDefault();
      respond(first, id);
    }
  }
});

document.addEventListener('contextmenu', (event) => event.preventDefault());
window.addEventListener('resize', scheduleReport);

/* Click-through: the window ignores the mouse except while the pointer is over a card.
 * `setIgnoreMouseEvents(true, { forward: true })` still delivers movement here, so hovering a
 * card can hand input back to this surface while every transparent pixel keeps passing clicks
 * to the window underneath. */
let overCard = false;
function trackPointer(hit) {
  if (hit === overCard) return;
  overCard = hit;
  document.body.classList.toggle('interactive', hit);
  api?.pointer?.(hit);
}
document.addEventListener('pointermove', (event) => {
  const node = event.target instanceof Element ? event.target.closest('.card:not(.leaving)') : null;
  trackPointer(node !== null);
}, { passive: true });
document.addEventListener('pointerleave', () => trackPointer(false));
document.addEventListener('pointerdown', (event) => {
  const node = event.target instanceof Element ? event.target.closest('.card:not(.leaving)') : null;
  if (node === null) trackPointer(false);
});
window.addEventListener('blur', () => trackPointer(false));
new ResizeObserver(scheduleReport).observe(stack);

if (api && typeof api.subscribe === 'function') {
  api.subscribe((next) => render(next));
  Promise.resolve(api.status())
    .then((initial) => {
      if (initial !== undefined && initial !== null) render(initial);
    })
    .catch(() => {});
}
