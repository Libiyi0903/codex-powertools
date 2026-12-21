// Called after the launch scripts verify process ownership. No input events,
// reading message text or navigation. Synthetic tests only run in isolation.
import { readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export function checkComposer(root = document, live = false) {
  const all = selector => [...root.querySelectorAll(selector)];
  const visible = el => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
  const editors = all('[data-codex-composer][contenteditable="true"], .ProseMirror[contenteditable="true"], [role="textbox"][contenteditable="true"]').filter(visible);
  const codexRoots = all('[data-codex-composer-root]').filter(visible);
  const footers = all('[data-composer-footer-responsive], [data-composer-utility-rail]').filter(visible);
  const portals = all('[data-above-composer-conversation-id]');
  const stats = {
    ready: document.readyState === 'complete',
    editableCount: all('[contenteditable="true"],textarea').length,
    embeddedFrames: all('iframe,webview').length,
    editors: editors.length, codexRoots: codexRoots.length, footers: footers.length, portals: portals.length,
    conversationAttribute: portals.some(el => !!el.getAttribute('data-above-composer-conversation-id')),
    toolbarAnchor: false, mounted: false, removed: false,
  };
  if (editors.length !== 1) return stats;
  const owner = editors[0].closest('[data-codex-composer-root]');
  if (live && (!owner || codexRoots.length !== 1 || owner !== codexRoots[0])) return stats;
  // An ambiguous frame or multiple composers cannot be bound safely.
  let container = editors[0].parentElement;
  for (let i = 0; i < 12 && container && container !== document.body; i++, container = container.parentElement) {
    if (owner && !owner.contains(container)) break;
    const candidates = footers.filter(el => container.contains(el) && !el.contains(editors[0]) && !editors[0].contains(el));
    if (!candidates.length && container !== owner) continue;
    const preferred = candidates.filter(el => el.hasAttribute('data-composer-utility-rail'));
    const best = preferred.length ? preferred : candidates;
    if (best.length > 1) break;
    // Compact layouts can hide the footer. Only fall back to a dedicated
    // Codex composer root containing this one editor, never to the page.
    const host = best[0] || owner;
    if (!host || !visible(host)) break;
    stats.toolbarAnchor = !!best.length;
    const marker = document.createElement('span');
    marker.dataset.powertoolsMountProbe = '';
    marker.style.cssText = 'display:inline-block;pointer-events:none;font:600 12px sans-serif;color:white;background:#00765e;padding:3px 7px;border-radius:8px';
    marker.textContent = '挂载检查';
    marker.setAttribute('aria-hidden', 'true');
    if (live) {
      const anchor = (stats.toolbarAnchor ? host : editors[0]).getBoundingClientRect();
      marker.style.position = 'fixed';
      marker.style.left = Math.max(4, Math.min(innerWidth - 45, anchor.left)) + 'px';
      marker.style.top = Math.max(4, Math.min(innerHeight - 25, anchor.top - 26)) + 'px';
      marker.style.zIndex = '9999';
      return (async () => {
        try {
          host.appendChild(marker);
          await new Promise(resolve => setTimeout(resolve, 150));
          const rect = marker.getBoundingClientRect();
          stats.mounted = marker.isConnected && visible(marker) && rect.height > 0 &&
            rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
          await new Promise(resolve => setTimeout(resolve, 1800));
        } finally {
          marker.remove();
          stats.removed = !marker.isConnected;
        }
        return stats;
      })();
    }
    try {
      host.appendChild(marker);
      stats.mounted = marker.isConnected && visible(marker);
    } finally {
      marker.remove();
      stats.removed = !marker.isConnected;
    }
    break;
  }
  return stats;
}

// Synthetic mount in the disposable renderer, not evidence of a real chat.
// Keep the fixture invisible and isolated from the application stylesheet.
async function verifyFixture(check) {
  const fixture = document.createElement('div');
  fixture.style.cssText = 'position:fixed;left:-2000px;top:0;width:400px;pointer-events:none';
  fixture.setAttribute('inert', '');
  const root = fixture.attachShadow({mode:'closed'});
  const frame = document.createElement('section');
  frame.dataset.codexComposerRoot = '';
  const editor = document.createElement('div');
  editor.contentEditable = 'true';
  editor.className = 'ProseMirror';
  const footer = document.createElement('div');
  footer.dataset.composerFooterResponsive = '';
  frame.append(editor, footer);
  root.append(frame);
  const result = {};
  try {
    document.body.append(fixture);
    const run = check(root);
    result.markerRendered = run.mounted;
    result.markerRemoved = run.removed && !footer.childElementCount;
    const timed = await check(root, true);
    result.timedMarker = timed.mounted && timed.removed && !footer.childElementCount;
    footer.remove();
    const compact = check(root);
    result.compactRoot = compact.mounted && compact.removed && !compact.toolbarAnchor;
    frame.append(footer);
    const other = frame.cloneNode(true);
    root.append(other);
    result.ambiguousSkipped = !check(root).mounted;
    frame.remove();
    const again = check(root);
    result.remountedAfterReplacement = again.mounted && again.removed;
    other.remove();
    result.missingSkipped = !check(root).mounted;
    // SVG geometry test with mock windows only, no live account data.
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    root.append(svg);
    function render(data) {
      svg.replaceChildren();
      for (const minutes of [300,10080]) {
        const remaining = data[minutes];
        if (!Number.isFinite(remaining)) continue;
        const circle = document.createElementNS(svg.namespaceURI, 'circle');
        const r = svg.childElementCount ? 6 : 10;
        for (const [k,v] of Object.entries({cx:12,cy:12,r,fill:'none',stroke:'currentColor',
          pathLength:100,'stroke-dasharray':remaining+' 100','data-window':minutes})) {
          circle.setAttribute(k, v);
        }
        svg.append(circle);
      }
      return [...svg.children].filter(c => c.getTotalLength() > 0).map(c => Number(c.dataset.window));
    }
    result.dualOrder = render({300:60,10080:35}).join(',') === '300,10080';
    result.singleWeek = render({10080:78}).join(',') === '10080';
    result.cleared = render({}).length === 0;
  } finally {
    fixture.remove();
    result.fixtureRemoved = !fixture.isConnected;
  }
  return result;
}

async function checkPage(endpoint, useFixture, live = false) {
  const socket = new WebSocket(endpoint);
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(reject, live || useFixture ? 6500 : 1800);
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate',
        params: {
          expression: useFixture
            ? '(' + verifyFixture.toString() + ')(' + checkComposer.toString() + ')'
            : '(' + checkComposer.toString() + ')(document,' + Boolean(live) + ')',
          awaitPromise: true,
          returnByValue: true,
        },
      }));
      socket.onerror = () => { clearTimeout(timeout); reject(); };
      socket.onmessage = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== 1) return;
        clearTimeout(timeout);
        const value = reply.result?.result?.value;
        if (!value || typeof value[useFixture ? 'fixtureRemoved' : 'mounted'] !== 'boolean') return reject();
        resolve(value);
      };
    });
  } finally { socket.close(); }
}

