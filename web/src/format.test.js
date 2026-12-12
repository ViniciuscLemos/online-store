import { describe, expect, it } from 'vitest';
import { money, reorderMessage, shortId, stockLabel, toCents } from './format';
import { remember } from './recent';

describe('buy again', () => {
  it('says how much went back and what did not', () => {
    expect(reorderMessage({ added: [{ name: 'Mug', quantity: 2, asked: 2 }], skipped: [] })).toBe('Added 2 items to the cart.');
    expect(
      reorderMessage({
        added: [{ name: 'Mug', quantity: 1, asked: 3 }],
        skipped: [
          { name: 'Cap', reason: 'out of stock' },
          { name: 'Old shirt', reason: 'gone' },
        ],
      }),
    ).toBe("Added 1 item to the cart. There was only 1 of Mug left. Cap is out of stock. Old shirt isn't sold anymore.");
    expect(reorderMessage({ added: [], skipped: [{ name: 'Cap', reason: 'out of stock' }] })).toBe(
      'Nothing could go back to the cart. Cap is out of stock.',
    );
  });
});

describe('format', () => {
  it('formats cents as dollars', () => {
    expect(money(1490)).toBe('$14.90');
    expect(money(123456)).toBe('$1,234.56');
  });

  it('reads a typed price', () => {
    expect(toCents('12.90')).toBe(1290);
    expect(toCents('12,9')).toBe(1290);
    expect(toCents('$ 5')).toBe(500);
    expect(toCents('0')).toBe(null);
    expect(toCents('abc')).toBe(null);
    expect(toCents('1.234')).toBe(null);
  });

  it('labels the stock', () => {
    expect(stockLabel(0)).toBe('Out of stock');
    expect(stockLabel(3)).toBe('Only 3 left');
    expect(stockLabel(40)).toBe('In stock');
  });

  it('shortens the order id', () => {
    expect(shortId('3f2a9c1e-aaaa-bbbb')).toBe('3F2A9C1E');
  });
});

describe('recently viewed', () => {
  it('keeps the last ones, newest first and each once', () => {
    expect(remember([], 'mug')).toEqual(['mug']);
    expect(remember(['mug', 'tee'], 'tee')).toEqual(['tee', 'mug']);
    expect(remember(['a', 'b', 'c', 'd'], 'e')).toEqual(['e', 'a', 'b', 'c']);
  });
});
