import { expect, test } from 'bun:test';

import { brand } from '@mattstack/brand/names';
import { authorizeStructural } from './lifecycle.ts';

test('user caller may remove a user record', () => {
  expect(
    authorizeStructural({ name: 'a', managedBy: 'user' }, 'user', false)
  ).toEqual({ ok: true });
});

test("user caller on an rt-managed record gets the spec's exact 409", () => {
  const v = authorizeStructural(
    { name: 'gitq', managedBy: 'rt' },
    'user',
    false
  );
  expect(v.ok).toBe(false);
  if (!v.ok) {
    expect(v.status).toBe(409);
    expect(v.body.managedBy).toBe('rt');
    expect(v.body.message).toBe(
      `Managed by ${brand.displayName}: remove it anyway with \`deck remove gitq --force\``
    );
    expect(v.body.message).not.toContain('uninstall');
    expect(v.body.escapeHatch).toBe('?force=true');
  }
});

test('rt caller on a user record gets the symmetric refusal', () => {
  const v = authorizeStructural(
    { name: 'myapp', managedBy: 'user' },
    'rt',
    false
  );
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.body.message).toContain('Managed by user');
});

test('the registrar itself passes; force is the escape hatch for everyone', () => {
  expect(
    authorizeStructural({ name: 'gitq', managedBy: 'rt' }, 'rt', false).ok
  ).toBe(true);
  expect(
    authorizeStructural({ name: 'gitq', managedBy: 'rt' }, 'user', true).ok
  ).toBe(true);
});

test("Deck's own record is 409-gated to `deck uninstall`", () => {
  const v = authorizeStructural(
    { name: 'deck', managedBy: 'deck' },
    'user',
    false
  );
  expect(v.ok).toBe(false);
  if (!v.ok)
    expect(v.body.message).toBe('This is Deck itself: `deck uninstall`');
});

test('a pre-rename self-row (managedBy local) is still recognized as Deck itself', () => {
  // Local -> Deck rename: an upgrading machine's self-row may still carry
  // the pre-rename managedBy id until `deck setup` next runs and migrates
  // it (registry/bootstrap.ts). Until then, this check must still read it
  // as the platform, not as an ordinary user-managed app.
  const v = authorizeStructural(
    { name: 'local', managedBy: 'local' },
    'user',
    false
  );
  expect(v.ok).toBe(false);
  if (!v.ok)
    expect(v.body.message).toBe('This is Deck itself: `deck uninstall`');
});
