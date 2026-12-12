export const money = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export const shortId = (id) => id.slice(0, 8).toUpperCase();

export const date = (iso) =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

// "12.90" or "12,90" -> 1290, or null if it's not a valid price
export function toCents(text) {
  const clean = String(text).trim().replace(/[$\s]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const cents = Math.round(Number(clean) * 100);
  return cents > 0 ? cents : null;
}

export function stockLabel(stock) {
  if (stock === 0) return 'Out of stock';
  if (stock <= 5) return `Only ${stock} left`;
  return 'In stock';
}

// what "buy again" tells the customer: how much went to the cart and what couldn't
export function reorderMessage({ added, skipped }) {
  const units = added.reduce((sum, a) => sum + a.quantity, 0);
  const parts = [units ? `Added ${units} ${units === 1 ? 'item' : 'items'} to the cart.` : 'Nothing could go back to the cart.'];
  const short = added.filter((a) => a.quantity < a.asked).map((a) => `only ${a.quantity} of ${a.name}`);
  const out = skipped.filter((s) => s.reason === 'out of stock').map((s) => s.name);
  const gone = skipped.filter((s) => s.reason === 'gone').map((s) => s.name);
  if (short.length) parts.push(`There was ${short.join(', ')} left.`);
  if (out.length) parts.push(`${out.join(', ')} ${out.length === 1 ? 'is' : 'are'} out of stock.`);
  if (gone.length) parts.push(`${gone.join(', ')} ${gone.length === 1 ? "isn't" : "aren't"} sold anymore.`);
  return parts.join(' ');
}
