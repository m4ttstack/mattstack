import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { OUT, SVG, polygons, render } from '../gen-splash-horse';

describe('splash horse', () => {
  test('SplashHorse.swift is what the startup SVG generates', () => {
    expect(readFileSync(OUT, 'utf8')).toBe(render(readFileSync(SVG, 'utf8')));
  });

  test('each M starts a polygon', () => {
    expect(polygons('M1 2L3 4L5 6ZM7 8L9 10Z')).toEqual([[[1, 2], [3, 4], [5, 6]], [[7, 8], [9, 10]]]);
  });

  test('a curve command is refused, not dropped', () => {
    expect(() => polygons('M1 2C3 4 5 6 7 8Z')).toThrow('unsupported');
  });

  test('every reveal layer keeps its delay and the fixed layers have none', () => {
    const swift = render(readFileSync(SVG, 'utf8'));
    expect(swift).toContain('Layer(role: .sparkle, reveal: 0.845');
    expect(swift).toContain('Layer(role: .body, reveal: nil');
  });
});
