import { describe, expect, it } from 'vitest';
import { lanePageName, lanePageSize } from '../src/pages';

describe('a lane’s row of pages', () => {
  it('names an address of the web by its host and path, without its query', () => {
    expect(lanePageName({ url: 'https://shop.example.com/' })).toBe('shop.example.com');
    expect(lanePageName({ url: 'http://localhost:3000/cart?step=2#pay' })).toBe('localhost:3000/cart');
  });

  it('names any other address as it reads, cut to its length', () => {
    expect(lanePageName({ url: 'about:blank' })).toBe('about:blank');
    const long = `https://shop.example.com/${'a'.repeat(80)}`;
    const name = lanePageName({ url: long });
    expect(name).toHaveLength(48);
    expect(name.endsWith('…')).toBe(true);
    expect(lanePageName({ url: 'not an address' })).toBe('not an address');
  });

  it('shows a viewport, and nothing for a page without one', () => {
    expect(lanePageSize({ width: 1280, height: 720 })).toBe('1280×720');
    expect(lanePageSize({ width: null, height: null })).toBeNull();
  });
});
