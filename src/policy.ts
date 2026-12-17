import { canonical, getPath, signature } from "./canonical.js";
import { ByroteError } from "./errors.js";
import type { Approval, ArgMatcher, Effect, Json, Policy, PolicyEffect, PolicyRule } from "./types.js";

export interface ToolCall {
  tool: string;
  args: Json;
  effect: Effect;
}

export interface PolicyContext {
  policy: Policy;
  /** Tools the workflow version was granted. Anything else is denied. Null outside a workflow (recording). */
  granted: ReadonlySet<string> | null;
  /** Rules pinned into the version. They can only tighten the host policy. */
  pinned?: PolicyRule[];
}

export type Decision =
  | { effect: "allow"; reason: string; permit: Permit }
  | { effect: "ask"; reason: string }
  | { effect: "deny"; reason: string };

/**
 * Proof that `authorize` said yes to one exact call. The transport refuses to talk to a
 * server without one. Permits are single-use and only this module can mint them.
 */
export class Permit {
  constructor(readonly sig: string) {}
}
const minted = new WeakSet<Permit>();

/** Consumes a permit. False if it was forged, reused, or issued for a different call. */
export function redeem(permit: Permit, tool: string, args: Json): boolean {
  return minted.delete(permit) && permit.sig === signature(tool, args);
}

const RANK: Record<PolicyEffect, number> = { allow: 0, ask: 1, deny: 2 };

/** Exactly "allow" or "ask", or else deny: a misspelled or missing effect must never let a call through. */
const effectOf = (value: unknown): PolicyEffect => (value === "allow" || value === "ask" ? value : "deny");

/** The single policy function. Every tool call, read or write, in every mode, comes through here. */
export function authorize(call: ToolCall, ctx: PolicyContext, approval?: Pick<Approval, "status" | "sig">): Decision {
  const verdict = evaluate(call, ctx);
  if (verdict.effect !== "allow" && verdict.effect !== "ask") return { effect: "deny", reason: verdict.reason };
  const sig = signature(call.tool, call.args);
  if (verdict.effect === "ask") {
    // A person approved one exact call; a different argument is a different call.
    const approved = approval?.status === "approved" && approval.sig === sig;
    if (!approved) return { effect: "ask", reason: verdict.reason };
  }
  const permit = new Permit(sig);
  minted.add(permit);
  return { effect: "allow", reason: verdict.reason, permit };
}

/** The decision without a permit: used to show an approver what each write will do. */
export function evaluate(call: ToolCall, ctx: PolicyContext): { effect: PolicyEffect; reason: string } {
  if (ctx.granted && !ctx.granted.has(call.tool)) {
    return { effect: "deny", reason: `${call.tool} is not in this version's permissions` };
  }
  const host = strictest(call, ctx.policy.rules) ?? {
    effect: effectOf(call.effect === "read" ? (ctx.policy.defaults?.read ?? "allow") : (ctx.policy.defaults?.write ?? "ask")),
    reason: `default for a ${call.effect}`,
  };
  const pinned = strictest(call, ctx.pinned ?? []);
  return pinned && RANK[pinned.effect] > RANK[host.effect] ? pinned : host;
}

function strictest(call: ToolCall, rules: PolicyRule[]): { effect: PolicyEffect; reason: string } | null {
  let found: { effect: PolicyEffect; rule: PolicyRule } | null = null;
  for (const rule of rules) {
    if (!globMatch(rule.tool, call.tool) || !argsMatch(rule, call.args)) continue;
    const effect = effectOf(rule.effect);
    if (!found || RANK[effect] > RANK[found.effect]) found = { effect, rule };
  }
  return found && { effect: found.effect, reason: found.rule.reason ?? `rule ${found.effect} ${found.rule.tool}` };
}

