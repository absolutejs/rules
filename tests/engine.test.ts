import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearRulesHealthLog,
  createRulesHealthChecks,
  type RulesHealthCheckName,
} from "../src/health";
import {
  createMemoryRuleStore,
  createRuleEngine,
  defineRuleVocabulary,
  type RuleFirePolicy,
  type StoredRule,
} from "../src/index";

const vocabulary = defineRuleVocabulary({
  actions: {
    draft_followup: {
      capability: "outbound",
      label: "Draft a follow-up",
      paramsHelp: "none",
    },
  },
  triggers: { no_reply: { label: "No reply", paramsHelp: "none" } },
});

const rule = (id: string): StoredRule<"no_reply", "draft_followup"> => ({
  action: "draft_followup",
  actionParams: {},
  autoSend: true,
  enabled: true,
  guidance: null,
  id,
  ownerId: "owner",
  trigger: "no_reply",
  triggerParams: {},
});

const policy: RuleFirePolicy = {
  canAutoSend: () => true,
  canUseAction: () => true,
  cooldownDays: 4,
  killSwitch: false,
  maxAutoPerDay: 10,
  maxFiringsPerDay: 10,
};

const occurrence = (entityId: string) => ({
  context: "no reply in 4 days",
  entityId,
  trigger: "no_reply" as const,
});

const run = async (name: RulesHealthCheckName) => {
  const check = createRulesHealthChecks({ graceMs: 0 }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);
  return check.check();
};

beforeEach(clearRulesHealthLog);

describe("the engine", () => {
  test("fires once per entity within the cooldown, and records it", async () => {
    const store = createMemoryRuleStore([rule("r1")]);
    const sent: string[] = [];
    const engine = createRuleEngine({
      executeAction: async (_rule, event) => {
        sent.push(event.entityId);
        return "drafted";
      },
      store,
      vocabulary,
    });
    expect(await engine.fire("owner", occurrence("m1"), policy)).toEqual([
      "drafted",
    ]);
    expect(await engine.fire("owner", occurrence("m1"), policy)).toEqual([
      "skipped:cooldown",
    ]);
    expect(sent).toEqual(["m1"]);
    expect(store.firings).toHaveLength(1);
    expect((await run("rules_ledger")).status).toBe("pass");
  });

  test("a firing the ledger refuses is not repeated, and is written later", async () => {
    const memory = createMemoryRuleStore([rule("r1")]);
    let ledgerDown = true;
    const seen: unknown[] = [];
    const sent: string[] = [];
    const engine = createRuleEngine({
      executeAction: async (_rule, event) => {
        sent.push(event.entityId);
        return "sent";
      },
      onError: (error, context) => seen.push([context.stage, error]),
      store: {
        ...memory,
        recordFiring: async (input) => {
          if (ledgerDown)
            throw Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            });
          await memory.recordFiring(input);
        },
      },
      vocabulary,
    });
    expect(await engine.fire("owner", occurrence("m1"), policy)).toEqual([
      "sent",
    ]);
    // Before, the refusal was swallowed and this sent the same thing again.
    expect(await engine.fire("owner", occurrence("m1"), policy)).toEqual([
      "skipped:cooldown",
    ]);
    expect(sent).toEqual(["m1"]);
    expect(seen).toHaveLength(2);
    expect(await run("rules_ledger")).toMatchObject({
      observed: { unrecorded: 1 },
      status: "warn",
    });
    ledgerDown = false;
    await engine.fire("owner", occurrence("m2"), policy);
    expect(memory.firings.map((firing) => firing.entityId)).toEqual([
      "m1",
      "m2",
    ]);
    expect((await run("rules_ledger")).observed).not.toHaveProperty(
      "unrecorded",
    );
  });

  test("unrecorded firings still count toward the daily caps", async () => {
    const memory = createMemoryRuleStore([rule("r1")]);
    let actions = 0;
    const engine = createRuleEngine({
      executeAction: async () => {
        actions += 1;
        return "sent";
      },
      store: {
        ...memory,
        recordFiring: () => Promise.reject(new Error("ledger down")),
      },
      vocabulary,
    });
    const capped = { ...policy, maxFiringsPerDay: 2 };
    for (const entity of ["a", "b", "c"])
      await engine.fire("owner", occurrence(entity), capped);
    expect(actions).toBe(2);
    expect(await engine.fire("owner", occurrence("d"), capped)).toEqual([
      "skipped:daily-cap",
    ]);
  });

  test("an action that throws is told and counted, and fails after three", async () => {
    const seen: unknown[] = [];
    const engine = createRuleEngine({
      executeAction: async () => {
        throw new Error("mailer down");
      },
      onError: (error, context) => {
        seen.push(context);
        throw new Error("the hook itself is broken");
      },
      store: createMemoryRuleStore([rule("r1")]),
      vocabulary,
    });
    for (const entity of ["a", "b"])
      expect(await engine.fire("owner", occurrence(entity), policy)).toEqual([
        "skipped:error",
      ]);
    expect((await run("rules_actions")).status).toBe("warn");
    await engine.fire("owner", occurrence("c"), policy);
    expect(await run("rules_actions")).toMatchObject({
      message: "A rule's action failed 3 times in a row",
      observed: { failing: ["draft_followup"] },
      status: "fail",
    });
    expect(seen[0]).toEqual({
      action: "draft_followup",
      ruleId: "r1",
      stage: "action",
    });
  });

  test("a host's own skip is neither a success nor a failure", async () => {
    const engine = createRuleEngine({
      executeAction: async () => "skipped:no-contact",
      store: createMemoryRuleStore([rule("r1")]),
      vocabulary,
    });
    expect(await engine.fire("owner", occurrence("a"), policy)).toEqual([
      "skipped:no-contact",
    ]);
    expect((await run("rules_actions")).observed).toMatchObject({
      failures: 0,
      successes: 0,
    });
  });

  test("a store with a refused password fails at once", async () => {
    const memory = createMemoryRuleStore([rule("r1")]);
    const engine = createRuleEngine({
      executeAction: async () => "sent",
      store: {
        ...memory,
        listEnabledRules: () =>
          Promise.reject(
            Object.assign(new Error("password authentication failed"), {
              code: "28P01",
            }),
          ),
      },
      vocabulary,
    });
    await expect(
      engine.fire("owner", occurrence("a"), policy),
    ).rejects.toThrow();
    expect(await run("rules_store")).toMatchObject({
      message: "The rule store failed: it refuses the app's credentials",
      status: "fail",
    });
  });

  test("the kill switch fires nothing", async () => {
    const engine = createRuleEngine({
      executeAction: async () => "sent",
      store: createMemoryRuleStore([rule("r1")]),
      vocabulary,
    });
    expect(
      await engine.fire("owner", occurrence("a"), {
        ...policy,
        killSwitch: true,
      }),
    ).toEqual([]);
  });
});
