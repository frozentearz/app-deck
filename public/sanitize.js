/**
 * Pure frontend sanitization & validation utilities (shared by app.js & unit tests).
 */

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeHttpUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {}
  return null;
}

export function isSafeHref(href) {
  if (!href || typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed) || trimmed.startsWith('//')) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isSafeImgSrc(src) {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed) || trimmed.startsWith('//')) return false;
  if (trimmed.startsWith('/api/media?') || trimmed.startsWith('/')) {
    return true;
  }
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'blockquote', 'pre', 'code',
  'strong', 'b', 'em', 'i', 'del', 's', 'u', 'sub', 'sup', 'mark', 'kbd',
  'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'div', 'span', 'input', 'details', 'summary',
]);

const DROP_WITH_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'noscript',
]);

// Omit 'id' to prevent DOM Clobbering (#mermaid, #confirmModal, #toast); restrict 'class' to safe language-* tokens
const ALLOWED_ATTRS = new Set([
  'class', 'title', 'alt', 'href', 'target', 'rel', 'src',
  'type', 'checked', 'disabled', 'align', 'colspan', 'rowspan', 'open',
]);

export function sanitizeElementTree(root) {
  if (!root || !root.childNodes) return;
  const children = Array.from(root.childNodes);
  for (const node of children) {
    if (node.nodeType === 3) continue; // Text node
    if (node.nodeType !== 1) {
      node.remove?.();
      continue;
    }
    const tag = String(node.tagName || '').toLowerCase();
    if (DROP_WITH_CONTENT_TAGS.has(tag)) {
      node.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      // Replace disallowed wrapper tags (e.g., font/center/custom) with text content cleanly
      const txt = node.textContent || '';
      if (node.ownerDocument?.createTextNode && root.replaceChild) {
        root.replaceChild(node.ownerDocument.createTextNode(txt), node);
      } else {
        node.remove();
      }
      continue;
    }

    // Filter attributes
    for (const attr of Array.from(node.attributes || [])) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || !ALLOWED_ATTRS.has(name)) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href') {
        if (!isSafeHref(attr.value)) node.removeAttribute('href');
      } else if (name === 'src') {
        if (tag !== 'img' || !isSafeImgSrc(attr.value)) node.removeAttribute('src');
      } else if (name === 'class') {
        const safeClasses = String(attr.value || '')
          .split(/\s+/)
          .filter((cls) => /^language-[a-z0-9-]+$/i.test(cls));
        if (safeClasses.length > 0) {
          node.setAttribute('class', safeClasses.join(' '));
        } else {
          node.removeAttribute('class');
        }
      } else if (name === 'type' && tag === 'input') {
        if (attr.value.toLowerCase() !== 'checkbox') {
          node.removeAttribute('type');
        }
      }
    }

    if (tag === 'input') {
      if ((node.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
        node.remove();
        continue;
      }
      node.setAttribute('disabled', '');
    }

    if (tag === 'a' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }

    sanitizeElementTree(node);
  }
}

export function renderSafeHtml(rawHtml) {
  if (typeof DOMParser === 'undefined' || !document?.createElement) {
    return escapeHtml(rawHtml);
  }
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  sanitizeElementTree(doc.body);
  return doc.body.innerHTML;
}

const SVG_UNSAFE_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'foreignobject',
  'animate',
  'animatetransform',
  'animatemotion',
  'set',
]);

/**
 * Strip unsafe elements and event/script attributes from a parsed SVG tree
 * (case-insensitive to defeat XML camelCase bypasses like <foreignObject>).
 */
export function sanitizeSvgElement(svgRoot) {
  if (!svgRoot) return;
  const allNodes = typeof svgRoot.querySelectorAll === 'function'
    ? Array.from(svgRoot.querySelectorAll('*'))
    : [];
  if (allNodes.length === 0 && Array.isArray(svgRoot.childNodes)) {
    const walk = (n) => {
      allNodes.push(n);
      for (const ch of n.childNodes || []) walk(ch);
    };
    for (const ch of svgRoot.childNodes) walk(ch);
  }
  for (const node of allNodes) {
    const tag = String(node.tagName || '').toLowerCase();
    if (SVG_UNSAFE_TAGS.has(tag)) {
      if (typeof node.remove === 'function') node.remove();
      continue;
    }
    for (const attr of Array.from(node.attributes || [])) {
      const name = attr.name.toLowerCase();
      const val = String(attr.value || '').replace(/[\x00-\x20\x7f]/g, '');
      if (name.startsWith('on')) {
        node.removeAttribute(attr.name);
      } else if (
        (name === 'href' || name === 'xlink:href' || name === 'formaction') &&
        (/^(?:javascript|data|vbscript):/i.test(val) || /\\/.test(val))
      ) {
        node.removeAttribute(attr.name);
      }
    }
  }
}

export function parseBooleanParam(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === '' || s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  }
  return Boolean(val);
}

export function validatePortInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { valid: true, value: null };
  if (!/^\d+$/.test(s)) return { valid: false, value: null };
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { valid: false, value: null };
  return { valid: true, value: n };
}

export function redactSecretParams(paramDefs = [], params = {}) {
  if (!params || typeof params !== 'object') return {};
  const secretKeys = new Set(
    (paramDefs || []).filter((p) => p.type === 'secret').map((p) => p.name)
  );
  const cleaned = {};
  for (const [k, v] of Object.entries(params)) {
    if (!secretKeys.has(k)) cleaned[k] = v;
  }
  return cleaned;
}

export function maskSecretParams(paramDefs = [], params = {}) {
  if (!params || typeof params !== 'object') return undefined;
  const secretKeys = new Set(
    (paramDefs || []).filter((p) => p.type === 'secret').map((p) => p.name)
  );
  if (secretKeys.size === 0) return { ...params };
  const masked = {};
  for (const [k, v] of Object.entries(params)) {
    masked[k] = secretKeys.has(k) && v !== '' && v !== null && v !== undefined ? '***' : v;
  }
  return masked;
}

export function formatJsonHtml(jsonStr) {
  const tokenRe = /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g;
  let result = '';
  let lastIdx = 0;
  for (const m of String(jsonStr).matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      result += escapeHtml(jsonStr.slice(lastIdx, idx));
    }
    const token = m[0];
    let cls = 'json-number';
    if (token.startsWith('"')) {
      cls = token.endsWith(':') ? 'json-key' : 'json-string';
    } else if (token === 'true' || token === 'false') {
      cls = 'json-boolean';
    } else if (token === 'null') {
      cls = 'json-null';
    }
    result += `<span class="${cls}">${escapeHtml(token)}</span>`;
    lastIdx = idx + token.length;
  }
  if (lastIdx < String(jsonStr).length) {
    result += escapeHtml(String(jsonStr).slice(lastIdx));
  }
  return result;
}
