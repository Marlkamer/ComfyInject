import { MODULE_NAME, defaultSettings } from "../settings.js";
import { openGallery } from "./gallery.js";
import { planAutoFill, describePlanLines, findModelTargets } from "./workflowBind.js";
import { extractOptions, describeModelCheck } from "./modelCheck.js";
import { findLoras, matchLoraOverrides, effectiveLora, describeLoraLines, suggestTriggerWords } from "./loras.js";
import {
    validateName,
    listProfiles,
    getActiveProfile,
    profileExists,
    isDirty,
    loadProfile,
    saveProfile,
    renameProfile,
    deleteProfile,
    clearActiveProfile,
} from "./profiles.js";

const EXTENSION_FOLDER = `scripts/extensions/third-party/ComfyInject`;

/**
 * Gets the current live settings from ST.
 * @returns {object}
 */
function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    return extensionSettings[MODULE_NAME];
}

/**
 * Saves the current settings to ST.
 */
function saveSettings() {
    const { saveSettingsDebounced } = SillyTavern.getContext();
    saveSettingsDebounced();
    // Every settings edit funnels through here, so this keeps the
    // "unsaved changes" indicator in step with the inputs.
    updateProfileStatus();
}

/**
 * Fetches the list of available checkpoints from ComfyUI.
 * @returns {Promise<string[]>} Array of checkpoint filenames, or empty array on failure
 */
async function fetchCheckpoints() {
    const settings = getSettings();
    try {
        const response = await fetch(`${settings.comfy_host}/object_info/CheckpointLoaderSimple`);
        if (!response.ok) return [];
        const data = await response.json();
        return data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
    } catch (err) {
        return [];
    }
}

let workflowCheckToken = 0;
let modelCheckToken = 0;

// The last workflow that was read successfully, so the model check can be re-run
// (e.g. when the Checkpoint field changes) without fetching the file again.
let checkedWorkflow = null; // { token, workflow, plan, planLines }

// Colours for the lines of the note under the Workflow field. Green and red come
// from the SillyTavern theme; ST has no amber, so that one is fixed.
const NOTE_COLORS = Object.freeze({
    ok: "var(--active, rgb(88, 182, 0))",
    caution: "rgb(230, 160, 30)",
    error: "var(--warning, rgb(255, 0, 0))",
    info: "",
});

/**
 * Shows lines in the note under the Workflow field, each coloured on its own so
 * one caveat doesn't make the whole note look like an error.
 * @param {Array<{ text: string, level: string }>} lines
 */
function renderWorkflowNote(lines) {
    renderNote($("#comfyinject_workflow_mapping"), lines);
}

/**
 * Shows coloured lines in a note element (one block per line).
 * @param {JQuery} mapping
 * @param {Array<{ text: string, level: string }>} lines
 */
function renderNote(mapping, lines) {
    mapping.empty();
    for (const { text, level } of lines) {
        // .text() rather than HTML so node titles from the workflow can't inject markup
        mapping.append($("<span>").css({ display: "block", color: NOTE_COLORS[level] ?? "" }).text(text));
    }
    mapping.toggle(lines.length > 0);
}

/**
 * Validates a workflow file: that it exists, parses, and how ComfyInject's values
 * will reach it (placeholders and/or no-placeholder filling). The result is shown under the
 * Workflow field so problems are visible before the first generation. Then runs the
 * model check, which adds its line once ComfyUI has answered.
 * @param {string} filename - The workflow filename to validate
 * @param {object} [options]
 * @param {boolean} [options.quietSuccess=false] - Only toast on failure
 */
async function validateWorkflow(filename, { quietSuccess = false } = {}) {
    const token = ++workflowCheckToken;
    checkedWorkflow = null;
    const show = (lines) => {
        if (token !== workflowCheckToken) return; // a newer check superseded this one
        renderWorkflowNote(lines);
    };
    const showError = (text) => show([{ text, level: "error" }]);

    hideLoraPanel();

    if (!filename || !filename.trim()) {
        show([]);
        return;
    }

    let response;
    try {
        response = await fetch(`/${EXTENSION_FOLDER}/workflows/${filename.trim()}`);
    } catch (err) {
        showError("Could not check the workflow file.");
        toastr.error(`Could not check workflow file.`, "ComfyInject");
        return;
    }

    if (!response.ok) {
        showError("Not found in the workflows folder.");
        toastr.error(`Workflow "${filename}" not found in the workflows folder.`, "ComfyInject");
        return;
    }

    let workflow;
    try {
        workflow = await response.json();
    } catch (err) {
        showError("Not valid JSON.");
        toastr.error(`Workflow "${filename}" is not valid JSON.`, "ComfyInject");
        return;
    }

    if (token !== workflowCheckToken) return;

    const plan = planAutoFill(workflow, { mode: getSettings().no_placeholder_mode ?? "auto" });
    const usable = plan.active ? plan.bindings.length > 0 : plan.explicit.length > 0;
    const planLines = describePlanLines(plan, workflow);
    show(planLines);
    checkedWorkflow = { token, workflow, plan, planLines };
    loraFound = findLoras(workflow);
    loraFoundFor = filename;
    renderLoraPanel();

    if (!usable) {
        toastr.warning(`ComfyInject's values won't reach "${filename}". See the note under the Workflow field.`, "ComfyInject");
    } else if (!quietSuccess) {
        toastr.success(`Workflow "${filename}" found!`, "ComfyInject");
    }

    await Promise.all([checkModel(), loraFound.status === "ok" ? fetchLoraList() : null]);
}

/**
 * Model check: asks ComfyUI which models the workflow's loader node accepts and
 * adds a line to the Workflow note saying whether the Checkpoint field's model is
 * one of them. Only warns; generation is never blocked. Re-run when the workflow,
 * the Checkpoint field or the ComfyUI host changes.
 */
