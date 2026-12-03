// End-to-End-Test der Schwarm-KI: drei Browser, echtes Textmodell im Browser (WASM).
//   Anna (Laptop) nimmt auf. Ben (iPad) und Clara (Laptop, nimmt nicht auf)
//   schalten „Dieses Gerät rechnet mit“ ein. Die Aufgaben (Prüfen, Notizen,
//   Gesamtzusammenfassung) verteilen sich auf beide; Ergebnisse sehen alle.
//
// Aufruf: `make e2e-swarm` (lokal) oder mit PW_WS=ws://<playwright-server>:3000/
// gegen einen entfernten `playwright run-server`.
import { chromium, devices } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.BASE || 'https://localhost:8443';
const AUDIO = process.env.AUDIO || '/e2e/sample.wav';
const OUT = process.env.OUT || '/e2e/out';
const PW_WS = process.env.PW_WS;
const TIMEOUT = Number(process.env.SWARM_TIMEOUT_MS || 15 * 60_000);
// Woher Ben und Clara das Textmodell laden: hf | relay | local. Standard: beide über den
// Relay – gleichzeitig, damit der gemeinsame Puffer greift.
const SOURCE_BEN = process.env.SWARM_SOURCE_BEN || 'relay';
const SOURCE_CLARA = process.env.SWARM_SOURCE_CLARA || 'relay';
const MODEL = process.env.SWARM_MODEL || 'onnx-community/Qwen2.5-0.5B-Instruct';
const MODEL_BEN = process.env.SWARM_MODEL_BEN || MODEL;
const MODEL_CLARA = process.env.SWARM_MODEL_CLARA || MODEL;
mkdirSync(OUT, { recursive: true });
const step = (m) => console.log(`\n▶ ${m}`);
const wav = readFileSync(AUDIO);

const args = [
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  ...(BASE.startsWith('http://') ? [`--unsafely-treat-insecure-origin-as-secure=${new URL(BASE).origin}`] : []),
];
const browser = PW_WS
  ? await chromium.connect(PW_WS, { headers: { 'x-playwright-launch-options': JSON.stringify({ args }) }, timeout: 30_000 })
  : await chromium.launch({ args });

// Mikrofon = Sprachprobe in Schleife (funktioniert auch mit entferntem Browser).
const fakeMic = () => {
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext();
    await ctx.resume();
    const buf = await fetch('/__e2e/sample.wav').then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const dst = ctx.createMediaStreamDestination();
    src.connect(dst);
    src.start();
    return dst.stream;
  };
};
// Kürzere Fenster, damit der Test nicht Minuten auf geschlossene Zeitfenster wartet.
const fastTiming = () => localStorage.setItem('ohrwurm.swarm.timing', JSON.stringify({ checkWin: 10_000, sumWin: 30_000, settle: 3_000, stale: 60_000 }));

const logs = [];
async function page(name, extra = {}, swarm = null) {
  // bypassCSP: nur damit Playwright waitForFunction auswerten darf – die App selbst bleibt unverändert.
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, bypassCSP: true, permissions: ['microphone'], viewport: { width: 1360, height: 900 }, ...extra });
  await ctx.route('**/__e2e/sample.wav', (r) => r.fulfill({ body: wav, contentType: 'audio/wav' }));
  await ctx.addInitScript(fakeMic);
  await ctx.addInitScript(fastTiming);
  if (swarm) await ctx.addInitScript((s) => localStorage.getItem('ohrwurm.swarm') || localStorage.setItem('ohrwurm.swarm', JSON.stringify(s)), swarm);
  const p = await ctx.newPage();
  p.setDefaultTimeout(30_000);
  p.on('console', (m) => logs.push(`[${name}] ${m.type()}: ${m.text()}`));
  p.on('pageerror', (e) => logs.push(`[${name}] PAGEERROR: ${e.message}`));
  return p;
}
async function login(p, name) {
  await p.goto(`${BASE}/`);
  await p.fill('input[placeholder="Dein Name"]', name);
  await p.click('main button.primary');
  await p.waitForSelector('text=Neue Sitzung', { timeout: 15_000 });
}
async function dismissOnboarding(p) {
  const b = p.locator('button:has-text("Verstanden")');
  if (await b.isVisible().catch(() => false)) await b.click();
}
const swarmStatus = (p) => p.locator('.swarm').innerText().catch(() => '');

