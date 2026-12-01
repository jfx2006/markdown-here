/*
 * Copyright JFX 2021-2023
 * MIT License
 * https://gitlab.com/jfx2006
 */

import DOMPurify from "../vendor/purify.es.mjs"
import { getMainCSS, getSyntaxCSS, toRatio, toWidthMode, toWidthPx } from "../async_utils.mjs"
import OptionsStore from "../options/options-storage.js"
import { CSSInliner } from "./css-inliner.js"
import { MdhrMangle } from "../mdhr-mangle.js"
import { strToBase64 } from "../base64.js"
import { markdownRender, resetMarked } from "../markdown-render.js"
import { stripOldMdhrRaw } from "./mdhr-raw.js"

const STYLE_ELEM_IDS = ["MDHR_syntax_css", "MDHR_main_css"]
const REMOVE_ELEM_IDS = ["MDHR_CSP", "MDHR_tb_style", "MDHR_preview_style"]

const MDHR_RAW_PREFIX = "MDH:"
const MDHR_RAW_CSS =
  "height:0;width:0;max-height:0;max-width:0;overflow:hidden;font-size:0;padding:0;margin:0;"

let cssInliner
// Last message received for rendering, kept to re-render it when the options change.
let lastMsgHtml

function escapeHTML(strings, html) {
  return `${DOMPurify.sanitize(html)}`
}

function removeMDPreviewStyles(html_msg) {
  for (const styleId of REMOVE_ELEM_IDS) {
    const elem = html_msg.getElementById(styleId)
    if (elem) {
      elem.remove()
    }
  }
  makeStylesExplicit(html_msg)
  for (const styleId of STYLE_ELEM_IDS) {
    const elem = html_msg.getElementById(styleId)
    if (elem) {
      elem.remove()
    }
  }
}

function makeStylesExplicit(html_msg) {
  function filterExcluded(elem) {
    if (elem.classList.contains("markdown-here-exclude")) {
      return NodeFilter.FILTER_REJECT
    }
    return NodeFilter.FILTER_ACCEPT
  }
  const treeWalker = html_msg.createTreeWalker(
    html_msg.body,
    NodeFilter.SHOW_ELEMENT,
    filterExcluded,
  )
  if (!cssInliner) {
    cssInliner = new CSSInliner()
  }
  const elements = []
  while (treeWalker.nextNode()) {
    elements.push(treeWalker.currentNode)
  }
  cssInliner.inlineStyles(elements)
}

function wrapExternal(doc) {
  const elements = doc.querySelectorAll(
    "body > blockquote[type='cite'], body > div.moz-forward-container, body > .moz-signature",
  )
  let i = 0
  for (const element of elements) {
    // Remove any "mdhr-raw" elements in replies to keep the size of the message reasonable.
    stripOldMdhrRaw(element)
    const wrapper = doc.createElement("div")
    wrapper.classList.add("external-content")
    wrapper.id = `extcontent-${i}`
    i++
    const shadow = wrapper.attachShadow({ mode: "open" })
    shadow.replaceChildren(...element.childNodes)
    element.insertAdjacentElement("afterbegin", wrapper)
  }
  return doc
}

function deShadowRoot(doc) {
  const elements = doc.querySelectorAll("div.external-content")
  for (const element of elements) {
    if (!element.shadowRoot) {
      continue
    }
    const parent = element.parentElement
    const children = element.shadowRoot.childNodes
    parent.replaceChildren(...children)
  }
}

// Renders the Markdown of the editor HTML, returns the document to display.
async function renderMarkdownDoc(msg_html) {
  const msgDocument = parseHTMLFromString(msg_html)
  const mdHtmlToText = new MdhrMangle(msgDocument)
  const mdText = await mdHtmlToText.preprocess()
  const result_html = await markdownRender(mdText)
  const unsanitized_html = mdHtmlToText.postprocess(result_html)

  let doc = addDoctype(unsanitized_html)
  doc = parseHTMLFromString(escapeHTML`${doc}`)
  return wrapExternal(doc)
}

async function renderMDEmail(msg_html) {
  /* cp.render-preview */
  lastMsgHtml = msg_html
  await previewReady
  const doc = await renderMarkdownDoc(msg_html)
  // Renders can overlap: only display the latest message.
  if (msg_html === lastMsgHtml) {
    contentDiv.replaceChildren(...doc.body.childNodes)
  }
  return true
}

