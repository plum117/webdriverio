// WebDriver BiDi (ChromeDriver): `browsingContext.locateNodes` in a tab that a
// `target="_blank"` link just opened can return a sharedId with the frame part
// `UNKNOWN` (`f.UNKNOWN.d.<document>.e.<node>`). WebDriver Classic cannot use that
// id: `GET /element/<id>/text` fails with "no such element: element not found".
// A new `locateNodes` a moment later gives `f.<context>.d.<same document>.e.<node>`.
//
// Needs Node.js 22 or newer (global WebSocket). No other dependency.
//   npx @puppeteer/browsers install chrome@stable chromedriver@stable
//   CHROME=<path to chrome> CHROMEDRIVER=<path to chromedriver> node repro.mjs [runs]
// Optional: MAPPER=<path to a chromium-bidi mapperTab.js> starts ChromeDriver with
// --bidi-mapper-path, to test a patched BiDi Mapper.
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'

const { CHROME, CHROMEDRIVER, MAPPER } = process.env
const RUNS = Number(process.argv[2] ?? 50)
const POLL_MS = Number(process.env.POLL_MS ?? 0)
const CSS_DELAY = Number(process.env.CSS_DELAY ?? 0)
if (!CHROMEDRIVER) {
    console.error('Set CHROMEDRIVER (and CHROME if you do not use the default Chrome)')
    process.exit(1)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// --- test pages
const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html')
    res.setHeader('cache-control', 'no-store')
    if (req.url === '/start') {
        return res.end('<!doctype html><title>start</title><a id="open" href="/two" target="_blank">open new tab</a>')
    }
    if (req.url === '/two') {
        // CSS_DELAY: a stylesheet that comes late, and a script after `.page`. The
        // script waits for the stylesheet, so DOMContentLoaded is late, but `.page`
        // is already in the DOM.
        return res.end(CSS_DELAY
            ? '<!doctype html><title>two</title><link rel="stylesheet" href="/slow.css"><div class="page">Second page!</div><script>window.ran = true</script>'
            : '<!doctype html><title>two</title><div class="page">Second page!</div>')
    }
    if (req.url === '/slow.css') {
        res.setHeader('content-type', 'text/css')
        return setTimeout(() => res.end('.page { color: green }'), CSS_DELAY)
    }
    res.statusCode = 404
    res.end()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

// --- chromedriver
const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address()
        probe.close(() => resolve(free))
    })
})
const driverArgs = [`--port=${port}`, ...(MAPPER ? [`--bidi-mapper-path=${MAPPER}`] : []), ...(process.env.CD_LOG ? ['--verbose', `--log-path=${process.env.CD_LOG}`] : [])]
const driver = spawn(CHROMEDRIVER, driverArgs, { stdio: 'ignore' })
const rest = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    })
    return (await r.json()).value
}
for (let i = 0; i < 100; i++) {
    try {
        if ((await rest('GET', '/status')).ready) { break }
    } catch { /* not started yet */ }
    await sleep(100)
}
const session = await rest('POST', '/session', {
    capabilities: {
        alwaysMatch: {
            browserName: 'chrome',
            webSocketUrl: true,
            'goog:chromeOptions': { args: ['--headless=new'], ...(CHROME ? { binary: CHROME } : {}) }
        }
    }
})
const sid = session.sessionId
const ws = new WebSocket(session.capabilities.webSocketUrl)
await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
})
let nextId = 1
const pending = new Map()
const created = []
ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    if (pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
    } else if (msg.method === 'browsingContext.contextCreated' && !msg.params.parent) {
        created.push(msg.params.context)
    }
}
const send = (method, params) => new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
})
await send('session.subscribe', { events: ['browsingContext.contextCreated'] })
// WITH_CLIENT_SETUP=1: the extra work a client such as WebdriverIO adds, a global
// preload script and more event subscriptions
if (process.env.WITH_CLIENT_SETUP) {
    await send('script.addPreloadScript', { functionDeclaration: '() => { window.__client = true }' })
    await send('session.subscribe', { events: ['browsingContext.contextDestroyed', 'browsingContext.navigationStarted', 'browsingContext.navigationCommitted', 'browsingContext.userPromptOpened', 'log.entryAdded'] })
}
const { result: { contexts: [{ context: first }] } } = await send('browsingContext.getTree', {})

