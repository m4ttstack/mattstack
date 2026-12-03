import singleFileVariant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';

export type RunLimits = { timeoutMs: number; memoryBytes: number };

export const DEFAULT_LIMITS: RunLimits = {
  timeoutMs: 50,
  memoryBytes: 16 * 1024 * 1024,
};

export type FailureKind = 'threw' | 'timeout' | 'memory' | 'load';

export type BatchResult =
  | { ok: true; values: unknown[] }
  | { ok: false; error: string; kind: FailureKind };

export type Sandbox = {
  runBatch(
    js: string,
    inputs: unknown[],
    ctx: unknown,
    limits?: RunLimits,
    /** Read-only globals team code sees, crossing as JSON. */
    globals?: Record<string, unknown>
  ): BatchResult;
};

const ERROR_CAP = 300;

let loading: Promise<Sandbox> | undefined;

// The single-file variant embeds its wasm, so a bundle needs no .wasm file
// beside it.
export function loadSandbox(): Promise<Sandbox> {
  // A failed load is not kept, so the next call tries again.
  loading ??= newQuickJSWASMModuleFromVariant(singleFileVariant)
    .then(sandboxOver)
    .catch((err: unknown) => {
      loading = undefined;
      throw err;
    });
  return loading;
}

function sandboxOver(module: QuickJSWASMModule): Sandbox {
  return {
    runBatch: (js, inputs, ctx, limits = DEFAULT_LIMITS, globals = {}) =>
      runBatch(module, js, inputs, ctx, limits, globals),
  };
}

export function capError(message: string): string {
  return message.length <= ERROR_CAP
    ? message
    : `${message.slice(0, ERROR_CAP - 3)}...`;
}

// Captured before team code loads, so the runner never calls a JSON that
// team code replaced.
const PRELUDE = `const __json = Object.freeze({ parse: JSON.parse, stringify: JSON.stringify });`;

const DEFINE_GLOBALS = `(() => {
  const values = __json.parse(__globals);
  for (const name of Object.keys(values))
    Object.defineProperty(globalThis, name, { value: values[name], writable: false, configurable: false });
})()`;

// The runner reads its inputs from globals set as strings, so host values
// cross only as JSON, and maps undefined to null so every value survives
// stringify in place. The host still checks the shape it gets back.
const RUN_SCRIPT = `(() => {
  const fn = exports.default;
  const inputs = __json.parse(__inputs);
  const ctx = __json.parse(__ctx);
  const out = new Array(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const value = fn(inputs[i], ctx);
    out[i] = value === undefined ? null : value;
  }
  return __json.stringify(out);
})()`;

function runBatch(
  module: QuickJSWASMModule,
  js: string,
  inputs: unknown[],
  ctx: unknown,
  limits: RunLimits,
  globals: Record<string, unknown>
): BatchResult {
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  const deadline = Date.now() + limits.timeoutMs;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() <= deadline) return false;
    interrupted = true;
    return true;
  });
  const vm = runtime.newContext();
  try {
    const classify = (
      handle: QuickJSHandle,
      fallback: FailureKind
    ): BatchResult => {
      let message: string;
      try {
        message = describeError(vm, handle);
      } finally {
        // dump disposes a promise handle itself. A handle left alive aborts
        // the runtime's teardown and takes the whole module with it.
        if (handle.alive) handle.dispose();
      }
      if (interrupted)
        return {
          ok: false,
          kind: 'timeout',
          error: capError(`Stopped after ${limits.timeoutMs} ms`),
        };
      if (/out of memory/i.test(message))
        return { ok: false, kind: 'memory', error: capError(message) };
      return { ok: false, kind: fallback, error: capError(message) };
    };

    const prelude = vm.evalCode(PRELUDE, 'prelude.js');
    if (prelude.error) return classify(prelude.error, 'load');
    prelude.value.dispose();
    const exportsHandle = vm.newObject();
    vm.setProp(vm.global, 'exports', exportsHandle);
    exportsHandle.dispose();
    setString(vm, '__globals', JSON.stringify(globals));
    const defined = vm.evalCode(DEFINE_GLOBALS, 'globals.js');
    if (defined.error) return classify(defined.error, 'load');
    defined.value.dispose();
    // A function scope, so team code's own top-level names never collide
    // with a global or the runner's.
    const loaded = vm.evalCode(
      `(function (exports) {${js}\n})(exports);`,
      'code.js'
    );
    if (loaded.error) return classify(loaded.error, 'load');
    loaded.value.dispose();

    const kind = vm.evalCode('typeof exports.default');
    if (kind.error) return classify(kind.error, 'load');
    const kindName = vm.getString(kind.value);
    kind.value.dispose();
    if (kindName !== 'function')
      return {
        ok: false,
        kind: 'load',
        error: 'The code has no default function',
      };

    setString(vm, '__inputs', JSON.stringify(inputs));
    setString(vm, '__ctx', JSON.stringify(ctx ?? null));
    const ran = vm.evalCode(RUN_SCRIPT, 'run.js');
    if (ran.error) return classify(ran.error, 'threw');
    const text =
      vm.typeof(ran.value) === 'string' ? vm.getString(ran.value) : null;
    ran.value.dispose();
    const values: unknown = text === null ? null : JSON.parse(text);
    if (!Array.isArray(values) || values.length !== inputs.length)
      return {
        ok: false,
        kind: 'threw',
        error: 'The code changed the sandbox so its results could not be read',
      };
    return { ok: true, values };
  } catch (err) {
    if (interrupted)
      return {
        ok: false,
        kind: 'timeout',
        error: capError(`Stopped after ${limits.timeoutMs} ms`),
      };
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind: /out of memory/i.test(message) ? 'memory' : 'threw',
      error: capError(message),
    };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

function setString(vm: QuickJSContext, name: string, value: string): void {
  const handle = vm.newString(value);
  vm.setProp(vm.global, name, handle);
  handle.dispose();
}

/** Never throws: team code chooses what it throws, and the host prints it. */
function describeError(vm: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const dumped = vm.dump(handle) as unknown;
    if (dumped && typeof dumped === 'object') {
      const { name, message } = dumped as { name?: unknown; message?: unknown };
      if (typeof message === 'string')
        return typeof name === 'string' && name
          ? `${name}: ${message}`
          : message;
    }
    return String(dumped);
  } catch {
    return 'threw a value that cannot be printed';
  }
}
