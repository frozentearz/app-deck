import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeHtml,
  safeHttpUrl,
  isSafeHref,
  isSafeImgSrc,
  sanitizeElementTree,
  sanitizeSvgElement,
  renderSafeHtml,
  parseBooleanParam,
  validatePortInput,
  redactSecretParams,
  maskSecretParams,
  formatJsonHtml,
} from '../public/sanitize.js';
import { I18N } from '../public/i18n.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

test('sanitize.js helpers handle XSS vectors, URL schemes, booleans, ports, and secrets', () => {
  assert.equal(escapeHtml(`a&b<c>"d"'e'`), 'a&amp;b&lt;c&gt;&quot;d&quot;&#39;e&#39;');
  assert.equal(escapeHtml(0), '0');
  assert.equal(escapeHtml(false), 'false');

  assert.equal(safeHttpUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(safeHttpUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), null);

  assert.equal(isSafeHref('https://example.com'), true);
  assert.equal(isSafeHref('#section'), true);
  assert.equal(isSafeHref('javascript:alert(1)'), false);

  assert.equal(isSafeImgSrc('/api/media?path=/tmp/x.png'), true);
  assert.equal(isSafeImgSrc('data:image/svg+xml,<svg onload=alert(1)>'), false);
  assert.equal(isSafeImgSrc('javascript:alert(1)'), false);

  assert.equal(parseBooleanParam('false'), false);
  assert.equal(parseBooleanParam('0'), false);
  assert.equal(parseBooleanParam('true'), true);
  assert.equal(parseBooleanParam(false), false);

  assert.deepEqual(validatePortInput(''), { valid: true, value: null });
  assert.deepEqual(validatePortInput('6969'), { valid: true, value: 6969 });
  assert.equal(validatePortInput('abc').valid, false);
  assert.equal(validatePortInput('70000').valid, false);

  assert.deepEqual(
    redactSecretParams(
      [{ name: 'token', type: 'secret' }, { name: 'env', type: 'string' }],
      { token: 'secret-val', env: 'prod' }
    ),
    { env: 'prod' }
  );

  // Mock minimal element tree to verify tag & attribute stripping
  let removedScript = false;
  const badHrefAttrs = new Map([['href', 'javascript:alert(1)'], ['onerror', 'alert(1)']]);
  const aNode = {
    nodeType: 1,
    tagName: 'A',
    attributes: [{ name: 'href', value: 'javascript:alert(1)' }, { name: 'onerror', value: 'alert(1)' }],
    childNodes: [],
    hasAttribute: (k) => badHrefAttrs.has(k),
    getAttribute: (k) => badHrefAttrs.get(k),
    setAttribute: (k, v) => badHrefAttrs.set(k, v),
    removeAttribute: (k) => badHrefAttrs.delete(k),
  };
  const scriptNode = {
    nodeType: 1,
    tagName: 'SCRIPT',
    childNodes: [],
    remove: () => { removedScript = true; },
  };
  const root = { childNodes: [scriptNode, aNode] };
  sanitizeElementTree(root);
  assert.equal(removedScript, true);
  assert.equal(badHrefAttrs.has('href'), false);
  assert.equal(badHrefAttrs.has('onerror'), false);
});

test('i18n.js has complete zh/en key parity and required confirm/param type keys', () => {
  const zhKeys = Object.keys(I18N.zh).sort();
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const required of ['confirm', 'typeSecret', 'typeFile', 'typeDirectory', 'invalidPort']) {
    assert.ok(zhKeys.includes(required), `missing i18n key: ${required}`);
  }
});

