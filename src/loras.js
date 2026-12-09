// LoRA panel logic for ComfyInject.
//
// Finds the LoRA loaders on the sampler's model path and applies the user's
// adjustments to them at generation time: strength, which LoRA file is used,
// and on/off. "Off" bypasses the node (its consumers are wired to its inputs and
// the node is removed), so the LoRA file is never loaded — unlike strength 0.
//
// Adjustments are stored per workflow, keyed by node id, together with the LoRA
// name the workflow file had when they were made. If the file no longer matches
// (re-exported, LoRA changed), those adjustments are not applied.
//
// The workflow file itself is never changed. This module is pure (no SillyTavern,
// no DOM, no fetch) so it can be unit tested.

import { findPrimarySampler, isLink, nodesOf } from "./workflowBind.js";

/** LoRA loader nodes ComfyInject can adjust, and whether they have a text-encoder (clip) side. */
export const LORA_CLASSES = Object.freeze({
    LoraLoader: { clip: true },
    LoraLoaderModelOnly: { clip: false },
});

const MAX_CHAIN = 200;

function nodeLabel(id, node) {
    const title = node._meta?.title;
    return title && title !== node.class_type ? `${title} (#${id})` : `${node.class_type} #${id}`;
}

/**
 * Finds the LoRAs the panel can adjust.
 * @param {object} workflow - API-format workflow
 * @returns {{
 *   status: "ok"|"none"|"unsupported"|"invalid",
 *   reason: string,
 *   loras: Array<{ nodeId: string, classType: string, label: string, hasClip: boolean,
 *                  lora_name: string, strength_model: number, strength_clip: number|null }>,
 * }}
 *   ok          — at least one adjustable LoRA, all on the sampler's model path (in order, nearest the model loader first)
 *   none        — the workflow has no LoRA nodes
 *   unsupported — LoRAs are present but arranged in a way the panel can't handle safely
 *   invalid     — not an API-format workflow
 */
export function findLoras(workflow) {
    const result = { status: "none", reason: "", loras: [] };
    if (!workflow || typeof workflow !== "object" || nodesOf(workflow).length === 0) {
        return { ...result, status: "invalid" };
    }
    const unsupported = (reason) => ({ status: "unsupported", reason, loras: [] });

    const nodes = nodesOf(workflow);
    const loraNodes = nodes.filter(([, n]) => n.class_type in LORA_CLASSES || /lora/i.test(n.class_type));
    if (loraNodes.length === 0) return result;

    // Every LoRA node must be one we know how to adjust, with plain values
    for (const [id, node] of loraNodes) {
        const kind = LORA_CLASSES[node.class_type];
        if (!kind) return unsupported(`${nodeLabel(id, node)} is a LoRA node ComfyInject can't adjust.`);
        const inputs = node.inputs ?? {};
        const plain = typeof inputs.lora_name === "string"
            && typeof inputs.strength_model === "number"
            && isLink(inputs.model)
            && (!kind.clip || (typeof inputs.strength_clip === "number" && isLink(inputs.clip)));
        if (!plain) return unsupported(`${nodeLabel(id, node)} takes its settings from other nodes.`);
    }

    // Walk the sampler's model input back to the model loader
    const sampler = findPrimarySampler(workflow);
    if (sampler.error) return unsupported(`No single sampler to follow (${sampler.error.replace(/; add placeholders\.$/, "")}).`);

    const chain = [];
    let link = workflow[sampler.primary].inputs?.model;
    for (let steps = 0; isLink(link) && steps < MAX_CHAIN; steps++) {
        const id = link[0];
        const node = workflow[id];
        if (!node) break;
        if (node.class_type in LORA_CLASSES) {
            if (link[1] !== 0) return unsupported(`The sampler's model comes from an unexpected output of ${nodeLabel(id, node)}.`);
            chain.push(id);
            link = node.inputs.model;
            continue;
        }
        const modelLinks = Object.entries(node.inputs ?? {}).filter(([name, v]) => /^model\d*$/.test(name) && isLink(v));
        if (modelLinks.length > 1) {
            return unsupported(`The model path splits at ${nodeLabel(id, node)}.`);
        }
        link = modelLinks.length === 1 ? modelLinks[0][1] : null; // a pass-through node, or the model loader
    }

    for (const [id, node] of loraNodes) {
        if (!chain.includes(id)) return unsupported(`${nodeLabel(id, node)} isn't on the sampler's model path.`);
    }

    result.status = "ok";
    result.loras = chain.reverse().map((id) => {
        const node = workflow[id];
        const hasClip = LORA_CLASSES[node.class_type].clip;
        return {
            nodeId: id,
            classType: node.class_type,
            label: nodeLabel(id, node),
            hasClip,
            lora_name: node.inputs.lora_name,
            strength_model: node.inputs.strength_model,
            strength_clip: hasClip ? node.inputs.strength_clip : null,
        };
    });
    return result;
}

