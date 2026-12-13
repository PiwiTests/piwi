import { describe, expect, it } from 'vitest';
import { desktopLanePageName, desktopLanePageSize } from '../app/utils/run-view';

describe('a lane’s row of pages', () => {
  it('names an address of the web by its host and path, without its query', () => {
    expect(desktopLanePageName({ url: 'https://shop.example.com/' })).toBe('shop.example.com');
    expect(desktopLanePageName({ url: 'http://localhost:3000/cart?step=2#pay' })).toBe('localhost:3000/cart');
  });

  it('names any other address as it reads, cut to its length', () => {
    expect(desktopLanePageName({ url: 'about:blank' })).toBe('about:blank');
    const long = `https://shop.example.com/${'a'.repeat(80)}`;
    const name = desktopLanePageName({ url: long });
    expect(name).toHaveLength(48);
    expect(name.endsWith('…')).toBe(true);
    expect(desktopLanePageName({ url: 'not an address' })).toBe('not an address');
  });

  it('shows a viewport, and nothing for a page without one', () => {
    expect(desktopLanePageSize({ width: 1280, height: 720 })).toBe('1280×720');
    expect(desktopLanePageSize({ width: null, height: null })).toBeNull();
  });
});
