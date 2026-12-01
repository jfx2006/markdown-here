/*
 * Copyright JFX 2021-2023
 * Copyright Adam Pritchard 2013-2016
 * MIT License
 */

"use strict"
// global autoEmoji

let previewHidden = null

function requestHandler(request, sender, sendResponse) {
  if (request.action === "request-preview") {
    return sendHTMLToPreview()
  } else if (request.action === "md-preview-toggle") {
    previewHidden = request.value
    if (!previewHidden) {
      // Edits are not sent to the hidden preview: render the current message.
      renderPreviewInBackground()
      const scrolled = window.document.scrollingElement
      composeScroll(scrolled).then(() => {})
      loadEmojiCompleter().then(() => {})
    } else {
      if (emojiDestroy) {
        emojiDestroy()
        emojiDestroy = null
      }
    }
  } else if (request.action === "check-forgot-render") {
    return Promise.resolve(looksLikeMarkdown(window.document))
  } else if (request.action === "get-raw-html") {
    return Promise.resolve(window.document.documentElement.outerHTML)
  } else if (request.action === "disable-mutation-listener") {
    MsgMutationObserver.disconnect()
    // Thunderbird is about to write the rendered message into the editor: a
    // render still pending would send it to the preview as Markdown.
    debouncedRenderPreview.cancel()
  } else if (request.action === "enable-mutation-listener") {
    // The body was replaced (aborted send, #162): watch the new one.
    return watchEditor(true)
  }
  return Promise.resolve("okay")
}
messenger.runtime.onMessage.addListener(requestHandler)

messenger.runtime.sendMessage({ action: "compose-data" }).then((response) => {
  if (response.reply_position === "bottom") {
    let mailBody = window.document.body
    let firstChild = mailBody.firstElementChild
    if (firstChild.nodeName === "DIV" && firstChild.classList.contains("moz-cite-prefix")) {
      let insertElem
      if (response.use_paragraph) {
        insertElem = window.document.createElement("p")
        insertElem.appendChild(window.document.createElement("br"))
      } else {
        insertElem = window.document.createElement("br")
      }
      mailBody.insertAdjacentElement("afterbegin", insertElem)
    }
  }
  renderPreviewInBackground()
})

