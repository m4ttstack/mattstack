import {
  currentOrg,
  isOrgAdmin,
  readOrgRoles,
  roleOf,
  textOpen,
  type OrgRoles,
} from '@mattstack/rt-client';
import { announcementNotice, notifyEscalation } from '../triage/notify.ts';
import type { MaterializeDeps } from './inbox.ts';
import { finishSentNudge, resolveSentNudge, writeNudge } from './nudges.ts';
import { writePeerReview } from './peer-reviews.ts';
import { writeReadyNotice } from './ready-notice.ts';
import {
  keepAnnouncement,
  openKeptAnnouncements,
} from './sealed-announcements.ts';
import type { OpenText } from './sealed.ts';

/** A tick waits on its opens, and a locked key waits on a dialog. */
const TICK_OPEN_TIMEOUT_MS = 5_000;

export const openInTick: OpenText = a =>
  textOpen(a, { timeoutMs: TICK_OPEN_TIMEOUT_MS, retryBudgetMs: 0 });

export function senderIsOrgAdmin(
  username: string,
  org: string | null,
  roles: (org: string) => OrgRoles
): boolean {
  if (org === null) return false;
  return isOrgAdmin(roleOf(username, roles(org)));
}

/** The board's real stores behind materializeEnvelope, for the server's tick
    and the triage peer pass alike. The store functions take their db before
    the nudge id and the sender, hence the adapters. */
export function boardMaterializeDeps(
  log: (line: string) => void
): Omit<MaterializeDeps, 'reportAuth'> {
  const notifyAnnouncement: MaterializeDeps['notifyAnnouncement'] = (
    id,
    payload,
    from
  ) => {
    const notice = announcementNotice(payload, from);
    return notifyEscalation(notice.title, notice.message, 'rt', {
      category: 'announcement',
      id,
    });
  };
  return {
    writePeerReview,
    writeNudge,
    writeReadyNotice: n => writeReadyNotice(n),
    resolveSentNudge: (mrUrl, resolution, from, nudgeId) =>
      resolveSentNudge(mrUrl, resolution, undefined, from, nudgeId),
    finishSentNudge: (mrUrl, finish, ifSentBefore, nudgeId, from) =>
      finishSentNudge(mrUrl, finish, ifSentBefore, undefined, nudgeId, from),
    log,
    isOrgAdmin: username =>
      senderIsOrgAdmin(username, currentOrg(), readOrgRoles),
    notifyAnnouncement,
    keepAnnouncement: a => keepAnnouncement(a),
    openAnnouncements: () =>
      openKeptAnnouncements({
        open: openInTick,
        notify: notifyAnnouncement,
        log,
      }),
  };
}
