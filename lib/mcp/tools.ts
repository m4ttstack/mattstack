/**
 * The MCP tool roster: one McpToolDef per tool, each a thin wrapper over an
 * existing daemon command, except rt_verb, which runs agent-safe CLI leaves
 * (some reads, a setting or a file, need no daemon, and putting one in their
 * path would make a daemon outage cost the caller the read). No MCP SDK
 * import here, and no import of commands/herd.ts or commands/chat.ts (both
 * pull in TUI-adjacent modules that lib/mcp must stay clear of).
 */
import {
  chatAck, chatClaim, chatDm, chatPost, chatRelease,
  gateList,
  herdAnswer, herdAsk, herdGates, herdReport,
  readProjectMRs,
  rtCommand,
} from "../../packages/rt-client/src/index.ts";
import type { Commands, GateQuestion } from "../../packages/rt-client/src/index.ts";
import { ensureLease } from "../ci/lease-guard.ts";
import { isAbsolute } from "path";
import { explainError } from "../explain-error.ts";
import { liveSelfPaneRef, withLivePane } from "../self-pane.ts";
import { callerOf, finishCreate, mrClaim } from "./mr-claim.ts";
import { consultTools } from "./consult-tools.ts";
import { chatToolDefs } from "./chat-tools.ts";
import { abortableSleep, ciToolDefs } from "./ci-tools.ts";
import { whoamiToolDefs } from "./whoami-tool.ts";
import { skillsResolveToolDefs } from "./skills-resolve-tool.ts";
import { gitToolDefs, realGitToolDeps } from "./git-tools.ts";
import { runRtVerb } from "./rt-verb.ts";
import { githubProjectOf, resolveMrTarget, resolveRepoTarget, sourceInRepo } from "./mr-target.ts";
import { herdToolDefs } from "./herd-tools.ts";
import { mrReadToolDefs } from "./mr-read-tools.ts";
import { EXISTING_MR, findOpenMrForBranch, githubRefusal, mrCompositeToolDefs, refuseGithubTarget, REBASE_DEFAULT_WAIT_S, REBASE_MAX_WAIT_S, REBASE_POLL_MS, waitForRebase, type OpenMr } from "./mr-composite-tools.ts";
import { evidenceToolDefs, MR_UPLOAD_TIMEOUT_MS, realEvidenceToolDeps, uploadEach } from "./evidence-tools.ts";
import { forgeReadToolDefs } from "./forge-read-tools.ts";
import { stackToolDefs } from "./stack-tool.ts";
import { runToolDefs } from "./run-tools.ts";
import { ANSWERED_RUN_PROPS, answerGate, askGate, GATE_MODE_PROPS, GATE_RUN_PROPS, gateToolDefs, KIT_FORM_PROP, RECORD_PROP_DESCRIPTION, realGateToolDeps } from "./gate-tools.ts";
import { worktreeToolDefs } from "./worktree-tools.ts";
import {
  checkOptional, checkPositiveInts, checkRequired, checkStringArray,
  err, fromResponse, HERD_ENV_ERROR, isTimeoutError, MR_TARGET_PROPS, MR_WRITE_TIMEOUT_MS, ok, PR_URL_NOTE,
  REPO_NAME_RULE, REPO_PR_URL_NOTE, REPO_TARGET_PROPS, REPO_TARGET_RULE, requireChatHandle, requireJobEnv, requireWorkerEnv,
  resolveSoleHerd, withHerdJob, withLandingHint,
  type McpToolDef, type ToolResult,
} from "./shared.ts";
import { MERGE_WAIT_DEFAULT_SECONDS, MERGE_WAIT_MAX_SECONDS, mergeOnGitHub, resolveGithubTarget } from "./github-merge.ts";

export type { McpToolDef } from "./shared.ts";

/** A review is one GitLab request per comment and reply, in sequence. */
const MR_REVIEW_SUBMIT_TIMEOUT_MS = 180_000;

/** The daemon's own sequence errors already say what reached the MR. */
const REVIEW_SEQUENCE_ERROR = /^(Error: )?(review not posted|publish failed)/;

function withReviewTimeout(res: ToolResult): ToolResult {
  if (res.ok || REVIEW_SEQUENCE_ERROR.test(res.error ?? "") || !isTimeoutError(res.error)) return res;
  return err(`mr_review_submit timed out and its outcome is unknown; the review may still land; look at the MR before retrying (${res.error})`);
}

const MR_UPLOAD_GH_MOVE = "GitHub uploads a file only as part of a PR write; on a PR, evidence_attach uploads the images into its description";

function joinWords(parts: string[]): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** A create whose follow-up steps failed still made the PR, so the result says so in words an agent cannot read as "try again". */
function withCreateSteps(data: Commands["mr:create"]["data"] | undefined): Record<string, unknown> | undefined {
  if (!data?.failedSteps?.length) return data;
  const steps = joinWords(data.failedSteps.map((s) => `${s.step} step (${s.message})`));
  return { ...data, incomplete: `Pull request #${data.iid} was created, but its ${steps} did not apply. Do not create it again; add what is missing to #${data.iid}.` };
}

/** GitHub's branch lookup also finds a fork's PR on a same-named branch, which is not this repo's PR, so the lookup drops any PR whose source branch lives elsewhere. */
function ownRepoLookup(identity: string): typeof rtCommand {
  return (async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
    const res = await rtCommand<Commands["mr:live-by-branch"]["data"]>(cmd as "mr:live-by-branch", payload, opts);
    if (!res.ok || !res.data) return res;
    const byBranch = Object.fromEntries(Object.entries(res.data.byBranch).map(([b, pr]) => [b, pr && sourceInRepo(identity, pr) ? pr : null]));
    return { ...res, data: { ...res.data, byBranch } };
  }) as typeof rtCommand;
}

function existingMrResult(mr: OpenMr): ToolResult {
  return ok({ iid: mr.iid, url: mr.url, existing: true, targetBranch: mr.targetBranch, draft: mr.draft, title: mr.title, applied: false });
}

const REBASE_READ_TIMEOUT_MS = 30_000;

type GithubRebaseWait =
  | { status: "rebased"; sha: string | null; previousSha: string | null }
  | { status: "pending"; sha: string | null; lastError?: string };

/** GitHub reports no rebase in progress, no merge error and no divergence count, and its conflict flag can predate the rebase, so only a moved head settles the wait. Same budget rules as waitForRebase. */
async function waitForGithubRebase(
  sleep: (ms: number) => Promise<void>,
  target: { identity: string; iid: number },
  previousSha: string | null,
  opts: { maxWaitMs: number; pollMs: number; signal?: AbortSignal; progress?: () => void },
): Promise<GithubRebaseWait> {
  const deadline = Date.now() + opts.maxWaitMs;
  let sha = previousSha;
  let lastError: string | undefined;
  let slept = 0;
  while (!opts.signal?.aborted) {
    opts.progress?.();
    const r = await rtCommand<Commands["mr:get"]["data"]>("mr:get", { repoName: target.identity, iid: target.iid }, { timeoutMs: REBASE_READ_TIMEOUT_MS });
    if (!r.ok || !r.data) {
      lastError = explainError(r.error ?? "PR read failed");
    } else {
      lastError = undefined;
      sha = r.data.mr.sha;
      if (sha !== previousSha) return { status: "rebased", sha, previousSha };
    }
    if (slept + opts.pollMs > opts.maxWaitMs || Date.now() >= deadline) break;
    await sleep(opts.pollMs);
    slept += opts.pollMs;
  }
  return { status: "pending", sha, ...(lastError !== undefined && { lastError }) };
}

