/**
 * Credentials found by what they look like, configured or not: the keys, tokens and labelled passwords an app can show
 * during a test (docs/masked-recordings.md). Recordings and screenshots mask them, as they mask configured secrets.
 * Over-masking is the safe side: an order number or hash that looks like a key is masked too.
 */

/** Known key and token formats, after GitHub secret scanning and gitleaks. Each match is a credential as a whole. */
const KNOWN_FORMATS = [
  /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{10,}/,
  /\bwhsec_[0-9A-Za-z]{16,}/,
  /\bgh[pousr]_[0-9A-Za-z]{30,}/,
  /\bgithub_pat_[0-9A-Za-z_]{40,}/,
  /\bxox[abprs]-[0-9A-Za-z-]{10,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bsk-(?:proj-|ant-)?[0-9A-Za-z_-]{20,}/,
  /\beyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/,
];

/** A long unbroken run of letters and digits, mixed: a generated key, token or reset code. */
const RANDOM_TOKEN = /(?=[0-9A-Za-z_+/-]*\d)(?=[0-9A-Za-z_+/-]*[A-Za-z])[0-9A-Za-z_+/-]{24,}={0,2}/;

/** The value after a label that names it a credential and a `:` or `=`: "Password: Summer2026!", "API key = abc123". */
const LABELLED = /(\b(?:password|passwd|passcode|pwd|pin|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|client[ _-]?secret)\b[ \t]*[:=][ \t]*)("[^"\s]{4,}"|'[^'\s]{4,}'|[^\s"'<>,;]{4,})/i;
/** An HTTP authorization value: "Bearer abc…", "Basic dXNl…". */
const AUTH_SCHEME = /(\b(?:Bearer|Basic)[ \t]+)([0-9A-Za-z._~+/=-]{16,})/;

const global = (pattern: RegExp) => new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
// One pass for every whole-match detector; a string with none of their marks skips them all.
const WHOLE = new RegExp([...KNOWN_FORMATS, RANDOM_TOKEN].map(pattern => `(?:${pattern.source})`).join('|'), 'g');
const ANY_MARK = /\d|[:=]|-----|Bearer|Basic/;
const LABELLED_GLOBAL = [LABELLED, AUTH_SCHEME].map(global);

/** Masks every credential-shaped part of a text with `*` of the same length. */
export function maskCredentials(text: string): string {
  if (text.length < 4 || !ANY_MARK.test(text)) return text;
  let out = text.replace(WHOLE, match => '*'.repeat(match.length));
  for (const pattern of LABELLED_GLOBAL) out = out.replace(pattern, (_match, label: string, value: string) => label + '*'.repeat(value.length));
  return out;
}

/** The same detectors as one expression, for a screenshot to cover each element whose text matches: one pass over the
 * page instead of one per detector. The labelled rule covers the element holding both the label and its value. Case is
 * ignored throughout, which only masks more. */
export const CREDENTIAL_TEXT: RegExp = new RegExp([...KNOWN_FORMATS, RANDOM_TOKEN, LABELLED, AUTH_SCHEME].map(pattern => `(?:${pattern.source})`).join('|'), 'i');
