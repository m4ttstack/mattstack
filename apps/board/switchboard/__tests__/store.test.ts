import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import type { DraftEnvelope } from '../../src/peer/envelope.ts';
import {
  ENVELOPE_TTL_MS,
  hashToken,
  STATUS_TTL_MS,
  SwitchboardStore,
  UsernameTakenError,
} from '../store.ts';

function makeStore(): SwitchboardStore {
  return new SwitchboardStore(new Database(':memory:'));
}
function draft(id: string, to: string): DraftEnvelope {
  return { id, to, type: 'review-state', sentAt: 1, payload: { k: id } };
}

describe('boards', () => {
  test('register mints a token that auths back to the canonical username', () => {
    const s = makeStore();
    const { token } = s.registerBoard(' Grace ');
    expect(s.authBoard(token)).toBe('grace');
    expect(s.authBoard('wrong')).toBeNull();
  });
  test('re-register rotates: old token dies, new token works', () => {
    const s = makeStore();
    const first = s.registerBoard('ada').token;
    const second = s.registerBoard('ada').token;
    expect(s.authBoard(first)).toBeNull();
    expect(s.authBoard(second)).toBe('ada');
  });
});

describe('publish/inbox/ack', () => {
  test('addressed publish lands only in the recipient inbox, stamped from+receivedAt', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.registerBoard('grace');
    const r = s.publish('ada', draft('e1', 'grace'), 500);
    expect(r).toEqual({ ok: true, delivered: 1 });
    const inbox = s.inbox('grace');
    expect(inbox.length).toBe(1);
    expect(inbox[0]!.from).toBe('ada');
    expect(inbox[0]!.receivedAt).toBe(500);
    expect(s.inbox('ada').length).toBe(0);
  });
  test('unknown recipient is rejected', () => {
    const s = makeStore();
    s.registerBoard('ada');
    expect(s.publish('ada', draft('e1', 'nobody'), 1)).toEqual({
      ok: false,
      error: 'unknown-recipient',
    });
  });
  test('broadcast fans out to everyone except the sender', () => {
    const s = makeStore();
    for (const u of ['ada', 'grace', 'linus']) s.registerBoard(u);
    const r = s.publish('ada', draft('e1', '*'), 1);
    expect(r).toEqual({ ok: true, delivered: 2 });
    expect(s.inbox('grace').length).toBe(1);
    expect(s.inbox('ada').length).toBe(0);
  });
  test('duplicate id for the same recipient is idempotent (at-least-once upstream)', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.registerBoard('grace');
    s.publish('ada', draft('e1', 'grace'), 1);
    s.publish('ada', draft('e1', 'grace'), 2);
    expect(s.inbox('grace').length).toBe(1);
  });
  test('ack deletes only the named ids for that recipient', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.registerBoard('grace');
    s.publish('ada', draft('e1', 'grace'), 1);
    s.publish('ada', draft('e2', 'grace'), 2);
    expect(s.ack('grace', ['e1'])).toBe(1);
    expect(s.inbox('grace').map(e => e.id)).toEqual(['e2']);
  });
  test('inbox is oldest first by receivedAt', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.registerBoard('grace');
    s.publish('ada', draft('e2', 'grace'), 200);
    s.publish('ada', draft('e1', 'grace'), 100);
    expect(s.inbox('grace').map(e => e.id)).toEqual(['e1', 'e2']);
  });
});

describe('prune', () => {
  test('drops envelopes older than the ttl', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.registerBoard('grace');
    s.publish('ada', draft('old', 'grace'), 0);
    s.publish('ada', draft('new', 'grace'), ENVELOPE_TTL_MS);
    expect(s.prune(ENVELOPE_TTL_MS + 1)).toBe(1);
    expect(s.inbox('grace').map(e => e.id)).toEqual(['new']);
  });
});

describe('asks off', () => {
  test('deleteBoard clears the asks-off row, so a re-registered name is askable again', () => {
    const s = makeStore();
    s.registerBoard('ada');
    s.setAsksEnabled('ada', false);
    expect(s.listAskableUsernames()).toEqual([]);
    s.deleteBoard('ada');
    s.registerBoard('ada');
    expect(s.listAskableUsernames()).toEqual(['ada']);
  });
});

