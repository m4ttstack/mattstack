# Board MR owner consultation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the agent that understands an MR advise a fresh responder before Gate 1.

**Architecture:** rt owns assignments, verified session recovery and durable private consultations. Board registers each response attempt, projects rt's state onto the row and saves the result for each gate. Skills supply the assessment, act on a typed result and reconcile evidence.

**Tech Stack:** Bun, TypeScript, SQLite, rt-client, MCP, rt chat, React and the existing Board skill compiler.

**Spec:** [Consult the MR owner before approving a response](../specs/2026-12-23-board-mr-owner-consultation-design.md)

## Global Constraints

- All paths and shell commands start at repo root. Use rt provisioning for an isolated worktree. Read the spec and applicable repo rules first. Run targeted Bun tests there with root preload. Use test databases, fake forge and fake session transports. Never start a competing daemon or use live panes. Run compiled binaries only under an isolated HOME.
- Keep the assignment local to this Mac. Use the serialized rt-client identity and forge number, and the exact chat handle. Show the display name. Leave CI and rebase routing alone.
- Only a confirmed new MR or PR created via `mr_create` auto-claims. Only a Board response can automatically reopen a closed owner. Support verified local Claude recovery first.
- One independent assessment, one consultation and at most one focused follow-up per assessment. No thinking timeout. No changes to gate schemas, protocol, question IDs, answers, round semantics or posting authority.
- New module paths below are proposed. Each test block gives the assertions for a named case in the listed suite. Build small fixtures with injected dependencies in that suite. Check the staged diff and commit only the task's files. Rebuild rt-client before Board tests after changing its exports.

## Review Focus

1. A delayed creation callback cannot undo an operator clearing an assignment (task 2).
2. A fork sharing a pane or a recycled display name cannot get another owner's review text (tasks 1 and 5).
3. A crash between a DM write and delivery, or between opening and acknowledging, cannot duplicate a notification (task 4).
4. Two MRs owned by one closed session need one resume and two distinct replies (task 5).
5. A late answer after a bypass or a subsequent launch cannot affect a visible gate, its drafts or the next response (tasks 6, 8 and 9).

---

## File map and order

Tasks 1 and 2 establish ownership. Tasks 3 to 6 provide one consultation service. Tasks 7 and 8 integrate Board. Task 9 connects the skill graphs and task 10 exercises the complete flow. Keep consultation dispatch inactive until the operator has the bypass action. One plan keeps these dependent contracts together.

**New modules by responsibility**

- `packages/rt-client/src/mr-consult.ts` owns shared wire types. `lib/state/mr-owner.ts` owns assignments. `lib/state/mr-consult.ts` owns attempts, immutable requests and durable results.
- `lib/daemon/handlers/mr-owner.ts` and `mr-consult.ts` expose socket commands. `lib/daemon/consult/` separates scope, delivery and recovery. `lib/mcp/consult-tools.ts` only validates and dispatches.
- `apps/board/src/owner-consult.ts` adapts the socket API. Board keeps gate summaries locally. The two skill entry points share a tool contract and an idempotency key.

**Wire vocabulary** (add members with their consuming tasks). Use `MrKey = { repo: string, iid: number }`, `Owner = { handle: string, name: string }`, `Attempt = { responseId: string, key: MrKey, person?: string, agentId: string, sessionId: string }`. A request revision includes the wrapper round, MR head and ordered scoped thread/note identities and contents. Compare stable values excluding fetch timestamps. Keep the per-person response counter separate. Keep the existing deterministic Board state handle opaque. It is shared by every launch for an MR and cannot identify an attempt.

`AssessmentRow = { threadId: string, comment: string, verdict: string, action: "fix" | "reply" | "skip", reason: string, draft?: string }`. Require a direction for fixes and exact text for replies. `OwnerReply = { agreeAll: true } | { agreeRest: true, exceptions: { threadId: string, reason: string, evidence?: string }[] }`. Require distinct, in-scope exceptions. Define `ConsultResult` as the discriminated union in the spec's MCP table, with `consultationId`, optional display name `owner`, exact `status` and `next` literals, and the fields for that case. Keep private rows out of Board event payloads. Internal `Caller = { sessionId: string, pane?: string }` comes from MCP context. Use `CreateData = Commands["mr:create"]["data"]`. Use a single rt service instance per router with injected DB, clock, chat, agent, inbox and forge handlers. Do not call back into the daemon socket from a handler.