export function globMatch(pattern: string, name: string): boolean {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`).test(name);
}

function argsMatch(rule: PolicyRule, args: Json): boolean {
  return Object.entries(rule.args ?? {}).every(([path, expected]) => {
    const actual = getPath(args, path);
    if (isMatcher(expected)) return matches(expected, actual);
    return canonical(actual) === canonical(expected) && actual !== undefined;
  });
}

const MATCHER_KEYS = new Set(["equals", "in", "matches", "lt", "lte", "gt", "gte", "not"]);

function isMatcher(value: unknown): value is ArgMatcher {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0 || !entries.every(([key]) => MATCHER_KEYS.has(key))) return false;
  if ("not" in value && !isMatcher(value.not)) return false;
  return true;
}

function matches(m: ArgMatcher, actual: unknown): boolean {
  if (m.equals !== undefined && (actual === undefined || canonical(actual) !== canonical(m.equals))) return false;
  if (m.in && !m.in.some((item) => actual !== undefined && canonical(item) === canonical(actual))) return false;
  if (m.matches !== undefined && (typeof actual !== "string" || !new RegExp(m.matches).test(actual))) return false;
  if (m.not !== undefined && (actual === undefined || !isMatcher(m.not) || matches(m.not, actual))) return false;
  const bounds = [m.lt, m.lte, m.gt, m.gte];
  if (bounds.some((b) => b !== undefined)) {
    if (typeof actual !== "number") return false;
    if (m.lt !== undefined && !(actual < m.lt)) return false;
    if (m.lte !== undefined && !(actual <= m.lte)) return false;
    if (m.gt !== undefined && !(actual > m.gt)) return false;
    if (m.gte !== undefined && !(actual >= m.gte)) return false;
  }
  return true;
}

/**
 * Checks a policy before it is stored or used: every effect is allow, ask or deny, and every matcher key is known.
 * An error names the rule, so a typo is found when the policy is written, not when a call goes through.
 */
export function checkPolicy(policy: unknown, where = "policy"): void {
  const fail = (message: string): never => {
    throw new ByroteError("CONFIG", `${where}: ${message}`);
  };
  if (policy === undefined || policy === null) return;
  if (typeof policy !== "object" || Array.isArray(policy)) fail("must be an object with rules and defaults");
  const { rules, defaults, ...rest } = policy as Record<string, unknown>;
  for (const key of Object.keys(rest)) fail(`unknown key "${key}"; a policy has rules and defaults`);
  const effect = (value: unknown, at: string) => {
    if (value !== "allow" && value !== "ask" && value !== "deny") fail(`${at} has effect ${JSON.stringify(value) ?? "missing"}; use allow, ask or deny`);
  };
  if (defaults !== undefined) {
    if (typeof defaults !== "object" || defaults === null || Array.isArray(defaults)) fail("defaults must be an object with read and write");
    for (const [key, value] of Object.entries(defaults as Record<string, unknown>)) {
      if (key !== "read" && key !== "write") fail(`unknown default "${key}"; use read or write`);
      effect(value, `the default for ${key}`);
    }
  }
  if (rules === undefined) return;
  if (!Array.isArray(rules)) fail("rules must be a list");
  (rules as unknown[]).forEach((rule, index) => {
    const at = `rule ${index + 1}${rule && typeof rule === "object" && typeof (rule as PolicyRule).tool === "string" ? ` (${(rule as PolicyRule).tool})` : ""}`;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) fail(`${at} must be an object`);
    const { tool, effect: value, args, reason, ...extra } = rule as Record<string, unknown>;
    for (const key of Object.keys(extra)) fail(`${at} has an unknown key "${key}"; a rule has tool, effect, args and reason`);
    if (typeof tool !== "string" || tool === "") fail(`${at} needs a tool, a name or a glob such as "sheets.*"`);
    effect(value, at);
    if (reason !== undefined && typeof reason !== "string") fail(`${at}: reason must be text`);
    if (args === undefined) return;
    if (!args || typeof args !== "object" || Array.isArray(args)) fail(`${at}: args must map argument paths to values or matchers`);
    for (const [path, expected] of Object.entries(args as Record<string, unknown>)) checkMatcher(expected, `${at}, argument ${path}`, fail);
  });
}

/** An object is a matcher, and must use only matcher keys: a literal object is written { "equals": ... }. */
function checkMatcher(value: unknown, at: string, fail: (message: string) => never): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const keys = Object.keys(value);
  if (keys.length === 0) fail(`${at}: an empty matcher matches anything; write { "equals": {} } for an empty object`);
  for (const key of keys) if (!MATCHER_KEYS.has(key)) fail(`${at}: unknown matcher "${key}"; use ${[...MATCHER_KEYS].join(", ")}, or { "equals": ... } for a literal object`);
  const m = value as Record<string, unknown>;
  if (m.in !== undefined && !Array.isArray(m.in)) fail(`${at}: "in" must be a list`);
  if (m.matches !== undefined) {
    if (typeof m.matches !== "string") fail(`${at}: "matches" must be a regular expression, as text`);
    try {
      new RegExp(m.matches as string);
    } catch {
      fail(`${at}: "matches" is not a valid regular expression`);
    }
  }
  for (const bound of ["lt", "lte", "gt", "gte"]) if (m[bound] !== undefined && typeof m[bound] !== "number") fail(`${at}: "${bound}" must be a number`);
  if (m.not !== undefined) {
    if (m.not === null || typeof m.not !== "object" || Array.isArray(m.not)) fail(`${at}: "not" takes a matcher, such as { "matches": "^/srv/" }`);
    checkMatcher(m.not, `${at}, inside not`, fail);
  }
}