/**
 * Splits saved adjustments into those that fit this workflow and those that don't.
 * An adjustment fits when it was saved for this workflow file and its node is
 * still the same LoRA (same node id, same LoRA name in the file).
 * @param {ReturnType<typeof findLoras>} found
 * @param {{ workflow: string, loras: object }|undefined} overrides - settings.lora_overrides
 * @param {string} workflowName - settings.workflow
 * @returns {{ applied: Object<string, object>, stale: Array<{ nodeId: string, file_name: string }> }}
 */
export function matchLoraOverrides(found, overrides, workflowName) {
    const out = { applied: {}, stale: [] };
    if (!overrides || overrides.workflow !== workflowName || !overrides.loras) return out;
    for (const [nodeId, entry] of Object.entries(overrides.loras)) {
        const lora = found.status === "ok" ? found.loras.find((l) => l.nodeId === nodeId) : null;
        if (lora && lora.lora_name === entry.file_name) out.applied[nodeId] = entry;
        else out.stale.push({ nodeId, file_name: entry.file_name });
    }
    return out;
}

/**
 * The values a LoRA will be generated with: the saved adjustment if there is one,
 * otherwise the workflow file's own values.
 * @param {object} lora - one entry of findLoras().loras
 * @param {object|undefined} entry - its adjustment from matchLoraOverrides().applied
 * @param {boolean} separate - settings.lora_separate_strengths
 * @returns {{ enabled: boolean, lora_name: string, strength_model: number, strength_clip: number|null }}
 */
export function effectiveLora(lora, entry, separate) {
    if (!entry) {
        return { enabled: true, lora_name: lora.lora_name, strength_model: lora.strength_model, strength_clip: lora.strength_clip };
    }
    return {
        enabled: entry.enabled !== false,
        lora_name: entry.lora_name ?? lora.lora_name,
        strength_model: entry.strength_model ?? lora.strength_model,
        // With one strength per LoRA, the text-encoder strength follows the model strength
        strength_clip: !lora.hasClip ? null : separate ? (entry.strength_clip ?? lora.strength_clip) : (entry.strength_model ?? lora.strength_model),
    };
}

/**
 * Applies adjustments to a (filled) workflow, for one generation.
 * @param {object} workflow
 * @param {ReturnType<typeof findLoras>} found - from the same workflow file
 * @param {Object<string, object>} applied - from matchLoraOverrides
 * @param {boolean} separate
 * @returns {object} A new workflow object
 */
export function applyLoraOverrides(workflow, found, applied, separate) {
    const out = structuredClone(workflow);
    if (found.status !== "ok") return out;

    for (const lora of found.loras) {
        const entry = applied[lora.nodeId];
        if (!entry) continue;
        const value = effectiveLora(lora, entry, separate);
        const node = out[lora.nodeId];

        if (!value.enabled) {
            bypassNode(out, lora.nodeId);
            continue;
        }
        node.inputs.lora_name = value.lora_name;
        node.inputs.strength_model = value.strength_model;
        if (lora.hasClip) node.inputs.strength_clip = value.strength_clip;
    }
    return out;
}

/**
 * Removes a LoRA node and wires its consumers to its inputs, like ComfyUI's bypass:
 * output 0 (MODEL) → the node's model input, output 1 (CLIP) → its clip input.
 */
function bypassNode(workflow, nodeId) {
    const node = workflow[nodeId];
    const passThrough = [node.inputs.model, node.inputs.clip];
    delete workflow[nodeId];
    for (const [, other] of nodesOf(workflow)) {
        for (const [name, value] of Object.entries(other.inputs ?? {})) {
            if (isLink(value) && value[0] === nodeId) {
                other.inputs[name] = structuredClone(passThrough[value[1]]);
            }
        }
    }
}

