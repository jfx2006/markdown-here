/*
 * Copyright JFX 2021-2023
 * Copyright Adam Pritchard 2013-2016
 * MIT License
 */

/*
 * Mail Extension background script.
 */
import { getMessage, sha256Digest, toRatio, toWidthMode, toWidthPx } from "./async_utils.mjs"
import OptionsStore from "./options/options-storage.js"
import { getShortcutStruct } from "./options/shortcuts.js"

const ICON_INACTIVE = "images/md_bw.svg"
const ICON_RENDERED = "images/md_fucsia.svg"

messenger.runtime.onInstalled.addListener(async (details) => {
  console.log(`onInstalled running... ${details.reason}`)
  const APP_NAME = getMessage("app_name")
  function updateCallback(winId, url) {
    const message = getMessage("upgrade_notification_text", APP_NAME)
    openNotification(winId, message, messenger.notificationbar.PRIORITY_INFO_MEDIUM, [
      getMessage("update_notes_button"),
      getMessage("cancel_button"),
    ]).then((rv) => {
      if (rv === "ok") {
        messenger.tabs.create({
          url: url.href,
          windowId: winId,
        })
      }
    })
  }

  function installCallback(winId, url) {
    messenger.tabs.create({
      url: url.href,
      windowId: winId,
    })
  }

  const allWindows = await messenger.windows.getAll({ windowTypes: ["normal"] })
  let win
  if (allWindows.length >= 1) {
    win = allWindows[0]
  } else {
    win = await messenger.windows.getCurrent()
  }
  const winId = win.id
  let onboardUrl = new URL(messenger.runtime.getURL("/options/options.html"))

  switch (details.reason) {
    case "install":
      onboardUrl.hash = "#docs"
      installCallback(winId, onboardUrl)
      break
    case "update":
      onboardUrl.searchParams.set("previousVersion", details.previousVersion)
      onboardUrl.hash = "#about"
      updateCallback(winId, onboardUrl)
      break
  }
})

// Handle rendering requests from the content script.
// See the comment in markdown-render.js for why we do this.
messenger.runtime.onMessage.addListener(function (request, sender, responseCallback) {
  // The content script can load in a not-real tab (like the search box), which
  // has an invalid `sender.tab` value. We should just ignore these pages.
  if (typeof sender.tab?.id === "undefined" || sender.tab.id < 0) {
    return false
  }
  if (!request.action && request.popupCloseMode) {
    return false
  }
  // Ignore messages for compose-preview pane
  if (request.action.startsWith("cp.")) {
    return false
  } else if (request.action === "get-options") {
    OptionsStore.getAll().then((prefs) => {
      responseCallback(prefs)
    })
    return true
  } else if (request.action === "get-option") {
    return getOptionValue(request.key)
  } else if (request.action === "fetch-emojis") {
    return fetchEmojis()
  } else if (request.action === "set-composeaction-purple") {
    messenger.composeAction.setIcon({
      path: {
        16: "images/md_fucsia.svg",
        19: "images/md_fucsia.svg",
        32: "images/md_fucsia.svg",
        38: "images/md_fucsia.svg",
        64: "images/md_fucsia.svg",
      },
      tabId: sender.tab.id,
    })
    return false
  } else if (request.action === "set-composeaction-bw") {
    messenger.composeAction.setIcon({
      path: {
        16: "images/md_bw.svg",
        19: "images/md_bw.svg",
        32: "images/md_bw.svg",
        38: "images/md_bw.svg",
        64: "images/md_bw.svg",
      },
      tabId: sender.tab.id,
    })
    return false
  } else if (request.action === "open-tab") {
    messenger.tabs.create({
      url: request.url,
    })
    return false
  } else if (request.action === "test-request") {
    responseCallback("test-request-good")
    return false
  } else if (request.action === "test-bg-request") {
    if (request.argument) {
      return Promise.resolve(["test-bg-request", "test-bg-request-ok", request.argument])
    }
    return Promise.resolve(["test-bg-request", "test-bg-request-ok"])
  } else if (request.action === "update-hotkey") {
    return updateHotKey(request.hotkey_value, request.hotkey_tooltip)
  } else if (request.action === "compose-data") {
    return getComposeData(sender.tab)
  } else if (request.action === "sha256") {
    return sha256Digest(request.data)
  } else if (request.action === "mdhr-mode-set") {
    if (request.mode && request.mode === "classic") {
      return setClassicMode(request.hidden)
    } else if (request.mode && request.mode === "modern") {
      return setModernMode(request.hidden)
    }
  } else {
    console.log("unmatched request action", request.action)
    throw "unmatched request action: " + request.action
  }
})

