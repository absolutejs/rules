import {
  recordRulesFailure,
  recordRulesSuccess,
  setUnrecordedFirings,
  watchRulesCalls,
} from "./healthLog";
import type { RuleStore, StoredRule } from "./store";
import type { RuleSignal, RuleVocabulary } from "./vocabulary";

/**
 * The firing engine: evaluates one trigger occurrence against an owner's
 * enabled rules, enforcing the guardrails that make member automations safe
 * to leave unattended — per-entity cooldown (via the firing ledger), daily
 * firing + auto-execution caps, a kill switch, and the host's authoring
 * policy re-checked at FIRE time (a rule authored under an older, looser
 * policy can't outrun a tightened one).
 *
 * The host supplies `executeAction`: given the rule and the occurrence, DO
 * the thing (queue a draft for approval, create a task, notify…) and return
 * an outcome string. Outcomes starting with "skipped" are not recorded, so
 * a skipped occurrence can retry later; anything else lands in the ledger
 * and counts toward the caps.
 *
 * A firing the ledger refuses has already happened. The engine keeps it and
 * counts it for cooldown and the caps in this process, and writes it on the
 * next `fire` (stamped then, so the cooldown runs a little long, never
 * short). Store calls, actions and the ledger are recorded for
 * `@absolutejs/rules/health`.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/* Firings kept for the ledger while it refuses them. Dropping one would let
 * its action repeat, so this is generous. */
const MAX_UNRECORDED = 10_000;

export type RuleEngineErrorContext = {
  /** "action": `executeAction` threw. "ledger": a firing couldn't be recorded. */
  stage: "action" | "ledger";
  ruleId: string;
  action: string;
};

export type RuleFireEvent<TTrigger extends string = string> = {
  trigger: TTrigger;
  /** Dedupe key for the occurrence (match id, task id, room+day…). */
  entityId: string;
  /** Short human context ("Brendan viewed your deal room twice today"). */
  context: string;
  /** Raw values the trigger's `matches` predicate checks params against. */
  signal?: RuleSignal;
};

export type RuleFirePolicy = {
  /** Master off switch — nothing fires while true. */
  killSwitch: boolean;
  /** Days a rule waits before re-firing for the SAME entity. */
  cooldownDays: number;
  /** Owner's recorded firings per day, all outcomes. */
  maxFiringsPerDay: number;
  /** Owner's auto-executions per day (the capped autopilot lane). */
  maxAutoPerDay: number;
  /** Authoring policy re-checked at fire time (host tier logic). */
  canUseAction: (action: string) => true | string;
  canAutoSend: (action: string) => true | string;
};

export type RuleExecuteOptions = {
  /** True when this firing may execute without a per-item approval. */
  autoSend: boolean;
  /** Human context from the occurrence. */
  context: string;
};

export type RuleEngine<
  TTrigger extends string = string,
  TAction extends string = string,
> = {
  /** Evaluate one occurrence. Returns the outcome per evaluated rule. */
  fire: (
    ownerId: string,
    event: RuleFireEvent<TTrigger>,
    policy: RuleFirePolicy,
  ) => Promise<string[]>;
};

export const createRuleEngine = <
  TTrigger extends string,
  TAction extends string,