async function resetRenderer() {
  /* cp.renderer-reset */
  await resetMarked()
  // The preview document is what gets sent, so its CSS must follow the options too.
  const styles = {
    MDHR_main_css: await getMainCSS(),
    MDHR_syntax_css: await getSyntaxCSS(),
  }
  for (const [id, css] of Object.entries(styles)) {
    const elem = p_iframe.contentDocument?.getElementById(id)
    if (elem) {
      elem.textContent = css
    }
  }
  if (lastMsgHtml !== undefined) {
    await renderMDEmail(lastMsgHtml)
  }
  return true
}

async function sendPreviewStateToCompose(tabId, value) {
  if (tabId) {
    return await messenger.tabs.sendMessage(tabId, {
      action: "md-preview-toggle",
      value: value,
    })
  }
}

async function disableForPlainText(winId) {
  const tabId = await getTabIdFromWinId(winId)
  const hidden = true
  await messenger.ex_customui.setLocalOptions({ hidden: hidden })
  await sendPreviewStateToCompose(tabId, hidden)
  return "inactive"
}

async function togglePreview(winId) {
  const context = await messenger.ex_customui.getContext()
  const tabId = await getTabIdFromWinId(winId)
  const changedHidden = !context.hidden
  await messenger.ex_customui.setLocalOptions({ hidden: changedHidden })
  await sendPreviewStateToCompose(tabId, changedHidden)
  if (changedHidden) {
    return "inactive"
  }
  return "rendered"
}

async function toggleClassicPreview() {
  const context = await messenger.ex_customui.getContext()
  const changedHidden = !context.hidden
  await messenger.ex_customui.setLocalOptions({ hidden: changedHidden })
  if (changedHidden) {
    return "inactive"
  }
  return "rendered"
}

async function setClassicMode() {
  await messenger.ex_customui.setLocalOptions({ mode: "classic", hidden: true })
  await messenger.runtime.sendMessage({ action: "set-composeaction-bw" })
}

async function setModernMode() {
  const savedState = await OptionsStore.get([
    "preview-ratio",
    "preview-width",
    "preview-width-mode",
    "enable-markdown-mode",
  ])
  const ratio = toRatio(savedState["preview-ratio"])
  const width = toWidthPx(savedState["preview-width"])
  const widthMode = toWidthMode(savedState["preview-width-mode"])
  const hidden = !savedState["enable-markdown-mode"]
  await messenger.ex_customui.setLocalOptions({
    mode: "modern",
    width_ratio: ratio,
    width: width,
    width_mode: widthMode,
    hidden: hidden,
  })
  if (!hidden) {
    await messenger.runtime.sendMessage({ action: "set-composeaction-purple" })
  } else {
    await messenger.runtime.sendMessage({ action: "set-composeaction-bw" })
  }
}

function getMdhrRaw(msg_doc) {
  // Strip any raw dumps already nested in this document's quoted/forwarded
  // history before capturing the content, otherwise this new dump would
  // recursively encode every prior one (#82).
  stripOldMdhrRaw(msg_doc)
  const content = `${msg_doc.body.innerHTML}`
  const rawHolder = msg_doc.createElement("div")
  rawHolder.classList.add("mdhr-raw")
  rawHolder.setAttribute("style", MDHR_RAW_CSS)
  rawHolder.setAttribute("aria-hidden", "true")
  // Empty on purpose: only the title attribute carries data, and any text
  // would show up in the plain-text part.
  const encoded = strToBase64(content)
  rawHolder.title = `${MDHR_RAW_PREFIX}${encoded}`
  return rawHolder
}

