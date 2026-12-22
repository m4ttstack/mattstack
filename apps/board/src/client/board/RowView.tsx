import { useEffect } from 'react';

import { SelectBox, Tooltip } from '@mattstack/tui-kit';
import type { BoardMR } from '../../data.ts';
import { extractTicketId, ticketUrl } from '../../ticket.ts';
import {
  behindToken,
  flattenStack,
  nestStacks,
  statusFlags,
} from '../../view.ts';
import type { BoardMRWithReview, RowContext } from '../types.ts';
import { bandSource } from './ask-band.ts';
import { AskBand } from './AskBand.tsx';
import { ThreadsLink } from './CommentsDrawer.tsx';
import { ago, getSlackMarks, rowTitle } from './format.ts';
import {
  ArrowDownGlyph,
  ArrowOutGlyph,
  FlagGlyph,
  ReadyFlagGlyph,
  SlackLogo,
} from './icons.tsx';
import { MemberInvadr } from './MemberInvadr.tsx';
import { mrRef } from './MrLinks.tsx';
import { useBoardPeople, usePeople } from './people.ts';
import { ReadyMark } from './ReadyMark.tsx';
import { rowStatus, statusPhrase, statusReasons } from './row-status.ts';
import { RowNote } from './RowNote.tsx';
import type { TicketMatch } from './search.ts';
import {
  furthestAcross,
  marksTip,
  reactorsOf,
  slackLadder,
} from './slack-ladder.ts';
import { slackPosts } from './slack-posts.ts';
import { StatusDot } from './StatusDot.tsx';
import { StatusLine } from './StatusLine.tsx';
import {
  commentCount,
  markSeen,
  seenCount,
  threadNewness,
} from './threads-seen.ts';

/** Plain click opens the MR in GitLab; right-click opens the row action menu
    (wired separately). Clicks on inner links/buttons are left to those.
    While anything is selected the board is in selection mode, and a click
    toggles the row instead, so picking several needs no aiming at boxes. */
function onRowClick(e: React.MouseEvent, mr: BoardMR, ctx: RowContext) {
  if ((e.target as HTMLElement).closest('a, button, input, label')) return;
  if (ctx.selected.size > 0 && mr.webUrl) {
    ctx.onToggleSelect(mr.webUrl);
    return;
  }
  if (mr.webUrl) {
    markSeen(mr.webUrl, commentCount(mr));
    window.open(mr.webUrl, '_blank', 'noopener');
  }
}

function StatusFlags({
  mr,
  nested = false,
}: {
  mr: BoardMR;
  nested?: boolean;
}) {
  return (
    <>
      {statusFlags(mr, { nested }).map(f => (
        <span
          key={f.key}
          className="tui-flag"
          data-flag={f.key}
          title={f.title}
        >
          <FlagGlyph kind={f.key} />
          {f.text}
        </span>
      ))}
    </>
  );
}

/** The pill's tooltip carries the merge blockers: the gutter dot has the same
    tip, but it yields to the checkbox under the pointer. */
function StatusPhrase({ mr }: { mr: BoardMR }) {
  const { text, hue } = statusPhrase(mr);
  return (
    <span className="tui-phrase" data-hue={hue} title={statusReasons(mr)}>
      {text}
    </span>
  );
}

/** A teammate's board said this MR is ready for review. A draft, merged or
    closed row no longer needs the heads-up, so it hides without a write. */
function ReadyNoticeMark({ mr, now }: { mr: BoardMRWithReview; now: number }) {
  const n = mr.readyNotice;
  if (!n || mr.isDraft || mr.state === 'merged' || mr.state === 'closed')
    return null;
  const name = n.fromName ?? n.from;
  const tip = `${name} flagged this ready for review ${ago(new Date(n.receivedAt).toISOString(), now)} ago`;
  return (
    <Tooltip tip={tip}>
      <span
        className="tui-mark tui-ready-notice"
        role="img"
        aria-label={tip}
        title=""
      >
        <ReadyFlagGlyph />
      </span>
    </Tooltip>
  );
}

/** Line 0's Slack ladder: the furthest reaction as the emoji Slack shows
    for it, then the brand-colored logo once the MR is posted. Nothing
    renders before that. */
