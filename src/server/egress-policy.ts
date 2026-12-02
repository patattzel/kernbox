import type { InstanceEgressPolicy, EgressPolicyMode } from "./types.js";

const MAX_POLICY_DOMAINS = 200;
const DOMAIN_RULE_RE = /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function defaultEgressPolicy(): InstanceEgressPolicy {
  return {
    mode: "allow-all",
    domains: []
  };
}

export function sanitizeEgressPolicy(input: unknown): InstanceEgressPolicy {
  if (!input || typeof input !== "object") return defaultEgressPolicy();
  const obj = input as Partial<InstanceEgressPolicy>;
  const mode: EgressPolicyMode =
    obj.mode === "allowlist" || obj.mode === "denylist" ? obj.mode : "allow-all";

  const seen = new Set<string>();
  const domains: string[] = [];
  if (Array.isArray(obj.domains)) {
    for (const raw of obj.domains) {
      if (typeof raw !== "string") continue;
      const clean = raw
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/.*$/, "")
        .replace(/:\d+$/, "")
        .replace(/\.$/, "");
      if (!clean || clean.length > 253) continue;
      if (!DOMAIN_RULE_RE.test(clean)) continue;
      if (seen.has(clean)) continue;
      seen.add(clean);
      domains.push(clean);
      if (domains.length >= MAX_POLICY_DOMAINS) break;
    }
  }
  return { mode, domains };
}

/**
 * Matches a normalized destination hostname (or IP literal) against a rule:
 *  - Exact match: `github.com` matches `github.com`
 *  - Wildcard subdomain: `*.github.com` matches `api.github.com` and `a.b.github.com` (and also `github.com` apex)
 */
export function matchesDomainRule(host: string, rule: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  const r = rule.trim().toLowerCase().replace(/\.$/, "");
  if (!h || !r) return false;
  if (r.startsWith("*.")) {
    const base = r.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return h === r;
}

/**
 * Evaluates whether an outbound destination host is permitted by an instance's egress policy.
 */
export function isHostAllowedByEgressPolicy(host: string, policy: InstanceEgressPolicy | undefined): boolean {
  if (!policy || policy.mode === "allow-all") return true;
  const matched = policy.domains.some((rule) => matchesDomainRule(host, rule));
  if (policy.mode === "allowlist") {
    return matched;
  }
  if (policy.mode === "denylist") {
    return !matched;
  }
  return true;
}
