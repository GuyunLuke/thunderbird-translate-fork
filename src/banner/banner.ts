import { getMessage } from "../i18n";

interface ShowBannerOptions {
    content: string;
    status: "loading" | "success" | "error";
    meta?: string;
}

const BANNER_SELECTOR = ".translation-banner";
const INSTALL_FLAG = "__thunderbirdTranslateBannerInstalled";

// Banner DOM updates are serialized. showBanner() yields while awaiting
// getMessage() (locale lookup), so two updates arriving back to back could
// both pass the "remove existing banner" step and each insert a banner.
// Every update goes through one queue so the last message wins and only one
// banner can ever be present.
let bannerQueue: Promise<void> = Promise.resolve();
function enqueueBannerUpdate(task: () => Promise<void>): Promise<void> {
    const next = bannerQueue.then(task, task);
    bannerQueue = next.catch(() => {});
    return next;
}

function removeAllBanners(): void {
    document.querySelectorAll(BANNER_SELECTOR).forEach((el) => el.remove());
}

function registerBannerListener(): void {
    browser.runtime.onMessage.addListener((message: any) => {
        if (message?.action === "ping") {
            return Promise.resolve({ ok: true });
        }
        if (message?.action === "extractVisibleText") {
            return Promise.resolve({ text: extractVisibleTextFromBody() });
        }
        if (message?.action === "showLoading") {
            void enqueueBannerUpdate(async () => {
                const content =
                    typeof message.content === "string" && message.content
                        ? message.content
                        : await getMessage("loadingMessage");
                await showBanner({ content, status: "loading", meta: message.meta });
            });
            return;
        }
        if (message?.action === "showBanner") {
            void enqueueBannerUpdate(() =>
                showBanner({
                    content: message.content,
                    status: message.status === "error" ? "error" : "success",
                    meta: message.meta,
                }),
            );
            return;
        }
        if (message?.action === "hideBanner") {
            void enqueueBannerUpdate(async () => {
                removeAllBanners();
            });
            return;
        }
        return;
    });
}

// Thunderbird's messageDisplayScripts injection and the manual executeScript()
// for already open tabs can both land in the same page (for example after the
// add-on is reloaded or the same message is displayed again). Running this
// script a second time must not register a second onMessage listener, which
// would render every banner twice.
const bannerWindow = window as unknown as Record<string, unknown>;
if (!bannerWindow[INSTALL_FLAG]) {
    bannerWindow[INSTALL_FLAG] = true;
    registerBannerListener();
}

function extractVisibleTextFromBody(): string {
    if (!document.body) {
        return "";
    }
    const parts: string[] = [];
    const ignoredTags = new Set([
        "SCRIPT",
        "STYLE",
        "NOSCRIPT",
        "TEMPLATE",
        "SVG",
        "IFRAME",
    ]);
    const blockTags = /^(P|DIV|TR|LI|H[1-6]|TABLE|BR|BLOCKQUOTE|SECTION|ARTICLE|PRE|DT|DD)$/;

    function walk(node: Node): void {
        if (node.nodeType === Node.TEXT_NODE) {
            const t = (node.textContent || "").trim();
            if (t) {
                parts.push(t);
            }
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return;
        }
        const el = node as HTMLElement;
        if (
            ignoredTags.has(el.tagName) ||
            el.classList.contains("translation-banner")
        ) {
            return;
        }
        const cs = window.getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") {
            return;
        }
        for (const child of Array.from(el.childNodes)) {
            walk(child);
        }
        if (blockTags.test(el.tagName)) {
            parts.push("\n");
        }
    }

    for (const child of Array.from(document.body.childNodes)) {
        walk(child);
    }

    const joined = parts
        .join(" ")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ ?\n ?/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    // Only long lines (>= 25 chars) are deduplicated globally: newsletter
    // templates repeat long paragraphs/footers, while short lines such as
    // "Yes", "$0.00" or "Thanks," are legitimate repeated content.
    const seen = new Set<string>();
    const lines: string[] = [];
    let prevLine = "";
    for (const raw of joined.split("\n")) {
        const line = raw.trim();
        if (!line) {
            lines.push("");
            prevLine = "";
        } else if (line === prevLine) {
            continue;
        } else if (line.length >= 25 && seen.has(line)) {
            lines.push("");
        } else {
            if (line.length >= 25) {
                seen.add(line);
            }
            lines.push(line);
            prevLine = line;
        }
    }
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function showBanner(opts: ShowBannerOptions): Promise<void> {
    removeAllBanners();

    const banner = document.createElement("div");
    banner.className = `translation-banner ${opts.status}`;
    banner.setAttribute("role", "status");
    banner.setAttribute("aria-live", "polite");

    const header = document.createElement("div");
    header.className = "translation-banner-header";

    const metaSpan = document.createElement("span");
    metaSpan.className = "translation-banner-meta";
    metaSpan.textContent = opts.meta || "";

    const actions = document.createElement("div");
    actions.className = "translation-banner-actions";

    if (opts.status !== "loading") {
        const retranslateBtn = document.createElement("button");
        retranslateBtn.type = "button";
        retranslateBtn.id = "retranslate-link";
        retranslateBtn.className = "banner-action-btn";
        retranslateBtn.textContent = `↻ ${await getMessage("retranslateButton")}`;
        retranslateBtn.onclick = () => {
            browser.runtime.sendMessage({ action: "retranslateCurrent" });
        };
        actions.appendChild(retranslateBtn);
    }

    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.id = "settings-link";
    settingsBtn.className = "banner-action-btn";
    settingsBtn.textContent = await getMessage("openSettings");
    settingsBtn.onclick = () => {
        browser.runtime.sendMessage({ action: "openOptionsPage" });
    };
    actions.appendChild(settingsBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.id = "close-banner-btn";
    closeBtn.className = "banner-action-btn banner-close-btn";
    closeBtn.title = await getMessage("closeBanner");
    closeBtn.textContent = "×";
    closeBtn.onclick = () => {
        banner.remove();
    };
    actions.appendChild(closeBtn);

    header.appendChild(metaSpan);
    header.appendChild(actions);

    const bannerText = document.createElement("div");
    bannerText.id = "banner-text";
    bannerText.textContent = opts.content;

    banner.appendChild(header);
    banner.appendChild(bannerText);
    document.body.insertBefore(banner, document.body.firstChild);
}
