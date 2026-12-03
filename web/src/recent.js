// The products this browser looked at last, newest first, so the product page can show them
// again. Only the slugs are kept: the cards are loaded fresh, so a price that changed or a
// product taken off the shop never shows up stale.
const KEY = 'recently-viewed';
export const MAX_RECENT = 4;

export function remember(slugs, slug, max = MAX_RECENT) {
  return [slug, ...slugs.filter((s) => s !== slug)].slice(0, max);
}

export function loadRecent() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((s) => typeof s === 'string') : [];
  } catch {
    // private window or a broken value: just nothing to show
    return [];
  }
}

export function saveRecent(slugs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(slugs));
  } catch {
    // storage full or blocked; the list is a nicety, the page works without it
  }
}
