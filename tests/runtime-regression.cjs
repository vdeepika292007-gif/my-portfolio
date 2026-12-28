// Run with Node 22+ and an installed Chromium browser. No npm packages required.
// BROWSER_PATH can override the default Windows Edge executable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'deepika-runtime-test-'));
const browserPath = process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' };
const fixture = `<!doctype html><link rel="stylesheet" href="./assets/portfolio-interactive.css"><style>.gridWrapper {display:grid;grid-template-columns:repeat(12,minmax(0,1fr))}</style><div id="vue-app"></div>
<script src="./assets/portfolio-interactive.js"></script>
<script>
window.mountFixture = () => {
  document.querySelector('#vue-app').innerHTML = '<nav class="navbarBlock"><div class="navbarBlock__right"></div></nav><div class="introBlock"><div class="introBlock__bottom"></div></div> ' + Array.from({length:6}, (_, i) => '<section class="projectBlock"><div class="projectBlock">' + (i === 0 ? '<div class="gridWrapper projectBlock__title"></div>' : '') + '<div class="projectBlock__informations"></div></div></section>').join('');
};
// Match a cold hosted load: Vue mounts after the enhancer's DOMContentLoaded.
setTimeout(mountFixture, 120);
</script>`;

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/my-portfolio/__fixture.html') {
    res.setHeader('Content-Type', mime['.html']); res.end(fixture); return;
  }
  if (!pathname.startsWith('/my-portfolio/')) { res.writeHead(404).end(); return; }
  const relative = decodeURIComponent(pathname.slice('/my-portfolio/'.length)) || 'index.html';
  const filename = path.resolve(root, relative);
  if (!filename.startsWith(root + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', mime[path.extname(filename)] || 'application/octet-stream');
  const send = () => fs.createReadStream(filename).pipe(res);
  if (relative === 'assets/models/global/flower/flower_v2.glb' && process.env.TEST_ASSET_DELAY) setTimeout(send, Number(process.env.TEST_ASSET_DELAY));
  else send();
});