async function probe(profile) {
  const folder = await realpath(profile);
  if (!/^codex-powertools-mount-test-[0-9a-f]{32}[\\/]profile$/i.test(relative(await realpath(tmpdir()), folder))) {
    throw new Error('Expected a temporary test profile');
  }
  const [port, browser] = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
  if (!/^\d{4,5}$/.test(port) || !/^\/devtools\/browser\/[a-f\d-]+$/i.test(browser)) throw new Error('Not ready');
  return checkRenderer(port, browser, false);
}

async function checkRenderer(port, browser, live) {
  const origin = 'http://127.0.0.1:' + port;
  const get = async path => {
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(1700) });
    return response.json();
  };
  const version = await get('/json/version');
  if (!version['Protocol-Version'] || (browser && new URL(version.webSocketDebuggerUrl).pathname !== browser)) {
    throw new Error('Profile mismatch');
  }
  let last = { status: 'no-local-page' };
  const attempts = live ? 60 : 10;
  for (let i = 0; i < attempts; i++) {
    await wait(live ? 1000 : 700);
    const pages = (await get('/json/list')).filter(p => p.type === 'page' && p.url?.startsWith('app:'));
    if (pages.length !== 1) { last = { status: 'no-unique-page' }; continue; }
    const page = pages[0];
    const scheme = new URL(page.url || 'about:blank').protocol;
    if (scheme !== 'app:') {
      last = { status: 'skipped-other-origin', scheme };
      continue;
    }
    const ws = new URL(page.webSocketDebuggerUrl);
    if (ws.origin !== 'ws://127.0.0.1:' + port || !/^\/devtools\/page\/[a-f\d-]+$/i.test(ws.pathname)) {
      throw new Error('Unexpected endpoint');
    }
    try {
      last = { status: 'checked', scheme, ...await checkPage(ws, false, live) };
      if (live) {
        if (last.mounted || last.removed) break;
        continue;
      }
      if (last.mounted || (last.ready && i === 9)) {
        try { last.fixture = await checkPage(ws, true); }
        catch { last.fixture = { status: 'not-verified' }; }
        break;
      }
    } catch {
      last = { status: 'renderer-not-ready', scheme };
      if (live) break;
    }
  }
  return last;
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--one-time') {
      const port = process.argv[3];
      if (!/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error();
      const data = await checkRenderer(port, null, true);
      // Only report an explicit set of non-sensitive fields.
      const result = { status: data.mounted && data.removed ? 'verified' : 'unverified' };
      for (const key of ['ready','editableCount','embeddedFrames','editors','codexRoots','footers','portals',
        'conversationAttribute','toolbarAnchor','mounted','removed']) {
        if (typeof data[key] === 'boolean' || Number.isSafeInteger(data[key])) result[key] = data[key];
      }
      console.log(JSON.stringify(result));
    } else {
      console.log(JSON.stringify(await probe(process.argv[2])));
    }
  }
  catch { process.exitCode = 1; }
}