describe('orgs', () => {
  function twoOrgs() {
    const db = new Database(':memory:');
    const s = new SwitchboardStore(db);
    const a = s.orgs.create(1).id;
    const b = s.orgs.create(2).id;
    return { db, s, a, b };
  }
  const board = (db: Database, username: string) =>
    db
      .query<{ token_hash: string; org_id: string | null }, [string]>(
        `SELECT token_hash, org_id FROM boards WHERE username = ?`
      )
      .get(username);

  test('a username another org holds is refused, and the first board keeps its token', () => {
    const { s, a, b } = twoOrgs();
    const { token } = s.registerBoard('ada', a);
    expect(() => s.registerBoard(' Ada ', b)).toThrow(UsernameTakenError);
    expect(s.authBoard(token)).toBe('ada');
    expect(s.boardOrg('ada')).toBe(a);
  });

  test('an open invite in another org holds the username', () => {
    const { s, a, b } = twoOrgs();
    s.createInvite('ada', Date.now(), a);
    expect(() => s.registerBoard('ADA', b)).toThrow(UsernameTakenError);
    expect(s.boardOrg('ada')).toBeNull();
    s.createInvite('bob', 1000, a);
    expect(s.registerBoard('bob', b).username).toBe('bob');
    expect(s.boardOrg('bob')).toBe(b);
  });

  test("createInvite(X, orgB) throws UsernameTakenError when org A holds X through a board, and again through an open invite; A's invite stays redeemable", () => {
    const { s, a, b } = twoOrgs();
    const now = Date.now();
    s.registerBoard('ada', a);
    expect(() => s.createInvite(' Ada', now, b)).toThrow(UsernameTakenError);
    const inv = s.createInvite('grace', now, a);
    expect(() => s.createInvite('Grace', now, b)).toThrow(UsernameTakenError);
    const r = s.redeemInvite(inv.code, 'grace', now + 1);
    if (!r.ok) throw new Error(`expected ok, got ${r.error}`);
    expect(s.authBoard(r.token)).toBe('grace');
    expect(s.boardOrg('grace')).toBe(a);
  });

  test('a NULL-org board row (the rollback case) holds its username: register and invite are refused for every org, and the row is unchanged', () => {
    const db = new Database(':memory:');
    const s = new SwitchboardStore(db);
    s.orgs.ensureLegacy(1);
    const b = s.orgs.create(2).id;
    db.run(
      `INSERT INTO boards (username, token_hash, created_at) VALUES (?, ?, ?)`,
      ['eve', hashToken('eve-token'), 3]
    );
    const now = Date.now();
    expect(() => s.registerBoard('eve')).toThrow(UsernameTakenError);
    expect(() => s.registerBoard('Eve', b)).toThrow(UsernameTakenError);
    expect(() => s.createInvite('eve', now)).toThrow(UsernameTakenError);
    expect(() => s.createInvite('eve', now, b)).toThrow(UsernameTakenError);
    expect(board(db, 'eve')).toEqual({
      token_hash: hashToken('eve-token'),
      org_id: null,
    });
  });

  test('a NULL-org open invite holds its username: register and invite are refused for an org, and the row is unchanged', () => {
    const { db, s, a } = twoOrgs();
    const now = Date.now();
    db.run(
      `INSERT INTO invites (code_hash, username, created_at, expires_at) VALUES (?, ?, ?, ?)`,
      [hashToken('eve-code'), 'eve', now, now + 60_000]
    );
    const invite = () =>
      db
        .query<unknown, [string]>(`SELECT * FROM invites WHERE username = ?`)
        .all('eve');
    const before = invite();
    expect(before).toEqual([
      {
        code_hash: hashToken('eve-code'),
        username: 'eve',
        created_at: now,
        expires_at: now + 60_000,
        redeemed_at: null,
        org_id: null,
      },
    ]);
    expect(() => s.registerBoard('eve', a)).toThrow(UsernameTakenError);
    expect(() => s.createInvite('Eve', now, a)).toThrow(UsernameTakenError);
    expect(invite()).toEqual(before);
    expect(s.boardOrg('eve')).toBeNull();
  });

  test('re-register in the same org still reissues', () => {
    const { s, a } = twoOrgs();
    const first = s.registerBoard('ada', a).token;
    const second = s.registerBoard(' ADA ', a).token;
    expect(s.authBoard(first)).toBeNull();
    expect(s.authBoard(second)).toBe('ada');
    expect(s.boardOrg('ada')).toBe(a);
  });

  test("publish to * reaches only the sender's org", () => {
    const { s, a, b } = twoOrgs();
    s.registerBoard('ada', a);
    s.registerBoard('grace', a);
    s.registerBoard('linus', b);
    expect(s.recipients('ada', '*')).toEqual(['grace']);
    expect(s.publish('ada', draft('e1', '*'), 1)).toEqual({
      ok: true,
      delivered: 1,
    });
    expect(s.inbox('grace').length).toBe(1);
    expect(s.inbox('linus').length).toBe(0);
    expect(s.inbox('ada').length).toBe(0);
  });

  test("a direct publish to another org's board is unknown-recipient", () => {
    const { s, a, b } = twoOrgs();
    s.registerBoard('ada', a);
    s.registerBoard('linus', b);
    expect(s.recipients('ada', 'linus')).toEqual([]);
    expect(s.publish('ada', draft('e1', 'linus'), 1)).toEqual({
      ok: false,
      error: 'unknown-recipient',
    });
    expect(s.inbox('linus').length).toBe(0);
  });

  test('listBoards(org) and listAskableUsernames(org) list only that org', () => {
    const { s, a, b } = twoOrgs();
    s.registerBoard('ada', a);
    s.registerBoard('grace', a);
    s.registerBoard('linus', b);
    s.setAsksEnabled('grace', false);
    expect(s.listBoards(a).map(r => [r.username, r.org])).toEqual([
      ['ada', a],
      ['grace', a],
    ]);
    expect(s.listBoards().map(r => [r.username, r.org])).toEqual([
      ['ada', a],
      ['grace', a],
      ['linus', b],
    ]);
    expect(s.listAskableUsernames(a)).toEqual(['ada']);
    expect(s.listAskableUsernames(b)).toEqual(['linus']);
    expect(s.listAskableUsernames()).toEqual(['ada', 'linus']);
  });

  test("deleteBoard with another org's id returns false and keeps the board", () => {
    const { s, a, b } = twoOrgs();
    const { token } = s.registerBoard('linus', b);
    expect(s.deleteBoard('linus', a)).toBe(false);
    expect(s.authBoard(token)).toBe('linus');
    expect(s.deleteBoard('Linus', b)).toBe(true);
    expect(s.authBoard(token)).toBeNull();
  });

  test('registerBoard with no org after a non-legacy org exists throws name-an-org', () => {
    const { s } = twoOrgs();
    expect(() => s.registerBoard('ada')).toThrow('name-an-org');
    expect(() => s.createInvite('ada')).toThrow('name-an-org');
    expect(s.orgs.legacyId()).toBeNull();
    expect(s.listBoards()).toEqual([]);
  });
});

