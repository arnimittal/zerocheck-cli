/**
 * What recordings and screenshots mask besides secrets and credentials (docs/masked-recordings.md): CSS selectors whose
 * text is masked, per environment, and the class `zc-no-capture`, which leaves an element out as a box.
 */

/** The class that leaves an element out of recordings and screenshots, whatever the configuration. */
export const NO_CAPTURE_CLASS = 'zc-no-capture';

/** Checks a list of CSS selectors. Whether each parses is checked in the browser, before a check starts. */
export function validateMaskSelectors(value: unknown, label = 'mask_selectors'): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50 || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 500)) {
    throw new Error(`${label} must list up to 50 CSS selectors.`);
  }
  return value.map(item => (item as string).trim());
}