let browser, ws, nextId = 0;
const pending = new Map(), errors = [], failedRequests = [];
function command(method, params = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 45000);
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function until(expression, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await evaluate(expression)) return; await delay(300); }
  throw new Error('Condition did not become true: ' + expression);
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/my-portfolio/`;
  browser = spawn(browserPath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--enable-unsafe-swiftshader', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const endpointFile = path.join(profile, 'DevToolsActivePort');
  for (let n = 0; n < 100 && !fs.existsSync(endpointFile); n++) await delay(100);
  const port = fs.readFileSync(endpointFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const task = pending.get(msg.id); pending.delete(msg.id); clearTimeout(task.timer);
      msg.error ? task.reject(new Error(JSON.stringify(msg.error))) : task.resolve(msg.result);
    }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) failedRequests.push({ url: msg.params.response.url, status: msg.params.response.status });
  });
  await command('Runtime.enable'); await command('Page.enable'); await command('Network.enable');
  const guard = await command('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__observerLoops = [];
    const NativeObserver = window.MutationObserver;
    window.MutationObserver = class extends NativeObserver {
      constructor(callback) {
        const created = new Error().stack; let count = 0;
        super((records, observer) => {
          // Stop runaway microtasks so the failing regression can report instead of freezing CI.
          if (++count > 100) { observer.disconnect(); window.__observerLoops.push(created); return; }
          callback(records, observer);
        });
      }
    };
  ` });
  await command('Page.navigate', { url: base + '__fixture.html' });
  await until('document.querySelectorAll(".deepika-project-card").length === 7');
  await delay(400);
  assert.deepEqual(await evaluate('window.__observerLoops'), [], 'An observer repeatedly triggered itself during delayed mounting');
  assert.equal(await evaluate('document.querySelectorAll(".deepika-internship-card").length'), 1);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".projectBlock__title")).display'), 'block', 'The template grid must not squeeze the carousel');
  assert.equal(await evaluate('document.querySelector(".project-carousel__track").scrollWidth > document.querySelector(".project-carousel__track").clientWidth'), true, 'Projects must overflow horizontally');
  await evaluate('document.querySelector(".project-carousel [data-direction=" + JSON.stringify("1") + "]").click()');
  await until('document.querySelector(".project-carousel__track").scrollLeft > 100');
  await evaluate('document.querySelector(".project-carousel__track").scrollTo({left:0,behavior:"instant"})');
  await evaluate('window.firstCard = document.querySelector(".deepika-project-card"); document.querySelector("#projectSearchInput").value = "MindVault"; document.querySelector("#projectSearchInput").dispatchEvent(new Event("input")); document.body.append(document.createElement("aside")); document.querySelector("#vue-app").append(document.createElement("span"));');
  await delay(300);
  assert.equal(await evaluate('window.firstCard === document.querySelector(".deepika-project-card")'), true, 'Unrelated changes must preserve cards and handlers');
  assert.equal(await evaluate('document.querySelector("#projectSearchInput").value'), 'MindVault');
  const visibleTitles = () => evaluate('[...document.querySelectorAll(".deepika-project-card:not([hidden]) .deepika-card-title")].map(el => el.textContent)');
  assert.deepEqual(await visibleTitles(), ['MindVault']);
  await evaluate('document.querySelector("#clearSearchBtn").click(); document.querySelector(\`[data-filter="Full-Stack Web"]\`).click()');
  assert.deepEqual(await visibleTitles(), ['FreshLoop', 'MediTwin', 'Campus Placement Management System']);
  assert.equal(await evaluate('document.querySelector("#project-card-0 .deepika-btn-demo").href'), 'https://freshloop-app.vercel.app/');
  await evaluate('document.querySelector("#filterOnlyDemosBtn").click()');
  assert.deepEqual(await visibleTitles(), ['Heart Disease Prediction', 'Code Debug Game']);
  await evaluate('mountFixture()');
  await until('document.querySelectorAll(".deepika-project-card").length === 7 && !!document.querySelector(".navbar-clean-actions")');
  await delay(300);
  assert.deepEqual(await evaluate('window.__observerLoops'), [], 'Route remounting must not restart the loop');
  await command('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true});
  assert.equal(await evaluate('document.querySelector(".project-carousel__track").scrollWidth > document.querySelector(".project-carousel__track").clientWidth'), true, 'Mobile projects must remain horizontal');
  console.log('PASS: delayed mounting, stable cards, search, navigation controls and route remounting');
  if (process.argv.includes('--fixture-only')) return;

  // Real app, real WebGL, project subdirectory, and an empty browser cache.
  // Run the real app without the fixture's observer circuit breaker.
  await command('Page.removeScriptToEvaluateOnNewDocument', { identifier: guard.identifier });
  await command('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__observerLoops = [];' });
  const remote = process.argv.find(arg => arg.startsWith('--url='))?.slice(6);
  await command('Network.setCacheDisabled', { cacheDisabled: true });
  await command('Emulation.setCPUThrottlingRate', { rate: Number(process.env.TEST_CPU_RATE || 1) });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  errors.length = 0; failedRequests.length = 0;
  await command('Page.navigate', { url: remote || base });
  await until(`document.querySelectorAll('.deepika-project-card').length === 7 && (() => {
    const loader = document.querySelector('.loaderBlock');
    if (!loader) return true;
    const style = getComputedStyle(loader);
    return style.display === 'none' || style.opacity === '0' || style.pointerEvents === 'none';
  })()`, 90000);
  await delay(1500);
  const state = await evaluate(`({ title: document.title, loops: window.__observerLoops, cards: document.querySelectorAll('.deepika-project-card').length, status: window.__DEEPIKA_3D_STATUS?.state, canonical: document.querySelector('link[rel=canonical]')?.href, image: document.querySelector('meta[property="og:image"]')?.content })`);
  assert.match(state.title, /Deepika/); assert.deepEqual(state.loops, []); assert.equal(state.cards, 7);
  assert.equal(await evaluate('document.querySelectorAll(".deepika-internship-card").length'), 1);
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".deepika-project-card .deepika-card-title")].map(el => el.textContent)'), ['FreshLoop', 'MediTwin', 'MindVault', 'Multi Vault', 'Campus Placement Management System', 'Heart Disease Prediction', 'Code Debug Game']);
  assert.ok(!state.canonical.includes('github.com/')); assert.ok(!state.image.includes('github.com/'));
  await evaluate('window.__heartbeat = 0; window.__heartbeatTimer = setInterval(() => window.__heartbeat++, 50)');
  await delay(700);
  assert.ok(await evaluate('window.__heartbeat') >= 3, 'The event loop must remain responsive');
  await evaluate('clearInterval(window.__heartbeatTimer); window.__certShown = false; document.querySelector("#certModal").addEventListener("shown.bs.modal", () => window.__certShown = true, {once:true}); document.querySelector("#navBtnCert").click()');
  await until('window.__certShown');
  await evaluate('bootstrap.Modal.getInstance(document.querySelector("#certModal")).hide()');
  await until('getComputedStyle(document.querySelector("#certModal")).display === "none"');
  await evaluate('location.hash = "#/about"');
  await until('document.title === "About - Deepika V" && !document.querySelector(".pageTransitionOverlay") && document.querySelectorAll(".deepika-project-card").length === 0 && !!document.querySelector(".navbar-clean-actions")');
  await evaluate('location.hash = "#/"');
  await until('document.querySelectorAll(".deepika-project-card").length === 7 && document.title.includes("Portfolio") && !document.querySelector(".pageTransitionOverlay")');
  console.log('APP_STATE', JSON.stringify(state));
  console.log('RUNTIME_ERRORS', JSON.stringify(errors));
  console.log('FAILED_REQUESTS', JSON.stringify(failedRequests));
  assert.deepEqual(errors, [], 'The real page must not throw uncaught exceptions');
  if (process.env.TEST_AUDIT_DIR) {
    fs.mkdirSync(process.env.TEST_AUDIT_DIR, {recursive:true});
    for (const width of (process.env.TEST_AUDIT_WIDTHS || '1520,1280,768,390').split(',').map(Number)) {
      await command('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:width<600});
      await delay(600);
      for (const [name, selector] of Object.entries({room:'.headerBlock',intro:'.deepika-intro-card',projects:'.deepika-section-header',carousel:'.project-carousel',internship:'.deepika-internship-card',footer:'.footerBlock'})) {
        const found = await evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)}); if(!el)return false; el.scrollIntoView({block:'start',behavior:'instant'});return true})()`);
        if (!found) continue;
        await delay(500);
        const result = await command('Page.captureScreenshot', {format:'png'});
        fs.writeFileSync(path.join(process.env.TEST_AUDIT_DIR, `${width}-${name}.png`), Buffer.from(result.data,'base64'));
      }
      await evaluate('window.scrollTo({top:document.documentElement.scrollHeight,behavior:"instant"})');
      await delay(500);
      const bottom = await command('Page.captureScreenshot', {format:'png'});
      fs.writeFileSync(path.join(process.env.TEST_AUDIT_DIR, `${width}-bottom.png`), Buffer.from(bottom.data,'base64'));
      const layout = await evaluate(`(() => {
        const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};
        return {viewport:innerWidth,body:document.documentElement.scrollWidth,carousel:rect(document.querySelector('.project-carousel')),title:rect(document.querySelector('.deepika-section-header')),nav:rect(document.querySelector('.navbarBlock')),brand:rect(document.querySelector('.left__title')),actions:rect(document.querySelector('.navbar-clean-actions'))};
      })()`);
      console.log('LAYOUT',width,JSON.stringify(layout));
      assert.ok(layout.body <= layout.viewport+1, 'The document must not overflow horizontally');
      assert.ok(layout.carousel.width > width*.70, 'The carousel must use the content width');
      assert.ok(layout.actions.x >= layout.brand.right, 'Navigation actions must not overlap the brand');
      assert.ok(layout.actions.right <= width, 'Navigation must fit the viewport');
    }
  }
  const screenshot = process.env.TEST_SCREENSHOT;
  if (screenshot) { const result = await command('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(screenshot, Buffer.from(result.data, 'base64')); }
  console.log('PASS: cold app load, title, responsive event loop and certificate modal');
})().catch(async error => {
  console.error(error); process.exitCode = 1;
  console.log('RUNTIME_ERRORS', JSON.stringify(errors));
  console.log('FAILED_REQUESTS', JSON.stringify(failedRequests));
  if (ws?.readyState === WebSocket.OPEN) {
    try { console.log('FAILURE_STATE', await evaluate(`({title:document.title,cards:document.querySelectorAll('.deepika-project-card').length,status:window.__DEEPIKA_3D_STATUS?.state,loops:window.__observerLoops,loader:document.querySelector('.loaderBlock')?.outerHTML.slice(0,800)})`)); } catch {}
  }
}).finally(async () => {
  for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('Browser closed')); }
  pending.clear();
  if (ws?.readyState === WebSocket.OPEN) { try { await command('Browser.close', {}, 3000); } catch {} ws.close(); }
  browser?.kill(); browser?.unref(); server.closeAllConnections(); server.close();
  // Keep profile files in the OS temp directory; never add them to the repository.
  setTimeout(() => process.exit(process.exitCode || 0), 100);
});