async function checkModel() {
    const current = checkedWorkflow;
    if (!current || current.token !== workflowCheckToken) return; // no usable workflow to check against
    const token = ++modelCheckToken;
    const stillCurrent = () => token === modelCheckToken && current.token === workflowCheckToken;

    const targets = findModelTargets(current.workflow, current.plan);
    const settings = getSettings();

    let results = {};
    if (targets.length > 0 && (settings.checkpoint ?? "").trim()) {
        for (const classType of new Set(targets.map((t) => t.classType))) {
            try {
                const response = await fetch(`${settings.comfy_host}/object_info/${encodeURIComponent(classType)}`);
                // A non-OK answer still means ComfyUI is there; treat the class as unknown
                const data = response.ok ? await response.json() : {};
                for (const t of targets.filter((t) => t.classType === classType)) {
                    results[classType] = extractOptions(data, classType, t.input);
                }
            } catch (err) {
                results = null; // ComfyUI not reachable
                break;
            }
        }
    }

    if (!stillCurrent()) return; // the workflow or model changed while waiting
    renderWorkflowNote([...current.planLines, ...describeModelCheck(targets, settings.checkpoint, results)]);
}

let modelCheckTimer = null;
let loraListTimer = null;
/** Re-runs the model check shortly after typing stops. */
function scheduleModelCheck() {
    clearTimeout(modelCheckTimer);
    modelCheckTimer = setTimeout(checkModel, 500);
}


// ---------------------------------------------------------------------------
// LoRA panel
// ---------------------------------------------------------------------------

let loraFound = null;          // findLoras() result for the checked workflow
let loraFoundFor = "";         // the workflow filename loraFound belongs to
let loraAvailable = undefined; // installed LoRA files; null = ComfyUI not reachable; undefined = not asked yet
let loraListToken = 0;

// Trigger-word suggestions read from each LoRA file, by "<host>|<file>":
// { explicit, tags } once read; a Promise while ComfyUI is being asked.
const triggerSuggestions = new Map();

function hideLoraPanel() {
    loraFound = null;
    loraFoundFor = "";
    $("#comfyinject_lora_panel").hide();
}

/**
 * Asks ComfyUI which LoRA files are installed (for the swap dropdowns), then
 * re-renders the panel.
 */
async function fetchLoraList() {
    const token = ++loraListToken;
    let list;
    try {
        const response = await fetch(`${getSettings().comfy_host}/object_info/LoraLoader`);
        const data = response.ok ? await response.json() : {};
        const result = extractOptions(data, "LoraLoader", "lora_name");
        list = result.status === "ok" ? result.options : null;
    } catch (err) {
        list = null;
    }
    if (token !== loraListToken) return;
    loraAvailable = list;
    renderLoraPanel();
}

// The ↺ button that appears once a LoRA has an adjustment of its own
const loraResetButton = () => $("<div>").addClass("menu_button fa-solid fa-rotate-left comfyinject-lora-reset").attr("title", "Back to the workflow's values");

/**
 * Builds one LoRA's controls: on/off, the LoRA file, and its strength(s).
 */
function buildLoraRow(lora, entry, value, separate) {
    const listed = Array.isArray(loraAvailable);
    const row = $("<div>").addClass("comfyinject-lora-row").attr("data-node", lora.nodeId).css({
        border: "1px solid var(--SmartThemeBorderColor)", borderRadius: "4px", padding: "6px", marginTop: "4px",
    });

    const head = $("<div>").addClass("flex-container flexGap5 alignItemsCenter comfyinject-lora-head");
    const toggle = $("<input type=\"checkbox\">").addClass("comfyinject-lora-enabled").prop("checked", value.enabled);
    head.append(
        $("<label>").addClass("checkbox_label").css({ flex: 1, minWidth: 0 })
            .attr("title", "Off skips this LoRA for generation, so its file isn't loaded")
            .append(toggle, $("<span>").text(lora.label)),
    );
    if (entry) {
        head.append(loraResetButton());
    }
    row.append(head);

    const body = $("<div>").css({ opacity: value.enabled ? 1 : 0.4, pointerEvents: value.enabled ? "auto" : "none", marginTop: "4px" });

    // Which LoRA file — from ComfyUI's installed list; the current one is always shown
    const select = $("<select>").addClass("text_pole comfyinject-lora-file").attr("title", "LoRA file");
    const names = listed ? [...loraAvailable] : [];
    if (!names.includes(value.lora_name)) names.unshift(value.lora_name);
    for (const name of names) {
        select.append($("<option>").val(name).text(listed && !loraAvailable.includes(name) ? `${name} (not installed)` : name));
    }
    select.val(value.lora_name).prop("disabled", !listed);
    body.append(select);

    const strengths = $("<div>").addClass("flex-container flexGap5 alignItemsCenter").css({ marginTop: "4px" });
    const number = (cls, v) => $("<input type=\"number\">").addClass(`text_pole ${cls}`).attr("step", 0.05).css({ width: "4.5em" }).val(v);
    // The ± buttons nudge a strength by 0.1; typing in the field still works.
    // Each button carries its own field's class (data-target): a row can hold
    // two strength fields, so the handler must never reach for a sibling's.
    const step = (dir, target) => $("<div>").addClass(`menu_button fa-solid ${dir > 0 ? "fa-plus" : "fa-minus"} comfyinject-lora-step`)
        .attr({ title: `${dir > 0 ? "Increase" : "Decrease"} by 0.1`, "data-dir": dir, "data-target": target });
    // One nowrap group per strength (label, field, its ± buttons): when the row
    // is too narrow for one line it wraps between strengths, never leaving a
    // field's buttons alone on the next line.
    const field = (label, cls, v) => $("<span>").addClass("flex-container flexGap5 alignItemsCenter").css({ flexWrap: "nowrap" }).append(
        $("<span>").text(label), number(cls, v), step(-1, cls), step(1, cls));
    if (separate && lora.hasClip) {
        strengths.append(
            field("Model", "comfyinject-lora-model", value.strength_model),
            field("Text encoder", "comfyinject-lora-clip", value.strength_clip),
        );
    } else {
        strengths.append(field("Strength", "comfyinject-lora-model", value.strength_model));
    }
    body.append(strengths);

    // Trigger words — saved per LoRA file, so they follow a swapped file
    const triggers = getSettings().lora_triggers ?? {};
    body.append(
        $("<div>").addClass("flex-container flexGap5 alignItemsCenter").css({ marginTop: "4px" }).append(
            $("<span>").text("Trigger words"),
            $("<input type=\"text\">").addClass("text_pole comfyinject-lora-triggers")
                .attr({ placeholder: "Optional", "data-file": value.lora_name })
                .css({ flex: 1, minWidth: 0 })
                .val(triggers[value.lora_name] ?? ""),
        ),
        $("<div>").addClass("comfyinject-lora-suggest").attr("data-file", value.lora_name).css({ marginTop: "2px" }),
    );

    // One strength per LoRA, but the file has two different ones: say what will happen
    if (!separate && lora.hasClip && !entry && lora.strength_clip !== lora.strength_model) {
        body.append($("<small>").addClass("comfyinject-lora-hint").css({ display: "block", marginTop: "2px" })
            .text(`The workflow sets the text encoder to ${lora.strength_clip}. Changing the strength sets both.`));
    }
    row.append(body);
    return row;
}


