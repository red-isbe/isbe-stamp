// Interface language. Spanish is the source: every text in the pages and scripts is written
// in Spanish and is also its own key in the English catalogue (i18n-en.js), so a text
// missing there simply shows in Spanish. The server's messages have their own catalogue
// (i18n-en-server.js), the only one whose {name} keys are used as patterns. The choice is
// per browser, remembered locally.

import EN from './i18n-en.js'
import EN_SERVER from './i18n-en-server.js'

const LANGUAGE_KEY = 'isbe-stamp-language'
export const LANGUAGES = { es: 'Español', en: 'English' }

function detectLanguage() {
    try {
        const stored = localStorage.getItem(LANGUAGE_KEY)
        if (stored in LANGUAGES) return stored
    } catch {
        // Storage unavailable: fall back to the browser language.
    }
    return (navigator.language ?? 'es').toLowerCase().startsWith('es') ? 'es' : 'en'
}

export const language = detectLanguage()

/** BCP 47 locale for dates and numbers. */
export const locale = language === 'es' ? 'es-ES' : 'en-GB'

export function setLanguage(value) {
    try {
        localStorage.setItem(LANGUAGE_KEY, value)
    } catch {
        // Storage unavailable: the choice lasts until reload.
    }
    location.reload()
}

function fill(text, params) {
    return params === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}

/** A text written in the code: t('Hay {n} documentos', { n }). */
export function t(text, params) {
    return fill(language === 'en' ? EN[text] ?? text : text, params)
}

// Keys with placeholders, as patterns, to translate texts built elsewhere (the server's
// messages): 'Está firmada por {from}, no por {expected}' matches the finished sentence.
let patterns = null

function compiledPatterns() {
    if (patterns !== null) return patterns
    patterns = []
    for (const [source, target] of Object.entries(EN_SERVER)) {
        if (!/\{\w+\}/.test(source)) continue
        const names = []
        const body = source
            .split(/(\{\w+\})/)
            .map((part) => {
                const name = /^\{(\w+)\}$/.exec(part)?.[1]
                if (name === undefined) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                names.push(name)
                return '(.+?)'
            })
            .join('')
        patterns.push({ regex: new RegExp(`^${body}$`, 's'), names, target, length: source.length })
    }
    // Longest first: 'Red ISBE {chainId} (sin …)' before 'Red ISBE {chainId}', which also matches it.
    patterns.sort((a, b) => b.length - a.length)
    return patterns
}

/** A finished text from elsewhere (an API message): exact entry, then a pattern, else as is. */
export function translateText(text) {
    if (language !== 'en' || typeof text !== 'string') return text
    if (text in EN_SERVER) return EN_SERVER[text]
    if (text in EN) return EN[text]
    for (const { regex, names, target } of compiledPatterns()) {
        const match = regex.exec(text)
        if (match !== null) return fill(target, Object.fromEntries(names.map((name, index) => [name, translateText(match[index + 1])])))
    }
    return text
}

const TRANSLATED_ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt']

/** Static markup of a page: its text nodes and labels, keeping the surrounding spaces. */
export function translatePage(root = document) {
    document.documentElement.lang = language
    if (language !== 'en') return
    if (root === document) document.title = translateText(document.title)
    const walker = document.createTreeWalker(root === document ? document.body : root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.nodeValue.trim()
        if (text === '') continue
        const translated = translateText(text.replace(/\s+/g, ' '))
        if (translated !== text) node.nodeValue = node.nodeValue.replace(/\S[\s\S]*\S|\S/, translated)
    }
    const scope = root === document ? document.body : root
    for (const name of TRANSLATED_ATTRIBUTES) {
        for (const node of scope.querySelectorAll(`[${name}]`)) node.setAttribute(name, translateText(node.getAttribute(name)))
    }
}