async function getOptionValue(key) {
  const valueObj = await OptionsStore.get(key)
  return valueObj[key]
}

async function fetchEmojis() {
  const url = messenger.runtime.getURL("./data/emoji_codes.json")
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Error fetching Emojis: ${response.status}`)
  }
  const emojis = Object.entries(await response.json())
  return emojis
}

// Add the composeAction (the button in the format toolbar) listener.
messenger.composeAction.onClicked.addListener((tab) => {
  return composeAction(tab.windowId)
})

// Add a context menu to the composeAction button
const menu_reset_id = await messenger.menus.create({
  id: "mdhr-reset-preview",
  title: getMessage("reset_preview"),
  contexts: ["compose_action"],
})
messenger.menus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === menu_reset_id) {
    await resetModernMode()
  }
})

// Add context menu to message list allowing editing of markdown of a previously sent message
const menu_edit_markdown_id = await messenger.menus.create({
  id: "mdhr-message-edit-as-new",
  title: getMessage("edit_as_new_markdown_message"),
  contexts: ["message_list"],
})

function base64ToStr(base64) {
  const binString = atob(base64)
  const arr = Uint8Array.from(binString, (m) => m.codePointAt(0))
  return new TextDecoder().decode(arr)
}

function loadOldMarkdown(bodyHTML) {
  const mailDocument = new DOMParser().parseFromString(bodyHTML, "text/html")
  const rawMDHR = mailDocument.body.querySelectorAll(".mdhr-raw")
  if (rawMDHR.length === 1) {
    const data = rawMDHR[0].title.substring(4)
    return base64ToStr(data)
  }
}

messenger.menus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === menu_edit_markdown_id) {
    for (const msgHeader of info.selectedMessages.messages) {
      const messageId = msgHeader.id
      let details = {}
      const textParts = await messenger.messages.listInlineTextParts(messageId)
      for (const part of textParts) {
        if (part.contentType === "text/html") {
          details["body"] = loadOldMarkdown(part.content)
        }
      }
      await messenger.compose.beginNew(messageId, details)
    }
  }
})

async function resetModernMode(preview = true, width = true) {
  const saved = await saveComposed()
  await unInjectMDPreview()
  await OptionsStore.set({
    "mdhr-mode": "modern",
    "enable-markdown-mode": "true",
  })
  await injectMDPreview()
  await restoreComposed(saved)
}

// Mail Extensions are not able to add composeScripts via manifest.json,
// they must be added via the API.
messenger.composeScripts.register({
  js: [
    { file: "vendor/textcomplete.js" },
    { file: "auto-emoji.js" },
    { file: "composescript.js" },
  ],
  css: [{ file: "composestyles.css" }, { file: "textcomplete.css" }],
})

async function getOpenComposeWindows() {
  return await messenger.windows.getAll({ populate: true, windowTypes: ["messageCompose"] })
}

messenger.commands.onCommand.addListener(async function (command) {
  if (command === "toggle-markdown") {
    let wins = await getOpenComposeWindows()
    for (const win of wins) {
      if (win.focused) {
        return composeAction(win.id)
      }
    }
  }
})

// Asks in the compose window whether to send the message as it is.
async function askSendAnyway(windowId, infoMessageName) {
  const message = `${getMessage(infoMessageName)}
  ${getMessage("forgot_to_render_prompt_question")}`
  const rv = await openNotification(
    windowId,
    message,
    messenger.notificationbar.PRIORITY_CRITICAL_HIGH,
    [getMessage("forgot_to_render_send_button"), getMessage("forgot_to_render_back_button")],
  )
  return rv === "ok"
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout: ${label} (${ms}ms)`)), ms),
    ),
  ])
}