/**
 * Asks ComfyUI for a LoRA file's stored information and returns trigger-word
 * suggestions from it (empty when the file stores none). Cached per host and file.
 * @returns {Promise<{ explicit: string[], tags: string[] }|null>} null if ComfyUI couldn't be reached
 */
function loadTriggerSuggestions(file) {
    const host = getSettings().comfy_host;
    const key = `${host}|${file}`;
    if (triggerSuggestions.has(key)) return Promise.resolve(triggerSuggestions.get(key));
    const request = (async () => {
        try {
            const response = await fetch(`${host}/view_metadata/loras?filename=${encodeURIComponent(file)}`);
            // 404 = no stored information (or not a .safetensors file)
            return suggestTriggerWords(response.ok ? await response.json() : null);
        } catch (err) {
            return null;
        }
    })();
    triggerSuggestions.set(key, request);
    return request.then((result) => {
        if (result === null) triggerSuggestions.delete(key); // try again later
        else triggerSuggestions.set(key, result);
        return result;
    });
}

/**
 * Fills a row's suggestion area: words from the file, clickable to add them to
 * the trigger-word field. Words already in the field aren't offered again.
 */
function renderTriggerSuggestions(container, suggestions) {
    container.empty();
    if (!suggestions) return; // ComfyUI not reachable; the panel note already says so
    const field = container.closest(".comfyinject-lora-row").find(".comfyinject-lora-triggers");
    const typed = splitWords(field.val());
    const chips = (words) => words.filter((w) => !typed.includes(w)).map((w) =>
        $("<span>").addClass("comfyinject-trigger-chip").attr({ "data-word": w, title: "Add to trigger words" }).text(w).css({
            cursor: "pointer", border: "1px solid var(--SmartThemeBorderColor)", borderRadius: "10px",
            padding: "0 6px", margin: "2px 4px 0 0", display: "inline-block",
        }));

    const explicit = chips(suggestions.explicit);
    const tags = chips(suggestions.tags);
    if (suggestions.explicit.length === 0 && suggestions.tags.length === 0) {
        container.append($("<small>").text("This LoRA file doesn't store trigger words or training tags."));
        return;
    }
    if (explicit.length > 0) {
        container.append($("<small>").css({ display: "block" }).text("Trigger words stored in the file:"), ...explicit);
    }
    if (tags.length > 0) {
        container.append($("<small>").css({ display: "block" }).text("Most common training tags (the trigger word is often among them):"), ...tags);
    }
}

/** Splits a comma-separated field into trimmed words. */
function splitWords(text) {
    return String(text ?? "").split(",").map((w) => w.trim()).filter(Boolean);
}

/** Loads and shows suggestions for every row currently in the panel. */
function refreshTriggerSuggestions() {
    $("#comfyinject_lora_list .comfyinject-lora-suggest").each(function () {
        const container = $(this);
        const file = container.attr("data-file");
        loadTriggerSuggestions(file).then((result) => {
            // The panel may have been re-rendered meanwhile; only fill a box still showing this file
            if (container.closest("body").length && container.attr("data-file") === file) {
                renderTriggerSuggestions(container, result);
            }
        });
    });
}

/** Saves the trigger words for a LoRA file (an empty field removes them). */
function saveTriggerWords(file, text) {
    const settings = getSettings();
    const triggers = { ...(settings.lora_triggers ?? {}) };
    const clean = splitWords(text).join(", ");
    if (clean) triggers[file] = clean;
    else delete triggers[file];
    settings.lora_triggers = triggers;
    saveSettings();
}

/**
 * Renders the LoRA panel for the checked workflow from the live settings.
 */
