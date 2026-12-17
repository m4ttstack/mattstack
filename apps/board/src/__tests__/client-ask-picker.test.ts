import { describe, expect, test } from 'bun:test';

import {
  askPickerModel,
  askSectionHeading,
  type AskPickerModel,
} from '../client/board/ask-picker.ts';
import { boardPeople } from '../client/board/people.ts';

const teams = [
  {
    name: 'billing',
    members: [{ username: 'ines', name: 'Ines Duarte' }],
  },
  {
    name: 'checkout',
    members: [{ username: 'ada' }, { username: 'rae', name: 'Rae Marlow' }],
  },
  {
    name: 'sprockets',
    members: [
      { username: 'sam', name: 'Sam Whitlow' },
      { username: 'nia', name: 'Nia Okoro' },
      { username: 'odile' },
    ],
  },
  { name: 'ledger', members: [{ username: 'kofi' }] },
];

const env = {
  roster: ['ada', 'rae'],
  peers: ['rae', 'sam', 'nia', 'ines'],
  teams,
  ownTeam: 'checkout',
  people: boardPeople({ allMembers: [], mrs: [], teams }),
};

const mine = (extra: object = {}) =>
  ({ author: { username: 'ada' }, ...extra }) as never;

const usernames = (people: Array<{ username: string }>) =>
  people.map(p => p.username);

const rows = (model: AskPickerModel | null) =>
  model!.sections.map(g => [
    g.team,
    g.role,
    g.approval ?? null,
    g.people.map(p => p.username),
    g.slack ?? null,
  ]);

describe('askPickerModel with a person owner', () => {
  const ellie = (extra: object = {}) => ({
    person: 'ellie-dev',
    section: '@ellie-dev',
    approved: false,
    ...extra,
  });
  const peopleEnv = {
    ...env,
    peers: [...env.peers, 'ellie-dev'],
    people: boardPeople({
      allMembers: [{ username: 'ellie-dev', name: 'Ellie Dev' }],
      mrs: [],
      teams,
    }),
  };

  test('lists the person under a block headed by the owner token', () => {
    const model = askPickerModel(mine({ ownerTeams: [ellie()] }), peopleEnv);
    expect(rows(model)).toContainEqual([
      '@ellie-dev',
      'owner',
      'needs',
      ['ellie-dev'],
      null,
    ]);
  });

  test('omits a person who is not an enrolled peer', () => {
    const model = askPickerModel(mine({ ownerTeams: [ellie()] }), env);
    expect(model!.sections.map(g => g.team)).not.toContain('@ellie-dev');
  });

  test('omits a person already engaged on the PR', () => {
    const model = askPickerModel(
      mine({
        ownerTeams: [ellie()],
        peerReviews: [{ reviewer: 'ellie-dev' }],
      }),
      peopleEnv
    );
    expect(model!.sections.map(g => g.team)).not.toContain('@ellie-dev');
  });

  test('offers no Slack post for a person with nobody to ask', () => {
    const model = askPickerModel(mine({ ownerTeams: [ellie()] }), {
      ...env,
      canPostOwners: true,
    });
    expect(model!.sections.map(g => g.team)).not.toContain('@ellie-dev');
  });

  test('a lowercased owner login asks as the peer spelling, with the full name', () => {
    const mixedEnv = {
      ...env,
      peers: [...env.peers, 'MattG'],
      people: boardPeople({
        allMembers: [{ username: 'MattG', name: 'Matt Goodwin' }],
        mrs: [],
        teams,
      }),
    };
    const owner = { person: 'mattg', section: '@mattg', approved: false };
    const model = askPickerModel(mine({ ownerTeams: [owner] }), mixedEnv);
    const block = model!.sections.find(g => g.team === '@mattg');
    expect(block).toMatchObject({ role: 'owner', approval: 'needs' });
    expect(block!.people).toEqual([
      { username: 'MattG', name: 'Matt Goodwin' },
    ]);

    const engagedModel = askPickerModel(
      mine({ ownerTeams: [owner], peerReviews: [{ reviewer: 'MattG' }] }),
      mixedEnv
    );
    expect(engagedModel!.sections.map(g => g.team)).not.toContain('@mattg');
  });

  test('leaves an approved person out', () => {
    const model = askPickerModel(
      mine({ ownerTeams: [ellie({ approved: true })] }),
      peopleEnv
    );
    expect(model!.sections.map(g => g.team)).not.toContain('@ellie-dev');
  });
});

