/**
 * One zod schema per composite settings key: the value a reader receives.
 * Authoring only: the lock file generated from this is what runs. Objects
 * are loose unless a reader rejects unknown properties. Display metadata
 * (labels, placeholders) rides on .meta() into the JSON Schema.
 */

import { z } from "zod";
import { NOTIFICATION_EVENT_KEYS } from "./notification-events.ts";

const snapshot = { enabled: z.boolean(), debounceSec: z.number(), pushDelaySec: z.number(), janitorThresholdHours: z.number(), janitorIntervalMin: z.number() };

const stringMap = z.record(z.string(), z.string());

const soundId = z.string().regex(/^(original|none|sober\/10[1-4]|macos\/[^/]+|custom\/[^/]+)$/);

const role = z.looseObject({
  pool: z.array(z.union([z.number(), z.looseObject({ from: z.number(), to: z.number() })])).optional(),
  fixedPort: z.number().optional(),
  needs: z.array(z.string()).optional(),
  preserveEnv: z.array(z.string()).optional(),
  env: stringMap.optional(),
  hook: z.string().optional(),
  failClosed: z.boolean().optional(),
});

const interceptMatch = z.looseObject({
  cwdGlob: z.string(),
  role: z.string(),
  argPattern: z.string().optional(),
  argInject: z.looseObject({ afterArg: z.string(), template: z.string(), skipIfArgPresent: z.string() }).optional(),
});

const cronTrigger = z.looseObject({
  name: z.string().min(1),
  event: z.string().min(1),
  run: z.array(z.string()).min(1),
  tool: z.string().min(1).optional().meta({
    description: "The name of a bundled tool. When set, the daemon runs that tool from the app that is running, and run holds its arguments.",
  }),
  repoName: z.string().optional(),
  debounceMs: z.number().positive().optional(),
});

// Any mode string names its repo: a mode other than live/poll is the local
// opt-out that blocks team-declared tracking, and unknown cache names are dropped.
const trackingEntry = z.union([
  z.string(),
  z.looseObject({
    mode: z.string(),
    caches: z.array(z.string()).optional(),
    projectMrsWindowDays: z.number().optional(),
  }),
]);

const presetEntry = z.looseObject({
  packageRelPath: z.string(),
  packageLabel: z.string(),
  script: z.string(),
  variationName: z.string().optional(),
  command: z.string().optional(),
});

const oauthRule = z.union([
  z.looseObject({ mode: z.literal("off") }),
  z.looseObject({ mode: z.literal("emails"), emails: z.array(z.string()).min(1) }),
  z.looseObject({ mode: z.literal("domains"), domains: z.array(z.string()).min(1) }),
]);

// board's turn.ts owns these lists. `default` only tells the settings editor
// what an absent list reads as; the board reader applies it, never the store.
const AUTHOR_SIGNALS = ["threads", "changesRequested", "conflicts", "rebase", "ciFailing", "readyToMerge"] as const;
const REVIEWER_SIGNALS = ["assigned", "approvalReset", "repliedThreads"] as const;
// board's ready.ts owns these lists, as with the turn signals above.
const READY_SIGNALS = ["label", "slackPost", "reviewers", "notDraft"] as const;
// A JsonLogic subset: strict objects so a typo or any other operator is
// refused, not read as false. Unrolled to a fixed depth rather than recursive:
// a recursive schema becomes a $ref in the lock, which the lock's schema
// walkers (sample values, zod rebuild, diff, form shapes) cannot follow.
const READY_RULE_DEPTH = 4;
const readyRuleAt = (depth: number): z.ZodType =>
  depth === 0
    ? z.enum(READY_SIGNALS)
    : z.union([
        z.enum(READY_SIGNALS),
        z.strictObject({ and: z.array(readyRuleAt(depth - 1)).min(1).meta({ title: "All of" }) }),
        z.strictObject({ or: z.array(readyRuleAt(depth - 1)).min(1).meta({ title: "Any of" }) }),
      ]);
