import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { AgentSession, ExtensionRunner, VERSION } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "./pi-types";

type Submission = Readonly<{ version: 1; origin: "human"; sessionId: string; submissionId: string }>;
type PromptOptions = NonNullable<Parameters<AgentSessionLike["prompt"]>[1]>;
type Image = NonNullable<PromptOptions["images"]>[number];
type Trigger = { messageType: string; prompt?: string; images?: Image[] };

// Private Pi methods used only by this adapter, checked against the installed SDK version.
type Session = AgentSessionLike & {
  _isEmittingAgentSettled: boolean;
  _preparePrompt(text: string, options?: PromptOptions): Promise<Trigger | undefined>;
  _prepareRun(trigger: Trigger): Promise<unknown>;
  _startRun(trigger: Trigger, onStarted?: () => void): Promise<void>;
};
type Runner = { emitBeforeAgentStart(trigger: Trigger, options: unknown): Promise<unknown> };
type Opening = { proof: Submission; trigger: Trigger; text: string; images: Image[] };
type Scope = { grant?: { runner: Runner; opening: Opening }; opening?: Opening };

const STATE = Symbol.for("pi-web:human-submission-state:v1");
const READER = Symbol.for("pi-web:human-submission:v1");
const shared = globalThis as typeof globalThis & { [STATE]?: ReturnType<typeof makeState>; [READER]?: (sessionId: string) => Submission | undefined };

function makeState() {
  return {
    scope: new AsyncLocalStorage<Scope | undefined>(),
    options: new WeakMap<PromptOptions, Session>(),
    triggers: new WeakMap<Trigger, { session: Session; opening: Opening }>(),
    sessionPatches: new WeakMap<object, Pick<Session, "_preparePrompt" | "_prepareRun" | "_startRun">>(),
    runnerPatches: new WeakMap<object, Runner["emitBeforeAgentStart"]>(),
  };
}

// Routes, existing wrappers and newly reloaded extensions may come from different
// Next bundles. Keep one process reader and one async context. It exists even
// with pairing disabled or an unsupported SDK, in which case it reads unknown.
const state = shared[STATE] ??= makeState();
if (shared[READER] === undefined) {
  Object.defineProperty(shared, READER, {
    value: (sessionId: string) => {
      const opening = state.scope.getStore()?.opening;
      if (!opening || opening.proof.sessionId !== sessionId) return;
      const { trigger, proof, text, images } = opening;
      // Each hook gets a new event, but Pi shares its images with the trigger.
      // An earlier hook may have changed that array or the image objects in it.
      if (trigger.messageType === "user" && trigger.prompt === text && sameImages(images, trigger.images)) return proof;
    },
  });
}

function writableMethod(target: object, name: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  return descriptor?.writable === true && typeof descriptor.value === "function";
}

function sameImages(before: Image[], after: Image[] | undefined): boolean {
  if (after === undefined) return before.length === 0;
  return Array.isArray(after) && before.length === after.length && before.every((image, i) => (
    image.type === after[i]?.type && image.mimeType === after[i]?.mimeType && image.data === after[i]?.data
  ));
}

/** Install for all runs, not just paired ones: an inner run must mask an outer hook. */
export function installHumanSubmissionBridge(): void {
  if (VERSION !== "1.7.0") return;
  const session = AgentSession.prototype as unknown as Session;
  const runner = ExtensionRunner.prototype as unknown as Runner;
  if (!writableMethod(session, "_startRun") || !writableMethod(session, "_preparePrompt") || !writableMethod(session, "_prepareRun")
    || !writableMethod(runner, "emitBeforeAgentStart")) return;

  if (!state.runnerPatches.has(runner)) {
    const emit = runner.emitBeforeAgentStart;
    runner.emitBeforeAgentStart = function (trigger, options) {
      const parent = state.scope.getStore();
      const grant = parent?.grant;
      if (!parent || !grant || grant.runner !== this || grant.opening.trigger !== trigger || trigger.messageType !== "user") {
        return state.scope.run(undefined, () => emit.call(this, trigger, options));
      }
      delete parent.grant;
      const hook: Scope = { opening: grant.opening };
      return state.scope.run(hook, async () => {
        try {
          return await emit.call(this, trigger, options);
        } finally {
          // Async work a plugin leaves behind retains the scope, but loses access to the proof and input snapshot.
          delete hook.opening;
        }
      });
    };
    state.runnerPatches.set(runner, runner.emitBeforeAgentStart);
  }

  if (!state.sessionPatches.has(session)) {
    const startRun = session._startRun;
    session._startRun = function (trigger, onStarted) {
      // The model and tools run after _prepareRun returns. A nested run must
      // never pick up the approval of the outer hook that started it.
      return state.scope.run(undefined, () => startRun.call(this, trigger, onStarted));
    };
    const preparePrompt = session._preparePrompt;
    const prepareRun = session._prepareRun;
    session._preparePrompt = function (text, options) {
      return state.scope.run(undefined, async () => {
        const eligible = options && state.options.get(options) === this;
        if (eligible && options) state.options.delete(options);
        const images = eligible ? (options?.images ?? []).map(({ type, data, mimeType }) => ({ type, data, mimeType })) : [];
        const trigger = await preparePrompt.call(this, text, options);
        // Object identity carries the evidence. Equality only vetoes mutations
        // made to this same call by input plugins or prompt/template expansion.
        if (eligible && !this.isStreaming && !this.isCompacting
          && trigger?.messageType === "user" && trigger.prompt === text && sameImages(images, trigger.images)) {
          const proof: Submission = Object.freeze({
            version: 1, origin: "human", sessionId: this.sessionId, submissionId: randomUUID(),
          });
          state.triggers.set(trigger, { session: this, opening: { proof, trigger, text, images } });
        }
        return trigger;
      });
    };
    session._prepareRun = function (trigger) {
      const entry = state.triggers.get(trigger);
      state.triggers.delete(trigger);
      const scope: Scope = {};
      if (entry?.session === this && entry.opening.proof.sessionId === this.sessionId && trigger.messageType === "user") {
        scope.grant = { runner: this.extensionRunner as unknown as Runner, opening: entry.opening };
      }
      return state.scope.run(scope, async () => {
        try {
          return await prepareRun.call(this, trigger);
        } finally {
          delete scope.grant;
        }
      });
    };
    state.sessionPatches.set(session, {
      _startRun: session._startRun, _preparePrompt: session._preparePrompt, _prepareRun: session._prepareRun,
    });
  }
}

/** Attach one server-approved options object without writing any fields into it. */
export function markHumanPromptOptions(inner: AgentSessionLike, options: PromptOptions): void {
  if (VERSION !== "1.7.0" || Object.getPrototypeOf(inner) !== AgentSession.prototype) return;
  const session = inner as Session;
  // Pi can defer a prompt sent from agent_settled, even though isStreaming is false.
  if (session._isEmittingAgentSettled !== false || session.isStreaming || session.isCompacting) return;
  const patches = state.sessionPatches.get(AgentSession.prototype);
  const runner = inner.extensionRunner as unknown as Runner;
  if (!runner || typeof runner !== "object") return;
  if (!patches || session._startRun !== patches._startRun
    || session._preparePrompt !== patches._preparePrompt || session._prepareRun !== patches._prepareRun
    || Object.getPrototypeOf(runner) !== ExtensionRunner.prototype
    || runner.emitBeforeAgentStart !== state.runnerPatches.get(ExtensionRunner.prototype)) return;
  state.options.set(options, session);
}