describe('askPickerModel', () => {
  test('your team, then each owning team still to approve, then the rest with approved owners marked', () => {
    const model = askPickerModel(
      mine({
        ownerTeams: [
          { team: 'billing', approved: true },
          { team: 'sprockets', approved: false },
        ],
      }),
      env
    );
    expect(rows(model)).toEqual([
      ['checkout', 'mine', null, ['rae'], null],
      ['sprockets', 'owner', 'needs', ['nia', 'sam'], null],
      ['billing', 'owner', 'approved', ['ines'], null],
    ]);
  });

  test('an owning team whose approval is not read yet keeps its place among the needed ones', () => {
    const model = askPickerModel(
      mine({
        ownerTeams: [
          { team: 'billing', approved: true },
          { team: 'sprockets', approved: null },
        ],
      }),
      env
    );
    expect(rows(model).map(r => r.slice(0, 3))).toEqual([
      ['checkout', 'mine', null],
      ['sprockets', 'owner', 'checking'],
      ['billing', 'owner', 'approved'],
    ]);
  });

  test('a needed owning team with no board offers the Slack post in its channel where the repo can post to code owners', () => {
    const ownerTeams = [
      { team: 'ledger', channel: 'pod-ledger', approved: false },
    ];
    expect(
      rows(
        askPickerModel(mine({ ownerTeams }), { ...env, canPostOwners: true })
      )
    ).toContainEqual([
      'ledger',
      'owner',
      'needs',
      [],
      { channel: 'pod-ledger' },
    ]);
  });

  test("once the team's channel has the post, its Slack row links there", () => {
    const ownerTeams = [
      {
        team: 'ledger',
        channel: 'pod-ledger',
        approved: false,
        posted: 'https://slack.example/p1',
      },
    ];
    expect(
      rows(
        askPickerModel(mine({ ownerTeams }), { ...env, canPostOwners: true })
      )
    ).toContainEqual([
      'ledger',
      'owner',
      'needs',
      [],
      { channel: 'pod-ledger', posted: 'https://slack.example/p1' },
    ]);
  });

  test('a needed channel no team claims is headed by the channel, with its Slack post', () => {
    const ownerTeams = [{ channel: 'intake-auto', approved: false }];
    expect(
      rows(
        askPickerModel(mine({ ownerTeams }), { ...env, canPostOwners: true })
      )
    ).toContainEqual([
      '#intake-auto',
      'owner',
      'needs',
      [],
      { channel: 'intake-auto' },
    ]);
  });

  test('a needed section naming no channel is headed by the section, with no channel to post in', () => {
    const ownerTeams = [{ section: 'SpareParts', approved: false }];
    expect(
      rows(
        askPickerModel(mine({ ownerTeams }), { ...env, canPostOwners: true })
      )
    ).toContainEqual(['SpareParts', 'owner', 'needs', [], {}]);
  });

  test('an approved owner with no team leaves the list', () => {
    const ownerTeams = [
      { channel: 'intake-auto', approved: true },
      { section: 'SpareParts', approved: true },
    ];
    expect(
      rows(
        askPickerModel(mine({ ownerTeams }), { ...env, canPostOwners: true })
      ).map(r => r[0])
    ).toEqual(['checkout', 'billing', 'sprockets']);
  });

  test('my own team owning a section badges the your-team heading', () => {
    const own = (approved: boolean | null) =>
      rows(
        askPickerModel(
          mine({
            ownerTeams: [
              {
                team: 'checkout',
                channel: 'pod-checkout',
                mine: true,
                approved,
              },
            ],
          }),
          env
        )
      ).slice(0, 2);
    expect(own(false)).toEqual([
      ['checkout', 'mine', 'needs', ['rae'], null],
      ['billing', 'other', null, ['ines'], null],
    ]);
    expect(own(true)[0]![2]).toBe('approved');
    expect(own(null)[0]![2]).toBe('checking');
  });

  test('an owning team with nobody to ask leaves the list when nothing can be offered instead', () => {
    const model = askPickerModel(
      mine({
        ownerTeams: [
          { team: 'ledger', approved: false },
          { team: 'kiosk', approved: true },
        ],
      }),
      env
    );
    expect(rows(model).map(r => r[0])).toEqual([
      'checkout',
      'billing',
      'sprockets',
    ]);
    const approved = askPickerModel(
      mine({ ownerTeams: [{ team: 'ledger', approved: true }] }),
      { ...env, canPostOwners: true }
    );
    expect(rows(approved).map(r => r[0])).not.toContain('ledger');
  });

  test('every other team with someone to ask follows, in directory order', () => {
    expect(rows(askPickerModel(mine(), env))).toEqual([
      ['checkout', 'mine', null, ['rae'], null],
      ['billing', 'other', null, ['ines'], null],
      ['sprockets', 'other', null, ['nia', 'sam'], null],
    ]);
  });

  test('a person is shown by their roster name, else their username', () => {
    const model = askPickerModel(mine(), env)!;
    expect(model.sections[2]!.people).toEqual([
      { username: 'nia', name: 'Nia Okoro' },
      { username: 'sam', name: 'Sam Whitlow' },
    ]);
  });

  test('a teammate takes the name their team entry carries', () => {
    const model = askPickerModel(mine(), env)!;
    expect(model.sections[0]!.people).toEqual([
      { username: 'rae', name: 'Rae Marlow' },
    ]);
  });

  test('someone already engaged with the MR is offered nowhere', () => {
    const model = askPickerModel(
      mine({
        ownerTeams: [{ team: 'sprockets', approved: false }],
        peerReviews: [{ reviewer: 'nia', status: 'reviewing', updatedAt: 1 }],
      }),
      env
    );
    expect(rows(model)[1]).toEqual([
      'sprockets',
      'owner',
      'needs',
      ['sam'],
      null,
    ]);
  });

  test('before the relay has said who is enrolled, every member counts', () => {
    const model = askPickerModel(mine(), { ...env, peers: undefined });
    expect(rows(model)[2]![3]).toEqual(['nia', 'odile', 'sam']);
  });

  test('with no teammate to ask, the list starts at the other teams', () => {
    const model = askPickerModel(mine(), { ...env, roster: ['ada'] });
    expect(rows(model).map(r => r[0])).toEqual(['billing', 'sprockets']);
  });

  test('a board with no other team still gets the list, with just its own team', () => {
    expect(rows(askPickerModel(mine(), { ...env, teams: [] }))).toEqual([
      ['checkout', 'mine', null, ['rae'], null],
    ]);
  });

  test('nobody to ask anywhere leaves no picker', () => {
    expect(
      askPickerModel(mine(), { ...env, roster: ['ada'], peers: [] })
    ).toBeNull();
  });

  test('an ask still outstanding on the MR leaves no picker', () => {
    expect(
      askPickerModel(
        mine({ sentNudge: { display: 'requested', reviewer: 'rae' } }),
        env
      )
    ).toBeNull();
  });
});