const readyRule = readyRuleAt(READY_RULE_DEPTH);
const nonEmptyNames = z.array(z.string().min(1)).min(1);
const readyKind = <K extends string>(kind: K) => z.literal(kind).meta({ title: "Action" });

// Mirrors board's own loader (parseTabs), which refuses to start on a tab
// list these rules would reject.
const tab = z.looseObject({
  id: z.string().min(1).meta({
    title: "Id",
    description: "Stable id the board's URL and per-tab state key on; unique across tabs.",
    slugFrom: "label",
  }),
  label: z.string().min(1).meta({ title: "Label", placeholder: "Web reviews" }),
  source: z
    .discriminatedUnion("kind", [
      z.looseObject({
        kind: z.literal("codeowners").meta({ title: "CODEOWNERS section" }),
        section: z.string().min(1).meta({
          title: "Section",
          description: "A CODEOWNERS section header, matched exactly. A new section's MRs show once rt has backfilled it.",
          placeholder: "CODEOWNERS section",
          suggest: "codeowners-sections",
        }),
        excludeMembers: z.boolean().optional().meta({
          title: "Hide roster authors",
          description: "Leave out MRs by roster members, who have their own tab.",
          // Board reads a missing value as false; a tab added here starts on.
          initial: true,
        }),
      }),
      z.looseObject({ kind: z.literal("authors").meta({ title: "Team roster" }) }),
    ])
    .meta({ title: "Shows" }),
  slackChannel: z.string().optional().meta({ title: "Slack channel", description: "Only for a tab that watches a channel other than your team's code owners channel." }),
  reviewSkill: z.string().optional().meta({ title: "Review skill", placeholder: "inherits the repo's review skill" }),
  pack: z.string().optional().meta({ title: "Pack", placeholder: "inherits your team's pack" }),
  dimEmpty: z.boolean().optional().meta({
    title: "Fade people with nothing here",
    description: "Fade roster members with no MRs on this tab. Unset, every tab but a team roster one fades them.",
  }),
});

// Older rt seeded bare repo names; gitq reads { path, name? } and refuses a name, which the 2026-10-11 import rewrites.

const sdmResourceEntry = z.looseObject({
  label: z.string().optional(),
  tier: z.string().optional(),
  production: z.boolean().optional(),
  reasonSuggestion: z.string().optional(),
  db: z.looseObject({ database: z.string().optional(), schema: z.string().optional(), user: z.string().optional() }).optional(),
});