Before editing any skill, load the project writing and editing skills. For every tool change, maintain the exact roster in `lib/mcp/__tests__/tools.test.ts`, update `plugins/mattstack/.claude-plugin/plugin.json` once per shipping PR and regenerate the reference with the command below. For every Board wrapper edit, change only `skills-src` by hand and include the regenerated output in the same commit.

```sh
bun cli.ts mcp tools --json | bun plugins/mattstack/scripts/gen-mcp-tools.ts > plugins/mattstack/attachments/mcp-tools/reference.md
bun run skills:expand:board
bun run skills:check:board
```

### Task 1: Resolve the caller and claim an MR safely

**Files:** Create the owner store, owner handler and shared types from the map. Modify `packages/rt-client/src/{commands,client,index}.ts`, `lib/daemon/{command-router,handlers/chat}.ts`, `lib/chat-session.ts` and `lib/mcp/shared.ts`.

**Interfaces:** Consume currentSessionEnv, requireChatHandle, presenceForSession and signedInPresenceForPane. Produce `ensureCaller(caller: Caller, allowSignIn: boolean): Promise<Owner>` and `claimOwner(key: MrKey, owner: Owner, db: Database): "claimed" | "unchanged" | "held"`.

- [ ] **1. Write the failing case** in `lib/daemon/__tests__/mr-owner.test.ts` for ten concurrent requests, an existing sign-in and an ambiguous pane.

```ts
expect(new Set(results.map(r => r.handle)).size).toBe(1)
expect(unsigned.welcomes).toHaveLength(1)
expect(unsigned.rooms).toEqual([])
expect(existing.after).toEqual(existing.before)
expect(ambiguous.writes).toBe(0)
```

- [ ] **2. Run** `bun test lib/daemon/__tests__/mr-owner.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Use an immediate transaction with critical writes in the existing rt KV store. Key by JSON tuple of validated repo and iid. Separate explicit clearing from an absent row with a versioned tombstone. Serialize sign-in per session, recheck after acquiring the lock, reuse chat's existing session and verified pane rules, and distinguish lookup failure from confirmed absence. For the latter only, use the standard sign-in with noRoom and persist the normal session file. Refuse conflicting identities. Register typed owner read, claim and compare-and-set operator commands in the router and rt-client. Return the existing owner on an identical claim.
- [ ] **4. Rerun the step 2 command.** Expect zero failures after rebuilding with `bun run --filter @mattstack/rt-client build`.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: store per-MR owners and preserve chat sign-ins"`.

### Task 2: Attach ownership to creation and explicit claims

**Files:** Modify `lib/mcp/{tools,shared}.ts`, `lib/daemon/handlers/mr-owner.ts`, `lib/state/mr-owner.ts`, `lib/mcp/__tests__/tools.test.ts`, `plugins/mattstack/{.claude-plugin/plugin.json,attachments/mcp-tools/reference.md}`.

**Interfaces:** Use task 1. Produce `finishCreate(target: MrKey, caller: Caller | null, result: CreateData): Promise<CreateData & { ownerWarning?: string }>` using the existing mr:create data type and the current session/pane captured at entry. Expose mr_claim({mrUrl}) for self only.

- [ ] **1. Write the failing case** in `lib/mcp/__tests__/mr-claim.test.ts` for creation races, missing URLs and delayed retries.

```ts
expect(forge.createCalls).toBe(1)
expect(partial.iid).toBe(41)
expect(existing.claimCalls).toBe(0)
expect(afterClear.owner).toBeNull()
expect(failedClaim.ownerWarning).toBeTruthy()
```

- [ ] **2. Run** `bun test lib/mcp/__tests__/mr-claim.test.ts && bun test lib/mcp/__tests__/tools.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Route both successful creation branches in mr_create through finishCreate, preserving all existing fields and error hints. Exclude existingMrResult, lookup races and unknown outcomes. Use the confirmed iid even for url:null. Auto-claim only absent rows. Validate an explicit claim against the operator's forge identity via the existing MR and self reads, require a signed-in caller, allow an explicit claim after clearing and reject displacement. Add the tool's roster and shell coverage entries.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: assign owners on MR creation and expose self-claim"`.

### Task 3: Bind consultations to the correct review attempt