/** The CI lease guard mr_retry reads; a test replaces `ensureLease` and restores it. */
export const mrToolDeps = { ensureLease };

type MrActionName = Commands["mr:action"]["payload"]["action"];

/** mr:action replies a bare {ok:true}, so each tool names its own result body. */
async function runMrAction(target: { identity: string; iid: number }, action: MrActionName, args: unknown[], body: unknown): Promise<ToolResult> {
  const res = await rtCommand<Commands["mr:action"]["data"]>("mr:action", {
    repoName: target.identity,
    iid: target.iid,
    action,
    args,
  }, { timeoutMs: MR_WRITE_TIMEOUT_MS });
  return res.ok ? ok(body) : err(explainError(res.error ?? "request failed"));
}

/** mr:action writes the MR back to the project-MRs store (or awaits a follow-up
    fetch that does) before replying, so a read with no maxAgeMs sees its effect.
    Only an observed outcome is reported as one. */
async function verifyMerge(target: { identity: string; iid: number }, requested: "merge" | "autoMerge"): Promise<ToolResult> {
  const back = await readProjectMRs(target.identity);
  const pr = back.ok ? Object.values(back.data?.mrs ?? {}).find((e) => e.pr.iid === target.iid)?.pr : undefined;
  if (pr?.state === "merged") return ok({ merged: true });
  if (requested === "autoMerge" && pr?.autoMergeEnabled === true) return ok({ autoMerge: true });
  if (typeof pr?.mergeError === "string" && pr.mergeError.trim() !== "") return err(`GitLab reports a merge error on !${target.iid}: ${pr.mergeError}`);
  return ok({ requested, verified: false, ...(pr ? { state: pr.state } : {}) });
}

const ANSWER_VALUE_SCHEMA = {
  oneOf: [
    { type: "string" },
    { type: "array", items: { type: "string" } },
    {
      type: "object",
      properties: {
        value: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        note: { type: "string" },
        text: { type: "string", pattern: "\\S", description: "Replacement for text the gate offered (an edited reply), used in its place. Comments go in note, never here." },
        texts: { type: "object", additionalProperties: { type: "string", pattern: "\\S" }, description: "Replacement text for what a multi-select question's picked options offered (an edited drafted comment), keyed by a picked option value. Comments go in note, never here." },
      },
      required: ["value"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        writeIn: { type: "string", pattern: "\\S", description: "The human's own answer, for a question opened with writeIn: true. Sent alone, never beside value, note or text." },
      },
      required: ["writeIn"],
      additionalProperties: false,
    },
  ],
};

const GATE_OPTION_SCHEMA = {
  oneOf: [
    { type: "string" },
    {
      type: "object",
      properties: {
        value: { type: "string" },
        label: { type: "string" },
        recommended: { type: "boolean", description: "Marks this option as the recommended choice; lifts into a '(Recommended)' label suffix." },
        description: { type: "string", description: "One or two sentences on what choosing this option means; shown under the option's label on every surface, stored verbatim. At most 1024 bytes." },
      },
      required: ["value", "label"],
      additionalProperties: false,
    },
  ],
};

const GATE_QUESTION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    multi: { type: "boolean" },
    options: { type: "array", items: GATE_OPTION_SCHEMA },
    writeIn: { type: "boolean", enum: [true], description: "Lets the human answer this question in their own words instead of a pick; the answer then arrives as {writeIn}. Set it only on a decision question whose free-text answer you can act on." },
    context: { type: "string", description: "Material specific to this one question (what its choice turns on), shown with it; the top-level context stays the whole ask's. Stored whole, like the top-level context." },
  },
  required: ["id", "label", "multi", "options"],
  additionalProperties: false,
};

