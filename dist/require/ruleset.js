import { z } from "zod";
import { GATE_CONTEXT } from "../core/status.js";
export const RULESET_NAME = "lapdog";
const RulesetSchema = z.object({
    enforcement: z.string(),
    bypass_actors: z.array(z.unknown()).optional(),
    conditions: z.looseObject({
        ref_name: z.looseObject({
            include: z.array(z.string()),
            exclude: z.array(z.string()),
        }),
    }),
    rules: z.array(z.looseObject({
        type: z.string(),
        parameters: z.looseObject({}).optional(),
    })),
});
export class UncoveredRulesetError extends Error {
}
const ChecksSchema = z.array(z.looseObject({ context: z.string() }));
/**
 * The ruleset to save so the default branch requires the gate, or undefined
 * when `existing` already does. Other settings in `existing` are kept.
 */
export function requireGate(existing, options) {
    const current = existing === undefined
        ? {
            enforcement: "active",
            conditions: {
                ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] },
            },
            rules: [],
        }
        : RulesetSchema.parse(existing);
    const { include, exclude } = current.conditions.ref_name;
    const coversDefault = include.some((ref) => ref === "~DEFAULT_BRANCH" ||
        ref === "~ALL" ||
        (options?.defaultBranch !== undefined &&
            ref === `refs/heads/${options.defaultBranch}`));
    if (!coversDefault || exclude.length > 0)
        throw new UncoveredRulesetError(`error: the existing ${RULESET_NAME} ruleset may not cover the default branch; fix its targets or rename it in GitHub settings`);
    const rule = current.rules.find(({ type }) => type === "required_status_checks");
    const checks = ChecksSchema.parse(rule?.parameters?.required_status_checks ?? []);
    const required = checks.some(({ context }) => context === GATE_CONTEXT);
    const alreadyStrict = rule?.parameters?.strict_required_status_checks_policy === true;
    const needsStrict = options?.upToDate === true && !alreadyStrict;
    if (required && current.enforcement === "active" && !needsStrict)
        return undefined;
    return {
        ...current,
        name: RULESET_NAME,
        target: "branch",
        enforcement: "active",
        rules: [
            ...current.rules.filter((other) => other !== rule),
            {
                type: "required_status_checks",
                parameters: {
                    strict_required_status_checks_policy: false,
                    ...rule?.parameters,
                    ...(options?.upToDate
                        ? { strict_required_status_checks_policy: true }
                        : {}),
                    required_status_checks: required
                        ? checks
                        : [...checks, { context: GATE_CONTEXT }],
                },
            },
        ],
    };
}