messenger.compose.onBeforeSend.addListener(async function (tab, details) {
  // If this is a plain text message, do not check for markdown-like content
  if (details.isPlainText) {
    return {}
  }
  try {
    const savedState = await OptionsStore.get(["forgot-to-render-check-enabled", "mdhr-mode"])
    const forgotToRenderCheckEnabled = savedState["forgot-to-render-check-enabled"]
    // Whether markdown/preview mode is active in THIS specific compose window
    // right now. This must be queried live from the window itself rather than
    // from the persisted "enable-markdown-mode" default: that option only
    // reflects the default for new windows and can legitimately differ from
    // what the user is doing in the window they're sending from (e.g. they
    // left the default off but turned preview on just for this email).
    //
    // Generous limit: the preview answers only once it has finished the
    // render in progress, which takes a few seconds on a large message (#111).
    let previewHidden = await withTimeout(
      messenger.runtime.sendMessage({
        action: "cp.get-hidden",
        windowId: tab.windowId,
      }),
      30000,
      "cp.get-hidden",
    ).catch((e) => {
      console.error("Markdown Here Revival: the preview did not answer:", e)
    })
    if (typeof previewHidden !== "boolean") {
      // No preview answered for this window: do not guess that Markdown is
      // off and send the raw Markdown silently (#167). In classic mode the
      // message is only rendered on demand, so check for unrendered Markdown
      // as when the preview is hidden. In modern mode, ask.
      if (savedState["mdhr-mode"] !== "modern") {
        previewHidden = true
      } else {
        return (await askSendAnyway(tab.windowId, "render_failed_prompt_info"))
          ? {}
          : { cancel: true }
      }
    }
    if (previewHidden) {
      if (forgotToRenderCheckEnabled) {
        const isMarkdown = await withTimeout(
          messenger.tabs.sendMessage(tab.id, { action: "check-forgot-render" }),
          5000,
          "check-forgot-render",
        )
        if (isMarkdown && !(await askSendAnyway(tab.windowId, "forgot_to_render_prompt_info"))) {
          return { cancel: true } // Preview inactive and content looks like markdown
        }
      }
      return {} // Preview inactive in this window
    }
    let msgHTML
    try {
      // Generous limit: rendering a large message takes a few seconds, and
      // this is only a guard against a preview that never answers (#111).
      msgHTML = await withTimeout(
        messenger.runtime.sendMessage({
          action: "cp.get-content",
          windowId: tab.windowId,
        }),
        30000,
        "cp.get-content",
      )
    } catch (e) {
      console.error("Markdown Here Revival: could not get the rendered message:", e)
    }
    if (!msgHTML) {
      // Never send the raw Markdown silently: let the user decide.
      return (await askSendAnyway(tab.windowId, "render_failed_prompt_info"))
        ? {}
        : { cancel: true }
    }
    const finalDetails = { body: msgHTML }
    await withTimeout(
      messenger.tabs.sendMessage(tab.id, { action: "disable-mutation-listener" }),
      2000,
      "disable-mutation-listener",
    ).catch(() => {}) // non-critical, ignore timeout
    // Thunderbird writes the rendered HTML into the editor before its own
    // checks (spelling, empty subject, attachment reminder...). Keep the
    // Markdown source so that it can be put back if the send is aborted (#162).
    markdownSourceBeforeSend.set(tab.id, details.body)
    return { cancel: false, details: finalDetails }
  } catch (e) {
    console.error("Markdown Here Revival: onBeforeSend error:", e)
    return {} // Allow send to proceed without modifications
  }
})

