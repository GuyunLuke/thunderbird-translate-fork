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
let modelProbeTimer: number | undefined;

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

async function showStatus(key: string, color: string): Promise<void> {
    statusPar.textContent = await getMessage(key);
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
): void {
    select.innerHTML = "";
    if (includeNoneOption) {
        const noneOpt = document.createElement("option");
        noneOpt.value = "";
        noneOpt.textContent = noneLabel;
        select.appendChild(noneOpt);
    }

    const finalList = [...models];
    if (selectedValue && !finalList.includes(selectedValue)) {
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

    populateSelect(modelSelect, models, primary, false, noneLabel);
    populateSelect(fallbackModel1Select, models, fb1, true, noneLabel);
    populateSelect(fallbackModel2Select, models, fb2, true, noneLabel);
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

    const seedModels = [savedModel, ...savedFallbacks].filter(Boolean);
    await fillAllModelDropdowns(
        Array.from(new Set(seedModels)),
        savedModel,
        savedFallbacks,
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
    // Cancel any pending model probe from the previous provider, then persist
    // only the provider selection. Credentials (apiKey / baseUrl) are saved
    // exclusively by a successful "Save & Test", so an unsaved or wrong key
    // can never overwrite the working one, and the key/base URL inputs still
    // hold the previous provider's values at this point.
    if (modelProbeTimer !== undefined) {
        clearTimeout(modelProbeTimer);
        modelProbeTimer = undefined;
    }
    await messenger.storage.local.set({ apiMode: currentMode() });
    await updateModeUI();
    await probeModelsForCurrentMode();
});

modelSelect.addEventListener("change", () => {
    void persistModelsForMode(currentMode());
});
fallbackModel1Select.addEventListener("change", () => {
    void persistModelsForMode(currentMode());
});
fallbackModel2Select.addEventListener("change", () => {
    void persistModelsForMode(currentMode());
});
targetSelect.addEventListener("change", () => {
    void messenger.storage.local.set({ targetLang: targetSelect.value });
});
autoShowCachedCheckbox.addEventListener("change", () => {
    void messenger.storage.local.set({
        autoShowCached: autoShowCachedCheckbox.checked,
    });
});

function scheduleModelProbe(): void {
    const mode = currentMode();
    const key = apiKeyInput.value.trim();
    if (modelProbeTimer !== undefined) {
        clearTimeout(modelProbeTimer);
    }
    modelProbeTimer = window.setTimeout(async () => {
        if (currentMode() !== mode || apiKeyInput.value.trim() !== key) {
            return;
        }
        if (!key) {
            return;
        }
        const models = await fetchModelList(mode, key);
        // The user may have switched provider or edited the key while the
        // request was in flight: never pour one provider's models into another.
        if (currentMode() !== mode || apiKeyInput.value.trim() !== key) {
            return;
        }
        if (models.length) {
            await fillAllModelDropdowns(models);
        }
    }, 600);
}

apiKeyInput.addEventListener("input", scheduleModelProbe);
baseUrlInput.addEventListener("input", scheduleModelProbe);

langSelect.addEventListener("change", async () => {
    await setLanguage(langSelect.value as Lang);
    await applyI18n();
    await updateModeUI();
    await refreshCacheStats();
});

async function probeModelsForCurrentMode(): Promise<void> {
    const mode = currentMode();
    const key = apiKeyInput.value.trim();
    if (!key) {
        return;
    }
    const models = await fetchModelList(mode, key);
    if (currentMode() !== mode || apiKeyInput.value.trim() !== key) {
        return;
    }
    if (models.length) {
        await fillAllModelDropdowns(models);
    }
}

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

testButton.onclick = async () => {
    const mode = currentMode();
    const apiKey = apiKeyInput.value.trim();

    if (!apiKey) {
        await showStatus("enterApiKey", "red");
        return;
    }

    const isGemini = mode === "gemini";
    const isDeepSeek = mode === "deepseek";

    let urls: string[];
    let headers: Record<string, string>;

    if (isGemini) {
        urls = ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1"];
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
        };
    } else {
        const baseUrl = isDeepSeek
            ? DEFAULT_DEEPSEEK_BASE_URL
            : (baseUrlInput.value.trim() || DEFAULT_OPENAI_BASE_URL).replace(
                /\/+$/,
                "",
            );
        headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
        };
        urls = [`${baseUrl}/models`];
        if (isDeepSeek) {
            urls.push(`${baseUrl}/user/balance`);
        }
    }

    try {
        let response: Response | undefined;
        for (const url of urls) {
            response = await fetch(url, { method: "GET", headers });
            if (response.ok) {
                break;
            }
        }

        if (response?.ok) {
            const models = await fetchModelList(mode, apiKey);
            if (models.length) {
                await fillAllModelDropdowns(models);
            }

            await messenger.storage.local.set({
                [API_KEY_STORAGE_KEY[mode]]: apiKey,
                ...(modelSelect.value
                    ? { [MODEL_STORAGE_KEY[mode]]: modelSelect.value }
                    : {}),
                [FALLBACK_MODELS_STORAGE_KEY[mode]]: [
                    fallbackModel1Select.value,
                    fallbackModel2Select.value,
                ],
                apiMode: mode,
                targetLang: targetSelect.value,
                autoShowCached: autoShowCachedCheckbox.checked,
                baseUrl: mode === "openai" ? baseUrlInput.value.trim() : "",
            });
            await showStatus("settingsSaved", "green");
        } else {
            await showStatus("invalidKeyOrEndpoint", "red");
        }
    } catch (error) {
        console.warn("Error testing API key:", error);
        await showStatus("testError", "red");
    }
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
    await probeModelsForCurrentMode();
    await refreshCacheStats();
})();
