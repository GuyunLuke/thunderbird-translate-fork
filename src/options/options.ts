import { getMessage, getLanguage, setLanguage, Lang } from "../i18n";

if (!browser) {
    console.warn('missing "browser"');
} else if (!browser.storage) {
    console.warn('missing "browser.storage"');
} else if (!browser.storage.local) {
    console.warn('missing "browser.storage.local"');
}

async function applyI18n(): Promise<void> {
    const textEls = Array.from(document.querySelectorAll("[data-i18n]"));
    await Promise.all(
        textEls.map(async (el) => {
            const key = el.getAttribute("data-i18n");
            if (key) {
                el.textContent = await getMessage(key);
            }
        }),
    );

    const placeholderEls = Array.from(
        document.querySelectorAll("[data-i18n-placeholder]"),
    );
    await Promise.all(
        placeholderEls.map(async (el) => {
            const key = el.getAttribute("data-i18n-placeholder");
            if (key) {
                (el as HTMLInputElement).placeholder = await getMessage(key);
            }
        }),
    );
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

const API_KEY_STORAGE_KEY: Record<string, string> = {
    gemini: "apiKeyGemini",
    deepseek: "apiKeyDeepSeek",
    openai: "apiKeyOpenAI",
};

const MODEL_STORAGE_KEY: Record<string, string> = {
    gemini: "modelGemini",
    deepseek: "modelDeepSeek",
    openai: "modelOpenAI",
};

const FALLBACK_MODELS_STORAGE_KEY: Record<string, string> = {
    gemini: "fallbackModelsGemini",
    deepseek: "fallbackModelsDeepSeek",
    openai: "fallbackModelsOpenAI",
};

// Cached candidate list per provider (result of the last successful /models
// fetch or successful "Save & Test"), separate from the user's selected models.
const MODEL_LIST_CACHE_KEY = "modelListCache";

const langSelect = document.getElementById("langSelect") as HTMLSelectElement;
const targetSelect = document.getElementById("targetSelect") as HTMLSelectElement;
const apiKeyInput = document.getElementById("apiKeyInput") as HTMLInputElement;
const apiKeyLabel = document.getElementById("apiKeyLabel") as HTMLLabelElement;
const apiModeSelect = document.getElementById("apiModeSelect") as HTMLSelectElement;
const modelSelect = document.getElementById("modelSelect") as HTMLSelectElement;
const fallbackModel1Select = document.getElementById(
    "fallbackModel1Select",
) as HTMLSelectElement;
const fallbackModel2Select = document.getElementById(
    "fallbackModel2Select",
) as HTMLSelectElement;
const baseUrlRow = document.getElementById("baseUrlRow") as HTMLDivElement;
const baseUrlInput = document.getElementById("baseUrlInput") as HTMLInputElement;
const statusPar = document.getElementById("status") as HTMLParagraphElement;
const testButton = document.getElementById("testButton") as HTMLButtonElement;
const fetchModelsButton = document.getElementById(
    "fetchModelsButton",
) as HTMLButtonElement;
const clearModelCacheButton = document.getElementById(
    "clearModelCacheButton",
) as HTMLButtonElement;
const autoShowCachedCheckbox = document.getElementById(
    "autoShowCachedCheckbox",
) as HTMLInputElement;
const cacheCountLabel = document.getElementById(
    "cacheCountLabel",
) as HTMLSpanElement;
const clearCacheButton = document.getElementById(
    "clearCacheButton",
) as HTMLButtonElement;

let statusTimer: number | undefined;

function currentMode(): string {
    return apiModeSelect.value;
}

// Gemini 1.x / 2.x models are retired and hidden from the dropdowns.
function isUnsupportedGeminiModel(model: string): boolean {
    return /^gemini-[12]\b/i.test((model || "").trim());
}

// Non-text variants returned by the models endpoint (image / TTS / live audio...).
function isNonTranslationGeminiModel(model: string): boolean {
    return /(?:-image|-tts|-live\b|robotics|nano-banana)/i.test(model || "");
}

async function showStatus(
    key: string,
    color: string,
    vars?: Record<string, string | number>,
): Promise<void> {
    statusPar.textContent = await getMessage(key, vars);
    statusPar.style.color = color;
    if (statusTimer !== undefined) {
        clearTimeout(statusTimer);
    }
    statusTimer = window.setTimeout(() => {
        statusPar.textContent = "";
    }, 5000);
}

async function loadKeyForMode(mode: string): Promise<void> {
    const storage = await messenger.storage.local.get([
        API_KEY_STORAGE_KEY[mode],
        "apiKey",
    ]);
    apiKeyInput.value =
        storage[API_KEY_STORAGE_KEY[mode]] ||
        (mode === "gemini" ? storage.apiKey : "") ||
        "";
}

function populateSelect(
    select: HTMLSelectElement,
    models: string[],
    selectedValue: string,
    includeNoneOption: boolean,
    noneLabel: string,
    preserveMissingSelection: boolean = false,
): void {
    select.innerHTML = "";
    if (includeNoneOption) {
        const noneOpt = document.createElement("option");
        noneOpt.value = "";
        noneOpt.textContent = noneLabel;
        select.appendChild(noneOpt);
    }

    const finalList = [...models];
    if (
        preserveMissingSelection &&
        selectedValue &&
        !finalList.includes(selectedValue)
    ) {
        finalList.unshift(selectedValue);
    }

    for (const name of finalList) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        select.appendChild(option);
    }

    if (selectedValue && finalList.includes(selectedValue)) {
        select.value = selectedValue;
    } else if (!includeNoneOption && finalList.length > 0) {
        select.value = finalList[0];
    } else {
        select.value = "";
    }
}