// tabId -> editor HTML (Markdown source) replaced by the rendered message
const markdownSourceBeforeSend = new Map()

messenger.compose.onAfterSend.addListener(async function (tab, sendInfo) {
  const source = markdownSourceBeforeSend.get(tab.id)
  markdownSourceBeforeSend.delete(tab.id)
  if (source === undefined || !sendInfo.error) {
    return
  }
  // The send was aborted or failed and the compose window is still open:
  // give the user back the Markdown source and a working preview.
  try {
    await messenger.compose.setComposeDetails(tab.id, { body: source })
    await messenger.tabs.sendMessage(tab.id, { action: "enable-mutation-listener" })
  } catch (e) {
    console.error("Markdown Here Revival: could not restore the Markdown source:", e)
  }
})

messenger.tabs.onRemoved.addListener((tabId) => {
  markdownSourceBeforeSend.delete(tabId)
})

messenger.tabs.onCreated.addListener(async function (tab) {
  if (tab.type !== "messageCompose") {
    return
  }
  const composeDetails = await messenger.compose.getComposeDetails(tab.id)
  if (composeDetails.isPlainText) {
    await messenger.runtime.sendMessage({
      action: "cp.disableForPlainText",
      windowId: tab.windowId,
    })
  }
})

// Thunderbird exposes no event for "the user changed the format of an
// already-open compose window" (compose.onComposeStateChanged only reports
// canSendNow/canSendLater, and the API considers the format of an existing
// window immutable — even though the native Format menu does let the user
// switch it). Without a way to observe it, a window that was HTML when the
// preview got enabled keeps showing the preview after a switch to plain
// text, with no way to turn it off since the toolbar button is unavailable
// in plain-text mode (#100). So we poll instead.
//
// 2s is a compromise: getComposeDetails() is a cheap async IPC call and only
// runs once per open compose window, so the cost is negligible, while the
// delay stays short enough that the preview disappears "by itself" right
// after the user leaves the Format menu.
const PLAIN_TEXT_POLL_INTERVAL_MS = 2000
// windowId -> last known isPlainText value
const composeFormatState = new Map()
let plainTextPollTimer = null

async function pollComposeFormats() {
  const openWindowIds = new Set()
  let wins = []
  try {
    wins = await getOpenComposeWindows()
  } catch (e) {
    console.warn("Markdown Here Revival: could not enumerate compose windows:", e)
    return
  }
  for (const win of wins) {
    openWindowIds.add(win.id)
    // Chaque fenêtre est isolée : une fenêtre fermée en pleine itération ne
    // doit pas empêcher les autres d'être inspectées.
    try {
      const tabId = win.tabs?.[0]?.id
      if (tabId === undefined) {
        continue
      }
      const composeDetails = await messenger.compose.getComposeDetails(tabId)
      const isPlainText = Boolean(composeDetails.isPlainText)
      const wasPlainText = composeFormatState.get(win.id)
      composeFormatState.set(win.id, isPlainText)
      // Réagit aussi bien à une transition qu'à la toute première
      // observation d'une fenêtre déjà en texte brut : le handler
      // messenger.tabs.onCreated existant est censé déjà couvrir ce
      // dernier cas (nouvelle fenêtre ouverte directement en texte brut,
      // ex. Maj+clic sur "Écrire"), mais s'avère peu fiable en pratique
      // (race condition probable avec l'injection de la preview) — ce
      // poll sert donc aussi de filet de sécurité pour ce cas précis.
      if (isPlainText === true && wasPlainText !== true) {
        await messenger.runtime.sendMessage({
          action: "cp.disableForPlainText",
          windowId: win.id,
        })
      }
    } catch (e) {
      console.warn("Markdown Here Revival: compose format poll failed for window", win.id, e)
    }
  }
  // Purge des fenêtres fermées : la Map ne peut pas grossir indéfiniment
  // puisqu'elle est recalée sur les fenêtres réellement ouvertes à chaque tick.
  for (const winId of composeFormatState.keys()) {
    if (!openWindowIds.has(winId)) {
      composeFormatState.delete(winId)
    }
  }
}