describe('askSectionHeading', () => {
  const section = (team: string | null, role: 'mine' | 'owner' | 'other') => ({
    team,
    role,
    people: [],
  });

  test('an owning team names the team; the role rides an icon and the label', () => {
    expect(askSectionHeading(section('billing', 'owner'))).toEqual({
      name: 'billing',
      role: 'code owner',
      label: 'billing, code owner',
    });
  });

  test("the seat's own team names the team with the your team role", () => {
    expect(askSectionHeading(section('checkout', 'mine'))).toEqual({
      name: 'checkout',
      role: 'your team',
      label: 'checkout, your team',
    });
  });

  test('a seat with no team of its own reads your team, with no icon', () => {
    expect(askSectionHeading(section(null, 'mine'))).toEqual({
      name: 'your team',
      label: 'your team',
    });
  });

  test('any other team is just its name', () => {
    expect(askSectionHeading(section('ledger', 'other'))).toEqual({
      name: 'ledger',
      label: 'ledger',
    });
  });

  test('no heading joins its parts with a dot', () => {
    for (const role of ['mine', 'owner', 'other'] as const) {
      const h = askSectionHeading(section('billing', role));
      expect(`${h.name}${h.label}`).not.toContain('\u00b7');
    }
  });
});

describe('askPickerModel and room', () => {
  const people = (model: AskPickerModel | null) =>
    model!.sections.flatMap(s => s.people);
  const peerStatus = {
    rae: { reviews: 2 as const },
    sam: { reviews: 1 as const },
  };

  test('each person carries the room their board reported', () => {
    const listed = people(askPickerModel(mine(), { ...env, peerStatus }));
    expect(listed.find(p => p.username === 'rae')!.room).toEqual({
      level: 2,
      text: 'getting full: several reviews',
    });
    expect(listed.find(p => p.username === 'sam')!.room!.level).toBe(1);
  });

  test('a status is found whatever case the roster spells the person in', () => {
    const listed = people(
      askPickerModel(mine(), {
        ...env,
        roster: ['ada', 'Rae'],
        peers: ['Rae'],
        peerStatus,
      })
    );
    expect(listed).toContainEqual(
      expect.objectContaining({
        username: 'Rae',
        room: { level: 2, text: 'getting full: several reviews' },
      })
    );
  });

  test('someone with no status is still listed, with no room, and the order never changes', () => {
    const without = askPickerModel(mine(), env);
    const withRoom = askPickerModel(mine(), { ...env, peerStatus });
    expect(rows(withRoom)).toEqual(rows(without));
    expect(people(withRoom).find(p => p.username === 'nia')).not.toHaveProperty(
      'room'
    );
    for (const p of people(without)) expect(p).not.toHaveProperty('room');
  });

  test('a login named like an object method has no status', () => {
    const listed = people(
      askPickerModel(mine(), {
        ...env,
        roster: ['ada', 'constructor'],
        peers: ['constructor'],
        peerStatus,
      })
    );
    expect(listed[0]!.username).toBe('constructor');
    expect(listed[0]).not.toHaveProperty('room');
  });
});
