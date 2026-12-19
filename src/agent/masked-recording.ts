import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { NO_CAPTURE_CLASS } from '../../shared/environment-values.js';
import { maskCredentials } from '../security/credential-patterns.js';
import { AUTH_PARAMETER_RE, redactionValues } from '../security/redaction.js';

/**
 * A masked recording: what a check's page showed, as rrweb records it, with every configured secret value masked by
 * the browser side before an event is passed on to the live mirror that is filmed (docs/masked-recordings.md). rrweb
 * runs in the page and never holds a secret value; the masking here is what keeps passwords and API keys out of it.
 */

/** A text that shares this many characters with a secret's start or end is masked there (owner, 19 December 2026). */
export const PIECE_LENGTH = 8;
/** One rrweb event: a full snapshot of a 50,000-element page is about 6.4 MB. */
export const MAX_EVENT_CHARS = 16 * 1024 * 1024;

/** What the recorder sends when rrweb could not start. */
const RECORDER_FAILED = '"recorder-failed"';

/** Why part of a recording was left out. Fixed codes, never error text, which can quote a secret value. */
export type GapReason = 'unreadable' | 'too-large' | 'not-masked' | 'recorder-failed';

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stars = (length: number) => '*'.repeat(length);
const utf8 = new TextEncoder();
/** A secret as it can appear in a page or a URL: each symbol as typed or percent-encoded, as browsers and form
 * submissions encode it, and each run of whitespace as whitespace, `%20` or `+`. Case is matched by the caller. */
function secretPattern(value: string): string {
  let out = '', space = false;
  for (const char of value) {
    if (/\s/.test(char)) { if (!space) out += '(?:\\s|%20|\\+)+'; space = true; continue; }
    space = false;
    out += /[A-Za-z0-9]/.test(char) ? char
      : `(?:${escapeRegExp(char)}|${[...utf8.encode(char)].map(byte => `%${byte.toString(16).padStart(2, '0')}`).join('')})`;
  }
  return out;
}
/** rrweb's structural fields. A page that changes how arrays become JSON turns them into strings, which the walk
 * below could not mask piece by piece: such an event is dropped. */
const STRUCTURE = new Set(['node', 'childNodes', 'texts', 'adds', 'removes', 'attributes']);

/**
 * Masks one rrweb event, in place, and returns it. Every string, keys included, loses each configured secret variant in any case, and each
 * authorization URL parameter's value. Text also loses pieces of a secret at its edges, so a secret split across
 * elements or arriving piece by piece is masked without knowing the rest of the page. Text and user-facing attribute
 * values also lose anything that looks like a credential, configured or not (`maskCredentials`); stylesheet text, class
 * names, ids and URL paths keep their shape so the page replays with its styling. Attribute values that are `data:`
 * URLs other than raster images are dropped, SVG included, since it can hold text. Raster images are not scanned.
 */
