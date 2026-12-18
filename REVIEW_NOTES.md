# Add-on Review Notes (for ATN submission)

This fork adds configurable translation providers, model fallback and local
caching to the original
[sully-vian/thunderbird-translate](https://github.com/sully-vian/thunderbird-translate).

## Why the `<all_urls>` host permission is required

The add-on lets users configure **any** translation API endpoint:

- Google Gemini (official, fixed endpoint)
- DeepSeek (official, fixed endpoint)
- **OpenAI-compatible endpoints** (user-defined Base URL): OpenAI,
  DeepSeek-compatible relays, Ollama/LM Studio on localhost, corporate
  gateways, proxy relays, etc.

Because the endpoint domain is chosen by the user at runtime and cannot be
known in advance, a broad host permission is required. No browsing data is
read from any site; the permission is used exclusively to send the selected
email body to the endpoint the user configured. Restricting the permission
to a fixed domain list would break the core OpenAI-compatible feature.

## Permissions

- `messagesRead` – read the displayed message header and MIME body.
- `messagesModify` – required by Thunderbird for
  `messenger.messageDisplayScripts.register()`, which injects the translation
  banner script into the message reading pane. The add-on never modifies
  messages, folders or mailbox storage; no message-modifying API is called.
- `menus` – add the "Retranslate (ignore cache)" and "Open Settings" items to
  the message display action menu.
- `storage` – store settings, API keys and the local translation cache in
  `browser.storage.local`.
- `tabs` – exchange messages with the banner content script in message tabs.
- `<all_urls>` – reach the user-configured translation endpoint (see above).

No `browser_action` click handler reads any page; it only opens the options
page. `strict_min_version` is `82.0`, the first Thunderbird release with
`messageDisplayScripts`.

## Security model

- The translation banner is built entirely with `createElement` and
  `textContent`; **no HTML from the API response or the email is ever parsed
  as HTML** (`src/banner/banner.ts`).
- Email bodies are extracted as visible plain text directly from
  Thunderbird's already-sanitized message display DOM (`extractVisibleText`
  in `src/banner/banner.ts`). The fallback path uses an inert `DOMParser`
  document (`safeHtmlToPlainText` in `src/background/background.ts`), which
  executes no scripts and fetches no resources. The previous background
  hidden iframe + `doc.write()` renderer was removed in v1.3.0.
- API keys are stored in `browser.storage.local` per provider and sent only
  to the configured provider. Gemini keys are sent in the `x-goog-api-key`
  header instead of the URL query string.
- The system prompt wraps the email body in `<email_content>` tags and
  instructs the model to treat it strictly as text to translate, as a
  prompt-injection mitigation.
- No third-party libraries are bundled at runtime (no sanitizer needed, no
  CDN loading). `package.json` dependencies are build-time only.

## Data collection

- **Technical**: API keys, configuration (provider, model, fallback models,
  endpoint, language) and cached translations (plain text, max 200 entries)
  are stored locally in `browser.storage.local`. Cached translations can be
  cleared from the options page.
- **Content**: the selected email body (as visible plain text) is sent to the
  user-configured translation provider. Nothing else (credentials, headers,
  recipients, attachments) is ever read or transmitted.
- A privacy notice is shown in the options page in all three UI languages.

## Notes

- `messagesRead`, `messagesModify` and `messageDisplay.*` are
  Thunderbird-specific permissions/APIs; `web-ext lint` (which uses the
  Firefox rule set) flags them as unknown, but they are required for the
  add-on to work in Thunderbird and are accepted by ATN.
- `web-ext lint` also warns about the missing
  `browser_specific_settings.gecko.data_collection_permissions` key. That
  field belongs to the Firefox 140+ / AMO schema; adding it to an add-on with
  `strict_min_version` 82.0 would trigger older-version compatibility
  warnings in Thunderbird, so it is intentionally omitted.
- Manifest V2 is used; Thunderbird continues to accept MV2 add-ons. A
  migration to Manifest V3 is planned but not part of this submission.
