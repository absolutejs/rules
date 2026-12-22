/**
 * `@absolutejs/rules/health` — the health checks of standing automations, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createRulesHealthChecks() });
 *
 * Nothing to wire: `createRuleEngine` records each call to the rule store,
 * how each action went (an outcome starting with "skipped" is neither), and
 * each firing the ledger recorded or refused. Messages name store methods,
 * actions and outcome kinds only: never an owner, entity, rule or guidance.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  rulesCounts,
  unrecordedFirings,
  rulesHealthEvents,
  type RulesFailureKind,
  type RulesHealthEvent,
  type RulesHealthSeries,
} from "./healthLog";

export {
  clearRulesHealthLog,
  recordRulesFailure,
  recordRulesProblem,
  recordRulesSuccess,
  RULES_FAILURE,
  rulesFailure,
  rulesFailureKind,
  watchRulesCalls,
  type RulesFailureKind,
  type RulesHealthEvent,
  type RulesHealthSeries,
} from "./healthLog";

export type RulesHealthCheckName =
  | "rules_store"
  | "rules_actions"
  | "rules_ledger";

export type RulesHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly RulesHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<RulesHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/rules";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly RulesHealthEvent["kind"][] = ["credentials", "schema"];
const REASONS: Partial<Record<RulesFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly RulesHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly RulesHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createRulesHealthChecks = (options: RulesHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: RulesHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: RulesHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: RulesFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = rulesHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = rulesCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "rules_store",
    {
      impact: "partial_outage",
      summary:
        "The rule store fails, so rules don't fire: rules can't be read, and cooldowns and daily caps can't be checked. Refused credentials and missing tables fail at once.",
      title: "Automation storage",
    },
    () =>
      judge("store", {
        failed: "The rule store failed",
        working: "The rule store answers",
      }),
  );

  add(
    "rules_actions",
    {
      summary:
        "Actions that rules run keep throwing, so automations don't do what members set up. Each action is judged by itself.",
      title: "Automation actions",
    },
    () =>
      judge("action", {
        failed: "A rule's action failed",
        working: "Rules' actions run",
      }),
  );

  add(
    "rules_ledger",
    {
      impact: "partial_outage",
      summary:
        "The firing ledger refuses firings that already happened. This process still counts them for cooldowns and caps and writes them later, but other processes can't see them and may repeat their actions.",
      title: "Automation ledger",
    },
    () => {
      const result = judge("ledger", {
        failed: "Recording a firing failed",
        working: "Firings are recorded",
      });
      const waiting = unrecordedFirings();
      if (waiting === 0) return result;
      const observed = { ...result.observed, unrecorded: waiting };
      return result.status === "fail"
        ? { ...result, observed }
        : verdict(
            "warn",
            `${plural(waiting, "firing", "firings")} ran but aren't in the ledger yet, so another process could repeat ${waiting === 1 ? "it" : "them"}`,
            observed,
          );
    },
  );

  return checks;
};