test('index.html has no inline event handlers, no duplicate i18n script, and dialog ARIA attributes', async () => {
  const html = await readFile(join(publicDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\son(submit|click|load|error)=/i);
  assert.doesNotMatch(html, /src="i18n\.js/i);
  for (const id of ['drawer', 'confirmModal', 'paramModal', 'aiModal']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*role="dialog"[^>]*aria-modal="true"`));
  }
});

test('style.css defines .danger-btn, resolves custom CSS properties, has light-mode dock vars, and responsive rules', async () => {
  const css = await readFile(join(publicDir, 'style.css'), 'utf8');
  assert.match(css, /\.danger-btn\s*\{/);
  assert.match(css, /--dock-text:/);
  assert.match(css, /--code-bg:/);
  assert.match(css, /:focus-visible/);
  assert.doesNotMatch(css, /\.topbar-brand-text/);

  const definedVars = new Set();
  for (const m of css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    definedVars.add(m[1]);
  }
  const missingVars = new Set();
  for (const m of css.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
    if (!definedVars.has(m[1])) missingVars.add(m[1]);
  }
  assert.deepEqual([...missingVars], []);
  assert.match(css, /\.action-tile\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.dock-search-box:focus-within/);
  assert.match(css, /\[data-mode="light"\][^}]*--badge-managed-color:/);
});

test('sanitize.js protects against DOM Clobbering, backslash URLs, secret Dock display, and formatJsonHtml entity splitting', () => {
  assert.equal(typeof maskSecretParams, 'function');
  assert.equal(typeof formatJsonHtml, 'function');

  assert.equal(isSafeHref('/\\evil.com'), false);
  assert.equal(isSafeImgSrc('/\\evil.com/a.png'), false);
  assert.equal(isSafeHref('\x01javascript:alert(1)'), false);

  assert.deepEqual(
    maskSecretParams(
      [{ name: 'token', type: 'secret' }, { name: 'env', type: 'string' }],
      { token: 'secret-val', env: 'prod' }
    ),
    { token: '***', env: 'prod' }
  );

  // formatJsonHtml must highlight keys & strings without corrupting apostrophe &#39;
  const jsonHtml = formatJsonHtml(JSON.stringify({ msg: "it's ok", num: 42 }, null, 2));
  assert.match(jsonHtml, /<span class="json-key">&quot;msg&quot;:<\/span>/);
  assert.match(jsonHtml, /<span class="json-string">&quot;it&#39;s ok&quot;<\/span>/);
  assert.doesNotMatch(jsonHtml, /&#<span/);

  // sanitizeElementTree strips id and non-language-* classes to prevent DOM Clobbering / UI spoofing
  const clobberAttrs = new Map([['id', 'mermaid'], ['class', 'confirm-modal-overlay']]);
  const divNode = {
    nodeType: 1,
    tagName: 'DIV',
    attributes: [{ name: 'id', value: 'mermaid' }, { name: 'class', value: 'confirm-modal-overlay' }],
    childNodes: [],
    hasAttribute: (k) => clobberAttrs.has(k),
    getAttribute: (k) => clobberAttrs.get(k),
    setAttribute: (k, v) => clobberAttrs.set(k, v),
    removeAttribute: (k) => clobberAttrs.delete(k),
  };
  const codeAttrs = new Map([['class', 'language-mermaid foo-spoof']]);
  const codeNode = {
    nodeType: 1,
    tagName: 'CODE',
    attributes: [{ name: 'class', value: 'language-mermaid foo-spoof' }],
    childNodes: [],
    hasAttribute: (k) => codeAttrs.has(k),
    getAttribute: (k) => codeAttrs.get(k),
    setAttribute: (k, v) => codeAttrs.set(k, v),
    removeAttribute: (k) => codeAttrs.delete(k),
  };
  sanitizeElementTree({ childNodes: [divNode, codeNode] });
  assert.equal(clobberAttrs.has('id'), false);
  assert.equal(clobberAttrs.has('class'), false);
  assert.equal(codeAttrs.get('class'), 'language-mermaid');
});

test('app.js enforces sanitization, strict mermaid, custom app id creation, runId sync, and safe keyboard shortcuts', async () => {
  const js = await readFile(join(publicDir, 'app.js'), 'utf8');
  assert.match(js, /from '\.\/sanitize\.js/);
  assert.match(js, /renderSafeHtml\(/);
  assert.match(js, /maskSecretParams\(/);
  assert.match(js, /formatJsonHtml\(/);
  assert.match(js, /language-mermaid/);
  assert.match(js, /querySelectorAll\([^)]*data-probe-id/);
  assert.doesNotMatch(js, /container\.innerHTML\s*=\s*markedLib\.parse/);
  assert.match(js, /securityLevel:\s*'strict'/);
  assert.match(js, /!e\.metaKey\s*&&\s*!e\.ctrlKey\s*&&\s*!e\.altKey/);
  assert.match(js, /data\.lastResult/);
  assert.match(js, /if\s*\(\s*!isEdit\s*\)\s*payload\.id\s*=/);
});

test('Batch 1 regressions: attachRunStream EventSource, SVG case-insensitive strip, i18n keys, CSS cascade/contrast, and safe confirm focus', async () => {
  const html = await readFile(join(publicDir, 'index.html'), 'utf8');
  const css = await readFile(join(publicDir, 'style.css'), 'utf8');
  const js = await readFile(join(publicDir, 'app.js'), 'utf8');

  // 1. Every i18n key referenced in index.html & app.js must exist in I18N.zh and I18N.en (including appTitle)
  assert.ok(I18N.zh.appTitle && I18N.en.appTitle, 'appTitle missing from I18N');
  const htmlKeys = [...html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)].map((m) => m[1]);
  const jsKeys = [...js.matchAll(/\bt\(\s*'([a-zA-Z0-9_]+)'\s*\)/g)].map((m) => m[1]);
  for (const key of new Set([...htmlKeys, ...jsKeys, 'appTitle'])) {
    assert.ok(Object.hasOwn(I18N.zh, key), `missing I18N.zh key: ${key}`);
    assert.ok(Object.hasOwn(I18N.en, key), `missing I18N.en key: ${key}`);
  }

  // 2. index.html #drawer should be inert by default while hidden
  assert.match(html, /id="drawer"[^>]*\binert\b/);

  // 3. CSS cascade, contrast, highlight, and toast solidity
  assert.match(css, /\.dock-body\.markdown-view-container\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /\.dock-body\s+\.highlight-match\b|\.markdown-view-container\s+\.highlight-match\b/);
  assert.match(css, /\[data-mode="light"\]\[data-theme="cyan"\][^}]*--accent:\s*#0e7490/);
  assert.match(css, /\.confirm-modal-icon-wrap\.warning\s*\{/);
  assert.match(css, /\.drawer\.hidden\s*\{[^}]*visibility:\s*hidden/);
  assert.match(css, /\.toast\.error\s*\{[^}]*linear-gradient|color-mix|var\(--panel-elevated\)/);
  assert.doesNotMatch(css, /\.param-chip\s*\{[^}]*color:\s*var\(--accent\)/);

  // 4. sanitize.js exports sanitizeSvgElement and strips camelCase foreignObject / animateTransform / SCRIPT
  assert.equal(typeof sanitizeSvgElement, 'function');
  assert.equal(isSafeHref('//evil.com'), false);
  assert.equal(isSafeImgSrc('//evil.com/a.png'), false);
  const removed = [];
  const makeMockSvgNode = (tagName, attrs = [], children = []) => {
    const map = new Map(attrs);
    return {
      nodeType: 1,
      tagName,
      attributes: attrs.map(([name, value]) => ({ name, value })),
      childNodes: children,
      remove: () => removed.push(tagName),
      removeAttribute: (k) => map.delete(k),
      getAttribute: (k) => map.get(k),
      hasAttribute: (k) => map.has(k),
    };
  };
  const foNode = makeMockSvgNode('foreignObject');
  const animNode = makeMockSvgNode('animateTransform');
  const scriptNode = makeMockSvgNode('SCRIPT');
  const badPath = makeMockSvgNode('a', [['xlink:href', 'javascript:alert(1)'], ['onclick', 'alert(1)']]);
  sanitizeSvgElement({
    childNodes: [foNode, animNode, scriptNode, badPath],
    querySelectorAll: () => [foNode, animNode, scriptNode, badPath],
  });
  assert.deepEqual(removed, ['foreignObject', 'animateTransform', 'SCRIPT']);
  assert.equal(badPath.hasAttribute('xlink:href'), false);
  assert.equal(badPath.hasAttribute('onclick'), false);

  // 5. app.js fixes EventSource creation, Mermaid htmlLabels: false, Shadow DOM SVG isolation, and removes 50ms destructive focus steal
  assert.match(js, /const es = new EventSource\(streamUrl\)/);
  assert.match(js, /activeRunStreams\.set\(runKey,\s*es\)/);
  assert.match(js, /htmlLabels:\s*false/);
  assert.match(js, /sanitizeSvgElement\(/);
  assert.match(js, /attachShadow\(\s*\{\s*mode:\s*'open'\s*\}\s*\)/);
  assert.doesNotMatch(js, /setTimeout\(\(\)\s*=>\s*\{\s*confirmBtn\.focus\(\);\s*\},\s*50\)/);
  assert.doesNotMatch(js, /<h3>\$1<\/h6>/);
});