**Files:** Create `lib/state/mr-consult.ts`, `lib/daemon/handlers/mr-consult.ts`, `lib/daemon/consult/scope.ts`. Modify `lib/daemon/command-router.ts`, `lib/mcp/mr-read-tools.ts` and rt-client types and exports from task 1.

**Interfaces:** Produce `registerAttempt(a: Attempt): void`, `retireAttempt(responseId: string): void` and `readScope(a: Attempt): Promise<Scope>` where Scope holds headSha and canonical scoped threads. Expose Board-only registration and retirement plus a batch projection by MR key.

- [ ] **1. Write the failing case** in `lib/daemon/__tests__/consult-scope.test.ts` for two launches, two reviewers and a repeated iid in another repo.

```ts
expect(scope.threads.map(t => t.id)).toEqual(["t-john"])
expect(oldAttempt.active).toBe(false)
expect(otherRepo.active).toBe(true)
expect(wrongSession.sideEffects).toEqual([]) Add a server-issued revision token to the response's pre-assessment read, returned with head and scope via the Board status CLI in task 7. Compare it with a fresh read at submission. An edit under the same thread ID must invalidate it.
```

- [ ] **2. Run** `bun test lib/daemon/__tests__/consult-scope.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Check the rt agent record's repo, session and MR subject and the current Board registration before accepting an assessment. Never authorize by MR URL alone. Use the router's injected mr:get and discussions:refresh handlers, extracting shared human-thread filtering from mr-read-tools. Mirror Board's reviewer, Overview, latch, bot, self and GitHub answered-marker exclusions. Match the assessed head, thread IDs and note contents to the live read before sharing. Reject extra rows. Persist attempts and revisions with critical writes and a unique active attempt per MR. Ignore repeat registration of the same attempt.
- [ ] **4. Rerun the step 2 command.** Expect zero failures after rebuilding with `bun run --filter @mattstack/rt-client build`.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: validate the active responder and review scope"`.

### Task 4: Deduplicate requests, acknowledgments and answers

**Files:** Create `lib/daemon/consult/exchange.ts`. Modify `lib/state/{chat-store,mr-consult}.ts`, `lib/daemon/handlers/{chat,mr-consult}.ts` and shared wire types.

**Interfaces:** Consume task 3. Produce `begin(input: Assessment, caller: Caller): Promise<ConsultResult>`, `open(id: string, caller: Caller): Assessment` and `reply(id: string, caller: Caller, answer: OwnerReply): Promise<ConsultResult>`. Assessment includes responseId, revision, rows and optional parent consultation ID.

- [ ] **1. Write the failing case** in `lib/daemon/__tests__/consult-exchange.test.ts` for restart after committing a DM, repeated open, spoofed reply.

```ts
expect(recovered.requests).toHaveLength(1)
expect(reopened.receipts).toHaveLength(1)
expect(afterAck).toMatchObject({status:"waiting", phase:"acknowledged", next:"wait"})
expect(afterOrdinaryDm).toEqual(afterAck)
expect(afterReply.next).toBe("reconcile") Persist an outbox entry in the same transaction as the result. Include a monotonically increasing event version for deduplication and resume.
```

- [ ] **2. Run** `bun test lib/daemon/__tests__/consult-exchange.test.ts && bun test lib/daemon/__tests__/chat-identity-incident.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Key the immutable request by response, revision, owner assignment version and parent. Allocate one ID before dispatch. Skip empty scope and absent owner before any sign-in. Use exact private chat identities, refusing self, human, external bridge and ambiguous legacy targets. Atomically persist the request message ID with the DM and reuse chat's delivery sweep. Split DB work from push effects. On verified open, commit the ackMessage record and phase together, then use the existing first-ack receipt only once. Validate the owner again at reply, record one answer with its DM, and enforce one follow-up for disputed original rows. Test concurrent replies, a duplicate ack and a forged thread ID.
- [ ] **4. Rerun the step 2 command.** Expect zero failures after rebuilding with `bun run --filter @mattstack/rt-client build`.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: persist private owner consultations and acknowledgment receipts"`.

### Task 5: Recover the exact conversation and watch its availability

**Files:** Create `lib/daemon/consult/recovery.ts`. Modify `lib/daemon.ts` beside the chat delivery sweep, `lib/daemon/command-router.ts`, `lib/daemon/handlers/{agent,mr-consult}.ts` and the exchange module.