function startPlainTextPolling() {
  // Idempotent : doStartup() peut être rejoué (réactivation de l'add-on,
  // cycles injectMDPreview/unInjectMDPreview), on ne veut qu'une seule boucle.
  if (plainTextPollTimer !== null) {
    return
  }
  // Chaîne de setTimeout plutôt que setInterval : le tick suivant n'est armé
  // qu'une fois le précédent terminé, donc pas de polls qui se chevauchent.
  const scheduleNext = () => {
    plainTextPollTimer = setTimeout(async () => {
      try {
        await pollComposeFormats()
      } catch (e) {
        console.error("Markdown Here Revival: compose format poll error:", e)
      }
      scheduleNext()
    }, PLAIN_TEXT_POLL_INTERVAL_MS)
  }
  scheduleNext()
}

messenger.reply_prefs.onFormatChanged.addListener(async (name, useParagraphPref) => {
  await updateBodyTextOptionFromSettings(useParagraphPref)
})

async function updateBodyTextOptionFromSettings(useParagraphPref) {
  const useBodyTextOpt = (await OptionsStore.get("use-bodytext-enabled"))["use-bodytext-enabled"]
  if (typeof useParagraphPref === "boolean" && typeof useBodyTextOpt === "boolean") {
    if (useParagraphPref === useBodyTextOpt) {
      return await OptionsStore.set({ "use-bodytext-enabled": !useParagraphPref })
    }
  } else {
    throw new Error(
      `Type mismatch: useParagraphPref: ${typeof useParagraphPref}, useBodyTextOpt: ${typeof useBodyTextOpt}`,
    )
  }
}

async function composeAction(windowId) {
  const mdhr_mode = (await OptionsStore.get("mdhr-mode"))["mdhr-mode"]
  if (mdhr_mode === "classic") {
    return doClassicRender(windowId)
  }
  return toggleMDPreview(windowId)
}

async function doClassicRender(windowId) {
  const win = await messenger.windows.get(windowId, {
    populate: true,
    windowTypes: ["messageCompose"],
  })
  const icon_type = await messenger.runtime.sendMessage({
    action: "cp.toggle-classic-preview",
    windowId: windowId,
  })
  const tabId = win.tabs[0].id
  if (icon_type === "rendered") {
    await messenger.tabs.sendMessage(tabId, { action: "request-preview" })
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_RENDERED,
        19: ICON_RENDERED,
        32: ICON_RENDERED,
        38: ICON_RENDERED,
        64: ICON_RENDERED,
      },
      tabId: tabId,
    })
    await updateHotKey(true)
  } else {
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_INACTIVE,
        19: ICON_INACTIVE,
        32: ICON_INACTIVE,
        38: ICON_INACTIVE,
        64: ICON_INACTIVE,
      },
      tabId: tabId,
    })
    await updateHotKey(false)
  }
}

async function toggleMDPreview(windowId) {
  // Send a message to the compose window to toggle markdown rendering
  const win = await messenger.windows.get(windowId, {
    populate: true,
    windowTypes: ["messageCompose"],
  })
  const tabId = win.tabs[0].id
  let composeDetails = await messenger.compose.getComposeDetails(tabId)
  // Do not try to render plain text emails
  if (composeDetails.isPlainText) {
    return
  }
  const icon_type = await messenger.runtime.sendMessage({
    action: "cp.toggle-preview",
    windowId: windowId,
  })
  if (icon_type === "rendered") {
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_RENDERED,
        19: ICON_RENDERED,
        32: ICON_RENDERED,
        38: ICON_RENDERED,
        64: ICON_RENDERED,
      },
      tabId: tabId,
    })
    await updateHotKey(false)
  } else {
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_INACTIVE,
        19: ICON_INACTIVE,
        32: ICON_INACTIVE,
        38: ICON_INACTIVE,
        64: ICON_INACTIVE,
      },
      tabId: tabId,
    })
    await updateHotKey(true)
  }
}

