import { useEffect, useState } from 'react';

import type { Owner } from '@mattstack/rt-client';
import type { BoardMR } from '../../data.ts';
import { forgeWord } from '../../mr-ref.ts';
import { isOwnMr } from '../../view.ts';
import { postAction, type ActionResult } from '../api.ts';
import type { BoardMRWithReview, RowMenuState } from '../types.ts';
import { ActionMenu } from './ActionMenu.tsx';
import { joinBullet } from './bullet.ts';
import { useFlockMenu } from './flock-menu-cache.ts';
import { mrRef } from './MrLinks.tsx';
import {
  rowActions,
  type ActionEnv,
  type MenuEntry,
  type RowAction,
  type RunOpts,
} from './row-actions.ts';

/** One MR's right-click menu. The one thing only a single row has is the
    live slack marks: the menu stays open while several are set, so each
    reply's reactions are held here and fed back into rowActions. */
export function ownerEntry(choices: Owner[], owner: Owner | null): MenuEntry {
  const options = choices
    .filter(c => c.handle !== owner?.handle)
    .map(c => ({ value: c.handle, label: c.name, hint: c.handle }));
  if (owner) options.push({ value: ':clear', label: 'Clear owner', hint: '' });
  return {
    key: 'mr-owner',
    label: owner ? joinBullet(['Owner', owner.name]) : 'Assign owner',
    glyph: { kind: 'menu', name: 'people' },
    section: 'agent',
    ...(options.length
      ? {
          pick: {
            title: owner ? 'Replace or clear owner' : 'Assign owner',
            aria: 'MR owner',
            options,
          },
        }
      : { blocked: 'No local chat agents available' }),
  };
}
function RowMenu({
  menu,
  env,
  onRun,
  onOwner,
  onClose,
}: {
  menu: RowMenuState;
  onOwner?: (mr: BoardMRWithReview, handle: string | null) => void;
  env: ActionEnv;
  onRun: (
    action: RowAction,
    mr: BoardMR,
    opts: RunOpts
  ) => Promise<ActionResult | undefined> | undefined;
  onClose: () => void;
}) {
  const mrx = menu.mr as BoardMRWithReview;
  const [reactions, setReactions] = useState<string[]>(
    mrx.slack?.reactions ?? []
  );
  const flock = useFlockMenu(mrx, wantsFlockMenu(mrx, env));
  const live: BoardMRWithReview = mrx.slack
    ? { ...mrx, slack: { ...mrx.slack, reactions } }
    : mrx;
  const showOwner = !!onOwner && !!mrx.consult && wantsFlockMenu(mrx, env);
  const [choices, setChoices] = useState<Owner[]>([]);
  useEffect(() => {
    if (!showOwner) return;
    let current = true;
    void postAction('/respond/owner', {
      mrUrl: mrx.webUrl,
      iid: mrx.iid,
      list: true,
    }).then(r => {
      if (current) setChoices(r.body?.buddies ?? []);
    });
    return () => {
      current = false;
    };
  }, [mrx.webUrl, mrx.iid, showOwner]);
  const actions = rowActions(live, flock ? { ...env, flock } : env);
  return (
    <ActionMenu
      x={menu.x}
      y={menu.y}
      subject={mrRef(mrx)}
      entries={
        showOwner
          ? [...actions, ownerEntry(choices, mrx.consult!.owner)]
          : actions
      }
      forge={forgeWord(mrx)}
      onClose={onClose}
      onRun={async (key, opts) => {
        if (key === 'mr-owner' && opts.pick) {
          onOwner?.(mrx, opts.pick === ':clear' ? null : opts.pick);
          return;
        }
        const action = actions.find(a => a.key === key);
        if (!action) return;
        const result = await onRun(action, menu.mr, opts);
        const next = result?.body?.reactions;
        if (action.request.kind === 'react' && next) setReactions(next);
      }}
    />
  );
}

/** Only the seat's own MRs on a local board have a flock section. */
function wantsFlockMenu(mr: BoardMR, env: ActionEnv): boolean {
  return env.local && isOwnMr(mr, env.self) && !!mr.webUrl;
}

export { RowMenu, wantsFlockMenu };