export const SCHEMAS = {
  "rt.roles": z.record(z.string(), role),
  "rt.intercepts": z.array(z.looseObject({ command: z.string().min(1), matches: z.array(interceptMatch) })),
  "rt.worktrees": z.looseObject({
    onDeck: z.number().optional(),
    ready: z.array(z.looseObject({ run: z.string(), when: z.string().optional() })).optional(),
    namePool: z.array(z.string()).optional(),
    root: z.string().optional(),
    branchFormat: z.string().optional(),
    staleClaimDays: z.number().optional(),
    junk: z.array(z.string()).optional(),
  }),
  "rt.ignoredMrs": z.looseObject({ targetBranches: z.array(z.string()).optional(), authors: z.array(z.string()).optional() }),
  "rt.repoIdentityOverrides": stringMap.meta({ labels: { key: "remote URL", value: "identity" } }),
  "rt.repoRoots": z.array(z.string()),
  "rt.notifications": z.looseObject(Object.fromEntries(NOTIFICATION_EVENT_KEYS.map((k) => [k, z.boolean().optional()]))),
  "rt.notify.eventBridges": z.array(
    z.looseObject({
      pattern: z.string(),
      category: z.string(),
      title: z.string(),
      message: z.string(),
      subjectPrefix: z.string().optional(),
      url: z.string().optional(),
      owner: z.literal("human").optional(),
      surface: z.string().optional(),
    }),
  ),
  "rt.notify.usageLimits": z.looseObject({
    thresholds: z.array(z.number().min(1).max(100)).meta({ title: "Thresholds", description: "Percentages of a limit that notify, e.g. [80, 95]" }),
    accounts: z.record(z.string(), z.array(z.number().min(1).max(100)))
      .meta({ title: "Per-account thresholds", description: "Keyed by account email or org UUID" })
      .optional(),
    hint: z.string().meta({ title: "Hint", description: "Appended to every usage notification" }).optional(),
  }),
  "rt.notify.sounds": z.looseObject({
    neutral: soundId.meta({ title: "Neutral", description: "Comments, rebases, mentions" }),
    positive: soundId.meta({ title: "Positive", description: "Passed, approved, merged" }),
    warning: soundId.meta({ title: "Warning", description: "Failed, conflicts, errors" }),
  }).partial(),
  "rt.cron": z.looseObject({ triggers: z.array(cronTrigger).optional() }),
  "rt.repoTracking": z.record(z.string(), trackingEntry),
  "rt.workspacePrefs": z.looseObject({
    editors: stringMap.optional(),
    workspaces: stringMap.optional(),
    defaultEditor: z.string().optional(),
    entries: stringMap.optional(),
  }),
  "rt.homeSnapshot": z.looseObject(snapshot),
  "rt.teamSnapshot": z.looseObject({ ...snapshot, pullIntervalSec: z.number() }),
  "rt.sync": z.looseObject({
    autoResolve: z.array(
      z.looseObject({
        glob: z.union([z.string(), z.array(z.string())]),
        strategy: z.enum(["theirs", "ours"]).optional(),
        postResolve: z.array(z.string()).optional(),
      }),
    ).optional(),
  }),
  "rt.branchNaming": z.looseObject({ template: z.string().optional() }),
  "rt.linearKey": z.union([z.literal("linearApiKey"), z.string().regex(/^linearApiKey\.[A-Za-z0-9_-]+$/)]),
  "rt.variations": z.record(z.string(), z.array(z.looseObject({ name: z.string(), command: z.string() }))),
  "rt.presets": z.record(z.string(), z.looseObject({ entries: z.array(presetEntry) })),
  "rt.dopplerTemplate": z.array(z.looseObject({ path: z.string(), project: z.string(), config: z.string() })),
  "rt.worktreeApp": z.looseObject({ enabled: z.boolean().optional(), killProcesses: z.boolean().optional(), claudeHook: z.enum(["installed", "declined"]).optional() }),
  "sdm.resources": z.record(z.string(), sdmResourceEntry).meta({ labels: { key: "resource", value: "override" } }),
  "sdm.carriers": z.record(z.string(), z.looseObject({ label: z.string() })).meta({ labels: { key: "tenant tag", value: "carrier" } }),
  "rt.gitStatus": z.looseObject({ sweep: z.boolean(), sweepIntervalSec: z.number(), fetchIntervalSec: z.number() }),
  "rt.hooks": z.looseObject({ enabled: z.boolean().optional(), hooks: z.record(z.string(), z.boolean()).optional() }),
  "rt.check": z.looseObject({
    command: z.string().min(1).optional().meta({ title: "Command", description: "Run from the tree root by the shell; exit 0 is green" }),
    // A timer past 2^31-1 ms overflows and fires at once, which reads as a false timeout.
    timeoutSeconds: z.number().int().positive().max(2_147_483).optional().meta({ title: "Timeout (seconds)", description: "A run past this posts error and refuses the push; default 600" }),
  }),
  "rt.trustedBrowserOrigins": z.array(z.string()),
  "rt.mcp.uploadRoots": z.array(z.string()),
  "rt.picker.hidden": z.array(z.string()),
  "rt.integrations": z.looseObject({ forgeHost: z.string().optional() }),
  "mattstack.integrations": z.looseObject({
    // A team scaffolded from a remote rt does not recognize as a forge stores forge: null.
    forge: z.looseObject({ host: z.string(), provider: z.enum(["github", "gitlab"]) }).nullable().optional(),
    linear: z.looseObject({ workspace: z.string().optional() }).optional(),
    slack: z.looseObject({ clientId: z.string().optional(), appId: z.string().optional(), channel: z.string().optional(), callbackPort: z.number().optional() }).optional(),
  }),
  "mattstack.tracking": z.looseObject({ repos: z.record(z.string(), z.looseObject({ caches: z.array(z.string()).optional() })).optional() }),
  "setup.waived": z.array(z.string()),
  "mattstack.roster": z.array(
    z.looseObject({ username: z.string(), name: z.string().optional(), agePublicKey: z.string().optional(), teams: z.array(z.string()).optional() }),
  ),
  "mattstack.directory": z.looseObject({
    teams: z
      .record(
        z.string(),
        z.looseObject({
          linear: z
            .looseObject({
              team: z.string().min(1).optional().meta({ title: "Linear team key", description: "The team's own Linear key, e.g. ACME.", placeholder: "ACME" }),
            })
            .optional()
            .meta({ title: "Linear", description: "The team's Linear team." }),
          slack: z
            .looseObject({
              codeOwnersChannel: z.string().min(1).optional().meta({
                title: "Code owners channel",
                description: "Where other teams ask this team for code owner review. A CODEOWNERS section naming this channel belongs to this team.",
                placeholder: "pod-acme",
              }),
              channels: z
                .array(
                  z.looseObject({
                    name: z.string().min(1).meta({ title: "Channel", description: "Slack channel name, no #." }),
                    kind: z.string().min(1).meta({ title: "Kind", description: "What the channel is for. The board reads review; teams may add their own kinds." }),
                  }),
                )
                .optional()
                .meta({ title: "Other channels" }),
            })
            .optional()
            .meta({ title: "Slack", description: "The team's Slack channels: its code owners channel and any others, each with a kind." }),
          github: z
            .looseObject({
              team: z.string().min(1).optional().meta({ title: "GitHub team", description: "Match this team to its CODEOWNERS entry", placeholder: "@acme/web" }),
            })
            .optional()
            .meta({ title: "GitHub", description: "The team's GitHub team." }),
        }),
      )
      .optional()
      .meta({ title: "Teams", description: "One entry per team, keyed by team name. A name matching a team folder is that mattstack team." }),
  }),
  "mattstack.org": z.looseObject({
    owners: z.array(z.string()).optional(),
    admins: z.array(z.string()),
    teams: z.record(z.string(), z.looseObject({ owners: z.array(z.string()) })),
  }),
  "claude.marketplaces": z.array(z.string()),
  "claude.plugins": z.array(z.string()),
  "superpowers.execution": z.enum(["native-with-reviews", "subagent-driven", "native", "ask"]).meta({ title: "Plan execution", description: "How Claude runs a superpowers plan once it is ready: Native with reviews, subagent-driven, Native, or ask each time." }),
  "deck.apps": z.record(
    z.string(),
    z.looseObject({
      published: z.boolean().optional(),
      publicFollowsOverride: z.boolean().optional(),
      passwordHash: z.string().optional(),
      passwordVersion: z.number().optional(),
      override: z.looseObject({ devPort: z.number(), basePort: z.number() }).optional(),
    }),
  ),
  "deck.access": z.record(z.string(), oauthRule),
  // deck writes null for a cleared field and reads null as "none".
  "deck.platform": z.looseObject({
    publicDomain: z.string().nullable().optional(),
    legacyPrefixes: z.array(z.string()).optional(),
    tunnel: z.looseObject({ name: z.string(), uuid: z.string() }).nullable().optional(),
    railway: z.looseObject({ projectId: z.string(), environmentId: z.string() }).nullable().optional(),
  }),
  "board.projects": z.array(z.string()),
  "board.botUsernames": z.array(z.string()),
  "board.ticketPrefixes": z.array(z.string()),
  "board.slack": z.looseObject({
    reviewKind: z.string().optional(),
    singleTemplate: z.string().optional(),
    multiHeader: z.string().optional(),
    multiItem: z.string().optional(),
    ownerPrefix: z.string().optional().meta({
      title: "Code owner prefix",
      description: "Put before posts in other teams' code owner channels. {sections} names the sections asked; MR placeholders like {title} work too.",
    }),
    autoResolveIntervalMinutes: z.number().optional(),
    emoji: z.looseObject({
      looking: z.string().optional().meta({ placeholder: "eyes" }),
      commented: z.string().optional().meta({ placeholder: "speech_balloon" }),
      approved: z.string().optional().meta({ placeholder: "white_check_mark" }),
    }).optional(),
    emojiAliases: z.looseObject({
      looking: z.array(z.string()).optional().meta({ title: "Also counts as looking" }),
      commented: z.array(z.string()).optional().meta({ title: "Also counts as commented" }),
      approved: z.array(z.string()).optional().meta({ title: "Also counts as approved" }),
    }).optional().meta({ title: "Other teams' emoji", description: "Emoji other channels use for the same marks, e.g. mr-approved for approved." }),
  }),
  "board.tabs": z.array(tab).min(1).meta({ uniqueBy: "id" }),
  "board.workspaces": z.looseObject({ reviews: z.string().optional(), responds: z.string().optional(), doctors: z.string().optional(), mrs: z.string().optional() }),
  "board.flockCommands": z.array(z.object({
    label: z.string().meta({ title: "Label", description: "What the menu row says." }),
    command: z.string().meta({ title: "Command", description: "Shell command run in the MR or PR's worktree." }),
    icon: z
      .enum(["rt", "cd", "folder", "branch", "play", "pulse", "shell", "agent", "refresh", "file", "note"])
      .optional()
      .meta({ title: "Icon", description: "The row's icon; a prompt chevron when left out." }),
  })),
  "board.hiddenMembers": z.array(z.string()),
  "board.turn": z.looseObject({
    author: z.array(z.enum(AUTHOR_SIGNALS)).optional().meta({
      title: "Author's turn",
      labels: {
        threads: "Unanswered comments",
        changesRequested: "Changes requested",
        conflicts: "Merge conflicts",
        rebase: "Needs a rebase",
        ciFailing: "CI failing",
        readyToMerge: "Approved, ready to merge",
      },
      default: [...AUTHOR_SIGNALS],
    }),
    reviewer: z.array(z.enum(REVIEWER_SIGNALS)).optional().meta({
      title: "Reviewer's turn",
      labels: {
        assigned: "Assigned and haven't finished",
        approvalReset: "A push reset my approval",
        repliedThreads: "The author answered my comment",
      },
      default: [...REVIEWER_SIGNALS],
    }),
  }),
  "board.ready": z.looseObject({
    signals: z.array(z.enum(READY_SIGNALS)).optional().meta({
      title: "Counts as ready",
      labels: {
        label: "Ready label on the MR",
        slackPost: "Posted in the team channel",
        reviewers: "Reviewers assigned",
        notDraft: "Out of draft",
      },
      default: ["slackPost"],
    }),
    rule: readyRule.optional().meta({
      title: "Ready rule",
      description: 'A JsonLogic rule over the signals, such as {"and": ["notDraft", {"or": ["label", "slackPost"]}]}. When set, it decides ready instead of the signals list. Nests up to four levels.',
    }),
  }),
  "board.readyActions": z.array(z.discriminatedUnion("kind", [
    z.looseObject({ kind: readyKind("clearDraft") }),
    // GitLab takes labels as one comma-separated string, so a comma would split a name.
    z.looseObject({ kind: readyKind("label"), names: z.array(z.string().min(1).regex(/^[^,]+$/)).min(1).meta({ title: "Labels", description: "Label names to add to the MR." }) }),
    z.looseObject({ kind: readyKind("slack") }),
    z.looseObject({ kind: readyKind("reviewers"), usernames: nonEmptyNames.meta({ title: "Reviewers", description: "Forge usernames to assign as reviewers." }) }),
    z.looseObject({ kind: readyKind("githubTeam"), slug: z.string().min(1).meta({ title: "Team", description: "GitHub team slug to request review from." }) }),
    z.looseObject({ kind: readyKind("notifyPeers") }),
  ]).meta({
    title: "Ready action",
    labels: {
      clearDraft: "Clear draft",
      label: "Add label",
      slack: "Post to team channel",
      reviewers: "Assign reviewers",
      githubTeam: "Request a GitHub team",
      notifyPeers: "Notify mattstack teammates",
    },
  })).meta({ title: "Ready actions" }),
  "board.triage": z.looseObject({
    enabled: z.boolean().optional(),
    cooldownMinutes: z.number().optional(),
    dailyAttemptBudget: z.number().optional(),
    notify: z.enum(["rt", "badge-only"]).optional(),
    tier: z.enum(["api", "checkout"]).optional(),
    fixClasses: z.looseObject({
      retryFlake: z.boolean().optional(), inheritedNoteDraft: z.boolean().optional(), cleanApiRebase: z.boolean().optional(),
      mechanicalLint: z.boolean().optional(), codeFix: z.boolean().optional(),
    }).optional(),
  }),
  "board.reReview": z.looseObject({ enabled: z.boolean().optional() }),
  "board.peerAsksAlwaysAllow": z.array(z.string()),
  "board.peerAsks": z.looseObject({ enabled: z.boolean().optional() }),
  "board.codeowners": z.looseObject({
    slack: z.looseObject({ fromSectionName: z.boolean().optional() }).optional(),
  }),
  "board.cwds": z.looseObject({ review: z.string().optional(), respond: z.string().optional(), doctor: z.string().optional() }),
  "ci.triage.realPatterns": z.array(z.string()),
  "ci.triage.infraPatterns": z.array(z.string()),
  "ci.triage.noisyJobs": z.array(z.string()),
  "boxscore.projects": z.array(z.string()),
  "boxscore.linearDoneStates": z.array(z.string()),
  "boxscore.sizeBand": z.looseObject({ tooSmall: z.number().optional(), tooLarge: z.number().optional() }),
  "boxscore.excludeFilePatterns": z.array(z.string()),
  "boxscore.ignoredMrs": z.array(z.string()),
  "boxscore.botPatterns": z.array(z.string()),
  "boxscore.hiddenMembers": z.array(z.string()),
  "boxscore.roles": z
    .record(z.string(), z.enum(["team", "self"]))
    .meta({ labels: { key: "member", value: "role" } }),
  "gitq.workSlots": z.looseObject({ workSlotLocation: z.string().optional(), maxWorkSlots: z.number().optional() }),
  "gitq.forges": z.record(
    z.string(),
    z.looseObject({ provider: z.enum(["gitlab", "github"]), baseUrl: z.string().optional(), tokenEnv: z.string().optional() }),
  ).meta({ labels: { key: "host", value: "forge" } }),
  "rt.skills.disableModelInvocation": z
    .record(z.string(), z.array(z.string()))
    .meta({ title: "Model invocation disabled", description: "Skills with model invocation disabled, by pack.", labels: { key: "pack", value: "skills" } }),
  "chat.humanHandle": z.string().regex(/^[a-z0-9._-]*$/),
  "chat.displayName": z.string().min(1),
  "mattstack.colorScheme": z.enum(["auto", "light", "dark"]),
  "chat.slackSupport.defaultRepo": z.string().min(1),
  "chat.slackSupport.trigger": z.string().regex(/\S/),
  "support.enabled": z.boolean(),
  "support.host": z.string().regex(/\S/),
  "support.acceptRequests": z.boolean(),
  "rt.gates.kitForm": z.boolean(),
  "mattstack.autoUpdate": z.boolean(),
  "rt.work.gateMode": z.enum(["chatty", "normal", "quiet", "yolo"]),
  "rt.work.gateModeShadow": z.boolean(),
  "review.rereviewRounds": z.number().int().min(0).max(9),
  "agent.persona": z.looseObject({
    name: z.string().regex(/\S/).meta({ title: "Name", description: "What the agent calls itself in every Slack message." }),
    emoji: z.string().regex(/\S/).meta({ title: "Emoji", description: "Shown beside the name in the prefix of every Slack message." }),
  }),
} satisfies Record<string, z.ZodType>;

export type Value<K extends keyof typeof SCHEMAS> = z.infer<(typeof SCHEMAS)[K]>;