// The message is built in a hidden copy of the preview document: building it
// strips the Thunderbird and Markdown styles, which turned the displayed
// preview white at send time, and for good when the send was aborted (#165).
//
// It is rendered from the editor content at send time, not from the last
// render of the preview: that one could be stale (edits of the last 500 ms,
// or made while the preview was hidden) or missing, and the message was then
// sent outdated or empty (#167). The same content gives the Markdown source
// stored in the message.
async function getMsgContent() {
  const tabId = await getTabId()
  const msg_html = await messenger.tabs.sendMessage(tabId, {
    action: "get-raw-html",
  })
  const sendFrame = document.createElement("iframe")
  sendFrame.id = "send_frame"
  sendFrame.setAttribute("sandbox", "allow-same-origin")
  document.body.append(sendFrame)
  try {
    await loadIFrame(sendFrame)
    const wrapper = sendFrame.contentDocument.querySelector("body > div.markdown-here-wrapper")
    const doc = await renderMarkdownDoc(msg_html)
    wrapper.replaceChildren(...doc.body.childNodes)
    return await buildMsgContent(sendFrame.contentDocument, parseHTMLFromString(msg_html))
  } finally {
    sendFrame.remove()
  }
}

async function buildMsgContent(html_msg, msg_doc) {
  removeMDPreviewStyles(html_msg)
  deShadowRoot(html_msg)
  // Remove raw dumps carried over from quoted/forwarded history so they
  // don't keep piling up in the sent message on every reply (#82) — only
  // the fresh one added below is kept.
  stripOldMdhrRaw(html_msg)

  // Inject the message source into the HTML message about to send
  html_msg.body.insertAdjacentElement("beforeend", getMdhrRaw(msg_doc))
  const serializer = new XMLSerializer()
  return serializer.serializeToString(html_msg)
}

let lastPersistedRatio = null
let lastPersistedWidth = null
const onContextChange = async function (context) {
  const hasRatio = typeof context.width_ratio === "number"
  const hasWidth = typeof context.width === "number"
  if (!hasRatio && !hasWidth) {
    return
  }
  const mdhr_mode = (await OptionsStore.get("mdhr-mode"))["mdhr-mode"]
  if (mdhr_mode !== "modern") {
    return
  }
  // Only the preview pane's width ratio is a persisted global default here.
  // Visibility ("hidden") is per-window session state, tracked via
  // ex_customui's local options (see togglePreview/disableForPlainText) and
  // must NOT be written back to "enable-markdown-mode" (the "Start composer
  // in markdown mode" default): doing so used to make toggling the preview
  // in any single compose window silently overwrite that global setting.
  // Le ratio et la largeur px sont persistés indépendamment : chaque mode
  // conserve sa propre valeur, on retrouve donc la dernière largeur fixe même
  // après un passage par le mode ratio (et inversement).
  if (hasRatio) {
    const ratio = toRatio(context.width_ratio)
    if (lastPersistedRatio === null || Math.abs(ratio - lastPersistedRatio) >= 0.001) {
      lastPersistedRatio = ratio
      try {
        await OptionsStore.set({ "preview-ratio": ratio })
      } catch (e) {
        console.log(e)
      }
    }
  }
  if (hasWidth) {
    const width = toWidthPx(context.width)
    if (width !== lastPersistedWidth) {
      lastPersistedWidth = width
      try {
        await OptionsStore.set({ "preview-width": width })
      } catch (e) {
        console.log(e)
      }
    }
  }
}

messenger.ex_customui.onEvent.addListener(async (type, details) => {
  switch (type) {
    case "context":
      await onContextChange(details)
      return
  }
})

async function getTabIdFromWinId(winId) {
  const win = await messenger.windows.get(winId, {
    populate: true,
    windowTypes: ["messageCompose"],
  })
  return win.tabs[0]?.id
}

async function getTabId() {
  const context = await messenger.ex_customui.getContext()
  return await getTabIdFromWinId(context.windowId)
}

async function previewFrameLoaded(e) {
  // await addMDPreviewStyles()
  p_iframe.contentWindow.onclick = function (e) {
    e.preventDefault()
  }
  const context = await messenger.ex_customui.getContext()
  const mdhr_mode = (await OptionsStore.get("mdhr-mode"))["mdhr-mode"]
  if (mdhr_mode === "modern") {
    await setModernMode()
  } else {
    await setClassicMode()
  }
  const tabId = await getTabIdFromWinId(context.windowId)
  if (tabId) {
    const hidden = !(await OptionsStore.get("enable-markdown-mode"))["enable-markdown-mode"]
    await sendPreviewStateToCompose(tabId, hidden)
  }
}