function renderLoraPanel() {
    const panel = $("#comfyinject_lora_panel");
    const found = loraFound;
    if (!found || found.status === "invalid") {
        panel.hide();
        return;
    }
    const settings = getSettings();
    const separate = !!settings.lora_separate_strengths;
    const match = matchLoraOverrides(found, settings.lora_overrides, settings.workflow);

    const list = $("#comfyinject_lora_list").empty();
    const missing = [];
    const loras = found.status === "ok" ? found.loras : [];
    for (const lora of loras) {
        const entry = match.applied[lora.nodeId];
        const value = effectiveLora(lora, entry, separate);
        if (Array.isArray(loraAvailable) && !loraAvailable.includes(value.lora_name)) {
            missing.push({ label: lora.label, lora_name: value.lora_name });
        }
        list.append(buildLoraRow(lora, entry, value, separate));
    }

    $("#comfyinject_lora_separate").prop("checked", separate);
    $("#comfyinject_lora_separate_row").toggle(loras.some((l) => l.hasClip));
    renderNote($("#comfyinject_lora_note"), describeLoraLines(found, match, {
        available: loraAvailable === undefined ? [] : loraAvailable,
        missing,
    }));
    panel.show();
    refreshTriggerSuggestions();
}

/**
 * Changes (patch) or removes (null) one LoRA's adjustment and saves it.
 * Adjustments are kept for one workflow only; ones that no longer fit the
 * workflow are dropped at this point.
 */
function updateLoraEntry(nodeId, patch) {
    const settings = getSettings();
    const found = loraFound;
    if (!found || found.status !== "ok" || loraFoundFor !== settings.workflow) return;
    const lora = found.loras.find((l) => l.nodeId === nodeId);
    if (!lora) return;

    const { applied } = matchLoraOverrides(found, settings.lora_overrides, settings.workflow);
    const loras = { ...applied };
    if (patch === null) {
        delete loras[nodeId];
    } else {
        const base = loras[nodeId] ?? {
            file_name: lora.lora_name,
            enabled: true,
            lora_name: lora.lora_name,
            strength_model: lora.strength_model,
            strength_clip: lora.strength_clip,
        };
        loras[nodeId] = { ...base, ...patch };
    }
    settings.lora_overrides = { workflow: settings.workflow, loras };
    saveSettings();
}

/**
 * Wires the LoRA panel controls (rows are re-rendered, so events are delegated).
 */
function wireLoraEvents() {
    const list = $("#comfyinject_lora_list");
    const nodeOf = (el) => String($(el).closest(".comfyinject-lora-row").data("node"));

    list.on("change", ".comfyinject-lora-enabled", function () {
        updateLoraEntry(nodeOf(this), { enabled: $(this).prop("checked") });
        renderLoraPanel();
    });
    list.on("change", ".comfyinject-lora-file", function () {
        updateLoraEntry(nodeOf(this), { lora_name: String($(this).val()) });
        renderLoraPanel();
    });
    // Strengths save while typing; the panel re-renders when the field is left
    list.on("input", ".comfyinject-lora-model", function () {
        const v = parseFloat($(this).val());
        if (!Number.isFinite(v)) return;
        // With one strength per LoRA, the text encoder follows the model strength
        updateLoraEntry(nodeOf(this), getSettings().lora_separate_strengths ? { strength_model: v } : { strength_model: v, strength_clip: v });
    });
    list.on("input", ".comfyinject-lora-clip", function () {
        const v = parseFloat($(this).val());
        if (Number.isFinite(v)) updateLoraEntry(nodeOf(this), { strength_clip: v });
    });
    // The ± buttons nudge their field by 0.1 and save like typing does; no
    // re-render, so clicking doesn't rebuild the rows under the pointer. In
    // joined mode the clip strength is stored alongside, so both stay in step.
    list.on("click", ".comfyinject-lora-step", function () {
        // The button's own field only — never a neighbour's (a row can have two)
        const input = $(this).siblings("." + $(this).attr("data-target"));
        const v = parseFloat(input.val());
        if (!Number.isFinite(v)) return;
        // Round to 2 decimals: 0.7 - 0.1 is 0.6000000000000001 in floats
        const next = Math.round((v + Number($(this).attr("data-dir")) * 0.1) * 100) / 100;
        input.val(next);
        if (input.hasClass("comfyinject-lora-clip")) updateLoraEntry(nodeOf(input), { strength_clip: next });
        else updateLoraEntry(nodeOf(input), getSettings().lora_separate_strengths ? { strength_model: next } : { strength_model: next, strength_clip: next });
        // The nudge is an adjustment now, so this row should already show what a
        // re-render would: the ↺ button, and the "workflow sets…" hint gone.
        // This row only — the panel must not rebuild under the pointer.
        const row = $(this).closest(".comfyinject-lora-row");
        if (getSettings().lora_overrides?.loras?.[nodeOf(row)]) {
            if (!row.find(".comfyinject-lora-reset").length) row.find(".comfyinject-lora-head").append(loraResetButton());
            row.find(".comfyinject-lora-hint").remove();
        }
    });
    list.on("change", ".comfyinject-lora-model, .comfyinject-lora-clip", () => renderLoraPanel());
    // Trigger words save while typing (raw, so typing a comma isn't undone);
    // they're tidied when the field is left
    list.on("input", ".comfyinject-lora-triggers", function () {
        const settings = getSettings();
        const file = $(this).attr("data-file");
        const triggers = { ...(settings.lora_triggers ?? {}) };
        if ($(this).val().trim()) triggers[file] = $(this).val();
        else delete triggers[file];
        settings.lora_triggers = triggers;
        saveSettings();
    });
    list.on("change", ".comfyinject-lora-triggers", function () {
        saveTriggerWords($(this).attr("data-file"), $(this).val());
        $(this).val(getSettings().lora_triggers[$(this).attr("data-file")] ?? "");
        const suggest = $(this).closest(".comfyinject-lora-row").find(".comfyinject-lora-suggest");
        loadTriggerSuggestions(suggest.attr("data-file")).then((r) => renderTriggerSuggestions(suggest, r));
    });
    list.on("click", ".comfyinject-trigger-chip", function () {
        const row = $(this).closest(".comfyinject-lora-row");
        const field = row.find(".comfyinject-lora-triggers");
        const words = splitWords(field.val());
        words.push($(this).attr("data-word"));
        saveTriggerWords(field.attr("data-file"), words.join(", "));
        field.val(getSettings().lora_triggers[field.attr("data-file")] ?? "");
        const suggest = row.find(".comfyinject-lora-suggest");
        loadTriggerSuggestions(suggest.attr("data-file")).then((r) => renderTriggerSuggestions(suggest, r));
    });
    list.on("click", ".comfyinject-lora-reset", function () {
        updateLoraEntry(nodeOf(this), null);
        renderLoraPanel();
    });

    $("#comfyinject_lora_separate").on("change", function () {
        getSettings().lora_separate_strengths = $(this).prop("checked");
        saveSettings();
        renderLoraPanel();
    });
}