async function openNotification(windowId, message, priority, button_labels) {
  async function notificationClose(notificationId) {
    return new Promise((resolve) => {
      let notificationResponse = "cancel"

      // Defining a onClosed listener
      function onClosedListener(closeWinId, closeNotificationId, closedByUser) {
        if (closeWinId === windowId) {
          messenger.notificationbar.onClosed.removeListener(onClosedListener)
          messenger.notificationbar.onButtonClicked.removeListener(onButtonClickListener)
          resolve(notificationResponse)
        }
      }

      function onButtonClickListener(closeWinId, closeNotificationId, buttonId) {
        if (closeWinId === windowId) {
          if (buttonId === "btn-ok") {
            notificationResponse = "ok"
          }
          resolve(notificationResponse)
        }
      }

      messenger.notificationbar.onDismissed.addListener(onClosedListener)
      messenger.notificationbar.onClosed.addListener(onClosedListener)
      messenger.notificationbar.onButtonClicked.addListener(onButtonClickListener)
    })
  }

  let notificationId = await messenger.notificationbar.create({
    windowId: windowId,
    priority: priority,
    label: message,
    buttons: [
      {
        id: "btn-ok",
        label: button_labels[0],
      },
      {
        id: "btn-cancel",
        label: button_labels[1],
      },
    ],
    placement: "bottom",
  })
  return await notificationClose(notificationId)
}

async function updateHotKey(rendered = null) {
  OptionsStore.get(["hotkey-input", "mdhr-mode", "enable-markdown-mode"]).then(
    async ({
      "hotkey-input": hotkey_value,
      "mdhr-mode": mdhr_mode,
      "enable-markdown-mode": enable_preview,
    }) => {
      const shortkeyStruct = getShortcutStruct(hotkey_value)
      let tooltip
      if (!shortkeyStruct.macShortcut) {
        tooltip = shortkeyStruct.shortcut
      } else {
        tooltip = shortkeyStruct.macShortcut
      }
      try {
        await messenger.commands.update({
          name: "toggle-markdown",
          shortcut: hotkey_value,
        })
        if (rendered !== null) {
          enable_preview = rendered
        }
        let tooltip_msg
        if (mdhr_mode === "classic") {
          tooltip_msg = !enable_preview ? "enable" : "disable"
        } else if (mdhr_mode === "modern") {
          tooltip_msg = enable_preview ? "enable" : "disable"
        } else {
          tooltip_msg = "disable"
        }
        const msg = getMessage(`toggle_button_tooltip_${tooltip_msg}`)
        await messenger.composeAction.setTitle({ title: `${msg}\n${tooltip}` })
      } catch (error) {
        return error
      }
      return "ok"
    },
  )
}

async function setClassicMode(hidden = true) {
  const wins = await getOpenComposeWindows()
  for (const win of wins) {
    await messenger.runtime.sendMessage({
      action: "cp.set-classic-mode",
      windowId: win,
    })
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_INACTIVE,
        19: ICON_INACTIVE,
        32: ICON_INACTIVE,
        38: ICON_INACTIVE,
        64: ICON_INACTIVE,
      },
      tabId: win.tabs[0].id,
    })
    await updateHotKey(!hidden)
    await messenger.menus.update("mdhr-reset-preview", { enabled: false })
  }
}

