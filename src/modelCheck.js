// Model check for ComfyInject.
//
// Asks whether the model in the Checkpoint field is one the workflow's loader
// node can actually load. Each loader reads its own ComfyUI folder (Load
// Checkpoint reads checkpoints/, Load Diffusion Model reads diffusion_models/),
// so a model picked from the Checkpoint dropdown can still be rejected by the
// workflow. ComfyUI's /object_info/<class> lists what each loader input accepts.
//
// The check only warns; generation is never blocked.
//
// This module is pure (no SillyTavern, no DOM, no fetch) so it can be unit tested.

// Folders of the built-in loaders, so the warning can name where the loader looks.
const LOADER_FOLDERS = Object.freeze({
    CheckpointLoaderSimple: "checkpoints",
    CheckpointLoader: "checkpoints",
    UNETLoader: "diffusion_models",
});

/**
 * Reads the list of accepted values for one input from an /object_info response.
 * Handles both of ComfyUI's list formats: [["a", "b"], {...}] (older) and
 * ["COMBO", { options: ["a", "b"] }] (newer).
 * @param {object} objectInfo - Parsed /object_info/<classType> response
 * @param {string} classType
 * @param {string} input
 * @returns {{ status: "ok", options: string[] } | { status: "unknown-class" } | { status: "not-a-list" }}
 */
export function extractOptions(objectInfo, classType, input) {
    const info = objectInfo?.[classType];
    if (!info) return { status: "unknown-class" };
    const spec = info.input?.required?.[input] ?? info.input?.optional?.[input];
    if (!Array.isArray(spec)) return { status: "not-a-list" };
    if (Array.isArray(spec[0])) return { status: "ok", options: spec[0] };
    if (spec[0] === "COMBO" && Array.isArray(spec[1]?.options)) return { status: "ok", options: spec[1].options };
    return { status: "not-a-list" };
}

function nodeLabel({ nodeId, classType, title }) {
    return title && title !== classType ? `${title} (#${nodeId})` : `${classType} #${nodeId}`;
}

/**
 * Note lines for the model check, in the same format as describePlanLines.
 * @param {Array<{ nodeId: string, input: string, classType: string, title: string }>} targets - from findModelTargets
 * @param {string} model - The Checkpoint field's value
 * @param {object} results - { [classType]: extractOptions() result }, or null when ComfyUI couldn't be reached
 * @returns {Array<{ text: string, level: "ok"|"caution"|"info"|"error" }>}
 */
export function describeModelCheck(targets, model, results) {
    if (targets.length === 0) return [];

    const name = (model ?? "").trim();
    if (!name) return [{ text: "No model in the Checkpoint field.", level: "caution" }];

    if (!results) return [{ text: "Couldn't check the model: ComfyUI not reachable.", level: "caution" }];

    const lines = [];
    for (const target of targets) {
        const label = nodeLabel(target);
        const result = results[target.classType];
        if (!result || result.status === "unknown-class") {
            lines.push({ text: `Couldn't check the model: ComfyUI doesn't have the workflow's ${target.classType} node (#${target.nodeId}).`, level: "caution" });
        } else if (result.status === "not-a-list") {
            lines.push({ text: `Model not checked: ${label} doesn't take its model from a list.`, level: "info" });
        } else if (result.options.includes(model)) {
            lines.push({ text: `Model available to ${label}.`, level: "ok" });
        } else {
            const folder = LOADER_FOLDERS[target.classType];
            lines.push({
                text: folder
                    ? `"${model}" isn't available to ${label}, which loads from ComfyUI's ${folder} folder.`
                    : `"${model}" isn't in the list of models ${label} can load.`,
                level: "error",
            });
        }
    }
    return lines;
}
