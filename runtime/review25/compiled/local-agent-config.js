import * as z from "zod/v4";
import { LOCAL_AGENT_PROVIDERS, } from "./local-agent-profiles.js";
const providerSchema = z.object({
    id: z.enum(LOCAL_AGENT_PROVIDERS),
    enabled: z.boolean(),
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    writeMode: z.enum(["read_only", "allowed", "full_access"]).optional(),
    readOnlyDefaults: z.object({
        model: z.string().trim().min(1).optional(),
        effort: z.string().trim().min(1).optional(),
    }).strict().optional(),
}).strict();
export const subagentsConfigSchema = z.object({
    enabled: z.boolean(),
    providers: z.array(providerSchema),
    queueWaitMs: z.number().int().min(0).max(900_000).optional(),
    sharedResources: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)).max(16).optional(),
}).strict().superRefine((value, context) => {
    const seen = new Set();
    for (const [index, provider] of value.providers.entries()) {
        if (seen.has(provider.id)) {
            context.addIssue({
                code: "custom",
                path: ["providers", index, "id"],
                message: `Duplicate subagent provider: ${provider.id}`,
            });
        }
        seen.add(provider.id);
    }
});
export const storedSubagentsConfigSchema = z.union([
    z.boolean(),
    subagentsConfigSchema,
]);
export function subagentProviderConfig(config, provider) {
    return config.providers.find((entry) => entry.id === provider);
}
export function isSubagentProviderEnabled(config, provider) {
    return config.enabled && subagentProviderConfig(config, provider)?.enabled === true;
}