async function fillAllModelDropdowns(
    models: string[],
    preferredPrimary?: string,
    preferredFallbacks?: string[],
    preserveMissingSelection: boolean = true,
): Promise<void> {
    const noneLabel = await getMessage("fallbackNone");
    const primary =
        preferredPrimary !== undefined ? preferredPrimary : modelSelect.value;
    const fb1 =
        preferredFallbacks !== undefined
            ? preferredFallbacks[0] || ""
            : fallbackModel1Select.value;
    const fb2 =
        preferredFallbacks !== undefined
            ? preferredFallbacks[1] || ""
            : fallbackModel2Select.value;

    populateSelect(
        modelSelect,
        models,
        primary,
        false,
        noneLabel,
        preserveMissingSelection,
    );
    populateSelect(
        fallbackModel1Select,
        models,
        fb1,
        true,
        noneLabel,
        preserveMissingSelection,
    );
    populateSelect(
        fallbackModel2Select,
        models,
        fb2,
        true,
        noneLabel,
        preserveMissingSelection,
    );
}

// Strictly reconcile the current selection against a freshly fetched list:
// keep what is still offered, drop anything missing, and never re-insert a
// stale value (which is what made retired model ids linger in the dropdowns).
function reconcileModelSelection(
    models: string[],
    currentPrimary: string,
    currentFb1: string,
    currentFb2: string,
): { primary: string; fallbacks: [string, string] } {
    const primary = models.includes(currentPrimary)
        ? currentPrimary
        : models[0] || "";
    // Compact surviving fallbacks so a valid slot 2 moves up into slot 1
    // instead of leaving a visible gap.
    const validFallbacks: string[] = [];
    for (const candidate of [currentFb1, currentFb2]) {
        if (
            candidate &&
            candidate !== primary &&
            models.includes(candidate) &&
            !validFallbacks.includes(candidate)
        ) {
            validFallbacks.push(candidate);
        }
    }
    return {
        primary,
        fallbacks: [validFallbacks[0] || "", validFallbacks[1] || ""],
    };
}

function readModelListCache(storageValue: unknown): Record<string, string[]> {
    if (
        !storageValue ||
        typeof storageValue !== "object" ||
        Array.isArray(storageValue)
    ) {
        return {};
    }
    const out: Record<string, string[]> = {};
    for (const [mode, list] of Object.entries(
        storageValue as Record<string, unknown>,
    )) {
        if (Array.isArray(list)) {
            out[mode] = list.filter(
                (m): m is string => typeof m === "string" && m.length > 0,
            );
        }
    }
    return out;
}

async function saveModelListCacheForMode(
    mode: string,
    models: string[],
): Promise<void> {
    const storage = await messenger.storage.local.get(MODEL_LIST_CACHE_KEY);
    const cache = readModelListCache(storage[MODEL_LIST_CACHE_KEY]);
    cache[mode] = models;
    await messenger.storage.local.set({ [MODEL_LIST_CACHE_KEY]: cache });
}

