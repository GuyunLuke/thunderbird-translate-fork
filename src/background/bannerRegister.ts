(async () => {
  // Register the message display script for all newly opened message tabs.
  messenger.messageDisplayScripts.register({
    js: [{ file: "/src/banner/banner.js" }],
    css: [{ file: "/src/banner/banner.css" }],
  });

  // Inject script and CSS in all already open message tabs.
  const openTabs = await messenger.tabs.query();
  const messageTabs = openTabs.filter(
    (tab) => tab.type && ["mail", "messageDisplay"].includes(tab.type),
  );
  for (const messageTab of messageTabs) {
    if (messageTab.id === undefined) {
      continue;
    }
    // Make sure the tab is displaying a single message. The mail tab could also
    // display a content page or multiple messages, which will cause an error.
    if (messageTab.type === "mail") {
      const messages = await browser.messageDisplay.getDisplayedMessages(
        messageTab.id,
      );
      if (messages.length != 1) {
        continue;
      }
    }
    // executeScript() does not deduplicate: if the banner script from a
    // registered message display script is already active in this tab,
    // injecting it again would register a second onMessage listener and every
    // banner would be rendered twice. Ping the content script first.
    const alreadyInjected = await messenger.tabs
      .sendMessage(messageTab.id, { action: "ping" })
      .then((reply: any) => Boolean(reply?.ok))
      .catch(() => false);
    if (alreadyInjected) {
      continue;
    }
    await browser.tabs.executeScript(messageTab.id, {
      file: "/src/banner/banner.js",
    });
    browser.tabs.insertCSS(messageTab.id, {
      file: "/src/banner/banner.css",
    });
  }
})();