// Die Schwarm-KI ist serverseitig standardmäßig aus.
{
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const cfg = await (await ctx.request.get(`${BASE}/api/config`)).json();
  await ctx.close();
  if (!cfg.swarm) {
    console.error('Schwarm-KI ist auf dem Server aus – Relay mit OHRWURM_SWARM=on starten.');
    process.exit(2);
  }
}

let ok = false;
const t0 = Date.now();
try {
  step('Anna startet eine Sitzung, Ben (iPad) und Clara treten bei');
  const anna = await page('anna');
  await login(anna, 'Anna');
  await anna.fill('input[placeholder^="Worum"]', 'Schwarm-Test');
  await anna.click('button:has-text("Starten")');
  await anna.waitForURL(/#\/s\//);
  await dismissOnboarding(anna);
  await anna.click('button:has-text("Leute einladen")');
  const link = await anna.inputValue('.invite input[readonly]');
  await anna.fill('input[placeholder^="Nächster Tagesordnungspunkt"]', 'Haushalt');
  await anna.click('button:has-text("TOP beginnen")');

  step('Ohne Anmeldung gibt es keine Modelle (kein offener Download-Proxy)');
  const anon = await browser.newContext({ ignoreHTTPSErrors: true });
  for (const path of [`/hf/${MODEL}/resolve/main/config.json`, '/models/onnx-community/whisper-base/config.json']) {
    const res = await anon.request.get(`${BASE}${path}`);
    if (res.status() !== 401) throw new Error(`${path} ohne Anmeldung: HTTP ${res.status()}`);
  }
  await anon.close();
  console.log('  ✓ /hf/ und /models/ antworten ohne Anmeldung mit 401');

  const ben = await page('ben', { ...devices['iPad (gen 7)'], defaultBrowserType: undefined }, { source: SOURCE_BEN, model: MODEL_BEN });
  await login(ben, 'Ben');
  await ben.goto(link);
  await dismissOnboarding(ben);
  const clara = await page('clara', {}, { source: SOURCE_CLARA, model: MODEL_CLARA });
  await login(clara, 'Clara');
  await clara.goto(link);
  await dismissOnboarding(clara);
  await anna.waitForSelector('text=2 weitere Geräte dabei', { timeout: 30_000 });
  console.log('  ✓ drei Geräte verbunden');

  step(`Ben (${SOURCE_BEN}) und Clara (${SOURCE_CLARA}) rechnen mit – gleichzeitig, Modell wird im Browser geladen`);
  await Promise.all([ben, clara].map((p) => p.locator('.swarm button:has-text("Dieses Gerät rechnet mit")').click()));
  // Bereit – oder sofort scheitern, wenn das Panel einen Fehler meldet.
  const ready = async (p, name) => {
    const el = await p.waitForSelector('.swarm > div.small :text("● bereit"), .swarm > div.small .bad', { timeout: TIMEOUT });
    const txt = await el.innerText();
    if (!txt.includes('bereit')) throw new Error(`${name}: ${txt}`);
  };
  const progress = setInterval(async () => {
    const st = await Promise.all([ben, clara].map((p) => p.locator('.swarm > div.small').first().innerText().catch(() => '?')));
    console.log(`  … Ben: ${st[0].split('\n')[0]} | Clara: ${st[1].split('\n')[0]}`);
  }, 30_000);
  try {
    await Promise.all([ready(ben, 'Ben'), ready(clara, 'Clara')]);
  } finally {
    clearInterval(progress);
  }
  console.log(`  ✓ beide Modelle bereit nach ${Math.round((Date.now() - t0) / 1000)} s`);
  console.log(`  Ben:   ${(await ben.locator('.swarm > div.small').first().innerText()).split('\n')[0]}`);
  console.log(`  Clara: ${(await clara.locator('.swarm > div.small').first().innerText()).split('\n')[0]}`);
  await anna.waitForFunction(() => document.querySelectorAll('.swarm-worker').length >= 2, null, { timeout: 30_000 });
  console.log('  ✓ Anna sieht zwei rechnende Geräte');

  step('Anna spricht (ohne selbst mitzurechnen)');
  await anna.waitForSelector('text=Bereit zum Mitschreiben', { timeout: 180_000 });
  for (let round = 0; round < 2; round++) {
    await anna.click('button.mic');
    await anna.waitForTimeout(14_000);
    await anna.click('button.mic');
    await anna.waitForFunction((n) => document.querySelectorAll('.transcript .line').length > n, round, { timeout: 120_000 });
  }
  const lines = await anna.$$eval('.transcript .line .text', (els) => els.map((e) => e.textContent));
  console.log(`  ${lines.length} Beiträge: ${lines.join(' | ').slice(0, 300)}`);

  step('Schwarm prüft die Beiträge');
  await anna.waitForSelector('.transcript .line :text("✓ KI-geprüft"), .transcript .suggestion', { timeout: TIMEOUT });
  const checked = await anna.locator('.transcript :text("✓ KI-geprüft")').count();
  const suggestions = await anna.$$eval('.transcript .suggestion ins', (els) => els.map((e) => e.textContent));
  console.log(`  ✓ ${checked} geprüft ohne Befund, ${suggestions.length} Vorschläge${suggestions.length ? `: ${suggestions.join(' | ').slice(0, 300)}` : ''}`);
  if (suggestions.length) {
    await anna.locator('.transcript .suggestion button[title^="Korrektur übernehmen"] >> nth=0').click();
    await clara.waitForSelector('.transcript .meta:has-text("🪄")', { timeout: 20_000 });
    console.log('  ✓ Anna übernimmt einen Vorschlag – bei allen als KI-Korrektur sichtbar');
  }

  step('Schwarm fasst schrittweise zusammen');
  await anna.waitForSelector('.live-summary', { timeout: TIMEOUT });
  const summary = await anna.locator('.live-summary pre').first().innerText();
  console.log(`  ✓ Live-Zusammenfassung nach ${Math.round((Date.now() - t0) / 1000)} s:\n${summary.split('\n').map((l) => `      ${l}`).join('\n')}`);
  console.log(`  ${(await anna.locator('.live-summary p').first().innerText())}`);

  step('Verteilung');
  const benLog = await ben.locator('.swarm-log').innerText();
  const claraLog = await clara.locator('.swarm-log').innerText();
  console.log(`  Ben:\n${benLog.split('\n').map((l) => `    ${l}`).join('\n')}`);
  console.log(`  Clara:\n${claraLog.split('\n').map((l) => `    ${l}`).join('\n')}`);
  console.log(`  Anna: ${(await swarmStatus(anna)).split('\n').find((l) => l.startsWith('Aufgaben')) ?? ''}`);
  if (!benLog.trim() || !claraLog.trim()) console.log('  ⚠ nur ein Gerät hat Aufgaben erledigt');
  else console.log('  ✓ beide Geräte haben Aufgaben übernommen');

  await anna.locator('.swarm').scrollIntoViewIfNeeded();
  await anna.screenshot({ path: `${OUT}/swarm-anna.png`, fullPage: true });
  await ben.screenshot({ path: `${OUT}/swarm-ben-ipad.png`, fullPage: true });
  ok = true;
} catch (e) {
  console.error(`\n✗ ${e.message}`);
} finally {
  const relevant = logs.filter((l) => /error|PAGEERROR/i.test(l));
  writeFileSync(`${OUT}/swarm-browser.log`, logs.join('\n'));
  if (relevant.length) console.log(`\nBrowser-Fehler:\n${relevant.slice(0, 30).join('\n')}`);
  await browser.close();
}
console.log(ok ? `\n✅ Schwarm-E2E bestanden (${Math.round((Date.now() - t0) / 1000)} s)` : '\n❌ Schwarm-E2E fehlgeschlagen');
process.exit(ok ? 0 : 1);
