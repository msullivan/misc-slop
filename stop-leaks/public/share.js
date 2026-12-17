// Shows how to follow a recording from elsewhere: a QR code for a phone, and an
// address and code short enough to type on a laptop. How to connect it is in
// SERVER.md.

import { encode } from './share-qr.js';
import { monitorUrl } from './session-id.js';

const CSS = `
.share { display: flex; flex-wrap: wrap; gap: 20px; align-items: center; }
.share svg { flex: none; width: 190px; height: 190px; border-radius: 8px; }
.share-text { flex: 1 1 260px; min-width: 0; }
.share-text p { margin: 0 0 8px; }
.share-url { font-weight: 700; overflow-wrap: anywhere; }
.share-code { font: 700 32px/1.3 ui-monospace, Menlo, Consolas, monospace; white-space: nowrap; -webkit-user-select: all; user-select: all; }
.share-buttons { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 12px; }
`;

const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
};

// Black on white with the margin of 4 that scanners rely on, whatever the page
// around it looks like.
export function qrSvg(text) {
  const { data, size } = encode(text, { ecc: 'M', border: 4 });
  let path = '';
  data.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x} ${y}h1v1h-1z`; }));
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code with the link to this recording');
  svg.setAttribute('shape-rendering', 'crispEdges');
  for (const [name, fill, d] of [['rect', '#fff'], ['path', '#000', path]]) {
    const shape = document.createElementNS(NS, name);
    shape.setAttribute('fill', fill);
    if (d) shape.setAttribute('d', d);
    else for (const side of ['width', 'height']) shape.setAttribute(side, size);
    svg.append(shape);
  }
  return svg;
}

// Fills the container, or empties it if session is null. `session` is what
// Sync.session gives. Cheap to call again with the same session.
export function showShare(container, session) {
  if (container.dataset.session === (session?.id ?? '')) return;
  container.dataset.session = session?.id ?? '';
  if (!session) return container.replaceChildren();
  if (!document.getElementById('share-css')) document.head.append(Object.assign(el('style'), { id: 'share-css', textContent: CSS }));

  const buttons = el('div', 'share-buttons');
  const button = (label, action) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.onclick = () => action(b);
    buttons.append(b);
  };
  // Both exist only on https and localhost, and share not in every browser.
  if (navigator.clipboard?.writeText) {
    button('Copy link', async (b) => {
      b.textContent = await navigator.clipboard.writeText(session.link).then(() => 'Copied', () => 'Could not copy');
      setTimeout(() => { b.textContent = 'Copy link'; }, 2000);
    });
  }
  // Rejects if the user changes their mind, which is fine.
  if (navigator.share) button('Share link', () => navigator.share({ title: 'stop-leaks', url: session.link }).catch(() => {}));

  container.replaceChildren(el('div', 'share',
    qrSvg(session.link),
    el('div', 'share-text',
      el('p', '', 'To follow this from a phone, scan the code. On a computer, open'),
      el('p', 'share-url', monitorUrl().replace(/^https?:\/\//, '')),
      el('p', '', 'and type'),
      el('p', 'share-code', session.text),
      buttons)));
}
