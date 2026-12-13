import { runKleinanzeigenOperation } from "./cli.js";
import { handledTool, } from "./tools-execution.js";
import { adConfigScopeProperties, adOperationSchema, objectSchema, operationSelectorSchema, } from "./tools-schemas.js";
function operationTool(config, definition) {
    return handledTool(config, {
        ...definition,
        handler: (toolConfig, params) => runKleinanzeigenOperation(definition.operation, params, toolConfig),
    });
}
export function createMiniclawOperationTools(config) {
    return [
        operationTool(config, {
            label: "Verify",
            description: "Verify the configured local miniclaw setup and return sanitized output.",
            operation: "verify",
            parameters: objectSchema(adConfigScopeProperties),
        }),
        operationTool(config, {
            label: "Publish",
            description: "Publish or republish configured ads via miniclaw after explicit user " +
                "confirmation. With saveDraft, fill the form for new ads selected via " +
                "adConfigPaths/adDirectories (also inactive ones) and store a " +
                "Kleinanzeigen site draft without publishing. With fillOnly, fill exactly " +
                "one new ad in a connected browser and retain its tab for human review, " +
                "without submitting or saving.",
            operation: "publish",
            parameters: adOperationSchema({
                selector: operationSelectorSchema(["due", "new", "changed", "all"], "due"),
                selectors: {
                    type: "array",
                    minItems: 1,
                    maxItems: 4,
                    uniqueItems: true,
                    items: {
                        type: "string",
                        enum: ["due", "new", "changed", "all"],
                    },
                    description: "Publish selector list for combinations.",
                },
                keepOld: {
                    type: "boolean",
                    description: "Keep old ads during republication.",
                },
                fillOnly: {
                    type: "boolean",
                    description: "Fill one new ad form without submitting or saving; requires confirm and exactly one explicit adConfigPath/adDirectory, a connected browser, and human review. Mutually exclusive with saveDraft, adIds, selectors and keepOld.",
                },
                saveDraft: {
                    type: "boolean",
                    description: "Store a site draft (Entwurf speichern) instead of publishing. " +
                        "Only new ads without an ID; requires adConfigPaths or " +
                        "adDirectories; cannot be combined with adIds, selector(s), or keepOld.",
                },
            }),
        }),
        operationTool(config, {
            label: "Update",
            description: "Update configured ads via miniclaw after explicit user confirmation.",
            operation: "update",
            parameters: adOperationSchema({
                selector: operationSelectorSchema(["changed", "all"], "changed"),
            }),
        }),
        operationTool(config, {
            label: "Delete",
            description: "Delete explicitly selected Kleinanzeigen ads via miniclaw after " +
                "confirmation. Requires either adIds or internalIds (never both); " +
                "a call without IDs is rejected.",
            operation: "delete",
            // No top-level oneOf/anyOf/allOf: tool bridges that cannot map them
            // drop the whole schema, so the call arrives without arguments (live
            // 2026-12-13: delete always failed with "confirm must be true"). The
            // runner rejects calls without IDs and mixed ID kinds.
            parameters: adOperationSchema({}, ["confirm"]),
        }),
        operationTool(config, {
            label: "Download",
            description: "Download configured ads via miniclaw after explicit user confirmation.",
            operation: "download",
            parameters: adOperationSchema({
                selector: operationSelectorSchema(["new", "all"], "new"),
            }),
        }),
        operationTool(config, {
            label: "Extend",
            description: "Extend eligible configured ads via miniclaw after explicit user confirmation.",
            operation: "extend",
            parameters: adOperationSchema({
                selector: operationSelectorSchema(["all"], "all"),
            }),
        }),
    ];
}