async function looksLikeMarkdown(msgDocument) {
  let mdMaybe = msgDocument.body.innerText
  // Ensure that we're not checking on enormous amounts of text.
  if (mdMaybe.length > 10000) {
    mdMaybe = mdMaybe.slice(0, 10000)
  }
  // At least two bullet points
  const bulletList = mdMaybe.match(/^[*+-] /gm)
  if (bulletList && bulletList.length > 1) {
    return true
  }

  // Backticks == code. Does anyone use backticks for anything else?
  const backticks = mdMaybe.match(/`/)
  if (backticks) {
    return true
  }

  // Math
  const math = mdMaybe.match(/\$([^ \t\n$]([^$]*[^ \t\n$])?)\$/)
  if (math) {
    return true
  }

  // We're going to look for strong emphasis (e.g., double asterisk), but not
  // light emphasis (e.g., single asterisk). Rationale: people use surrounding
  // single asterisks pretty often in ordinary, non-MD text, and we don't want
  // to be annoying.
  // TODO: If we ever get really fancy with MD detection, the presence of light
  // emphasis should still contribute towards the determination.
  const emphasis = mdMaybe.match(/__([\s\S]+?)__(?!_)|\*\*([\s\S]+?)\*\*(?!\*)/)
  if (emphasis) {
    return true
  }

  // Headers. (But not hash-mark-H1, since that seems more likely to false-positive, and
  // less likely to be used. And underlines of at least length 5.)
  const header = mdMaybe.match(/(^\s{0,3}#{2,6}[^#])|(^\s*[-=]{5,}\s*$)/m)
  if (header) {
    return true
  }

  // Links
  // I'm worried about incorrectly catching square brackets in rendered code
  // blocks, so we're only going to look for '](' and '][' (which still aren't
  // immune to the problem, but a little better). This means we won't match
  // reference links (where the text in the square brackes is used elsewhere for
  // for the link).
  const link = mdMaybe.match(/\]\(|\]\[/)
  if (link) {
    return true
  }

  return false
}

async function sendHTMLToPreview() {
  await messenger.runtime.sendMessage({
    action: "cp.render-preview",
    doc_html: window.document.documentElement.outerHTML,
  })
}
// For the renders nobody waits for: log a failure instead of leaving an
// unhandled rejection.
function renderPreviewInBackground() {
  sendHTMLToPreview().catch((e) => {
    console.error("Markdown Here Revival: could not render the preview:", e)
  })
}
const debouncedRenderPreview = debounce(renderPreviewInBackground, 500)

let currentlyScrolling = null

function calculateScrollPercentage(elem) {
  const scrolledAvbSpace = elem.scrollHeight - elem.clientHeight
  const scrolledAmount = elem.scrollTop * (1 + elem.clientHeight / scrolledAvbSpace)
  return scrolledAmount / elem.scrollHeight
}

function debounce(cb, wait = 500) {
  let debounceTimer
  let debounceWhen = 0
  const debounced = function () {
    const context = this
    const args = arguments
    if (Date.now() - debounceWhen > wait) {
      cb.apply(context, args)
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => cb.apply(context, args), wait)
    debounceWhen = Date.now()
  }
  debounced.cancel = () => clearTimeout(debounceTimer)
  return debounced
}

const clearCurrentlyScrolling = debounce(() => {
  currentlyScrolling = null
}, 1000)

async function composeScroll(scrolled) {
  const percentage = calculateScrollPercentage(scrolled)
  if (currentlyScrolling && currentlyScrolling !== scrolled) {
    return
  }
  currentlyScrolling = scrolled
  await messenger.runtime.sendMessage({
    action: "cp.scroll-to",
    payload: { percentage: percentage },
  })
  clearCurrentlyScrolling()
}

window.addEventListener(
  "scroll",
  async function (e) {
    if (previewHidden) {
      return
    }
    const scrolled = e.target.scrollingElement
    await composeScroll(scrolled)
  },
  { capture: true, passive: true },
)

let MsgMutationObserver
async function editorMutationCb(mutationList, observer) {
  if (previewHidden) {
    return
  }
  // Attributes are watched for resized images (#72); other attribute changes
  // (editor bookkeeping, emoji dropdown) do not change the message.
  const changesMessage = mutationList.some(
    (mutation) => mutation.type !== "attributes" || mutation.target.nodeName === "IMG",
  )
  if (!changesMessage) {
    return
  }
  return debouncedRenderPreview()
}

let emojiDestroy = null
async function loadEmojiCompleter() {
  if (!previewHidden) {
    const emojiCompleterEnabled = await messenger.runtime.sendMessage({
      action: "get-option",
      key: "emoji-autocomplete-enabled",
    })
    if (emojiCompleterEnabled === "true" || emojiCompleterEnabled === true) {
      if (!emojiDestroy) {
        emojiDestroy = autoEmoji.init()
      }
    }
  }
}

// Thunderbird's setComposeDetails() replaces the <body> element itself, so
// the observer and the emoji completer must be attached again afterwards.
async function watchEditor(refreshPreview = false) {
  const mutation_config = {
    attributes: true,
    childList: true,
    subtree: true,
    characterData: true,
  }
  MsgMutationObserver?.disconnect()
  MsgMutationObserver = new MutationObserver(editorMutationCb)
  MsgMutationObserver.observe(window.document.body, mutation_config)
  if (emojiDestroy) {
    emojiDestroy()
    emojiDestroy = null
  }
  // A restored body holds a copy of the emoji dropdown that was in the
  // editor when the message was sent.
  for (const elem of window.document.querySelectorAll("ul.textcomplete-dropdown")) {
    elem.remove()
  }
  await loadEmojiCompleter()
  if (refreshPreview && !previewHidden) {
    await sendHTMLToPreview()
  }
  return "okay"
}

watchEditor().then(() => {})