>(options: {
  vocabulary: RuleVocabulary<TTrigger, TAction>;
  store: RuleStore<TTrigger, TAction>;
  executeAction: (
    rule: StoredRule<TTrigger, TAction>,
    event: RuleFireEvent<TTrigger>,
    execute: RuleExecuteOptions,
  ) => Promise<string>;
  /** Told about each action that threw and each firing the ledger refused,
   *  with the error, which is otherwise only counted. Hook failures are
   *  ignored. */
  onError?: (error: unknown, context: RuleEngineErrorContext) => void;
}): RuleEngine<TTrigger, TAction> => {
  const { executeAction, vocabulary } = options;
  const ledger = options.store;
  const store = watchRulesCalls("store", options.store, {
    skip: new Set(["recordFiring"]),
  });
  const self = {};

  type Firing = {
    action: string;
    firedAt: Date;
    input: Parameters<typeof ledger.recordFiring>[0];
  };
  const unrecorded: Firing[] = [];
  const noteUnrecorded = () => setUnrecordedFirings(self, unrecorded.length);

  const report = (error: unknown, context: RuleEngineErrorContext) => {
    try {
      options.onError?.(error, context);
    } catch {
      // A broken hook must not stop the engine.
    }
  };

  const write = async ({ action, input }: Firing) => {
    try {
      await ledger.recordFiring(input);
      recordRulesSuccess("ledger", "recordFiring");
      return true;
    } catch (error) {
      recordRulesFailure("ledger", "recordFiring", error);
      report(error, { action, ruleId: input.ruleId, stage: "ledger" });
      return false;
    }
  };

  /* Oldest first, stopping at the first refusal: the ledger is still down. */
  const writeUnrecorded = async () => {
    while (unrecorded.length > 0) {
      const [oldest] = unrecorded;
      if (!oldest || !(await write(oldest))) break;
      unrecorded.shift();
    }
    noteUnrecorded();
  };

  const startOfToday = () => {
    const now = new Date();

    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  };

  const evaluateRule = async (
    rule: StoredRule<TTrigger, TAction>,
    event: RuleFireEvent<TTrigger>,
    policy: RuleFirePolicy,
  ) => {
    const usable = policy.canUseAction(rule.action);
    if (usable !== true) return "skipped:policy";
    const definition = vocabulary.triggers[event.trigger];
    if (
      definition.matches &&
      !definition.matches(rule.triggerParams, event.signal ?? {})
    ) {
      return "skipped:params";
    }
    const cooldownSince = new Date(
      Date.now() - policy.cooldownDays * MS_PER_DAY,
    );
    const firedUnrecorded = unrecorded.some(
      ({ firedAt, input }) =>
        input.ruleId === rule.id &&
        input.entityId === event.entityId &&
        firedAt >= cooldownSince,
    );
    if (
      firedUnrecorded ||
      (await store.hasRecentFiring(rule.id, event.entityId, cooldownSince))
    ) {
      return "skipped:cooldown";
    }
    const today = startOfToday();
    const recorded = await store.countFirings(rule.ownerId, today);
    const waiting = unrecorded.filter(
      ({ firedAt, input }) =>
        input.ownerId === rule.ownerId && firedAt >= today,
    );
    const counts = {
      auto:
        recorded.auto + waiting.filter(({ input }) => input.autoSent).length,
      total: recorded.total + waiting.length,
    };
    if (counts.total >= policy.maxFiringsPerDay) {
      return "skipped:daily-cap";
    }
    const autoSend =
      rule.autoSend &&
      policy.canAutoSend(rule.action) === true &&
      counts.auto < policy.maxAutoPerDay;
    let outcome: string;
    try {
      outcome = await executeAction(rule, event, {
        autoSend,
        context: event.context,
      });
    } catch (error) {
      recordRulesFailure("action", rule.action, error);
      report(error, { action: rule.action, ruleId: rule.id, stage: "action" });
      return "skipped:error";
    }
    if (outcome.startsWith("skipped")) return outcome;
    recordRulesSuccess("action", rule.action);
    const firing: Firing = {
      action: rule.action,
      firedAt: new Date(),
      input: {
        autoSent: autoSend,
        entityId: event.entityId,
        outcome,
        ownerId: rule.ownerId,
        ruleId: rule.id,
      },
    };
    // Behind earlier refusals it waits its turn, so the ledger keeps order.
    if (unrecorded.length > 0 || !(await write(firing))) {
      unrecorded.push(firing);
      if (unrecorded.length > MAX_UNRECORDED) unrecorded.shift();
      noteUnrecorded();
    }

    return outcome;
  };

  return {
    fire: async (ownerId, event, policy) => {
      if (policy.killSwitch) return [];
      await writeUnrecorded();
      const rules = await store.listEnabledRules(ownerId, event.trigger);
      // Sequential on purpose: each evaluation reads the caps the
      // previous one may have consumed.
      return rules.reduce(async (prev: Promise<string[]>, rule) => {
        const outcomes = await prev;
        const outcome = await evaluateRule(rule, event, policy);

        return [...outcomes, outcome];
      }, Promise.resolve([]));
    },
  };
};
