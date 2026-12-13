import { assignKleinanzeigenInternalIds, findKleinanzeigenAd, setKleinanzeigenAdImages, compareKleinanzeigenAdSnapshot } from "./cli-ad-identity.js";
import { handledTool } from "./tools-execution.js";
import { confirmSchema, field, objectSchema, singleAdScopeProperties } from "./tools-schemas.js";
const scope = {
    ...singleAdScopeProperties,
    internalIds: { type: "array", minItems: 1, maxItems: 1, items: { type: "integer", minimum: 1, maximum: 999999999 }, description: "One stable local internal ID; cannot be combined with path scopes." },
};
export function createAdIdentityTools(config) {
    return [
        handledTool(config, {
            label: "Assign Internal IDs", operation: "assign_internal_ids",
            description: "Assign stable local IDs to YAML ads under trusted adRoots; refuses duplicates. Does not publish.",
            parameters: objectSchema({ confirm: confirmSchema }, ["confirm"]),
            handler: (c, p) => assignKleinanzeigenInternalIds(p, c),
        }),
        handledTool(config, {
            label: "Find Ad", operation: "find_ad",
            description: "Find local ads by #internal ID, Kleinanzeigen ID, or title; reports ambiguity without changing files.",
            parameters: objectSchema({ ref: field("string", "#internal ID, site ID, or title terms."), maxResults: field("integer", "Result limit.", { minimum: 1, maximum: 50 }) }, ["ref"]),
            handler: (c, p) => findKleinanzeigenAd(p, c),
        }),
        handledTool(config, {
            label: "Set Ad Images", operation: "set_ad_images",
            description: "Set explicit existing image filenames in display order for one local YAML ad. Records a content fingerprint; never moves or deletes images.",
            parameters: objectSchema({ confirm: confirmSchema, ...scope, images: { type: "array", maxItems: 20, items: { type: "string" }, description: "Distinct relative local filenames, no globs. Empty clears selection without deleting files." } }, ["confirm", "images"]),
            handler: (c, p) => setKleinanzeigenAdImages(p, c),
        }),
        handledTool(config, {
            label: "Compare Ad Snapshot", operation: "compare_ad_snapshot",
            description: "Compare one local ad against a supplied downloaded online snapshot. Offline and read-only; does not fetch or apply live changes. Compares image counts only.",
            parameters: objectSchema({ ...scope, onlineAd: { type: "object", additionalProperties: true, description: "Downloaded ad data with a matching Kleinanzeigen id; never include contact details." } }, ["onlineAd"]),
            handler: (c, p) => compareKleinanzeigenAdSnapshot(p, c),
        }),
    ];
}