/**
 * Fetches checkpoints from ComfyUI and populates the dropdown.
 * Called on init and when the arrow button is clicked.
 * @param {boolean} [showToast=true] - Whether to show a toast notification
 */
async function refreshCheckpointList(showToast = true) {
    const checkpoints = await fetchCheckpoints();
    const dropdown = $("#comfyinject_checkpoint_dropdown");
    dropdown.empty();

    if (checkpoints.length > 0) {
        const current = getSettings().checkpoint;
        for (const name of checkpoints) {
            dropdown.append(
                `<div class="comfyinject-checkpoint-option" data-value="${name}" style="padding: 6px 10px; cursor: pointer; ${name === current ? "font-weight: bold;" : ""}">${name}</div>`
            );
        }
        if (showToast) {
            toastr.success(`Found ${checkpoints.length} checkpoint(s)`, "ComfyInject");
        }
    } else if (showToast) {
        toastr.warning("Could not reach ComfyUI. Is it running?", "ComfyInject");
    }
}

/**
 * Updates the resolution lock inputs visibility and the per-token
 * resolution inputs opacity based on the lock state.
 * @param {boolean} locked - Whether resolution lock is enabled
 */
function updateResolutionLockUI(locked) {
    $("#comfyinject_resolution_lock_inputs").toggle(locked);
    // Dim the per-token inputs when locked so it's obvious they're being ignored
    $("#comfyinject_resolutions").css("opacity", locked ? 0.4 : 1.0);
    $("#comfyinject_resolutions").css("pointer-events", locked ? "none" : "auto");
}

/**
 * Updates the shot lock inputs visibility and the per-token
 * shot tag inputs opacity based on the lock state.
 * @param {boolean} locked - Whether shot lock is enabled
 */
function updateShotLockUI(locked) {
    $("#comfyinject_shot_lock_inputs").toggle(locked);
    // Dim the per-token inputs when locked so it's obvious they're being ignored
    $("#comfyinject_shot_tags").css("opacity", locked ? 0.4 : 1.0);
    $("#comfyinject_shot_tags").css("pointer-events", locked ? "none" : "auto");
}

/**
 * Updates the seed lock inputs visibility and the custom seed input
 * visibility based on the lock state and selected mode.
 * @param {boolean} locked - Whether seed lock is enabled
 */
function updateSeedLockUI(locked) {
    $("#comfyinject_seed_lock_inputs").toggle(locked);
    // Show the custom seed input only when mode is CUSTOM
    const mode = $("#comfyinject_seed_lock_mode").val();
    $("#comfyinject_seed_lock_custom_input").toggle(locked && mode === "CUSTOM");
}


/**
 * Populates all input fields from current settings.
 */
function populateUI() {
    const settings = getSettings();

    $("#comfyinject_host").val(settings.comfy_host);
    $("#comfyinject_checkpoint").val(settings.checkpoint);
    $("#comfyinject_workflow").val(settings.workflow);
    $("#comfyinject_negative_prompt").val(settings.negative_prompt);
    $("#comfyinject_prepend_prompt").val(settings.prepend_prompt);
    $("#comfyinject_append_prompt").val(settings.append_prompt);
    $("#comfyinject_steps").val(settings.steps);
    $("#comfyinject_cfg").val(settings.cfg);
    $("#comfyinject_sampler").val(settings.sampler);
    $("#comfyinject_scheduler").val(settings.scheduler);
    $("#comfyinject_denoise").val(settings.denoise);
    $("#comfyinject_max_poll_attempts").val(settings.max_poll_attempts);
    $("#comfyinject_no_placeholder_mode").val(settings.no_placeholder_mode || "auto");

    // Resolution lock
    $("#comfyinject_resolution_lock_enabled").prop("checked", settings.resolution_lock_enabled);
    $("#comfyinject_resolution_lock_width").val(settings.resolution_lock.width);
    $("#comfyinject_resolution_lock_height").val(settings.resolution_lock.height);
    updateResolutionLockUI(settings.resolution_lock_enabled);

    // Populate resolutions
    const resContainer = $("#comfyinject_resolutions");
    resContainer.empty();
    for (const [token, res] of Object.entries(settings.resolutions)) {
        resContainer.append(`
            <div class="flex-container flexGap5 alignItemsCenter" style="margin-bottom: 4px;">
                <label style="width: 80px;">${token}</label>
                <input
                    type="number"
                    class="text_pole comfyinject-res-width"
                    data-token="${token}"
                    value="${res.width}"
                    min="64"
                    max="2048"
                    step="64"
                    style="width: 70px;"
                />
                <span>&times;</span>
                <input
                    type="number"
                    class="text_pole comfyinject-res-height"
                    data-token="${token}"
                    value="${res.height}"
                    min="64"
                    max="2048"
                    step="64"
                    style="width: 70px;"
                />
            </div>
        `);
    }

    // Shot lock
    $("#comfyinject_shot_lock_enabled").prop("checked", settings.shot_lock_enabled);
    const shotSelect = $("#comfyinject_shot_lock_value");
    shotSelect.empty();
    for (const token of Object.keys(settings.shot_tags)) {
        shotSelect.append(`<option value="${token}" ${token === settings.shot_lock ? "selected" : ""}>${token}</option>`);
    }
    updateShotLockUI(settings.shot_lock_enabled);

    // Seed lock
    $("#comfyinject_seed_lock_enabled").prop("checked", settings.seed_lock_enabled);
    $("#comfyinject_seed_lock_mode").val(settings.seed_lock_mode);
    $("#comfyinject_seed_lock_value").val(settings.seed_lock_value);
    updateSeedLockUI(settings.seed_lock_enabled);

    // Marker repair notifications
    $("#comfyinject_repair_toast_mode").val(settings.repair_toast_mode || "failures");

    // Populate shot tags
    const shotContainer = $("#comfyinject_shot_tags");
    shotContainer.empty();
    for (const [token, tags] of Object.entries(settings.shot_tags)) {
        shotContainer.append(`
            <div class="flex-container flexGap5 alignItemsCenter" style="margin-bottom: 4px;">
                <label style="width: 80px;">${token}</label>
                <input
                    type="text"
                    class="text_pole comfyinject-shot-tag"
                    data-token="${token}"
                    value="${tags}"
                />
            </div>
        `);
    }
}