async function setModernMode(hidden = false) {
  const wins = await getOpenComposeWindows()
  for (const win of wins) {
    await messenger.runtime.sendMessage({
      action: "cp.set-modern-mode",
      windowId: win,
    })
    await messenger.composeAction.setIcon({
      path: {
        16: ICON_RENDERED,
        19: ICON_RENDERED,
        32: ICON_RENDERED,
        38: ICON_RENDERED,
        64: ICON_RENDERED,
      },
      tabId: win.tabs[0].id,
    })
    await updateHotKey(hidden)
    await messenger.menus.update("mdhr-reset-preview", { enabled: true })
  }
}

async function getComposeData(tab) {
  const composeDetails = await messenger.compose.getComposeDetails(tab.id)
  const rv = {
    message_type: composeDetails.type,
    reply_position: null,
    use_paragraph: null,
  }
  if (["reply", "forward"].includes(composeDetails.type)) {
    const identityId = composeDetails.identityId
    rv.reply_position = await messenger.reply_prefs.getReplyPosition(identityId)
    rv.use_paragraph = await messenger.reply_prefs.getUseParagraph()
  }
  return rv
}

async function saveComposed() {
  const rv = []
  const wins = await getOpenComposeWindows()
  let win
  for (win of wins) {
    const tabId = win.tabs[0].id
    const savedMsgHdrs = await messenger.compose.saveMessage(tabId, { mode: "draft" })
    /*const details = {
      id: win.id,
      tabId: tabId,
      details: await messenger.compose.getComposeDetails(tabId),
    }*/
    rv.push(...savedMsgHdrs.messages)
    await messenger.windows.remove(win.id)
  }
  return rv
}

async function restoreComposed(msgHeaderList) {
  let msgHeaders
  for (msgHeaders of msgHeaderList) {
    await messenger.compose.beginNew(msgHeaders.id)
  }
}

async function injectMDPreview() {
  // Save state of open compose Windows as drafts
  const saved = await saveComposed()
  // Register custom UI compose editor
  const savedState = await OptionsStore.get([
    "mdhr-mode",
    "preview-ratio",
    "preview-width",
    "preview-width-mode",
    "enable-markdown-mode",
  ])
  const options = { mode: savedState["mdhr-mode"] }
  if (savedState["mdhr-mode"] === "modern") {
    options["width_ratio"] = toRatio(savedState["preview-ratio"])
    options["width"] = toWidthPx(savedState["preview-width"])
    options["width_mode"] = toWidthMode(savedState["preview-width-mode"])
    options["hidden"] = savedState["enable-markdown-mode"] === "false"
  } else {
    options["hidden"] = true
  }
  await messenger.ex_customui.add(
    messenger.ex_customui.LOCATION_COMPOSE_EDITOR,
    messenger.runtime.getURL("compose_preview/compose_preview.html"),
    options,
  )
  // Restore the saved drafts
  await restoreComposed(saved)
}

async function unInjectMDPreview() {
  // Save state of open compose Windows as drafts
  const saved = await saveComposed()
  await messenger.ex_customui.remove(
    messenger.ex_customui.LOCATION_COMPOSE_EDITOR,
    messenger.runtime.getURL("compose_preview/compose_preview.html"),
  )
  // Restore the saved drafts
  await restoreComposed(saved)
}

async function doStartup() {
  await updateHotKey()
  await injectMDPreview()
  const useParagraphPref = await messenger.reply_prefs.getUseParagraph()
  await updateBodyTextOptionFromSettings(useParagraphPref)
  startPlainTextPolling()
}
// Run unconditionally whenever this background script executes: on a fresh
// install, on update, on normal Thunderbird startup, AND when the user
// simply re-enables the add-on after disabling it mid-session. Only
// onInstalled/onStartup fire for the first three cases; re-enabling doesn't
// dispatch either event to the extension, so relying on those alone left
// injectMDPreview() (and the rest of doStartup()) never called after a
// disable/re-enable cycle, leaving compose windows without the preview UI
// until a full Thunderbird restart (#140).
await doStartup()