**Interfaces:** Produce `ensureOwner(handle: string, requestId: string): Promise<OwnerRoute>` returning a verified session or typed failure, and `recoverPending(): Promise<void>`. Use the durable identity binding, registry, inbox probe and rt agent handlers.

- [ ] **1. Write the failing case** in `lib/daemon/__tests__/consult-recovery.test.ts` for two requests share one recovery and a renamed agent keeps its own inbox.

```ts
expect(world.resumes).toEqual([boundSession])
expect(world.sent.map(m => m.id).sort()).toEqual(["a","b"])
expect(world.toRecycledName).toHaveLength(0)
expect(busyAfterOneDay.next).toBe("wait") When another session takes over the identity, re-resolve it before sending any private material. Use idempotent recovery under the same request ID. Confirm a valid working directory and matching account before reopening.
```

- [ ] **2. Run** `bun test lib/daemon/__tests__/consult-recovery.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Probe before launch. Never launch on a failed lookup, live-but-signed-out session, pending handoff or live busy session. For confirmed closure, serialize per bound session, recheck inside the lock and adopt a local Claude transcript if no matching record exists. Resume the exact record with a fixed bootstrap, preserve account and workspace, then restore and verify the same handle before delivery. Persist one recovery attempt across restarts. Use a proposed 60-second startup budget with an injected clock, separate from unbounded owner thinking time. Recover pending exchanges on daemon startup and session loss, including after ack. Verify no transcript, unavailable provider, replaced binding, failed start and lost delivery leave no fresh agent.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: resume closed owners and recover pending consultations"`.

### Task 6: Expose the MCP contract and complete pending requests

**Files:** Create `lib/mcp/consult-tools.ts`. Modify `lib/mcp/{tools,__tests__/tools.test}.ts`, `lib/daemon/consult/{scope,exchange,recovery}.ts`, `lib/daemon/handlers/mr-consult.ts`, rt-client commands and the plugin reference.

**Interfaces:** Expose `consult_with_owner(Assessment | {consultationId}): ConsultResult`, `consult_open({consultationId}): Assessment` and `consult_reply({consultationId, reply: OwnerReply}): {accepted:boolean}`. Add operator-only bypass(responseId, consultationId) and owner-change handling.

- [ ] **1. Write the failing case** in `lib/mcp/__tests__/consult-tools.test.ts` for operator bypass wins a race and an old ID cannot wake a new launch.

```ts
expect(started.next).toBe("wait")
expect(repeated.consultationId).toBe(started.consultationId)
expect(bypassed.reason).toBe("operator_bypass")
expect(lateReply.wakes).toBe(0)
expect(headMoved.next).toBe("reassess") Define delivery_failed for a request that could not be durably routed. Pending for a reachable busy owner carries no time limit. Keep failed freshness reads on the triage error path rather than returning continue.
```

- [ ] **2. Run** `bun test lib/mcp/__tests__/consult-tools.test.ts && bun test lib/mcp/__tests__/tools.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Validate strict schemas and derive the caller from the current session. Reject injected target, prompt and session fields. Persist before returning, run recovery asynchronously, publish minimal mr-consult/changed events and push typed results to the bound responder inbox. Do not send two wakes for a chat DM and a tool result. Use one conditional state transition per revision. On reassignment retire the request and route to the new owner, on removal continue. Honor bypass until a fresh launch. Check head and scoped feedback before releasing a waiting result, with triage errors on failed reads. Preserve late chat history without applying it. Test every status/next pair, edited and resolved notes, lost pushes, wrong caller, supersession and repeat follow-up.
- [ ] **4. Rerun the step 2 command.** Expect zero failures after rebuilding with `bun run --filter @mattstack/rt-client build`.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "rt: expose owner consultation tools and typed wakeups"`.

### Task 7: Register Board responses and connect operator actions

**Files:** Under `apps/board/src/` create `owner-consult.ts`. Modify `server.ts` (/respond, snapshot and relay), `respond-state.ts`, `herdr.ts`, `reopen-launch.ts`, `client/{types,api}.ts`, `gates/verbs.ts`, `../bin/respond-status.ts`, `../skills-src/respond/SKILL.md` and regenerated `../skills/respond/`.

**Interfaces:** Use tasks 3 and 6. Produce attachConsultations(rows, projection) and operator POST actions /respond/owner and /respond/proceed. Store responseId on RespondState. Pass --response-id on fresh and resumed dispatches.