export function mcpTools(): McpToolDef[] {
  return [
    {
      name: "gate_answer",
      description: "Answer an open gate's questions as this pane. Answer values must be option VALUES verbatim; nuance goes in {value, note}, and replacement text for something the gate offered goes in {value, text}. A question opened with writeIn: true may instead take {writeIn: \"<the human's own words>\"}, sent alone. Under a run, pass runDb and stage and the answer (the CAS winner's, on a conflict) is recorded as the scope's gate@1 decision. A review gate records nothing unless record: true, since its site records the review shape with gate_record, and a stale gate (the scope's extra.gate-source.<scope> names a later gate) records nothing.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          answers: { type: "object", additionalProperties: ANSWER_VALUE_SCHEMA },
          override: { type: "boolean" },
          ...ANSWERED_RUN_PROPS,
          record: { type: "boolean", description: RECORD_PROP_DESCRIPTION },
        },
        required: ["id", "answers"],
        additionalProperties: false,
      },
      shellForms: [{
        id: "rt gate answer",
        pattern: /(?<![\w-])rt\s+gate\s+answer(?![\w-])/,
        example: "rt gate answer abc --answers {}",
        note: "answers as this pane; a herd's shepherd answers with herd_gate_answer",
      }],
      async handler(input, env) {
        return answerGate(input, env, realGateToolDeps);
      },
    },
    {
      name: "gate_list",
      description: "List gates in all statuses unless open is true, which lists the unanswered ones (open and parked), optionally filtered by subject prefix or kind and capped by limit. Pass the previous response's cursor to continue paging; an empty gates array means there is nothing more to page.",
      inputSchema: {
        type: "object",
        properties: {
          open: { type: "boolean" },
          subjectPrefix: { type: "string" },
          kind: { type: "string" },
          limit: { type: "number" },
          cursor: { type: "number" },
        },
        additionalProperties: false,
      },
      shellForms: ["rt gate list"],
      async handler(input) {
        const payload: Commands["gate:list"]["payload"] = {};
        if (input.open === true) payload.status = ["open", "parked"];
        if (input.subjectPrefix !== undefined) payload.subjectPrefix = input.subjectPrefix as string;
        if (input.kind !== undefined) payload.kind = input.kind as string;
        if (input.limit !== undefined) payload.limit = input.limit as number;
        if (input.cursor !== undefined) payload.cursor = input.cursor as number;
        return fromResponse(await gateList(payload));
      },
    },
    {
      name: "gate_ask",
      description: "Open a decision gate with the daemon-side ceremony: subject resolves from this session (explicit subject wins, else its running run, else its agent record's own subject), presentation is computed, and the operator is nudged. Always pass context, quoted from the material the reader decides on, and never trim or skip it for size: the top-level context and every question's context are stored whole, with no size limit. A human-owned gate with no context is refused. With gate-form's ask tool (mcp__gate-form__ask) in the session, the kit form draws a main-session gate (not a hand-back) with no option cap: put a whole list in one question. Otherwise, the in-pane form caps every question at 4 options: split a larger selection into <id>-1, <id>-2, ... questions whose answers read as one union; one over-cap question makes the whole gate present as wait, reported back as formCapExceeded with the remedy. Returns {id, presentation, boardOnly, subject, supersededId, paneAction, formChunks}; then act on the result's paneAction, which says form or wait for this pane (kit: the gate-form mod draws the gate and its result tells you what to do). form: ask it in the pane with AskUserQuestion (the gate-fork hook allows it once this gate is open), then answer with the gate_answer tool ({id, answers}), which records the answer as this pane. wait: run `rt gate wait <id>` as background bash and end the turn; the wait itself is never a tool. answered: a work run's gate mode (the run's gate-mode field, else the rt.work.gateMode setting) covered the declared reach and answered every question with its recommended option; the result is {id, paneAction, status: \"answered\", decidedBy: \"mode:<mode>\", answers, next, writeIn, actOnWriteIn}, the decision is already recorded on the scope, and nothing is asked: act on answers and next. Prefer {value, label} option objects; bare strings are accepted and stored normalized. Answers must be option VALUES verbatim, except that a question opened with writeIn: true may be answered {writeIn} with the human's own words. Under a run, pass runDb and stage. formChunks hold the questions 4 to a form.",
      inputSchema: {
        type: "object",
        properties: {
          questions: { type: "array", items: GATE_QUESTION_SCHEMA },
          context: { type: "string" },
          kind: { type: "string" },
          subject: { type: "string" },
          kitForm: KIT_FORM_PROP,
          ...GATE_MODE_PROPS,
          ...GATE_RUN_PROPS,
        },
        required: ["questions"],
        additionalProperties: false,
      },
      shellForms: ["rt gate ask"],
      async handler(input, env) {
        return askGate(input, env, realGateToolDeps);
      },
    },
    ...gateToolDefs(),
    {
      name: "chat_post",
      description: "Post a message to an rt chat room as the signed-in identity. mentions are names or ids; a name reaches whoever holds it now. Requires a signed-in chat session; call chat_sign_in first.",
      inputSchema: {
        type: "object",
        properties: {
          room: { type: "string" },
          body: { type: "string" },
          mentions: { type: "array", items: { type: "string" } },
          quiet: { type: "boolean" },
        },
        required: ["room", "body"],
        additionalProperties: false,
      },
      shellForms: ["rt chat post"],
      async handler(input, env) {
        const identity = await requireChatHandle(env);
        if ("error" in identity) return err(identity.error);
        const bad = checkRequired(input, [{ name: "room", type: "string" }, { name: "body", type: "string" }]);
        if (bad) return err(bad);
        const payload: Commands["chat:post"]["payload"] = { room: input.room as string, handle: identity.handle, body: input.body as string };
        if (input.mentions !== undefined) payload.mentions = input.mentions as string[];
        if (input.quiet !== undefined) payload.quiet = input.quiet as boolean;
        const pane = await liveSelfPaneRef(env);
        if (pane) payload.pane = pane;
        return fromResponse(await chatPost(payload));
      },
    },
    {
      name: "chat_dm",
      description: "Send a direct message to another rt chat identity. to is a name or an id: a name reaches whoever holds it now, and the id from a delivery's reply hint reaches that exact sender even after the name has changed hands. Requires a signed-in chat session; call chat_sign_in first.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, body: { type: "string" } },
        required: ["to", "body"],
        additionalProperties: false,
      },
      shellForms: ["rt chat dm"],
      async handler(input, env) {
        const identity = await requireChatHandle(env);
        if ("error" in identity) return err(identity.error);
        const bad = checkRequired(input, [{ name: "to", type: "string" }, { name: "body", type: "string" }]);
        if (bad) return err(bad);
        return fromResponse(await chatDm({ from: identity.handle, to: input.to as string, body: input.body as string, sessionId: identity.sessionId, pane: await liveSelfPaneRef(env) }));
      },
    },
    {
      name: "chat_ack",
      description: "Acknowledge a chat message by id as the signed-in handle. Requires a signed-in chat session; call chat_sign_in first.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
        additionalProperties: false,
      },
      shellForms: ["rt chat ack"],
      async handler(input, env) {
        const identity = await requireChatHandle(env);
        if ("error" in identity) return err(identity.error);
        const bad = checkRequired(input, [{ name: "id", type: "number" }]);
        if (bad) return err(bad);
        return fromResponse(await chatAck({ id: input.id as number, handle: identity.handle }));
      },
    },
    {
      name: "chat_claim",
      description: "Claim a chat message by id so other agents skip answering it. Requires a signed-in chat session; call chat_sign_in first.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
        additionalProperties: false,
      },
      shellForms: ["rt chat claim"],
      async handler(input, env) {
        const identity = await requireChatHandle(env);
        if ("error" in identity) return err(identity.error);
        const bad = checkRequired(input, [{ name: "id", type: "number" }]);
        if (bad) return err(bad);
        return fromResponse(await chatClaim({ id: input.id as number, handle: identity.handle }));
      },
    },
    {
      name: "chat_release",
      description: "Release a previously claimed chat message by id. Requires a signed-in chat session; call chat_sign_in first.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
        additionalProperties: false,
      },
      shellForms: ["rt chat release"],
      async handler(input, env) {
        const identity = await requireChatHandle(env);
        if ("error" in identity) return err(identity.error);
        const bad = checkRequired(input, [{ name: "id", type: "number" }]);
        if (bad) return err(bad);
        return fromResponse(await chatRelease({ id: input.id as number, handle: identity.handle }));
      },
    },
    {
      name: "mr_reply_thread",
      description: `Reply to an existing MR discussion thread. On GitHub it replies only to review threads. Returns discussionId, noteId (the posted reply) and the thread's resolved state. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, discussionId: { type: "string" }, body: { type: "string" } },
        required: ["discussionId", "body"],
        additionalProperties: false,
      },
      shellForms: { none: "GitLab discussion replies have no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input) {
        const bad = checkRequired(input, [{ name: "discussionId", type: "string" }, { name: "body", type: "string" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const res = await rtCommand<Commands["discussions:reply"]["data"]>("discussions:reply", {
          repoName: target.identity,
          iid: target.iid,
          discussionId: input.discussionId as string,
          body: input.body as string,
        }, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        if (!res.ok) return fromResponse(res);
        const discussionId = input.discussionId as string;
        const thread = res.data?.discussions.find((d) => d.id === discussionId);
        return ok({ discussionId, noteId: res.data?.noteId ?? null, resolved: thread?.resolved ?? null });
      },
    },
    {
      name: "mr_update_note",
      description: `Replace the body of an existing MR note or thread comment by its noteId (from mr_threads, mr_comment, mr_comment_inline or mr_reply_thread). The forge only lets you edit notes you are allowed to edit, and its refusal comes back as its own text. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, noteId: { type: "number" }, body: { type: "string" } },
        required: ["noteId", "body"],
        additionalProperties: false,
      },
      shellForms: { none: "GitLab note edits have no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input) {
        const bad = checkRequired(input, [{ name: "noteId", type: "number" }, { name: "body", type: "string" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        return fromResponse(await rtCommand<Commands["mr:note-update"]["data"]>("mr:note-update", {
          repoName: target.identity,
          iid: target.iid,
          noteId: input.noteId as number,
          body: input.body as string,
        }, { timeoutMs: MR_WRITE_TIMEOUT_MS }));
      },
    },
    {
      name: "mr_comment_inline",
      description: `Post a NEW positioned inline comment (DiffNote) on an MR diff line, with server-side verification: on GitLab the daemon re-checks the created note's type and deletes-and-retries once when GitLab silently drops the position. The retry re-fetches diff_refs; it cannot repair a position GitLab rejects outright. line is the line number in the new version of the file; the daemon fills oldLine for an unchanged line and refuses a line outside the diff, so for a removed line pass oldLine alone, with no line. Use mr_reply_thread to reply to an existing thread. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...MR_TARGET_PROPS,
          body: { type: "string" },
          path: { type: "string" },
          line: { type: "number" },
          oldPath: { type: "string" },
          oldLine: { type: "number" },
        },
        required: ["body", "path"],
        additionalProperties: false,
      },
      shellForms: { none: "inline notes have no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input) {
        const bad = checkRequired(input, [
          { name: "body", type: "string" },
          { name: "path", type: "string" },
        ]) ?? checkOptional(input, [{ name: "line", type: "number" }, { name: "oldPath", type: "string" }, { name: "oldLine", type: "number" }]);
        if (bad) return err(bad);
        if (input.line === undefined && input.oldLine === undefined) return err('"line" or "oldLine" is required');
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const payload: Commands["mr:comment-inline"]["payload"] = {
          repoName: target.identity,
          iid: target.iid,
          body: input.body as string,
          path: input.path as string,
        };
        if (input.line !== undefined) payload.line = input.line as number;
        if (input.oldPath !== undefined) payload.oldPath = input.oldPath as string;
        if (input.oldLine !== undefined) payload.oldLine = input.oldLine as number;
        const res = await rtCommand<Commands["mr:comment-inline"]["data"]>("mr:comment-inline", payload, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        return withLandingHint(fromResponse(res), "the MR's discussions");
      },
    },
    {
      name: "mr_comment",
      description: `Post a NEW top-level note on an MR: a review's summary, or anything with no diff line to anchor to. resolvable (default true) opens a discussion a human can resolve; false posts a plain note, for a summary that carries nothing to resolve. On GitHub it posts a comment that cannot be resolved. Posts once and never retries. Returns noteId, discussionId (null for a plain note; gh-issue-comment-<id> on GitHub, which cannot be resolved or replied to), resolvable as the forge reports it, url (the note) and mrUrl. Use mr_comment_inline for a diff line and mr_reply_thread for an existing thread. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, body: { type: "string" }, resolvable: { type: "boolean" } },
        required: ["body"],
        additionalProperties: false,
      },
      shellForms: ["glab mr note"],
      async handler(input) {
        const bad = checkRequired(input, [{ name: "body", type: "string" }]) ?? checkOptional(input, [{ name: "resolvable", type: "boolean" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const payload: Commands["mr:comment"]["payload"] = { repoName: target.identity, iid: target.iid, body: input.body as string };
        if (input.resolvable !== undefined) payload.resolvable = input.resolvable as boolean;
        const res = await rtCommand<Commands["mr:comment"]["data"]>("mr:comment", payload, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        return withLandingHint(fromResponse(res), "the MR's discussions");
      },
    },
    {
      name: "mr_review_submit",
      description: `Post one whole review in one call, exactly as GitLab's "Submit your review" does (on GitHub it posts one review in one request): every entry in comments becomes an inline thread, every entry in replies lands in its existing thread (resolve: true resolves it; a reply with no body only resolves), summary posts as the review's summary note, and the caller is marked as having reviewed. outcome "approve" also approves. outcome "request_changes" posts the review as changes requested and never approves: on GitHub that is a changes-requested review, on GitLab the reviewer shows as having requested changes. A refused review posts nothing: published: false with reason "bad-anchors" lists the comments whose line is outside the diff (move those findings into summary and call again), and reason "pending-drafts" means the caller already has pending comments on the MR that a submit would publish (the caller submits or discards them first: pending drafts on GitLab, a pending review on GitHub). On GitLab the refusal lists the drafts' ids; to post them with this review, pass those ids as includePendingIds, and only once the person has said to post theirs too. A changed set is refused again. A review carries at most 100 comments and replies in total. With outcome "approve", published: true with approved: false means the review is up and only the approval was refused: never call this again for that review, use mr_approve. Pass expectedHeadSha, the sha you reviewed, and a moved head posts nothing and returns published: false with reason "head-moved" and headSha; re-read the diff before reviewing again. Returns counts, repliedTo, resolved, resolveErrors (the threads a reply could not resolve), replyErrors (GitHub only: the review is up but those replies did not post and their threads stay unresolved; post each with mr_reply_thread, never by calling this again), approved, approveError (when the approval was refused), reviewerState, summaryNoteId and mrUrl. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...MR_TARGET_PROPS,
          outcome: { type: "string", enum: ["comment", "approve", "request_changes"] },
          summary: { type: "string" },
          expectedHeadSha: { type: "string", description: "the full head sha you reviewed" },
          includePendingIds: { type: "array", items: { type: "number" } },
          comments: {
            type: "array",
            items: {
              type: "object",
              properties: { body: { type: "string" }, path: { type: "string" }, line: { type: "number" }, oldPath: { type: "string" }, oldLine: { type: "number" } },
              required: ["body", "path", "line"],
              additionalProperties: false,
            },
          },
          replies: {
            type: "array",
            items: {
              type: "object",
              properties: { discussionId: { type: "string" }, body: { type: "string" }, resolve: { type: "boolean" } },
              required: ["discussionId", "resolve"],
              additionalProperties: false,
            },
          },
        },
        required: ["outcome", "summary"],
        additionalProperties: false,
      },
      shellForms: { none: "a submitted review has no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input) {
        const bad = checkRequired(input, [{ name: "outcome", type: "string" }, { name: "summary", type: "string" }]);
        if (bad) return err(bad);
        if (input.outcome !== "comment" && input.outcome !== "approve" && input.outcome !== "request_changes") return err("outcome must be comment, approve or request_changes");
        if (input.comments !== undefined && !Array.isArray(input.comments)) return err("comments must be an array");
        if (input.replies !== undefined && !Array.isArray(input.replies)) return err("replies must be an array");
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const payload: Commands["mr:review-submit"]["payload"] = {
          repoName: target.identity,
          iid: target.iid,
          outcome: input.outcome,
          summary: input.summary as string,
          comments: (input.comments ?? []) as Commands["mr:review-submit"]["payload"]["comments"],
          replies: (input.replies ?? []) as Commands["mr:review-submit"]["payload"]["replies"],
          ...(input.expectedHeadSha !== undefined ? { expectedHeadSha: input.expectedHeadSha as string } : {}),
          ...(input.includePendingIds !== undefined ? { includePendingIds: input.includePendingIds as number[] } : {}),
        };
        const res = await rtCommand<Commands["mr:review-submit"]["data"]>("mr:review-submit", payload, { timeoutMs: MR_REVIEW_SUBMIT_TIMEOUT_MS });
        return withReviewTimeout(fromResponse(res));
      },
    },
    mrClaim,
    {
      name: "mr_create",
      description: `Create a merge request (a pull request on GitHub) from an already-pushed sourceBranch into targetBranch. Pass targetBranch explicitly (read the default branch from git); it is never guessed. draft defaults to true. Write the title, and optionally the description, yourself (e.g. from the branch's commits). labels apply at creation; squash sets the MR's squash-on-merge flag right after it (on GitLab; GitHub picks squash at merge time, so leave it out there). Creates once and never retries. Returns iid, url (null when the forge created the MR but reading it back failed) and, when squash was passed, squashApplied; squashApplied false with squashError means the MR exists, so set squash with mr_update rather than creating again. On GitHub, a create whose labels, reviewers or assignees step failed still returns iid and url, plus failedSteps ({step, message} each) and incomplete, a sentence naming them: the PR exists, so add what is missing (labels with mr_update) rather than creating again. ifExists "return" first looks for an open MR on sourceBranch: when one exists it creates nothing and returns {iid, url, existing: true, targetBranch, draft, title, applied: false}, where applied false means the title, description, labels and squash you passed were not applied, and that MR may target a different branch, so compare its targetBranch with the one you asked for; otherwise it creates and the result adds existing false. On GitHub only a PR whose branch lives in this repo counts: a fork's PR on a same-named branch, or one whose head repository the token cannot see, is not returned, and the create goes ahead. A lookup error is returned and nothing is created. ${REPO_TARGET_RULE} ${REPO_PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...REPO_TARGET_PROPS,
          sourceBranch: { type: "string" },
          targetBranch: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          draft: { type: "boolean" },
          labels: { type: "array", items: { type: "string" } },
          squash: { type: "boolean" },
          ifExists: { type: "string", enum: ["return"] },
        },
        required: ["sourceBranch", "targetBranch", "title"],
        additionalProperties: false,
      },
      shellForms: ["glab mr create"],
      async handler(input, env) {
        const caller = await callerOf(env);
        const bad = checkRequired(input, [
          { name: "sourceBranch", type: "string" },
          { name: "targetBranch", type: "string" },
          { name: "title", type: "string" },
        ]) ?? checkOptional(input, [{ name: "description", type: "string" }, { name: "draft", type: "boolean" }, { name: "squash", type: "boolean" }])
          ?? checkStringArray(input, "labels");
        if (bad) return err(bad);
        if (input.ifExists !== undefined && input.ifExists !== "return") return err('"ifExists" must be "return"');
        const returnExisting = input.ifExists === "return";
        const target = await resolveRepoTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const payload: Commands["mr:create"]["payload"] = {
          repoName: target.identity,
          sourceBranch: input.sourceBranch as string,
          targetBranch: input.targetBranch as string,
          title: input.title as string,
        };
        if (input.description !== undefined) payload.description = input.description as string;
        if (input.draft !== undefined) payload.draft = input.draft as boolean;
        if (input.labels !== undefined) payload.labels = input.labels as string[];
        if (input.squash !== undefined) payload.squash = input.squash as boolean;
        const finish = async (data: Commands["mr:create"]["data"] | undefined) =>
          data && withCreateSteps(await finishCreate({repo:target.identity, iid:data.iid}, caller, data));
        if (!returnExisting) {
          const res = await rtCommand<Commands["mr:create"]["data"]>("mr:create", payload, { timeoutMs: MR_WRITE_TIMEOUT_MS });
          if (res.ok) return ok(await finish(res.data));
          return withLandingHint(fromResponse(res), "mr_for_branch for an open MR on the source branch");
        }
        const lookup = { command: ownRepoLookup(target.identity) };
        const found = await findOpenMrForBranch(lookup, target.identity, payload.sourceBranch);
        if (!found.ok) return err(found.error);
        if (found.mr) return existingMrResult(found.mr);
        const res = await rtCommand<Commands["mr:create"]["data"]>("mr:create", payload, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        if (res.ok) return ok({ ...await finish(res.data), existing: false });
        if (EXISTING_MR.test(res.error ?? "")) {
          const raced = await findOpenMrForBranch(lookup, target.identity, payload.sourceBranch);
          if (raced.ok && raced.mr) return existingMrResult(raced.mr);
        }
        return withLandingHint(fromResponse(res), "mr_for_branch for an open MR on the source branch");
      },
    },
    {
      name: "mr_update",
      description: `Edit an open MR: title, description, addLabels, removeLabels (add and remove, never the whole set, so labels CI or teammates set survive) and squash (the MR's squash-on-merge flag on GitLab; GitHub picks squash at merge time). Pass at least one. A title change keeps the MR's draft state. Title and description are written first, then labels and squash in one call; a partial failure names what landed, and every field is idempotent, so retry with only the failed fields. Returns iid, url and applied (the fields that landed). ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...MR_TARGET_PROPS,
          title: { type: "string" },
          description: { type: "string" },
          addLabels: { type: "array", items: { type: "string" } },
          removeLabels: { type: "array", items: { type: "string" } },
          squash: { type: "boolean" },
        },
        additionalProperties: false,
      },
      shellForms: ["glab mr update"],
      async handler(input) {
        const bad = checkOptional(input, [{ name: "title", type: "string" }, { name: "description", type: "string" }, { name: "squash", type: "boolean" }])
          ?? checkStringArray(input, "addLabels") ?? checkStringArray(input, "removeLabels");
        if (bad) return err(bad);
        const changes = ["title", "description", "addLabels", "removeLabels", "squash"]
          .filter((f) => input[f] !== undefined && !(Array.isArray(input[f]) && (input[f] as unknown[]).length === 0));
        if (changes.length === 0) return err('nothing to update; pass at least one of "title", "description", "addLabels", "removeLabels" or "squash"');
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const payload: Commands["mr:update"]["payload"] = { repoName: target.identity, iid: target.iid };
        if (input.title !== undefined) payload.title = input.title as string;
        if (input.description !== undefined) payload.description = input.description as string;
        if (input.addLabels !== undefined) payload.addLabels = input.addLabels as string[];
        if (input.removeLabels !== undefined) payload.removeLabels = input.removeLabels as string[];
        if (input.squash !== undefined) payload.squash = input.squash as boolean;
        const res = await rtCommand<Commands["mr:update"]["data"]>("mr:update", payload, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        return withLandingHint(fromResponse(res), "the MR's title, labels and squash setting");
      },
    },
    {
      name: "mr_upload",
      description: `GitLab only. On GitHub it refuses in every form and names evidence_attach, since GitHub uploads a file only as part of a PR write. Upload local images or videos (png, jpg, jpeg, gif, webp, mp4, mov, webm; at most 50 MB) to the target project and get back url and markdown; pass path for one file or paths (1 to 20, never both) for several, which upload in order, report each file as {path, ok, url, markdown} or {path, ok: false, error} under results, and do not stop at a failure; paste the markdown into an MR description or note (mr_create, mr_update, mr_comment). Works before an MR exists. Every path must be absolute and under an allowed root: a worktree of the target repo, this user's Claude Code temp root (the session scratchpad lives there), rt's evidence folder ~/.mattstack/evidence/ (for screenshots you want to upload), a pipeline run's own evidence folder (~/.mattstack/work/<run id>/evidence/, for a run that exists on this machine), or a directory in the rt.mcp.uploadRoots setting; anything else, a directory, a file with other hard links, or a file whose bytes do not match its extension is refused. Uploads once; a timed-out upload may have landed, but an unused upload is harmless, so retrying is safe. Pass runId when the file is a pipeline run's evidence: the daemon then also refuses a file that run's evidence record does not list as an annotated image or a waived capture, and names the file. A composed board that hides part of a ticket image is refused until its redactions are confirmed (fast-browser compose --confirm), as is a board whose redaction record is empty until compose --confirm confirms nothing needs hiding, and an imported capture (a <stem>.cN.png whose sidecar says import) is refused: upload its board. A file under a run's evidence folder is checked against that run's record even without runId, and a run's saved ticket image (source ticket) is refused at its own path and as a byte copy anywhere. ${REPO_TARGET_RULE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...REPO_TARGET_PROPS,
          path: { type: "string", description: "Absolute path of the file to upload. Pass this or paths." },
          paths: { type: "array", items: { type: "string" }, description: "1 to 20 absolute paths, uploaded one at a time in order. Pass this or path." },
          runId: { type: "string", description: "A pipeline run's id. With it, the file must be in that run's evidence record as an annotated image or a waived capture." },
        },
        additionalProperties: false,
      },
      shellForms: { none: "uploads have no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input, _env, signal, progress) {
        const single = input.paths === undefined;
        const pathField = [{ name: "path", type: "string" as const }];
        const bad = (single ? checkRequired(input, pathField) : checkOptional(input, pathField)) ?? checkOptional(input, [{ name: "runId", type: "string" }]);
        if (bad) return err(bad);
        if (!single && input.path !== undefined) return err('pass "path" or "paths", not both');
        if (input.paths !== undefined) {
          const paths = input.paths;
          if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string")) return err('"paths" must be an array of strings');
          if (paths.length < 1 || paths.length > 20) return err(`"paths" takes 1 to 20 paths; got ${paths.length}`);
          const relative = (paths as string[]).find((p) => !isAbsolute(p));
          if (relative !== undefined) return err(`"paths" entries must be absolute; "${relative}" is not`);
          const early = refuseGithubTarget(input, "mr_upload", MR_UPLOAD_GH_MOVE);
          if (early) return err(early);
          const batchTarget = await resolveRepoTarget(input);
          if (!batchTarget.ok) return err(batchTarget.error);
          const resolvedGithub = githubRefusal(batchTarget.identity, "mr_upload", MR_UPLOAD_GH_MOVE);
          if (resolvedGithub) return err(resolvedGithub);
          const results = await uploadEach({ ...realEvidenceToolDeps, command: rtCommand }, {
            identity: batchTarget.identity,
            paths: paths as string[],
            runId: typeof input.runId === "string" ? input.runId : undefined,
            retryTimeoutOnce: false,
            signal,
            progress,
          });
          return ok({ results: results.map((r) => (r.ok ? r : { path: r.path, ok: false, error: r.error })) });
        }
        const early = refuseGithubTarget(input, "mr_upload", MR_UPLOAD_GH_MOVE);
        if (early) return err(early);
        const target = await resolveRepoTarget(input);
        if (!target.ok) return err(target.error);
        const resolvedGithub = githubRefusal(target.identity, "mr_upload", MR_UPLOAD_GH_MOVE);
        if (resolvedGithub) return err(resolvedGithub);
        const payload: Commands["mr:upload"]["payload"] = { repoName: target.identity, path: input.path as string };
        if (typeof input.runId === "string") payload.runId = input.runId;
        const res = await rtCommand<Commands["mr:upload"]["data"]>("mr:upload", payload, { timeoutMs: MR_UPLOAD_TIMEOUT_MS });
        const out = fromResponse(res);
        if (out.ok || !/timed ?out|timeout/i.test(out.error ?? "")) return out;
        return err(`${out.error}; the upload may have landed anyway, and an unused upload is harmless, so retrying is safe`);
      },
    },
    {
      name: "mr_approve",
      description: `Approve an MR as the token's user, or withdraw that approval with approved: false. Call it only once approving is decided (a review's Approve disposition, after its findings have posted). ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, approved: { type: "boolean" } },
        additionalProperties: false,
      },
      shellForms: ["glab mr approve", "glab mr revoke"],
      async handler(input) {
        const bad = checkOptional(input, [{ name: "approved", type: "boolean" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const approved = input.approved !== false;
        return runMrAction(target, approved ? "approve" : "unapprove", [], { approved });
      },
    },
    {
      name: "mr_resolve_thread",
      description: `Resolve an MR discussion thread, or reopen it with resolved: false. Post any reply first with mr_reply_thread; resolving does not post. Returns {discussionId, resolved}. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, discussionId: { type: "string" }, resolved: { type: "boolean" } },
        required: ["discussionId"],
        additionalProperties: false,
      },
      shellForms: { none: "resolving a discussion has no glab verb; a glab api call hits the glab catch-all on mr_view" },
      async handler(input) {
        const bad = checkRequired(input, [{ name: "discussionId", type: "string" }]) ?? checkOptional(input, [{ name: "resolved", type: "boolean" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const discussionId = input.discussionId as string;
        const resolved = input.resolved !== false;
        const res = await rtCommand<Commands["discussions:resolve"]["data"]>("discussions:resolve", {
          repoName: target.identity,
          iid: target.iid,
          discussionId,
          resolved,
        }, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        return res.ok ? ok({ discussionId, resolved }) : err(explainError(res.error ?? "request failed"));
      },
    },
    {
      name: "mr_ready",
      description: `Mark a draft MR ready for review, or back to draft with ready: false. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, ready: { type: "boolean" } },
        additionalProperties: false,
      },
      shellForms: { none: "draft state is a glab mr update flag, covered by mr_update's form" },
      async handler(input) {
        const bad = checkOptional(input, [{ name: "ready", type: "boolean" }]);
        if (bad) return err(bad);
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        const ready = input.ready !== false;
        return runMrAction(target, "toggleDraft", [!ready], { ready });
      },
    },
    {
      name: "mr_retry",
      description: `Retry one CI job (jobId) or a whole pipeline (pipelineId) on an MR; pass exactly one. The MR named by the target is the one whose state is refreshed afterward. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, jobId: { type: "number" }, pipelineId: { type: "number" }, leaseMrUrl: { type: "string", description: "The MR or PR https URL whose CI lease this session must hold (or can claim) for the retry to run. Refused with retried: false while another owner holds a fresh lease." } },
        additionalProperties: false,
      },
      shellForms: ["glab ci retry"],
      async handler(input, env) {
        const bad = checkOptional(input, [{ name: "jobId", type: "number" }, { name: "pipelineId", type: "number" }, { name: "leaseMrUrl", type: "string" }])
          ?? checkPositiveInts(input, ["jobId", "pipelineId"]);
        if (bad) return err(bad);
        const hasJob = input.jobId !== undefined;
        if (hasJob === (input.pipelineId !== undefined)) return err('pass exactly one of "jobId" or "pipelineId"');
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);
        if (input.leaseMrUrl !== undefined) {
          const lease = mrToolDeps.ensureLease(input.leaseMrUrl as string, env);
          if (!lease.ok) return "refused" in lease ? ok({ retried: false, refused: lease.refused, holder: lease.holder }) : err(lease.error);
        }
        return hasJob
          ? runMrAction(target, "retryJob", [input.jobId], { jobId: input.jobId })
          : runMrAction(target, "retryPipeline", [input.pipelineId], { pipelineId: input.pipelineId });
      },
    },
    {
      name: "mr_rebase",
      description: `Ask the forge to rebase the MR's source branch onto its target server-side (no checkout): GitLab accepts the request and rebases asynchronously, and GitHub updates the PR's branch by rebasing it. Without \`wait\` the reply only says the request was accepted, so re-read the MR before assuming the rebase finished or succeeded. With \`wait: true\` the tool reads the MR, asks for the rebase, then re-reads it every ${REBASE_POLL_MS / 1000} seconds for up to \`maxWaitSeconds\` (1 to ${REBASE_MAX_WAIT_S}, default ${REBASE_DEFAULT_WAIT_S}) and returns one of: {status: "rebased", sha, previousSha} when the source branch sha moved; {status: "failed", mergeError, conflicts, sha} when, with no rebase running, GitLab reports a merge error or conflicts; {status: "current", sha} when nothing moved and the branch is not behind its target; {status: "unchanged", sha} when nothing moved across two reads and GitLab does not say whether the branch was behind, so it may already have been current; {status: "pending", sha, rebaseInProgress, lastError?} when the budget ran out, so call again or look at the MR. On GitHub, which reports no rebase in progress, merge error or divergence, wait returns only {status: "rebased", sha, previousSha} once the head moved or {status: "pending", sha, lastError?} when the budget ran out; a PR GitHub will not rebase (already up to date, conflicts, a fork that does not allow edits) is a tool error from the request, not a status. A failed re-read counts as a poll and is reported as lastError only if the budget ends on it. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          ...MR_TARGET_PROPS,
          wait: { type: "boolean", description: "Poll the MR until it rebased, failed, was already current, stayed unchanged or the budget ran out." },
          maxWaitSeconds: { type: "integer", minimum: 1, maximum: REBASE_MAX_WAIT_S, description: `Polling budget in seconds with wait; default ${REBASE_DEFAULT_WAIT_S}. Under ${REBASE_POLL_MS / 1000} means one read, no poll.` },
        },
        additionalProperties: false,
      },
      shellForms: ["glab mr rebase"],
      async handler(input, _env, signal, progress) {
        const bad = checkOptional(input, [{ name: "wait", type: "boolean" }]);
        if (bad) return err(bad);
        if (input.wait !== true && input.maxWaitSeconds !== undefined) return err("maxWaitSeconds needs wait: true");
        if (input.wait !== true) {
          const target = await resolveMrTarget(input, { github: true });
          if (!target.ok) return err(target.error);
          return runMrAction(target, "rebase", [], { rebased: true });
        }
        const maxWait = input.maxWaitSeconds ?? REBASE_DEFAULT_WAIT_S;
        if (typeof maxWait !== "number" || !Number.isInteger(maxWait) || maxWait < 1 || maxWait > REBASE_MAX_WAIT_S) {
          return err(`"maxWaitSeconds" must be an integer from 1 to ${REBASE_MAX_WAIT_S}`);
        }
        const target = await resolveMrTarget(input, { github: true });
        if (!target.ok) return err(target.error);

        const before = await rtCommand<Commands["mr:get"]["data"]>("mr:get", { repoName: target.identity, iid: target.iid }, { timeoutMs: MR_WRITE_TIMEOUT_MS });
        if (!before.ok || !before.data) return err(explainError(before.error ?? "MR read failed"));
        const asked = await runMrAction(target, "rebase", [], null);
        if (!asked.ok) return asked;

        const sleep = (ms: number) => abortableSleep(ms, signal);
        const opts = { maxWaitMs: maxWait * 1000, pollMs: REBASE_POLL_MS, ...(signal && { signal }), ...(progress && { progress }) };
        if (githubProjectOf(target.identity) !== null) return ok(await waitForGithubRebase(sleep, target, before.data.mr.sha, opts));
        return ok(await waitForRebase({ command: rtCommand, sleep }, target, before.data.mr.sha, opts));
      },
    },
    {
      name: "mr_merge",
      description: `Merge an MR or PR on GitLab or GitHub. On GitHub it asks GitHub whether the PR goes through a merge queue and takes the right path: queued PRs return {queued: true, position, state} or {queued: true, alreadyQueued: true}, and landing is still to come. wait: true holds until the PR leaves the queue, up to maxWaitSeconds (default ${MERGE_WAIT_DEFAULT_SECONDS}, cap ${MERGE_WAIT_MAX_SECONDS}), and returns {merged: true}, {dropped: true, reason, at} or {queued: true, timedOut: true}; call again with wait: true to keep waiting, which is also how to pick up a PR queued earlier. A dropped PR stays out, even after a push: every call returns {dropped: true, reason, at} until requeue: true is passed, which enters the queue again, so pass it only once the cause is fixed and the new head has been reviewed. A PR that has already merged returns {merged: true}. Chat messages reach you only between calls. A PR enters the queue only once it is ready (approved, required checks green); before that GitHub refuses and the error says why, so wait for green and call again. A queue applies its own merge settings and waits for checks, so squash, removeSourceBranch and whenPipelineSucceeds are refused there. Otherwise it merges now (the forge still enforces approvals and pipeline rules), optionally squashing and deleting the source branch; whenPipelineSucceeds: true instead enables auto-merge, which may fire at once when the pipeline has already passed. Auto-merge applies the project's own merge settings, so whenPipelineSucceeds cannot be combined with squash or removeSourceBranch. Pass expectedHeadSha, the full sha you reviewed, and the forge refuses the enqueue or merge when the PR's head has moved, and a PR already in the queue at another head is refused instead of waited on, so a push after your last read never lands unreviewed; re-read the MR to tell a moved head from any other refusal. It cannot be combined with whenPipelineSucceeds. The result is what was observed: merged: true when it merged; autoMerge: true (whenPipelineSucceeds only) when auto-merge is enabled; an error carrying GitLab's mergeError when one is set; otherwise {requested, verified: false, state} (state when known), meaning the forge accepted the request but the outcome was not observed, so re-read the MR before assuming either way. On GitHub, a merge that landed but left its source branch adds sourceBranchNotDeleted (why), and a merge GitHub put in the queue itself returns {queued: true, position, state}, never merged. ${REPO_NAME_RULE} ${PR_URL_NOTE}`,
      inputSchema: {
        type: "object",
        properties: { ...MR_TARGET_PROPS, squash: { type: "boolean" }, removeSourceBranch: { type: "boolean" }, whenPipelineSucceeds: { type: "boolean" }, wait: { type: "boolean" }, requeue: { type: "boolean" }, maxWaitSeconds: { type: "number" }, expectedHeadSha: { type: "string", description: "The full head sha you reviewed: the forge refuses the merge or enqueue when the head has moved." } },
        additionalProperties: false,
      },
      shellForms: ["glab mr merge", "gh pr merge"],
      async handler(input, _env, signal, progress) {
        const bad = checkOptional(input, [{ name: "squash", type: "boolean" }, { name: "removeSourceBranch", type: "boolean" }, { name: "whenPipelineSucceeds", type: "boolean" }, { name: "wait", type: "boolean" }, { name: "requeue", type: "boolean" }, { name: "maxWaitSeconds", type: "number" }]);
        if (bad) return err(bad);
        const maxWait = input.maxWaitSeconds as number | undefined;
        if (maxWait !== undefined && !(Number.isInteger(maxWait) && maxWait >= 0 && maxWait <= MERGE_WAIT_MAX_SECONDS)) return err(`"maxWaitSeconds" must be an integer from 0 to ${MERGE_WAIT_MAX_SECONDS}`);
        const headSha = input.expectedHeadSha;
        if (headSha !== undefined && (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha))) return err('"expectedHeadSha" must be a full 40-character lowercase hex sha');
        if (headSha !== undefined && input.whenPipelineSucceeds === true) return err("expectedHeadSha cannot pin auto-merge, which merges whatever head is there when the pipeline passes; merge without whenPipelineSucceeds");
        if (input.whenPipelineSucceeds === true && (input.squash !== undefined || input.removeSourceBranch !== undefined)) {
          return err("whenPipelineSucceeds enables auto-merge, which uses the project's merge settings and cannot take squash or removeSourceBranch");
        }
        const github = await resolveGithubTarget(input);
        if (github && "error" in github) return err(github.error);
        if (github) {
          return withLandingHint(await mergeOnGitHub(github, {
            ...(typeof input.squash === "boolean" && { squash: input.squash }),
            ...(typeof input.removeSourceBranch === "boolean" && { removeSourceBranch: input.removeSourceBranch }),
            ...(typeof input.whenPipelineSucceeds === "boolean" && { whenPipelineSucceeds: input.whenPipelineSucceeds }),
            ...(input.wait === true && { wait: true }),
            ...(input.requeue === true && { requeue: true }),
            ...(maxWait !== undefined && { maxWaitSeconds: maxWait }),
            ...(headSha !== undefined && { expectedHeadSha: headSha as string }),
          }, { ...(signal && { signal }), ...(progress && { progress }) }), "the PR's state");
        }
        const target = await resolveMrTarget(input);
        if (!target.ok) return err(target.error);
        if (input.wait !== undefined || input.requeue !== undefined || maxWait !== undefined) return err("wait, requeue and maxWaitSeconds apply to GitHub merge queues only");
        if (input.whenPipelineSucceeds === true) {
          const set = withLandingHint(await runMrAction(target, "setAutoMerge", [], null), "the MR's state");
          return set.ok ? verifyMerge(target, "autoMerge") : set;
        }
        const merge: { squash?: boolean; shouldRemoveSourceBranch?: boolean; sha?: string } = {};
        if (headSha !== undefined) merge.sha = headSha as string;
        if (typeof input.squash === "boolean") merge.squash = input.squash;
        if (typeof input.removeSourceBranch === "boolean") merge.shouldRemoveSourceBranch = input.removeSourceBranch;
        const done = withLandingHint(await runMrAction(target, "merge", [merge], null), "the MR's state");
        return done.ok ? verifyMerge(target, "merge") : done;
      },
    },
    {
      name: "herd_gates",
      description: "List a herd's open gates, defaulting to HERD_ID or the sole active herd when herd is omitted.",
      inputSchema: {
        type: "object",
        properties: { herd: { type: "string" } },
        additionalProperties: false,
      },
      shellForms: ["rt herd gates"],
      async handler(input, env) {
        const explicit = (input.herd as string | undefined) ?? env.HERD_ID;
        if (explicit) return fromResponse(await herdGates({ herd: explicit }));
        const resolved = await resolveSoleHerd();
        if ("error" in resolved) return err(resolved.error);
        return fromResponse(await herdGates({ herd: resolved.herd }));
      },
    },
    {
      name: "herd_ask",
      description: "Open a gate asking the herd operator one or more questions, using this worker pane's herd, job, and session identity. Each option's label is at most 60 characters: give options as {value, label, description}, with the full wording in value.",
      inputSchema: {
        type: "object",
        properties: {
          questions: { type: "array", items: GATE_QUESTION_SCHEMA },
          context: { type: "string" },
        },
        required: ["questions"],
        additionalProperties: false,
      },
      shellForms: ["rt herd ask"],
      async handler(input, env) {
        const w = requireWorkerEnv(await withLivePane(await withHerdJob(env)));
        if ("error" in w) return err(w.error);
        const bad = checkRequired(input, [{ name: "questions", type: "array" }]);
        if (bad) return err(bad);
        const payload: Commands["herd:ask"]["payload"] = { ...w, questions: input.questions as GateQuestion[] };
        if (input.context !== undefined) payload.context = input.context as string;
        return fromResponse(await herdAsk(payload));
      },
    },
    {
      name: "herd_answer",
      description: "Read the answer to a gate previously opened with herd_ask.",
      inputSchema: {
        type: "object",
        properties: { gate: { type: "string" } },
        required: ["gate"],
        additionalProperties: false,
      },
      shellForms: ["rt herd answer"],
      async handler(input, env) {
        const bad = checkRequired(input, [{ name: "gate", type: "string" }]);
        if (bad) return err(bad);
        return fromResponse(await herdAnswer({ gate: input.gate as string, ...(env.CLAUDE_CODE_SESSION_ID ? { sessionId: env.CLAUDE_CODE_SESSION_ID } : {}) }));
      },
    },
    {
      name: "herd_report",
      description: "Post a status report message to this worker's herd room, using HERD_ID and HERD_JOB from the environment.",
      inputSchema: {
        type: "object",
        properties: { body: { type: "string" } },
        required: ["body"],
        additionalProperties: false,
      },
      shellForms: ["rt herd report"],
      async handler(input, env) {
        const j = requireJobEnv(await withHerdJob(env));
        if ("error" in j) return err(j.error);
        const bad = checkRequired(input, [{ name: "body", type: "string" }]);
        if (bad) return err(bad);
        return fromResponse(await herdReport({ herd: j.herd, job: j.job, body: input.body as string }));
      },
    },
    {
      name: "rt_verb",
      description: "Run one agent-safe rt verb and return its --json result. Agent-safe verbs are the ones skills run in their normal flow, and not all are read-only: skills sync pulls, commits and pushes the pack checkout and runs claude plugin update; skills compile, surface set and apply, and bind write pack files; herd brief writes its --out file. Anything else is refused with the list of verbs that are agent-safe. Pass args without the leading \"rt\" (e.g. [\"worktree\", \"list\"]) and cwd when the verb depends on the current repo, since this server's working directory is fixed at session start and does not follow cd or EnterWorktree.",
      inputSchema: {
        type: "object",
        properties: {
          args: { type: "array", items: { type: "string" }, minItems: 1 },
          cwd: { type: "string", description: "Absolute directory to run in; defaults to the server's own." },
        },
        required: ["args"],
        additionalProperties: false,
      },
      shellForms: { none: "each agent-safe leaf derives its own rule from the command tree" },
      async handler(input) {
        const r = await runRtVerb(input);
        return r.ok ? ok(r.body) : err(r.error);
      },
    },
    ...runToolDefs(),
    ...mrReadToolDefs(),
    ...mrCompositeToolDefs(),
    ...forgeReadToolDefs(),
    ...stackToolDefs(),
    ...gitToolDefs(realGitToolDeps),
    ...worktreeToolDefs(),
    ...herdToolDefs(),
    ...chatToolDefs(),
    ...consultTools(),
    ...whoamiToolDefs(),
    ...skillsResolveToolDefs(),
    ...ciToolDefs(),
    ...evidenceToolDefs(),
  ];
}