/**
 * Lines for the note under the LoRA panel, in the same format as describePlanLines.
 * @param {ReturnType<typeof findLoras>} found
 * @param {ReturnType<typeof matchLoraOverrides>} match
 * @param {object} options
 * @param {string[]|null} options.available - Installed LoRA files, or null if ComfyUI couldn't be reached
 * @param {Array<{ label: string, lora_name: string }>} options.missing - Chosen LoRA files that aren't installed
 * @returns {Array<{ text: string, level: "ok"|"caution"|"info"|"error" }>}
 */
export function describeLoraLines(found, match, { available, missing = [] }) {
    if (found.status === "none") return [{ text: "This workflow has no LoRAs.", level: "info" }];
    if (found.status === "unsupported") {
        return [{ text: `LoRAs can't be adjusted: ${found.reason} The workflow's own LoRA settings are used.`, level: "caution" }];
    }
    const lines = [];
    for (const s of match.stale) {
        lines.push({ text: `Saved settings for "${s.file_name}" (#${s.nodeId}) don't match this workflow any more, so the workflow's own values are used.`, level: "caution" });
    }
    if (available === null) {
        lines.push({ text: "ComfyUI not reachable: can't list LoRA files, so swapping is unavailable.", level: "caution" });
    }
    for (const m of missing) {
        lines.push({ text: `"${m.lora_name}" isn't installed in ComfyUI's loras folder (${m.label}).`, level: "error" });
    }
    return lines;
}

// ---------------------------------------------------------------------------
// Trigger words
// ---------------------------------------------------------------------------

/**
 * Trigger words to add to the prompt: those saved for the LoRA file each LoRA
 * will actually use, for every LoRA that's on. Duplicates are added once.
 * @param {ReturnType<typeof findLoras>} found
 * @param {Object<string, object>} applied - from matchLoraOverrides
 * @param {boolean} separate
 * @param {Object<string, string>|undefined} triggers - settings.lora_triggers, keyed by LoRA file name
 * @returns {string[]}
 */
export function activeTriggerWords(found, applied, separate, triggers) {
    if (found.status !== "ok" || !triggers) return [];
    const words = [];
    for (const lora of found.loras) {
        const value = effectiveLora(lora, applied[lora.nodeId], separate);
        if (!value.enabled) continue;
        const text = (triggers[value.lora_name] ?? "").trim().replace(/^,+|,+$/g, "").trim();
        if (text && !words.includes(text)) words.push(text);
    }
    return words;
}

/**
 * Suggestions read from a LoRA file's stored information (ComfyUI's
 * /view_metadata/loras). Many files store none.
 *   explicit — trigger words the trainer recorded as such (e.g. modelspec.trigger_phrase)
 *   tags     — the most common tags in the training captions (kohya's ss_tag_frequency);
 *              the trigger word is often among them, but so are ordinary tags
 * @param {object|null} metadata
 * @param {number} [maxTags=12]
 * @returns {{ explicit: string[], tags: string[] }}
 */
export function suggestTriggerWords(metadata, maxTags = 12) {
    const out = { explicit: [], tags: [] };
    if (!metadata || typeof metadata !== "object") return out;

    const addUnique = (list, word) => {
        const w = String(word).trim();
        if (w && !list.includes(w)) list.push(w);
    };

    for (const [key, value] of Object.entries(metadata)) {
        if (/trigger/i.test(key) && typeof value === "string") {
            for (const part of value.split(",")) addUnique(out.explicit, part);
        }
    }

    let frequency = metadata.ss_tag_frequency;
    if (typeof frequency === "string") {
        try { frequency = JSON.parse(frequency); } catch { frequency = null; }
    }
    if (frequency && typeof frequency === "object") {
        const totals = new Map();
        for (const folder of Object.values(frequency)) {
            if (!folder || typeof folder !== "object") continue;
            for (const [tag, count] of Object.entries(folder)) {
                const t = tag.trim();
                if (t && Number.isFinite(count)) totals.set(t, (totals.get(t) ?? 0) + count);
            }
        }
        const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
        for (const t of sorted) {
            if (out.tags.length >= maxTags) break;
            if (!out.explicit.includes(t)) addUnique(out.tags, t);
        }
    }
    return out;
}