function SlackMarks({
  mr,
  onChoose,
  open,
}: {
  mr: BoardMRWithReview;
  onChoose?: (mr: BoardMRWithReview) => void;
  /** Its chooser is open. */
  open?: boolean;
}) {
  const team = slackLadder(mr.slack, getSlackMarks());
  const posts = slackPosts(mr);
  if (!team.posted && posts.length === 0) return null;
  const several = posts.length > 1 && !!onChoose;
  // With several posts the mark is the furthest any channel reached, and
  // its count says how many channels reached it.
  const across = several ? furthestAcross(posts, getSlackMarks()) : null;
  const mark = across ? across.mark : team.mark;
  const permalink = posts[0]?.permalink;
  const marks = (
    <>
      {mark && (
        <span className="tui-mark" data-slack-stage={mark.stage}>
          {mark.glyph}
        </span>
      )}
      {mark && across && (
        <span className="tui-slack-count">{across.count}</span>
      )}
      <span className="tui-mark" data-slack-logo="" aria-hidden>
        <SlackLogo />
      </span>
      {several && <span className="tui-slack-count">{posts.length}</span>}
    </>
  );
  // With a permalink the marks are the way into the thread, so they wear the
  // row tool's button shape; without one there is nothing to open and they
  // stay the plain marks they were.
  if (!permalink)
    return (
      <Tooltip tip="posted in slack">
        <span className="tui-row-marks" title="">
          {marks}
        </span>
      </Tooltip>
    );
  const tip = marksTip(
    mark,
    mark
      ? reactorsOf(several ? posts : posts.slice(0, 1), mark.emoji)
      : undefined,
    across ? { reached: across.count, posts: posts.length } : undefined
  );
  // The empty title keeps the row's native "right-click for actions" from
  // showing over the kit tooltip.
  const button = (
    <button
      type="button"
      className="tui-row-marks tui-copy-inline"
      data-active={open ? '' : undefined}
      title=""
      aria-label={tip ?? 'open in slack'}
      onClick={e => {
        e.stopPropagation();
        if (several) onChoose!(mr);
        else window.open(permalink, '_blank', 'noopener');
      }}
    >
      {marks}
    </button>
  );
  return tip ? <Tooltip tip={tip}>{button}</Tooltip> : button;
}

/** The facts line's right rail: the thread count (the drawer's entry) and
    the age as the corner anchor. Newness is measured against the count the
    board last recorded for this MR; a first sighting, or a count that fell
    below the record, rewrites that baseline after commit, so an abandoned
    render never records a count the user did not see. */
function Rail({
  mr,
  now,
  self,
  onOpenComments,
}: {
  mr: BoardMR;
  now: number;
  self: string | null;
  onOpenComments: (mr: BoardMR) => void;
}) {
  const count = commentCount(mr);
  const seen = mr.webUrl ? seenCount(mr.webUrl) : null;
  const newness = threadNewness(seen, count);
  const { record } = newness;
  const webUrl = mr.webUrl;
  useEffect(() => {
    if (record !== null && webUrl) markSeen(webUrl, record);
  }, [record, webUrl]);
  const grew = seen === null ? 0 : count - seen;
  const mine = self !== null && mr.author.username === self;
  const awaitYou = mine ? (mr.threadSummary?.awaiting ?? 0) : 0;
  const my = mr.myThreads;
  const me = self
    ? mr.reviews.reviewers.find(r => r.username === self)
    : undefined;
  const approved = me?.reviewState === 'APPROVED';
  const replied =
    !mine &&
    !approved &&
    !!my &&
    my.awaiting === 0 &&
    my.replied + my.resolved > 0;
  return (
    <span className="tui-rail">
      {count > 0 && (
        <ThreadsLink
          count={count}
          fresh={newness.fresh}
          grew={grew}
          awaitYou={awaitYou}
          replied={replied}
          onOpen={() => {
            if (mr.webUrl) markSeen(mr.webUrl, count);
            onOpenComments(mr);
          }}
        />
      )}
      <span className="tui-age" title="last updated">
        {ago(mr.updatedAt, now)}
      </span>
    </span>
  );
}

/** The header line's identity slot when the view mixes authors (the All
    view grouped by anything but author). */
function AuthorTag({ mr }: { mr: BoardMRWithReview }) {
  const people = usePeople(mr);
  return (
    <span className="tui-author-tag">
      <MemberInvadr id={mr.author.username} className="tui-avatar" />
      {people.full(mr.author.username)}
    </span>
  );
}

/** The facts line's identity after the iid: the ticket, as a Linear link.
    The branch's only fact worth the space is the ticket it carries, so the
    branch itself shows only when no ticket can be read off it. */
function TicketTag({ ticket }: { ticket: string }) {
  return (
    <a
      className="tui-ticket-tag"
      href={ticketUrl(ticket)}
      target="_blank"
      rel="noopener noreferrer"
      title={`open ${ticket} in Linear`}
      onClick={e => e.stopPropagation()}
    >
      {ticket}
      <ArrowOutGlyph />
    </a>
  );
}

function rowKey(mr: BoardMRWithReview) {
  return mr.webUrl ?? mr.repositoryId + '/' + mr.iid;
}