// True only when the form holds the same credentials already saved for this
// provider. If the user is exploring a new key / endpoint that has not passed
// "Save & Test" yet, a model refresh must not persist anything.
async function isConnectionMatchingSaved(mode: string): Promise<boolean> {
    const storage = await messenger.storage.local.get([
        API_KEY_STORAGE_KEY[mode],
        "apiKey",
        "baseUrl",
    ]);
    const savedKey: string = (
        storage[API_KEY_STORAGE_KEY[mode]] ||
        (mode === "gemini" ? storage.apiKey : "") ||
        ""
    ).trim();
    const formKey = apiKeyInput.value.trim();
    if (!savedKey || savedKey !== formKey) {
        return false;
    }
    if (mode === "openai") {
        const savedUrl = (storage.baseUrl || "").trim().replace(/\/+$/, "");
        const formUrl = baseUrlInput.value.trim().replace(/\/+$/, "");
        return savedUrl === formUrl;
    }
    return true;
}

async function clearModelCacheForCurrentMode(): Promise<void> {
    const mode = currentMode();
    const storage = await messenger.storage.local.get(MODEL_LIST_CACHE_KEY);
    const cache = readModelListCache(storage[MODEL_LIST_CACHE_KEY]);
    delete cache[mode];

    const keysToRemove = [
        MODEL_STORAGE_KEY[mode],
        FALLBACK_MODELS_STORAGE_KEY[mode],
        ...(mode === "gemini" ? ["model"] : []),
    ];
    await messenger.storage.local.remove(keysToRemove);
    await messenger.storage.local.set({ [MODEL_LIST_CACHE_KEY]: cache });

    // Reset only the current provider's dropdowns; keys, base URL and the
    // other providers' selections stay untouched.
    await fillAllModelDropdowns([], "", ["", ""], false);
    await showStatus("modelCacheCleared", "green");
}

async function persistModelsForMode(mode: string): Promise<void> {
    const fallbacks = [fallbackModel1Select.value, fallbackModel2Select.value];
    await messenger.storage.local.set({
        ...(modelSelect.value ? { [MODEL_STORAGE_KEY[mode]]: modelSelect.value } : {}),
        [FALLBACK_MODELS_STORAGE_KEY[mode]]: fallbacks,
    });
}

async function restoreSavedModelsForMode(mode: string): Promise<void> {
    const storage = await messenger.storage.local.get([
        MODEL_STORAGE_KEY[mode],
        FALLBACK_MODELS_STORAGE_KEY[mode],
        MODEL_LIST_CACHE_KEY,
        "model",
    ]);
    let savedModel: string =
        storage[MODEL_STORAGE_KEY[mode]] ||
        (mode === "gemini" ? storage.model : "") ||
        "";
    let savedFallbacks: string[] = Array.isArray(
        storage[FALLBACK_MODELS_STORAGE_KEY[mode]],
    )
        ? storage[FALLBACK_MODELS_STORAGE_KEY[mode]]
        : [];
    if (mode === "gemini") {
        // Gemini 1.x / 2.x are retired; ignore legacy saved values.
        if (isUnsupportedGeminiModel(savedModel)) {
            savedModel = "";
        }
        savedFallbacks = savedFallbacks.filter(
            (m) => !isUnsupportedGeminiModel(m),
        );
        // Promote the first surviving fallback to primary and shift the rest,
        // so the promoted model does not also stay in a fallback slot.
        if (!savedModel && savedFallbacks.length) {
            savedModel = savedFallbacks[0];
            savedFallbacks = savedFallbacks.slice(1);
        }
        savedFallbacks = savedFallbacks.filter((m) => m !== savedModel);
    }

    // Prefer the cached candidate list from the last successful fetch; fall
    // back to the saved values so a fresh install or offline visit still shows
    // the user's current selection. Missing saved values may be re-inserted
    // here only (offline echo); a fetch or "Clear model cache" replaces them.
    const cachedList = readModelListCache(storage[MODEL_LIST_CACHE_KEY])[mode] || [];
    const seedModels = cachedList.length
        ? cachedList
        : [savedModel, ...savedFallbacks].filter(Boolean);
    await fillAllModelDropdowns(
        Array.from(new Set(seedModels)),
        savedModel,
        savedFallbacks,
        true,
    );
}

async function updateModeUI(): Promise<void> {
    const mode = currentMode();
    const isOpenAI = mode === "openai";

    baseUrlRow.style.display = isOpenAI ? "" : "none";
    if (!isOpenAI) {
        baseUrlInput.value = "";
    } else {
        const storage = await messenger.storage.local.get("baseUrl");
        baseUrlInput.value = storage.baseUrl || "";
    }

    const providerNames: Record<string, string> = {
        gemini: await getMessage("providerGemini"),
        deepseek: await getMessage("providerDeepSeek"),
        openai: await getMessage("providerOpenAI"),
    };
    apiKeyLabel.textContent = `${providerNames[mode]} ${await getMessage("apiKey")}`;

    await loadKeyForMode(mode);
    await restoreSavedModelsForMode(mode);
}