/**
 * Wires up all input event listeners.
 */
function wireEvents() {
    // Host
    $("#comfyinject_host").on("input", function () {
        getSettings().comfy_host = $(this).val();
        saveSettings();
        scheduleModelCheck();
        clearTimeout(loraListTimer);
        loraListTimer = setTimeout(() => {
            if (loraFound?.status === "ok") fetchLoraList();
        }, 500);
    });

    // Checkpoint — text input
    $("#comfyinject_checkpoint").on("input", function () {
        getSettings().checkpoint = $(this).val();
        saveSettings();
        scheduleModelCheck();
    });

    // Checkpoint — arrow button toggles dropdown
    $("#comfyinject_checkpoint_arrow").on("click", function () {
        const dropdown = $("#comfyinject_checkpoint_dropdown");
        if (dropdown.children().length === 0) {
            // No checkpoints fetched yet — trigger a fetch
            refreshCheckpointList(true).then(() => {
                if ($("#comfyinject_checkpoint_dropdown").children().length > 0) {
                    dropdown.show();
                }
            });
        } else {
            dropdown.toggle();
        }
    });

    // Checkpoint — clicking an option fills the text input and closes the dropdown
    $("#comfyinject_checkpoint_dropdown").on("click", ".comfyinject-checkpoint-option", function () {
        const value = $(this).data("value");
        $("#comfyinject_checkpoint").val(value);
        getSettings().checkpoint = value;
        saveSettings();
        $("#comfyinject_checkpoint_dropdown").hide();
        checkModel();
    });

    // Checkpoint — hover highlight
    $("#comfyinject_checkpoint_dropdown").on("mouseenter", ".comfyinject-checkpoint-option", function () {
        $(this).css("background", "var(--SmartThemeQuoteColor)");
    }).on("mouseleave", ".comfyinject-checkpoint-option", function () {
        $(this).css("background", "");
    });

    // Close dropdown when clicking outside
    $(document).on("click", function (e) {
        if (!$(e.target).closest("#comfyinject_checkpoint_arrow, #comfyinject_checkpoint_dropdown").length) {
            $("#comfyinject_checkpoint_dropdown").hide();
        }
    });

    // Workflow — debounced validation after typing stops
    let workflowValidateTimer = null;
    $("#comfyinject_workflow").on("input", function () {
        getSettings().workflow = $(this).val();
        saveSettings();
        // The panel belongs to the previous file until the new one is checked
        hideLoraPanel();

        // Debounce — validate 1.5s after the user stops typing
        clearTimeout(workflowValidateTimer);
        workflowValidateTimer = setTimeout(() => {
            validateWorkflow($(this).val());
        }, 1500);
    });

    // Negative prompt
    $("#comfyinject_negative_prompt").on("input", function () {
        getSettings().negative_prompt = $(this).val();
        saveSettings();
    });

    // Prepend prompt
    $("#comfyinject_prepend_prompt").on("input", function () {
        getSettings().prepend_prompt = $(this).val();
        saveSettings();
    });

    // Append prompt
    $("#comfyinject_append_prompt").on("input", function () {
        getSettings().append_prompt = $(this).val();
        saveSettings();
    });

    // Steps
    $("#comfyinject_steps").on("input", function () {
        getSettings().steps = parseInt($(this).val(), 10);
        saveSettings();
    });

    // CFG
    $("#comfyinject_cfg").on("input", function () {
        getSettings().cfg = parseFloat($(this).val());
        saveSettings();
    });

    // Sampler
    $("#comfyinject_sampler").on("input", function () {
        getSettings().sampler = $(this).val();
        saveSettings();
    });

    // Scheduler
    $("#comfyinject_scheduler").on("input", function () {
        getSettings().scheduler = $(this).val();
        saveSettings();
    });

    // Denoise
    $("#comfyinject_denoise").on("input", function () {
        getSettings().denoise = parseFloat($(this).val());
        saveSettings();
    });

    // Max poll attempts
    $("#comfyinject_max_poll_attempts").on("input", function () {
        getSettings().max_poll_attempts = parseInt($(this).val(), 10);
        saveSettings();
    });

    // Resolution lock — toggle
    $("#comfyinject_resolution_lock_enabled").on("change", function () {
        const locked = $(this).prop("checked");
        getSettings().resolution_lock_enabled = locked;
        updateResolutionLockUI(locked);
        saveSettings();
    });

    // Resolution lock — width
    $("#comfyinject_resolution_lock_width").on("input", function () {
        getSettings().resolution_lock.width = parseInt($(this).val(), 10);
        saveSettings();
    });

    // Resolution lock — height
    $("#comfyinject_resolution_lock_height").on("input", function () {
        getSettings().resolution_lock.height = parseInt($(this).val(), 10);
        saveSettings();
    });

    // Resolutions — width
    $("#comfyinject_resolutions").on("input", ".comfyinject-res-width", function () {
        const token = $(this).data("token");
        getSettings().resolutions[token].width = parseInt($(this).val(), 10);
        saveSettings();
    });

    // Resolutions — height
    $("#comfyinject_resolutions").on("input", ".comfyinject-res-height", function () {
        const token = $(this).data("token");
        getSettings().resolutions[token].height = parseInt($(this).val(), 10);
        saveSettings();
    });

    // Shot lock — toggle
    $("#comfyinject_shot_lock_enabled").on("change", function () {
        const locked = $(this).prop("checked");
        getSettings().shot_lock_enabled = locked;
        updateShotLockUI(locked);
        saveSettings();
    });

    // Shot lock — dropdown
    $("#comfyinject_shot_lock_value").on("change", function () {
        getSettings().shot_lock = $(this).val();
        saveSettings();
    });

    // Shot tags
    $("#comfyinject_shot_tags").on("input", ".comfyinject-shot-tag", function () {
        const token = $(this).data("token");
        getSettings().shot_tags[token] = $(this).val();
        saveSettings();
    });

    // Gallery button
    $("#comfyinject_gallery_btn").on("click", function () {
        openGallery();
    });

    // Advanced settings toggle
    $("#comfyinject_advanced_toggle").on("click", function () {
        $("#comfyinject_advanced_block").toggle();
    });

    // Resolutions toggle
    $("#comfyinject_resolutions_toggle").on("click", function () {
        $("#comfyinject_resolutions_block").toggle();
    });

    // Shot tags toggle
    $("#comfyinject_shot_tags_toggle").on("click", function () {
        $("#comfyinject_shot_tags_block").toggle();
    });

    // Seed lock block toggle
    $("#comfyinject_seed_lock_toggle").on("click", function () {
        $("#comfyinject_seed_lock_block").toggle();
    });


    // Seed lock — toggle
    $("#comfyinject_seed_lock_enabled").on("change", function () {
        const locked = $(this).prop("checked");
        getSettings().seed_lock_enabled = locked;
        updateSeedLockUI(locked);
        saveSettings();
    });

    // Seed lock — mode dropdown
    $("#comfyinject_seed_lock_mode").on("change", function () {
        getSettings().seed_lock_mode = $(this).val();
        // Show/hide the custom seed input based on mode
        $("#comfyinject_seed_lock_custom_input").toggle($(this).val() === "CUSTOM");
        saveSettings();
    });

    // Seed lock — custom value
    $("#comfyinject_seed_lock_value").on("input", function () {
        getSettings().seed_lock_value = parseInt($(this).val(), 10);
        saveSettings();
    });

    // No-placeholder workflows mode
    $("#comfyinject_no_placeholder_mode").on("change", function () {
        getSettings().no_placeholder_mode = $(this).val();
        saveSettings();
        validateWorkflow(getSettings().workflow, { quietSuccess: true });
    });

    // Marker repair notifications
    $("#comfyinject_repair_toast_mode").on("change", function () {
        getSettings().repair_toast_mode = $(this).val();
        saveSettings();
    });

    // Reset button — resets everything except comfy_host, checkpoint, and workflow
    $("#comfyinject_reset").on("click", function () {
        const settings = getSettings();
        const { comfy_host, checkpoint, workflow, profiles, active_profile, lora_overrides, lora_separate_strengths, lora_triggers } = settings;

        // Reset to defaults
        Object.assign(settings, structuredClone(defaultSettings));

        // Restore connection settings
        settings.comfy_host = comfy_host;
        settings.checkpoint = checkpoint;
        settings.workflow = workflow;
        // LoRA adjustments belong with the workflow, not Advanced Settings
        settings.lora_overrides = lora_overrides;
        settings.lora_separate_strengths = lora_separate_strengths;
        settings.lora_triggers = lora_triggers;

        // Restore the profile store — resetting the live values must never delete
        // saved profiles. The active profile stays selected and shows as modified.
        settings.profiles = profiles;
        settings.active_profile = active_profile;

        saveSettings();
        populateUI();

        toastr.success("Advanced settings reset to defaults!", "ComfyInject");
    });
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

/** Escapes text for safe interpolation into popup HTML. */
function escapeHtml(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Asks the user for a line of text using ST's popup, falling back to the browser
 * prompt on ST builds that don't expose Popup on the context.
 * @returns {Promise<string|null>} The entered text, or null if cancelled
 */
async function askText(header, text, defaultValue = "") {
    const { Popup } = SillyTavern.getContext();
    if (Popup?.show?.input) {
        return await Popup.show.input(escapeHtml(header), escapeHtml(text), defaultValue);
    }
    return window.prompt(`${header}\n\n${text}`, defaultValue);
}

/**
 * Asks the user a yes/no question.
 * @returns {Promise<boolean>}
 */
async function askConfirm(header, text) {
    const { Popup, POPUP_RESULT } = SillyTavern.getContext();
    if (Popup?.show?.confirm) {
        const result = await Popup.show.confirm(escapeHtml(header), escapeHtml(text));
        return result === (POPUP_RESULT?.AFFIRMATIVE ?? 1);
    }
    return window.confirm(`${header}\n\n${text}`);
}

/**
 * Rebuilds the profile dropdown and button states from settings.
 */
function renderProfileBar() {
    const select = $("#comfyinject_profile_select");
    const active = getActiveProfile();

    select.empty();
    // .text() rather than string interpolation so names can't inject markup
    select.append($("<option>").val("").text("— No profile —"));
    for (const name of listProfiles()) {
        select.append($("<option>").val(name).text(name));
    }
    select.val(active);

    // Rename / delete only make sense with a profile selected
    $("#comfyinject_profile_rename, #comfyinject_profile_delete")
        .toggleClass("disabled", !active)
        .css({ opacity: active ? 1 : 0.4, "pointer-events": active ? "auto" : "none" });

    updateProfileStatus();
}

/**
 * Shows or hides the "unsaved changes" line under the profile bar.
 */
function updateProfileStatus() {
    $("#comfyinject_profile_status").toggle(isDirty());
}

/**
 * Re-renders every input after the live settings were swapped out underneath them.
 */
function refreshAfterProfileChange() {
    populateUI();
    renderProfileBar();
    // Re-render the checkpoint dropdown so the bold "current" entry follows the profile
    refreshCheckpointList(false);
}

/**
 * Prompts for a new profile name, handling validation and overwrite confirmation.
 * @returns {Promise<string|null>} The confirmed name, or null if cancelled
 */
async function promptNewProfileName(header, defaultValue) {
    const raw = await askText(header, "Profile name:", defaultValue);
    if (raw === null) return null;

    const check = validateName(raw);
    if (!check.ok) {
        toastr.error(check.error, "ComfyInject");
        return null;
    }

    if (profileExists(check.name)) {
        const overwrite = await askConfirm(
            "Overwrite profile?",
            `A profile named "${check.name}" already exists. Replace it with the current settings?`,
        );
        if (!overwrite) return null;
    }

    return check.name;
}

/**
 * Wires up the profile bar controls.
 */
function wireProfileEvents() {
    // Switch profile
    $("#comfyinject_profile_select").on("change", async function () {
        const target = String($(this).val() ?? "");
        const current = getActiveProfile();
        if (target === current) return;

        if (isDirty()) {
            const discard = await askConfirm(
                "Discard unsaved changes?",
                `"${current}" has unsaved changes. Switching will lose them.`,
            );
            if (!discard) {
                $(this).val(current);
                return;
            }
        }

        if (target === "") {
            // Detach: keep the current values, just stop tracking a profile
            clearActiveProfile();
        } else {
            loadProfile(target);
            validateWorkflow(getSettings().workflow, { quietSuccess: true });
            toastr.info(`Loaded profile "${target}"`, "ComfyInject");
        }

        saveSettings();
        refreshAfterProfileChange();
    });

    // Save (overwrite active profile, or behave like Save As when none is active)
    $("#comfyinject_profile_save").on("click", async function () {
        const active = getActiveProfile();
        let name = active;

        if (!active) {
            name = await promptNewProfileName("Save profile", "");
            if (!name) return;
        }

        saveProfile(name);
        saveSettings();
        renderProfileBar();
        toastr.success(`Saved profile "${name}"`, "ComfyInject");
    });

    // Save As
    $("#comfyinject_profile_save_as").on("click", async function () {
        const active = getActiveProfile();
        const name = await promptNewProfileName("Save as new profile", active ? `${active} copy` : "");
        if (!name) return;

        saveProfile(name);
        saveSettings();
        renderProfileBar();
        toastr.success(`Saved profile "${name}"`, "ComfyInject");
    });

    // Rename
    $("#comfyinject_profile_rename").on("click", async function () {
        const active = getActiveProfile();
        if (!active) return;

        const raw = await askText("Rename profile", "New name:", active);
        if (raw === null) return;

        const check = validateName(raw);
        if (!check.ok) {
            toastr.error(check.error, "ComfyInject");
            return;
        }
        if (check.name === active) return;
        if (profileExists(check.name)) {
            toastr.error(`A profile named "${check.name}" already exists.`, "ComfyInject");
            return;
        }

        renameProfile(active, check.name);
        saveSettings();
        renderProfileBar();
        toastr.success(`Renamed to "${check.name}"`, "ComfyInject");
    });

    // Delete
    $("#comfyinject_profile_delete").on("click", async function () {
        const active = getActiveProfile();
        if (!active) return;

        const confirmed = await askConfirm(
            "Delete profile?",
            `Delete "${active}"? The current settings stay as they are; only the saved profile is removed.`,
        );
        if (!confirmed) return;

        deleteProfile(active);
        saveSettings();
        renderProfileBar();
        toastr.success(`Deleted profile "${active}"`, "ComfyInject");
    });
}

/**
 * Loads the settings HTML and initializes the UI.
 * Called once from index.js on load.
 */
export async function initUI() {
    const settingsHtml = await $.get(`/${EXTENSION_FOLDER}/settings.html`);
    $("#extensions_settings").append(settingsHtml);
    populateUI();
    renderProfileBar();
    wireEvents();
    wireProfileEvents();
    wireLoraEvents();

    // Silently try to populate the checkpoint list on load — no toast if ComfyUI isn't running
    refreshCheckpointList(false);

    // Show how the current workflow will be filled, without a success toast
    validateWorkflow(getSettings().workflow, { quietSuccess: true });
}