- [ ] **1. Write the failing case** in `apps/board/src/__tests__/owner-consult.test.ts` for one fresh launch, duplicate focus, resume and restart.

```ts
expect(resumed.responseId).toBe(first.responseId)
expect(restarted.responseId).not.toBe(first.responseId)
expect(focus.registrations).toBe(0)
expect(staleBypass.status).toBe(409) Add an internal read operation to respond-status for the registered scope revision. Carry --response-id through respondFreshDispatchFields and respondResumeDispatchFields. Existing parked gates without this flag remain executable. An explicit Resume of an interrupted wait supplies the request ID to recover the result, including an answer received while the responder was closed.
```

- [ ] **2. Run** `bun test --preload ./apps/board/test-setup.ts apps/board/src/__tests__/owner-consult.test.ts && bun test --preload ./apps/board/test-setup.ts apps/board/src/__tests__/server-respond-person.test.ts && bun test --preload ./apps/board/test-setup.ts apps/board/src/__tests__/herdr.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Generate a UUID after dedup, carry it through both dispatch helpers, and register the returned agent and session via rt-client before accepting consultation. Handle the launch race with a bounded registration join. Roll back failed or focused launches. Rebind on verified resume and retire superseded or terminal attempts. Authorize local operator writes using the existing operator-page guard and own-MR check, validate assignment version and request IDs. Project batch reads asynchronously, refresh on events and reconnect and call sseNudge. Save a write-once owner/result snapshot by actual respond-plan gate ID using Board KV. Keep older gates readable. Test boot reattachment and stale version refusals.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "board: bind owner consultations to response launches and plan gates"`.

### Task 8: Surface ownership, waiting and the gate summary

**Files:** Under `apps/board/src/client/board/` modify `Board.tsx`, `RowMenu.tsx`, `row-status.ts`, `StatusLine.tsx`, `RespondSheet.tsx`, `RespondGateHeader.tsx` and `../types.ts`. Read `docs/apps/ui-authoring.md` and check installed component declarations first.

**Interfaces:** Use task 7 projections. Produce a row-menu picker with assign, replace and clear, an in-flight proceed verb and a gate summary resolved by gateId.

- [ ] **1. Write the failing case** in `apps/board/src/client/board/__tests__/row-status.test.ts` for a named reviewer must not hide the consultation.

```ts
expect(line.word).toBe("consulting with owner…")
expect(line.detail).toBe("Remy acknowledged • responding to John (round 2)")
expect(line.spin).toBe(true)
expect(postGate.queryByText(/Owner •/)).toBeNull()
```

- [ ] **2. Run** `bun test --preload ./apps/board/test-setup.ts apps/board/src/client/board/__tests__/row-status.test.ts && bun test --preload ./apps/board/test-setup.ts apps/board/src/client/board/__tests__/status-line-dom.test.tsx && bun test --preload ./apps/board/test-setup.ts apps/board/src/client/board/__tests__/row-menu-owner-dom.test.tsx && bun test --preload ./apps/board/test-setup.ts apps/board/src/client/board/__tests__/respond-sheet-dom.test.tsx`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Override the normal working headline in respondLine after interruptions and resume failures. Keep Focus and add Proceed without consultation. Use Resuming Remy, Waiting for Remy and Remy acknowledged in the respective phases. Omit reviewer detail when absent. Clear the override on every exit. Show Resume for an interrupted responder. Put the immutable one-line summary in Gate 1's decision context only, preferring unresolved disagreements over changed counts. Hide it without an owner. Test all phases, operator actions, stale receipts and keyboard operation.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "board: show MR ownership and live consultation progress"`.

### Task 9: Wire the receive-review blocks, generic wrapper and chat owner

**Files:** Under `plugins/mattstack/attachments/review/receive-review/` modify `steps/{index,draft-verdict-table,build-plan-open,plan-open-result}.block.md` and `red-flags.block.md`, add `steps/consult-owner.block.md`. Modify `skills/rt-chat/SKILL.md`, `apps/board/skills-src/respond/{SKILL,launch,triage,implement}.md`, generated Board skills and plugin version. Load writing-skills and mattstack editing instructions before edits. Modify `apps/board/bin/respond-status.ts` and `apps/board/src/gates/verbs.ts` for the summary.

**Interfaces:** Use the registered --response-id plus scope and revision in task 6. Produce a single reconciled report and matching hand-back source. Use the existing receive-review-run line for the domain run.