export function recordingMasker(secrets: readonly string[]): (event: unknown) => unknown {
  const variants = redactionValues(secrets);
  const whole = variants.length ? new RegExp(variants.map(secretPattern).join('|'), 'gi') : undefined;
  const pieces = [...new Set(secrets.map(secret => secret.trim().toLowerCase()).filter(secret => secret.length > PIECE_LENGTH))]
    .map(secret => {
      const grams = new Set<string>();
      for (let index = 0; index + PIECE_LENGTH <= secret.length; index++) grams.add(secret.slice(index, index + PIECE_LENGTH));
      return { secret, grams };
    });
  // Most strings in a snapshot are too short to hold any form of a secret, or have no `=` for an authorization
  // parameter: they skip the expressions. Each symbol or run of whitespace in a pattern matches at least one character.
  const shortest = Math.min(...variants.map(value => value.replace(/\s+/g, ' ').length));
  const maskAll = (text: string) => {
    const masked = whole && text.length >= shortest ? text.replace(whole, match => stars(match.length)) : text;
    return masked.includes('=') ? masked.replace(AUTH_PARAMETER_RE, (match, name: string) => name + stars(match.length - name.length)) : masked;
  };
  const maskText = (text: string) => {
    let out = maskAll(text);
    const start = out.length - out.trimStart().length, end = out.trimEnd().length;
    let core = out.slice(start, end);
    if (core.length < PIECE_LENGTH) return out;
    for (const { secret, grams } of pieces) {
      let lower = core.toLowerCase();
      if (lower.length < secret.length && grams.has(lower.slice(0, PIECE_LENGTH)) && secret.includes(lower)) { core = stars(core.length); continue; }
      if (grams.has(lower.slice(-PIECE_LENGTH))) {
        for (let n = Math.min(secret.length - 1, lower.length); n >= PIECE_LENGTH; n--) {
          if (lower.endsWith(secret.slice(0, n))) { core = core.slice(0, -n) + stars(n); lower = core.toLowerCase(); break; }
        }
      }
      if (grams.has(lower.slice(0, PIECE_LENGTH))) {
        for (let n = Math.min(secret.length - 1, lower.length); n >= PIECE_LENGTH; n--) {
          if (lower.startsWith(secret.slice(-n))) { core = stars(n) + core.slice(n); break; }
        }
      }
    }
    return out.slice(0, start) + core + out.slice(end);
  };
  const maskTextAndCredentials = (text: string) => maskCredentials(maskText(text));
  // Attributes that hold names and styling keep their shape; URL attributes are checked from their query string on.
  const STRUCTURAL = new Set(['class', 'id', 'style', 'for', 'name', 'rel', 'type', 'role', 'lang', 'dir', '_cssText']);
  const URLS = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'cite', 'background', 'data']);
  const maskAttribute = (name: string, value: string) => {
    if (/^\s*data:/i.test(value)) return /^\s*data:image\/(?!svg)/i.test(value) ? value : 'data:,';
    const masked = maskAll(value);
    if (STRUCTURAL.has(name) || name.startsWith('rr_')) return masked;
    if (URLS.has(name)) { const at = masked.search(/[?#]/); return at < 0 ? masked : masked.slice(0, at) + maskCredentials(masked.slice(at)); }
    return maskCredentials(masked);
  };
  // rrweb's own shapes: a node's `textContent`, a mutation's `texts[].value` and an element's `attributes`. The event is
  // masked in place: it is the browser side's own freshly parsed copy, and a snapshot holds hundreds of thousands of
  // objects that need no new copies.
  type Mode = 'any' | 'text' | 'attributes' | 'textChange';
  const walk = (value: unknown, mode: Mode, name = ''): unknown => {
    if (typeof value === 'string') return mode === 'text' ? maskTextAndCredentials(value) : mode === 'attributes' ? maskAttribute(name, value) : maskAll(value);
    if (Array.isArray(value)) {
      const itemMode = mode === 'textChange' ? 'textChange' : 'any';
      for (let index = 0; index < value.length; index++) value[index] = walk(value[index], itemMode);
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    for (const key of Object.keys(object)) {
      const item = object[key];
      if (mode !== 'attributes' && STRUCTURE.has(key) && typeof item === 'string') throw new Error('An rrweb event of an unexpected shape.');
      const child: Mode = mode === 'attributes' ? (typeof item === 'string' ? 'attributes' : 'any')
        : key === 'textContent' ? (object.isStyle ? 'any' : 'text')
        : mode === 'textChange' && key === 'value' ? 'text'
        : key === 'texts' ? 'textChange'
        : key === 'attributes' && item && typeof item === 'object' && !Array.isArray(item) ? 'attributes'
        : 'any';
      const masked = walk(item, child, key), name = maskAll(key);
      if (name !== key) delete object[key];
      object[name] = masked;
    }
    return object;
  };
  return event => walk(event, 'any');
}

/** A masked event, ready for the mirror; a full snapshot is a page load. */
export interface MaskedEvent { json: string; snapshot: boolean }

/** A check's masked recording: each event the page sends is masked and handed back for the mirror. Nothing is handed
 * back unmasked: an event that can't be read or masked, or is too large, is dropped and noted as a gap. */
export class MaskedRecording {
  private readonly mask: (event: unknown) => unknown;
  constructor(secrets: readonly string[], private readonly onGap: (reason: GapReason) => void = () => {}, private readonly maxEventChars = MAX_EVENT_CHARS) {
    this.mask = recordingMasker(secrets);
  }

  accept(payload: unknown): MaskedEvent | undefined {
    if (payload === RECORDER_FAILED) return this.gap('recorder-failed');
    if (typeof payload !== 'string') return this.gap('unreadable');
    if (payload.length > this.maxEventChars) return this.gap('too-large');
    let event: unknown;
    try { event = JSON.parse(payload); } catch { return this.gap('unreadable'); }
    const shape = event as { type?: unknown; timestamp?: unknown } | null;
    if (!shape || typeof shape !== 'object' || typeof shape.type !== 'number' || typeof shape.timestamp !== 'number') return this.gap('unreadable');
    const snapshot = shape.type === 2;
    try { return { json: JSON.stringify(this.mask(event)), snapshot }; } catch { return this.gap('not-masked'); }
  }

  private gap(reason: GapReason): undefined { this.onGap(reason); return undefined; }
}

let rrwebSource: string | undefined;
/** rrweb's self-contained browser build. Its package exports don't name it, so it is found beside the main file. */
function rrwebBuild(): string {
  if (rrwebSource === undefined) {
    const require = createRequire(import.meta.url);
    rrwebSource = readFileSync(join(dirname(require.resolve('rrweb')), 'rrweb.umd.min.cjs'), 'utf8');
  }
  return rrwebSource;
}

/**
 * The init script that starts rrweb in the top document of each page, before the page's own scripts. It takes the
 * binding and removes it from the page, and keeps rrweb out of the page's globals. It holds no secret value: typed
 * field values are masked by rrweb itself, and secrets by the browser side.
 */
export function recorderScript(binding: string, maskSelectors: readonly string[] = []): string {
  const name = JSON.stringify(binding);
  // Contenteditable text and the customer's mask selectors are masked whole; frames and `zc-no-capture` are left out.
  const maskText = JSON.stringify(['[contenteditable]', ...maskSelectors].join(', ')), block = JSON.stringify(`iframe, .${NO_CAPTURE_CLASS}`);
  return `(() => {
  if (window !== window.top || !/^https?:$/.test(location.protocol)) return;
  const send = window[${name}];
  try { delete window[${name}]; } catch {}
  if (typeof send !== 'function') return;
  const module = { exports: {} }; const exports = module.exports; const define = undefined;
${rrwebBuild()}
  const rrweb = module.exports;
  try {
    rrweb.record({
      emit: event => { try { send(JSON.stringify(event)); } catch {} },
      recordAfter: 'DOMContentLoaded', maskAllInputs: true, maskTextSelector: ${maskText}, maskTextFn: text => '*'.repeat(text.length),
      blockSelector: ${block}, recordCanvas: false, inlineStylesheet: true, errorHandler: () => true,
    });
  } catch { try { send(${JSON.stringify(RECORDER_FAILED)}); } catch {} }
})();`;
}

/**
 * The live mirror's page: rrweb's player in live mode, fed masked events as JSON (`__zcFeed`), with a banner where part
 * of the recording was left out (`__zcGap`). It is served on the app's address inside its own browser context, so the
 * replayed page's images and fonts load with the test's cookies, and it runs none of the app's code: rrweb's frame is
 * sandboxed without scripts.
 */
export function mirrorPageHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#fff;overflow:hidden}iframe{border:0;display:block}.replayer-wrapper{position:relative}
.replayer-mouse{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:#ff4f00;opacity:.8;z-index:2}
#zc-gap{position:fixed;inset:0 0 auto 0;z-index:3;display:none;padding:6px 10px;background:#b23500;color:#fff;font:13px system-ui,sans-serif}
</style></head><body><div id="zc-gap">Part of this recording was left out here.</div><div id="root"></div><script>
(() => { const module = { exports: {} }; const exports = module.exports; const define = undefined;
${rrwebBuild()}
const rrweb = module.exports; let replayer, hide;
window.__zcFeed = json => { for (const event of JSON.parse(json)) {
  if (!replayer) { replayer = new rrweb.Replayer([], { root: document.getElementById('root'), liveMode: true, mouseTail: false, showWarning: false, UNSAFE_replayCanvas: false }); replayer.startLive(event.timestamp - 200); }
  replayer.addEvent(event); } };
window.__zcGap = () => { const note = document.getElementById('zc-gap'); note.style.display = 'block'; clearTimeout(hide); hide = setTimeout(() => { note.style.display = 'none'; }, 3000); };
})();</script></body></html>`;
}