apiModeSelect.addEventListener("change", async () => {
    // Persist only the provider selection. Credentials (apiKey / baseUrl) are
    // saved exclusively by a successful "Save & Test", so an unsaved or wrong
    // key can never overwrite the working one, and the key/base URL inputs still
    // hold the previous provider's values at this point. The model list is only
    // fetched on demand via the "Fetch model list" button.
    await messenger.storage.local.set({ apiMode: currentMode() });
    await updateModeUI();
});

// Only persist selection changes when the form already holds the saved
// credentials for this provider. If the user typed a new key / OpenAI base URL
// without passing "Save & Test" yet, picking from the freshly fetched list must
// not write new-endpoint models into the old endpoint's saved configuration.
async function persistModelSelectionIfSaved(): Promise<void> {
    const mode = currentMode();
    if (await isConnectionMatchingSaved(mode)) {
        await persistModelsForMode(mode);
    }
}

modelSelect.addEventListener("change", () => {
    void persistModelSelectionIfSaved();
});
fallbackModel1Select.addEventListener("change", () => {
    void persistModelSelectionIfSaved();
});
fallbackModel2Select.addEventListener("change", () => {
    void persistModelSelectionIfSaved();
});
targetSelect.addEventListener("change", () => {
    void messenger.storage.local.set({ targetLang: targetSelect.value });
});
autoShowCachedCheckbox.addEventListener("change", () => {
    void messenger.storage.local.set({
        autoShowCached: autoShowCachedCheckbox.checked,
    });
});

// Fetching the model list is an explicit action: it probes the provider's
// /models endpoint with the key currently typed in the form, strictly
// reconciles the selection against the fresh list (stale ids are dropped,
// valid fallback slots are kept) and only persists when the form already holds
// the saved credentials for this provider.
fetchModelsButton.onclick = async () => {
    const mode = currentMode();
    const key = apiKeyInput.value.trim();
    if (!key) {
        await showStatus("enterApiKey", "red");
        return;
    }
    fetchModelsButton.disabled = true;
    try {
        const models = await fetchModelList(mode, key);
        // Provider or key may have changed while the request was in flight:
        // never pour one provider's models into another.
        if (currentMode() !== mode || apiKeyInput.value.trim() !== key) {
            return;
        }
        if (!models.length) {
            await showStatus("modelsFetchFailed", "red");
            return;
        }
        const { primary, fallbacks } = reconcileModelSelection(
            models,
            modelSelect.value,
            fallbackModel1Select.value,
            fallbackModel2Select.value,
        );
        // Strict mode: only the fresh list is shown, so a stale saved model can
        // never be re-inserted into the dropdowns.
        await fillAllModelDropdowns(models, primary, fallbacks, false);
        if (await isConnectionMatchingSaved(mode)) {
            await saveModelListCacheForMode(mode, models);
            await persistModelsForMode(mode);
        }
        await showStatus("modelsFetched", "green", { count: models.length });
    } finally {
        fetchModelsButton.disabled = false;
    }
};

clearModelCacheButton.onclick = async () => {
    await clearModelCacheForCurrentMode();
};

langSelect.addEventListener("change", async () => {
    await setLanguage(langSelect.value as Lang);
    await applyI18n();
    await updateModeUI();
    await refreshCacheStats();
});