// Let the two ends clip independently so the matched term stays in view.
function TicketTitle({ match }: { match: TicketMatch }) {
  const { title, term } = match;
  const start = title.toLowerCase().indexOf(term);
  // Keep the space next to the word when the prefix ellipsizes from the left.
  const prefixEnd =
    start > 0 && /\s/.test(title[start - 1]!) ? start - 1 : start;
  const end = start + term.length;
  return (
    <span className="tui-ticket-match" title={title}>
      <span>
        <bdi>{title.slice(0, prefixEnd)}</bdi>
      </span>
      <strong>{title.slice(prefixEnd, end)}</strong>
      <span>{title.slice(end)}</span>
    </span>
  );
}

function RowView({
  explanations,
  mrs,
  now,
  showAuthor,
  ctx,
}: {
  explanations?: ReadonlyMap<BoardMRWithReview, TicketMatch>;
  mrs: BoardMRWithReview[];
  now: number;
  showAuthor: boolean;
  ctx: RowContext;
}) {
  const people = useBoardPeople();
  const renderRow = (mr: BoardMRWithReview, depth: number) => {
    const ticket = extractTicketId(mr.sourceBranch, mr.title);
    const reason = explanations?.get(mr);
    const nested = depth > 0;
    const status = rowStatus(mr, now, ctx.draftResolved, ctx.self, people);
    const behind = behindToken(mr);
    const url = mr.webUrl;
    const noteOpen = !!url && ctx.noteEditing === url;
    return (
      <div
        key={rowKey(mr)}
        className={nested ? 'tui-row tui-row-nested' : 'tui-row'}
        data-mr-iid={mr.iid}
        data-mr-url={url ?? undefined}
        data-tone={status.bar ?? undefined}
        data-note={mr.note || noteOpen ? '1' : undefined}
        data-ask={bandSource(mr, ctx.self) ? '1' : undefined}
        data-local={ctx.local ? '1' : undefined}
        title={ctx.local ? 'right-click for actions' : undefined}
        onClick={e => onRowClick(e, mr, ctx)}
        onContextMenu={e => ctx.onContext(e, mr)}
      >
        {status.bar && (
          <span className="tui-row-bar" data-tone={status.bar} aria-hidden />
        )}
        <div className="tui-row-pick">
          <StatusDot mr={mr} />
          {url && (
            <SelectBox
              checked={ctx.selected.has(url)}
              onToggle={() => ctx.onToggleSelect(url)}
            />
          )}
        </div>
        <div className="tui-row-body">
          <div className="tui-row-0">
            <span className="tui-row-lead">
              {showAuthor && <AuthorTag mr={mr} />}
              <ReadyMark mr={mr} />
              <StatusFlags mr={mr} nested={nested} />
              {behind && (
                <span className="tui-behind" title={behind.title}>
                  <ArrowDownGlyph />
                  {behind.text}
                </span>
              )}
            </span>
            <ReadyNoticeMark mr={mr} now={now} />
            <SlackMarks
              mr={mr}
              onChoose={ctx.onOpenSlackPosts}
              open={!!url && ctx.slackPostsOpen === url}
            />
            <StatusPhrase mr={mr} />
          </div>
          <div className="tui-row-1">
            <span className="tui-title">{rowTitle(mr.title, ticket)}</span>
          </div>
          <div className="tui-row-2">
            <span className="tui-mr-iid">{mrRef(mr)}</span>
            {ticket ? (
              <TicketTag ticket={ticket} />
            ) : (
              <span className="tui-branch">{mr.sourceBranch}</span>
            )}
            {reason && <TicketTitle match={reason} />}
            {mr.diff && (
              <span
                className="tui-diff"
                title={`${mr.diff.filesChanged} files changed`}
              >
                <span className="tui-adds">+{mr.diff.additions}</span>{' '}
                <span className="tui-dels">−{mr.diff.deletions}</span>
              </span>
            )}
            <Rail
              mr={mr}
              now={now}
              self={ctx.self}
              onOpenComments={ctx.onOpenComments}
            />
          </div>
          <StatusLine mr={mr} status={status} ctx={ctx} />
          {(mr.note || noteOpen) && (
            <RowNote mr={mr} ctx={ctx} editing={noteOpen} now={now} />
          )}
        </div>
        <AskBand mr={mr} ctx={ctx} />
      </div>
    );
  };
  return (
    <div
      className="tui-rows"
      data-selecting={ctx.selected.size > 0 ? 'true' : undefined}
    >
      {nestStacks(mrs).map(node =>
        node.children.length === 0 ? (
          renderRow(node.mr, 0)
        ) : (
          <div key={rowKey(node.mr)} className="tui-stack-rows">
            {renderRow(node.mr, 0)}
            <div className="tui-stack-children">
              {flattenStack(node)
                .slice(1)
                .map(({ mr, depth }) => renderRow(mr, depth))}
            </div>
          </div>
        )
      )}
    </div>
  );
}

export { RowView };