async function scrollTo(payload) {
  const target = p_iframe.contentDocument.scrollingElement
  const targetAvbSpace = target.scrollHeight - target.clientHeight
  const scrollTop = payload.percentage * targetAvbSpace

  return target.scrollTo({ top: scrollTop, behavior: "smooth" })
}

function addDoctype(html_string) {
  // Eliminate quirks mode warnings
  return `<!doctype html>\n${html_string}\n`
}

function parseHTMLFromString(string) {
  const parser = new DOMParser()
  const doc = parser.parseFromString(string, "text/html")
  return doc
}

let contentDiv
const p_iframe = document.getElementById("preview_frame")

async function loadIFrame(iframe) {
  const main_css = await getMainCSS()
  const syntax_css = await getSyntaxCSS()
  await new Promise((resolve) => {
    iframe.addEventListener("load", resolve, { once: true })
    iframe.src = "/compose_preview/preview_iframe.html"
  })
  const doc = iframe.contentDocument
  // This document is serialized as the sent message (getMsgContent), so
  // replace the CSS placeholders and drop every other comment (license
  // header) instead of shipping them in the email.
  const placeholders = {
    "@SYNTAX_CSS@": ["MDHR_syntax_css", syntax_css],
    "@MAIN_CSS@": ["MDHR_main_css", main_css],
  }
  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT)
  const comments = []
  while (walker.nextNode()) {
    comments.push(walker.currentNode)
  }
  for (const comment of comments) {
    const placeholder = placeholders[comment.data.trim()]
    if (placeholder) {
      const style = doc.createElement("style")
      style.id = placeholder[0]
      style.textContent = placeholder[1]
      comment.replaceWith(style)
    } else {
      comment.remove()
    }
  }
}

// Renders wait for the preview document: a render request can arrive
// before it is loaded (#167).
const previewReady = loadIFrame(p_iframe).then(() => {
  contentDiv = p_iframe.contentDocument.body.querySelector("body > div.markdown-here-wrapper")
})
await resetMarked()

// The window hosting this preview never changes.
const previewContext = await messenger.ex_customui.getContext()

// Actions sent by the compose script of the window to render.
const FROM_COMPOSE_TAB = new Set(["cp.render-preview", "cp.scroll-to"])

// Messages reach the preview of every open window, and the sender gets the
// first answer. A preview must stay silent, not answer false, when the
// message is for another window: a stray false made the preview look hidden
// or the rendered message empty at send time (#164).
function isForThisPreview(request, sender) {
  if (previewContext.windowType !== "messageCompose") {
    return false
  }
  if (request.action === "cp.renderer-reset") {
    return true
  }
  const windowId = FROM_COMPOSE_TAB.has(request.action) ? sender.tab?.windowId : request.windowId
  return windowId === previewContext.windowId
}

messenger.runtime.onMessage.addListener(function (request, sender) {
  if (!request.action?.startsWith("cp.") || !isForThisPreview(request, sender)) {
    return false
  }
  switch (request.action) {
    case "cp.render-preview":
      return renderMDEmail(request.doc_html)
    case "cp.renderer-reset":
      return resetRenderer()
    case "cp.toggle-preview":
      return togglePreview(request.windowId)
    case "cp.disableForPlainText":
      return disableForPlainText(request.windowId)
    case "cp.get-content":
      return getMsgContent()
    case "cp.get-hidden":
      return messenger.ex_customui.getContext().then((ctx) => ctx.hidden)
    case "cp.scroll-to":
      return scrollTo(request.payload)
    case "cp.toggle-classic-preview":
      return toggleClassicPreview()
    case "cp.set-classic-mode":
      return setClassicMode()
    case "cp.set-modern-mode":
      return setModernMode()
    default:
      console.log(`Compose Preview: invalid action: ${request.action}`)
      return false
  }
})

// Only once the listener above is registered: previewFrameLoaded() tells the
// compose script whether the preview is shown, and the compose script then
// sends the message to render. Sent earlier, that render was lost, and the
// preview stayed empty until the next edit (#167).
previewReady
  .then(() => previewFrameLoaded())
  .then(() => {
    cssInliner = new CSSInliner()
  })
  .catch((e) => console.error("Markdown Here Revival: could not load the preview:", e))