async function fetchModelList(mode: string, apiKey: string): Promise<string[]> {
    try {
        if (mode === "gemini") {
            const resp = await fetch(
                "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
                {
                    headers: { "x-goog-api-key": apiKey },
                },
            );
            if (!resp.ok) {
                return [];
            }
            const data = await resp.json();
            return (data.models || [])
                .filter(
                    (m: { name?: string; supportedGenerationMethods?: string[] }) =>
                        Array.isArray(m.supportedGenerationMethods) &&
                        m.supportedGenerationMethods.includes("generateContent"),
                )
                .map((m: { name?: string }) => (m.name || "").replace(/^models\//, ""))
                .filter(
                    (name: string) =>
                        Boolean(name) &&
                        !isUnsupportedGeminiModel(name) &&
                        !isNonTranslationGeminiModel(name),
                );
        }

        const baseUrl =
            mode === "deepseek"
                ? DEFAULT_DEEPSEEK_BASE_URL
                : (baseUrlInput.value.trim() || DEFAULT_OPENAI_BASE_URL).replace(
                    /\/+$/,
                    "",
                );
        const resp = await fetch(`${baseUrl}/models`, {
            headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!resp.ok) {
            return [];
        }
        const data = await resp.json();
        return (data.data || [])
            .map((m: { id?: string }) => m.id)
            .filter(Boolean);
    } catch (error) {
        console.warn("Failed to fetch model list:", error);
        return [];
    }
}

async function refreshCacheStats(): Promise<void> {
    try {
        const res = (await browser.runtime.sendMessage({
            action: "getCacheStats",
        })) as { count?: number } | undefined;
        const count = res?.count ?? 0;
        cacheCountLabel.textContent = await getMessage("cacheCountText", { count });
    } catch {
        cacheCountLabel.textContent = "";
    }
}

clearCacheButton.onclick = async () => {
    await browser.runtime.sendMessage({ action: "clearCache" });
    await refreshCacheStats();
    await showStatus("cacheCleared", "green");
};

function hasOption(select: HTMLSelectElement, value: string): boolean {
    return Array.from(select.children).some(
        (child) => (child as HTMLOptionElement).value === value,
    );
}

testButton.onclick = async () => {
    const mode = currentMode();
    const apiKey = apiKeyInput.value.trim();

    if (!apiKey) {
        await showStatus("enterApiKey", "red");
        return;
    }

    if (!modelSelect.value) {
        await showStatus("selectModelFirst", "red");
        return;
    }

    const fallbacks = [
        fallbackModel1Select.value,
        fallbackModel2Select.value,
    ].filter(Boolean);
    const targetLang = targetSelect.value === "auto" ? undefined : targetSelect.value;
    const baseUrl = mode === "openai" ? baseUrlInput.value.trim() : "";

    testButton.disabled = true;
    await showStatus("testingModels", "#555");
    let testResult: { results?: Array<{ model: string; ok: boolean; reason?: string }> } | undefined;
    try {
        testResult = (await browser.runtime.sendMessage({
            action: "testModels",
            config: {
                apiMode: mode,
                apiKey,
                model: modelSelect.value,
                fallbackModels: fallbacks,
                baseUrl,
            },
            targetLang,
        })) as typeof testResult;
    } catch (error) {
        console.warn("Error testing models:", error);
        await showStatus("testError", "red");
        return;
    } finally {
        testButton.disabled = false;
    }

    const results = testResult?.results;
    if (!Array.isArray(results) || results.length === 0) {
        await showStatus("testError", "red");
        return;
    }

    const failed = results.find((r) => !r.ok);
    if (failed) {
        await showStatus("testFailed", "red", {
            model: failed.model,
            reason: failed.reason || "error",
        });
        return;
    }

    // All configured models answered a real (tiny) translation request:
    // only now persist the verified credentials and settings.
    const primaryModel = results[0]?.model || modelSelect.value;
    if (primaryModel && !hasOption(modelSelect, primaryModel)) {
        const option = document.createElement("option");
        option.value = primaryModel;
        option.textContent = primaryModel;
        modelSelect.appendChild(option);
    }
    if (primaryModel) {
        modelSelect.value = primaryModel;
    }

    await messenger.storage.local.set({
        [API_KEY_STORAGE_KEY[mode]]: apiKey,
        ...(primaryModel ? { [MODEL_STORAGE_KEY[mode]]: primaryModel } : {}),
        [FALLBACK_MODELS_STORAGE_KEY[mode]]: [
            fallbackModel1Select.value,
            fallbackModel2Select.value,
        ],
        apiMode: mode,
        targetLang: targetSelect.value,
        autoShowCached: autoShowCachedCheckbox.checked,
        baseUrl,
    });
    // Keep the cached candidate list in sync so the next visit can show the
    // full dropdown list without fetching again.
    const currentOptions = Array.from(modelSelect.children)
        .map((child) => (child as HTMLOptionElement).value)
        .filter(Boolean);
    if (currentOptions.length) {
        await saveModelListCacheForMode(mode, currentOptions);
    }
    await showStatus("testPassed", "green", {
        models: results.map((r) => r.model).join(", "),
    });
};

(async () => {
    const storage = await messenger.storage.local.get([
        "apiMode",
        "baseUrl",
        "language",
        "targetLang",
        "autoShowCached",
    ]);
    const language = await getLanguage();
    langSelect.value = language;
    targetSelect.value = storage.targetLang || "auto";
    autoShowCachedCheckbox.checked = storage.autoShowCached !== false;

    await applyI18n();

    if (storage.apiMode === "openai" || storage.apiMode === "deepseek") {
        apiModeSelect.value = storage.apiMode;
    }
    if (storage.baseUrl && storage.apiMode === "openai") {
        baseUrlInput.value = storage.baseUrl;
    }

    await updateModeUI();
    await refreshCacheStats();
})();
