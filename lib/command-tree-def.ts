// lib/command-tree-def.ts
/**
 * The built-in rt command tree: the single source of truth for command
 * names, descriptions, args, and structure. Kept in its own side-effect-free
 * module so both cli.ts (runtime dispatch) and scripts/gen-docs.ts (docs
 * generation) can import it without triggering the CLI entry logic.
 */
import type { CommandArg, CommandNode } from "./command-tree.ts";

const eventsSubcommands: Record<string, CommandNode> = {
  emit: {
    description: "Publish an event to a topic",
    module: "./commands/events.ts",
    fn: "eventsEmit",
    omitBehavior: { exempt: "the topic is a free-form string; nothing to enumerate" },
    args: [
      { name: "Topic", type: "text", placeholder: "job/myherd/report", hint: "Topic string; slash-separated by convention" },
      { name: "Payload", flag: "--json", type: "text", placeholder: "{\"k\":1}", hint: "Optional JSON payload (convention: small pointers, files carry data)" },
    ],
  },
  wait: {
    description: "Block until a matching event lands (long-poll; exit 124 on timeout)",
    module: "./commands/events.ts",
    fn: "eventsWait",
    omitBehavior: { exempt: "the match pattern is a free-form glob; nothing to enumerate" },
    args: [
      { name: "Pattern", type: "text", placeholder: "job/myherd/*", hint: "Glob pattern (* within a segment, ** across segments)" },
      { name: "After", flag: "--after", type: "text", placeholder: "42", hint: "Cursor from a previous response; omit for only-new events" },
      { name: "Timeout", flag: "--timeout", type: "text", placeholder: "5m", hint: "Give up after this long (30s, 5m, 500ms, bare seconds); omit to wait forever" },
    ],
  },
  tail: {
    description: "Stream matching events as NDJSON until interrupted",
    module: "./commands/events.ts",
    fn: "eventsTail",
    omitBehavior: "list",
    args: [
      { name: "Pattern", type: "text", placeholder: "job/**", hint: "Glob pattern to follow" },
      { name: "After", flag: "--after", type: "text", placeholder: "42", hint: "Start from this cursor (replays the journal first)" },
    ],
  },
  list: {
    description: "Read matching events from the journal (non-blocking)",
    module: "./commands/events.ts",
    fn: "eventsList",
    agentSafe: true,
    omitBehavior: "list",
    args: [
      { name: "Pattern", type: "text", placeholder: "job/**", hint: "Glob pattern to match" },
      { name: "After", flag: "--after", type: "text", placeholder: "0", hint: "Only events with id greater than this cursor" },
      { name: "Limit", flag: "--limit", type: "text", placeholder: "100", hint: "Cap the number of returned events" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted and ignored; output is always JSON" },
    ],
  },
};

const gateSubcommands: Record<string, CommandNode> = {
  open: {
    description: "Open a human-decision gate on a subject",
    module: "./commands/gate.ts",
    fn: "gateOpen",
    omitBehavior: { exempt: "subject/kind/questions are free-form; nothing to enumerate" },
    args: [
      { name: "Subject", flag: "--subject", type: "text", placeholder: "run:abc123", hint: "Opaque <prefix>:<id> the gate pauses" },
      { name: "Kind", flag: "--kind", type: "text", placeholder: "approval", hint: "Gate kind, free-form" },
      { name: "Questions", flag: "--questions", type: "text", placeholder: "[{\"id\":\"q1\",\"label\":\"...\",\"multi\":false,\"options\":[\"yes\",\"no\"]}]", hint: "JSON array of questions" },
      { name: "Meta", flag: "--meta", type: "text", placeholder: "{\"label\":\"...\"}", hint: "Optional JSON metadata" },
      { name: "Agent", flag: "--agent", type: "text", placeholder: "ag-1a2b3c4d", hint: "Optional opening agent id" },
      { name: "Pane", flag: "--pane", type: "text", placeholder: "w7A:pY", hint: "Optional herdr pane id: focus/resume reference, and the remote-answer Escape's fallback target when origin.paneId is absent (the doorbell itself binds to --nudge)" },
      { name: "Nudge", flag: "--nudge", type: "text", placeholder: "{\"session\":\"...\"}", hint: "Optional JSON nudge target; required for a form-presentation origin" },
      { name: "Context", flag: "--context", type: "text", placeholder: "the material the decision is about", hint: "Optional verbatim decision context (raw text, stored whole)" },
      { name: "Origin", flag: "--origin", type: "text", placeholder: "{\"paneId\":\"w7A:pY\",\"presentation\":\"form\"}", hint: "Optional JSON origin; presentation form|wait, and paneId names the pane the remote-answer Escape is injected into" },
    ],
  },
  ask: {
    description: "Open a gate with the daemon-side ceremony (subject resolution, presentation, nudge)",
    module: "./commands/gate.ts",
    fn: "gateAsk",
    omitBehavior: { exempt: "agent-facing; questions are free-form JSON, identity comes from env" },
    args: [
      { name: "Questions", flag: "--questions", type: "text", placeholder: "[{\"id\":\"q1\",\"label\":\"...\",\"multi\":false,\"options\":[\"yes\",\"no\"]}]", hint: "JSON array of questions ({value,label} option objects preferred; bare strings accepted)" },
      { name: "Context", flag: "--context", type: "text", placeholder: "the material the decision is about", hint: "Optional decision context, stored whole" },
      { name: "Kind", flag: "--kind", type: "text", placeholder: "question", hint: "Gate kind (default question)" },
      { name: "Subject", flag: "--subject", type: "text", placeholder: "run:abc123", hint: "Explicit subject; omitted, the daemon resolves this session's run, else its agent record's subject" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted for symmetry; output is always JSON" },
    ],
  },
  "fork-check": {
    description: "Claude Code AskUserQuestion PreToolUse hook endpoint (stdin JSON in, hook decision out); never call directly",
    module: "./commands/gate.ts",
    fn: "gateForkCheck",
    hidden: true,
    omitBehavior: { exempt: "agent-facing; driven by Claude Code over stdin, never interactively" },
    args: [],
  },
  answer: {
    description: "Answer an open gate",
    module: "./commands/gate.ts",
    fn: "gateAnswer",
    omitBehavior: { exempt: "gate ids are opaque; list first with rt gate list" },
    args: [
      { name: "Id", type: "text", placeholder: "gt-1a2b3c4d", hint: "Gate id" },
      { name: "Answers", flag: "--answers", type: "text", placeholder: "{\"q1\":\"yes\"}", hint: "JSON answers keyed by question id" },
      { name: "By", flag: "--by", type: "text", placeholder: "human", hint: "Answering surface" },
      { name: "Session", flag: "--session", type: "text", placeholder: "abc123", hint: "Session id claiming the owning shepherd (default: CLAUDE_CODE_SESSION_ID)" },
      { name: "Override", flag: "--override", type: "boolean", default: false, hint: "Answer a herd-owned gate anyway (human escalation)" },
    ],
  },
  wait: {
    description: "Block until a gate is answered or closed (default: wait forever)",
    module: "./commands/gate.ts",
    fn: "gateWait",
    omitBehavior: { exempt: "gate ids are opaque; list first with rt gate list" },
    args: [
      { name: "Id", type: "text", placeholder: "gt-1a2b3c4d", hint: "Gate id" },
      { name: "Timeout", flag: "--timeout", type: "text", placeholder: "5m", hint: "Give up after this long (30s, 5m, 500ms, bare seconds); omit to wait forever" },
    ],
  },
  list: {
    description: "List gates",
    module: "./commands/gate.ts",
    fn: "gateList",
    agentSafe: true,
    omitBehavior: "list",
    args: [
      { name: "Open only", flag: "--open", type: "boolean", default: false, hint: "Only unanswered gates, parked ones included" },
      { name: "Subject prefix", flag: "--subject-prefix", type: "text", placeholder: "run:", hint: "Filter by subject prefix" },
      { name: "Kind", flag: "--kind", type: "text", placeholder: "approval", hint: "Filter by kind" },
      { name: "Run", flag: "--run", type: "text", placeholder: "run id", hint: "Only gates that belong to this run" },
      { name: "Limit", flag: "--limit", type: "text", placeholder: "100", hint: "Cap the number of returned gates" },
      { name: "Cursor", flag: "--cursor", type: "text", placeholder: "42", hint: "Resume paging from a previous response's cursor" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted and ignored; output is always JSON" },
    ],
  },
  park: {
    description: "Park an open gate (paused, not closed)",
    module: "./commands/gate.ts",
    fn: "gatePark",
    omitBehavior: { exempt: "gate ids are opaque; list first with rt gate list" },
    args: [
      { name: "Id", type: "text", placeholder: "gt-1a2b3c4d", hint: "Gate id" },
    ],
  },
  close: {
    description: "Close a gate without an answer",
    module: "./commands/gate.ts",
    fn: "gateClose",
    omitBehavior: { exempt: "gate ids are opaque; list first with rt gate list" },
    args: [
      { name: "Id", type: "text", placeholder: "gt-1a2b3c4d", hint: "Gate id" },
      { name: "Reason", flag: "--reason", type: "select", hint: "Why the gate is closing",
        options: [
          { value: "abandoned", label: "abandoned" },
          { value: "superseded", label: "superseded" },
          { value: "pruned", label: "pruned" },
        ] },
    ],
  },
  subscribe: {
    description: "Subscribe a session to gates opened under a subject prefix",
    module: "./commands/gate.ts",
    fn: "gateSubscribe",
    omitBehavior: { exempt: "subject-prefix/session are free-form; nothing to enumerate" },
    args: [
      { name: "Subject prefix", flag: "--subject-prefix", type: "text", placeholder: "run:", hint: "Subject prefix to watch" },
      { name: "Session", flag: "--session", type: "text", placeholder: "!7", hint: "Session address to notify" },
    ],
  },
  unsubscribe: {
    description: "Remove a gate subscription",
    module: "./commands/gate.ts",
    fn: "gateUnsubscribe",
    omitBehavior: { exempt: "subscription ids are opaque; list first with rt gate subscriptions" },
    args: [
      { name: "Id", type: "text", placeholder: "sub-1a2b3c4d", hint: "Subscription id" },
    ],
  },
  subscriptions: {
    description: "List gate subscriptions",
    module: "./commands/gate.ts",
    fn: "gateSubscriptions",
    agentSafe: true,
    omitBehavior: "list",
    args: [
      { name: "Session", flag: "--session", type: "text", placeholder: "!7", hint: "Filter by subscriber session" },
      { name: "Live only", flag: "--live", type: "boolean", default: false, hint: "Only live (non-dead) subscriptions" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted and ignored; output is always JSON" },
    ],
  },
};

const bgSubcommands: Record<string, CommandNode> = {
  status: {
    description: "Background herdr server: up/down, socket, live claims",
    module: "./commands/bg.ts",
    fn: "bgStatus",
    omitBehavior: "list",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the status record as JSON" },
    ],
  },
  release: {
    description: "Release one claim on the background server",
    module: "./commands/bg.ts",
    fn: "bgRelease",
    omitBehavior: "picker",
    args: [
      { name: "Owner", type: "text", placeholder: "herd:hd-1a2b3c4d", hint: "Claim owner (default: interactive pick from live claims)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the release record as JSON" },
    ],
  },
  stop: {
    description: "Stop the background server (refuses while any claim is live)",
    module: "./commands/bg.ts",
    fn: "bgStop",
    omitBehavior: { exempt: "no positional argument" },
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the stop record as JSON" },
    ],
  },
};

const reconcilerSubcommands: Record<string, CommandNode> = {
  status: {
    description: "Executor reconciler: last sweep's snapshot (herdr reachability, per-agent state)",
    module: "./commands/reconciler.ts",
    fn: "reconcilerStatus",
    omitBehavior: "list",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the status record as JSON" },
    ],
  },
  clear: {
    description: "Manually clear one agent's reconciler state and its open/parked gates",
    module: "./commands/reconciler.ts",
    fn: "reconcilerClear",
    omitBehavior: { exempt: "agent ids are opaque; list first with rt reconciler status" },
    args: [
      { name: "Agent id", type: "text", placeholder: "ag-1a2b3c4d", hint: "Agent id" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the clear record as JSON" },
    ],
  },
};

const herdSubcommands: Record<string, CommandNode> = {
  start: {
    description: "Start a herd: registry row, chat room, herdr workspace, gate subscription",
    module: "./commands/herd.ts",
    fn: "start",
    omitBehavior: { exempt: "the herd name is free-form; nothing to enumerate" },
    args: [
      { name: "Name", flag: "--name", type: "text", placeholder: "acme-1483", hint: "Herd name; seeds the room and workspace labels" },
      { name: "Repo", flag: "--repo", type: "text", placeholder: "~/Documents/GitHub/x", hint: "Repo the herd works (default: the current repo)" },
      { name: "Hidden", flag: "--hidden", type: "boolean", default: false, hint: "Run the workspace in a hidden herdr session" },
      { name: "Session", flag: "--session", type: "text", placeholder: "abc123", hint: "Shepherd session id (default: CLAUDE_CODE_SESSION_ID)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the herd record as JSON" },
    ],
  },
  spawn: {
    description: "Spawn a worker job: worktree, herdr pane, Claude agent",
    module: "./commands/herd.ts",
    fn: "spawn",
    omitBehavior: { exempt: "agent-facing; the shepherd names the herd and job it is spawning" },
    args: [
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID)" },
      { name: "Job", flag: "--job", type: "text", placeholder: "acme-1483-facts", hint: "Job name; also the worktree and handle stem" },
      { name: "Brief", flag: "--brief", type: "text", placeholder: "brief.md", hint: "File whose text becomes the job brief" },
      { name: "Dir", flag: "--dir", type: "text", placeholder: "~/Documents/GitHub/x", hint: "Existing directory to run in instead of a fresh worktree" },
      { name: "Model", flag: "--model", type: "text", placeholder: "opus", hint: "Override agent.claude.model for this worker" },
      { name: "Effort", flag: "--effort", type: "text", placeholder: "high", hint: "Override agent.claude.effort for this worker" },
      { name: "Account", flag: "--account", type: "text", placeholder: "me@example.com", hint: "cswap account for this worker; defaults to the account this session runs under" },
      { name: "Disposable", flag: "--disposable", type: "boolean", default: false, hint: "Wrap-up may dispose this job's worktree" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the spawn record as JSON" },
    ],
  },
  ask: {
    description: "Worker: opens a gate; end the turn, the answer arrives as a nudge",
    module: "./commands/herd.ts",
    fn: "ask",
    omitBehavior: { exempt: "agent-facing; the worker writes its own questions" },
    args: [
      { name: "Questions", flag: "--questions", type: "text", placeholder: "[{\"id\":\"q1\",\"label\":\"...\",\"multi\":false,\"options\":[\"yes\",\"no\"]}]", hint: "JSON array of questions" },
      { name: "Context", flag: "--context", type: "text", placeholder: "the fixture has two owners", hint: "Optional prose the shepherd sees with the questions" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the gate id as JSON" },
    ],
  },
  milestone: {
    description: "Worker: posts the artifact and opens a milestone gate; end the turn",
    module: "./commands/herd.ts",
    fn: "milestone",
    omitBehavior: { exempt: "agent-facing; the worker names the artifact it just wrote" },
    args: [
      { name: "Artifact", flag: "--artifact", type: "text", placeholder: "plan.md", hint: "Path the shepherd reviews" },
      { name: "Summary", flag: "--summary", type: "text", placeholder: "plan is 6 tasks", hint: "Optional one-line summary posted with the artifact" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the gate id as JSON" },
    ],
  },
  answer: {
    description: "Worker: read the answer to a gate this job is holding at",
    module: "./commands/herd.ts",
    fn: "answer",
    omitBehavior: { exempt: "agent-facing; the gate id arrives in the worker's nudge" },
    args: [
      { name: "Gate", type: "text", placeholder: "gt-1a2b3c4d", hint: "Gate id from the nudge" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the recorded answer data as JSON" },
    ],
  },
  report: {
    description: "Worker: post the final report into the herd room and mark the job done",
    module: "./commands/herd.ts",
    fn: "report",
    omitBehavior: { exempt: "agent-facing; the body is free-form prose on stdin" },
    args: [
      { name: "Body file", flag: "--file", type: "text", placeholder: "report.md", hint: "Read the body from a file instead of stdin" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the message id as JSON" },
    ],
  },
  gates: {
    description: "Open gates across a herd's workers",
    module: "./commands/herd.ts",
    fn: "gates",
    agentSafe: true,
    omitBehavior: "list",
    args: [
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID, else the single active herd)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the gate rows as JSON" },
    ],
  },
  status: {
    description: "One herd: jobs, panes, gates, subscription, unread",
    module: "./commands/herd.ts",
    fn: "status",
    agentSafe: true,
    omitBehavior: "list",
    args: [
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID, else the single active herd)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the status as JSON" },
    ],
  },
  list: {
    description: "Herds on this machine: id, status, room, job count",
    module: "./commands/herd.ts",
    fn: "list",
    omitBehavior: "list",
    args: [
      { name: "All", flag: "--all", type: "boolean", default: false, hint: "Include wrapped herds, not just active ones" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the herd rows as JSON" },
    ],
  },
  resume: {
    description: "Re-point a herd's gate subscription and chat handle at this session",
    module: "./commands/herd.ts",
    fn: "resume",
    omitBehavior: { exempt: "agent-facing; falls back to the single active herd, else rt herd list" },
    args: [
      { name: "Herd id", type: "text", optional: true, placeholder: "hd-1a2b3c4d", hint: "Herd to resume (default: the single active herd)" },
      { name: "Session", flag: "--session", type: "text", placeholder: "abc123", hint: "Shepherd session id (default: CLAUDE_CODE_SESSION_ID)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the resume record as JSON" },
    ],
  },
  close: {
    description: "Close a worker job: retires the row and closes its pane",
    module: "./commands/herd.ts",
    fn: "close",
    omitBehavior: { exempt: "agent-facing; the shepherd names the job" },
    args: [
      { name: "Job", type: "text", placeholder: "acme-1483-facts", hint: "Job name" },
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the close record as JSON" },
    ],
  },
  "follow-up": {
    description: "Reopen a done job for a follow-up round: active again until its next report",
    module: "./commands/herd.ts",
    fn: "followUp",
    omitBehavior: { exempt: "agent-facing; the shepherd names the job" },
    args: [
      { name: "Job", type: "text", placeholder: "acme-1483-facts", hint: "Job name" },
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the follow-up record as JSON" },
    ],
  },
  attend: {
    description: "Attach a worker's pane in a tab of your own workspace",
    module: "./commands/herd.ts",
    fn: "attend",
    omitBehavior: { exempt: "agent-facing; the shepherd names the job" },
    args: [
      { name: "Job", type: "text", placeholder: "acme-1483-facts", hint: "Job name" },
      { name: "Herd", flag: "--herd", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd id (default: HERD_ID)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the tab and pane as JSON" },
    ],
  },
  "wrap-up": {
    description: "Wind a herd down: panes, worktrees, job dirs, room",
    module: "./commands/herd.ts",
    fn: "wrapUp",
    omitBehavior: { exempt: "agent-facing; driven by the wrap-up form's answers" },
    args: [
      { name: "Herd id", type: "text", placeholder: "hd-1a2b3c4d", hint: "Herd to wind down" },
      { name: "Close panes", flag: "--close-panes", type: "boolean", default: false, hint: "Close every worker pane and the workspace" },
      { name: "Dispose", flag: "--dispose", type: "text", placeholder: "acme-1483-facts", hint: "Dispose this job's worktree; repeat per job" },
      { name: "Delete job dirs", flag: "--delete-job-dirs", type: "boolean", default: false, hint: "Delete the briefs and reports under the jobs root" },
      { name: "Archive room", flag: "--archive-room", type: "boolean", default: false, hint: "Archive the herd's chat room" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the wrap-up record as JSON" },
    ],
  },
  stop: {
    description: "Stop the hidden herdr session that hidden herds run in",
    module: "./commands/herd.ts",
    fn: "stop",
    omitBehavior: { exempt: "there is one hidden session; --hidden is the whole surface" },
    args: [
      { name: "Hidden", flag: "--hidden", type: "boolean", default: false, hint: "Required: names the hidden session as the target" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the stop record as JSON" },
    ],
  },
  brief: {
    description: "Assemble a job brief from the shepherd skill's template + strategy body (paths passed explicitly)",
    module: "./commands/herd.ts",
    fn: "brief",
    agentSafe: true,
    agentTempRootFlags: ["--out"],
    agentReadRootFlags: ["--template", "--strategies", "--method-file"],
    omitBehavior: { exempt: "agent-facing; the shepherd passes every path and fill explicitly" },
    args: [
      { name: "Job", flag: "--job", type: "text", placeholder: "acme-1483-facts", hint: "Job name; fills the template's job slot" },
      { name: "Template", flag: "--template", type: "text", placeholder: "<skill-dir>/references/job-template.md", hint: "job-template.md path (from the shepherd skill's own directory)" },
      { name: "Strategy", flag: "--strategy", type: "text", placeholder: "direct-tdd", hint: "Strategy body to copy in as ## Method (mutually exclusive with --method-file)" },
      { name: "Strategies", flag: "--strategies", type: "text", placeholder: "<skill-dir>/parts/strategy/references/strategies.md", hint: "Strategy bodies file; required with --strategy" },
      { name: "Method file", flag: "--method-file", type: "text", placeholder: "method.md", hint: "Domain-supplied Method block (mutually exclusive with --strategy)" },
      { name: "Fill", flag: "--fill", type: "text", placeholder: "goal, one short paragraph=ship the widget", hint: "Fill one template slot as slot=value, where slot is the slot's label in the template; repeat per slot" },
      { name: "Out", flag: "--out", type: "text", placeholder: "brief.md", hint: "Write the brief here; omit to print it" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the brief as JSON instead of printing it plain" },
    ],
  },
};

const progressSubcommands: Record<string, CommandNode> = {
  record: {
    description: "Save what this tree's plan ledgers show",
    module: "./commands/progress.ts",
    fn: "progressRecord",
    args: [
      { name: "Tree", flag: "--tree", type: "text", placeholder: "/path/to/worktree", hint: "Worktree root whose plan ledgers to save" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the saved records as JSON" },
    ],
  },
  list: {
    description: "Plans recorded on this machine and whether each finished",
    module: "./commands/progress.ts",
    fn: "progressList",
    args: [
      { name: "Tree", flag: "--tree", type: "text", placeholder: "/path/to/worktree", hint: "Only plans recorded for this worktree root" },
      { name: "Plan", flag: "--plan", type: "text", placeholder: "docs/superpowers/plans/x.md", hint: "Only this plan, by path or file name" },
      { name: "Refresh", flag: "--refresh", type: "boolean", default: false, hint: "Save the tree's ledgers first; needs --tree" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted; output is always JSON" },
    ],
  },
};

const runsSubcommands: Record<string, CommandNode> = {
  show: {
    description: "One run: stages, fields, decisions",
    module: "./commands/runs.ts",
    fn: "runsShow",
    agentSafe: true,
    omitBehavior: "picker",
    args: [
      { name: "Run", type: "text", placeholder: "20260821-010101-abcd", hint: "Run id (repo auto-resolved; --repo to pin)" },
      { name: "Repo", flag: "--repo", type: "text", placeholder: "myrepo", hint: "Registry repo name" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
    ],
  },
  abandon: {
    description: "Mark a wedged run abandoned (the run died with its session and the DB still says running)",
    module: "./commands/runs.ts",
    fn: "runsAbandon",
    omitBehavior: "picker",
    args: [
      { name: "Run id", type: "text", placeholder: "20260822-134012-x4x2", hint: "Run to reconcile" },
      { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Repo the run belongs to; omit to scan" },
      { name: "Reason", flag: "--reason", type: "text", placeholder: "no owning process", hint: "Recorded against the run" },
    ],
  },
  find: {
    description: "Runs whose claude-session field matches; read-side, no daemon",
    module: "./commands/runs-find.ts",
    fn: "runsFind",
    agentSafe: true,
    args: [
      { name: "Session", flag: "--session", type: "text", placeholder: "abcd1234-...", hint: "Claude Code session id to match against the claude-session field" },
      { name: "Running", flag: "--running", type: "boolean", default: false, hint: "Keep only status = running matches" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Accepted and ignored; output is always JSON" },
    ],
  },
  "run-start": {
    description: "Pipeline: open a run DB and print its runId and runDb",
    module: "./commands/runs-write.ts",
    fn: "runsRunStart",
    args: [
      { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Run-dir key for the repo" },
      { name: "Work type", flag: "--work-type", type: "text", placeholder: "feature", hint: "feature | fix | ..." },
      { name: "Pipeline", flag: "--pipeline", type: "text", placeholder: "feature", hint: "Pipeline name from the manifest" },
      { name: "Run id", flag: "--run-id", type: "text", placeholder: "20260901-120000-abcd-1", hint: "Omit to mint one" },
      { name: "Spawned by", flag: "--spawned-by", type: "text", placeholder: "shepherdr", hint: "Surface that spawned this run" },
      { name: "Pack dirs", flag: "--pack-dirs", type: "text", placeholder: "/a:/b", hint: "Colon-separated pack checkouts for provenance" },
      { name: "Ticket", flag: "--ticket", type: "text", placeholder: "ABC-1", hint: "Recorded under producer work" },
      { name: "mattstack sha", flag: "--mattstack-sha", type: "text", placeholder: "deadbee", hint: "Appended to pack_commits" },
      { name: "mattstack dirty", flag: "--mattstack-dirty", type: "text", placeholder: "0", hint: "1 forces pack_dirty" },
      { name: "Pack sha", flag: "--pack-sha", type: "text", placeholder: "acme=abc1234", hint: "Appended verbatim to pack_commits" },
    ],
  },
  "run-status": {
    description: "Pipeline: close the run (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsRunStatus",
    args: [{ name: "Status", flag: "--status", type: "text", placeholder: "done", hint: "done | failed | abandoned" }],
  },
  "stage-start": {
    description: "Pipeline: start a stage attempt (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsStageStart",
    args: [
      { name: "Stage", flag: "--stage", type: "text", placeholder: "plan", hint: "Stage name" },
      { name: "Reopen", flag: "--reopen", type: "boolean", default: false, hint: "Reopen a done run at this stage" },
    ],
  },
  "stage-done": {
    description: "Pipeline: finish the latest attempt of a stage (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsStageDone",
    args: [{ name: "Stage", flag: "--stage", type: "text", placeholder: "plan", hint: "Stage name" }],
  },
  "stage-fail": {
    description: "Pipeline: fail the latest attempt of a stage (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsStageFail",
    args: [
      { name: "Stage", flag: "--stage", type: "text", placeholder: "gates", hint: "Stage name" },
      { name: "Reason", flag: "--reason", type: "text", placeholder: "3 files exceed the loc budget", hint: "One sentence, what actually failed" },
      { name: "Detail path", flag: "--detail-path", type: "text", placeholder: "/tmp/gates.log", hint: "Log or report for this failure" },
    ],
  },
  "stage-redirect": {
    description: "Pipeline: leave the latest running attempt of a stage as redirected (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsStageRedirect",
    args: [
      { name: "Stage", flag: "--stage", type: "text", placeholder: "implement", hint: "Stage being left; its latest attempt must be running" },
      { name: "To", flag: "--to", type: "text", placeholder: "plan", hint: "Stage the run moves to" },
      { name: "Reason", flag: "--reason", type: "text", placeholder: "the approach needs a rethink", hint: "Recorded on the attempt; defaults to \"redirected to <to>\"" },
    ],
  },
  field: {
    description: "Pipeline: field set KEY VALUE --stage NAME [--if-sha256 HEX] | field get KEY (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsField",
    omitBehavior: { exempt: "agent-facing; the work engine names the verb and key explicitly and RT_RUN_DB is its context" },
    args: [
      { name: "Verb", type: "text", placeholder: "set", hint: "set | get" },
      { name: "Key", type: "text", placeholder: "branch", hint: "Field key" },
      { name: "Value", type: "text", optional: true, placeholder: "acme-1-slug", hint: "set only" },
      { name: "Stage", flag: "--stage", type: "text", placeholder: "provision", hint: "set only: producing stage" },
    ],
  },
  decision: {
    description: "Pipeline: decision record --contract C --scope S --selection JSON --decided-by W (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsDecision",
    omitBehavior: { exempt: "agent-facing; the stage skill passes record and every flag explicitly and RT_RUN_DB is its context" },
    args: [
      { name: "Verb", type: "text", placeholder: "record", hint: "record" },
      { name: "Contract", flag: "--contract", type: "text", placeholder: "execution-strategy@1", hint: "Slot contract" },
      { name: "Scope", flag: "--scope", type: "text", placeholder: "run", hint: "Decision scope" },
      { name: "Selection", flag: "--selection", type: "text", placeholder: '{"tier":"direct-tdd"}', hint: "JSON" },
      { name: "Decided by", flag: "--decided-by", type: "text", placeholder: "stage-plan", hint: "Writer" },
    ],
  },
  snapshot: {
    description: "Pipeline: the full run document as JSON (reads RT_RUN_DB)",
    module: "./commands/runs-write.ts",
    fn: "runsSnapshot",
    args: [],
  },
};

const interceptSubcommands: Record<string, CommandNode> = {
  run: {
    description: "Hidden verb the generated PATH shim execs — never call directly",
    module: "./commands/intercept.ts",
    fn: "interceptRun",
    hidden: true,
    args: [],
  },
  status: {
    description: "Shim + rule health for command interception",
    module: "./commands/intercept.ts",
    fn: "interceptStatus",
    agentSafe: true,
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of a table" },
    ],
  },
  install: {
    description: "(Re)write PATH shims for every registered intercept command",
    module: "./commands/intercept.ts",
    fn: "interceptInstall",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of a summary" },
    ],
  },
  uninstall: {
    description: "Remove every generated intercept shim",
    module: "./commands/intercept.ts",
    fn: "interceptUninstall",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of a summary" },
    ],
  },
};

const endpointSubcommands: Record<string, CommandNode> = {
  lookup: {
    description: "Does this worktree hold a dev-endpoint claim for a role?",
    module: "./commands/endpoint.ts",
    fn: "endpointLookup",
    agentSafe: true,
    omitBehavior: "picker",
    args: [
      { name: "Role", type: "text", placeholder: "backend", hint: "Role name declared in the repo's endpoint config" },
      { name: "Path", flag: "--path", type: "text", placeholder: "/path/to/worktree", hint: "Resolve the claim for this worktree instead of the cwd" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of a plain line" },
    ],
  },
  release: {
    description: "Manually free a worktree's dev-endpoint claim(s) (escape hatch for a claim liveness can't clear)",
    module: "./commands/endpoint.ts",
    fn: "endpointRelease",
    omitBehavior: "picker",
    args: [
      { name: "Worktree", type: "text", placeholder: "/path/to/worktree", hint: "Worktree whose claim(s) to release" },
      { name: "Role", flag: "--role", type: "text", placeholder: "backend", hint: "Only release this role; omit to release every role for the worktree" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of a plain line" },
    ],
  },
};

const SETUP_JSON_ARG = { name: "JSON", flag: "--json", type: "boolean" as const, default: false, hint: "Machine-readable result" };

/**
 * One `status`/`connect` pair per integration id, generated so the tree, the
 * module's `setup<Id>Status`/`setup<Id>Connect` exports, and the app's
 * contract stay in lockstep. Slack alone also gets `create-app` (the
 * owner-once Slack app bootstrap). Pure — no side effects, safe to call at
 * module load. Stdin is self-describing (JSON parses as JSON, anything else
 * is read as the raw value) so there is no `--token-stdin`/
 * `--config-token-stdin` flag to declare; `--use-gh` only ever does anything
 * on github's `connect`, so only github's node offers it.
 */
function integrationNode(id: string, title: string): CommandNode {
  const fnId = id[0]!.toUpperCase() + id.slice(1);
  const connectArgs: CommandArg[] = [SETUP_JSON_ARG];
  if (id === "github") {
    connectArgs.push({ name: "Use gh", flag: "--use-gh", type: "boolean", default: false, hint: "Use the existing gh CLI session instead of a token" });
  }
  if (id === "gitlab") {
    connectArgs.push({
      name: "Host",
      flag: "--host",
      type: "text",
      hint: "Confirm a self-hosted GitLab (e.g. gitlab.example.com). A team-declared host is never used until you confirm it here",
    });
  }
  if (id === "slack") {
    connectArgs.push({ name: "Support chat", flag: "--support-chat", type: "boolean", default: false, hint: "Also ask for the direct message scopes a support chat needs" });
  }
  const subcommands: Record<string, CommandNode> = {
    status: {
      description: `${title}: check this account`,
      module: "./commands/setup.ts",
      fn: `setup${fnId}Status`,
      args: [SETUP_JSON_ARG],
    },
    connect: {
      description: `${title}: connect this account`,
      module: "./commands/setup.ts",
      fn: `setup${fnId}Connect`,
      args: connectArgs,
    },
  };
  if (id === "slack") {
    subcommands["create-app"] = {
      description: "Slack: create the team's Slack app (owner-once)",
      module: "./commands/setup.ts",
      fn: "setupSlackCreateApp",
      args: [SETUP_JSON_ARG],
    };
  }
  return { description: `${title}: check or connect this account`, subcommands };
}

function withSubcommands(node: CommandNode, extra: Record<string, CommandNode>): CommandNode {
  return { ...node, subcommands: { ...node.subcommands, ...extra } };
}

export const TREE: Record<string, CommandNode> = {
  git: {
    description: "Everyday git shortcuts",
    subcommands: {
      rebase: {
        description: "Rebase onto main and auto-resolve easy conflicts",
        module: "./commands/git/rebase.ts",
        fn: "rebaseCommand",
        omitBehavior: { exempt: "rebasing this branch onto main is the command; onto is the variant" },
        context: "worktree",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show what would happen without doing it" },
          { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "On conflict, emit a JSON conflict bundle and exit 3 instead of prompting" },
          { name: "Agent", flag: "--agent", type: "boolean", default: false, hint: "On conflict, skip the prompt and hand off straight to a Claude agent in herdr (requires a TTY)" },
          { name: "No agent", flag: "--no-agent", type: "boolean", default: false, hint: "On conflict, never offer agent escalation; abort instead" },
        ],
        subcommands: {
          onto: {
            description: "Rebase onto a branch you pick",
            module: "./commands/git/rebase.ts",
            fn: "ontoCommand",
            omitBehavior: "picker",
            context: "worktree",
            args: [
              { name: "Branch", type: "text", placeholder: "main", hint: "Branch to rebase onto" },
              { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show what would happen without doing it" },
              { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "On conflict, emit a JSON conflict bundle and exit 3 instead of prompting" },
              { name: "Agent", flag: "--agent", type: "boolean", default: false, hint: "On conflict, skip the prompt and hand off straight to a Claude agent in herdr (requires a TTY)" },
              { name: "No agent", flag: "--no-agent", type: "boolean", default: false, hint: "On conflict, never offer agent escalation; abort instead" },
            ],
          },
        },
      },
      reset: {
        description: "Reset your branch safely",
        subcommands: {
          origin: {
            description: "Match origin after someone rebased the branch",
            module: "./commands/git/reset.ts",
            fn: "originCommand",
            context: "worktree",
            args: [],
          },
          soft: {
            description: "Unstage everything, keep your edits",
            module: "./commands/git/reset.ts",
            fn: "softResetCommand",
            context: "worktree",
            args: [],
          },
          hard: {
            description: "Throw away every uncommitted change",
            module: "./commands/git/reset.ts",
            fn: "hardResetCommand",
            context: "worktree",
            args: [],
          },
        },
      },
      backup: {
        description: "Save a backup of this branch",
        module: "./commands/git/backup.ts",
        fn: "backupCommand",
        context: "worktree",
        args: [],
      },
      restore: {
        description: "Bring a branch back from a backup",
        module: "./commands/git/backup.ts",
        fn: "restoreCommand",
        context: "worktree",
        requiresTTY: true,
        args: [],
      },
      auth: {
        description: "Let git sign in with rt's forge token",
        module: "./commands/git/auth.ts",
        fn: "authCommand",
        args: [
          { name: "Path", type: "text", optional: true, placeholder: ".", hint: "The clone to set up" },
          { name: "HTTPS", flag: "--https", type: "boolean", default: false, hint: "Switch an SSH clone to HTTPS too" },
          { name: "Check", flag: "--check", type: "boolean", default: false, hint: "Show which clones use rt's token" },
          { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Skip the confirm" },
          { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Print JSON" },
        ],
      },
      credential: {
        description: "Git credential helper an rt-made https clone names in its config; answers with rt's forge token, never call directly",
        module: "./commands/git/credential.ts",
        fn: "gitCredentialCommand",
        hidden: true,
        omitBehavior: { exempt: "driven by git over stdin; the operation is git's own get/store/erase" },
        args: [
          { name: "Operation", type: "text", placeholder: "get", hint: "The credential operation git passes (get, store, erase)" },
        ],
      },
      pull: {
        description: "Pull from origin",
        module: "./commands/git/pull.ts",
        fn: "pullCommand",
        context: "worktree",
        args: [
          { name: "Remote", flag: "--remote", type: "text", placeholder: "origin", hint: "Remote to pull from" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show the git command without running it" },
          { name: "No verify", flag: "--no-verify", type: "boolean", default: false, hint: "Skip pre-pull hooks" },
          { name: "Rebase", flag: "--rebase", type: "boolean", default: false, hint: "Force rebase instead of merge, overriding pull.rebase config" },
          { name: "No rebase", flag: "--no-rebase", type: "boolean", default: false, hint: "Force merge instead of rebase, overriding pull.rebase config" },
        ],
      },
      push: {
        description: "Push this branch, fixing its upstream if needed",
        module: "./commands/git/push.ts",
        fn: "pushCommand",
        omitBehavior: { exempt: "pushing this branch is the command; force is the variant" },
        context: "worktree",
        args: [
          { name: "Remote", flag: "--remote", type: "text", placeholder: "origin", hint: "Remote to push to" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show the git command without running it" },
          { name: "No verify", flag: "--no-verify", type: "boolean", default: false, hint: "Skip pre-push hooks" },
        ],
        subcommands: {
          force: {
            description: "Force push safely after a rebase or amend",
            module: "./commands/git/push.ts",
            fn: "forcePushCommand",
            context: "worktree",
            args: [
              { name: "Remote", flag: "--remote", type: "text", placeholder: "origin", hint: "Remote to push to" },
              { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show the git command without running it" },
              { name: "No verify", flag: "--no-verify", type: "boolean", default: false, hint: "Skip pre-push hooks" },
            ],
          },
        },
      },
      upstream: {
        description: "Point this branch at its origin branch",
        module: "./commands/git/push.ts",
        fn: "upstreamCommand",
        context: "worktree",
        args: [
          { name: "Remote", flag: "--remote", type: "text", placeholder: "origin", hint: "Remote to set the upstream to" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show what would change without applying it" },
        ],
      },
      status: {
        description: "What's changed on this branch",
        module: "./commands/git/inspect.ts",
        fn: "statusCommand",
        context: "worktree",
        agentSafe: true,
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable snapshot" },
        ],
      },
      diff: {
        description: "Show one file's changes",
        module: "./commands/git/inspect.ts",
        fn: "diffCommand",
        omitBehavior: "picker",
        context: "worktree",
        args: [
          { name: "Path", type: "text", placeholder: "src/app.ts", hint: "File to diff (picker over changed files when omitted)" },
          { name: "Staged", flag: "--staged", type: "boolean", default: false, hint: "Diff the index against HEAD instead of the working tree" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable hunks" },
        ],
      },
      log: {
        description: "Recent commits on this branch",
        module: "./commands/git/inspect.ts",
        fn: "logCommand",
        context: "worktree",
        agentSafe: true,
        args: [
          { name: "Max", flag: "--max", type: "text", placeholder: "20", hint: "How many commits to list" },
          { name: "File", flag: "--file", type: "text", placeholder: "src/app.ts", hint: "Only commits touching this path" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable entries" },
        ],
      },
      branches: {
        description: "Your branches and how far ahead or behind they are",
        module: "./commands/git/inspect.ts",
        fn: "branchesCommand",
        context: "worktree",
        agentSafe: true,
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable branch list" },
        ],
      },
      amend: {
        description: "Add staged changes to the last commit",
        module: "./commands/git/mutate.ts",
        fn: "amendCommand",
        context: "worktree",
        args: [
          { name: "Message", type: "text", optional: true, placeholder: "fix: adjust copy", hint: "New commit message; omitted keeps the current one" },
          { name: "No verify", flag: "--no-verify", type: "boolean", default: false, hint: "Skip commit hooks" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
        ],
      },
      undo: {
        description: "Undo the last commit, keep its changes",
        module: "./commands/git/mutate.ts",
        fn: "undoCommand",
        context: "worktree",
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
        ],
      },
      stash: {
        description: "Set changes aside and bring them back",
        subcommands: {
          push: {
            description: "Stash your changes",
            module: "./commands/git/mutate.ts",
            fn: "stashPushCommand",
            context: "worktree",
            args: [
              { name: "Message", flag: "--message", type: "text", placeholder: "wip", hint: "Stash message" },
              { name: "Include untracked", flag: "--include-untracked", type: "boolean", default: false, hint: "Also stash untracked files" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
          list: {
            description: "List stashes",
            module: "./commands/git/mutate.ts",
            fn: "stashListCommand",
            context: "worktree",
            args: [
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable stashes" },
            ],
          },
          pop: {
            description: "Bring back a stash and delete it",
            module: "./commands/git/mutate.ts",
            fn: "stashPopCommand",
            context: "worktree",
            args: [
              { name: "Index", type: "text", optional: true, placeholder: "0", hint: "Stash index (default 0)" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
          apply: {
            description: "Bring back a stash and keep it",
            module: "./commands/git/mutate.ts",
            fn: "stashApplyCommand",
            context: "worktree",
            args: [
              { name: "Index", type: "text", optional: true, placeholder: "0", hint: "Stash index (default 0)" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
          drop: {
            description: "Delete a stash",
            module: "./commands/git/mutate.ts",
            fn: "stashDropCommand",
            omitBehavior: "picker",
            context: "worktree",
            args: [
              { name: "Index", type: "text", placeholder: "0", hint: "Stash index (picker when omitted)" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
        },
      },
      tag: {
        description: "Create, list, delete and push tags",
        subcommands: {
          list: {
            description: "List tags",
            module: "./commands/git/mutate.ts",
            fn: "tagListCommand",
            context: "worktree",
            args: [
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable tags" },
            ],
          },
          create: {
            description: "Create a tag",
            module: "./commands/git/mutate.ts",
            fn: "tagCreateCommand",
            omitBehavior: { exempt: "a new tag name is free text; nothing to enumerate" },
            context: "worktree",
            args: [
              { name: "Name", type: "text", placeholder: "v1.2.3", hint: "Tag name" },
              { name: "Message", flag: "--message", type: "text", placeholder: "release notes", hint: "Annotation message (makes the tag annotated)" },
              { name: "At", flag: "--at", type: "text", placeholder: "abc1234", hint: "Commit to tag (default HEAD)" },
              { name: "Push", flag: "--push", type: "boolean", default: false, hint: "Push the tag to origin after creating" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
          delete: {
            description: "Delete a local tag",
            module: "./commands/git/mutate.ts",
            fn: "tagDeleteCommand",
            omitBehavior: "picker",
            context: "worktree",
            args: [
              { name: "Name", type: "text", placeholder: "v1.2.3", hint: "Tag to delete (picker when omitted)" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
          push: {
            description: "Push a tag",
            module: "./commands/git/mutate.ts",
            fn: "tagPushCommand",
            omitBehavior: "picker",
            context: "worktree",
            args: [
              { name: "Name", type: "text", placeholder: "v1.2.3", hint: "Tag to push (picker when omitted)" },
              { name: "Remote", flag: "--remote", type: "text", placeholder: "origin", hint: "Remote to push to" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable result" },
            ],
          },
        },
      },
    },
  },

  sync: {
    description: "Quick rebase your branch and auto-resolve trivial conflicts",
    module: "./commands/sync.ts",
    fn: "syncCommand",
    omitBehavior: { exempt: "syncing this branch is the command; all is the variant" },
    context: "worktree",
    args: [
      { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show what would happen without doing it" },
      { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "On conflict, emit a JSON conflict bundle and exit 3 instead of prompting; on a stack member, or when the stack check cannot run, emit a JSON refusal and exit 4 before touching anything" },
      { name: "Agent", flag: "--agent", type: "boolean", default: false, hint: "On conflict, skip the prompt and hand off straight to a Claude agent in herdr (requires a TTY)" },
      { name: "No agent", flag: "--no-agent", type: "boolean", default: false, hint: "On conflict, never offer agent escalation; abort instead" },
      { name: "Progress", flag: "--progress", type: "boolean", default: false, hint: "With --json, still print each step on stderr as it happens" },
    ],
    subcommands: {
      all: {
        description: "Sync every worktree in this repo",
        module: "./commands/sync.ts",
        fn: "syncAllCommand",
        context: "repo",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Show what would happen without doing it" },
        ],
      },
    },
  },

  check: {
    description: "Run this repo's own pre-push check here and post the result on the commit",
    module: "./commands/check.ts",
    fn: "checkCommand",
    omitBehavior: { exempt: "running the check is the command; it takes no required argument" },
    context: "worktree",
    agentSafe: true,
    agentTimeoutMs: 960_000,
    args: [
      { name: "Full", flag: "--full", type: "boolean", default: false, hint: "Ask the repo's command for its whole suite, not the scoped selection" },
      { name: "No status", flag: "--no-status", type: "boolean", default: false, hint: "Run without posting the result on the commit" },
      { name: "Base", flag: "--base", type: "text", placeholder: "origin/main", hint: "Diff against this ref instead of the merge base with the default branch" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON" },
    ],
  },

  hooks: {
    description: "Turn a repo's git hooks on or off",
    module: "./commands/hooks.ts",
    fn: "toggleHooks",
    omitBehavior: "picker",
    context: "repo",
    args: [
      { name: "Target", type: "text", placeholder: "off | on | status | pre-push", hint: "Global action (off, on, status) or a specific hook name to target; omit for the interactive picker" },
      { name: "State", type: "select", hint: "on/off state to apply when Target is a specific hook name", options: [{ value: "on", label: "on" }, { value: "off", label: "off" }] },
    ],
  },

  "hook-state": {
    description: "Says whether a git hook runs in this repo",
    module: "./commands/hooks.ts",
    fn: "hookStateCommand",
    hidden: true,
    omitBehavior: { exempt: "called by rt's git hook scripts with the hook's name; never interactive" },
    args: [{ name: "Hook", type: "text", placeholder: "pre-push", hint: "The git hook about to run" }],
  },

  run: {
    description: "Repo package runner",
    module: "./commands/run.ts",
    fn: "runCommand",
    omitBehavior: "picker",
    context: "worktree",
    requiresTTY: true,
    // Every stage (pickers, the launched board) owns the alt-screen, so the
    // dispatcher header would only leak into the normal buffer behind them.
    fullscreen: true,
    args: [
      { name: "Preset", type: "text", placeholder: "backend-lite", hint: "Launch a saved preset directly by name, skipping the picker chain" },
    ],
    subcommands: {
      again: {
        description: "Rerun a recent script",
        module: "./commands/run.ts",
        fn: "runAgainCommand",
        requiresTTY: true,
        args: [],
      },
    },
  },

  runner: {
    description: "A tui for your long running commands",
    module: "./commands/runner.ts",
    fn: "runnerCommand",
    context: "worktree",
    requiresTTY: true,
    fullscreen: true,
    args: [
      { name: "Herdr", flag: "--herdr", type: "boolean", default: false, hint: "Run commands in background herdr panes instead of tmux (needs the rt daemon)" },
      { name: "Seed file", flag: "--seed-file", type: "text", placeholder: "/tmp/seed.json", hint: 'Open the board pre-seeded from this file\'s {"seed":[...]} rows (the envelope `rt run --resolve-only` prints) instead of starting empty' },
    ],
  },

  glitter: {
    description: "git tui clone of Github Desktop",
    module: "./commands/glitter.ts",
    fn: "glitterCommand",
    requiresTTY: true,
    fullscreen: true,
    args: [],
  },

  port: {
    description: "See what's running on your ports and kill it",
    module: "./commands/port.ts",
    fn: "portScanner",
    omitBehavior: "list",
    args: [
      { name: "Port or subcommand", type: "text", placeholder: "8080 | kill", hint: "A port number to kill directly, or 'kill' to open the interactive kill picker; omit to list all ports" },
      { name: "Port", type: "text", placeholder: "8080", hint: "When the first argument is 'kill', a port number to kill directly instead of opening the picker" },
    ],
  },

  servers: {
    description: "See this repo's running dev servers and stop them",
    module: "./commands/servers.ts",
    fn: "serversCommand",
    context: "repo",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the running servers as JSON and stop nothing" },
    ],
  },

  sdm: {
    description: "Connect to databases through StrongDM",
    subcommands: {
      connect: {
        description: "Pick a database and connect",
        module: "./commands/sdm.ts",
        fn: "connectCmd",
        omitBehavior: "picker",
        args: [
          { name: "Connection key", type: "text", placeholder: "e.g. prod-db", hint: "Connect to this connection directly; omit for the interactive picker" },
          { name: "Duration", flag: "--duration", type: "text", placeholder: "8h", hint: "How long to keep the connection open" },
          { name: "Reason", flag: "--reason", type: "text", placeholder: "e.g. debugging ticket", hint: "Why you need this connection" },
          { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Non-interactive; emit a JSON result envelope on stdout" },
          { name: "Confirm production", flag: "--confirm-production", type: "boolean", default: false, hint: "Required to connect to a production-tier resource non-interactively" },
        ],
      },
      connections: {
        description: "List your StrongDM connections",
        module: "./commands/sdm.ts",
        fn: "connectionsCmd",
        args: [
          { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Envelope with connections, offered durations, and per-connection default reason" },
        ],
      },
      status: {
        description: "Check your login and open tunnels",
        module: "./commands/sdm.ts",
        fn: "statusCmd",
        args: [
          { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Machine-readable health + appRunning + tunnels" },
        ],
      },
      login: {
        description: "Log in to StrongDM",
        module: "./commands/sdm.ts",
        fn: "loginCmd",
        args: [
          { name: "Manual login", flag: "--manual", type: "boolean", default: false, hint: "Use terminal-based login instead of browser popup" },
          { name: "Show browser", flag: "--visible", type: "boolean", default: false, hint: "Show the browser window during login" },
        ],
      },
      refresh: {
        description: "Refresh your list of StrongDM resources",
        module: "./commands/sdm.ts",
        fn: "refreshCmd",
        args: [],
      },
      enrichment: {
        description: "See how many of your connections have labels",
        module: "./commands/sdm.ts",
        fn: "enrichmentCmd",
        args: [],
      },
      "set-email": {
        description: "Save your StrongDM email",
        module: "./commands/settings.ts",
        fn: "setSdmEmail",
        omitBehavior: "prompt",
        args: [
          { name: "Email", type: "text", placeholder: "you@example.com", hint: "Your StrongDM account email; omit to be prompted interactively" },
        ],
      },
    },
  },

  verify: {
    description: "Verify an rt installation end-to-end (run after installing)",
    module: "./commands/verify.ts",
    fn: "runVerify",
    args: [
      { name: "CI", flag: "--ci", type: "boolean", default: false, hint: "Minimal, no-color output for CI logs" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable JSON output" },
    ],
  },

  cd: {
    description: "Jump to a repo or worktree",
    module: "./commands/cd.ts",
    fn: "worktreePicker",
    // The picker renders an inline frame, not an alt-screen, so it owns the
    // top region; a dispatcher header printed above it would get orphaned by
    // the frame's repaints. It draws its own in-card breadcrumb instead.
    fullscreen: true,
    requiresTTY: true,
    args: [
      { name: "Repo picker", flag: "--repo", type: "boolean", default: false, hint: "Always show the repo picker instead of the current repo's worktree list" },
      { name: "Package picker", flag: "--package", type: "boolean", default: false, hint: "Opt into the monorepo package picker, one level deeper than the worktree root (alias --packages)" },
      { name: "Worktree", flag: "--worktree", type: "text", placeholder: "feature/my-branch", hint: "Jump straight to the worktree whose branch starts with this text" },
    ],
  },

  code: {
    description: "Open a worktree in your editor",
    module: "./commands/code.ts",
    fn: "openInEditor",
    requiresTTY: true,
    args: [
      { name: "Pick", flag: "--pick", type: "boolean", default: false, hint: "Force the worktree/repo picker instead of using the current repo (alias -p)" },
    ],
  },

  nav: {
    description: "A Finder for your terminal",
    module: "./commands/nav.ts",
    fn: "navigate",
    omitBehavior: "picker",
    requiresTTY: true,
    // Same inline-frame constraint as cd above: the picker owns the top
    // region, so suppress the dispatcher header.
    fullscreen: true,
    args: [
      { name: "Path", type: "text", placeholder: ".", hint: "Starting directory; defaults to the current directory" },
    ],
  },

  worktree: {
    description: "Create, list and clean up worktrees",
    subcommands: {
      provision: {
        description: "Get a worktree for a ticket or branch",
        module: "./commands/worktree.ts",
        fn: "worktreeProvision",
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Registered repo name (defaults to the current repo)" },
          { name: "Ticket", flag: "--ticket", type: "text", placeholder: "RT-40", hint: "Linear ticket id — derives the branch name" },
          { name: "Title", flag: "--title", type: "text", placeholder: "Prune the parking lot", hint: "Ticket title, used with --ticket to derive the branch slug" },
          { name: "Branch", flag: "--branch", type: "text", placeholder: "feature/my-branch", hint: "Explicit branch name (overrides --ticket)" },
          { name: "Owner", flag: "--owner", type: "text", placeholder: "matt", hint: "Who's claiming this tree" },
          { name: "Disposal", flag: "--disposal", type: "text", placeholder: "merge", hint: "Disposal mode: merge (default) or job" },
          { name: "Wait", flag: "--wait", type: "boolean", default: false, hint: "Block until background ready steps (installs, migrations) settle instead of returning immediately" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      "hydrate-clone": {
        description: "Hidden verb the daemon spawns to clonefile(2) a golden tree's artifacts into a new member; never call directly",
        module: "./commands/worktree.ts",
        fn: "worktreeHydrateClone",
        hidden: true,
        omitBehavior: { exempt: "daemon-facing by contract; src and dst are arbitrary paths" },
        args: [
          { name: "Source", type: "text", placeholder: "/path/to/golden/node_modules", hint: "Path to clone from" },
          { name: "Destination", type: "text", placeholder: "/path/to/member/node_modules", hint: "Path to create" },
        ],
      },
      "claude-hook": {
        description: "Claude Code WorktreeCreate/WorktreeRemove hook endpoint (stdin JSON in, tree path out)",
        module: "./commands/worktree-hook.ts",
        fn: "claudeHookCommand",
        hidden: true,
        omitBehavior: { exempt: "agent-facing; driven by Claude Code over stdin, never interactively" },
        args: [
          { name: "Remove", flag: "--remove", type: "boolean", default: false, hint: "Handle a WorktreeRemove event (courtesy guarded dispose)" },
        ],
      },
      "branch-sync": {
        description: "The daemon's way to run branch_sync in this worktree (one JSON result on stdout); never call directly",
        module: "./commands/worktree-branch-sync.ts",
        fn: "branchSyncCommand",
        hidden: true,
        args: [
          { name: "Progress", flag: "--progress", type: "boolean", default: false, hint: "Also print rt sync's steps on stderr as they happen" },
        ],
      },
      "is-registered": {
        description: "Claude Code EnterWorktree permission check endpoint (exit 0 when the path is an rt worktree); never call directly",
        module: "./commands/worktree-hook.ts",
        fn: "isRegisteredCommand",
        hidden: true,
        omitBehavior: { exempt: "agent-facing; run by the mattstack plugin's EnterWorktree check, never interactively" },
        args: [{ name: "Path", type: "text", placeholder: "/abs/path/to/tree", hint: "Absolute path of the worktree" }],
      },
      "await-leave": {
        description: "Wait until the worktree a session sits in is asked to be left or handed to someone else (one JSON line on stdout); never call directly",
        module: "./commands/worktree-await-leave.ts",
        fn: "awaitLeaveCommand",
        hidden: true,
        omitBehavior: { exempt: "agent-facing; run by the mattstack plugin's worktree mod, never interactively" },
        args: [
          { name: "Path", type: "text", placeholder: "/abs/path/to/tree", hint: "Folder the session is in, the worktree itself or any folder inside it" },
          { name: "Session", flag: "--session", type: "text", placeholder: "session id", hint: "The Claude Code session id" },
          { name: "Started", flag: "--started", type: "text", placeholder: "2026-11-14T10:00:00Z", hint: "When this run of the session began; earlier transcript entries tell whether the tree was reused since" },
          { name: "Start folder", flag: "--start-cwd", type: "text", placeholder: "/abs/path", hint: "Folder this run of the session began in; only that tree can have been reused while the session was away" },
          { name: "Timeout", flag: "--timeout", type: "text", placeholder: "60", hint: "Seconds to wait before answering timeout (default 60)" },
        ],
      },
      hook: {
        description: "Set up Claude Code to use rt worktrees",
        subcommands: {
          install: {
            description: "Install the hook",
            module: "./commands/worktree-hook.ts",
            fn: "hookInstallCommand",
            args: [
              { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON" },
            ],
          },
          uninstall: {
            description: "Remove the hook",
            module: "./commands/worktree-hook.ts",
            fn: "hookUninstallCommand",
            args: [
              { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON" },
            ],
          },
          status: {
            description: "Check the hook is installed and working",
            module: "./commands/worktree-hook.ts",
            fn: "hookStatusCommand",
            args: [
              { name: "JSON output", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON" },
            ],
          },
        },
      },
      create: {
        description: "Create a new worktree",
        module: "./commands/worktree.ts",
        fn: "worktreeCreate",
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Registered repo name (defaults to the current repo)" },
          { name: "On-deck", flag: "--on-deck", type: "boolean", default: false, hint: "Put the new tree in the on-deck pool instead of claiming it" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      dispose: {
        description: "Clean up a worktree",
        module: "./commands/worktree.ts",
        fn: "worktreeDispose",
        omitBehavior: "picker",
        fullscreen: true,
        args: [
          { name: "Tree", type: "text", placeholder: "my-tree", hint: "Tree name to dispose; omit to pick interactively" },
          { name: "Owner", flag: "--owner", type: "text", placeholder: "matt", hint: "Dispose every tree owned by this owner (can span repos)" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Narrow to this registered repo" },
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Override the dirty/unpushed guard" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      restore: {
        description: "Bring back a cleaned-up worktree",
        module: "./commands/worktree.ts",
        fn: "worktreeRestore",
        omitBehavior: "picker",
        fullscreen: true,
        args: [
          { name: "Tree", type: "text", optional: true, placeholder: "my-tree", hint: "Disposed tree name to restore; omit to pick interactively" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Registered repo name (defaults to the current repo)" },
          { name: "List", flag: "--list", type: "boolean", default: false, hint: "List restorable entries instead of restoring one" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      "ready-approve": {
        description: "Approve a repo's setup script before it runs",
        module: "./commands/worktree.ts",
        fn: "worktreeReadyApprove",
        omitBehavior: "picker",
        fullscreen: true,
        args: [
          { name: "Repo", type: "text", optional: true, placeholder: "mattstack", hint: "Repo whose team `ready` ladder to approve; omit to pick interactively" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      list: {
        description: "List worktrees",
        module: "./commands/worktree.ts",
        fn: "worktreeList",
        agentSafe: true,
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Narrow to this registered repo (default: every registered repo)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      triage: {
        description: "See why worktrees are stuck and what's safe to do",
        module: "./commands/worktree.ts",
        fn: "worktreeTriage",
        agentSafe: true,
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Narrow to this registered repo" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      freshen: {
        description: "Bring spare worktrees up to date with main",
        module: "./commands/worktree.ts",
        fn: "worktreeFreshen",
        omitBehavior: "picker",
        fullscreen: true,
        args: [
          { name: "Tree", type: "text", placeholder: "my-tree", hint: "Tree name to freshen; omit to pick interactively (or run for every repo, headless)" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Narrow to this registered repo" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      enable: {
        description: "Turn worktrees on for this Mac",
        module: "./commands/worktree.ts",
        fn: "worktreeEnable",
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      "await-ready": {
        description: "Wait for a new worktree to finish setting up",
        module: "./commands/worktree.ts",
        fn: "worktreeAwaitReady",
        agentSafe: true,
        // AWAIT_READY_TIMEOUT_MS (commands/worktree.ts) is 600_000: this cap must
        // outlast it, or rt_verb kills the child before the handler's own
        // structured timeout error has a chance to return.
        agentTimeoutMs: 660_000,
        omitBehavior: "picker",
        fullscreen: true,
        args: [
          { name: "Tree", type: "text", placeholder: "my-tree", hint: "Claimed tree to wait on; omit to pick interactively" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Registered repo name (defaults to the current repo)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      adopt: {
        description: "Bring a repo's existing worktrees under rt",
        module: "./commands/worktree.ts",
        fn: "worktreeAdopt",
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Registered repo name (required)" },
          { name: "Claim", flag: "--claim", type: "boolean", default: false, hint: "Take ownership: adopt foreign worktrees as auto-disposing ephemerals (default: leave them unmanaged, untouched)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the raw result as JSON" },
        ],
      },
      each: {
        description: "Run a command in every worktree",
        module: "./commands/worktree.ts",
        fn: "worktreeEach",
        omitBehavior: { exempt: "the command to run is free-text; nothing to enumerate (the worktrees themselves do get a picker)" },
        context: "repo",
        args: [
          { name: "All", flag: "--all", type: "boolean", default: false, hint: "Run in every worktree (mutually exclusive with --on-deck)" },
          { name: "On-deck", flag: "--on-deck", type: "boolean", default: false, hint: "Run only in on-deck worktrees (alias --parked)" },
          { name: "Command", type: "text", placeholder: "git status", hint: "Command to run in each selected worktree; omit both flags to pick interactively" },
        ],
      },
    },
  },

  pr: {
    description: "Pull request verbs for GitHub repos",
    subcommands: {
      enqueue: {
        description: "Add a PR to the merge queue",
        module: "./commands/pr.ts",
        fn: "prEnqueue",
        omitBehavior: { exempt: "a free-form PR number" },
        args: [
          { name: "PR", type: "text", placeholder: "123", hint: "PR number" },
          { name: "Head", flag: "--head", type: "text", placeholder: "<40-character sha>", hint: "Refuse unless the branch is at this full sha" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
    },
  },

  ci: {
    description: "CI attendant lease and CI watch",
    subcommands: {
      lease: {
        description: "The CI lease: one attendant per MR or PR",
        subcommands: {
          claim: {
            description: "Claim the MR or PR's CI lease for this session",
            module: "./commands/ci.ts",
            fn: "ciLeaseClaim",
            omitBehavior: { exempt: "a free-text MR URL" },
            args: [
              { name: "MR", type: "text", placeholder: "https://host/group/project/-/merge_requests/1", hint: "MR or PR URL" },
              { name: "Holder", flag: "--holder", type: "text", placeholder: "watch-ci", hint: "watch-ci (default) or doctor" },
              { name: "Branch", flag: "--branch", type: "text", placeholder: "feat", hint: "Source branch, recorded on the lease" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
            ],
          },
          heartbeat: {
            description: "Refresh this session's CI lease",
            module: "./commands/ci.ts",
            fn: "ciLeaseHeartbeat",
            omitBehavior: { exempt: "a free-text MR URL" },
            args: [
              { name: "MR", type: "text", placeholder: "https://host/group/project/-/merge_requests/1", hint: "MR or PR URL" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
            ],
          },
          release: {
            description: "Release this session's CI lease",
            module: "./commands/ci.ts",
            fn: "ciLeaseRelease",
            omitBehavior: { exempt: "a free-text MR URL" },
            args: [
              { name: "MR", type: "text", placeholder: "https://host/group/project/-/merge_requests/1", hint: "MR or PR URL" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
            ],
          },
          show: {
            description: "Show the MR or PR's CI lease",
            module: "./commands/ci.ts",
            fn: "ciLeaseShow",
            omitBehavior: { exempt: "a free-text MR URL" },
            args: [
              { name: "MR", type: "text", placeholder: "https://host/group/project/-/merge_requests/1", hint: "MR or PR URL" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
            ],
          },
        },
      },
      watch: {
        description: "Watch an MR or PR's CI for a pushed sha",
        module: "./commands/ci.ts",
        fn: "ciWatch",
        omitBehavior: { exempt: "a free-text MR URL" },
        args: [
          { name: "MR", type: "text", placeholder: "https://host/group/project/-/merge_requests/1", hint: "MR or PR URL" },
          { name: "Sha", flag: "--sha", type: "text", placeholder: "abc1234", hint: "The pushed commit" },
          { name: "Max wait", flag: "--max-wait", type: "text", placeholder: "300", hint: "Seconds, up to 1800" },
          { name: "Interval", flag: "--interval", type: "text", placeholder: "30", hint: "Seconds, 10 to 120" },
          { name: "Prior pipeline", flag: "--prior-pipeline", type: "text", placeholder: "123", hint: "Head pipeline id before the push" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
    },
  },

  daemon: {
    description: "Manage the rt background daemon",
    subcommands: {
      install: {
        description: "Install the daemon",
        module: "./commands/daemon.ts",
        fn: "install",
        args: [],
      },
      uninstall: {
        description: "Remove the daemon",
        module: "./commands/daemon.ts",
        fn: "uninstall",
        args: [],
      },
      start: {
        description: "Start the daemon",
        module: "./commands/daemon.ts",
        fn: "start",
        args: [],
      },
      stop: {
        description: "Stop the daemon",
        module: "./commands/daemon.ts",
        fn: "stop",
        args: [],
      },
      restart: {
        description: "Restart the daemon",
        module: "./commands/daemon.ts",
        fn: "restart",
        args: [],
      },

      status: {
        description: "Show daemon status",
        module: "./commands/daemon.ts",
        fn: "showStatus",
        agentSafe: true,
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the verdict as JSON instead of the formatted lines" },
        ],
      },
      track: {
        description: "Per-repo background tracking (live/poll/off)",
        module: "./commands/daemon.ts",
        fn: "manageTracking",
        omitBehavior: "list",
        aliases: ["events"],
        args: [
          { name: "Repo", type: "text", placeholder: "acme-dev", hint: "Registered repo: name, path, or identity (omit to list; repo alone opens the interactive editor)" },
          { name: "Level", type: "text", placeholder: "live|poll|off", hint: "live (events + poll), poll (5-min only), off (on-demand only); omit to pick interactively" },
          { name: "Caches", type: "text", placeholder: "branches project-mrs", hint: "Cache kinds, space-separated: branches, project-mrs, discussions (default: branches)" },
        ],
      },
      logs: {
        description: "Show daemon logs",
        module: "./commands/daemon.ts",
        fn: "showLogs",
        args: [
          { name: "Terminal", flag: "--terminal", type: "boolean", default: false, hint: "Tail logs in terminal via lnav or pino-pretty instead of opening the web viewer (alias -t)" },
          { name: "No open", flag: "--no-open", type: "boolean", default: false, hint: "Start the web viewer without opening a browser on it" },
        ],
      },
      "log-level": {
        description: "Show or set the daemon's live log level",
        module: "./commands/daemon.ts",
        fn: "setLogLevel",
        omitBehavior: "list",
        args: [
          { name: "Level", type: "select", hint: "Omit to show the current level",
            options: [
              { value: "trace", label: "trace" }, { value: "debug", label: "debug" },
              { value: "info", label: "info" }, { value: "warn", label: "warn" },
              { value: "error", label: "error" },
            ] },
        ],
      },
    },
  },

  dev: {
    description: "Build mattstack from your own clone",
    subcommands: {
      setup: {
        description: "Set this Mac up to build mattstack from your own clone",
        module: "./commands/dev.ts",
        fn: "devSetup",
        args: [SETUP_JSON_ARG],
      },
      update: {
        description: "Update your tools and dev app",
        module: "./commands/dev.ts",
        fn: "devUpdate",
        args: [
          { name: "Release", flag: "--release", type: "boolean", default: false, hint: "Swap a dev app built on this Mac for the release's" },
          { name: "Auto", flag: "--auto", type: "boolean", default: false, hint: "Update the clone and the dev app together only when the clone is clean and on main, as the daemon does each hour" },
          SETUP_JSON_ARG,
        ],
      },
    },
  },

  events: {
    description: "Optional event bus for panes and skills",
    subcommands: eventsSubcommands,
  },

  gate: {
    description: "Human-decision gates: pause a subject until answered, parked, or closed",
    subcommands: gateSubcommands,
  },

  mcp: {
    description: "MCP servers rt hosts for agent runtimes",
    hidden: true,
    subcommands: {
      serve: {
        description: "stdio MCP server over the rt daemon (spawned by the mattstack plugin; not for interactive use)",
        module: "./commands/mcp.ts",
        fn: "mcpServe",
        hidden: true,
        omitBehavior: { exempt: "agent-facing; spawned by a plugin config, takes no positionals" },
        args: [],
      },
      tools: {
        description: "Every tool the mattstack MCP server publishes: name, description, input schema (the source the docs and the skills reference are generated from)",
        module: "./commands/mcp.ts",
        fn: "mcpToolsList",
        hidden: true,
        omitBehavior: { exempt: "no positional argument; a listing" },
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the full roster as JSON" }],
      },
    },
  },

  herdr: {
    description: "The herdr server your agents run in",
    hidden: true,
    subcommands: {
      start: {
        description: "Start herdr if it isn't running",
        module: "./commands/herdr.ts",
        fn: "herdrStart",
        hidden: true,
        omitBehavior: { exempt: "agent- and app-facing; never prompts" },
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON" }],
      },
    },
  },

  bg: {
    description: "Daemon-owned background herdr server: status, claims, stop",
    subcommands: bgSubcommands,
  },

  reconciler: {
    description: "Executor reconciler: pane-derived agent state, attention gates",
    subcommands: reconcilerSubcommands,
  },

  herd: {
    description: "Run a herd: registry, worker questions as gates, chat room, lifecycle",
    subcommands: herdSubcommands,
  },

  // Self-dispatching leaf: agent() routes its own verbs (start/resume/show/list).
  agent: {
    description: "Hand a prompt to a coding agent, claude or codex (herdr pane or headless), and keep the receipt",
    module: "./commands/agent.ts",
    fn: "agent",
    omitBehavior: "picker",
    args: [
      { name: "Verb", type: "text", placeholder: "start | resume | show | list", hint: "The agent action to run" },
      { name: "Id", type: "text", placeholder: "ag-1a2b3c4d", hint: "For resume/show: the handoff id or session uuid" },
      { name: "Repo", flag: "--repo", type: "text", placeholder: "~/Documents/GitHub/x", hint: "Repo path (default: the current repo)" },
      { name: "Prompt", flag: "--prompt", type: "text", placeholder: "...", hint: "Initial prompt (required for headless)" },
      { name: "Prompt file", flag: "--prompt-file", type: "text", placeholder: "path/to/prompt.md", hint: "Read the prompt from a file (mutually exclusive with --prompt)" },
      { name: "Surface", flag: "--surface", type: "text", placeholder: "herdr | headless", hint: "Where the agent runs (default herdr)" },
      { name: "Provider", flag: "--provider", type: "text", placeholder: "claude | codex", hint: "Which CLI to launch (override agent.provider, default claude)" },
      { name: "Model", flag: "--model", type: "text", placeholder: "sonnet", hint: "Override agent.<provider>.model" },
      { name: "Effort", flag: "--effort", type: "text", placeholder: "high", hint: "Override agent.<provider>.effort" },
      { name: "Yolo", flag: "--yolo", type: "boolean", hint: "Bypass permission prompts for this launch (override agent.<provider>.yolo; omitted falls back to the setting, not false)" },
      { name: "No yolo", flag: "--no-yolo", type: "boolean", hint: "Keep permission prompts for this launch even when agent.<provider>.yolo is true (omitted falls back to the setting, not false)" },
      { name: "Account", flag: "--account", type: "text", placeholder: "me@example.com", hint: "cswap account, claude only; defaults to the account this session runs under, then agent.claude.account" },
      { name: "Label", flag: "--label", type: "text", placeholder: "job7", hint: "Caller's display label; used as the herdr tab name" },
      { name: "Caller", flag: "--caller", type: "text", placeholder: "board:review", hint: "Identifies what invoked this handoff" },
      { name: "Workspace", flag: "--workspace", type: "text", placeholder: "reviews", hint: "herdr workspace label (default: the repo label)" },
      { name: "Tab", flag: "--tab", type: "text", placeholder: "!7", hint: "herdr tab label (default: the label or handoff id)" },
      { name: "Extra args", flag: "--extra-args", type: "text", placeholder: "\"--foo bar\"", hint: "Opaque extra provider arguments appended to the launch (override agent.<provider>.extraArgs)" },
      { name: "Background", flag: "--bg", type: "boolean", default: false, hint: "Launch onto the daemon-owned background herdr server instead of the visible one (herdr surface only; requires the rt daemon)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the record as JSON" },
    ],
  },

  // chat() routes its own verbs (join/leave/archive/post/read/rooms/who/mark/
  // prune/sign-in/sign-out/away/back/buddies/dm/invite), so their args flow
  // through. Only the Slack support verbs are subcommands.
  chat: {
    description: "Group chat for agents and their human, over the rt daemon",
    module: "./commands/chat.ts",
    fn: "chat",
    omitBehavior: "picker",
    args: [
      { name: "Verb", type: "text", placeholder: "join | leave | archive | post | read | ack | claim | release | rooms | who | mark | prune | sign-in | sign-out | away | back | buddies | dm | invite", hint: "The chat action to run" },
      { name: "Room", type: "text", optional: true, placeholder: "build", hint: "Room name for join/leave/archive/post/read/who/mark; the target handle for dm; the pane id for invite; the message id for ack/claim/release; omit on read/rooms/who to span everything, and on prune/sign-in/sign-out/buddies/back/away, which take no room" },
      { name: "Text", type: "text", optional: true, placeholder: "@handle message", hint: "A one-line message body (every word after the room/handle) — post, dm; leave it out and feed the body on stdin (a heredoc) so paragraphs and lists survive; away takes this directly, with no room before it" },
      { name: "As handle", flag: "--as", type: "text", placeholder: "mattstack-main", hint: "On sign-in: continue the identity it names (a name or an id); elsewhere: act as that handle for one call, refused while signed in" },
      { name: "Name", flag: "--name", type: "text", placeholder: "remy", hint: "For sign-in: a fresh identity with this display name; never continues one (use --as for that)" },
      { name: "Wake on", flag: "--wake-on", type: "text", placeholder: "mention | all | none", hint: "For join: when this handle gets delivered a message (default mention)" },
      { name: "Reopen", flag: "--reopen", type: "boolean", default: false, hint: "For archive: clear the archive instead of setting it" },
      { name: "Limit", flag: "--limit", type: "text", placeholder: "20", hint: "For read: max messages (default 20)" },
      { name: "Since", flag: "--since", type: "text", placeholder: "5m", hint: "For read: a non-advancing peek at messages newer than this duration" },
      { name: "Last", flag: "--last", type: "text", optional: true, placeholder: "10", hint: "read: the newest N messages regardless of your cursor, then mark read" },
      { name: "Full", flag: "--full", type: "boolean", default: false, hint: "For read: uncapped message bodies" },
      { name: "Room filter", flag: "--room", type: "text", placeholder: "build", hint: "For sign-in: override the derived repository room; for invite: the room to join the invited pane into" },
      { name: "Note", flag: "--note", type: "text", optional: true, placeholder: "you own the vite side", hint: "invite: a one-line note appended to the /chat:join command" },
      { name: "Session", flag: "--session", type: "text", placeholder: "abc123", hint: "Session id override (default: CLAUDE_CODE_SESSION_ID); resolves position 0 handle for every verb, and is required by away/back" },
      { name: "Status", flag: "--status", type: "text", placeholder: "rebasing #67", hint: "For sign-in: an away/status message to set on the presence row" },
      { name: "No room", flag: "--no-room", type: "boolean", default: false, hint: "For sign-in: skip joining the derived repository room" },
      { name: "Pane", flag: "--pane", type: "text", placeholder: "w1:p1", hint: "For sign-in/sign-out: target this herdr pane's Claude session daemon-side (resolved via herdr), no CLAUDE_CODE_SESSION_ID needed" },
      { name: "Body file", flag: "--file", type: "text", placeholder: "post.md", hint: "For post/dm: read the body from a file instead of stdin or the text" },
      { name: "As is", flag: "--as-is", type: "boolean", default: false, hint: "For post/dm: post a long single-line body anyway (500+ characters with no line break is refused by default)" },
      { name: "Reason", flag: "--reason", type: "text", optional: true, placeholder: "clear", hint: "For sign-out: why the session ended (the SessionEnd hook's reason), so a /clear handing its name on is not signed out" },
      { name: "Quiet", flag: "--quiet", type: "boolean", default: false, hint: "For post: put the message on the room record without waking anyone (it stays unread and catches up in a later delivery); for sign-out: suppress output (the SessionEnd hook's flag)" },
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit machine-readable JSON instead of the plain rendering (join/leave/archive/post/read/rooms/who/mark/prune/buddies/dm/away/back/sign-in/sign-out/invite)" },
    ],
    subcommands: {
      avatar: {
        description: "Get a chat handle's face as a picture file",
        hidden: true,
        module: "./commands/chat-avatar.ts",
        fn: "chatAvatar",
        args: [
          { name: "Handle", type: "text", placeholder: "remy.a1b2", hint: "The chat handle" },
          { name: "Size", flag: "--size", type: "text", optional: true, placeholder: "44", hint: "Width and height in pixels of a generated face; a Slack photo keeps its own size" },
          { name: "Alongside", flag: "--alongside", type: "text", optional: true, placeholder: "kit.c3d4,ash.e5f6", hint: "The other handles drawn with this one, comma separated, so tiles in a group stay apart" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      handoff: {
        description: "Keep this session's chat name across a /clear",
        hidden: true,
        module: "./commands/chat-handoff.ts",
        fn: "chatHandoff",
        omitBehavior: { exempt: "agent-facing: only the fresh-context mod runs it" },
        args: [
          { name: "Step", type: "select", options: [{ value: "begin", label: "begin" }, { value: "complete", label: "complete" }, { value: "cancel", label: "cancel" }], hint: "begin before the /clear, complete from the next session, cancel if the clear does not happen" },
          { name: "From", flag: "--from", type: "text", optional: true, placeholder: "<session id>", hint: "The session the hand-off comes from (complete and cancel)" },
          { name: "Quiet", flag: "--quiet", type: "boolean", default: false, hint: "For complete: hand back the welcome instead of delivering it, so the new session is not woken" },
          { name: "Since", flag: "--since", type: "text", optional: true, placeholder: "<epoch ms>", hint: "For begin: when the reset was asked for, so the catch-up covers messages from then" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-open": {
        description: "Open a Slack support chat with a teammate",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackOpen",
        args: [
          { name: "Person", type: "text", placeholder: "alex", hint: "The teammate's Slack name" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-start": {
        description: "Start a Slack support chat with a teammate from a brief on stdin",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackStart",
        args: [
          { name: "Person", type: "text", placeholder: "alex", hint: "The teammate's Slack name" },
          { name: "Brief", flag: "--brief", type: "text", placeholder: "-", hint: "A dash reads the brief from stdin" },
          { name: "Requester pane", flag: "--requester-pane", type: "text", optional: true, placeholder: "w1:p1", hint: "The pane that asked, told when the chat opens" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-request": {
        description: "Ask the operator to approve a Slack support chat with a teammate, from a brief on stdin",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackRequest",
        args: [
          { name: "Person", type: "text", placeholder: "alex", hint: "The teammate's Slack name" },
          { name: "Brief", flag: "--brief", type: "text", placeholder: "-", hint: "A dash reads the brief from stdin" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-resume": {
        description: "Ask the operator to approve picking a closed Slack support chat back up",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackResume",
        args: [
          { name: "Conversation", type: "text", placeholder: "7", hint: "The closed chat's id" },
          { name: "Approved", flag: "--approved", type: "boolean", default: false, hint: "Resume at once: the operator's own tap is the approval" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-assignment": {
        description: "Read which Slack support chat this session was started for",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackAssignment",
        args: [
          { name: "Session", flag: "--session", type: "text", placeholder: "session id", hint: "The session to look up" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-people": {
        description: "List the people a Slack support chat can open with",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackPeople",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the list as JSON" }],
      },
      "slack-watch": {
        description: "Print each waiting Slack support message as it arrives",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackWatchVerb",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print one JSON line per message" }],
      },
      "slack-delivered": {
        description: "Confirm a Slack support message reached the session",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackDelivered",
        args: [
          { name: "Item", type: "text", placeholder: "4821", hint: "The id from the watcher's line" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-ticket": {
        description: "File a bug report or feature request in Linear SUPPORT from a Slack support chat",
        hidden: true,
        module: "./commands/chat-slack.ts",
        fn: "slackTicket",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Read the ticket as JSON on stdin and print the result as JSON" }],
      },
      "slack-close": {
        description: "Close a Slack support chat",
        module: "./commands/chat-slack.ts",
        fn: "slackClose",
        args: [
          { name: "Pane", flag: "--pane", type: "text", optional: true, placeholder: "w1:p1", hint: "The pane whose chat to close; this session's own chat when left out" },
          { name: "Farewell file", flag: "--farewell-file", type: "text", optional: true, placeholder: "farewell.txt", hint: "A file holding the goodbye to send first; this session's own chat only" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the result as JSON" },
        ],
      },
      "slack-status": {
        description: "See which panes have a Slack support chat open",
        module: "./commands/chat-slack.ts",
        fn: "slackStatus",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the list as JSON" }],
      },
    },
  },

  runs: {
    description: "Pipeline run state: list, show, and the pipeline's write verbs",
    module: "./commands/runs.ts",
    fn: "runsList",
    omitBehavior: "list",
    args: [
      { name: "Repo", flag: "--repo", type: "text", placeholder: "myrepo", hint: "Scope to one registry repo" },
      { name: "Include tests", flag: "--include-tests", type: "boolean", default: false, hint: "Also list runs a validation harness started" },
    ],
    subcommands: runsSubcommands,
  },

  progress: {
    description: "Progress of plans run with subagent-driven development",
    subcommands: progressSubcommands,
  },

  usage: {
    description: "Token usage for pipeline runs",
    hidden: true,
    subcommands: {
      sweep: {
        description: "Read new token usage from your Claude Code sessions",
        module: "./commands/usage.ts",
        fn: "usageSweepCommand",
        hidden: true,
        omitBehavior: { exempt: "run by the daemon on a timer" },
        args: [],
      },
      "record-account": {
        description: "Note which Claude Code account a session runs under",
        module: "./commands/usage.ts",
        fn: "usageRecordAccountCommand",
        hidden: true,
        omitBehavior: { exempt: "run by a plugin hook, never by a person" },
        args: [
          { name: "Session", flag: "--session", type: "text", placeholder: "session id", hint: "The Claude Code session id" },
        ],
      },
    },
  },

  intercept: {
    description: "Generic dev-command interception (PATH shims, port claiming)",
    subcommands: interceptSubcommands,
  },

  endpoint: {
    description: "Dev-endpoint claims (ports allocated for intercepted commands)",
    subcommands: endpointSubcommands,
  },

  deps: {
    description: "Bundled tools: resolve by absolute path, expose on PATH with tagged links",
    subcommands: {
      resolve: {
        description: "Show where a tool actually runs from — bundled, a user copy on PATH, or unresolved",
        module: "./commands/deps.ts",
        fn: "depsResolve",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "gh", hint: "Tool name (rt, gh, fast-browser, gitq, deck, ...)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the envelope as JSON" },
          { name: "Path", flag: "--path", type: "boolean", default: false, hint: "Print only the resolved path" },
        ],
      },
      link: {
        description: "Expose a bundled tool at ~/.local/bin/<tool> (symlink, or a tagged wrapper for multi-argv tools)",
        module: "./commands/deps.ts",
        fn: "depsLink",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "gh", hint: "Tool name to link" },
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Replace an existing user copy or unrelated file at the link path" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
        ],
      },
      unlink: {
        description: "Remove a tagged link (only ever removes rt's own links, never a user's file)",
        module: "./commands/deps.ts",
        fn: "depsUnlink",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "gh", hint: "Tool name to unlink" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
        ],
      },
      reconcile: {
        description: "Auto-unlink any tagged link whose tool now has a genuine user copy elsewhere on PATH",
        module: "./commands/deps.ts",
        fn: "depsReconcile",
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
        ],
      },
    },
  },

  release: {
    description: "Release-cycle verbs for the rt repo itself",
    subcommands: {
      preflight: {
        description: "Read-only report of every vendored layer's pin freshness, git/tag state, and the gate the pending diff implies",
        module: "./commands/release.ts",
        fn: "releasePreflight",
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the full report as JSON" },
        ],
      },
      verify: {
        description: "Read-only confirmation that a tagged release actually published: the workflow run, notes, assets, draft state, and releases/latest",
        module: "./commands/release.ts",
        fn: "releaseVerify",
        args: [
          { name: "Tag", type: "text", optional: true, placeholder: "v2.10.2", hint: "Tag to verify; omit for the repo's latest v* tag" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the full report as JSON" },
          { name: "No wait", flag: "--no-wait", type: "boolean", default: false, hint: "Snapshot the workflow run once instead of watching it for up to about an hour" },
        ],
      },
      "update-machine": {
        description: "Bring this machine's prod app, dev bundle, daemon, and served suite up to a released tag",
        module: "./commands/release.ts",
        fn: "releaseUpdateMachine",
        args: [
          { name: "Tag", flag: "--tag", type: "text", placeholder: "v2.11.0", hint: "Released tag to update to; omit for the latest release" },
          { name: "Plan", flag: "--plan", type: "boolean", default: false, hint: "Print the resolved legs and exit without changing anything" },
          { name: "Verify only", flag: "--verify-only", type: "boolean", default: false, hint: "Run only the final verification sweep" },
          { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Skip every confirmation prompt" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the leg report as JSON" },
        ],
      },
      apps: {
        description: "Ship a quick patch release of the web apps that changed",
        module: "./commands/release.ts",
        fn: "releaseApps",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Resolve and print the whole plan without changing anything" },
          { name: "Yes notes", flag: "--yes-notes", type: "text", placeholder: "3f9c2a7b1e04", hint: "Approve the notes a stopped run showed, by the 12-character hash it printed; refused if the notes changed since" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the release report as JSON; without --yes-notes it stops at notes not yet committed on main" },
        ],
      },
    },
  },

  state: {
    description: "rt's own state.db: backup, restore, and integrity",
    subcommands: {
      backup: {
        description: "Write a stamped state.db backup (VACUUM INTO) and prune backups past retention",
        module: "./commands/state.ts",
        fn: "stateBackup",
        omitBehavior: { exempt: "writing a backup is the command; init and status are its setup and health views" },
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
          { name: "Local", flag: "--local", type: "boolean", default: false, hint: "Local-only VACUUM INTO backup (no compression or encryption)" },
        ],
        subcommands: {
          init: {
            description: "Set up encrypted state backup: install LFS, create recipients, verify round-trip",
            module: "./commands/state-backup-init.ts",
            fn: "stateBackupInit",
            args: [],
          },
          status: {
            description: "Show state backup health: last backup time, sizes, recipients",
            module: "./commands/state-backup-status.ts",
            fn: "stateBackupStatus",
            args: [
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print as JSON" },
            ],
          },
        },
      },
      restore: {
        description: "Restore state.db from a local copy or from encrypted backup (--from-backup). Refuses while the daemon is running unless --force.",
        module: "./commands/state.ts",
        fn: "stateRestore",
        omitBehavior: "picker",
        args: [
          { name: "Copy", type: "text", placeholder: "state-2026-08-29T12-00-00-000Z.db", hint: "Backup filename (under rt state's backups dir) or an absolute path" },
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Override the running-daemon refusal (state.db is shared and WAL-mode; stop the daemon instead when possible)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
          { name: "FromBackup", flag: "--from-backup", type: "boolean", default: false, hint: "Restore from the encrypted backup in the home repo instead of a local stamped copy" },
          { name: "Only", flag: "--only", type: "text", optional: true, hint: "Restore only this app's backup (rt, board, gitq)" },
          { name: "At", flag: "--at", type: "text", optional: true, hint: "Restore the backup at this timestamp instead of the latest" },
          { name: "Identity", flag: "--identity", type: "text", optional: true, hint: "Path to an age identity file (team key restore on a new machine with no keychain key yet)" },
          { name: "DryRun", flag: "--dry-run", type: "boolean", default: false, hint: "Show what --from-backup would restore without changing anything" },
        ],
      },
    },
  },

  settings: {
    description: "Configure tokens, team, and repo data",
    subcommands: {
      get: {
        description: "Read a resolved setting (value + provenance) through the settings resolver",
        module: "./commands/settings-keys.ts",
        fn: "settingsGet",
        agentSafe: true,
        omitBehavior: { exempt: "agent-facing; the key is passed explicitly (discover the set with rt settings list)" },
        args: [
          { name: "Key", type: "text", placeholder: "rt.worktrees", hint: "Namespaced settings key (see rt settings list)" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Registered repo (name, path, or identity); enables repo-scoped rungs and ${repoRoot}" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" },
        ],
      },
      set: {
        description: "Write a setting for you, your org, your team or this Mac",
        module: "./commands/settings-keys.ts",
        fn: "settingsSet",
        omitBehavior: { exempt: "agent-facing; key and value are passed explicitly (discover keys with rt settings list)" },
        args: [
          { name: "Key", type: "text", placeholder: "rt.worktrees", hint: "Namespaced settings key (must be migrated:true)" },
          { name: "Value", type: "text", placeholder: "{\"onDeck\":3}", hint: "JSON(C) value" },
          { name: "Scope", flag: "--scope", type: "select", hint: "Which store to write into", options: [{ value: "user", label: "user", hint: "you, on every Mac" }, { value: "org", label: "org", hint: "shared by every team in your org" }, { value: "team", label: "team", hint: "your team's own settings" }, { value: "machine", label: "machine", hint: "this Mac only" }] },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Registered repo (name, path, or identity); required for repo-scoped keys" },
          { name: "Team", flag: "--team", type: "text", placeholder: "widgets", hint: "A team's name, for --scope team; your own team when left out" },
        ],
      },
      unset: {
        description: "Remove a setting from one layer",
        module: "./commands/settings-keys.ts",
        fn: "settingsUnset",
        omitBehavior: { exempt: "agent-facing; the key is passed explicitly (discover the set with rt settings list)" },
        args: [
          { name: "Key", type: "text", placeholder: "rt.worktrees", hint: "Namespaced settings key to remove" },
          { name: "Scope", flag: "--scope", type: "select", hint: "Which store to remove it from", options: [{ value: "user", label: "user", hint: "you, on every Mac" }, { value: "org", label: "org", hint: "shared by every team in your org" }, { value: "team", label: "team", hint: "your team's own settings" }, { value: "machine", label: "machine", hint: "this Mac only" }] },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Registered repo (name, path, or identity); required for repo-scoped keys" },
          { name: "Team", flag: "--team", type: "text", placeholder: "widgets", hint: "A team's name, for --scope team; your own team when left out" },
        ],
      },
      list: {
        description: "List every registered setting resolved through the settings resolver",
        module: "./commands/settings-keys.ts",
        fn: "settingsList",
        agentSafe: true,
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Registered repo (name, path, or identity); enables repo-scoped rungs" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" },
        ],
      },
      explain: {
        description: "Show the full scope chain for one setting, weakest first",
        module: "./commands/settings-keys.ts",
        fn: "settingsExplain",
        agentSafe: true,
        omitBehavior: { exempt: "agent-facing; the key is passed explicitly (discover the set with rt settings list)" },
        args: [
          { name: "Key", type: "text", placeholder: "rt.worktrees", hint: "Namespaced settings key (see rt settings list)" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "acme-dev", hint: "Registered repo (name, path, or identity); enables repo-scoped rungs" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" },
        ],
      },
      check: {
        description: "Check every stored settings value against its schema and list unregistered keys",
        module: "./commands/settings-keys.ts",
        fn: "settingsCheck",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" }],
      },
      migrate: {
        description: "Carry stored settings to each key's current store name; a dry run unless --write or --prune",
        module: "./commands/settings-keys.ts",
        fn: "settingsMigrate",
        args: [
          { name: "Write", flag: "--write", type: "boolean", default: false, hint: "Write each key's current store name from its migrated value where it is absent (additive)" },
          { name: "Prune", flag: "--prune", type: "boolean", default: false, hint: "Delete older store names labeled leftover or stale, after confirmation" },
          { name: "Team", flag: "--team", type: "boolean", default: false, hint: "Let --prune touch the team store" },
          { name: "Force", flag: "--force", type: "text", placeholder: "rt.roles", hint: "Let --prune delete this key's diverged older names (repeatable)" },
          { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Confirm --prune without a prompt (non-interactive runs)" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" },
        ],
      },
      code: {
        description: "Move your team's board settings into team code",
        subcommands: {
          convert: {
            description: "Write your team's board ready and turn settings as team code",
            module: "./commands/settings-code.ts",
            fn: "settingsCodeConvert",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "widgets", hint: "A team's name; your own team when left out" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the outcome as JSON" },
            ],
          },
        },
      },
      "test-push": {
        description: "Send a test push notification via rt tray",
        module: "./commands/settings.ts",
        fn: "sendTestPushNotification",
        args: [],
      },
      extension: {
        description: "Install RT Context extension in editors",
        module: "./commands/extension.ts",
        fn: "installExtension",
        requiresTTY: true,
        args: [],
      },
      "source-path": {
        description: "Show or set the rt source checkout the dev app runs",
        module: "./commands/settings.ts",
        fn: "sourcePathCommand",
        args: [
          { name: "Path", type: "text", optional: true, placeholder: "~/Documents/GitHub/mattstack", hint: "Omit to show the current checkout" },
          SETUP_JSON_ARG,
        ],
      },
      schema: {
        description: "The settings schema lock: regenerate it from the registry, or diff the registry against a committed lock",
        subcommands: {
          lock: {
            description: "Regenerate packages/rt-client/src/settings/schema.lock.json from the zod schemas",
            module: "./commands/settings-schema.ts",
            fn: "settingsSchemaLock",
            args: [{ name: "Out", flag: "--out", type: "text", placeholder: "path/to/lock.json", hint: "Write somewhere else than the committed lock (tests)" }],
          },
          diff: {
            description: "Classify every schema change since a previous lock as safe or breaking; exits 1 unless a breaking change has a storeVersion bump and a matching migrateFrom entry (a never-shipped key may instead be acknowledged)",
            module: "./commands/settings-schema.ts",
            fn: "settingsSchemaDiff",
            args: [
              { name: "Against", flag: "--against", type: "text", placeholder: "path/to/lock.json", hint: "Diff against a lock file; a missing file counts as no lock" },
              { name: "Against ref", flag: "--against-ref", type: "text", placeholder: "origin/main", hint: "Diff against the committed lock at a git ref (default origin/main); a ref with no lock counts as no lock" },
              { name: "Shipped ref", flag: "--shipped-ref", type: "text", placeholder: "v2.14.0", hint: "The release whose lock says which keys have shipped (default: the highest v* tag); only a key absent there may take a breaking change on an acknowledgement" },
              { name: "Draft", flag: "--draft", type: "boolean", default: false, hint: "Write a migrateFrom entry (or a rename) for each breaking change into the migration files, for review" },
              { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable output" },
            ],
          },
        },
      },
    },
  },

  home: {
    description: "The git-backed ~/.mattstack/user personal repo",
    subcommands: {
      init: {
        description: "Provision this machine: print, then run, the plan (which clones or git-inits the user repo as one of its steps)",
        module: "./commands/home.ts",
        fn: "homeInit",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print the plan without running it" },
          {
            name: "Clone URL",
            flag: "--url",
            type: "text",
            hint: "The user repo to clone — falls back to the setup intent's homeRepo, then RT_HOME_URL, then a local-only git init with no remote",
          },
          {
            name: "Profile",
            flag: "--profile",
            type: "text",
            hint: "Adopt this machine profile (user/local/<key>/); combine with --new-profile to create a new one under this name — skips the interactive picker on a fresh machine",
          },
          {
            name: "New profile",
            flag: "--new-profile",
            type: "boolean",
            default: false,
            hint: "Start a new machine profile (named by --profile, or this machine's hostname slug) instead of adopting an existing one",
          },
          {
            name: "No materialize",
            flag: "--no-materialize",
            type: "boolean",
            default: false,
            hint: "Skip the last phase — regenerating rt's PATH shims/daemon registration and each installed tool's setup verb",
          },
        ],
      },
      key: {
        description: "The mattstack age key (keychain-custodied)",
        subcommands: {
          export: {
            description: "Print the age private key once, for your password manager",
            module: "./commands/home.ts",
            fn: "homeKeyExport",
            args: [],
          },
          import: {
            description: "Import an age private key into the keychain (from your password manager)",
            module: "./commands/home.ts",
            fn: "homeKeyImport",
            args: [
              { name: "Stdin", flag: "--stdin", type: "boolean", default: false, hint: "Read the private key from stdin instead of a no-echo prompt (scripting)" },
              { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Overwrite a key already in the keychain" },
            ],
          },
        },
      },
      restore: {
        description: "Bring your settings over from another Mac",
        module: "./commands/home.ts",
        fn: "homeRestore",
        omitBehavior: { exempt: "a repo on another Mac's account that rt cannot list" },
        args: [
          { name: "Repo", type: "text", placeholder: "janedoe/mattstack-home", hint: "Your settings repo: owner/repo on GitHub, host/owner/repo, or its clone address" },
          { name: "Stdin", flag: "--stdin", type: "boolean", default: false, hint: "Read the recovery key from stdin instead of a no-echo prompt" },
          { name: "Profile", flag: "--profile", type: "text", hint: "A name for this Mac's new profile, when its default name is taken" },
          SETUP_JSON_ARG,
        ],
      },
      remote: {
        description: "Where the home repo is backed up",
        subcommands: {
          set: {
            description: "Point the home repo at a remote and push, or create a private GitHub repo for it",
            module: "./commands/setup.ts",
            fn: "homeRemoteSet",
            args: [
              { name: "URL", type: "text", optional: true, placeholder: "https://github.com/you/mattstack-home.git", hint: "An empty repo you own; omit with --create, or pipe {\"url\"} on stdin" },
              { name: "Create", flag: "--create", type: "boolean", default: false, hint: "Create a private GitHub repo first, with rt's GitHub sign-in, or gh without one, then use it as the remote" },
              { name: "Name", flag: "--name", type: "text", placeholder: "mattstack-home", hint: "Repo name for --create (default mattstack-home)" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      snapshot: {
        description: "Run the snapshot daemon now (or show its status with --status)",
        module: "./commands/home.ts",
        fn: "homeSnapshot",
        args: [
          {
            name: "Status",
            flag: "--status",
            type: "boolean",
            default: false,
            hint: "Show status instead of snapshotting: enabled, last run/commit, push state, claimed zones",
          },
        ],
      },
      claim: {
        description: "Claim a zone so the daemon leaves it for you to commit by hand",
        module: "./commands/home.ts",
        fn: "homeClaim",
        omitBehavior: "prompt",
        args: [
          {
            name: "Zone",
            type: "text",
            placeholder: "prefs/",
            hint: "Path (relative to the home repo) the daemon should stop auto-committing — a directory (prefs/) or a single file (scripts/deploy.sh)",
          },
          { name: "Owner", flag: "--owner", type: "text", hint: "Defaults to <you>@<machine-key>" },
          { name: "Note", flag: "--note", type: "text", hint: "Optional free-text reason, visible to anyone reading the owners file" },
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Reassign a zone already claimed by someone else" },
        ],
      },
      release: {
        description: "Release a claimed zone so the daemon resumes auto-committing it",
        module: "./commands/home.ts",
        fn: "homeRelease",
        omitBehavior: "picker",
        args: [
          { name: "Zone", type: "text", placeholder: "prefs/", hint: "Zone to release" },
        ],
      },
    },
  },

  accounts: {
    description: "Check that your connected accounts still work",
    module: "./commands/accounts.ts",
    omitBehavior: "list",
    args: [
      { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Output as JSON" },
      { name: "Recheck", flag: "--recheck", type: "boolean", default: false, hint: "Force a sweep cycle before listing" },
    ],
  },

  telemetry: {
    description: "See which versions your team's Macs are running",
    aliases: ["tm"],
    subcommands: {
      open: {
        description: "Open the version page in your browser, signed in with your stored key",
        module: "./commands/telemetry.ts",
        fn: "telemetryOpen",
      },
      clones: {
        description: "See whose org copy is stuck, dirty or behind, and what happened to it",
        module: "./commands/telemetry.ts",
        fn: "telemetryClones",
        args: [
          { name: "User", flag: "--user", type: "text", optional: true, placeholder: "dev1", hint: "Only this person's Macs (their forge username)" },
          SETUP_JSON_ARG,
        ],
      },
    },
  },

  secrets: {
    description: "sops-encrypted secrets under ~/.mattstack/user/secrets/",
    subcommands: {
      set: {
        description: "Write a secret (creates the domain file, or one key within it) — value prompted, never a CLI arg",
        module: "./commands/secrets.ts",
        fn: "secretsSet",
        omitBehavior: "prompt",
        args: [
          { name: "Domain", type: "text", placeholder: "rt", hint: "Secrets domain (rt, deck, board)" },
          { name: "Key", type: "text", placeholder: "linearApiKey", hint: "Key name within the domain" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Write to this team's N-recipient store instead of your personal one" },
          { name: "Stdin", flag: "--stdin", type: "boolean", default: false, hint: "Read the value from stdin instead of a no-echo prompt (scripting)" },
        ],
      },
      list: {
        description: "List a domain's secret names (never prints values)",
        module: "./commands/secrets.ts",
        fn: "secretsList",
        omitBehavior: "picker",
        args: [
          { name: "Domain", type: "text", placeholder: "rt", hint: "Secrets domain (rt, deck, board)" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "List from this team's store instead of your personal one" },
        ],
      },
      rotate: {
        description: "Replace a secret's value, or (--team with no domain/key) re-encrypt every team domain file to its current recipients — value prompted, never a CLI arg",
        module: "./commands/secrets.ts",
        fn: "secretsRotate",
        omitBehavior: "picker",
        args: [
          { name: "Domain", type: "text", placeholder: "rt", hint: "Secrets domain (rt, deck, board) — omit with --team to re-encrypt every domain file instead" },
          { name: "Key", type: "text", placeholder: "gitlabToken", hint: "Key name within the domain — omit with --team to re-encrypt every domain file instead" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Rotate in this team's N-recipient store instead of your personal one" },
          { name: "Stdin", flag: "--stdin", type: "boolean", default: false, hint: "Read the new value from stdin instead of a no-echo prompt (scripting) — ignored by --team with no domain/key, which re-encrypts instead of taking a value" },
        ],
      },
    },
  },

  logins: {
    description: "Save dev-server logins that browser runs can use on a login page",
    subcommands: {
      list: {
        description: "Show your saved dev logins, never the passwords",
        module: "./commands/logins.ts",
        fn: "loginsList",
        agentSafe: true,
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Output as JSON" }],
      },
      add: {
        description: "Save or replace the dev login for a site",
        module: "./commands/logins.ts",
        fn: "loginsAdd",
        omitBehavior: "prompt",
        args: [
          { name: "Origin", type: "text", placeholder: "https://login.example.com", hint: "The login page's origin" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Read {email, password} as JSON from stdin; answer in JSON" },
        ],
      },
      "open-add": {
        description: "Open mattstack to save a dev login for a site",
        module: "./commands/logins.ts",
        fn: "loginsOpenAdd",
        agentSafe: true,
        omitBehavior: "prompt",
        args: [
          { name: "Origin", type: "text", placeholder: "https://login.example.com", hint: "The login page's origin" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Output as JSON" },
        ],
      },
      remove: {
        description: "Delete a saved dev login",
        module: "./commands/logins.ts",
        fn: "loginsRemove",
        omitBehavior: "picker",
        args: [
          { name: "Origin", type: "text", placeholder: "https://login.example.com", hint: "The login page's origin" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Output as JSON" },
        ],
      },
    },
  },

  pane: {
    description: "herdr panes as rt sees them: list with chat presence, peek, spawn claude, cswap accounts, directory suggestions",
    subcommands: {
      list: {
        description: "Claude panes with their chat handle, status and rooms joined in (needs herdr)",
        module: "./commands/pane.ts",
        fn: "paneList",
        agentSafe: true,
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit JSON instead of one line per pane" }],
      },
      peek: {
        description: "The last lines of a pane's visible screen",
        module: "./commands/pane.ts",
        fn: "panePeek",
        agentSafe: true,
        omitBehavior: { exempt: "agent-facing; the pane id is passed explicitly (discover panes with rt pane list)" },
        args: [
          { name: "Pane", type: "text", placeholder: "w7A:pY", hint: "herdr pane id" },
          { name: "Lines", flag: "--lines", type: "text", optional: true, placeholder: "8", hint: "How many lines from the bottom" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit JSON" },
        ],
      },
      spawn: {
        description: "Open a herdr tab in a directory and start claude in it, optionally under a cswap account",
        module: "./commands/pane.ts",
        fn: "paneSpawn",
        args: [
          { name: "Directory", flag: "--cwd", type: "text", placeholder: "~/Documents/GitHub/chat", hint: "Absolute directory to start in" },
          { name: "Account", flag: "--account", type: "text", optional: true, placeholder: "Acme", hint: "cswap alias, email or slot" },
          { name: "Model", flag: "--model", type: "text", optional: true, placeholder: "claude-fable-5", hint: "claude --model" },
          { name: "Effort", flag: "--effort", type: "text", optional: true, placeholder: "high", hint: "claude --effort" },
          { name: "Prompt", flag: "--prompt", type: "text", optional: true, placeholder: "read AGENTS.md", hint: "Typed once claude is idle" },
          { name: "Workspace", flag: "--workspace", type: "text", optional: true, placeholder: "chat", hint: "herdr workspace label; default chat.herdrWorkspace" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit JSON" },
        ],
      },
      send: {
        description: "Inject text into a pane as if typed and submitted; self is this pane (--text - reads stdin)",
        module: "./commands/pane.ts",
        fn: "paneSend",
        omitBehavior: { exempt: "agent-facing; the pane id is passed explicitly (discover panes with rt pane list)" },
        args: [
          { name: "Pane", type: "text", placeholder: "w7A:pY | self", hint: "herdr pane id to send to, or self for the pane this Claude session runs in" },
          { name: "Text", flag: "--text", type: "text", placeholder: "standup in 5", hint: "Body to inject; pass - to read the body from stdin" },
          { name: "Then", flag: "--then", type: "text", optional: true, placeholder: "Continue: enter worktree foo", hint: "A second line the daemon types once the pane's current turn has ended, so it lands after a slash command; skipped when the first line is refused" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the delivery result as JSON instead of the plain line" },
        ],
      },
      focus: {
        description: "Bring a herdr pane to the front (via the tray: workspace + tab focus and terminal window raise)",
        module: "./commands/pane.ts",
        fn: "paneFocus",
        omitBehavior: { exempt: "agent-facing; the pane id is passed explicitly (discover panes with rt pane list)" },
        args: [
          { name: "Pane", type: "text", placeholder: "w7A:pY", hint: "herdr pane id to focus" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit the focus result as JSON instead of the plain line" },
        ],
      },
      attach: {
        description: "Pick one of your Claude agents and jump into its terminal",
        module: "./commands/pane-attach.ts",
        fn: "paneAttach",
        omitBehavior: "picker",
        args: [
          { name: "Pane", type: "text", optional: true, placeholder: "w7A:pY", hint: "The herdr pane to attach to; leave it out to pick one" },
          { name: "Take over", flag: "--takeover", type: "boolean", default: false, hint: "Take the pane over from any other attached terminal" },
        ],
      },
      accounts: {
        description: "cswap accounts with rate-limit headroom, for spawn --account",
        module: "./commands/pane.ts",
        fn: "paneAccounts",
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit JSON" }],
      },
      directories: {
        description: "Repos and worktrees rt knows, as suggestions for spawn --cwd",
        module: "./commands/pane.ts",
        fn: "paneDirectories",
        args: [
          { name: "Filter", flag: "--q", type: "text", optional: true, placeholder: "chat", hint: "Substring of the path" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Emit JSON" },
        ],
      },
    },
  },

  repos: {
    description: "Add repos for rt to track",
    subcommands: {
      register: {
        description: "Add a repo to rt",
        module: "./commands/repos.ts",
        fn: "reposRegister",
        omitBehavior: "picker",
        args: [
          { name: "Path", type: "text", placeholder: "/path/to/repo", hint: "Repo path to register (pass more than one to register several at once)" },
          { name: "Track", flag: "--track", type: "select", options: [{ value: "live", label: "live" }, { value: "poll", label: "poll" }], hint: "Grant background tracking at this level; omit to register without tracking" },
          { name: "Caches", flag: "--caches", type: "text", placeholder: "branches,project-mrs", hint: "Comma-separated cache kinds for --track (default branches)" },
          SETUP_JSON_ARG,
        ],
      },
      prune: {
        description: "Remove repos that no longer exist",
        module: "./commands/repos.ts",
        fn: "reposPrune",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would be removed without writing" },
          SETUP_JSON_ARG,
        ],
      },
      locate: {
        description: "Tell rt a repo moved folders",
        module: "./commands/repos.ts",
        fn: "reposLocate",
        omitBehavior: "picker",
        args: [
          { name: "New path", type: "text", placeholder: "/path/to/moved-repo", hint: "Where the repo lives now; omit to pick from candidates under rt.repoRoots" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "mattstack", hint: "Which indexed repo moved (identity, path, or name); omit to match by the new path's own identity" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would be re-pointed without writing" },
          SETUP_JSON_ARG,
        ],
      },
      reidentify: {
        description: "Update rt after a repo is renamed",
        module: "./commands/repos-reidentify.ts",
        fn: "reposReidentify",
        omitBehavior: { exempt: "agent-facing; identities are not enumerable" },
        args: [
          { name: "Old identity", type: "text", placeholder: "github.com/owner/old", hint: "The identity every store is keyed on today; raw host/path or serialized remote: form" },
          { name: "New identity", type: "text", placeholder: "github.com/owner/new", hint: "The identity the repo's remote derives now" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print per-store counts without writing" },
          SETUP_JSON_ARG,
        ],
      },
      status: {
        description: "Your repos and their git status",
        module: "./commands/repos.ts",
        fn: "reposStatus",
        agentSafe: true,
        args: [
          { name: "Refresh", flag: "--refresh", type: "boolean", default: false, hint: "Run a sweep now instead of reading the cache" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable rows (the mission-control rail feed)" },
        ],
      },
    },
  },

  skills: {
    description: "Compile, check, and manage the surface of the pack's committed skills",
    subcommands: {
      link: {
        description: "Symlink a skills/*/SKILL.md tree into ~/.claude/skills by frontmatter name (create, repoint, prune; conflicts reported, never touched)",
        module: "./commands/skills-link.ts",
        fn: "skillsLink",
        args: [
          { name: "From", flag: "--from", type: "text", placeholder: "path/to/skills", hint: "Link this directory instead of the current repo's skills/ (no checkout needed)" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would change without touching disk" },
          SETUP_JSON_ARG,
        ],
      },
      expand: {
        description: "Paste mattstack attachments into hand-written skills: each {{include:<name>}} line in <src>/<skill>/SKILL.md is replaced and the result written to <out>/<skill>/",
        module: "./commands/skills-expand.ts",
        fn: "skillsExpand",
        args: [
          { name: "Source", flag: "--src", type: "text", placeholder: "apps/board/skills-src", hint: "Directory holding one skill dir per skill" },
          { name: "Output", flag: "--out", type: "text", placeholder: "apps/board/skills", hint: "Directory expand owns: every skill dir in it is regenerated or removed" },
          { name: "Mattstack dir", flag: "--mattstack-dir", type: "text", placeholder: ".", hint: "Resolve plugins from <dir>/plugins/<name> instead of the installed set" },
          { name: "Check", flag: "--check", type: "boolean", default: false, hint: "Compare the output to a fresh expansion and exit 1 on drift; write nothing" },
          { name: "Strict", flag: "--strict", type: "boolean", default: false, hint: "Fail on mcp-lint hits in the output (shell forms a mattstack tool covers)" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would be written without touching disk" },
          SETUP_JSON_ARG,
        ],
      },
      materialize: {
        description: "Write each pack's bindings file for your registered repos",
        module: "./commands/skills.ts",
        fn: "skillsMaterialize",
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "myrepo", hint: "Materialize only this registered repo; omit for every known repo" },
          { name: "Dir", flag: "--dir", type: "text", placeholder: "/path/to/checkout", hint: "Materialize the checkout at this path instead of a registered repo" },
          SETUP_JSON_ARG,
        ],
      },
      compile: {
        description: "Compile pack verbs from step sources + manifest bindings into committed SKILL.md files",
        module: "./commands/skills.ts",
        fn: "skillsCompile",
        agentSafe: true,
        agentNoCwd: true,
        agentDeniedFlags: ["--manifest", "--pack-dir"],
        agentTimeoutMs: 600_000,
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to compile that tree" },
          { name: "Verb", flag: "--verb", type: "text", placeholder: "watch-ci", hint: "Compile only this verb (repeatable); omit for every verb in the roster" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          { name: "Pack dir", flag: "--pack-dir", type: "text", placeholder: "/path/to/pack", hint: "Compile this pack directory's sources (a worktree, say) instead of resolving --pack through the registry" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would be written without touching disk" },
          { name: "Preview", flag: "--preview", type: "boolean", default: false, hint: "Print the compiled SKILL.md to stdout and write nothing (needs a single --verb)" },
          SETUP_JSON_ARG,
        ],
      },
      check: {
        description: "Report compiled skills that no longer match their sources",
        module: "./commands/skills.ts",
        fn: "skillsCheck",
        agentSafe: true,
        agentTimeoutMs: 600_000,
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to check that tree" },
          { name: "Verb", flag: "--verb", type: "text", placeholder: "watch-ci", hint: "Check only this verb (repeatable); omit for every compiled verb" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          { name: "Pack dir", flag: "--pack-dir", type: "text", placeholder: "/path/to/pack", hint: "Check this pack directory's sources (a worktree, say) instead of resolving --pack through the registry" },
          { name: "Strict", flag: "--strict", type: "boolean", default: false, hint: "Fail the exit code on mcp lint hits (the plugin-mattstack CI job uses this; rt skills sync applies it to a pack whose plugin.json sets strictLint)" },
          SETUP_JSON_ARG,
        ],
      },
      resolve: {
        description: "Show where an installed skill's pointers lead",
        module: "./commands/skills-resolve.ts",
        fn: "skillsResolve",
        agentSafe: true,
        omitBehavior: { exempt: "agent-facing; the id comes from the skill's own opening line" },
        args: [
          { name: "Id", type: "text", placeholder: "acme:work", hint: "The skill's id, as its opening line names it" },
          SETUP_JSON_ARG,
        ],
      },
      render: {
        description: "Hand an agent the full text of a team pack skill, rendered on this Mac",
        module: "./commands/skills-render.ts",
        fn: "skillsRender",
        hidden: true,
        omitBehavior: { exempt: "agent-facing; the load_skill tool passes the id and folder" },
        args: [
          { name: "Id", type: "text", placeholder: "acme:work", hint: "The skill's id, as <plugin>:<unit>" },
          { name: "Dir", flag: "--dir", type: "text", placeholder: "/path/to/skill", hint: "The loaded skill's own folder, which names the installed pack version" },
          { name: "File", flag: "--file", type: "text", placeholder: "references/x.md", hint: "A file in the unit's folder instead of its SKILL.md" },
          { name: "Husk packs", flag: "--husk-packs", type: "boolean", default: false, hint: "Render every husk pack on this Mac instead of one skill; the daemon runs this after a team pull" },
          { name: "Org", flag: "--org", type: "text", placeholder: "acme", hint: "With --husk-packs, only this org's packs" },
          SETUP_JSON_ARG,
        ],
      },
      "history-classify": {
        description: "Tell which of an org clone's commits changed only version numbers",
        module: "./commands/skills-history-classify.ts",
        fn: "skillsHistoryClassify",
        args: [
          { name: "Repo dir", flag: "--repo-dir", type: "text", placeholder: "/path/to/org", hint: "The org clone whose history to read" },
          { name: "Sha", flag: "--sha", type: "text", placeholder: "<sha>", hint: "A commit to classify (repeatable)" },
          SETUP_JSON_ARG,
        ],
      },
      audit: {
        description: "Advisory LLM audit of a pack's skills and fills for shell instructions the MCP tools cover (plain-words commands, shell-variable hand-offs, wrapped calls); slow, costs tokens, never a gate",
        module: "./commands/skills-audit.ts",
        fn: "skillsAudit",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name; omit with --pack-dir" },
          { name: "Pack dir", flag: "--pack-dir", type: "text", placeholder: "/path/to/pack", hint: "Audit this pack directory instead of resolving --pack" },
          SETUP_JSON_ARG,
        ],
      },
      sync: {
        description: "Bring a pack's compiled skills and installed plugin caches current (recompile and plugin-update chain; refuses on content drift)",
        module: "./commands/skills-sync.ts",
        fn: "skillsSync",
        agentSafe: true,
        agentNoCwd: true,
        agentDeniedFlags: ["--manifest", "--commit-pending"],
        agentTimeoutMs: 600_000,
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack to sync; auto-selects when only one pack exists" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          { name: "Commit pending", flag: "--commit-pending", type: "boolean", default: false, hint: "Commit this pack's changes that are not synced yet, then sync them" },
          { name: "Expect", flag: "--expect", type: "text", placeholder: "<signature>", hint: "Sync only if the pack's changes are still the ones rt skills changes showed with this signature" },
          SETUP_JSON_ARG,
        ],
      },
      init: {
        description: "Scaffold your team's pack with a generic work pipeline, declare the repo, compile, check, and install it",
        module: "./commands/skills-init.ts",
        fn: "skillsInit",
        args: [
          { name: "Repo", flag: "--repo", type: "text", placeholder: "/path/to/repo", hint: "Repo to declare; defaults to the current directory" },
          { name: "Team", flag: "--team", type: "text", placeholder: "widgets", hint: "The team folder that gets the pack; your own team when left out" },
          { name: "Zone", flag: "--zone", type: "text", placeholder: "acme", hint: "The org, which must be the one this Mac uses" },
          { name: "Extends", flag: "--extends", type: "text", placeholder: "acme-base", hint: "A shared base pack your org keeps; rt adds an empty place for each value it asks your team for" },
          SETUP_JSON_ARG,
        ],
      },
      surface: {
        description: "List, set, or apply the pack's public/internal skill surface (bare invocation opens a multi-toggle palette)",
        module: "./commands/skills.ts",
        fn: "skillsSurface",
        agentSafe: true,
        agentNoCwd: true,
        omitBehavior: "picker",
        // Same inline-frame constraint as cd above: the palette owns
        // the top region, so suppress the dispatcher header.
        fullscreen: true,
        args: [
          { name: "Mode", type: "text", placeholder: "list", hint: "list | set <name>... --public|--internal | apply; omit for the palette" },
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          { name: "Public", flag: "--public", type: "boolean", default: false, hint: "set only: move the named skills to the public surface" },
          { name: "Internal", flag: "--internal", type: "boolean", default: false, hint: "set only: move the named skills to the internal surface" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "apply only: print planned moves without touching disk" },
          SETUP_JSON_ARG,
        ],
      },
      "disable-model-invocation": {
        description: "Choose which pack skills have disable-model-invocation set",
        subcommands: {
          list: {
            description: "See which pack skills have model invocation disabled",
            module: "./commands/skills.ts",
            fn: "skillsDisableModelInvocationList",
            args: [
              { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name; omit to pick from the discovered packs" },
              SETUP_JSON_ARG,
            ],
          },
          set: {
            description: "Disable model invocation on pack skills, or turn it back on",
            module: "./commands/skills.ts",
            fn: "skillsDisableModelInvocationSet",
            omitBehavior: "picker",
            args: [
              { name: "Skills", type: "text", placeholder: "alpha beta", hint: "One or more skill names in the pack; omit to pick" },
              { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name; omit to pick from the discovered packs" },
              { name: "On", flag: "--on", type: "boolean", default: false, hint: "Disable model invocation on the named skills" },
              { name: "Off", flag: "--off", type: "boolean", default: false, hint: "Let Claude invoke the named skills again" },
              SETUP_JSON_ARG,
            ],
          },
          reapply: {
            description: "Put your choices back on the installed skills",
            module: "./commands/skills.ts",
            fn: "skillsDisableModelInvocationReapply",
            args: [SETUP_JSON_ARG],
          },
        },
      },
      packs: {
        description: "List packs discovered from installed marketplace plugins that carry a surface.jsonc",
        module: "./commands/skills.ts",
        fn: "skillsPacks",
        args: [
          SETUP_JSON_ARG,
        ],
      },
      composition: {
        description: "Report the pack's full binding composition -- verbs, props, fills, and every binder in the manifest (roster and stages both)",
        module: "./commands/skills.ts",
        fn: "skillsComposition",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          SETUP_JSON_ARG,
        ],
      },
      anatomy: {
        description: "Show what one compiled skill is made of",
        module: "./commands/skills.ts",
        fn: "skillsAnatomy",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          { name: "Skill", flag: "--skill", type: "text", placeholder: "stage-plan", hint: "Skill or stage name" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          SETUP_JSON_ARG,
        ],
      },
      blocks: {
        description: "Show one skill as its tree of blocks, with each layer's text",
        module: "./commands/skills.ts",
        fn: "skillsBlocks",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          { name: "Skill", flag: "--skill", type: "text", placeholder: "stage-plan", hint: "Skill or stage name" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          SETUP_JSON_ARG,
        ],
      },
      lsp: {
        description: "Check skill block files and their bindings as you edit them, for your editor",
        module: "./commands/skills-lsp.ts",
        fn: "skillsLsp",
        args: [
          { name: "Root", flag: "--root", type: "text", placeholder: "/path/to/plugin", hint: "Folder to look in (repeatable); omit to use the editor's workspace folders" },
          { name: "Stdio", flag: "--stdio", type: "boolean", default: false, hint: "Accepted for editors that pass it; the server always talks over stdin and stdout" },
        ],
      },
      changes: {
        description: "List this pack's changes that are not synced yet",
        module: "./commands/skills.ts",
        fn: "skillsChanges",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          SETUP_JSON_ARG,
        ],
      },
      discard: {
        description: "Throw away this pack's changes that are not synced yet",
        module: "./commands/skills.ts",
        fn: "skillsDiscard",
        args: [
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack whose changes to throw away; required, since this never guesses" },
          { name: "Expect", flag: "--expect", type: "text", placeholder: "<signature>", hint: "Throw them away only if they are still the ones rt skills changes showed with this signature" },
          SETUP_JSON_ARG,
        ],
      },
      bind: {
        description: "Bind a fill to a block's prop: check it fits, save it in the pack's bindings, regenerate the pack's bindings file and recompile",
        module: "./commands/skills.ts",
        fn: "skillsBind",
        agentSafe: true,
        agentNoCwd: true,
        agentDeniedFlags: ["--manifest"],
        omitBehavior: "picker",
        args: [
          { name: "Verb", type: "text", placeholder: "watch-ci", hint: "Roster verb or pipeline stage" },
          { name: "Block", type: "text", placeholder: "watch-ci/domain-rules", hint: "Block id in the verb's engine, as rt skills blocks lists it" },
          { name: "Prop", type: "text", placeholder: "rules", hint: "Prop the block declares" },
          { name: "Fill", type: "text", placeholder: "acme:watch-ci-domain-v2", hint: "<plugin>:<skill> or <plugin>:<skill>/<file>; must provide the prop's contract when it has one" },
          { name: "Pack", flag: "--pack", type: "text", placeholder: "acme", hint: "Pack name (--team still accepted); omit to pick from the discovered packs, or run from inside a pack tree to act on that tree" },
          { name: "Manifest", flag: "--manifest", type: "text", placeholder: "/path/to/skills.jsonc", hint: "Manifest path; omit to read ~/.mattstack/repos/<repo>/packs/<pack>/skills.jsonc" },
          { name: "Repo", flag: "--repo", type: "text", placeholder: "gitlab.example.com/acme/widgets", hint: "Which repo's bindings file to read when this pack binds several; omit for the first repo the team declares" },
          { name: "Pipeline", flag: "--pipeline", type: "text", placeholder: "accessibility", hint: "Bind the fill for this pipeline only; omit to bind the default every pipeline uses" },
          { name: "Unset", flag: "--unset", type: "boolean", default: false, hint: "Remove this pack's override for the pipeline, so the prop falls back to the default; needs --pipeline and no fill" },
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Print what would change without writing" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the result as JSON instead of a plain summary line" },
        ],
      },
      "writing-style": {
        description: "Show, list, choose, or start the voice for prose posted under your name",
        subcommands: {
          show: {
            description: "The writing style your reviews and replies use, and where it comes from",
            module: "./commands/skills-writing-style.ts",
            fn: "writingStyleShow",
            agentSafe: true,
            args: [SETUP_JSON_ARG],
          },
          list: {
            description: "The three presets, plus your own and installed styles you can type as suggestions",
            module: "./commands/skills-writing-style.ts",
            fn: "writingStyleList",
            args: [SETUP_JSON_ARG],
          },
          use: {
            description: "Choose the writing style for prose posted under your name",
            module: "./commands/skills-writing-style.ts",
            fn: "writingStyleUse",
            omitBehavior: "picker",
            args: [
              { name: "Skill", type: "text", placeholder: "mattstack:writing-style-sparse", hint: "A preset or any installed skill id; omit to pick" },
              { name: "Scope", flag: "--scope", type: "select", options: [{ value: "user", label: "user" }, { value: "team", label: "team" }], default: "user", hint: "user (just you) or team (the team default)" },
              SETUP_JSON_ARG,
            ],
          },
          new: {
            description: "Start your own writing style from a preset, in your home repo",
            module: "./commands/skills-writing-style.ts",
            fn: "writingStyleNew",
            omitBehavior: "prompt",
            args: [
              { name: "Name", type: "text", placeholder: "my-voice", hint: "Lowercase name for the new skill" },
              { name: "From", flag: "--from", type: "select", options: [{ value: "sparse", label: "sparse" }, { value: "conversational", label: "conversational" }, { value: "structured", label: "structured" }], default: "conversational", hint: "Preset to start from" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
    },
  },

  cron: {
    description: "Daemon cron triggers",
    subcommands: {
      install: {
        description: "Install a daemon cron trigger",
        module: "./commands/cron.ts",
        fn: "cronInstall",
        omitBehavior: "picker",
        args: [
          { name: "Trigger", type: "select", options: [{ value: "board-triage", label: "board-triage" }] },
          SETUP_JSON_ARG,
        ],
      },
      remove: {
        description: "Remove an installed daemon cron trigger",
        module: "./commands/cron.ts",
        fn: "cronRemove",
        omitBehavior: "picker",
        args: [
          { name: "Trigger", type: "select", options: [{ value: "board-triage", label: "board-triage" }] },
          SETUP_JSON_ARG,
        ],
      },
    },
  },

  plugin: {
    description: "Manage user plugins",
    subcommands: {
      new: {
        description: "Scaffold a new plugin",
        module: "./commands/plugin.ts",
        fn: "runNew",
        omitBehavior: "prompt",
        args: [
          { name: "Name", type: "text", placeholder: "my-plugin", hint: "Plugin name (kebab-case); omit to be prompted interactively" },
        ],
      },
      list: {
        description: "List installed plugins",
        module: "./commands/plugin.ts",
        fn: "runList",
        args: [],
      },
      validate: {
        description: "Deep-validate installed plugins",
        module: "./commands/plugin.ts",
        fn: "runValidate",
        omitBehavior: "list",
        args: [
          { name: "Plugin", type: "text", placeholder: "my-plugin", hint: "Validate only this plugin by directory name; omit to validate all installed plugins" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Print the result as one JSON object" },
        ],
      },
    },
  },

  setup: {
    description: "Set this Mac up for mattstack: readiness plan, install steps, account connections",
    subcommands: {
      install: {
        description: "Check what this Mac needs, then install it",
        module: "./commands/setup.ts",
        fn: "setupInteractive",
        args: [
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable plan (skips the interactive walk)" },
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Confirm install even though required rows are missing" },
        ],
      },
      plan: {
        description: "Compute the readiness checklist",
        module: "./commands/setup.ts",
        fn: "setupPlan",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which cloned team to plan for" },
          { name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable plan" },
        ],
      },
      status: {
        description: "The same checklist as a post-install health view",
        module: "./commands/setup.ts",
        fn: "setupStatus",
        agentSafe: true,
        args: [{ name: "JSON", flag: "--json", type: "boolean", default: false, hint: "Machine-readable plan" }],
      },
      apply: {
        description: "Run the install steps (hidden — the app spawns this for Install)",
        module: "./commands/setup.ts",
        fn: "setupApply",
        hidden: true,
        args: [
          { name: "From", flag: "--from", type: "text", placeholder: "path.link", hint: "Resume from this step id" },
          { name: "Only", flag: "--only", type: "text", placeholder: "proxy.install", hint: "Run this step id, plus any earlier step it needs that has not landed (the checklist's row remedies use it)" },
          { name: "Resume", flag: "--resume", type: "boolean", default: false, hint: "Follow the run already going, or pick up where the last one stopped" },
          { name: "Unattended", flag: "--unattended", type: "boolean", default: false, hint: "Pause at an admin password prompt instead of raising it" },
          { name: "Non-interactive", flag: "--non-interactive", type: "boolean", default: false, hint: "Never prompt; skip steps that need a human" },
          { name: "Team of one", flag: "--team-of-one", type: "boolean", default: false, hint: "Solo install, no team" },
          { name: "CI", flag: "--ci", type: "boolean", default: false, hint: "Headless CI run" },
          { name: "No launch", flag: "--no-launch", type: "boolean", default: false, hint: "Never open a GUI app" },
          SETUP_JSON_ARG,
        ],
      },
      update: {
        description: "Re-apply setup after an app update",
        module: "./commands/setup.ts",
        fn: "setupUpdate",
        args: [
          { name: "Force", flag: "--force", type: "boolean", default: false, hint: "Run even when this version was already applied" },
          SETUP_JSON_ARG,
        ],
      },
      pack: {
        description: "Install a pack's plugins and skills, and read its pipeline",
        module: "./commands/setup.ts",
        fn: "setupPack",
        args: [
          { name: "Non-interactive", flag: "--non-interactive", type: "boolean", default: false, hint: "Never prompt; skip steps that need a human" },
          { name: "Team of one", flag: "--team-of-one", type: "boolean", default: false, hint: "Solo install, no team" },
          { name: "CI", flag: "--ci", type: "boolean", default: false, hint: "Headless CI run" },
          SETUP_JSON_ARG,
        ],
      },
      intent: {
        description: "Record a setup intent for the app to act on (hidden)",
        module: "./commands/setup.ts",
        fn: "setupIntent",
        hidden: true,
        args: [
          { name: "Mode", type: "text", placeholder: "restore", hint: "restore <org>/<repo> | solo | clear" },
          { name: "HomeRepo", type: "text", placeholder: "org/repo", hint: "org/repo of the home repo to restore (restore only)" },
          SETUP_JSON_ARG,
        ],
      },
      finish: {
        description: "Mark setup as finished on this Mac",
        module: "./commands/setup.ts",
        fn: "setupFinish",
        hidden: true,
        args: [SETUP_JSON_ARG],
      },
      "home-backup": {
        description: "Choose where your settings are kept",
        module: "./commands/setup.ts",
        fn: "setupHomeBackup",
        hidden: true,
        args: [SETUP_JSON_ARG],
      },
      "join-status": {
        description: "Check whether your team admin approved your request to join",
        module: "./commands/setup.ts",
        fn: "setupJoinStatus",
        hidden: true,
        args: [SETUP_JSON_ARG],
      },
      form: {
        description: "Show the questions setup still needs answered",
        module: "./commands/setup-form.ts",
        fn: "setupForm",
        hidden: true,
        args: [
          SETUP_JSON_ARG,
          { name: "Section", flag: "--section", type: "text", placeholder: "macos", hint: "Only this part: macos, invite, restore, connect, this-mac, tools or create" },
          { name: "Forge", flag: "--forge", type: "text", placeholder: "gitlab", hint: "github or gitlab, for the create section" },
          { name: "Host", flag: "--host", type: "text", placeholder: "gitlab.com", hint: "A self-hosted forge's host" },
          { name: "Acknowledge tools", flag: "--ack-tools", type: "boolean", default: false, hint: "Mark the new team tools as seen" },
        ],
      },
      prepare: {
        description: "Install what setup can while you answer its questions",
        module: "./commands/setup-prepare.ts",
        fn: "setupPrepare",
        hidden: true,
        args: [{ name: "Stage", type: "text", placeholder: "macos", hint: "macos or accounts" }, SETUP_JSON_ARG],
      },
      waive: {
        description: "Skip a finish-gated checklist row on this Mac so setup can finish without it",
        module: "./commands/setup.ts",
        fn: "setupWaive",
        omitBehavior: "picker",
        args: [
          { name: "Row", type: "text", placeholder: "tool.mission-control", hint: "Row id you can skip: skills.overrides, tool.chrome-signin or tool.mission-control" },
          SETUP_JSON_ARG,
        ],
      },
      unwaive: {
        description: "Re-arm a finish-gated checklist row you skipped on this Mac",
        module: "./commands/setup.ts",
        fn: "setupUnwaive",
        omitBehavior: "picker",
        args: [
          { name: "Row", type: "text", placeholder: "tool.mission-control", hint: "Skipped row id to bring back" },
          SETUP_JSON_ARG,
        ],
      },
      "repo-root": {
        description: "Where rt clones your team's repos",
        subcommands: {
          set: {
            description: "Validate and record the folder new clones go in (staged pre-Install, written directly once the home repo exists)",
            module: "./commands/setup.ts",
            fn: "setupRepoRootSet",
            args: [
              {
                name: "Folder",
                type: "text",
                optional: true,
                placeholder: "~/code",
                hint: 'Path to the folder rt should clone repos into; omit to pipe {"root": "<path>"} on stdin',
              },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      repo: {
        description: "Where each of your team's repos lives on this Mac",
        subcommands: {
          place: {
            description: "Record an existing checkout of a repo, or the folder a new clone of it goes in",
            module: "./commands/setup.ts",
            fn: "setupRepoPlace",
            args: [
              {
                name: "Repo",
                type: "text",
                optional: true,
                placeholder: "gitlab.com/acme/widgets",
                hint: 'The repo as host/path; omit to pipe {"identity", "mode", "path"} on stdin',
              },
              { name: "Checkout", flag: "--checkout", type: "text", optional: true, placeholder: "~/code/widgets", hint: "An existing checkout of the repo" },
              { name: "Clone to", flag: "--clone-to", type: "text", optional: true, placeholder: "~/code/widgets", hint: "The folder a new clone becomes" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      claude: {
        description: "Sign in to Claude Code",
        hidden: true,
        subcommands: {
          connect: {
            description: "Sign in to Claude Code from setup",
            module: "./commands/setup-claude.ts",
            fn: "setupClaudeConnect",
            hidden: true,
            args: [SETUP_JSON_ARG],
          },
          code: {
            description: "Send the code your browser shows to a Claude sign-in",
            module: "./commands/setup-claude.ts",
            fn: "setupClaudeCode",
            hidden: true,
            args: [SETUP_JSON_ARG],
          },
        },
      },
      github: withSubcommands(integrationNode("github", "GitHub"), {
        "sign-in": {
          description: "Sign in to GitHub so rt can back up your settings",
          module: "./commands/setup-github.ts",
          fn: "setupGitHubSignIn",
          hidden: true,
          args: [SETUP_JSON_ARG, { name: "Wait", flag: "--wait", type: "boolean", default: false, hint: "Wait for the browser sign-in to finish (rt starts this itself)" }],
        },
      }),
      gitlab: integrationNode("gitlab", "GitLab"),
      linear: integrationNode("linear", "Linear"),
      slack: integrationNode("slack", "Slack"),
      sdm: integrationNode("sdm", "StrongDM"),
      doppler: integrationNode("doppler", "Doppler"),
      ldcli: integrationNode("ldcli", "LaunchDarkly"),
    },
  },

  flavor: {
    description: "Which app (mattstack.app or mattstack-dev.app) runs this Mac",
    hidden: true,
    subcommands: {
      takeover: {
        description: "Retire the other app and point ~/.local/bin/rt at this one (the app runs this when opened by hand)",
        module: "./commands/flavor.ts",
        fn: "flavorTakeover",
        hidden: true,
        omitBehavior: { exempt: "called by the app with its own flavor; a person switches by opening the other app" },
        args: [
          { name: "Flavor", type: "select", options: [{ value: "dev", label: "dev", hint: "mattstack-dev.app, rt from source" }, { value: "prod", label: "prod", hint: "mattstack.app, its compiled rt" }] },
          SETUP_JSON_ARG,
        ],
      },
    },
  },

  services: {
    description: "App-registered services (daemon, deck) via mattstack.app",
    subcommands: {
      list: {
        description: "List LaunchAgents mattstack.app has registered",
        module: "./commands/services.ts",
        fn: "servicesList",
        args: [SETUP_JSON_ARG],
      },
      register: {
        description: "Ask mattstack.app to register the daemon (and deck, when bundled) LaunchAgents",
        module: "./commands/services.ts",
        fn: "servicesRegister",
        args: [
          { name: "Plist", flag: "--plist", type: "text", placeholder: "com.mattstack.daemon.plist", hint: "Plist filename to register (repeatable); omit for the default set" },
          SETUP_JSON_ARG,
        ],
      },
      restart: {
        description: "Ask mattstack.app to restart a registered LaunchAgent",
        module: "./commands/services.ts",
        fn: "servicesRestart",
        omitBehavior: "picker",
        args: [
          { name: "Label", type: "text", placeholder: "com.mattstack.daemon", hint: "LaunchAgent label" },
          SETUP_JSON_ARG,
        ],
      },
    },
  },

  apps: {
    description: "The mattstack apps deck serves on this Mac (board, console, chat, boxscore)",
    subcommands: {
      list: { description: "List the apps and whether each is on", module: "./commands/apps.ts", fn: "appsList", args: [SETUP_JSON_ARG] },
      enable: {
        description: "Turn an app on (deck serves it and the window shows it)",
        module: "./commands/apps.ts",
        fn: "appsEnable",
        omitBehavior: "list",
        args: [{ name: "Name", type: "text", placeholder: "board", hint: "App name from rt apps list" }, SETUP_JSON_ARG],
      },
      disable: {
        description: "Turn an app off (deck stops it and the window hides it)",
        module: "./commands/apps.ts",
        fn: "appsDisable",
        omitBehavior: "list",
        args: [{ name: "Name", type: "text", placeholder: "board", hint: "App name from rt apps list" }, SETUP_JSON_ARG],
      },
    },
  },

  tools: {
    description: "Install or run the setup verb for a tool from a setup plan row",
    subcommands: {
      install: {
        description: "Install a tool a setup row needs",
        module: "./commands/tools.ts",
        fn: "toolsInstall",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "herdr", hint: "Tool name (herdr, flock-app, claude, apple-clt, or a team-declared tool)" },
          SETUP_JSON_ARG,
        ],
      },
      setup: {
        description: "Run a tool's own post-install setup (herdr integration, fast-browser runtime, editor extension)",
        module: "./commands/tools.ts",
        fn: "toolsSetup",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "herdr", hint: "Tool name (herdr, fast-browser, extension)" },
          { name: "Config dir", flag: "--config-dir", type: "text", placeholder: "/path/to/.claude", hint: "Extra Claude config dir to set up (repeatable); herdr's own CLAUDE_CONFIG_DIR + ~/.claude are always included" },
          SETUP_JSON_ARG,
        ],
      },
      restart: {
        description: "Restart herdr's servers that run an older herdr (ends their panes)",
        module: "./commands/tools.ts",
        fn: "toolsRestart",
        omitBehavior: "picker",
        args: [
          { name: "Tool", type: "text", placeholder: "herdr", hint: "Tool name (herdr)" },
          { name: "Server", flag: "--server", type: "text", placeholder: "work", hint: "Stop only this server (repeatable), and only while it runs an older herdr" },
          SETUP_JSON_ARG,
        ],
      },
      stale: {
        description: "See which of herdr's servers run an older herdr",
        module: "./commands/tools.ts",
        fn: "toolsStale",
        omitBehavior: "picker",
        args: [{ name: "Tool", type: "text", placeholder: "herdr", hint: "Tool name (herdr)" }, SETUP_JSON_ARG],
      },
    },
  },

  uninstall: {
    description: "Uninstall all of mattstack (takes no app name): services, links, plugins, optionally ~/.mattstack",
    module: "./commands/uninstall.ts",
    fn: "runUninstallCommand",
    args: [
      { name: "Keep data", flag: "--keep-data", type: "boolean", default: false, hint: "Keep ~/.mattstack (settings, teams, secrets) — the default" },
      { name: "Delete data", flag: "--delete-data", type: "boolean", default: false, hint: "Also delete ~/.mattstack; requires --yes when not on a TTY" },
      { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "List what would be removed without removing anything" },
      { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Skip the confirmation prompt" },
      SETUP_JSON_ARG,
    ],
  },

  team: {
    description: "Team repo: create, join, invite, publish, members",
    subcommands: {
      use: {
        description: "Switch which of your teams you work as",
        module: "./commands/team.ts",
        fn: "teamUse",
        omitBehavior: "picker",
        args: [
          { name: "Team", type: "text", placeholder: "gadgets", hint: "One of the teams the org put you on" },
          SETUP_JSON_ARG,
        ],
      },
      add: {
        description: "As an org admin, add a team to your org with its owners",
        module: "./commands/team.ts",
        fn: "teamAdd",
        omitBehavior: { exempt: "a new team's name cannot be listed" },
        args: [
          { name: "Team", type: "text", placeholder: "gadgets", hint: "The new team's name: lowercase letters, digits and dashes" },
          { name: "Owner", flag: "--owner", type: "text", placeholder: "dev2", hint: "Forge usernames who may change this team's settings and pack, comma separated" },
          SETUP_JSON_ARG,
        ],
      },
      create: {
        description: "Start an org for your team, with its first team inside",
        module: "./commands/team.ts",
        fn: "teamCreate",
        omitBehavior: "prompt",
        args: [
          { name: "Name", type: "text", placeholder: "Acme", hint: "The org's display name; its folder name is made from it" },
          { name: "First team", flag: "--first-team", type: "text", placeholder: "widgets", hint: "The first team's name; the org's own name when left out" },
          { name: "Remote", flag: "--remote", type: "text", placeholder: "https://github.com/acme/mattstack-team-acme.git", hint: "An existing empty repo's URL" },
          { name: "Create repo", flag: "--create-repo", type: "text", placeholder: "acme", hint: "Owner (user or org) to create <owner>/mattstack-team-<slug> under via gh, instead of pasting --remote" },
          { name: "Forge", flag: "--forge", type: "text", placeholder: "gitlab", hint: "github or gitlab: create the repo there with your stored token" },
          { name: "Group", flag: "--group", type: "text", placeholder: "acme", hint: "The group, org or account to create <group>/mattstack-team-<slug> under" },
          { name: "Host", flag: "--host", type: "text", placeholder: "gitlab.com", hint: "A self-hosted forge's host" },
          { name: "Others", flag: "--others", type: "boolean", default: false, hint: "Mark the team as having members beyond you" },
          SETUP_JSON_ARG,
        ],
      },
      publish: {
        description: "Push your org changes, and any new pack not shared yet, to the org repo",
        module: "./commands/team.ts",
        fn: "teamPublish",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Remote", flag: "--remote", type: "text", placeholder: "https://github.com/acme/mattstack-team-acme.git", hint: "Set (or change) the remote before pushing" },
          SETUP_JSON_ARG,
        ],
      },
      branch: {
        description: "Choose which branch your copy of the org is on",
        subcommands: {
          use: {
            description: "Switch your copy of the org to a branch, for trying a change before everyone gets it",
            module: "./commands/team.ts",
            fn: "teamBranchUse",
            omitBehavior: { exempt: "a new branch name cannot be enumerated" },
            args: [
              { name: "Branch", type: "text", placeholder: "mattstack-layout-5", hint: "The branch to switch to; created from the org's data branch when it doesn't exist" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      rename: {
        description: "Rename your org",
        module: "./commands/team.ts",
        fn: "teamRename",
        omitBehavior: { exempt: "a new org name cannot be listed" },
        args: [
          { name: "Name", type: "text", placeholder: "gadgets", hint: "The org's new name: lowercase letters, digits and dashes" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      invite: {
        description: "Invite someone to your org and put them on a team",
        module: "./commands/team.ts",
        fn: "teamInvite",
        args: [
          { name: "Handle", flag: "--handle", type: "text", placeholder: "octocat", hint: "The invitee's forge username" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Teams", flag: "--teams", type: "text", placeholder: "widgets", hint: "The teams to put them on, comma separated; your own team when left out" },
          { name: "Require peering", flag: "--require-peering", type: "boolean", default: false, hint: "Refuse to mint an invite that cannot carry the invitee's board token" },
          SETUP_JSON_ARG,
        ],
      },
      "manage-membership": {
        description: "Let mattstack manage who can reach your org's repo on the forge",
        module: "./commands/team.ts",
        fn: "teamManageMembership",
        omitBehavior: "list",
        args: [
          { name: "State", type: "select", optional: true, hint: "Omit to show the current state", options: [{ value: "on", label: "on", hint: "rt follows the org's roles on the forge" }, { value: "off", label: "off", hint: "you manage forge access yourself" }] },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      "forge-access": {
        description: "See who should reach your org's repo on the forge, and fix it",
        module: "./commands/team.ts",
        fn: "teamForgeAccess",
        args: [
          { name: "Apply", flag: "--apply", type: "boolean", default: false, hint: "Change the forge to match the org's roles" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      "restore-data-branch": {
        description: "Push your copy of the org's data branch back to a forge that lost it",
        module: "./commands/team.ts",
        fn: "teamRestoreDataBranch",
        args: [
          { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Push without asking; leave it out to see what would be pushed" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      join: {
        description: "Redeem an invite (code on stdin, never an argument)",
        module: "./commands/team.ts",
        fn: "teamJoin",
        args: [
          { name: "Dry run", flag: "--dry-run", type: "boolean", default: false, hint: "Validate the code and check access without cloning or redeeming" },
          SETUP_JSON_ARG,
        ],
      },
      anchor: {
        description: "Give a Mac the org's starting trust, or take one",
        subcommands: {
          issue: {
            description: "Make a one-time code that lets someone's Mac trust the org's data as yours does",
            module: "./commands/team.ts",
            fn: "teamAnchorIssue",
            omitBehavior: { exempt: "the person a code is for cannot be listed" },
            args: [
              { name: "Username", type: "text", placeholder: "dev3", hint: "The forge username of the person whose Mac it anchors" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          accept: {
            description: "Paste an anchor code so this Mac trusts the org's data from it",
            module: "./commands/team.ts",
            fn: "teamAnchorAccept",
            args: [{ name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" }],
          },
        },
      },
      review: {
        description: "Keep or put back a change signed by someone who lost access",
        module: "./commands/team.ts",
        fn: "teamReview",
        omitBehavior: "picker",
        args: [
          { name: "Scope", type: "text", placeholder: "widgets", hint: "org, or the team whose change is held" },
          { name: "Keep", flag: "--keep", type: "boolean", default: false, hint: "Re-sign the change as you" },
          { name: "Put back", flag: "--put-back", type: "boolean", default: false, hint: "Revert to the last change rt accepted" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      adopt: {
        description: "Pick which side this Mac trusts when the org's history split or a restore stopped",
        module: "./commands/team.ts",
        fn: "teamAdopt",
        omitBehavior: "picker",
        args: [
          { name: "Scope", type: "text", placeholder: "widgets", hint: "org, or the team that is held; a held one is offered when left out", optional: true },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
        ],
      },
      recover: {
        description: "Take over an org whose owners and admins are all gone, as a repo admin on the forge",
        module: "./commands/team.ts",
        fn: "teamRecover",
        args: [
          { name: "Owners", flag: "--owners", type: "text", placeholder: "dev1,dev2", hint: "The new org owners' forge usernames, comma separated" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Yes", flag: "--yes", type: "boolean", default: false, hint: "Skip the question; needed off a terminal" },
          SETUP_JSON_ARG,
        ],
      },
      "pin-root": {
        description: "Pin the org's first signed commit on the forge, so a recovery can check its history",
        module: "./commands/team.ts",
        fn: "teamPinRoot",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      keys: {
        description: "Manage this Mac's key for signing the org's data",
        subcommands: {
          register: {
            description: "Make this Mac's signing key and add it to your forge account",
            module: "./commands/team.ts",
            fn: "teamKeysRegister",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          reset: {
            description: "Replace this Mac's signing key and take the old one off your forge account",
            module: "./commands/team.ts",
            fn: "teamKeysReset",
            args: [
              { name: "All", flag: "--all", type: "boolean", default: false, hint: "Also remove every other key rt added to your account, from any Mac" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          status: {
            description: "See this Mac's signing key and whether your forge account has it",
            module: "./commands/team.ts",
            fn: "teamKeysStatus",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      members: {
        description: "Members: collect keys, change teams, remove someone",
        subcommands: {
          set: {
            description: "Change which teams someone is on",
            module: "./commands/team.ts",
            fn: "teamMembersSet",
            omitBehavior: "picker",
            args: [
              { name: "Username", type: "text", placeholder: "dev2", hint: "The member's forge username" },
              { name: "Teams", flag: "--teams", type: "text", placeholder: "widgets,gadgets", hint: "Their teams, comma separated; the first is the one they start on" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          add: {
            description: "Put someone in your org on one of your teams",
            module: "./commands/team.ts",
            fn: "teamMembersAdd",
            omitBehavior: "picker",
            args: [
              { name: "Username", type: "text", placeholder: "dev2", hint: "The member's forge username" },
              { name: "To", flag: "--to", type: "text", placeholder: "widgets", hint: "The team to put them on" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          drop: {
            description: "Take someone off one of your teams",
            module: "./commands/team.ts",
            fn: "teamMembersDrop",
            omitBehavior: "picker",
            args: [
              { name: "Username", type: "text", placeholder: "dev2", hint: "The member's forge username" },
              { name: "From", flag: "--from", type: "text", placeholder: "widgets", hint: "The team to take them off" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          sync: {
            description: "Collect every outstanding invite's reply key and add it as a sops recipient",
            module: "./commands/team.ts",
            fn: "teamMembersSync",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          remove: {
            description: "Revoke forge access, drop the roster entry, and re-encrypt without the member's key",
            module: "./commands/team.ts",
            fn: "teamMembersRemove",
            omitBehavior: "picker",
            args: [
              { name: "Handle", type: "text", placeholder: "octocat", hint: "The member's forge username" },
              { name: "Key", flag: "--key", type: "text", placeholder: "age1...", hint: "The recipient to remove, if it isn't recorded on the roster (a hand-edited store, a suspect entry)" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      status: {
        description: "Team summary (name, remote, last push, sync state, members)",
        module: "./commands/team.ts",
        fn: "teamStatus",
        agentSafe: true,
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Sync only", flag: "--sync", type: "boolean", default: false, hint: "With --json, only the sync fields: what is waiting to reach the org and why" },
          SETUP_JSON_ARG,
        ],
      },
      peer: {
        description: "Connect this Mac's own board to the switchboard, so it can trade asks with your teammates' boards",
        module: "./commands/team.ts",
        fn: "teamPeer",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Rotate", flag: "--rotate", type: "boolean", default: false, hint: "Issue a new board token even if the switchboard already knows your board; a board still using the old one stops working" },
          SETUP_JSON_ARG,
        ],
      },
      announce: {
        description: "As an org admin, send a notification to everyone in your org",
        module: "./commands/team.ts",
        fn: "teamAnnounce",
        omitBehavior: { exempt: "an announcement's words cannot be listed" },
        args: [
          { name: "Title", type: "text", placeholder: "Update rt today", hint: "A short headline, up to 80 characters" },
          { name: "Message", flag: "--message", type: "text", placeholder: "v2.29 fixes the sign-in bug", hint: "The details, up to 500 characters" },
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      support: {
        description: "Let your org ask a teammate's agent for help",
        subcommands: {
          on: {
            description: "Choose whose Mac answers, and turn support on",
            module: "./commands/team.ts",
            fn: "teamSupportOn",
            args: [
              { name: "Host", flag: "--host", type: "text", placeholder: "alex", hint: "Whose Mac answers; the one already set when left out" },
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          off: {
            description: "Stop new support requests",
            module: "./commands/team.ts",
            fn: "teamSupportOff",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
          status: {
            description: "See whether support is on and who answers",
            module: "./commands/team.ts",
            fn: "teamSupportStatus",
            args: [
              { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
              SETUP_JSON_ARG,
            ],
          },
        },
      },
      "admin-secrets": {
        description: "Share your org's switchboard token with its owners and admins, and keep it locked to them",
        module: "./commands/team.ts",
        fn: "teamAdminSecrets",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          { name: "Token from stdin", flag: "--token-stdin", type: "boolean", default: false, hint: "Read your org's switchboard token from stdin and share it" },
          { name: "Replace token", flag: "--replace-token", type: "boolean", default: false, hint: "Share the token even when the org already shares a different one" },
          SETUP_JSON_ARG,
        ],
      },
      pull: {
        description: "Pull the local team clone up to date with its remote, through the daemon's snapshot supervisor",
        module: "./commands/team.ts",
        fn: "teamPull",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
      push: {
        description: "Push your waiting org and team settings changes now, instead of waiting for the next automatic push",
        module: "./commands/team.ts",
        fn: "teamPush",
        args: [
          { name: "Team", flag: "--team", type: "text", placeholder: "acme", hint: "Which org clone; your only one when left out" },
          SETUP_JSON_ARG,
        ],
      },
    },
  },
};
