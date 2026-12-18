// Automated tests for the add-on logic, running the real TypeScript sources
// bundled with esbuild against mocked WebExtension APIs and a mocked fetch().
//
// Run with: npm test

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const TMP = join(__dirname, ".tmp");
const require = createRequire(import.meta.url);

const LOCALES = ["zh_CN", "en", "fr"];
const localeData = Object.fromEntries(
    LOCALES.map((lang) => [
        lang,
        JSON.parse(readFileSync(join(ROOT, "_locales", lang, "messages.json"), "utf8")),
    ]),
);

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  ok   ${name}`);
    } catch (err) {
        failed++;
        failures.push({ name, err });
        console.log(`  FAIL ${name}\n       ${err?.stack?.split("\n").slice(0, 4).join("\n       ")}`);
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Bundle the real sources to CommonJS for Node.
// ---------------------------------------------------------------------------
mkdirSync(TMP, { recursive: true });

async function bundle(entry, outName) {
    const outfile = join(TMP, outName);
    await esbuild.build({
        entryPoints: [join(ROOT, entry)],
        outfile,
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node18",
        logLevel: "silent",
    });
    return outfile;
}

// ---------------------------------------------------------------------------
// WebExtension / fetch mocks
// ---------------------------------------------------------------------------
function makeStorage(initial = {}) {
    const data = { ...initial };
    const changeListeners = [];
    const api = {
        data,
        async get(keys) {
            if (keys === undefined || keys === null) return { ...data };
            if (typeof keys === "string") {
                return keys in data ? { [keys]: data[keys] } : {};
            }
            if (Array.isArray(keys)) {
                const out = {};
                for (const k of keys) {
                    if (k in data) out[k] = data[k];
                }
                return out;
            }
            const out = {};
            for (const [k, def] of Object.entries(keys)) {
                out[k] = k in data ? data[k] : def;
            }
            return out;
        },
        async set(obj) {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
                changes[k] = { oldValue: data[k], newValue: v };
                data[k] = v;
            }
            for (const l of changeListeners) l(changes, "local");
        },
        async remove(key) {
            const keys = Array.isArray(key) ? key : [key];
            const changes = {};
            for (const k of keys) {
                changes[k] = { oldValue: data[k] };
                delete data[k];
            }
            for (const l of changeListeners) l(changes, "local");
        },
    };
    return { api, changeListeners };
}

function response(status, body) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return text;
        },
        async json() {
            return JSON.parse(text);
        },
    };
}

function geminiOk(text) {
    return response(200, { candidates: [{ content: { parts: [{ text }] } }] });
}

function openaiOk(text) {
    return response(200, { choices: [{ message: { content: text } }] });
}

function modelFromRequest(url, init) {
    try {
        const body = JSON.parse(init.body);
        if (body.model) return body.model;
    } catch {
        // Gemini puts the model in the URL.
    }
    const m = /\/models\/([^:]+):generateContent/.exec(url);
    return m ? decodeURIComponent(m[1]) : "unknown";
}

function createBackgroundEnv(storageInit = {}, opts = {}) {
    const { api: storageLocal, changeListeners } = makeStorage(storageInit);

    const state = {
        displayed: new Map(), // tabId -> MessageHeader
        visibleTexts: new Map(), // tabId -> string
        sent: [], // { tabId, payload }
        fetchCalls: [], // { url, init, headers, body }
        menusCreated: [],
        menusRemoved: [],
        optionsOpened: 0,
        failNextBanner: 0,
        fetchHandler: opts.fetchHandler || null,
    };

    const listeners = {
        installed: [],
        runtimeMessage: [],
        messageDisplayActionClicked: [],
        messageDisplayed: [],
        menuClicked: [],
        browserActionClicked: [],
    };

    const menus = {
        async remove(id) {
            state.menusRemoved.push(id);
        },
        create(props) {
            state.menusCreated.push(props);
        },
        onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) },
    };

    const messenger = {
        menus,
        browserAction: {
            onClicked: { addListener: (fn) => listeners.browserActionClicked.push(fn) },
        },
        messageDisplayAction: {
            onClicked: { addListener: (fn) => listeners.messageDisplayActionClicked.push(fn) },
        },
        messageDisplay: {
            async getDisplayedMessage(tabId) {
                return state.displayed.get(tabId) ?? null;
            },
            onMessageDisplayed: {
                addListener: (fn) => listeners.messageDisplayed.push(fn),
            },
        },
        tabs: {
            async sendMessage(tabId, payload) {
                if (payload?.action === "extractVisibleText") {
                    const text = state.visibleTexts.get(tabId);
                    if (text === undefined) throw new Error("Could not establish connection");
                    return { text };
                }
                if (payload?.action === "showBanner" && state.failNextBanner > 0) {
                    state.failNextBanner--;
                    throw new Error("Could not establish connection. Receiving end does not exist.");
                }
                state.sent.push({ tabId, payload });
                return undefined;
            },
        },
        messages: {
            async getFull(id) {
                return state.fullMessages?.get(id) ?? { parts: [] };
            },
        },
    };

    const browser = {
        runtime: {
            getURL: (p) => p.replace(/^\//, ""),
            openOptionsPage: async () => {
                state.optionsOpened++;
            },
            onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
            onMessage: { addListener: (fn) => listeners.runtimeMessage.push(fn) },
        },
        storage: {
            local: storageLocal,
            onChanged: { addListener: (fn) => changeListeners.push(fn) },
        },
    };

    globalThis.browser = browser;
    globalThis.messenger = messenger;

    globalThis.fetch = async (url, init = {}) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            const lang = urlStr.split("/")[1];
            return response(200, localeData[lang]);
        }
        const headers = init.headers || {};
        const body = init.body ? JSON.parse(init.body) : undefined;
        const call = { url: urlStr, init, headers, body, model: modelFromRequest(urlStr, init) };
        state.fetchCalls.push(call);
        if (state.fetchHandler) {
            return state.fetchHandler(call, state);
        }
        return /generativelanguage/.test(urlStr)
            ? geminiOk("默认译文")
            : openaiOk("默认译文");
    };

    return { browser, messenger, state, listeners };
}

async function loadBackground() {
    const outfile = await bundle("src/background/background.ts", "background.cjs");
    delete require.cache[require.resolve(outfile)];
    require(outfile);
    await sleep(20); // let the async setup (menus) settle
}

function makeMessage(id, headerMessageId) {
    return { id, headerMessageId };
}

function lastBanner(state) {
    const banners = state.sent.filter((m) => m.payload.action === "showBanner");
    return banners[banners.length - 1]?.payload;
}

function sentActions(state) {
    return state.sent.map((m) => m.payload.action);
}

async function clickTranslate(listeners, tabId) {
    for (const fn of listeners.messageDisplayActionClicked) {
        await fn({ id: tabId });
    }
}

// ---------------------------------------------------------------------------
// Background tests
// ---------------------------------------------------------------------------
console.log("\nbackground.ts");

await test("Gemini 503 立即回退到备用模型 1 并展示结果与缓存", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
        fallbackModelsGemini: ["gemini-3.5-flash-lite", "gemini-3.1-pro-preview"],
    });
    env.state.displayed.set(1, makeMessage(10, "<a@x>"));
    env.state.visibleTexts.set(1, "Hello team");
    env.state.fetchHandler = async (call) => {
        if (call.model === "gemini-3.8-flash") {
            return response(503, { error: { message: "The model is overloaded." } });
        }
        return geminiOk(`译文来自${call.model}`);
    };

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.deepEqual(
        env.state.fetchCalls.map((c) => c.model),
        ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
    );
    const banner = lastBanner(env.state);
    assert.equal(banner.status, "success");
    assert.equal(banner.content, "译文来自gemini-3.5-flash-lite");
    assert.equal(banner.meta, "gemini-3.5-flash-lite");

    // progress messages: translating primary, then falling back
    const loadings = env.state.sent
        .filter((m) => m.payload.action === "showLoading")
        .map((m) => m.payload.content);
    assert.ok(loadings.some((t) => t.includes("gemini-3.8-flash") && t.includes("正在使用")));
    assert.ok(loadings.some((t) => t.includes("已立即切换至 gemini-3.5-flash-lite")));

    const cache = env.browser.storage.local.data.translationCache;
    const keys = Object.keys(cache);
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^v2::zh_CN::<a@x>$/);
    assert.equal(cache[keys[0]].model, "gemini-3.5-flash-lite");
});

await test("三级回退链：主模型 503 → 备用 1 429 → 备用 2 成功", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "m1",
        fallbackModelsGemini: ["m2", "m3"],
    });
    env.state.displayed.set(1, makeMessage(11, "<b@x>"));
    env.state.visibleTexts.set(1, "Hi");
    env.state.fetchHandler = async (call) => {
        if (call.model === "m1") return response(503, { error: "overloaded" });
        if (call.model === "m2") return response(429, { error: "quota" });
        return geminiOk("最终译文");
    };

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.deepEqual(env.state.fetchCalls.map((c) => c.model), ["m1", "m2", "m3"]);
    assert.equal(lastBanner(env.state).content, "最终译文");
    assert.equal(lastBanner(env.state).meta, "m3");
});

await test("全部模型失败时列出每个模型的失败原因", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "m1",
        fallbackModelsGemini: ["m2"],
    });
    env.state.displayed.set(1, makeMessage(12, "<c@x>"));
    env.state.visibleTexts.set(1, "Hi");
    env.state.fetchHandler = async () => response(503, { error: "overloaded" });

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 2);
    const banner = lastBanner(env.state);
    assert.equal(banner.status, "error");
    assert.ok(banner.content.includes("所有已配置模型均翻译失败"));
    assert.ok(banner.content.includes("m1: HTTP 503"));
    assert.ok(banner.content.includes("m2: HTTP 503"));
    // no cache entry on failure
    assert.equal(env.state.fetchCalls.length, 2);
    assert.equal(env.browser.storage.local.data.translationCache, undefined);
});

await test("401 不触发回退，并显示本地化简短错误（不泄露原始响应体）", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "bad-key",
        modelGemini: "m1",
        fallbackModelsGemini: ["m2"],
    });
    env.state.displayed.set(1, makeMessage(13, "<d@x>"));
    env.state.visibleTexts.set(1, "Hi");
    env.state.fetchHandler = async () =>
        response(401, { error: { message: "API key not valid. SECRET_DETAIL" } });

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 1);
    const banner = lastBanner(env.state);
    assert.equal(banner.status, "error");
    assert.ok(banner.content.includes("翻译失败（m1：HTTP 401）"));
    assert.ok(!banner.content.includes("SECRET_DETAIL"));
});

await test("Gemini 请求：systemInstruction + x-goog-api-key 头 + 思考档位 + 边界标签", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "secret-key",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(14, "<e@x>"));
    env.state.visibleTexts.set(1, "Please translate me");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const call = env.state.fetchCalls[0];
    assert.ok(!call.url.includes("key="), "API key must not be in the URL");
    assert.equal(call.headers["x-goog-api-key"], "secret-key");
    assert.ok(call.body.systemInstruction.parts[0].text.includes("Simplified Chinese (简体中文)"));
    assert.ok(call.body.systemInstruction.parts[0].text.includes("<email_content>"));
    assert.equal(
        call.body.contents[0].parts[0].text,
        "<email_content>\nPlease translate me\n</email_content>",
    );
    assert.deepEqual(call.body.generationConfig, {
        temperature: 0.15,
        thinkingConfig: { thinkingLevel: "low" },
    });
});

await test("gemini-3.8-flash 首跳发 low，400 提示 thinking 不支持时省略 thinkingConfig 重试", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(15, "<f@x>"));
    env.state.visibleTexts.set(1, "Hi");
    let attempts = 0;
    env.state.fetchHandler = async (call) => {
        attempts++;
        if (attempts === 1) {
            return response(400, { error: { message: "thinkingConfig is not supported" } });
        }
        return geminiOk("重试成功");
    };

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 2);
    assert.deepEqual(env.state.fetchCalls[0].body.generationConfig.thinkingConfig, {
        thinkingLevel: "low",
    });
    assert.ok(!("thinkingConfig" in env.state.fetchCalls[1].body.generationConfig));
    assert.equal(lastBanner(env.state).content, "重试成功");
});

await test("Gemini 过滤 thought 片段并剥离 Markdown 代码围栏", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(16, "<g@x>"));
    env.state.visibleTexts.set(1, "Hi");
    env.state.fetchHandler = async () =>
        response(200, {
            candidates: [
                {
                    content: {
                        parts: [
                            { text: "internal reasoning", thought: true },
                            { text: "```text\n最终译文\n```" },
                        ],
                    },
                },
            ],
        });

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(lastBanner(env.state).content, "最终译文");
});

await test("DeepSeek 模式：固定官方端点、关闭 thinking、OpenAI 兼容消息结构", async () => {
    const env = createBackgroundEnv({
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
        modelDeepSeek: "deepseek-flash",
        baseUrl: "https://evil.example/v1", // must be ignored in deepseek mode
    });
    env.state.displayed.set(1, makeMessage(17, "<h@x>"));
    env.state.visibleTexts.set(1, "Hello");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const call = env.state.fetchCalls[0];
    assert.equal(call.url, "https://api.deepseek.com/chat/completions");
    assert.equal(call.headers.Authorization, "Bearer ds-key");
    assert.equal(call.body.model, "deepseek-flash");
    assert.deepEqual(call.body.thinking, { type: "disabled" });
    assert.equal(call.body.messages[0].role, "system");
    assert.equal(call.body.messages[1].role, "user");
    assert.equal(call.body.messages[1].content, "<email_content>\nHello\n</email_content>");
    assert.equal(lastBanner(env.state).content, "默认译文");
});

await test("OpenAI 兼容模式：使用自定义 Base URL 并去掉尾部斜杠", async () => {
    const env = createBackgroundEnv({
        apiMode: "openai",
        apiKeyOpenAI: "oa-key",
        modelOpenAI: "gpt-4o-mini",
        baseUrl: "https://my-relay.example/v1///",
    });
    env.state.displayed.set(1, makeMessage(18, "<i@x>"));
    env.state.visibleTexts.set(1, "Hello");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const call = env.state.fetchCalls[0];
    assert.equal(call.url, "https://my-relay.example/v1/chat/completions");
    assert.equal(call.headers.Authorization, "Bearer oa-key");
    assert.equal(call.body.model, "gpt-4o-mini");
    assert.ok(!("thinking" in call.body));
});

await test("缓存命中：第二次点击不调用 API，横幅标记已缓存", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(20, "<j@x>"));
    env.state.visibleTexts.set(1, "Hello");
    env.state.fetchHandler = async () => geminiOk("缓存译文");

    await loadBackground();
    await clickTranslate(env.listeners, 1);
    assert.equal(env.state.fetchCalls.length, 1);
    assert.equal(lastBanner(env.state).meta, "gemini-3.8-flash");

    env.state.sent.length = 0;
    await clickTranslate(env.listeners, 1);
    assert.equal(env.state.fetchCalls.length, 1, "cache hit must not call the API");
    const banner = lastBanner(env.state);
    assert.equal(banner.content, "缓存译文");
    assert.equal(banner.meta, "已缓存 · gemini-3.8-flash");
    assert.ok(!sentActions(env.state).includes("showLoading"));
});

await test("不同目标语言使用不同缓存键，互不复用", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
        targetLang: "en",
    });
    env.state.displayed.set(1, makeMessage(21, "<k@x>"));
    env.state.visibleTexts.set(1, "Hello");
    env.state.fetchHandler = async () => geminiOk("英文译文");

    await loadBackground();
    await clickTranslate(env.listeners, 1);
    assert.equal(env.state.fetchCalls.length, 1);

    // switch target language to French: must miss cache and call the API again
    await env.browser.storage.local.set({ targetLang: "fr" });
    env.state.fetchHandler = async () => geminiOk("法文译文");
    await clickTranslate(env.listeners, 1);
    assert.equal(env.state.fetchCalls.length, 2);
    assert.ok(env.state.fetchCalls[1].body.systemInstruction.parts[0].text.includes("French (Français)"));
    assert.equal(lastBanner(env.state).content, "法文译文");
    const keys = Object.keys(env.browser.storage.local.data.translationCache).sort();
    assert.deepEqual(keys, ["v2::en::<k@x>", "v2::fr::<k@x>"]);
});

await test("右键「重新翻译」忽略缓存并覆盖缓存条目", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(22, "<l@x>"));
    env.state.visibleTexts.set(1, "Hello");
    env.state.fetchHandler = async () => geminiOk("第一版");
    await loadBackground();
    await clickTranslate(env.listeners, 1);

    env.state.fetchHandler = async () => geminiOk("第二版");
    for (const fn of env.listeners.menuClicked) {
        await fn({ menuItemId: "retranslate-email" }, { id: 1 });
    }

    assert.equal(env.state.fetchCalls.length, 2);
    assert.equal(lastBanner(env.state).content, "第二版");
    const cache = env.browser.storage.local.data.translationCache;
    assert.equal(cache["v2::zh_CN::<l@x>"].text, "第二版");
});

await test("翻译邮件 A 期间切到邮件 B：A 的译文不会贴到 B 上，但仍写入缓存", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    const msgA = makeMessage(30, "<a-race@x>");
    const msgB = makeMessage(31, "<b-race@x>");
    env.state.displayed.set(1, msgA);
    env.state.visibleTexts.set(1, "原文");

    let resolveA;
    const gateA = new Promise((resolve) => {
        resolveA = resolve;
    });
    let firstCall = true;
    env.state.fetchHandler = async () => {
        if (firstCall) {
            firstCall = false;
            await gateA;
            return geminiOk("A的译文");
        }
        return geminiOk("B的译文");
    };

    await loadBackground();
    const pendingA = clickTranslate(env.listeners, 1); // starts A, blocks on gateA
    await sleep(30);

    // user switches to B and clicks translate
    env.state.displayed.set(1, msgB);
    await clickTranslate(env.listeners, 1);
    assert.equal(lastBanner(env.state).content, "B的译文");

    env.state.sent.length = 0;
    resolveA();
    await pendingA;
    await sleep(20);

    const leaked = env.state.sent.filter(
        (m) => m.payload.action === "showBanner" && String(m.payload.content).includes("A的译文"),
    );
    assert.equal(leaked.length, 0, "stale translation for A must not be shown on tab 1");
    const cache = env.browser.storage.local.data.translationCache;
    assert.equal(cache["v2::zh_CN::<a-race@x>"]?.text, "A的译文");
    assert.equal(cache["v2::zh_CN::<b-race@x>"]?.text, "B的译文");
});

await test("内容脚本尚未注入时，横幅消息延迟重试一次", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(40, "<m@x>"));
    env.state.visibleTexts.set(1, "Hello");
    env.state.failNextBanner = 1;

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const banners = env.state.sent.filter((m) => m.payload.action === "showBanner");
    assert.equal(banners.length, 1);
    assert.equal(banners[0].payload.content, "默认译文");
});

await test("打开已缓存的邮件自动显示译文；关闭开关后不再自动显示", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        translationCache: {
            "v2::zh_CN::<n@x>": { text: "已缓存译文", model: "gemini-3.8-flash", updatedAt: 1 },
        },
    });
    env.state.displayed.set(1, makeMessage(50, "<n@x>"));

    await loadBackground();
    for (const fn of env.listeners.messageDisplayed) {
        await fn({ id: 1 }, makeMessage(50, "<n@x>"));
    }
    assert.equal(lastBanner(env.state)?.content, "已缓存译文");
    assert.equal(lastBanner(env.state)?.meta, "已缓存 · gemini-3.8-flash");

    env.state.sent.length = 0;
    await env.browser.storage.local.set({ autoShowCached: false });
    for (const fn of env.listeners.messageDisplayed) {
        await fn({ id: 1 }, makeMessage(50, "<n@x>"));
    }
    assert.equal(env.state.sent.length, 0);
});

await test("切换标签页后，旧邮件的缓存不会自动贴到当前邮件", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        translationCache: {
            "v2::zh_CN::<old@x>": { text: "旧邮件译文", model: "m", updatedAt: 1 },
        },
    });
    env.state.displayed.set(1, makeMessage(60, "<new@x>")); // tab now shows another message

    await loadBackground();
    for (const fn of env.listeners.messageDisplayed) {
        await fn({ id: 1 }, makeMessage(59, "<old@x>"));
    }
    assert.equal(env.state.sent.length, 0);
});

await test("缓存超过 200 条时淘汰最久未使用的条目", async () => {
    const cache = {};
    for (let i = 0; i < 200; i++) {
        cache[`v2::zh_CN::<old-${i}@x>`] = {
            text: `old ${i}`,
            model: "m",
            updatedAt: 1000 + i,
        };
    }
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
        translationCache: cache,
    });
    env.state.displayed.set(1, makeMessage(70, "<fresh@x>"));
    env.state.visibleTexts.set(1, "Hello");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const after = env.browser.storage.local.data.translationCache;
    const keys = Object.keys(after);
    assert.equal(keys.length, 200);
    assert.ok(keys.includes("v2::zh_CN::<fresh@x>"));
    assert.ok(!keys.includes("v2::zh_CN::<old-0@x>"), "oldest entry should be evicted");
});

await test("设置页消息：getCacheStats / clearCache / openOptionsPage", async () => {
    const env = createBackgroundEnv({
        translationCache: {
            "v2::zh_CN::<a@x>": { text: "t", model: "m", updatedAt: 1 },
            "v2::en::<b@x>": { text: "t", model: "m", updatedAt: 1 },
        },
    });
    await loadBackground();
    const listener = env.listeners.runtimeMessage[0];

    const stats = await listener({ action: "getCacheStats" }, {});
    assert.deepEqual(stats, { count: 2 });

    const cleared = await listener({ action: "clearCache" }, {});
    assert.deepEqual(cleared, { ok: true });
    const statsAfter = await listener({ action: "getCacheStats" }, {});
    assert.deepEqual(statsAfter, { count: 0 });

    listener({ action: "openOptionsPage" }, {});
    await sleep(5);
    assert.equal(env.state.optionsOpened, 1);
});

await test("runtime testModels：对主模型与备用模型各发一次真实翻译请求，全部成功", async () => {
    const env = createBackgroundEnv({});
    await loadBackground();
    const listener = env.listeners.runtimeMessage[0];

    const res = await listener(
        {
            action: "testModels",
            config: {
                apiMode: "gemini",
                apiKey: "test-key",
                model: "gemini-3.8-flash",
                fallbackModels: ["gemini-3.5-flash-lite", ""],
                baseUrl: "",
            },
            targetLang: "zh_CN",
        },
        {},
    );

    assert.deepEqual(res.results, [
        { model: "gemini-3.8-flash", ok: true },
        { model: "gemini-3.5-flash-lite", ok: true },
    ]);
    assert.equal(env.state.fetchCalls.length, 2);
    assert.deepEqual(
        env.state.fetchCalls.map((c) => c.model),
        ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
    );
    for (const call of env.state.fetchCalls) {
        assert.equal(call.headers["x-goog-api-key"], "test-key");
        assert.ok(call.body.systemInstruction.parts[0].text.includes("Simplified Chinese"));
        assert.ok(
            call.body.contents[0].parts[0].text.includes(
                "Hello, this is a connection test.",
            ),
        );
        assert.deepEqual(
            call.body.generationConfig.thinkingConfig,
            { thinkingLevel: call.model === "gemini-3.5-flash-lite" ? "minimal" : "low" },
        );
    }
});

await test("runtime testModels：单个模型失败时报告具体模型与原因，不自动切换", async () => {
    const env = createBackgroundEnv({});
    env.state.fetchHandler = async (call) => {
        if (call.model === "gemini-3.8-flash") {
            return response(503, { error: { message: "overloaded" } });
        }
        return geminiOk("连接测试");
    };
    await loadBackground();
    const listener = env.listeners.runtimeMessage[0];

    const res = await listener(
        {
            action: "testModels",
            config: {
                apiMode: "gemini",
                apiKey: "test-key",
                model: "gemini-3.8-flash",
                fallbackModels: ["gemini-3.5-flash-lite"],
                baseUrl: "",
            },
            targetLang: "zh_CN",
        },
        {},
    );

    assert.deepEqual(res.results, [
        { model: "gemini-3.8-flash", ok: false, reason: "HTTP 503" },
        { model: "gemini-3.5-flash-lite", ok: true },
    ]);
    assert.equal(env.state.fetchCalls.length, 2);
});

await test("runtime testModels：DeepSeek 未配置备用模型时只测试主模型（默认 deepseek-flash）", async () => {
    const env = createBackgroundEnv({});
    await loadBackground();
    const listener = env.listeners.runtimeMessage[0];

    const res = await listener(
        {
            action: "testModels",
            config: {
                apiMode: "deepseek",
                apiKey: "ds-key",
                model: "",
                fallbackModels: [],
                baseUrl: "",
            },
            targetLang: "en",
        },
        {},
    );

    assert.deepEqual(res.results, [{ model: "deepseek-flash", ok: true }]);
    assert.equal(env.state.fetchCalls.length, 1);
    const call = env.state.fetchCalls[0];
    assert.ok(call.url.endsWith("api.deepseek.com/chat/completions"));
    assert.equal(call.body.model, "deepseek-flash");
    assert.deepEqual(call.body.thinking, { type: "disabled" });
    assert.equal(call.headers.Authorization, "Bearer ds-key");
});

await test("主工具栏按钮与右键菜单：直达设置页 / 触发重新翻译", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(80, "<p@x>"));
    env.state.visibleTexts.set(1, "Hello");

    await loadBackground();

    assert.equal(env.state.menusCreated.length, 2);
    const ids = env.state.menusCreated.map((m) => m.id).sort();
    assert.deepEqual(ids, ["open-translate-settings", "retranslate-email"]);
    assert.ok(env.state.menusCreated.every((m) => m.contexts.includes("message_display_action")));

    for (const fn of env.listeners.browserActionClicked) {
        await fn({ id: 1 });
    }
    assert.equal(env.state.optionsOpened, 1);

    for (const fn of env.listeners.menuClicked) {
        await fn({ menuItemId: "open-translate-settings" }, { id: 1 });
    }
    assert.equal(env.state.optionsOpened, 2);

    for (const fn of env.listeners.menuClicked) {
        await fn({ menuItemId: "retranslate-email" }, { id: 1 });
    }
    assert.equal(env.state.fetchCalls.length, 1);

    // install event opens the options page
    for (const fn of env.listeners.installed) {
        await fn({ reason: "install" });
    }
    assert.equal(env.state.optionsOpened, 3);
});

await test("未设置 API 密钥时给出本地化提示，不发起网络请求", async () => {
    const env = createBackgroundEnv({});
    env.state.displayed.set(1, makeMessage(90, "<q@x>"));
    env.state.visibleTexts.set(1, "Hello");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 0);
    const banner = lastBanner(env.state);
    assert.equal(banner.status, "error");
    assert.ok(banner.content.includes("未设置 API 密钥"));
});

await test("内容脚本不可用时回退到 MIME 纯文本，并做段落去重", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    env.state.displayed.set(1, makeMessage(100, "<r@x>"));
    // no visibleTexts entry -> extractVisibleText throws -> fallback path
    env.state.fullMessages = new Map([
        [
            100,
            {
                parts: [
                    {
                        contentType: "multipart/alternative",
                        parts: [
                            {
                                contentType: "text/plain",
                                body: "第一段\n\n重复行\n重复行\n第二段",
                            },
                        ],
                    },
                ],
            },
        ],
    ]);

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const sentText = env.state.fetchCalls[0].body.contents[0].parts[0].text;
    assert.equal(sentText, "<email_content>\n第一段\n\n重复行\n第二段\n</email_content>");
});

await test("段落去重：合法短行（Yes / $0.00 / Thanks,）保留，仅长行（≥25 字）全局去重", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    const longLine = "This is a long repeated marketing paragraph line that appears twice.";
    env.state.displayed.set(1, makeMessage(101, "<s@x>"));
    env.state.fullMessages = new Map([
        [
            101,
            {
                parts: [
                    {
                        contentType: "text/plain",
                        body: [
                            "Yes",
                            "$0.00",
                            "Yes",
                            longLine,
                            "Total",
                            "$0.00",
                            longLine,
                            "Thanks,",
                            "Thanks,",
                        ].join("\n"),
                    },
                ],
            },
        ],
    ]);

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    const sentText = env.state.fetchCalls[0].body.contents[0].parts[0].text;
    assert.equal(
        sentText,
        `<email_content>\nYes\n$0.00\nYes\n${longLine}\nTotal\n$0.00\n\nThanks,\n</email_content>`,
    );
});

await test("thinkingLevel 分档：支持 minimal 的模型发 minimal，3.7/3.8、3.x Pro、4.x 直接发 low", async () => {
    const minimalModels = [
        "gemini-3.5-flash-lite",
        "gemini-3.6-flash",
        "gemini-3.5-flash",
        "gemini-3.1-flash-lite",
        "gemini-3-flash-preview",
    ];
    const lowModels = [
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.1-pro-preview",
        "gemini-4-carbon",
        "gemini-4-neon",
    ];
    for (const [models, expected] of [
        [minimalModels, "minimal"],
        [lowModels, "low"],
    ]) {
        for (const model of models) {
            const env = createBackgroundEnv({
                apiKeyGemini: "k",
                modelGemini: model,
            });
            env.state.displayed.set(1, makeMessage(110, `<t-${model}@x>`));
            env.state.visibleTexts.set(1, "Hi");

            await loadBackground();
            await clickTranslate(env.listeners, 1);

            assert.equal(env.state.fetchCalls.length, 1, model);
            const cfg = env.state.fetchCalls[0].body.generationConfig;
            assert.deepEqual(
                cfg.thinkingConfig,
                { thinkingLevel: expected },
                model,
            );
            assert.ok(
                !("thinkingBudget" in cfg.thinkingConfig),
                `${model} must not send thinkingBudget`,
            );
            assert.equal(cfg.temperature, 0.15);
        }
    }
});

await test("Gemini 未保存模型时使用默认模型 gemini-3.5-flash-lite", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
    });
    env.state.displayed.set(1, makeMessage(210, "<g1@x>"));
    env.state.visibleTexts.set(1, "Hi");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls[0].model, "gemini-3.5-flash-lite");
    assert.deepEqual(env.state.fetchCalls[0].body.generationConfig.thinkingConfig, {
        thinkingLevel: "minimal",
    });
});

await test("已保存的 Gemini 1.x / 2.x 模型被忽略，自动回退到默认 gemini-3.5-flash-lite", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-2.5-flash",
        fallbackModelsGemini: ["gemini-1.5-pro", "gemini-2.0-flash"],
    });
    env.state.displayed.set(1, makeMessage(211, "<g2@x>"));
    env.state.visibleTexts.set(1, "Hi");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 1);
    assert.equal(env.state.fetchCalls[0].model, "gemini-3.5-flash-lite");
    assert.deepEqual(env.state.fetchCalls[0].body.generationConfig.thinkingConfig, {
        thinkingLevel: "minimal",
    });
    assert.equal(lastBanner(env.state).status, "success");
});

await test("Gemini 2.x 与 3.x 混合链：跳过 2.x，保留 3.x 备用模型", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-2.5-flash",
        fallbackModelsGemini: ["gemini-3.1-pro-preview", "gemini-2.5-pro"],
    });
    env.state.displayed.set(1, makeMessage(212, "<g3@x>"));
    env.state.visibleTexts.set(1, "Hi");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.deepEqual(
        env.state.fetchCalls.map((c) => c.model),
        ["gemini-3.1-pro-preview"],
    );
});

await test("Gemini 1.x / 2.x 模型从回退链过滤，未知代际模型不发送 thinkingConfig", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-1.5-pro",
        fallbackModelsGemini: ["gemini-experimental", "gemini-2.0-flash"],
    });
    env.state.displayed.set(1, makeMessage(111, "<t2@x>"));
    env.state.visibleTexts.set(1, "Hi");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.deepEqual(
        env.state.fetchCalls.map((c) => c.model),
        ["gemini-experimental"],
    );
    const cfg = env.state.fetchCalls[0].body.generationConfig;
    assert.ok(!("thinkingConfig" in cfg));
});

await test("thinkingLevel 两级降级：minimal 400 → low 成功", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.6-flash",
    });
    env.state.displayed.set(1, makeMessage(112, "<t3@x>"));
    env.state.visibleTexts.set(1, "Hi");
    let attempts = 0;
    env.state.fetchHandler = async () => {
        attempts++;
        if (attempts === 1) {
            return response(400, { error: { message: "thinkingLevel minimal is not supported" } });
        }
        return geminiOk("降级 low 成功");
    };

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 2);
    assert.deepEqual(env.state.fetchCalls[0].body.generationConfig.thinkingConfig, {
        thinkingLevel: "minimal",
    });
    assert.deepEqual(env.state.fetchCalls[1].body.generationConfig.thinkingConfig, {
        thinkingLevel: "low",
    });
    assert.equal(lastBanner(env.state).content, "降级 low 成功");
});

await test("thinkingLevel 两级降级：minimal 400 → low 400 → 省略 thinkingConfig 成功", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.6-flash",
    });
    env.state.displayed.set(1, makeMessage(114, "<t5@x>"));
    env.state.visibleTexts.set(1, "Hi");
    let attempts = 0;
    env.state.fetchHandler = async () => {
        attempts++;
        if (attempts <= 2) {
            return response(400, { error: { message: "thinkingConfig is not supported" } });
        }
        return geminiOk("省略 thinkingConfig 成功");
    };

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls.length, 3);
    assert.deepEqual(env.state.fetchCalls[0].body.generationConfig.thinkingConfig, {
        thinkingLevel: "minimal",
    });
    assert.deepEqual(env.state.fetchCalls[1].body.generationConfig.thinkingConfig, {
        thinkingLevel: "low",
    });
    assert.ok(
        !("thinkingConfig" in env.state.fetchCalls[2].body.generationConfig),
    );
    assert.equal(lastBanner(env.state).content, "省略 thinkingConfig 成功");
});

await test("DeepSeek 未保存模型时使用默认模型 deepseek-flash", async () => {
    const env = createBackgroundEnv({
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
    });
    env.state.displayed.set(1, makeMessage(113, "<t4@x>"));
    env.state.visibleTexts.set(1, "Hi");

    await loadBackground();
    await clickTranslate(env.listeners, 1);

    assert.equal(env.state.fetchCalls[0].body.model, "deepseek-flash");
    assert.equal(env.state.fetchCalls[0].url, "https://api.deepseek.com/chat/completions");
});

await test("两封邮件并发翻译完成：缓存写入串行化，不丢失任何条目", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
    });
    const msgA = makeMessage(120, "<conc-a@x>");
    const msgB = makeMessage(121, "<conc-b@x>");
    env.state.displayed.set(1, msgA);
    env.state.displayed.set(2, msgB);
    env.state.visibleTexts.set(1, "TEXT_A");
    env.state.visibleTexts.set(2, "TEXT_B");

    const gates = {};
    const gatePromises = {};
    for (const tag of ["A", "B"]) {
        gatePromises[tag] = new Promise((resolve) => {
            gates[tag] = resolve;
        });
    }
    env.state.fetchHandler = async (call) => {
        const text = call.body.contents[0].parts[0].text;
        if (text.includes("TEXT_A")) {
            await gatePromises.A;
            return geminiOk("译文A");
        }
        await gatePromises.B;
        return geminiOk("译文B");
    };

    await loadBackground();
    const pA = clickTranslate(env.listeners, 1);
    const pB = (async () => {
        for (const fn of env.listeners.messageDisplayActionClicked) {
            await fn({ id: 2 });
        }
    })();
    await sleep(30);
    gates.A();
    gates.B();
    await Promise.all([pA, pB]);
    await sleep(20);

    const cache = env.browser.storage.local.data.translationCache;
    assert.equal(cache["v2::zh_CN::<conc-a@x>"]?.text, "译文A");
    assert.equal(cache["v2::zh_CN::<conc-b@x>"]?.text, "译文B");
});

await test("自动展示缓存的 250ms 重试期间触发手动重译：旧缓存横幅不会覆盖新请求", async () => {
    const env = createBackgroundEnv({
        apiKeyGemini: "k",
        modelGemini: "gemini-3.8-flash",
        translationCache: {
            "v2::zh_CN::<n2@x>": { text: "旧缓存译文", model: "m", updatedAt: 1 },
        },
    });
    const msg = makeMessage(200, "<n2@x>");
    env.state.displayed.set(1, msg);
    env.state.visibleTexts.set(1, "原文");
    env.state.failNextBanner = 1; // first auto-show banner send fails -> enters 250ms retry
    env.state.fetchHandler = async () => geminiOk("新译文");

    await loadBackground();
    const autoShow = Promise.all(
        env.listeners.messageDisplayed.map((fn) => fn({ id: 1 }, msg)),
    );
    await sleep(20); // auto-show has failed once and is sleeping before retry

    // user clicks "Retranslate" while the retry is pending
    for (const fn of env.listeners.menuClicked) {
        await fn({ menuItemId: "retranslate-email" }, { id: 1 });
    }
    await autoShow;
    await sleep(20);

    const banners = env.state.sent
        .filter((m) => m.payload.action === "showBanner")
        .map((m) => m.payload.content);
    assert.ok(!banners.includes("旧缓存译文"), "stale cached banner must not be shown");
    assert.equal(banners[banners.length - 1], "新译文");
});

// ---------------------------------------------------------------------------
// Options page tests (minimal DOM shim)
// ---------------------------------------------------------------------------
console.log("\noptions.ts");

class FakeElement {
    constructor(tag, id = "") {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.children = [];
        this.attributes = {};
        this._value = undefined;
        this.textContent = "";
        this.placeholder = "";
        this.checked = false;
        this.style = {};
        this.className = "";
        this.listeners = {};
        this.onclick = null;
        this.classList = { contains: () => false };
    }
    get value() {
        return this._value === undefined ? "" : this._value;
    }
    set value(v) {
        this._value = String(v);
    }
    set innerHTML(v) {
        if (v === "") {
            this.children = [];
            this._value = undefined;
        }
    }
    get innerHTML() {
        return "";
    }
    appendChild(child) {
        this.children.push(child);
        return child;
    }
    getAttribute(name) {
        return this.attributes[name] ?? null;
    }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }
    addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
    }
    async dispatch(type) {
        for (const fn of this.listeners[type] || []) {
            await fn({ target: this, preventDefault() {} });
        }
    }
}

function createOptionsEnv(storageInit = {}) {
    const { api: storageLocal } = makeStorage(storageInit);
    const byId = new Map();
    const i18nEls = [];
    const placeholderEls = [];

    const mk = (tag, id) => {
        const el = new FakeElement(tag, id);
        if (id) byId.set(id, el);
        return el;
    };

    const selectIds = [
        "langSelect",
        "targetSelect",
        "apiModeSelect",
        "modelSelect",
        "fallbackModel1Select",
        "fallbackModel2Select",
    ];
    for (const id of selectIds) mk("select", id);
    mk("input", "apiKeyInput");
    mk("label", "apiKeyLabel");
    mk("div", "baseUrlRow");
    mk("input", "baseUrlInput");
    mk("p", "status");
    mk("button", "testButton");
    mk("button", "fetchModelsButton");
    mk("button", "clearModelCacheButton");
    mk("input", "autoShowCachedCheckbox");
    mk("span", "cacheCountLabel");
    mk("button", "clearCacheButton");

    // model selects start with the "none" option (as populated at runtime)
    byId.get("apiModeSelect").value = "gemini";

    // data-i18n elements
    for (const key of ["settingsTitle", "language", "targetLanguage", "apiProvider", "model"]) {
        const el = new FakeElement("span");
        el.setAttribute("data-i18n", key);
        i18nEls.push(el);
    }
    const ph = new FakeElement("input");
    ph.setAttribute("data-i18n-placeholder", "apiKeyPlaceholder");
    placeholderEls.push(ph);

    const document = {
        getElementById: (id) => byId.get(id) ?? null,
        querySelectorAll: (sel) => {
            if (sel === "[data-i18n]") return i18nEls;
            if (sel === "[data-i18n-placeholder]") return placeholderEls;
            return [];
        },
        createElement: (tag) => new FakeElement(tag),
    };

    const state = {
        cacheCount: 0,
        sentMessages: [],
        fetchCalls: [],
        cleared: 0,
        testCalls: [],
        testModelsHandler: null,
    };

    const browser = {
        runtime: {
            getURL: (p) => p.replace(/^\//, ""),
            async sendMessage(msg) {
                state.sentMessages.push(msg);
                if (msg.action === "getCacheStats") return { count: state.cacheCount };
                if (msg.action === "clearCache") {
                    state.cleared++;
                    state.cacheCount = 0;
                    return { ok: true };
                }
                if (msg.action === "testModels") {
                    state.testCalls.push(msg);
                    if (state.testModelsHandler) {
                        return state.testModelsHandler(msg);
                    }
                    const models = [];
                    if (msg.config?.model) models.push(msg.config.model);
                    for (const m of msg.config?.fallbackModels || []) {
                        if (m) models.push(m);
                    }
                    if (!models.length) models.push("default-model");
                    return { results: models.map((model) => ({ model, ok: true })) };
                }
                return undefined;
            },
        },
        storage: {
            local: storageLocal,
            onChanged: { addListener: () => {} },
        },
    };
    const messenger = {
        storage: { local: storageLocal },
    };

    globalThis.document = document;
    globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms) };
    globalThis.browser = browser;
    globalThis.messenger = messenger;

    globalThis.fetch = async (url, init = {}) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            const lang = urlStr.split("/")[1];
            return response(200, localeData[lang]);
        }
        state.fetchCalls.push({ url: urlStr, init });
        if (urlStr.includes("generativelanguage")) {
            return response(200, {
                models: [
                    { name: "models/gemini-1.5-pro", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-3.8-flash-tts", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-3.8-live", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/gemini-nano-banana-2.1", supportedGenerationMethods: ["generateContent"] },
                    { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
                    { name: "models/imagen-3.0", supportedGenerationMethods: ["predict"] },
                ],
            });
        }
        return response(200, {
            data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        });
    };

    return { byId, state, storageLocal, i18nEls, placeholderEls };
}

async function loadOptions() {
    const outfile = await bundle("src/options/options.ts", "options.cjs");
    delete require.cache[require.resolve(outfile)];
    require(outfile);
    await sleep(30);
}

await test("设置页初始化：回填语言/目标语言/密钥/模型，并本地化文案；加载时不自动请求模型列表", async () => {
    const env = createOptionsEnv({
        language: "en",
        targetLang: "fr",
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        modelGemini: "gemini-3.1-pro-preview",
        fallbackModelsGemini: ["gemini-3.8-flash", ""],
    });
    await loadOptions();

    assert.equal(env.byId.get("langSelect").value, "en");
    assert.equal(env.byId.get("targetSelect").value, "fr");
    assert.equal(env.byId.get("apiKeyInput").value, "g-key");
    assert.equal(env.byId.get("modelSelect").value, "gemini-3.1-pro-preview");
    assert.equal(env.byId.get("fallbackModel1Select").value, "gemini-3.8-flash");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    assert.equal(env.i18nEls[0].textContent, "Thunderbird Translate Fork Settings");
    assert.equal(env.placeholderEls[0].placeholder, "Enter your API key");
    assert.equal(env.state.fetchCalls.length, 0, "loading must not fetch the model list");

    // 下拉框先只包含已保存的模型
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.1-pro-preview", "gemini-3.8-flash"],
    );

    // 点击“获取模型列表”才请求，且过滤掉非生成/非文本模型
    await env.byId.get("fetchModelsButton").onclick();
    assert.equal(env.state.fetchCalls.length, 1);
    const probe = env.state.fetchCalls[0];
    assert.ok(probe.url.includes("generativelanguage"));
    assert.ok(!probe.url.includes("key="), "key must be sent via header, not query");
    assert.equal(probe.init.headers["x-goog-api-key"], "g-key");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.8-flash", "gemini-3.1-pro-preview"],
    );
    // 已选的主模型/备用模型在列表刷新后保持不变
    assert.equal(env.byId.get("modelSelect").value, "gemini-3.1-pro-preview");
    assert.equal(env.byId.get("fallbackModel1Select").value, "gemini-3.8-flash");
    assert.equal(env.byId.get("status").textContent, "Fetched 2 model(s).");
});

await test("设置页忽略已保存的 Gemini 1.x/2.x 模型，备用晋升不重复，获取列表时过滤 1.x/2.x 与非文本变体", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        modelGemini: "gemini-1.5-pro",
        fallbackModelsGemini: ["gemini-2.5-flash", "gemini-3.1-pro-preview"],
    });
    await loadOptions();

    // 加载时：旧主模型被丢弃，原备用 1（3.1-pro-preview）晋升为主模型
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.1-pro-preview"],
    );
    assert.equal(env.byId.get("modelSelect").value, "gemini-3.1-pro-preview");
    // 晋升后不再同时留在备用槽中
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    for (const id of ["modelSelect", "fallbackModel1Select", "fallbackModel2Select"]) {
        const values = env.byId.get(id).children.map((o) => o.value);
        assert.ok(!values.some((m) => /^gemini-[12]\b/.test(m)), `${id} still offers 1.x/2.x: ${values}`);
    }

    // 点击获取列表：过滤 1.x/2.x、embedding/imagen 以及 -image/-tts/-live/nano-banana
    await env.byId.get("fetchModelsButton").onclick();
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.8-flash", "gemini-3.1-pro-preview"],
    );
    assert.equal(env.byId.get("modelSelect").value, "gemini-3.1-pro-preview");
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    for (const id of ["modelSelect", "fallbackModel1Select", "fallbackModel2Select"]) {
        const values = env.byId.get(id).children.map((o) => o.value);
        assert.ok(
            !values.some((m) => /^gemini-[12]\b|-image|-tts|-live\b|nano-banana/.test(m)),
            `${id} offers unsupported/non-text model: ${values}`,
        );
    }
});

await test("切换 Provider 立即持久化 apiMode，并加载该 Provider 的密钥与模型（不自动请求列表）", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        apiKeyDeepSeek: "ds-key",
        modelDeepSeek: "deepseek-v4-pro",
        fallbackModelsDeepSeek: ["deepseek-flash", ""],
    });
    await loadOptions();

    const modeSelect = env.byId.get("apiModeSelect");
    modeSelect.value = "deepseek";
    await modeSelect.dispatch("change");
    await sleep(30);

    // persisted without pressing "Save & Test"
    assert.equal(env.storageLocal.data.apiMode, "deepseek");
    // switching providers must not overwrite the newly selected provider's key
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
    assert.equal(env.storageLocal.data.apiKeyGemini, "g-key");
    assert.equal(env.byId.get("apiKeyInput").value, "ds-key");
    assert.equal(env.byId.get("modelSelect").value, "deepseek-v4-pro");
    assert.equal(env.byId.get("fallbackModel1Select").value, "deepseek-flash");
    assert.equal(env.byId.get("baseUrlRow").style.display, "none");
    assert.equal(env.state.fetchCalls.length, 0, "switching providers must not auto-fetch models");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["deepseek-v4-pro", "deepseek-flash"],
    );
});

await test("输入密钥不会自动请求模型列表；点「获取模型列表」才请求且不保存密钥", async () => {
    const env = createOptionsEnv({ apiMode: "gemini", apiKeyGemini: "" });
    await loadOptions();
    env.state.fetchCalls.length = 0;

    const input = env.byId.get("apiKeyInput");
    input.value = "typed-key";
    await input.dispatch("input");
    await input.dispatch("change");
    await sleep(750);

    // 仅输入密钥不会触发任何请求，也不会保存未验证的密钥
    assert.equal(env.state.fetchCalls.length, 0, "typing the key must not auto-fetch models");
    assert.ok(!env.storageLocal.data.apiKeyGemini, "unverified key must not be persisted");

    await env.byId.get("fetchModelsButton").onclick();
    assert.equal(env.state.fetchCalls.length, 1);
    const probe = env.state.fetchCalls[0];
    assert.ok(probe.url.includes("generativelanguage"));
    assert.equal(probe.init.headers["x-goog-api-key"], "typed-key");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.8-flash", "gemini-3.1-pro-preview"],
    );
    // 获取列表依然不落盘密钥
    assert.ok(!env.storageLocal.data.apiKeyGemini, "fetching the list must not persist the key");
    assert.equal(env.byId.get("status").textContent, "已获取 2 个模型。");
});

await test("获取模型列表失败时提示错误且不修改下拉框", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        modelGemini: "gemini-3.8-flash",
    });
    await loadOptions();
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) return response(200, localeData[urlStr.split("/")[1]]);
        return response(401, { error: { message: "bad key" } });
    };

    await env.byId.get("fetchModelsButton").onclick();
    assert.equal(env.byId.get("status").textContent, "获取模型列表失败，请检查 API 密钥或端点。");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["gemini-3.8-flash"],
    );
});

await test("DeepSeek 未保存备用模型时默认备用为空；获取列表不会自动填入备用模型", async () => {
    const env = createOptionsEnv({
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
    });
    await loadOptions();

    assert.equal(env.byId.get("modelSelect").value, "");
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");

    await env.byId.get("fetchModelsButton").onclick();
    const deepseekCall = env.state.fetchCalls.find((c) => c.url.includes("api.deepseek.com"));
    assert.ok(deepseekCall, "fetching models must call the DeepSeek endpoint");
    assert.equal(deepseekCall.init.headers.Authorization, "Bearer ds-key");
    assert.equal(env.byId.get("modelSelect").value, "deepseek-flash");
    // 关键：未配置备用模型时两个备用下拉框保持“无（不回退）”
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");

    // 保存并测试时送给后台的备用模型列表为空
    await env.byId.get("testButton").onclick();
    assert.equal(env.state.testCalls.length, 1);
    assert.deepEqual(env.state.testCalls[0].config.fallbackModels, []);
    assert.equal(env.state.testCalls[0].config.model, "deepseek-flash");
    assert.equal(env.byId.get("status").textContent, "测试通过，设置已保存（deepseek-flash）。");
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
});

await test("获取列表严格对账：旧 DeepSeek 退役模型被清除并持久化，Gemini 配置不受影响", async () => {
    const env = createOptionsEnv({
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
        modelDeepSeek: "deepseek-v4-flash",
        fallbackModelsDeepSeek: ["deepseek-v4-flash", ""],
        modelGemini: "gemini-3.5-flash-lite",
        fallbackModelsGemini: ["gemini-3.8-flash", ""],
    });
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        return response(200, {
            data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        });
    };
    await loadOptions();

    await env.byId.get("fetchModelsButton").onclick();

    // 下拉框只保留最新列表，旧值不再通过 unshift 回插
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["deepseek-flash", "deepseek-v4-pro"],
    );
    assert.equal(env.byId.get("modelSelect").value, "deepseek-flash");
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    // 凭据与已保存一致 → 对账结果与列表缓存立即持久化
    assert.equal(env.storageLocal.data.modelDeepSeek, "deepseek-flash");
    assert.deepEqual(env.storageLocal.data.fallbackModelsDeepSeek, ["", ""]);
    assert.deepEqual(env.storageLocal.data.modelListCache.deepseek, [
        "deepseek-flash",
        "deepseek-v4-pro",
    ]);
    // 其他 provider 的已保存模型与密钥不受影响
    assert.equal(env.storageLocal.data.modelGemini, "gemini-3.5-flash-lite");
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, [
        "gemini-3.8-flash",
        "",
    ]);
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
});

await test("获取列表严格对账：保留仍有效的备用槽，剔除失效项", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        modelGemini: "gemini-3.5-flash-lite",
        fallbackModelsGemini: ["gemini-3.8-flash", "gemini-old-retired"],
    });
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        return response(200, {
            models: [
                {
                    name: "models/gemini-3.5-flash-lite",
                    supportedGenerationMethods: ["generateContent"],
                },
                {
                    name: "models/gemini-3.8-flash",
                    supportedGenerationMethods: ["generateContent"],
                },
                {
                    name: "models/gemini-3.6-flash",
                    supportedGenerationMethods: ["generateContent"],
                },
            ],
        });
    };
    await loadOptions();
    await env.byId.get("fetchModelsButton").onclick();

    assert.equal(env.byId.get("modelSelect").value, "gemini-3.5-flash-lite");
    assert.equal(env.byId.get("fallbackModel1Select").value, "gemini-3.8-flash");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    assert.deepEqual(
        env.byId.get("fallbackModel2Select").children.map((o) => o.value),
        ["", "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.6-flash"],
    );
    // 下拉不含失效旧值
    assert.ok(
        !env.byId.get("modelSelect").children.some(
            (o) => o.value === "gemini-old-retired",
        ),
    );
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, [
        "gemini-3.8-flash",
        "",
    ]);
    assert.deepEqual(env.storageLocal.data.modelListCache.gemini, [
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.6-flash",
    ]);
});

await test("获取列表严格对账：备用槽 1 失效、备用槽 2 有效时前移至备用槽 1", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        modelGemini: "gemini-3.5-flash-lite",
        fallbackModelsGemini: ["gemini-old-retired", "gemini-3.8-flash"],
    });
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        return response(200, {
            models: [
                {
                    name: "models/gemini-3.5-flash-lite",
                    supportedGenerationMethods: ["generateContent"],
                },
                {
                    name: "models/gemini-3.8-flash",
                    supportedGenerationMethods: ["generateContent"],
                },
            ],
        });
    };
    await loadOptions();
    await env.byId.get("fetchModelsButton").onclick();

    assert.equal(env.byId.get("modelSelect").value, "gemini-3.5-flash-lite");
    assert.equal(env.byId.get("fallbackModel1Select").value, "gemini-3.8-flash");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, [
        "gemini-3.8-flash",
        "",
    ]);
});

await test("未保存的新密钥/端点拉取列表：仅更新页面下拉，不覆写已保存模型", async () => {
    const env = createOptionsEnv({
        apiMode: "openai",
        apiKeyOpenAI: "key-a",
        modelOpenAI: "model-a",
        fallbackModelsOpenAI: ["", ""],
        baseUrl: "https://a.example/v1",
    });
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        return response(200, { data: [{ id: "model-b" }] });
    };
    await loadOptions();

    const input = env.byId.get("apiKeyInput");
    input.value = "key-b";
    const baseUrl = env.byId.get("baseUrlInput");
    baseUrl.value = "https://b.example/v1";
    await env.byId.get("fetchModelsButton").onclick();

    // 页面下拉显示新端点的列表
    assert.equal(env.byId.get("modelSelect").value, "model-b");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["model-b"],
    );
    // storage 里已保存的模型与候选缓存均未被覆写
    assert.equal(env.storageLocal.data.modelOpenAI, "model-a");
    assert.deepEqual(env.storageLocal.data.fallbackModelsOpenAI, ["", ""]);
    assert.equal(env.storageLocal.data.modelListCache, undefined);
    assert.equal(env.storageLocal.data.baseUrl, "https://a.example/v1");
    assert.equal(env.storageLocal.data.apiKeyOpenAI, "key-a");
});

await test("清除模型缓存：仅清当前 Provider 的列表缓存与模型槽，密钥/Base URL/其他 Provider 不变", async () => {
    const env = createOptionsEnv({
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
        apiKeyGemini: "g-key",
        apiKeyOpenAI: "oa-key",
        baseUrl: "https://relay.example/v1",
        modelDeepSeek: "deepseek-flash",
        fallbackModelsDeepSeek: ["deepseek-v4-pro", ""],
        modelGemini: "gemini-3.5-flash-lite",
        fallbackModelsGemini: ["gemini-3.8-flash", ""],
        modelOpenAI: "gpt-4o-mini",
        fallbackModelsOpenAI: ["", ""],
        modelListCache: {
            gemini: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
            deepseek: ["deepseek-flash", "deepseek-v4-pro"],
            openai: ["gpt-4o-mini"],
        },
    });
    await loadOptions();
    await env.byId.get("clearModelCacheButton").onclick();

    // 当前 Provider（DeepSeek）的模型缓存与模型槽被清空
    assert.equal(env.storageLocal.data.modelDeepSeek, undefined);
    assert.equal(env.storageLocal.data.fallbackModelsDeepSeek, undefined);
    assert.deepEqual(env.storageLocal.data.modelListCache, {
        gemini: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
        openai: ["gpt-4o-mini"],
    });
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        [],
    );
    assert.equal(env.byId.get("modelSelect").value, "");
    assert.equal(env.byId.get("fallbackModel1Select").value, "");
    assert.equal(env.byId.get("fallbackModel2Select").value, "");
    // 密钥、Base URL 与其他 Provider 的模型全部保留
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
    assert.equal(env.storageLocal.data.apiKeyGemini, "g-key");
    assert.equal(env.storageLocal.data.apiKeyOpenAI, "oa-key");
    assert.equal(env.storageLocal.data.baseUrl, "https://relay.example/v1");
    assert.equal(env.storageLocal.data.modelGemini, "gemini-3.5-flash-lite");
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, [
        "gemini-3.8-flash",
        "",
    ]);
    assert.equal(env.storageLocal.data.modelOpenAI, "gpt-4o-mini");
    assert.equal(
        env.byId.get("status").textContent,
        "已清除当前提供商的本地模型缓存，请重新获取模型列表。",
    );
});

await test("清除模型缓存后直接点击保存并测试：阻止请求并提示 selectModelFirst", async () => {
    const env = createOptionsEnv({
        language: "zh_CN",
        apiMode: "deepseek",
        apiKeyDeepSeek: "ds-key",
        modelDeepSeek: "deepseek-flash",
        fallbackModelsDeepSeek: ["deepseek-v4-pro", ""],
        modelListCache: { deepseek: ["deepseek-flash", "deepseek-v4-pro"] },
    });
    await loadOptions();
    await env.byId.get("clearModelCacheButton").onclick();
    assert.equal(env.byId.get("modelSelect").value, "");

    const fetchBefore = env.state.fetchCalls.length;
    const sentBefore = env.state.sentMessages.length;
    await env.byId.get("testButton").onclick();

    // 不发送 testModels、不发任何请求、不写 storage
    assert.equal(env.state.testCalls.length, 0);
    assert.equal(env.state.fetchCalls.length, fetchBefore);
    assert.equal(env.state.sentMessages.length, sentBefore);
    assert.equal(
        env.byId.get("status").textContent,
        "请先点击「获取模型列表」并选择主模型。",
    );
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
    assert.equal(env.storageLocal.data.modelDeepSeek, undefined);
});

await test("目标语言 / 自动显示缓存 / 备用模型即时持久化，Base URL 仅由「保存并测试」落盘", async () => {
    const env = createOptionsEnv({
        apiMode: "openai",
        apiKeyOpenAI: "oa-key",
        modelOpenAI: "gpt-4o-mini",
        baseUrl: "https://old.example/v1",
    });
    await loadOptions();

    const target = env.byId.get("targetSelect");
    target.value = "zh_CN";
    await target.dispatch("change");
    assert.equal(env.storageLocal.data.targetLang, "zh_CN");

    const checkbox = env.byId.get("autoShowCachedCheckbox");
    checkbox.checked = false;
    await checkbox.dispatch("change");
    assert.equal(env.storageLocal.data.autoShowCached, false);

    // 凭据未变：切换备用槽立即持久化
    const fb2 = env.byId.get("fallbackModel2Select");
    fb2.value = "gpt-4o";
    await fb2.dispatch("change");
    await sleep(20);
    assert.deepEqual(env.storageLocal.data.fallbackModelsOpenAI, ["", "gpt-4o"]);

    // 表单填写了尚未保存的新 Base URL：输入本身不落盘，切换下拉框也不得把
    // 新端点的模型提前写入旧端点配置
    const baseUrl = env.byId.get("baseUrlInput");
    baseUrl.value = "https://relay.example/v1";
    await baseUrl.dispatch("input");
    await sleep(750);
    assert.equal(env.storageLocal.data.baseUrl, "https://old.example/v1");

    const fb1 = env.byId.get("fallbackModel1Select");
    fb1.value = "gpt-4o-mini";
    await fb1.dispatch("change");
    await sleep(20);
    assert.deepEqual(env.storageLocal.data.fallbackModelsOpenAI, ["", "gpt-4o"]);
});

await test("清空缓存按钮：通知后台清空并刷新计数", async () => {
    const env = createOptionsEnv({ apiMode: "gemini", apiKeyGemini: "g-key" });
    env.state.cacheCount = 5;
    await loadOptions();
    await sleep(20);
    assert.equal(env.byId.get("cacheCountLabel").textContent, "当前已缓存 5 封邮件");

    await env.byId.get("clearCacheButton").onclick();
    await sleep(20);
    assert.equal(env.state.cleared, 1);
    assert.equal(env.byId.get("cacheCountLabel").textContent, "当前已缓存 0 封邮件");
    assert.equal(env.byId.get("status").textContent, "已清空翻译缓存。");
});

await test("保存并测试：向后台发送主模型与备用模型的真实翻译测试，全部通过后保存设置", async () => {
    const env = createOptionsEnv({ apiMode: "gemini", apiKeyGemini: "" });
    await loadOptions();

    const input = env.byId.get("apiKeyInput");
    input.value = "k";
    await env.byId.get("fetchModelsButton").onclick();
    const fb1 = env.byId.get("fallbackModel1Select");
    fb1.value = "gemini-3.1-pro-preview";
    await fb1.dispatch("change");

    await env.byId.get("testButton").onclick();

    assert.equal(env.state.testCalls.length, 1);
    const call = env.state.testCalls[0];
    assert.equal(call.config.apiMode, "gemini");
    assert.equal(call.config.apiKey, "k");
    assert.equal(call.config.model, "gemini-3.8-flash");
    assert.deepEqual(call.config.fallbackModels, ["gemini-3.1-pro-preview"]);
    assert.equal(env.byId.get("status").textContent, "测试通过，设置已保存（gemini-3.8-flash, gemini-3.1-pro-preview）。");
    assert.equal(env.storageLocal.data.apiKeyGemini, "k");
    assert.equal(env.storageLocal.data.modelGemini, "gemini-3.8-flash");
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, ["gemini-3.1-pro-preview", ""]);
    assert.equal(env.storageLocal.data.apiMode, "gemini");
});

await test("保存并测试：任一模型测试失败时不保存设置，并显示失败模型与原因", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "old-key",
        modelGemini: "gemini-3.8-flash",
        fallbackModelsGemini: ["gemini-3.5-flash-lite", ""],
    });
    await loadOptions();
    env.state.testModelsHandler = () => ({
        results: [
            { model: "gemini-3.8-flash", ok: true },
            { model: "gemini-3.5-flash-lite", ok: false, reason: "HTTP 401" },
        ],
    });

    const input = env.byId.get("apiKeyInput");
    input.value = "bad-key";
    await env.byId.get("testButton").onclick();

    assert.equal(
        env.byId.get("status").textContent,
        "测试失败（gemini-3.5-flash-lite：HTTP 401），设置未保存。",
    );
    // 未通过验证的密钥/设置不得覆盖原有可用配置
    assert.equal(env.storageLocal.data.apiKeyGemini, "old-key");
    assert.equal(env.storageLocal.data.modelGemini, "gemini-3.8-flash");
    assert.deepEqual(env.storageLocal.data.fallbackModelsGemini, ["gemini-3.5-flash-lite", ""]);
});

await test("输入错误密钥后点「保存并测试」返回 401：原可用密钥不被覆盖", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "good-key",
        modelGemini: "gemini-3.8-flash",
    });
    await loadOptions();
    env.state.testModelsHandler = (msg) => ({
        results: [{ model: msg.config.model, ok: false, reason: "HTTP 401" }],
    });

    const input = env.byId.get("apiKeyInput");
    input.value = "bad-key";
    await input.dispatch("input");
    await input.dispatch("change");
    await sleep(750);
    // 仅输入不会覆盖已存密钥
    assert.equal(env.storageLocal.data.apiKeyGemini, "good-key");
    assert.equal(env.state.fetchCalls.length, 0, "typing must not fetch models automatically");

    await env.byId.get("testButton").onclick();
    await sleep(30);
    assert.equal(
        env.byId.get("status").textContent,
        "测试失败（gemini-3.8-flash：HTTP 401），设置未保存。",
    );
    assert.equal(env.storageLocal.data.apiKeyGemini, "good-key");
});

await test("获取模型列表请求在途时切换 Provider：旧 Provider 的列表不污染新 Provider", async () => {
    const env = createOptionsEnv({
        apiMode: "gemini",
        apiKeyGemini: "g-key",
        apiKeyDeepSeek: "ds-key",
        modelDeepSeek: "deepseek-v4-pro",
        fallbackModelsDeepSeek: ["deepseek-flash", ""],
    });

    let releaseGeminiList;
    const geminiGate = new Promise((resolve) => {
        releaseGeminiList = resolve;
    });
    const geminiModels = {
        models: [
            { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: ["generateContent"] },
        ],
    };
    globalThis.fetch = async (url, init = {}) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        if (urlStr.includes("generativelanguage")) {
            await geminiGate;
            return response(200, geminiModels);
        }
        return response(200, {
            data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        });
    };

    await loadOptions();
    // 发起获取模型列表请求（挂起中）
    const fetchPromise = env.byId.get("fetchModelsButton").onclick();
    await sleep(10);

    // 请求未返回时切换到 DeepSeek
    const modeSelect = env.byId.get("apiModeSelect");
    modeSelect.value = "deepseek";
    await modeSelect.dispatch("change");
    await sleep(30);

    assert.equal(env.byId.get("apiKeyInput").value, "ds-key");
    assert.equal(env.storageLocal.data.apiKeyDeepSeek, "ds-key");
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["deepseek-v4-pro", "deepseek-flash"],
    );

    // 旧的 Gemini 列表返回后不得污染 DeepSeek 下拉框，也不得显示旧 provider 的状态
    releaseGeminiList();
    await fetchPromise;
    await sleep(20);
    assert.deepEqual(
        env.byId.get("modelSelect").children.map((o) => o.value),
        ["deepseek-v4-pro", "deepseek-flash"],
        "stale Gemini list must not pollute the DeepSeek dropdown",
    );
    assert.equal(env.byId.get("status").textContent, "");
    assert.equal(env.storageLocal.data.apiKeyGemini, "g-key");
});

// ---------------------------------------------------------------------------
// banner.ts: concurrency and re-injection safety
// ---------------------------------------------------------------------------
console.log("\nbanner.ts");

function makeFakeElement(tagName) {
    const el = {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        childNodes: [],
        parentNode: null,
        className: "",
        id: "",
        textContent: "",
        onclick: null,
        attributes: {},
        get firstChild() {
            return this.childNodes[0] || null;
        },
        setAttribute(name, value) {
            this.attributes[name] = String(value);
        },
        appendChild(child) {
            child.parentNode = this;
            this.childNodes.push(child);
            return child;
        },
        insertBefore(child, ref) {
            child.parentNode = this;
            const idx = ref ? this.childNodes.indexOf(ref) : -1;
            if (idx === -1) this.childNodes.push(child);
            else this.childNodes.splice(idx, 0, child);
            return child;
        },
        remove() {
            if (this.parentNode) {
                const idx = this.parentNode.childNodes.indexOf(this);
                if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
            }
            this.parentNode = null;
        },
    };
    el.classList = {
        contains: (cls) => el.className.split(/\s+/).includes(cls),
    };
    return el;
}

function createFakeDocument() {
    const doc = {
        body: makeFakeElement("body"),
        createElement(tag) {
            return makeFakeElement(tag);
        },
        _allElements() {
            const out = [];
            const walk = (node) => {
                for (const child of node.childNodes || []) {
                    out.push(child);
                    walk(child);
                }
            };
            walk(this.body);
            return out;
        },
        querySelectorAll(selector) {
            if (selector.startsWith(".")) {
                const cls = selector.slice(1);
                return this._allElements().filter((el) => el.classList.contains(cls));
            }
            return [];
        },
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        },
    };
    return doc;
}

function createBannerEnv() {
    const document = createFakeDocument();
    const listeners = [];
    const { api: storageLocal } = makeStorage({});
    globalThis.window = {};
    globalThis.document = document;
    globalThis.browser = {
        runtime: {
            getURL: (p) => p.replace(/^\//, ""),
            onMessage: { addListener: (fn) => listeners.push(fn) },
            sendMessage: async () => {},
        },
        storage: { local: storageLocal },
    };
    globalThis.fetch = async (url) => {
        const urlStr = String(url);
        if (urlStr.startsWith("_locales/")) {
            return response(200, localeData[urlStr.split("/")[1]]);
        }
        throw new Error(`unexpected fetch: ${urlStr}`);
    };
    return { document, listeners, storageLocal };
}

async function loadBanner() {
    const outfile = await bundle("src/banner/banner.ts", "banner.cjs");
    delete require.cache[require.resolve(outfile)];
    require(outfile);
}

function bannersOf(document) {
    return document.querySelectorAll(".translation-banner");
}

function bannerText(banner) {
    // children: [header, bannerText]
    return banner.childNodes[1]?.textContent;
}

await test("banner：连续两次 showBanner 只保留一个横幅且后到者生效", async () => {
    const env = createBannerEnv();
    await loadBanner();
    assert.equal(env.listeners.length, 1);

    const listener = env.listeners[0];
    // two messages delivered back to back, as with a double click
    listener({ action: "showBanner", content: "第一版", status: "success", meta: "m" });
    listener({ action: "showBanner", content: "第二版", status: "success", meta: "m2" });
    await sleep(40);

    const banners = bannersOf(env.document);
    assert.equal(banners.length, 1, "exactly one banner must be rendered");
    assert.equal(bannerText(banners[0]), "第二版");
});

await test("banner：showLoading 与 showBanner 乱序到达时 loading 不会覆盖最终结果", async () => {
    const env = createBannerEnv();
    await loadBanner();
    const listener = env.listeners[0];

    listener({ action: "showLoading" });
    listener({ action: "showBanner", content: "最终译文", status: "success" });
    await sleep(40);

    const banners = bannersOf(env.document);
    assert.equal(banners.length, 1);
    assert.equal(bannerText(banners[0]), "最终译文");
});

await test("banner：重复注入脚本不会注册第二个监听器", async () => {
    const env = createBannerEnv();
    await loadBanner();
    await loadBanner(); // simulate executeScript() injecting the script again
    assert.equal(env.listeners.length, 1);

    env.listeners[0]({ action: "showBanner", content: "唯一", status: "success" });
    await sleep(40);
    assert.equal(bannersOf(env.document).length, 1);
});

await test("banner：ping 返回 ok，showBanner/hideBanner 清除全部横幅含历史残留", async () => {
    const env = createBannerEnv();
    await loadBanner();
    const listener = env.listeners[0];

    const pong = await listener({ action: "ping" });
    assert.deepEqual(pong, { ok: true });

    // pre-existing duplicate banners (e.g. left over from an older version)
    for (let i = 0; i < 2; i++) {
        const stale = env.document.createElement("div");
        stale.className = "translation-banner success";
        env.document.body.appendChild(stale);
    }
    listener({ action: "showBanner", content: "新横幅", status: "success" });
    await sleep(40);
    assert.equal(bannersOf(env.document).length, 1);

    listener({ action: "hideBanner" });
    await sleep(40);
    assert.equal(bannersOf(env.document).length, 0);
});

// ---------------------------------------------------------------------------
// Static checks: manifest, locales, security invariants
// ---------------------------------------------------------------------------
console.log("\nstatic checks");

const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

await test("manifest / package 版本一致为 1.3.0", async () => {
    assert.equal(manifest.version, "1.3.0");
    assert.equal(pkg.version, "1.3.0");
});

await test("manifest 权限：必须包含 messagesModify（messageDisplayScripts 依赖），且含 menus 与 browser_action", async () => {
    assert.ok(manifest.permissions.includes("menus"));
    assert.ok(
        manifest.permissions.includes("messagesModify"),
        "messagesModify is required by messageDisplayScripts.register()",
    );
    assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "82.0");
    assert.ok(manifest.browser_action, "toolbar entry point must exist");
    assert.equal(manifest.browser_action.default_title, "__MSG_openSettingsToolbar__");
    for (const p of ["messagesRead", "storage", "tabs", "<all_urls>"]) {
        assert.ok(manifest.permissions.includes(p));
    }
});

await test("manifest 引用的 __MSG_* 键在三语 locale 中均存在", async () => {
    const text = JSON.stringify(manifest);
    const refs = [...text.matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]);
    assert.ok(refs.length >= 3);
    for (const lang of LOCALES) {
        for (const key of refs) {
            assert.ok(localeData[lang][key]?.message, `${lang} missing ${key}`);
        }
    }
});

await test("三语 locale 键集合完全一致", async () => {
    const base = Object.keys(localeData.zh_CN).sort();
    for (const lang of LOCALES) {
        assert.deepEqual(Object.keys(localeData[lang]).sort(), base, `${lang} keys differ`);
    }
});

await test("源码中使用的所有 getMessage 键在三语 locale 中均存在", async () => {
    const srcDir = join(ROOT, "src");
    const files = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const p = join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (entry.name.endsWith(".ts")) files.push(p);
        }
    };
    walk(srcDir);

    const keys = new Set();
    for (const file of files) {
        const src = readFileSync(file, "utf8");
        for (const m of src.matchAll(/getMessage\(\s*"([^"]+)"/g)) keys.add(m[1]);
    }
    assert.ok(keys.size > 10);
    for (const lang of LOCALES) {
        for (const key of keys) {
            assert.ok(localeData[lang][key]?.message, `${lang} missing key ${key}`);
        }
    }
});

await test("安全约束：后台不再使用 iframe / doc.write / innerHTML 解析邮件内容", async () => {
    const stripComments = (src) =>
        src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const bg = stripComments(readFileSync(join(ROOT, "src/background/background.ts"), "utf8"));
    assert.ok(!/doc\.write|createElement\(["']iframe|innerHTML/.test(bg));
    const banner = readFileSync(join(ROOT, "src/banner/banner.ts"), "utf8");
    assert.ok(!/innerHTML/.test(banner), "banner must build DOM with createElement/textContent only");
    const options = readFileSync(join(ROOT, "src/options/options.ts"), "utf8");
    // the only innerHTML use is clearing <select> elements (assigning ""), never untrusted content
    const innerHtmlUses = [...options.matchAll(/innerHTML\s*=\s*([^;]+);/g)].map((m) => m[1].trim());
    assert.ok(innerHtmlUses.every((v) => v === '""'), `unexpected innerHTML assignment: ${innerHtmlUses}`);
});

await test("打包产物 xpi：条目全部使用 POSIX 斜杠、manifest.json 位于根目录且无 dist/ 前缀", async () => {
    const version = JSON.parse(
        readFileSync(join(ROOT, "manifest.json"), "utf8"),
    ).version;
    const xpiName = `thunderbird-translate-fork-${version}.xpi`;
    const xpiPath = [
        join(ROOT, "web-ext-artifacts", xpiName),
        join(ROOT, xpiName),
    ].find((p) => existsSync(p));
    if (!xpiPath) {
        console.log("       (skip: xpi not built)");
        return;
    }
    let names;
    try {
        const out = execFileSync(
            "python",
            [
                "-c",
                "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
                xpiPath,
            ],
            { encoding: "utf8" },
        );
        names = out.split(/\r?\n/).filter(Boolean);
    } catch {
        console.log("       (skip: python not available to inspect the zip)");
        return;
    }
    assert.ok(names.length > 0);
    assert.ok(names.includes("manifest.json"), "manifest.json must be at the archive root");
    for (const name of names) {
        assert.ok(!name.includes("\\"), `backslash in archive entry: ${name}`);
        assert.ok(!name.startsWith("/") && !name.startsWith("dist/"), `unexpected prefix: ${name}`);
        assert.ok(!name.includes(".."), `unexpected path traversal entry: ${name}`);
    }
    assert.ok(names.includes("src/background/background.js"));
    assert.ok(names.includes("src/options/options.html"));
    assert.ok(names.includes("_locales/zh_CN/messages.json"));
});

// ---------------------------------------------------------------------------
rmSync(TMP, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
    for (const f of failures) {
        console.log(`\n--- ${f.name} ---\n${f.err?.stack || f.err}`);
    }
    process.exit(1);
}
