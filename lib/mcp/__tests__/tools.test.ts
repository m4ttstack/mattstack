import { describe, expect, test, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { CiLease } from "../../../packages/rt-client/src/index.ts";
import type { GuardResult } from "../../ci/lease-guard.ts";
import { mcpTools, mrToolDeps } from "../tools.ts";
import { normalizeGateQuestions } from "../../../packages/rt-client/src/gate-options.ts";
import type { GateQuestion } from "../../../packages/rt-client/src/commands.ts";
import { REPO_INDEX_NS } from "../../repo-index.ts";
import { MR_WRITE_TIMEOUT_MS, REPO_TARGET_PROPS, REPO_TARGET_RULE } from "../shared.ts";
import { closeStateDb, setKvValue } from "../../state/index.ts";

const NAMES = ["gate_answer","gate_ask","gate_open","gate_reconcile","gate_record","gate_list","chat_post","chat_dm","chat_ack","chat_claim","chat_release","mr_reply_thread","mr_update_note","mr_comment_inline","mr_comment","mr_review_submit","mr_create","mr_claim","consult_with_owner","consult_open","consult_reply","mr_update","mr_upload","mr_approve","mr_resolve_thread","mr_ready","mr_retry","mr_rebase","mr_map","herd_gates","herd_ask","herd_answer","herd_report","rt_verb","run_start","run_stage","run_field_set","run_field_get","run_decision","run_status","run_snapshot","run_enter","run_next","run_resolve","run_hold","run_close","run_budget","run_list","mr_view","mr_list","mr_for_branch","mr_threads","mr_posted_since","mr_resolve_branch","respond_post_execute","mr_pipeline","mr_job_trace","mr_merge","git_push","git_pull","git_rebase","branch_sync","branch_sync_sweep","worktree_provision","worktree_dispose","worktree_stop_holders","herd_start","herd_spawn","herd_brief","herd_close","herd_follow_up","herd_status","herd_list","herd_attend","herd_wrap_up","herd_resume","herd_milestone","herd_respawn","herd_gate_answer","herd_gate_park","herd_gate_present","herd_diagnose","herd_nudge","herd_lanes","chat_read","chat_mark","chat_rooms","chat_who","chat_buddies","chat_join","chat_leave","chat_away","chat_back","chat_sign_in","chat_sign_out","chat_archive","chat_invite","chat_slack_close","chat_slack_status","chat_slack_ticket","chat_slack_request","chat_slack_resume","whoami","skills_resolve","ci_lease_claim","ci_lease_heartbeat","ci_lease_release","ci_lease_read","ci_watch","ci_triage","pipeline_jobs","project_labels","pipeline_list","gitlab_get","branch_stack","evidence_record","evidence_attach","dev_endpoints"];

// Captured before any mock.module call, per the repo's convention (see
// lib/__tests__/repo-locate-dispatch.test.ts): mock.module mutates the live
// namespace object in place, so restoring with these ORIGINAL bindings (not a
// re-import) is what undoes it for every other test file sharing this process.
//
// Mocked at transport.ts (rtCommand's actual definition site), not at the
// re-exporting index.ts: index.ts's "export { rtCommand } from './transport.ts'"
// is a live ES module re-export, so client.ts's readProjectMRs/herdList (which
// import rtCommand directly from transport.ts) share the same underlying
// binding. Mocking index.ts leaks into every other test in this file that
// exercises those functions (e.g. herd_gates); mocking transport.ts directly
// is the one place that resets cleanly for all consumers.
const realTransport = await import("../../../packages/rt-client/src/transport.ts");
const realRtCommand = realTransport.rtCommand;
const ID = "remote:gitlab.com%2Facme%2Facme-dev";

describe("mcpTools", () => {
  test("a tool that takes mrUrl only to name the repo, with no iid of its own, never says mrUrl supplies iid", () => {
    const repoTargeted = mcpTools().filter((t) => {
      const props = (t.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
      return props.mrUrl?.description === REPO_TARGET_PROPS.mrUrl.description && !("iid" in props);
    });
    expect(repoTargeted.map((t) => t.name).sort()).toEqual(["gitlab_get", "mr_create", "mr_for_branch", "mr_list", "mr_map", "mr_upload", "project_labels"]);
    for (const tool of repoTargeted) {
      expect(tool.description, tool.name).toContain(REPO_TARGET_RULE);
      expect(tool.description, tool.name).not.toContain("which also supplies iid");
    }
  });

  test("the existing chat tools point unsigned sessions at chat_sign_in", async () => {
    for (const name of ["chat_post", "chat_dm", "chat_ack", "chat_claim", "chat_release"]) {
      const tool = mcpTools().find((t) => t.name === name)!;
      expect(tool.description, name).toContain("chat_sign_in");
      expect(tool.description, name).not.toContain("in bash first");
    }
    const tool = mcpTools().find((t) => t.name === "chat_ack")!;
    const res = await tool.handler({ id: 1 }, {} as NodeJS.ProcessEnv);
    expect(res.error).toContain("chat_sign_in");
    expect(res.error).toContain("rt chat sign-in");
  });

  test("chat_post and chat_dm say a name or an id works, and that the reply hint's id reaches the exact sender", () => {
    const post = mcpTools().find((t) => t.name === "chat_post")!;
    const dm = mcpTools().find((t) => t.name === "chat_dm")!;
    expect(post.description).toContain("names or ids");
    expect(dm.description).toContain("a name or an id");
    expect(dm.description).toContain("reply hint");
  });

  test("roster matches the published tool names", () => {
    expect(mcpTools().map((t) => t.name).sort()).toEqual([...NAMES].sort());
  });

  test("roster has exactly the published tools", () => {
    expect(mcpTools().length).toBe(NAMES.length);
  });

  test("every tool has a description and a closed object schema", () => {
    for (const t of mcpTools()) {
      expect(t.description.length).toBeGreaterThan(20);
      expect((t.inputSchema as { type?: string }).type).toBe("object");
      expect((t.inputSchema as { additionalProperties?: unknown }).additionalProperties, t.name).toBe(false);
    }
  });

  test("chat_post without a signed-in session errors with the sign-in hint", async () => {
    const tool = mcpTools().find((t) => t.name === "chat_post")!;
    const res = await tool.handler({ room: "rt", body: "x" }, { CLAUDE_CODE_SESSION_ID: "00000000-0000-0000-0000-000000000000" } as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("rt chat sign-in");
  });

  test("gate_answer without id returns a field error naming id", async () => {
    const tool = mcpTools().find((t) => t.name === "gate_answer")!;
    const res = await tool.handler({ answers: { q1: "yes" } }, {} as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("id");
  });

  test("herd_ask without HERD_ID errors mirroring the CLI's worker-pane text", async () => {
    const tool = mcpTools().find((t) => t.name === "herd_ask")!;
    const res = await tool.handler({ questions: [] }, {} as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("HERD_ID and HERD_JOB are not set");
  });

  test("herd_report without HERD_ID errors mirroring the CLI's worker-pane text", async () => {
    const tool = mcpTools().find((t) => t.name === "herd_report")!;
    const res = await tool.handler({ body: "status" }, {} as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("HERD_ID and HERD_JOB are not set");
  });

  test("chat_dm without a signed-in session errors with the sign-in hint", async () => {
    const tool = mcpTools().find((t) => t.name === "chat_dm")!;
    const res = await tool.handler({ to: "someone", body: "x" }, {} as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("rt chat sign-in");
  });

  test("gate_list description does not claim an open default", () => {
    const tool = mcpTools().find((t) => t.name === "gate_list")!;
    expect(tool.description).not.toContain("defaulting to open");
    expect(tool.description).toContain("all statuses");
  });

  test("gate_list open lists parked gates too", async () => {
    const rt = await import("../../../packages/rt-client/src/index.ts");
    const seen: unknown[] = [];
    const spy = spyOn(rt, "gateList").mockImplementation(async (payload) => {
      seen.push(payload);
      return { ok: true, data: { gates: [], cursor: 0 } };
    });
    try {
      const tool = mcpTools().find((t) => t.name === "gate_list")!;
      await tool.handler({ open: true }, {} as NodeJS.ProcessEnv);
      expect(seen).toEqual([{ status: ["open", "parked"] }]);
      expect(tool.description).toContain("parked");
    } finally {
      spy.mockRestore();
    }
  });

  test("gate_answer accepts a write-in object, alone", () => {
    const tool = mcpTools().find((t) => t.name === "gate_answer")!;
    const schema = tool.inputSchema as {
      properties: { answers: { additionalProperties: { oneOf: Array<{ type: string; required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean }> } } };
    };
    const writeIn = schema.properties.answers.additionalProperties.oneOf.find((b) => b.required?.includes("writeIn"))!;
    expect(Object.keys(writeIn.properties!)).toEqual(["writeIn"]);
    expect(writeIn.additionalProperties).toBe(false);
    expect(writeIn.properties!.writeIn).toMatchObject({ type: "string", pattern: "\\S" });
    expect(tool.description).toContain("{writeIn");
  });

  test("gate_ask questions may carry writeIn: true", () => {
    const tool = mcpTools().find((t) => t.name === "gate_ask")!;
    const q = (tool.inputSchema as { properties: { questions: { items: { properties: Record<string, unknown> } } } }).properties.questions.items;
    expect(q.properties.writeIn).toMatchObject({ type: "boolean", enum: [true] });
    expect(tool.description).toContain("writeIn");
  });

  test("gate_answer's object answer form accepts text beside note", () => {
    const tool = mcpTools().find((t) => t.name === "gate_answer")!;
    const schema = tool.inputSchema as {
      properties: { answers: { additionalProperties: { oneOf: Array<{ type: string; properties?: Record<string, unknown> }> } } };
    };
    const objectForm = schema.properties.answers.additionalProperties.oneOf.find((b) => b.type === "object")!;
    expect(Object.keys(objectForm.properties!)).toEqual(["value", "note", "text", "texts"]);
    expect(objectForm.properties!.text).toMatchObject({ type: "string", pattern: "\\S" });
  });

  test("gate_answer and herd_gate_answer accept texts, a map of non-blank strings", () => {
    for (const name of ["gate_answer", "herd_gate_answer"]) {
      const tool = mcpTools().find((t) => t.name === name)!;
      const schema = tool.inputSchema as {
        properties: { answers: { additionalProperties: { oneOf: Array<{ type: string; properties?: Record<string, unknown> }> } } };
      };
      const objectForm = schema.properties.answers.additionalProperties.oneOf.find((b) => b.type === "object" && b.properties?.value)!;
      expect(objectForm.properties!.texts, name).toMatchObject({ type: "object", additionalProperties: { type: "string", pattern: "\\S" } });
    }
  });

  describe("gate_ask", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    test("schema requires questions and description documents rt gate wait", () => {
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      expect((tool.inputSchema as { required?: string[] }).required).toEqual(["questions"]);
      expect(tool.description).toContain("rt gate wait");
    });

    // A form gate told to background a wait never reaches the pane's form:
    // the wait is the wait branch only.
    test("description branches on the result's paneAction: form asks in the pane, only wait backgrounds rt gate wait", () => {
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      expect(tool.description).toContain("act on the result's paneAction");
      expect(tool.description).toContain("form: ask it in the pane with AskUserQuestion");
      expect(tool.description).toContain("then answer with the gate_answer tool");
      expect(tool.description).not.toContain("--by pane");
      expect(tool.description).toContain("wait: run `rt gate wait <id>` as background bash and end the turn");
      expect(tool.description.indexOf("rt gate wait")).toBeGreaterThan(tool.description.indexOf("wait:"));
    });

    // RT-177: the description is where a caller learns not to self-censor the
    // context, which is what produced the bare form in the board.
    test("description tells callers to always pass context and that it is stored whole", () => {
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      expect(tool.description.toLowerCase()).toContain("always");
      expect(tool.description).toContain("stored whole");
      expect(tool.description).not.toContain("contextOmitted");
      expect(tool.description).not.toContain("8192");
    });

    test("no gate tool text describes a storage budget", () => {
      for (const t of mcpTools().filter((x) => x.name.startsWith("gate_"))) {
        const text = JSON.stringify(t);
        expect(text).not.toContain("contextOmitted");
        expect(text).not.toMatch(/shared 8192|8192-byte context budget/);
      }
    });

    test("a context far past the old 8192-byte cap reaches the daemon verbatim", async () => {
      const sent: unknown[] = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: unknown) => {
          if (cmd === "gate:ask") {
            sent.push(payload);
            return { ok: true, data: { id: "g1", presentation: "form", subject: "mr:x", supersededId: null } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      const context = "x".repeat(40_000);
      const res = await tool.handler(
        { questions: [{ id: "q1", label: "Proceed?", multi: false, options: ["yes", "no"] }], subject: "mr:x", context },
        {} as NodeJS.ProcessEnv,
      );
      expect(res.ok).toBe(true);
      expect((sent[0] as { context: string }).context).toBe(context);
      expect((res.body as { contextOmitted?: boolean }).contextOmitted).toBeUndefined();
    });

    test("sessionId and paneId come from env; subject comes from input only, never RT_GATE_SUBJECT", async () => {
      let capturedPayload: Record<string, unknown> | undefined;
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          if (cmd === "gate:ask") {
            capturedPayload = payload;
            return { ok: true, data: { id: "g1", presentation: "form", subject: "input-subject" } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      const env = {
        CLAUDE_CODE_SESSION_ID: "sess-1",
        HERDR_PANE_ID: "pane-1",
        RT_GATE_SUBJECT: "agent:should-be-ignored",
      } as NodeJS.ProcessEnv;
      const res = await tool.handler(
        { questions: [{ id: "q1", label: "Proceed?", multi: false, options: ["yes", "no"] }], subject: "input-subject" },
        env,
      );
      expect(res.ok).toBe(true);
      expect(capturedPayload?.sessionId).toBe("sess-1");
      expect(capturedPayload?.paneId).toBe("pane-1");
      expect(capturedPayload?.subject).toBe("input-subject");
      expect(Object.values(capturedPayload ?? {})).not.toContain("agent:should-be-ignored");
      expect(JSON.stringify(capturedPayload)).not.toContain("RT_GATE_SUBJECT");
    });

    test("with no input subject, RT_GATE_SUBJECT is still never read (contract C13)", async () => {
      let capturedPayload: Record<string, unknown> | undefined;
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          if (cmd === "gate:ask") {
            capturedPayload = payload;
            return { ok: true, data: { id: "g1", presentation: "form", subject: "daemon-resolved" } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      const env = { RT_GATE_SUBJECT: "agent:should-be-ignored" } as NodeJS.ProcessEnv;
      const res = await tool.handler(
        { questions: [{ id: "q1", label: "Proceed?", multi: false, options: ["yes", "no"] }] },
        env,
      );
      expect(res.ok).toBe(true);
      expect(capturedPayload?.subject).toBeUndefined();
    });

    test("schema permits a recommended flag on an option object, and it survives to the payload the daemon normalizes", async () => {
      const optionSchema = (
        (tool: ReturnType<typeof mcpTools>[number]) =>
          (
            (tool.inputSchema as { properties: { questions: { items: { properties: { options: { items: { oneOf: unknown[] } } } } } } })
              .properties.questions.items.properties.options.items.oneOf[1] as { properties: { recommended?: unknown } }
          ).properties
      )(mcpTools().find((t) => t.name === "gate_ask")!);
      expect(optionSchema.recommended).toBeDefined();

      let capturedPayload: Record<string, unknown> | undefined;
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          if (cmd === "gate:ask") {
            capturedPayload = payload;
            return { ok: true, data: { id: "g1", presentation: "form", subject: "input-subject" } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      const res = await tool.handler(
        { questions: [{ id: "q1", label: "Proceed?", multi: false, options: [{ value: "yes", label: "yes", recommended: true }] }] },
        {} as NodeJS.ProcessEnv,
      );
      expect(res.ok).toBe(true);
      const questions = capturedPayload?.questions as unknown as GateQuestion[];
      // Round-trip proof: the payload the tool actually sends, normalized by
      // the same function GatesStore.open runs in the real daemon.
      expect(normalizeGateQuestions(questions)).toEqual([
        { id: "q1", label: "Proceed?", multi: false, options: [{ value: "yes", label: "Yes (Recommended)" }] },
      ]);
    });

    test("schema documents description on an option object and context on a question, and both survive normalization", async () => {
      const questionSchema = (
        mcpTools().find((t) => t.name === "gate_ask")!.inputSchema as {
          properties: { questions: { items: { properties: Record<string, { description?: string }> & { options: { items: { oneOf: unknown[] } } } } } };
        }
      ).properties.questions.items;
      expect(questionSchema.properties.context?.description).toMatch(/question/i);
      const optionObject = questionSchema.properties.options.items.oneOf[1] as { properties: Record<string, { description?: string }> };
      expect(optionObject.properties.description?.description).toMatch(/option/i);

      let capturedPayload: Record<string, unknown> | undefined;
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          if (cmd === "gate:ask") {
            capturedPayload = payload;
            return { ok: true, data: { id: "g1", presentation: "form", subject: "input-subject" } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_ask")!;
      const res = await tool.handler(
        {
          questions: [{
            id: "q1", label: "Proceed?", multi: false, context: "what this one turns on",
            options: [{ value: "yes", label: "yes", description: "ship it" }],
          }],
        },
        {} as NodeJS.ProcessEnv,
      );
      expect(res.ok).toBe(true);
      const questions = capturedPayload?.questions as unknown as GateQuestion[];
      expect(normalizeGateQuestions(questions)).toEqual([
        { id: "q1", label: "Proceed?", multi: false, context: "what this one turns on", options: [{ value: "yes", label: "Yes", description: "ship it" }] },
      ]);
    });
  });

  test("roster contains gate_ask", () => {
    expect(mcpTools().map((t) => t.name)).toContain("gate_ask");
  });

  test("rt_verb does not describe itself as read-only", () => {
    const tool = mcpTools().find((t) => t.name === "rt_verb")!;
    expect(tool.description).not.toContain("read-only rt verb");
    expect(tool.description).toContain("not all are read-only");
    expect(tool.description).toContain("push");
  });

  test("mr_comment_inline validates required fields", async () => {
    const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
    const res = await tool.handler({ repoName: "rt", iid: 1, body: "x", path: "a.ts" }, {} as NodeJS.ProcessEnv);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('"line" or "oldLine" is required');
  });

  test("mr_comment_inline takes oldLine alone for a removed line", async () => {
    const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
    const res = await tool.handler({ repoName: "rt", iid: 1, body: "x", path: "a.ts", oldLine: 144 }, {} as NodeJS.ProcessEnv);
    expect(res.error ?? "").not.toContain('"line"');
  });

  test("mr_comment_inline schema requires the position fields, offers mrUrl and forbids extras", () => {
    const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
    const schema = tool.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> };
    expect(schema.required).toEqual(["body", "path"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(
      ["repoName", "iid", "mrUrl", "body", "path", "line", "oldPath", "oldLine"].sort(),
    );
  });

  test("every mr tool's repo-arg description names the serialized identity form", () => {
    const repoArgTools: Array<{ name: string; field: string }> = [
      { name: "mr_reply_thread", field: "repoName" },
      { name: "mr_update_note", field: "repoName" },
      { name: "mr_comment_inline", field: "repoName" },
      { name: "mr_comment", field: "repoName" },
      { name: "mr_create", field: "repoName" },
      { name: "mr_update", field: "repoName" },
      { name: "mr_upload", field: "repoName" },
      { name: "mr_approve", field: "repoName" },
      { name: "mr_resolve_thread", field: "repoName" },
      { name: "mr_ready", field: "repoName" },
      { name: "mr_retry", field: "repoName" },
      { name: "mr_rebase", field: "repoName" },
      { name: "mr_map", field: "repoName" },
    ];
    for (const { name, field } of repoArgTools) {
      const tool = mcpTools().find((t) => t.name === name)!;
      const schema = tool.inputSchema as { properties?: Record<string, { description?: string }> };
      const fieldDescription = schema.properties?.[field]?.description ?? "";
      const text = `${tool.description} ${fieldDescription}`.toLowerCase();
      expect(text).toContain("serialized identity");
    }
  });

  test("mr_reply_thread's description names an MR discussion thread and says GitHub replies go to review threads only", () => {
    const tool = mcpTools().find((t) => t.name === "mr_reply_thread")!;
    expect(tool.description).not.toContain("GitLab only");
    expect(tool.description).toContain("review threads");
    expect(tool.description).toContain("MR discussion thread");
    expect(tool.description).not.toContain("merge or pull request discussion thread");
  });

  describe("mr write tools: mr_comment, mr_create", () => {
    test("mr_comment says a GitHub discussionId cannot be resolved or replied to", () => {
      const d = mcpTools().find((t) => t.name === "mr_comment")!.description;
      expect(d).toContain("discussionId (null for a plain note; gh-issue-comment-<id> on GitHub, which cannot be resolved or replied to)");
    });

    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function fakeDaemon(reply: (cmd: string, payload: Record<string, unknown>) => unknown) {
      const calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply(cmd, payload);
        },
      }));
      return calls;
    }

    const COMMENT_DATA = { noteId: 1, discussionId: "d1", resolvable: true, url: "u#note_1", mrUrl: "u" };

    test("mr_comment schema requires only body and offers the target props and resolvable", () => {
      const schema = mcpTools().find((t) => t.name === "mr_comment")!.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toEqual(["body"]);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["body", "iid", "mrUrl", "repoName", "resolvable"]);
    });

    test("mr_comment sends mr:comment with the write timeout and returns the daemon's data", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: COMMENT_DATA }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, body: "hi" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: COMMENT_DATA });
      expect(calls).toEqual([{ cmd: "mr:comment", payload: { repoName: "remote:x", iid: 7, body: "hi" }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
    });

    test("mr_comment forwards resolvable:false", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: COMMENT_DATA }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      await tool.handler({ repoName: "remote:x", iid: 7, body: "hi", resolvable: false }, {} as NodeJS.ProcessEnv);
      expect(calls[0]!.payload.resolvable).toBe(false);
    });

    test("mr_comment refuses a string resolvable before calling the daemon", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: COMMENT_DATA }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, body: "hi", resolvable: "false" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: false, body: undefined, error: '"resolvable" must be a boolean' });
      expect(calls).toEqual([]);
    });

    test("a timed-out mr_comment says the note may still land and where to check", async () => {
      fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: The operation timed out." }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, body: "hi" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("may still land");
      expect(res.error).toContain("discussions");
    });

    test("a gateway-timeout mr_comment error also gets the landing hint", async () => {
      fakeDaemon(() => ({ ok: false, error: "createDiscussion failed: 504 Gateway Timeout" }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, body: "hi" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("may still land");
    });

    test("a daemon error that is not a timeout passes through without the landing hint", async () => {
      fakeDaemon(() => ({ ok: false, error: "no gitlabToken in secrets" }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, body: "hi" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe("no gitlabToken in secrets");
    });

    describe("mr_comment_inline landing hint", () => {
      const args = { repoName: "remote:x", iid: 7, body: "hi", path: "a.ts", line: 3 };

      test("a timed-out mr_comment_inline says the note may still land and where to check", async () => {
        fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: The operation timed out." }));
        const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
        const res = await tool.handler(args, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("may still land");
        expect(res.error).toContain("the MR's discussions");
      });

      test("a daemon-unreachable mr_comment_inline error gets the same hint", async () => {
        fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: connect ENOENT" }));
        const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
        const res = await tool.handler(args, {} as NodeJS.ProcessEnv);
        expect(res.error).toContain("may still land");
        expect(res.error).toContain("the MR's discussions");
      });

      test("a daemon error that is not a timeout passes through unchanged", async () => {
        fakeDaemon(() => ({ ok: false, error: "no gitlabToken in secrets" }));
        const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
        const res = await tool.handler(args, {} as NodeJS.ProcessEnv);
        expect(res.error).toBe("no gitlabToken in secrets");
      });
    });

    test("mr_create schema requires the branches and title, offers repoName, mrUrl, labels, squash and ifExists, and has no iid", () => {
      const schema = mcpTools().find((t) => t.name === "mr_create")!.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toEqual(["sourceBranch", "targetBranch", "title"]);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["description", "draft", "ifExists", "labels", "mrUrl", "repoName", "sourceBranch", "squash", "targetBranch", "title"]);
    });

    test("mr_create sends mr:create, leaving draft to the daemon default when omitted", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { iid: 12, url: "u" } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const res = await tool.handler({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 12, url: "u" } });
      expect(calls).toEqual([{ cmd: "mr:create", payload: { repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T" }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
    });

    test("a session claims a partial create once and never retries a forge write", async () => {
      const calls = fakeDaemon(cmd => cmd === "mr:create" ? {ok:true,data:{iid:41,url:null}} : {ok:false,error:"busy"});
      const res = await mcpTools().find(t => t.name === "mr_create")!.handler(
        {repoName:"remote:x",sourceBranch:"feat",targetBranch:"main",title:"T"}, {CLAUDE_CODE_SESSION_ID:"agent-a"} as NodeJS.ProcessEnv);
      expect(res).toMatchObject({ok:true,body:{iid:41,url:null,ownerWarning:expect.stringContaining("busy")}});
      expect(calls.map(c => c.cmd)).toEqual(["mr:create","mr-owner:claim"]);
      expect(calls[1]!.payload).toMatchObject({key:{repo:"remote:x",iid:41},caller:{sessionId:"agent-a"},created:true});
    });

    test("mr_create refuses a string draft before calling the daemon", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { iid: 12, url: "u" } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const res = await tool.handler({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T", draft: "true" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe('"draft" must be a boolean');
      expect(calls).toEqual([]);
    });

    test("a timed-out mr_create says the MR may still land and to check mr_for_branch", async () => {
      fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: The operation timed out." }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const res = await tool.handler({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toContain("may still land");
      expect(res.error).toContain("mr_for_branch");
    });

    test("mr_create forwards labels and squash", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { iid: 12, url: "u", squashApplied: true } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const res = await tool.handler({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T", labels: ["a", "b"], squash: true }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 12, url: "u", squashApplied: true } });
      expect(calls[0]!.payload).toEqual({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T", labels: ["a", "b"], squash: true });
    });

    test("a GitHub create whose labels step failed says in plain words that the PR exists and which step to re-apply", async () => {
      const failedSteps = [{ step: "labels", message: "422 label does not exist" }, { step: "reviewers", message: "404 no such user" }];
      fakeDaemon(() => ({ ok: true, data: { iid: 9, url: "https://github.com/acme/app/pull/9", failedSteps } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const res = await tool.handler({ repoName: "remote:github.com%2Facme%2Fapp", sourceBranch: "feat", targetBranch: "main", title: "T", labels: ["a"] }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({
        ok: true,
        body: {
          ownerWarning: expect.any(String), iid: 9, url: "https://github.com/acme/app/pull/9", failedSteps,
          incomplete: "Pull request #9 was created, but its labels step (422 label does not exist) and reviewers step (404 no such user) did not apply. Do not create it again; add what is missing to #9.",
        },
      });
    });

    describe("mr_create ifExists", () => {
      const base = { repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T", ifExists: "return" };
      const OPEN = { iid: 7, title: "Existing", draft: true, webUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7", sourceBranch: "feat", targetBranch: "develop" };
      const CONFLICT = "Error: createPullRequest failed: 409 Conflict \u2014 Another open merge request already exists for this source branch: !7";
      const create = () => mcpTools().find((t) => t.name === "mr_create")!;

      test("an open MR on the branch is returned and mr:create is never sent", async () => {
        const calls = fakeDaemon(() => ({ ok: true, data: { byBranch: { feat: OPEN } } }));
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { iid: 7, url: OPEN.webUrl, existing: true, targetBranch: "develop", draft: true, title: "Existing", applied: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch"]);
        expect(calls[0]!.payload).toEqual({ repoName: "remote:x", branches: ["feat"] });
      });

      test("no open MR creates as today and adds existing false", async () => {
        const calls = fakeDaemon((cmd) => (cmd === "mr:live-by-branch" ? { ok: true, data: { byBranch: { feat: null } } } : { ok: true, data: { iid: 12, url: "u" } }));
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 12, url: "u", existing: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch", "mr:create"]);
        expect(calls[1]!.payload).toEqual({ repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T" });
        expect(calls[1]!.timeoutMs).toBe(MR_WRITE_TIMEOUT_MS);
      });

      test("a create that loses a race to an existing MR reads again and returns it", async () => {
        let reads = 0;
        const calls = fakeDaemon((cmd) => {
          if (cmd === "mr:create") return { ok: false, error: CONFLICT };
          return { ok: true, data: { byBranch: { feat: reads++ === 0 ? null : OPEN } } };
        });
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { iid: 7, url: OPEN.webUrl, existing: true, targetBranch: "develop", draft: true, title: "Existing", applied: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch", "mr:create", "mr:live-by-branch"]);
      });

      test("a conflict whose re-read finds nothing returns the create error", async () => {
        fakeDaemon((cmd) => (cmd === "mr:create" ? { ok: false, error: CONFLICT } : { ok: true, data: { byBranch: { feat: null } } }));
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("already exists");
      });

      test("a create failure that is not a duplicate is returned with no second read", async () => {
        const calls = fakeDaemon((cmd) => (cmd === "mr:create" ? { ok: false, error: "createPullRequest failed: 403 Forbidden" } : { ok: true, data: { byBranch: { feat: null } } }));
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("403");
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch", "mr:create"]);
      });

      test("a lookup error is returned and nothing is created", async () => {
        const calls = fakeDaemon(() => ({ ok: false, error: "GitLab returned 500: boom" }));
        const res = await create().handler(base, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("500");
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch"]);
      });

      test("a value other than return is refused before any call", async () => {
        const calls = fakeDaemon(() => ({ ok: true, data: {} }));
        const res = await create().handler({ ...base, ifExists: "update" }, {} as NodeJS.ProcessEnv);
        expect(res.error).toBe('"ifExists" must be "return"');
        expect(calls).toEqual([]);
      });

      test("a fork's open PR on a same-named branch is not this repo's PR, so the create goes ahead", async () => {
        const GH = "remote:github.com%2Facme%2Fapp";
        const FORK = { ...OPEN, webUrl: "https://github.com/acme/app/pull/7", sourceProjectPath: "someone/app" };
        const calls = fakeDaemon((cmd) => (cmd === "mr:live-by-branch" ? { ok: true, data: { byBranch: { feat: FORK } } } : { ok: true, data: { iid: 8, url: "https://github.com/acme/app/pull/8" } }));
        const res = await create().handler({ ...base, repoName: GH }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 8, url: "https://github.com/acme/app/pull/8", existing: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch", "mr:create"]);
      });

      test("an open PR whose head repo the token cannot see is not taken for this repo's PR", async () => {
        const GH = "remote:github.com%2Facme%2Fapp";
        const HIDDEN = { ...OPEN, webUrl: "https://github.com/acme/app/pull/7" };
        const calls = fakeDaemon((cmd) => (cmd === "mr:live-by-branch" ? { ok: true, data: { byBranch: { feat: HIDDEN } } } : { ok: true, data: { iid: 8, url: "u" } }));
        const res = await create().handler({ ...base, repoName: GH }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 8, url: "u", existing: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch", "mr:create"]);
      });

      test("this repo's own open PR is returned", async () => {
        const GH = "remote:github.com%2Facme%2Fapp";
        const OWN = { ...OPEN, webUrl: "https://github.com/acme/app/pull/7", sourceProjectPath: "acme/app" };
        const calls = fakeDaemon(() => ({ ok: true, data: { byBranch: { feat: OWN } } }));
        const res = await create().handler({ ...base, repoName: GH }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { iid: 7, url: OWN.webUrl, existing: true, targetBranch: "develop", draft: true, title: "Existing", applied: false } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:live-by-branch"]);
      });

      test("a GitHub repo looks for the open PR, then creates one, with its identity", async () => {
        const GH = "remote:github.com%2Facme%2Fapp";
        const calls = fakeDaemon((cmd) => (cmd === "mr:live-by-branch" ? { ok: true, data: { byBranch: { feat: null } } } : { ok: true, data: { iid: 4, url: "https://github.com/acme/app/pull/4" } }));
        const res = await create().handler({ ...base, repoName: GH }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { ownerWarning: expect.any(String), iid: 4, url: "https://github.com/acme/app/pull/4", existing: false } });
        expect(calls.map((c) => [c.cmd, c.payload.repoName])).toEqual([["mr:live-by-branch", GH], ["mr:create", GH]]);
      });
    });

    test("mr_create refuses a non-array labels and a string squash before calling the daemon", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { iid: 12, url: "u" } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      const base = { repoName: "remote:x", sourceBranch: "feat", targetBranch: "main", title: "T" };
      expect((await tool.handler({ ...base, labels: "a" }, {} as NodeJS.ProcessEnv)).error).toBe('"labels" must be an array of strings');
      expect((await tool.handler({ ...base, labels: ["a", 5] }, {} as NodeJS.ProcessEnv)).error).toBe('"labels" must be an array of strings');
      expect((await tool.handler({ ...base, squash: "true" }, {} as NodeJS.ProcessEnv)).error).toBe('"squash" must be a boolean');
      expect(calls).toEqual([]);
    });
  });

  describe("mr_comment_inline dispatch", () => {
    let calls: Array<{ cmd: string; payload: Record<string, unknown> }>;
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });
    beforeEach(() => {
      calls = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          calls.push({ cmd, payload });
          return { ok: true, data: { discussionId: "d1", noteId: 1, verified: true } };
        },
      }));
    });
    test("a removed line goes to the daemon as oldLine alone", async () => {
      const tool = mcpTools().find((t) => t.name === "mr_comment_inline")!;
      const TARGET = { repoName: "remote:gitlab.example.com%2Facme%2Fwebapp", iid: 7 };
      const out = await tool.handler({ ...TARGET, body: "x", path: "a.tsv", oldLine: 144 }, {} as NodeJS.ProcessEnv);
      expect(out.ok, out.error).toBe(true);
      expect(calls).toEqual([{ cmd: "mr:comment-inline", payload: { ...TARGET, body: "x", path: "a.tsv", oldLine: 144 } }]);
    });
  });

  describe("mr_review_submit", () => {
    let calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }>;
    let reply: () => unknown;
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });
    beforeEach(() => {
      calls = [];
      reply = () => ({ ok: true, data: { published: true, comments: 1, replies: 0, repliedTo: [], resolved: [], approved: false, resolveErrors: [], reviewerState: "reviewed", summaryNoteId: 5, mrUrl: "https://gitlab.example.com/acme/webapp/-/merge_requests/7" } });
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply();
        },
      }));
    });
    const tool = () => mcpTools().find((t) => t.name === "mr_review_submit")!;
    const TARGET = { repoName: "remote:gitlab.example.com%2Facme%2Fwebapp", iid: 7 };

    test("the description names both forges' pending state and every error list", () => {
      const d = tool().description;
      expect(d).not.toContain("in GitLab first");
      expect(d).toContain("pending drafts on GitLab, a pending review on GitHub");
      expect(d).toContain("resolveErrors (the threads a reply could not resolve)");
      expect(d).toContain("replyErrors (GitHub only: the review is up but those replies did not post and their threads stay unresolved; post each with mr_reply_thread, never by calling this again)");
      expect(d).not.toContain("unless all of it can");
      expect(d).toContain("A refused review posts nothing:");
      expect(d).toContain('With outcome "approve", published: true with approved: false');
    });

    test("schema requires outcome and summary and limits outcome to comment, approve or request_changes", () => {
      const schema = tool().inputSchema as { required?: string[]; properties: Record<string, { enum?: string[] }> };
      expect(schema.required).toEqual(["outcome", "summary"]);
      expect(schema.properties.outcome!.enum).toEqual(["comment", "approve", "request_changes"]);
    });

    test("sends mr:review-submit with a long timeout and empty arrays by default", async () => {
      const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect(out.ok).toBe(true);
      expect(calls).toEqual([{ cmd: "mr:review-submit", payload: { ...TARGET, outcome: "comment", summary: "s", comments: [], replies: [] }, timeoutMs: 180_000 }]);
    });

    test("passes includePendingIds to the daemon only when given", async () => {
      await tool().handler({ ...TARGET, outcome: "comment", summary: "s", includePendingIds: [50] }, {} as NodeJS.ProcessEnv);
      expect(calls[0]!.payload.includePendingIds).toEqual([50]);
      await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect("includePendingIds" in calls[1]!.payload).toBe(false);
      expect((tool().inputSchema as { properties: Record<string, unknown> }).properties.includePendingIds).toEqual({ type: "array", items: { type: "number" } });
      expect(tool().description).toContain("includePendingIds");
    });

    test("sends request_changes to the daemon", async () => {
      const out = await tool().handler({ ...TARGET, outcome: "request_changes", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect(out.ok).toBe(true);
      expect(calls[0]!.payload.outcome).toBe("request_changes");
    });

    test("refuses a bad outcome and non-array comments before calling the daemon", async () => {
      const rejected = await tool().handler({ ...TARGET, outcome: "reject", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect(rejected.ok).toBe(false);
      expect(JSON.stringify(rejected)).toContain("outcome must be comment, approve or request_changes");
      expect((await tool().handler({ ...TARGET, outcome: "comment", summary: "s", comments: "x" }, {} as NodeJS.ProcessEnv)).ok).toBe(false);
      expect(calls).toEqual([]);
    });

    test("a published:false refusal is returned as data, not as an error", async () => {
      reply = () => ({ ok: true, data: { published: false, reason: "bad-anchors", badAnchors: [{ index: 0, path: "a.ts", line: 3 }], mrUrl: "u" } });
      const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s", comments: [{ body: "b", path: "a.ts", line: 3 }] }, {} as NodeJS.ProcessEnv);
      expect(out.ok).toBe(true);
    });

    test("a timeout from the daemon says the outcome is unknown and to look at the MR", async () => {
      reply = () => ({ ok: false, error: "rt daemon unreachable at /tmp/rt.sock: The operation timed out." });
      const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect(out.ok).toBe(false);
      expect(out.error).toStartWith("mr_review_submit timed out and its outcome is unknown; the review may still land; look at the MR before retrying");
      expect(out.error).toContain("The operation timed out.");
    });

    for (const error of [
      "Error: review not posted: TimeoutError: The operation timed out.",
      "Error: publish failed and its outcome is unknown: TimeoutError: The operation timed out.; GitLab may have posted some or all of this review; look at the MR before retrying",
    ]) {
      test(`a sequence error naming a timeout keeps the daemon's own account: ${error.slice(0, 26)}`, async () => {
        reply = () => ({ ok: false, error });
        const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
        expect(out.ok).toBe(false);
        expect(out.error).toBe(error);
      });
    }

    test("passes expectedHeadSha to the daemon and returns a head-moved reply as data", async () => {
      const sha = "a".repeat(40);
      const data = { published: false, reason: "head-moved", expectedHeadSha: sha, headSha: "b".repeat(40), mrUrl: "u" };
      reply = () => ({ ok: true, data });
      const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s", expectedHeadSha: sha }, {} as NodeJS.ProcessEnv);
      expect(calls[0]!.payload.expectedHeadSha).toBe(sha);
      expect(out).toEqual({ ok: true, body: data });
    });

    test("leaves expectedHeadSha off the payload when not given, and the schema and description carry it", async () => {
      await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect("expectedHeadSha" in calls[0]!.payload).toBe(false);
      const schema = tool().inputSchema as { properties: Record<string, { type?: string; description?: string }> };
      expect(schema.properties.expectedHeadSha).toEqual({ type: "string", description: "the full head sha you reviewed" });
      expect(tool().description).toContain('reason "head-moved"');
    });

    test("a bare request timeout is still rewritten to the outcome-unknown wording", async () => {
      reply = () => ({ ok: false, error: "request timed out" });
      const out = await tool().handler({ ...TARGET, outcome: "comment", summary: "s" }, {} as NodeJS.ProcessEnv);
      expect(out.error).toBe("mr_review_submit timed out and its outcome is unknown; the review may still land; look at the MR before retrying (request timed out)");
    });
  });

  describe("mr state tools over mr:action and discussions:resolve", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function fakeDaemon(reply: (cmd: string) => unknown = () => ({ ok: true })) {
      const calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply(cmd);
        },
      }));
      return calls;
    }

    const T = { repoName: "remote:x", iid: 7 };
    const cases: Array<{ tool: string; input: Record<string, unknown>; action: string; args: unknown[]; body: unknown }> = [
      { tool: "mr_approve", input: {}, action: "approve", args: [], body: { approved: true } },
      { tool: "mr_approve", input: { approved: false }, action: "unapprove", args: [], body: { approved: false } },
      { tool: "mr_ready", input: {}, action: "toggleDraft", args: [false], body: { ready: true } },
      { tool: "mr_ready", input: { ready: false }, action: "toggleDraft", args: [true], body: { ready: false } },
      { tool: "mr_retry", input: { jobId: 812 }, action: "retryJob", args: [812], body: { jobId: 812 } },
      { tool: "mr_retry", input: { pipelineId: 555 }, action: "retryPipeline", args: [555], body: { pipelineId: 555 } },
      { tool: "mr_rebase", input: {}, action: "rebase", args: [], body: { rebased: true } },
    ];

    for (const c of cases) {
      test(`${c.tool} ${JSON.stringify(c.input)} sends mr:action ${c.action} ${JSON.stringify(c.args)}`, async () => {
        const calls = fakeDaemon();
        const tool = mcpTools().find((t) => t.name === c.tool)!;
        const res = await tool.handler({ ...T, ...c.input }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: c.body });
        expect(calls).toEqual([{ cmd: "mr:action", payload: { ...T, action: c.action, args: c.args }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
      });
    }

    for (const [tool, field] of [["mr_approve", "approved"], ["mr_ready", "ready"], ["mr_resolve_thread", "resolved"]] as const) {
      test(`${tool} refuses ${field}: "false" before calling the daemon`, async () => {
        const calls = fakeDaemon();
        const t = mcpTools().find((x) => x.name === tool)!;
        const res = await t.handler({ ...T, discussionId: "d1", [field]: "false" }, {} as NodeJS.ProcessEnv);
        expect(res.error).toBe(`"${field}" must be a boolean`);
        expect(calls).toEqual([]);
      });
    }

    test("mr_retry refuses both ids and neither id before calling the daemon", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_retry")!;
      const both = await tool.handler({ ...T, jobId: 1, pipelineId: 2 }, {} as NodeJS.ProcessEnv);
      const neither = await tool.handler({ ...T }, {} as NodeJS.ProcessEnv);
      expect(both.error).toBe('pass exactly one of "jobId" or "pipelineId"');
      expect(neither.error).toBe('pass exactly one of "jobId" or "pipelineId"');
      expect(calls).toEqual([]);
    });

    test("mr_retry refuses a string jobId", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_retry")!;
      const res = await tool.handler({ ...T, jobId: "812" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe('"jobId" must be a number');
      expect(calls).toEqual([]);
    });

    describe("mr_retry leaseMrUrl", () => {
      const LEASE_MR = "https://gitlab.com/acme/app/-/merge_requests/7";
      const holder: CiLease = { mr: LEASE_MR, owner: "session:other", holder: "watch-ci", startedAt: 1, heartbeatAt: 2, ttlSeconds: 300 };
      const real = mrToolDeps.ensureLease;
      afterEach(() => { mrToolDeps.ensureLease = real; });

      function stubGuard(result: GuardResult) {
        const guardCalls: Array<{ url: string; env: NodeJS.ProcessEnv }> = [];
        mrToolDeps.ensureLease = (url, env) => { guardCalls.push({ url, env }); return result; };
        return guardCalls;
      }
      const env = { CLAUDE_CODE_SESSION_ID: "mine" } as NodeJS.ProcessEnv;
      const retry = () => mcpTools().find((t) => t.name === "mr_retry")!;

      test("without leaseMrUrl the guard is never called and the retry runs", async () => {
        const calls = fakeDaemon();
        const guardCalls = stubGuard({ ok: false, error: "must not be called" });
        const res = await retry().handler({ ...T, jobId: 812 }, env);
        expect(res).toEqual({ ok: true, body: { jobId: 812 } });
        expect(guardCalls).toEqual([]);
        expect(calls.map((c) => c.cmd)).toEqual(["mr:action"]);
      });

      test("a refusing guard returns retried: false with the holder and never calls the daemon", async () => {
        const calls = fakeDaemon();
        const guardCalls = stubGuard({ ok: false, refused: "lease_held", holder });
        const res = await retry().handler({ ...T, jobId: 812, leaseMrUrl: LEASE_MR }, env);
        expect(res).toEqual({ ok: true, body: { retried: false, refused: "lease_held", holder } });
        expect(guardCalls).toEqual([{ url: LEASE_MR, env }]);
        expect(calls).toEqual([]);
      });

      test("a guard error is an error result and never calls the daemon", async () => {
        const calls = fakeDaemon();
        stubGuard({ ok: false, error: "not an https MR or PR URL: nope" });
        const res = await retry().handler({ ...T, pipelineId: 555, leaseMrUrl: "nope" }, env);
        expect(res.ok).toBe(false);
        expect(res.error).toBe("not an https MR or PR URL: nope");
        expect(calls).toEqual([]);
      });

      test("a held guard runs the retry", async () => {
        const calls = fakeDaemon();
        stubGuard({ ok: true, lease: holder, claimed: true });
        const res = await retry().handler({ ...T, pipelineId: 555, leaseMrUrl: LEASE_MR }, env);
        expect(res).toEqual({ ok: true, body: { pipelineId: 555 } });
        expect(calls.map((c) => c.payload.action)).toEqual(["retryPipeline"]);
      });

      test("a non-string leaseMrUrl is refused before the guard and the daemon", async () => {
        const calls = fakeDaemon();
        const guardCalls = stubGuard({ ok: false, error: "must not be called" });
        const res = await retry().handler({ ...T, jobId: 812, leaseMrUrl: 5 }, env);
        expect(res.error).toBe('"leaseMrUrl" must be a string');
        expect(guardCalls).toEqual([]);
        expect(calls).toEqual([]);
      });
    });

    test("mr_approve refuses a non-positive-integer iid", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_approve")!;
      const zero = await tool.handler({ repoName: "remote:x", iid: 0 }, {} as NodeJS.ProcessEnv);
      const fractional = await tool.handler({ repoName: "remote:x", iid: 1.5 }, {} as NodeJS.ProcessEnv);
      expect(zero.error).toBe('"iid" must be a positive integer');
      expect(fractional.error).toBe('"iid" must be a positive integer');
      expect(calls).toEqual([]);
    });

    test("mr_retry refuses a negative jobId", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_retry")!;
      const res = await tool.handler({ ...T, jobId: -1 }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe('"jobId" must be a positive integer');
      expect(calls).toEqual([]);
    });

    test("an mr:action daemon error is explained, not returned as a bare code", async () => {
      fakeDaemon(() => ({ ok: false, error: "repo-unknown" }));
      const tool = mcpTools().find((t) => t.name === "mr_approve")!;
      const res = await tool.handler({ ...T }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).not.toBe("repo-unknown");
      expect(res.error).toContain("unknown repo");
    });

    describe("mr_rebase wait", () => {
      const rebase = () => mcpTools().find((t) => t.name === "mr_rebase")!;
      const MR = (over: Record<string, unknown> = {}) => ({ ok: true, data: { mr: { sha: "old", rebaseInProgress: false, mergeError: null, conflicts: false, divergedCommitsCount: 2, ...over } } });

      test("without wait it is unchanged: one mr:action and {rebased: true}", async () => {
        const calls = fakeDaemon();
        const res = await rebase().handler({ ...T }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { rebased: true } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:action"]);
      });

      test("wait reads the MR, asks for the rebase, then polls until the sha moves", async () => {
        let gets = 0;
        const calls = fakeDaemon((cmd) => (cmd === "mr:get" ? MR(gets++ === 0 ? {} : { sha: "new" }) : { ok: true }));
        const res = await rebase().handler({ ...T, wait: true, maxWaitSeconds: 30 }, {} as NodeJS.ProcessEnv);
        expect(res).toEqual({ ok: true, body: { status: "rebased", sha: "new", previousSha: "old" } });
        expect(calls.map((c) => c.cmd)).toEqual(["mr:get", "mr:action", "mr:get"]);
        expect(calls[1]!.payload).toEqual({ ...T, action: "rebase", args: [] });
      });

      test("wait reports progress once per poll", async () => {
        let gets = 0;
        fakeDaemon((cmd) => (cmd === "mr:get" ? MR(gets++ === 0 ? {} : { sha: "new" }) : { ok: true }));
        let pings = 0;
        await rebase().handler({ ...T, wait: true }, {} as NodeJS.ProcessEnv, undefined, () => { pings++; });
        expect(pings).toBe(1);
      });

      test("a failed pre-read stops before the rebase is requested", async () => {
        const calls = fakeDaemon(() => ({ ok: false, error: "GitLab returned 500: boom" }));
        const res = await rebase().handler({ ...T, wait: true }, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(calls.map((c) => c.cmd)).toEqual(["mr:get"]);
      });

      test("a failed rebase request is returned without polling", async () => {
        const calls = fakeDaemon((cmd) => (cmd === "mr:get" ? MR() : { ok: false, error: "GitLab returned 403 Forbidden" }));
        const res = await rebase().handler({ ...T, wait: true }, {} as NodeJS.ProcessEnv);
        expect(res.ok).toBe(false);
        expect(calls.map((c) => c.cmd)).toEqual(["mr:get", "mr:action"]);
      });

      test("maxWaitSeconds above 600, below 1 or fractional is refused before any call", async () => {
        const calls = fakeDaemon();
        for (const bad of [601, 0, 1.5, "90"]) {
          const res = await rebase().handler({ ...T, wait: true, maxWaitSeconds: bad }, {} as NodeJS.ProcessEnv);
          expect(res.ok).toBe(false);
          expect(res.error).toContain("maxWaitSeconds");
        }
        expect(calls).toEqual([]);
      });

      test("maxWaitSeconds without wait: true is refused before any call", async () => {
        const calls = fakeDaemon();
        for (const input of [{ ...T, maxWaitSeconds: 30 }, { ...T, wait: false, maxWaitSeconds: 30 }]) {
          const res = await rebase().handler(input, {} as NodeJS.ProcessEnv);
          expect(res.ok).toBe(false);
          expect(res.error).toBe("maxWaitSeconds needs wait: true");
        }
        expect(calls).toEqual([]);
      });

      test("a string wait is refused before any call", async () => {
        const calls = fakeDaemon();
        const res = await rebase().handler({ ...T, wait: "true" }, {} as NodeJS.ProcessEnv);
        expect(res.error).toBe('"wait" must be a boolean');
        expect(calls).toEqual([]);
      });

      describe("on GitHub", () => {
        const GH_T = { repoName: "remote:github.com%2Facme%2Fapp", iid: 3 };
        const PR = (sha: string) => ({ ok: true, data: { mr: { sha, rebaseInProgress: false, mergeError: null, conflicts: true, divergedCommitsCount: null } } });

        test("without wait it asks GitHub to rebase and says the request was accepted", async () => {
          const calls = fakeDaemon();
          const res = await rebase().handler({ ...GH_T }, {} as NodeJS.ProcessEnv);
          expect(res).toEqual({ ok: true, body: { rebased: true } });
          expect(calls.map((c) => [c.cmd, c.payload])).toEqual([["mr:action", { ...GH_T, action: "rebase", args: [] }]]);
        });

        test("wait reads the PR back and reports the moved head, though GitHub still flags conflicts and no divergence", async () => {
          let gets = 0;
          const calls = fakeDaemon((cmd) => (cmd === "mr:get" ? PR(gets++ === 0 ? "old" : "new") : { ok: true }));
          const res = await rebase().handler({ ...GH_T, wait: true, maxWaitSeconds: 30 }, {} as NodeJS.ProcessEnv);
          expect(res).toEqual({ ok: true, body: { status: "rebased", sha: "new", previousSha: "old" } });
          expect(calls.map((c) => c.cmd)).toEqual(["mr:get", "mr:action", "mr:get"]);
        });

        test("a head that has not moved when the budget runs out is pending, never failed or current", async () => {
          const calls = fakeDaemon((cmd) => (cmd === "mr:get" ? PR("old") : { ok: true }));
          const res = await rebase().handler({ ...GH_T, wait: true, maxWaitSeconds: 1 }, {} as NodeJS.ProcessEnv);
          expect(res).toEqual({ ok: true, body: { status: "pending", sha: "old" } });
          expect(calls.map((c) => c.cmd)).toEqual(["mr:get", "mr:action", "mr:get"]);
        });

        test("a failed last read is named when the budget ends on it", async () => {
          let gets = 0;
          fakeDaemon((cmd) => (cmd === "mr:get" ? (gets++ === 0 ? PR("old") : { ok: false, error: "GitHub returned 502" }) : { ok: true }));
          const res = await rebase().handler({ ...GH_T, wait: true, maxWaitSeconds: 1 }, {} as NodeJS.ProcessEnv);
          expect(res).toMatchObject({ ok: true, body: { status: "pending", sha: "old" } });
          expect((res.body as { lastError?: string }).lastError).toContain("502");
        });
      });

      test("schema offers wait and maxWaitSeconds (1 to 600) and the description names the statuses", () => {
        const def = rebase();
        const props = (def.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
        expect(props.wait).toMatchObject({ type: "boolean" });
        expect(props.maxWaitSeconds).toMatchObject({ type: "integer", minimum: 1, maximum: 600 });
        for (const word of ["rebased", "failed", "current", "unchanged", "pending"]) expect(def.description).toContain(word);
      });
    });

    test("mr_resolve_thread resolves by default and returns a compact body, not the discussions list", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { discussions: [{ id: "d1" }], fetchedAt: 1 } }));
      const tool = mcpTools().find((t) => t.name === "mr_resolve_thread")!;
      const res = await tool.handler({ ...T, discussionId: "d1" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { discussionId: "d1", resolved: true } });
      expect(calls).toEqual([{ cmd: "discussions:resolve", payload: { ...T, discussionId: "d1", resolved: true }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
    });

    test("mr_resolve_thread resolved:false unresolves", async () => {
      const calls = fakeDaemon(() => ({ ok: true, data: { discussions: [], fetchedAt: 1 } }));
      const tool = mcpTools().find((t) => t.name === "mr_resolve_thread")!;
      const res = await tool.handler({ ...T, discussionId: "d1", resolved: false }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { discussionId: "d1", resolved: false } });
      expect(calls[0]!.payload.resolved).toBe(false);
    });
  });

  describe("mr target resolution wiring", () => {
    const APP = "remote:gitlab.example.com%2Facme%2Fapp";
    const SUB = "remote:gitlab.example.com%2Facme%2Fplatform%2Fapp";
    const origHome = process.env.HOME;
    let home: string;

    beforeEach(() => {
      home = realpathSync(mkdtempSync(join(tmpdir(), "rt-mcp-target-")));
      process.env.HOME = home;
      closeStateDb();
    });

    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
      process.env.HOME = origHome;
      closeStateDb();
      rmSync(home, { recursive: true, force: true });
    });

    function fakeDaemon(reply: (cmd: string) => unknown = () => ({ ok: true })) {
      const calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply(cmd);
        },
      }));
      return calls;
    }

    test("a GitHub mr_merge the daemon never answered, and that did not land, keeps its error and gets the landing hint", async () => {
      setKvValue(REPO_INDEX_NS, "remote:github.com%2Facme%2Fghapp", "/repos/ghapp");
      const timedOut = "rt daemon unreachable at /x.sock: The operation timed out.";
      const calls = fakeDaemon((cmd) => {
        if (cmd === "mr:merge-queue-status") return { ok: true, data: { enabled: false, inQueue: false, merged: false, lastRemoval: null } };
        if (cmd === "mr:get") return { ok: true, data: { mr: { iid: 12, state: "opened" }, fetchedAt: 1 } };
        return { ok: false, error: timedOut };
      });
      const res = await mcpTools().find((t) => t.name === "mr_merge")!.handler({ repoName: "ghapp", iid: 12 }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toBe(`${timedOut}; the write may still land, so check the PR's state before retrying`);
      expect(calls.map((c) => c.cmd)).toEqual(["mr:merge-queue-status", "mr:action", "mr:get"]);
    });

    test("a GitHub mr_merge hands expectedHeadSha to the enqueue, and as sha to a direct merge", async () => {
      setKvValue(REPO_INDEX_NS, "remote:github.com%2Facme%2Fghapp", "/repos/ghapp");
      const sha = "d".repeat(40);
      const queued = fakeDaemon((cmd) => {
        if (cmd === "mr:merge-queue-status") return { ok: true, data: { enabled: true, inQueue: false, merged: false, lastRemoval: null } };
        if (cmd === "mr:enqueue") return { ok: true, data: { position: 1, state: "QUEUED" } };
        return { ok: false, error: `unexpected ${cmd}` };
      });
      await mcpTools().find((t) => t.name === "mr_merge")!.handler({ repoName: "ghapp", iid: 12, expectedHeadSha: sha }, {} as NodeJS.ProcessEnv);
      expect(queued.find((c) => c.cmd === "mr:enqueue")!.payload).toMatchObject({ iid: 12, expectedHeadSha: sha });

      const direct = fakeDaemon((cmd) => {
        if (cmd === "mr:merge-queue-status") return { ok: true, data: { enabled: false, inQueue: false, merged: false, lastRemoval: null } };
        if (cmd === "mr:action") return { ok: true, data: {} };
        if (cmd === "mr:get") return { ok: true, data: { mr: { iid: 12, state: "merged" }, fetchedAt: 1 } };
        return { ok: false, error: `unexpected ${cmd}` };
      });
      await mcpTools().find((t) => t.name === "mr_merge")!.handler({ repoName: "ghapp", iid: 12, expectedHeadSha: sha }, {} as NodeJS.ProcessEnv);
      expect(direct.find((c) => c.cmd === "mr:action")!.payload).toMatchObject({ action: "merge", args: [{ sha }] });
    });

    test("batch mr_upload refuses a label that resolves to a github.com repo, before the daemon", async () => {
      setKvValue(REPO_INDEX_NS, "remote:github.com%2Facme%2Fghapp", "/repos/ghapp");
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      const res = await tool.handler({ repoName: "ghapp", paths: ["/tmp/a.png"] }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("GitLab only: mr_upload does not speak GitHub");
      expect(res.error).toContain("evidence_attach");
      expect(calls).toEqual([]);
    });

    test("a repo label resolves to the registered identity before the daemon call", async () => {
      setKvValue(REPO_INDEX_NS, APP, "/repos/app");
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_approve")!;
      const res = await tool.handler({ repoName: "app", iid: 7 }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { approved: true } });
      expect(calls).toEqual([{ cmd: "mr:action", payload: { repoName: APP, iid: 7, action: "approve", args: [] }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
    });

    test("mrUrl alone targets a registered repo and supplies iid", async () => {
      setKvValue(REPO_INDEX_NS, APP, "/repos/app");
      const calls = fakeDaemon(() => ({ ok: true, data: { noteId: 1, discussionId: "d1", resolvable: true, url: "u", mrUrl: "m" } }));
      const tool = mcpTools().find((t) => t.name === "mr_comment")!;
      const res = await tool.handler({ mrUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7/diffs#note_1", body: "hi" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(true);
      expect(calls[0]!.payload).toEqual({ repoName: APP, iid: 7, body: "hi" });
    });

    test("mr_claim verifies the token owns the MR and claims for the caller only",async()=>{
      setKvValue(REPO_INDEX_NS, APP, "/repos/app");
      const calls=fakeDaemon(cmd=>({ok:true,data:cmd==="forge:get"?{body:{username:"me"}}:{mr:{author:{username:"me"}}}}));
      const claim=mcpTools().find(t=>t.name==="mr_claim")!;
      const input={mrUrl:"https://gitlab.example.com/acme/app/-/merge_requests/7"};
      const env={CLAUDE_CODE_SESSION_ID:"mine"} as NodeJS.ProcessEnv;
      expect((await claim.handler(input,env)).ok).toBe(true);
      expect(calls.at(-1)).toMatchObject({cmd:"mr-owner:claim",payload:{key:{repo:APP,iid:7},caller:{sessionId:"mine"}}});
      expect((await claim.handler(input,{...env,HERDR_PANE_ID:"stale"})).ok).toBe(false);
      expect(calls.at(-1)?.payload).toEqual({sessionId:"mine"});
      expect(calls.filter(c=>c.cmd==="mr-owner:claim")).toHaveLength(1);
    });

    test("mr_create takes the repo from mrUrl and sends no iid", async () => {
      setKvValue(REPO_INDEX_NS, APP, "/repos/app");
      const calls = fakeDaemon(() => ({ ok: true, data: { iid: 12, url: "u" } }));
      const tool = mcpTools().find((t) => t.name === "mr_create")!;
      await tool.handler({ mrUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7", sourceBranch: "feat", targetBranch: "main", title: "T" }, {} as NodeJS.ProcessEnv);
      expect(calls[0]!.payload).toEqual({ repoName: APP, sourceBranch: "feat", targetBranch: "main", title: "T" });
    });

    test("an mrUrl for a repo rt has not registered is refused with no daemon call", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_ready")!;
      const res = await tool.handler({ mrUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("not registered with rt");
      expect(res.error).toContain(APP);
      expect(calls).toEqual([]);
    });

    test("repoName and mrUrl that disagree are refused with no daemon call", async () => {
      setKvValue(REPO_INDEX_NS, APP, "/repos/app");
      setKvValue(REPO_INDEX_NS, SUB, "/repos/sub");
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_rebase")!;
      const res = await tool.handler({ repoName: SUB, mrUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe(`repoName resolves to ${SUB} but mrUrl names ${APP}; pass one of them, or make them agree`);
      expect(calls).toEqual([]);
    });

    test("a tool given neither repoName nor mrUrl is refused with no daemon call", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_rebase")!;
      const res = await tool.handler({}, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe('pass "repoName" or "mrUrl"');
      expect(calls).toEqual([]);
    });

    test("non-target input errors come before any resolution", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_reply_thread")!;
      const res = await tool.handler({ mrUrl: "https://gitlab.example.com/acme/app/-/merge_requests/7", discussionId: "d1" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe('"body" is required');
      expect(calls).toEqual([]);
    });

    describe("a GitHub PR URL", () => {
      const GH = "remote:github.com%2Facme%2Fapp";
      const PR = "https://github.com/acme/app/pull/3";

      test("reaches the daemon verb of each tool whose verbs answer on GitHub, with the GitHub identity and number", async () => {
        setKvValue(REPO_INDEX_NS, GH, "/repos/ghapp");
        const calls = fakeDaemon((cmd) => (cmd === "mr:create" ? { ok: true, data: { iid: 4, url: "u" } } : cmd === "mr:update" ? { ok: true, data: { iid: 3, url: "u", applied: ["title"] } } : { ok: true }));
        const run = (name: string, input: Record<string, unknown>) => mcpTools().find((t) => t.name === name)!.handler(input, {} as NodeJS.ProcessEnv);
        expect((await run("mr_approve", { mrUrl: PR })).ok).toBe(true);
        expect((await run("mr_ready", { mrUrl: PR })).ok).toBe(true);
        expect((await run("mr_retry", { mrUrl: PR, jobId: 9 })).ok).toBe(true);
        expect((await run("mr_update", { mrUrl: PR, title: "T" })).ok).toBe(true);
        expect((await run("mr_create", { mrUrl: PR, sourceBranch: "feat", targetBranch: "main", title: "T" })).ok).toBe(true);
        expect((await run("mr_reply_thread", { mrUrl: PR, discussionId: "d1", body: "b" })).ok).toBe(true);
        expect((await run("mr_update_note", { mrUrl: PR, noteId: 1, body: "b" })).ok).toBe(true);
        expect((await run("mr_comment_inline", { mrUrl: PR, body: "b", path: "a.ts", line: 1 })).ok).toBe(true);
        expect((await run("mr_comment", { mrUrl: PR, body: "b" })).ok).toBe(true);
        expect((await run("mr_review_submit", { mrUrl: PR, outcome: "comment", summary: "s" })).ok).toBe(true);
        expect((await run("mr_resolve_thread", { mrUrl: PR, discussionId: "d1" })).ok).toBe(true);
        expect(calls.map((c) => [c.cmd, c.payload])).toEqual([
          ["mr:action", { repoName: GH, iid: 3, action: "approve", args: [] }],
          ["mr:action", { repoName: GH, iid: 3, action: "toggleDraft", args: [false] }],
          ["mr:action", { repoName: GH, iid: 3, action: "retryJob", args: [9] }],
          ["mr:update", { repoName: GH, iid: 3, title: "T" }],
          ["mr:create", { repoName: GH, sourceBranch: "feat", targetBranch: "main", title: "T" }],
          ["discussions:reply", { repoName: GH, iid: 3, discussionId: "d1", body: "b" }],
          ["mr:note-update", { repoName: GH, iid: 3, noteId: 1, body: "b" }],
          ["mr:comment-inline", { repoName: GH, iid: 3, body: "b", path: "a.ts", line: 1 }],
          ["mr:comment", { repoName: GH, iid: 3, body: "b" }],
          ["mr:review-submit", { repoName: GH, iid: 3, outcome: "comment", summary: "s", comments: [], replies: [] }],
          ["discussions:resolve", { repoName: GH, iid: 3, discussionId: "d1", resolved: true }],
        ]);
      });

      test("a repoName naming another repo is refused with no daemon call", async () => {
        setKvValue(REPO_INDEX_NS, GH, "/repos/ghapp");
        setKvValue(REPO_INDEX_NS, APP, "/repos/app");
        const calls = fakeDaemon();
        const res = await mcpTools().find((t) => t.name === "mr_approve")!.handler({ repoName: APP, mrUrl: PR }, {} as NodeJS.ProcessEnv);
        expect(res.error).toBe(`repoName resolves to ${APP} but mrUrl names ${GH}; pass one of them, or make them agree`);
        expect(calls).toEqual([]);
      });

      test("mr_rebase takes a GitHub PR URL, with or without wait, as its target", async () => {
        setKvValue(REPO_INDEX_NS, GH, "/repos/ghapp");
        const calls = fakeDaemon((cmd) => (cmd === "mr:get" ? { ok: true, data: { mr: { sha: calls.length > 2 ? "new" : "old" } } } : { ok: true }));
        const rebase = mcpTools().find((t) => t.name === "mr_rebase")!;
        expect((await rebase.handler({ mrUrl: PR }, {} as NodeJS.ProcessEnv)).ok).toBe(true);
        expect(await rebase.handler({ mrUrl: PR, wait: true, maxWaitSeconds: 1 }, {} as NodeJS.ProcessEnv)).toEqual({ ok: true, body: { status: "rebased", sha: "new", previousSha: "old" } });
        expect(calls.map((c) => [c.cmd, c.payload])).toEqual([
          ["mr:action", { repoName: GH, iid: 3, action: "rebase", args: [] }],
          ["mr:get", { repoName: GH, iid: 3 }],
          ["mr:action", { repoName: GH, iid: 3, action: "rebase", args: [] }],
          ["mr:get", { repoName: GH, iid: 3 }],
        ]);
      });

      test("descriptions say GitLab only exactly where the tool still is", () => {
        const describe = (name: string) => mcpTools().find((t) => t.name === name)!.description;
        for (const name of ["mr_approve", "mr_ready", "mr_retry", "mr_update", "mr_create", "mr_merge", "mr_rebase", "mr_reply_thread", "mr_update_note", "mr_comment_inline", "mr_comment", "mr_review_submit", "mr_resolve_thread"]) {
          expect(describe(name), name).not.toContain("GitLab only");
          expect(describe(name), name).toContain("github.com/<owner>/<repo>/pull/<number>");
        }
        expect(describe("mr_upload")).toStartWith("GitLab only.");
      });
    });

    test("every MR-level write tool offers repoName, iid and mrUrl with none required; mr_create offers repoName and mrUrl", () => {
      for (const name of ["mr_reply_thread", "mr_update_note", "mr_comment_inline", "mr_comment", "mr_update", "mr_approve", "mr_resolve_thread", "mr_ready", "mr_retry", "mr_rebase", "mr_merge"]) {
        const schema = mcpTools().find((t) => t.name === name)!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
        expect(Object.keys(schema.properties), name).toEqual(expect.arrayContaining(["repoName", "iid", "mrUrl"]));
        expect(schema.required ?? [], name).not.toContain("repoName");
        expect(schema.required ?? [], name).not.toContain("iid");
      }
      const create = mcpTools().find((t) => t.name === "mr_create")!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
      expect(Object.keys(create.properties)).toEqual(expect.arrayContaining(["repoName", "mrUrl"]));
      expect(create.properties.iid).toBeUndefined();
      expect(create.required).not.toContain("repoName");
    });
  });

  describe("mr_update_note", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    test("forwards repoName, iid, noteId and body to mr:note-update", async () => {
      const sent: Array<{ command: string; payload: unknown }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (command: string, payload: unknown) => {
          sent.push({ command, payload });
          return { ok: true, data: { noteId: 55 } };
        },
      }));
      const tool = mcpTools().find((t) => t.name === "mr_update_note")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, noteId: 55, body: "edited" }, {} as NodeJS.ProcessEnv);
      expect(sent).toEqual([{ command: "mr:note-update", payload: { repoName: "remote:x", iid: 7, noteId: 55, body: "edited" } }]);
      expect(res.ok).toBe(true);
    });

    test("requires noteId and body", async () => {
      const tool = mcpTools().find((t) => t.name === "mr_update_note")!;
      expect((await tool.handler({ repoName: "remote:x", iid: 7, body: "x" }, {} as NodeJS.ProcessEnv)).error).toBe('"noteId" is required');
      expect((await tool.handler({ repoName: "remote:x", iid: 7, noteId: 5 }, {} as NodeJS.ProcessEnv)).error).toBe('"body" is required');
    });
  });

  describe("mr_reply_thread result", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function fakeDaemon(reply: () => unknown) {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async () => reply(),
      }));
    }

    const note = (id: number, body: string) => ({ id, body, author: { id: "u", username: "a", name: "A", avatarUrl: "" }, createdAt: "t", system: false, type: "DiscussionNote", resolvable: true, resolved: false, position: null });

    test("returns the daemon's posted note id, not the thread's last note, and never the whole discussion list", async () => {
      fakeDaemon(() => ({
        ok: true,
        data: {
          fetchedAt: 1,
          noteId: 3,
          discussions: [
            { id: "other", resolvable: true, resolved: false, notes: [note(1, "unrelated")] },
            { id: "d1", resolvable: true, resolved: false, notes: [note(2, "original"), note(3, "my reply"), note(4, "someone else, a moment later")] },
          ],
        },
      }));
      const tool = mcpTools().find((t) => t.name === "mr_reply_thread")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, discussionId: "d1", body: "my reply" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { discussionId: "d1", noteId: 3, resolved: false } });
    });

    test("a thread missing from the refreshed list still reports the posted note id", async () => {
      fakeDaemon(() => ({ ok: true, data: { fetchedAt: 1, noteId: 9, discussions: [] } }));
      const tool = mcpTools().find((t) => t.name === "mr_reply_thread")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, discussionId: "d1", body: "x" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { discussionId: "d1", noteId: 9, resolved: null } });
    });

    test("a daemon error passes through explained", async () => {
      fakeDaemon(() => ({ ok: false, error: "repo-unknown" }));
      const tool = mcpTools().find((t) => t.name === "mr_reply_thread")!;
      const res = await tool.handler({ repoName: "remote:x", iid: 7, discussionId: "d1", body: "x" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("unknown repo");
    });
  });

  describe("mr_update", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function fakeDaemon(reply: () => unknown = () => ({ ok: true, data: { iid: 7, url: "u", applied: ["title"] } })) {
      const calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply();
        },
      }));
      return calls;
    }

    const T = { repoName: "remote:x", iid: 7 };

    test("schema offers the target props and the five fields, requires none, forbids extras", () => {
      const schema = mcpTools().find((t) => t.name === "mr_update")!.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> };
      expect(schema.required ?? []).toEqual([]);
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["addLabels", "description", "iid", "mrUrl", "removeLabels", "repoName", "squash", "title"]);
    });

    test("sends mr:update with only the given fields and the write timeout", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_update")!;
      const res = await tool.handler({ ...T, title: "T", addLabels: ["a"], squash: false }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { iid: 7, url: "u", applied: ["title"] } });
      expect(calls).toEqual([{ cmd: "mr:update", payload: { ...T, title: "T", addLabels: ["a"], squash: false }, timeoutMs: MR_WRITE_TIMEOUT_MS }]);
    });

    test("refuses no field, only empty label arrays, a string squash, and non-array labels before calling the daemon", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_update")!;
      const nothing = 'nothing to update; pass at least one of "title", "description", "addLabels", "removeLabels" or "squash"';
      expect((await tool.handler({ ...T }, {} as NodeJS.ProcessEnv)).error).toBe(nothing);
      expect((await tool.handler({ ...T, addLabels: [], removeLabels: [] }, {} as NodeJS.ProcessEnv)).error).toBe(nothing);
      expect((await tool.handler({ ...T, squash: "true" }, {} as NodeJS.ProcessEnv)).error).toBe('"squash" must be a boolean');
      expect((await tool.handler({ ...T, addLabels: "a" }, {} as NodeJS.ProcessEnv)).error).toBe('"addLabels" must be an array of strings');
      expect((await tool.handler({ ...T, removeLabels: [1] }, {} as NodeJS.ProcessEnv)).error).toBe('"removeLabels" must be an array of strings');
      expect(calls).toEqual([]);
    });

    test("a timed-out mr_update says the write may still land and what to check", async () => {
      fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: The operation timed out." }));
      const tool = mcpTools().find((t) => t.name === "mr_update")!;
      const res = await tool.handler({ ...T, title: "T" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toContain("may still land");
      expect(res.error).toContain("title, labels and squash");
    });

    test("a partial-failure error from the daemon passes through verbatim", async () => {
      fakeDaemon(() => ({ ok: false, error: "title landed; squash did not: GitLab returned 403 Forbidden; retrying with only the failed fields is safe" }));
      const tool = mcpTools().find((t) => t.name === "mr_update")!;
      const res = await tool.handler({ ...T, title: "T", squash: true }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe("title landed; squash did not: GitLab returned 403 Forbidden; retrying with only the failed fields is safe");
    });
  });

  describe("mr_upload", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function fakeDaemon(reply: () => unknown = () => ({ ok: true, data: { url: "https://gitlab.example.com/-/project/9/uploads/a/x.png", markdown: "![x](/uploads/a/x.png)" } })) {
      const calls: Array<{ cmd: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
          calls.push({ cmd, payload, timeoutMs: opts?.timeoutMs });
          return reply();
        },
      }));
      return calls;
    }

    test("schema requires nothing, offers path, paths, repoName and mrUrl, has no iid, forbids extras", () => {
      const schema = mcpTools().find((t) => t.name === "mr_upload")!.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> };
      expect(schema.required ?? []).toEqual([]);
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["mrUrl", "path", "paths", "repoName", "runId"]);
    });

    test("runId rides the payload only when given, and a non-string runId is refused before the daemon", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      await tool.handler({ repoName: "remote:x", path: "/tmp/shot.png", runId: "run-1" }, {} as NodeJS.ProcessEnv);
      expect(calls[0]!.payload).toEqual({ repoName: "remote:x", path: "/tmp/shot.png", runId: "run-1" });
      const bad = await tool.handler({ repoName: "remote:x", path: "/tmp/shot.png", runId: 5 }, {} as NodeJS.ProcessEnv);
      expect(bad.ok).toBe(false);
      expect(calls.length).toBe(1);
    });

    test("description tells a pipeline to pass runId for evidence", () => {
      expect(mcpTools().find((t) => t.name === "mr_upload")!.description).toContain("Pass runId when the file is a pipeline run's evidence");
    });

    test("sends mr:upload with the resolved repo, the path and the 120s timeout, and returns url and markdown", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      const res = await tool.handler({ repoName: "remote:x", path: "/tmp/shot.png" }, {} as NodeJS.ProcessEnv);
      expect(res).toEqual({ ok: true, body: { url: "https://gitlab.example.com/-/project/9/uploads/a/x.png", markdown: "![x](/uploads/a/x.png)" } });
      expect(calls).toEqual([{ cmd: "mr:upload", payload: { repoName: "remote:x", path: "/tmp/shot.png" }, timeoutMs: 120_000 }]);
    });

    test("refuses a missing path and a missing target before calling the daemon", async () => {
      const calls = fakeDaemon();
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      expect((await tool.handler({ repoName: "remote:x" }, {} as NodeJS.ProcessEnv)).error).toBe('"path" is required');
      expect((await tool.handler({ repoName: "remote:x", path: null }, {} as NodeJS.ProcessEnv)).error).toBe('"path" is required');
      expect((await tool.handler({ path: "/tmp/shot.png" }, {} as NodeJS.ProcessEnv)).error).toBe('pass "repoName" or "mrUrl"');
      expect(calls).toEqual([]);
    });

    test("a daemon refusal passes through verbatim", async () => {
      fakeDaemon(() => ({ ok: false, error: "file bytes do not match a .png signature" }));
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      const res = await tool.handler({ repoName: "remote:x", path: "/tmp/shot.png" }, {} as NodeJS.ProcessEnv);
      expect(res.error).toBe("file bytes do not match a .png signature");
    });

    test("a timed-out upload says retrying is safe, not that it may double-post", async () => {
      fakeDaemon(() => ({ ok: false, error: "rt daemon unreachable at /x.sock: The operation timed out." }));
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      const res = await tool.handler({ repoName: "remote:x", path: "/tmp/shot.png" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("retrying is safe");
      expect(res.error).not.toContain("before retrying");
    });

    test("description says GitLab only and names the allowed roots and types", () => {
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      expect(tool.description.startsWith("GitLab only.")).toBe(true);
      expect(tool.description).toContain("rt.mcp.uploadRoots");
      expect(tool.description).toContain("~/.mattstack/work/<run id>/evidence/");
      expect(tool.description).toContain("~/.mattstack/evidence/");
      expect(tool.description).toContain("png");
      expect(tool.description).toContain("50 MB");
    });

    describe("paths", () => {
      const env = {} as NodeJS.ProcessEnv;
      const upload = () => mcpTools().find((t) => t.name === "mr_upload")!;

      test("both path and paths is refused before the daemon", async () => {
        const calls = fakeDaemon();
        const res = await upload().handler({ repoName: "remote:x", path: "/tmp/a.png", paths: ["/tmp/b.png"] }, env);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("not both");
        expect(calls).toEqual([]);
      });

      test("zero and twenty-one paths are refused", async () => {
        const calls = fakeDaemon();
        const none = await upload().handler({ repoName: "remote:x", paths: [] }, env);
        const many = await upload().handler({ repoName: "remote:x", paths: Array.from({ length: 21 }, (_, i) => `/tmp/s${i}.png`) }, env);
        expect(none.ok).toBe(false);
        expect(many.ok).toBe(false);
        expect(calls).toEqual([]);
      });

      test("a relative entry is refused and named", async () => {
        const calls = fakeDaemon();
        const res = await upload().handler({ repoName: "remote:x", paths: ["/tmp/a.png", "rel/b.png"] }, env);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("rel/b.png");
        expect(calls).toEqual([]);
      });

      test("a github.com target is refused with the shared refusal", async () => {
        const calls = fakeDaemon();
        const res = await upload().handler({ repoName: "github.com/acme/web", paths: ["/tmp/a.png"] }, env);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("GitLab only: mr_upload does not speak GitHub");
        expect(res.error).toContain("evidence_attach");
        expect(calls).toEqual([]);
      });

      test("the single-path form refuses a github.com mrUrl, a github.com repoName and a label resolving to a GitHub repo, before the daemon", async () => {
        setKvValue(REPO_INDEX_NS, "remote:github.com%2Facme%2Fghapp", "/repos/ghapp");
        const calls = fakeDaemon();
        for (const target of [{ mrUrl: "https://github.com/acme/app/pull/3" }, { repoName: "github.com/acme/web" }, { repoName: "ghapp" }]) {
          const res = await upload().handler({ ...target, path: "/tmp/a.png" }, env);
          expect(res.ok).toBe(false);
          expect(res.error).toContain("GitLab only: mr_upload does not speak GitHub");
          expect(res.error).toContain("evidence_attach");
        }
        expect(calls).toEqual([]);
      });

      test("uploads in order, reports each item, and a timeout carries the hint without a retry", async () => {
        let n = 0;
        const calls = fakeDaemon(() => {
          n += 1;
          if (n === 2) return { ok: false, error: "rt daemon unreachable: The operation timed out." };
          return { ok: true, data: { url: `https://gitlab.example.com/u/${n}.png`, markdown: `![${n}](/u/${n}.png)` } };
        });
        const res = await upload().handler({ repoName: "remote:x", paths: ["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"], runId: "run-1" }, env);
        expect(res.ok).toBe(true);
        const results = (res.body as { results: Array<Record<string, unknown>> }).results;
        expect(results.map((r) => r.path)).toEqual(["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"]);
        expect(results.map((r) => r.ok)).toEqual([true, false, true]);
        expect(String(results[1]!.error)).toContain("retrying is safe");
        expect(results[0]).toEqual({ path: "/tmp/a.png", ok: true, url: "https://gitlab.example.com/u/1.png", markdown: "![1](/u/1.png)" });
        expect(calls.map((c) => c.payload)).toEqual([
          { repoName: "remote:x", path: "/tmp/a.png", runId: "run-1" },
          { repoName: "remote:x", path: "/tmp/b.png", runId: "run-1" },
          { repoName: "remote:x", path: "/tmp/c.png", runId: "run-1" },
        ]);
      });
    });

    test("a missing file named timeout-error.png does not trigger the retry hint", async () => {
      fakeDaemon(() => ({ ok: false, error: "file not found" }));
      const tool = mcpTools().find((t) => t.name === "mr_upload")!;
      const res = await tool.handler({ repoName: "remote:x", path: "/tmp/timeout-error.png" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toBe("file not found");
      expect(res.error).not.toContain("retrying is safe");
    });
  });

  describe("mr_map", () => {
    test("roster contains mr_map", () => {
      expect(mcpTools().map((t) => t.name)).toContain("mr_map");
    });

    test("schema takes repoName, mrUrl, the legacy repo and author, and forbids extras", () => {
      const tool = mcpTools().find((t) => t.name === "mr_map")!;
      const schema = tool.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> };
      expect(schema.required).toBeUndefined();
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["author", "mrUrl", "repo", "repoName"]);
    });
  });

  describe("herd_gates without a reachable daemon", () => {
    let originalHome: string | undefined;
    let originalSock: string | undefined;

    beforeEach(() => {
      originalHome = process.env.HOME;
      originalSock = process.env.RT_DAEMON_SOCK;
      process.env.HOME = mkdtempSync(join(tmpdir(), "rt-mcp-herd-test-"));
      delete process.env.RT_DAEMON_SOCK;
    });

    afterEach(() => {
      process.env.HOME = originalHome;
      if (originalSock !== undefined) process.env.RT_DAEMON_SOCK = originalSock;
    });

    test("surfaces the daemon's own error instead of the ambiguous-herd message", async () => {
      const tool = mcpTools().find((t) => t.name === "herd_gates")!;
      const res = await tool.handler({}, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("rt daemon unreachable");
    });
  });

  describe("gate_list", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    test("schema includes cursor property for pagination", () => {
      const tool = mcpTools().find((t) => t.name === "gate_list")!;
      const schema = tool.inputSchema as { properties?: Record<string, unknown> };
      expect(schema.properties?.cursor).toEqual({ type: "number" });
    });

    test("description mentions continuation contract", () => {
      const tool = mcpTools().find((t) => t.name === "gate_list")!;
      const hasReference = tool.description.includes("cursor") || tool.description.includes("paging") || tool.description.includes("continuation");
      expect(hasReference).toBe(true);
    });

    test("forwards cursor to the payload", async () => {
      let capturedPayload: Record<string, unknown> | undefined;
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string, payload: Record<string, unknown>) => {
          if (cmd === "gate:list") {
            capturedPayload = payload;
            return { ok: true, data: { gates: [], cursor: 42 } };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_list")!;
      const res = await tool.handler({ cursor: 10, limit: 5 }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(true);
      expect(capturedPayload?.cursor).toBe(10);
      expect(capturedPayload?.limit).toBe(5);
    });
  });

  describe("gate_answer rejection sentences", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    test("owned-by rejection maps to ownership sentence", async () => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string) => {
          if (cmd === "gate:answer") {
            return { ok: false, error: "owned-by", owner: "alice" };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_answer")!;
      const res = await tool.handler({ id: "g1", answers: { q1: "yes" } }, { CLAUDE_CODE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("gate g1 is owned by alice");
      expect(res.error).toContain("override: true");
    });

    test("owned-by rejection without owner defaults to unknown", async () => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string) => {
          if (cmd === "gate:answer") {
            return { ok: false, error: "owned-by" };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_answer")!;
      const res = await tool.handler({ id: "g1", answers: { q1: "yes" } }, { CLAUDE_CODE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("owned by unknown");
    });

    test("gate-closed rejection with reason and supersededBy", async () => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string) => {
          if (cmd === "gate:answer") {
            return { ok: false, error: "gate-closed", reason: "already answered", supersededBy: "g2" };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_answer")!;
      const res = await tool.handler({ id: "g1", answers: { q1: "yes" } }, { CLAUDE_CODE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("gate g1 is closed (already answered)");
      expect(res.error).toContain("superseded by g2");
    });

    test("gate-closed rejection without supersededBy", async () => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string) => {
          if (cmd === "gate:answer") {
            return { ok: false, error: "gate-closed", reason: "expired" };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_answer")!;
      const res = await tool.handler({ id: "g1", answers: { q1: "yes" } }, { CLAUDE_CODE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("gate g1 is closed (expired)");
      expect(res.error).not.toContain("superseded");
    });

    test("gate-closed rejection without reason defaults to closed", async () => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (cmd: string) => {
          if (cmd === "gate:answer") {
            return { ok: false, error: "gate-closed" };
          }
          throw new Error(`unexpected rtCommand("${cmd}")`);
        },
      }));
      const tool = mcpTools().find((t) => t.name === "gate_answer")!;
      const res = await tool.handler({ id: "g1", answers: { q1: "yes" } }, { CLAUDE_CODE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("gate g1 is closed (closed)");
    });
  });

  describe("mr_merge", () => {
    afterEach(() => {
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: realRtCommand }));
    });

    function mergeFake(readBack: () => unknown, action: () => unknown = () => ({ ok: true })): Array<{ name: string; payload: any }> {
      const calls: Array<{ name: string; payload: any }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({
        ...realTransport,
        rtCommand: async (name: string, payload: unknown) => {
          calls.push({ name, payload });
          if (name === "mr:action") return action();
          if (name === "project-mrs:read") return readBack();
          throw new Error(`unexpected rtCommand("${name}")`);
        },
      }));
      return calls;
    }
    const cacheWith = (fields: Record<string, unknown>) => ({
      ok: true,
      data: {
        mrs: {
          k: { pr: { iid: 4, state: "opened", autoMergeEnabled: false, mergeError: null, ...fields }, fetchedAt: 1 },
          other: { pr: { iid: 5, state: "merged", autoMergeEnabled: true, mergeError: null }, fetchedAt: 1 },
        },
        listSyncedAt: 1,
        source: "mutation",
        syncedAt: 1,
      },
    });
    const run = (input: Record<string, unknown>) => mcpTools().find((t) => t.name === "mr_merge")!.handler({ repoName: ID, iid: 4, ...input }, {} as NodeJS.ProcessEnv);

    test("merge now sends glance's input, reads the MR back and returns merged: true when it merged", async () => {
      const calls = mergeFake(() => cacheWith({ state: "merged" }));
      const res = await run({ squash: true, removeSourceBranch: true });
      expect(res).toEqual({ ok: true, body: { merged: true } });
      expect(calls[0]!.payload).toMatchObject({ action: "merge", iid: 4, args: [{ squash: true, shouldRemoveSourceBranch: true }] });
      expect(calls[1]).toEqual({ name: "project-mrs:read", payload: { repoName: ID } });
      expect(calls).toHaveLength(2);
    });

    test("merge now on an MR still open after the request returns verified: false with its state", async () => {
      mergeFake(() => cacheWith({ state: "opened", autoMergeEnabled: true }));
      expect(await run({})).toEqual({ ok: true, body: { requested: "merge", verified: false, state: "opened" } });
    });

    test("whenPipelineSucceeds read back with autoMergeEnabled returns autoMerge: true", async () => {
      const calls = mergeFake(() => cacheWith({ autoMergeEnabled: true }));
      const res = await run({ whenPipelineSucceeds: true });
      expect(res).toEqual({ ok: true, body: { autoMerge: true } });
      expect(calls[0]!.payload).toMatchObject({ action: "setAutoMerge", args: [] });
      expect(calls[1]).toEqual({ name: "project-mrs:read", payload: { repoName: ID } });
    });

    test("whenPipelineSucceeds read back merged returns merged: true", async () => {
      mergeFake(() => cacheWith({ state: "merged", autoMergeEnabled: false }));
      expect(await run({ whenPipelineSucceeds: true })).toEqual({ ok: true, body: { merged: true } });
    });

    test("a mergeError on the read-back MR becomes an error carrying its text", async () => {
      for (const input of [{}, { whenPipelineSucceeds: true }]) {
        mergeFake(() => cacheWith({ mergeError: "Merge request is not mergeable" }));
        const res = await run(input);
        expect(res.ok).toBe(false);
        expect(res.error).toContain("Merge request is not mergeable");
      }
    });

    test("a failed read-back gives verified: false, not success and not an error", async () => {
      mergeFake(() => ({ ok: false, error: "daemon not running" }));
      expect(await run({ whenPipelineSucceeds: true })).toEqual({ ok: true, body: { requested: "autoMerge", verified: false } });
      mergeFake(() => ({ ok: false, error: "daemon not running" }));
      expect(await run({})).toEqual({ ok: true, body: { requested: "merge", verified: false } });
    });

    test("an MR missing from the cache gives verified: false", async () => {
      mergeFake(() => ({ ok: true, data: { mrs: { other: { pr: { iid: 5, state: "merged", autoMergeEnabled: true, mergeError: null }, fetchedAt: 1 } }, listSyncedAt: 1, source: "mutation", syncedAt: 1 } }));
      expect(await run({ whenPipelineSucceeds: true })).toEqual({ ok: true, body: { requested: "autoMerge", verified: false } });
    });

    test("a timed-out mr:action keeps the landing hint and skips the read-back", async () => {
      const calls = mergeFake(() => cacheWith({ state: "merged" }), () => ({ ok: false, error: "request timed out" }));
      const res = await run({});
      expect(res.ok).toBe(false);
      expect(res.error).toContain("the write may still land");
      expect(calls.map((c) => c.name)).toEqual(["mr:action"]);
    });

    test("expectedHeadSha pins a GitLab merge to that head", async () => {
      const sha = "b".repeat(40);
      const calls = mergeFake(() => cacheWith({ state: "merged" }));
      expect(await run({ expectedHeadSha: sha })).toEqual({ ok: true, body: { merged: true } });
      expect(calls[0]!.payload).toMatchObject({ action: "merge", args: [{ sha }] });
    });

    test("expectedHeadSha must be a full sha, and cannot pin auto-merge, with no daemon call", async () => {
      const calls: Array<{ name: string; payload: any }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: async (name: string, payload: unknown) => { calls.push({ name, payload }); return { ok: true, data: {} }; } }));
      const short = await run({ expectedHeadSha: "abc123" });
      expect(short.ok).toBe(false);
      expect(short.error).toContain("expectedHeadSha");
      const auto = await run({ expectedHeadSha: "c".repeat(40), whenPipelineSucceeds: true });
      expect(auto.ok).toBe(false);
      expect(auto.error).toContain("expectedHeadSha");
      expect(calls).toEqual([]);
    });

    test("mr_merge refuses a non-boolean squash", async () => {
      const tool = mcpTools().find((t) => t.name === "mr_merge")!;
      const res = await tool.handler({ repoName: ID, iid: 4, squash: "yes" }, {} as NodeJS.ProcessEnv);
      expect(res.ok).toBe(false);
    });

    test("mr_merge refuses whenPipelineSucceeds combined with squash or removeSourceBranch, with no daemon call", async () => {
      const calls: Array<{ name: string; payload: any }> = [];
      mock.module("../../../packages/rt-client/src/transport.ts", () => ({ ...realTransport, rtCommand: async (name: string, payload: unknown) => { calls.push({ name, payload }); return { ok: true, data: {} }; } }));
      const tool = mcpTools().find((t) => t.name === "mr_merge")!;
      const withSquash = await tool.handler({ repoName: ID, iid: 4, whenPipelineSucceeds: true, squash: true }, {} as NodeJS.ProcessEnv);
      const withRemove = await tool.handler({ repoName: ID, iid: 4, whenPipelineSucceeds: true, removeSourceBranch: false }, {} as NodeJS.ProcessEnv);
      expect(withSquash.ok).toBe(false);
      expect(withSquash.error).toContain("auto-merge");
      expect(withSquash.error).toContain("project's merge settings");
      expect(withSquash.error).toContain("squash");
      expect(withSquash.error).toContain("removeSourceBranch");
      expect(withRemove.ok).toBe(false);
      expect(calls).toEqual([]);
    });
  });
});

describe("chat helpers", () => {
  test("requireChatHandle reads only the env session's file", async () => {
    const { requireChatHandle } = await import("../shared.ts");
    const seen: Array<string | undefined> = [];
    const read = (id: string | undefined) => { seen.push(id); return id === "s1" ? { sessionId: "s1", handle: "ann", baseHandle: "ann", signedInAt: 1 } : null; };
    expect(await requireChatHandle({ CLAUDE_CODE_SESSION_ID: "s1" } as NodeJS.ProcessEnv, read)).toEqual({ handle: "ann", name: "ann", sessionId: "s1" });
    expect("error" in (await requireChatHandle({} as NodeJS.ProcessEnv, read))).toBe(true);
    expect(seen).toEqual(["s1", undefined]);
  });

  test("checkChatName matches the daemon's name rule", async () => {
    const { checkChatName } = await import("../shared.ts");
    expect(checkChatName("room", "build-1.x_y")).toBeUndefined();
    for (const bad of ["Build", "a b", "", "a/b", 7]) expect(checkChatName("room", bad), String(bad)).toContain('"room"');
  });
});