console.log(`Chrome ${session.capabilities.browserVersion}, ChromeDriver ${session.capabilities.chrome.chromedriverVersion.split(' ')[0]}, ${process.platform} ${process.arch}, headless, ${RUNS} runs, CSS_DELAY=${CSS_DELAY}, CLICK=${process.env.CLICK || 'classic'}${MAPPER ? `, BiDi Mapper from ${MAPPER}` : ''}\n`)

const counts = { runs: 0, unknown: 0, classicFailed: 0, classicFailedWithKnownFrame: 0 }
const examples = []
for (let i = 0; i < RUNS; i++) {
    await send('browsingContext.navigate', { context: first, url: `${origin}/start`, wait: 'complete' })
    created.length = 0
    // WebDriver Classic click on the link, as a WebdriverIO `click()` does
    const [link] = (await send('browsingContext.locateNodes', { context: first, locator: { type: 'css', value: '#open' } })).result.nodes
    if (process.env.CLICK === 'bidi') {
        // the same click with BiDi only
        await send('input.performActions', { context: first, actions: [{ type: 'pointer', id: 'mouse', actions: [
            { type: 'pointerMove', x: 0, y: 0, origin: { type: 'element', element: { sharedId: link.sharedId } } },
            { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] })
    } else {
        await rest('POST', `/session/${sid}/element/${link.sharedId}/click`, {})
    }
    // the new tab: wait for its context, then find `.page` as soon as it is there
    let tab
    for (let t = 0; t < 400 && !tab; t++) {
        tab = created[0]
        if (!tab) { await sleep(5) }
    }
    if (!tab) { throw new Error('the link opened no tab') }
    // WebDriver Classic: make the new tab the current window, for step 6
    await rest('POST', `/session/${sid}/window`, { handle: tab })
    let node
    for (let t = 0; t < 400 && !node; t++) {
        const m = await send('browsingContext.locateNodes', { context: tab, locator: { type: 'css', value: '.page' } })
        node = m.type === 'success' ? m.result.nodes[0] : undefined
        if (!node && POLL_MS) { await sleep(POLL_MS) }
    }
    if (!node) { throw new Error('no .page in the new tab') }
    const text = await rest('GET', `/session/${sid}/element/${node.sharedId}/text`)
    const unknown = node.sharedId.startsWith('f.UNKNOWN.')
    const failed = typeof text !== 'string'
    counts.runs++
    counts.unknown += unknown ? 1 : 0
    counts.classicFailed += failed ? 1 : 0
    counts.classicFailedWithKnownFrame += failed && !unknown ? 1 : 0
    if ((unknown || failed) && examples.length < 3) {
        const again = (await send('browsingContext.locateNodes', { context: tab, locator: { type: 'css', value: '.page' } })).result.nodes[0]
        const textAgain = await rest('GET', `/session/${sid}/element/${again.sharedId}/text`)
        examples.push({
            context: tab,
            sharedId: node.sharedId,
            classicText: failed ? `${text.error}: ${text.message.split('\n')[0]}` : text,
            sharedIdLater: again.sharedId,
            classicTextLater: typeof textAgain === 'string' ? textAgain : `${textAgain.error}: ${textAgain.message.split('\n')[0]}`
        })
    }
    await send('browsingContext.close', { context: tab })
    await rest('POST', `/session/${sid}/window`, { handle: first })
}
console.log(JSON.stringify(counts))
for (const e of examples) { console.log(JSON.stringify(e)) }

ws.close()
await rest('DELETE', `/session/${sid}`)
driver.kill()
server.close()
