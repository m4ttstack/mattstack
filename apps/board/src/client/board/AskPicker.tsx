import { useRef, useState } from 'react';

import { ContextMenu, ICONS } from '@mattstack/tui-kit';
import {
  askSectionHeading,
  type AskPickerModel,
  type AskSection,
} from './ask-picker.ts';
import { ArrowOutGlyph, SearchIcon, SlackLogo } from './icons.tsx';
import { MemberInvadr } from './MemberInvadr.tsx';
import { RoomBars } from './RoomBars.tsx';

/** The sections a search keeps: a team whose name matches keeps everyone,
    any other keeps the people whose name or username matches. A Slack row
    has no name of its own, so it stays only on a team match. */
function narrowed(sections: AskSection[], query: string): AskSection[] {
  const q = query.trim().toLowerCase();
  if (!q) return sections;
  return sections
    .map(s =>
      s.team?.toLowerCase().includes(q)
        ? s
        : {
            ...s,
            slack: undefined,
            people: s.people.filter(
              p =>
                p.name.toLowerCase().includes(q) ||
                p.username.toLowerCase().includes(q)
            ),
          }
    )
    .filter(s => s.people.length > 0 || s.slack);
}

const ROLE_ICON = {
  'code owner': ICONS.shield,
  'your team': ICONS.people,
} as const;

const APPROVAL = {
  needs: { text: 'needs approval', hue: 'amber' },
  approved: { text: 'approved', hue: 'green' },
} as const;

/** The row menu's "request review from…" stage: one list in the Code Owner
    post's order behind a search over every team. Drawn inside the kit menu,
    in its place. A pick goes on to the board's ask confirm. */
export function AskPicker({
  x,
  y,
  subject,
  model,
  onPick,
  onPostSlack,
  onOpen,
  onClose,
}: {
  x: number;
  y: number;
  subject: string;
  model: AskPickerModel;
  onPick: (username: string) => void;
  /** Open the Code Owner post dialog with only `channel` ticked. */
  onPostSlack: (channel: string) => void;
  onOpen: (url: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const slackRow = ({ channel, posted }: NonNullable<AskSection['slack']>) =>
    posted ? (
      <ContextMenu.Item
        label={
          <span className="tui-menu-icon-label">
            <SlackLogo />
            posted in slack
          </span>
        }
        trailing={<ArrowOutGlyph />}
        onClick={() => onOpen(posted)}
      />
    ) : channel ? (
      <ContextMenu.Item
        label={
          <span className="tui-menu-icon-label">
            <SlackLogo />
            post in #{channel}…
          </span>
        }
        onClick={() => onPostSlack(channel)}
      />
    ) : (
      <ContextMenu.Item
        disabled
        label={
          <span className="tui-menu-icon-label">
            <SlackLogo />
            slack channel not known
          </span>
        }
      />
    );

  const section = (s: AskSection) => {
    const { name, role, label } = askSectionHeading(s);
    const badge =
      s.approval && s.approval !== 'checking' && APPROVAL[s.approval];
    return (
      <div
        key={`${s.role}:${s.team ?? ''}`}
        role="group"
        aria-label={
          s.approval === 'checking'
            ? `${label}, checking approval`
            : badge
              ? `${label}, ${badge.text}`
              : label
        }
      >
        <div className="tui-menu-ask-team" aria-hidden="true">
          <span className="tui-menu-ask-name" title={label}>
            {role && (
              <span className="tui-menu-ask-role" title={role}>
                {ROLE_ICON[role]}
              </span>
            )}
            <span className="tui-menu-ask-name-text">{name}</span>
          </span>
          {badge ? (
            <span className="tui-phrase" data-hue={badge.hue}>
              {badge.text}
            </span>
          ) : s.approval === 'checking' ? (
            <span className="tui-menu-ask-state">checking…</span>
          ) : null}
        </div>
        {s.people.map(p => (
          <ContextMenu.Item
            key={p.username}
            label={
              <span className="tui-menu-icon-label">
                <MemberInvadr id={p.username} className="tui-menu-ask-avatar" />
                {p.name}
              </span>
            }
            trailing={p.room && <RoomBars room={p.room} />}
            onClick={() => onPick(p.username)}
          />
        ))}
        {s.slack && slackRow(s.slack)}
      </div>
    );
  };

  const shown = narrowed(model.sections, query);
  return (
    <ContextMenu
      key="asking"
      x={x}
      y={y}
      ariaLabel={`request review for ${subject}`}
      onClose={onClose}
      initialFocusRef={searchRef}
      className="tui-menu-asking"
    >
      <label className="tui-menu-ask-searchbar">
        <SearchIcon />
        <input
          ref={searchRef}
          className="tui-menu-ask-search"
          type="search"
          value={query}
          placeholder="ask someone to review…"
          aria-label="search people and teams"
          onChange={e => setQuery(e.currentTarget.value)}
          onKeyDown={e => {
            const first =
              listRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              first?.focus();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              first?.click();
            }
          }}
        />
      </label>
      <div ref={listRef} className="tui-menu-ask-list">
        {shown.length > 0 ? (
          shown.map(section)
        ) : (
          <div className="tui-menu-ask-empty">
            nobody matches “{query.trim()}”
          </div>
        )}
      </div>
    </ContextMenu>
  );
}