describe('board status', () => {
  function oneOrg() {
    const s = makeStore();
    const org = s.orgs.create(1).id;
    for (const u of ['ada', 'grace']) s.registerBoard(u, org);
    return { s, org };
  }

  test('a second status replaces the first', () => {
    const { s, org } = oneOrg();
    s.setStatus('ada', 'Zmlyc3Q=', 10);
    s.setStatus('Ada', 'c2Vjb25k', 20);
    expect(s.statusesSince(org, 0, 20)).toEqual({
      cursor: 20,
      boards: ['ada'],
      statuses: { ada: { sealed: 'c2Vjb25k', receivedAt: 20 } },
    });
  });

  test('clearing removes it, and is fine to repeat', () => {
    const { s, org } = oneOrg();
    s.setStatus('ada', 'Zmlyc3Q=', 10);
    s.clearStatus('ada');
    s.clearStatus('ada');
    expect(s.statusesSince(org, 0, 10)).toEqual({
      cursor: 0,
      boards: [],
      statuses: {},
    });
  });

  test('a status lasts exactly the ttl, then prune deletes the row', () => {
    const db = new Database(':memory:');
    const s = new SwitchboardStore(db);
    const org = s.orgs.create(1).id;
    for (const u of ['ada', 'grace']) s.registerBoard(u, org);
    const now = STATUS_TTL_MS + 100;
    s.setStatus('ada', 'b2xk', 99);
    s.setStatus('grace', 'bGl2ZQ==', 100);
    expect(s.statusesSince(org, 0, now).boards).toEqual(['grace']);
    expect(Object.keys(s.statusesSince(org, 0, now).statuses)).toEqual([
      'grace',
    ]);
    s.prune(now);
    expect(
      db
        .query<{ username: string }, []>(`SELECT username FROM board_status`)
        .all()
    ).toEqual([{ username: 'grace' }]);
  });

  test('a cursor returns only what changed, and everyone who has a status', () => {
    const { s, org } = oneOrg();
    s.setStatus('ada', 'YWRh', 10);
    s.setStatus('grace', 'Z3JhY2U=', 11);
    const { cursor } = s.statusesSince(org, 0, 11);
    expect(cursor).toBe(11);
    s.setStatus('ada', 'YWdhaW4=', 12);
    expect(s.statusesSince(org, cursor, 12)).toEqual({
      cursor: 12,
      boards: ['ada', 'grace'],
      statuses: { ada: { sealed: 'YWdhaW4=', receivedAt: 12 } },
    });
  });

  test("one org's page never names another org's board", () => {
    const { s, org } = oneOrg();
    const other = s.orgs.create(2).id;
    s.registerBoard('linus', other);
    s.setStatus('ada', 'YWRh', 10);
    s.setStatus('linus', 'bGludXM=', 11);
    expect(s.statusesSince(org, 0, 11)).toEqual({
      cursor: 10,
      boards: ['ada'],
      statuses: { ada: { sealed: 'YWRh', receivedAt: 10 } },
    });
    expect(s.statusesSince(other, 0, 11).boards).toEqual(['linus']);
  });

  test('a status goes with its board, so a name moving org takes nothing along', () => {
    const { s, org } = oneOrg();
    const other = s.orgs.create(2).id;
    s.setStatus('ada', 'YWRh', 10);
    s.deleteBoard('ada');
    s.registerBoard('ada', other);
    expect(s.statusesSince(org, 0, 10).boards).toEqual([]);
    expect(s.statusesSince(other, 0, 10).boards).toEqual([]);
  });

  test('a status for a board deleted mid-request is not kept for the name', () => {
    const { s, org } = oneOrg();
    s.deleteBoard('ada');
    s.setStatus('ada', 'YWRh', 10);
    s.registerBoard('ada', org);
    expect(s.statusesSince(org, 0, 10).boards).toEqual([]);
  });

  test('a row left by a relay that deleted the board without knowing statuses is not inherited', () => {
    const db = new Database(':memory:');
    const s = new SwitchboardStore(db);
    const org = s.orgs.create(1).id;
    const other = s.orgs.create(2).id;
    s.registerBoard('ada', org);
    s.setStatus('ada', 'YWRh', 10);
    db.run(`DELETE FROM boards WHERE username = 'ada'`);
    s.registerBoard('ada', other);
    expect(s.statusesSince(other, 0, 10).boards).toEqual([]);
  });

  test('nor one whose name that relay also gave to another org', () => {
    const db = new Database(':memory:');
    const s = new SwitchboardStore(db);
    const org = s.orgs.create(1).id;
    const other = s.orgs.create(2).id;
    s.registerBoard('ada', org);
    s.setStatus('ada', 'YWRh', 10);
    db.run(`UPDATE boards SET org_id = ? WHERE username = 'ada'`, [other]);
    expect(s.statusesSince(other, 0, 10)).toEqual({
      cursor: 0,
      boards: [],
      statuses: {},
    });
    s.setStatus('ada', 'bmV3', 11);
    expect(s.statusesSince(other, 0, 11).boards).toEqual(['ada']);
  });

  test('a token reissue keeps the status', () => {
    const { s, org } = oneOrg();
    s.setStatus('ada', 'YWRh', 10);
    s.registerBoard('ada', org);
    expect(s.statusesSince(org, 0, 10).boards).toEqual(['ada']);
  });
});