- [ ] **1. Write the failing case** in `apps/board/src/__tests__/respond-consult-flow.test.ts` for a reply-only decision posts the reconciled draft even after a resume.

```ts
expect(trace.requestsForRevision).toBe(1)
expect(trace.openedReply).toBe("Reconciled draft")
expect(trace.recordedReply).toBe(trace.openedReply)
expect(trace.gate2Offers).toEqual([]) Capture the scope token before dispatch. In the fixture trace, exercise the real hand-back and recording tools with deterministic assessment and owner answers. Verify the compiled graph edges separately so the test never depends on a model producing exact prose. On stale, refresh within the same round. Save the counts of changed recommendations and remaining disagreements alongside the matching response revision before opening Gate 1. Use the Board status CLI for the summary and persist the snapshot once the gate ID returns.
```

- [ ] **2. Run** `bun test --preload ./apps/board/test-setup.ts apps/board/src/__tests__/respond-consult-flow.test.ts && bun test lib/mcp/__tests__/gate-tools.test.ts`. Confirm the new case fails on the missing behavior.
- [ ] **3. Implement.** Keep dispatch_adjudicator independent. Route Board drafts through consult_owner before build_plan_open. Follow next literally, ending the waiting turn until push. On reconcile have fresh adjudication check disputed evidence and update rows, with at most one follow-up. Keep owner advice internal. Route generic and old hand-backs through the same tool after reviewer filtering. Reuse completed results. Refit changed hand-backs through gate_open with handBack, outPath and the original runDb and stage when present. Assert extra.gate-source.respond-plan, report and answers agree. Revise gets a new assessment. Answered resumes and standalone runs bypass consultation. Teach the owner to open immediately and reply once. Compile and check both graphs.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "skills: consult the MR owner before fitting response plans"`.

### Task 10: Prove the end-to-end behavior with isolated fixtures

**Files:** Create `apps/board/src/__tests__/owner-consult-integration.test.ts`. Extend `apps/board/tests/fixture/` and the Board capture harness only where necessary.

**Interfaces:** Drive the real handlers, Board projections and gate-record path from tasks 1 to 9. Fake only transport, time, agent reasoning and forge data.

- [ ] **1. Write the failing case** in `apps/board/src/__tests__/owner-consult-integration.test.ts` for the responder survives a restart and a late DM cannot change Gate 1.

```ts
expect(history.launchCount).toBe(1)
expect(history.acks).toBe(1)
expect(history.gateAfterLateReply).toEqual(history.gateAtOpen)
expect(history.publicReplies).toEqual(["Reconciled draft"])
```

- [ ] **2. Run** `bun test --preload ./apps/board/test-setup.ts apps/board/src/__tests__/owner-consult-integration.test.ts`. Confirm the new case fails on a restart between receipt and answer before connecting the full harness.
- [ ] **3. Implement.** Run one fixture per forge with multiple MRs and reviewers. Cover an absent owner, recovery after closure, deliberate sign-out, a follow-up disagreement, a dropped wake restored by ID, a refresh to zero threads and bypass. Verify only human answers cause writes. Fix any discrepancies at their source, then run the release checks below.
- [ ] **4. Rerun the step 2 command.** Expect zero failures.
- [ ] **5. Stage only these files**, run `git diff --cached --check` and commit with `git commit -m "board: exercise owner consultation across restart and gate resume"`.

## Final checks for task 10

- [ ] Run `bun run board:typecheck`, `bun run board:build` and `bun run skills:check:board`. Expect clean exits and no skill drift. Check changed rt modules with `bun run typecheck`. Leave full suites to CI.
- [ ] Run `bun scripts/ci/hold-edges.ts plugins/mattstack/attachments`. Reproduce the compiled graph, certify, strict MCP lint and reference comparison steps from the plugin job in `.github/workflows/checks.yml` in a scratch pack. Expect no invalid edges, dropped blocks, warnings or reference differences.
- [ ] Run `bun run --cwd apps/board capture:compare`. Review the intentional changes before updating only relevant baselines. Inspect fixture Board on a raw localhost port at 1280px and a narrow width in both color schemes. Verify Focus, bypass, Resume and the summary without clipping or rearranging the existing gate. Save screenshots and record any checks that could not run.
- [ ] Review the branch diff against the spec, including all five Review Focus cases. Confirm generated artifacts match sources and no live state, unrelated changes or customer data were committed.
