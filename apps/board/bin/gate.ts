import {
  gateAnswer as facilityGateAnswer,
  gateAsk as facilityGateAsk,
  gateWait as facilityGateWait,
  gateClose,
  getRun,
} from '@mattstack/rt-client';
import {
  GATE_REFUSED_EXIT,
  GateRefused,
} from '../src/gates/review-post-check.ts';
import {
  gateAnswer,
  gateOpen,
  gateWait,
  parseWaitMaxMs,
  readGateOpenFile,
  type GateVerbIo,
} from '../src/gates/verbs.ts';

const io: GateVerbIo = {
  gateClose,
  gateAsk: payload =>
    facilityGateAsk(
      payload,
      payload.kind === 'respond-plan' && payload.meta?.boardResponseId
        ? { timeoutMs: 60_000 }
        : {}
    ),
  gateWait: facilityGateWait,
  gateAnswer: facilityGateAnswer,
  getRun: runId => getRun(runId),
  now: () => Date.now(),
};

/** Reads a `--flag value` pair out of argv; `--flag=value` also works. */
function flag(argv: string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

const [verb, statePath, ...rest] = process.argv.slice(2);
const responseId = flag(rest, '--response-id');

try {
  if (verb === 'open') {
    const kind = flag(rest, '--kind');
    const openFile = flag(rest, '--open-file');
    const inline = flag(rest, '--questions');
    if (
      !statePath ||
      !kind ||
      (openFile === undefined) === (inline === undefined) ||
      (openFile !== undefined && flag(rest, '--context') !== undefined)
    )
      throw new Error(
        'usage: gate open <state> --kind <k> (--questions <json> [--context <text>] | --open-file <path>) [--plain-reason <text>] [--no-run-reason <text>]'
      );
    const { questionsJson, context } = openFile
      ? readGateOpenFile(openFile)
      : { questionsJson: inline!, context: flag(rest, '--context') };
    const result = await gateOpen(statePath, kind, questionsJson, io, {
      context,
      worktree: process.cwd(),
      responseId,
      plainReason: flag(rest, '--plain-reason'),
      noRunReason: flag(rest, '--no-run-reason'),
    });
    console.log(JSON.stringify(result));
  } else if (verb === 'wait') {
    if (!statePath) throw new Error('usage: gate wait <state> [--max-ms <n>]');
    const result = await gateWait(statePath, io, parseWaitMaxMs(rest), {
      sessionId: process.env.CLAUDE_CODE_SESSION_ID,
      responseId,
    });
    // "pending" is its own line so the caller re-runs; an answered result
    // keeps the historical shape (no status field) the wrapper parses.
    if (result.status === 'pending') {
      console.log(JSON.stringify({ status: 'pending' }));
    } else {
      console.log(
        JSON.stringify({
          answers: result.answers,
          by: result.by,
          answeredAt: result.answeredAt,
        })
      );
    }
  } else if (verb === 'answer') {
    const answers = flag(rest, '--answers');
    const by = flag(rest, '--by');
    if (!statePath || !answers || by !== 'pane')
      throw new Error('usage: gate answer <state> --answers <json> --by pane');
    const result = await gateAnswer(statePath, answers, 'pane', io, responseId);
    // A CAS-lost pane answer is a defined outcome, not a failure -- print the
    // winning row's answer so the wrapper can proceed on it, and still exit 0.
    if (result.conflict) {
      console.log(
        JSON.stringify({
          answers: result.answers,
          by: result.by,
          answeredAt: result.answeredAt,
        })
      );
    }
  } else {
    throw new Error(`usage: gate <open|wait|answer> <state> ...`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(err instanceof GateRefused ? GATE_REFUSED_EXIT : 1);
}
