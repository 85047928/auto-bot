// =============================
// IMPORTS
// =============================
const { chromium } = require('playwright-core');
const fs = require('fs');
const axios = require('axios');
const cheerio = require('cheerio');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

// =============================
// HTTP client unificado con keep‑alive
// =============================
const httpAgent  = new http.Agent({ keepAlive: true, maxSockets: 20 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 20 });
const ax = axios.create({
  timeout: 12000,
  httpAgent,
  httpsAgent,
});

// =============================
// Variables globales
// =============================
let sessionCookieBanesco = '';
let datosValue = '';
let sessionCookieMoneda = '';
let selectType = 'menudeo';
let buyInterval = null;
let cuentas;
let destino = 'Capital de Trabajo';
let isReloading = false;
let lastSignalTimestamp = 0;
let currentPage = null;

// Vigilante Intervención
let intervencionWatchInterval = null;
let intervencionArmed = false;
let intervencionWatchInFlight = false;
let templateHashBaseline = null;
const TEMPLATE_HASH_FILE = 'template_hash.json';

// Single‑flight para evitar solapes
let buyingInFlight = false;

// Cookies “freshness”
let lastCookieRefreshAt = 0;

console.log("¡El script del bot ideal ha iniciado correctamente!");

// =============================
// Utils
// =============================
function isNode64Bit() {
  const arch = os.arch();
  return ['x64', 'arm64', 'ppc64', 's390x'].includes(arch);
}
function generarRandom6() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 6; i++) result += chars.charAt(Math.floor(Math.random() * chars.length));
  return result;
}
function actionSafe(fn) { try { fn(); } catch {} }
function normalizeHtml(html) {
  return (html || '').replace(/\s+/g, ' ').replace(/>\s+</g, '><').trim();
}
function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}
async function withTimeout(promise, ms = 7000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))
  ]);
}
function isTransientNetworkError(err) {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  const code = (err.code || '').toLowerCase();
  return msg.includes('socket hang up') ||
         code === 'ecconnreset' || code === 'etimedout' ||
         msg.includes('timeout') || msg.includes('network') ||
         msg.includes('econnreset');
}

// Telemetría
actionSafe(() => {
  if (!fs.existsSync('watch_telemetry.log')) fs.writeFileSync('watch_telemetry.log', '', 'utf8');
});
function tlog(stage, data = {}) {
  const obj = { ts: new Date().toISOString(), stage, ...data };
  const line = JSON.stringify(obj);
  console.log(line);
  actionSafe(() => fs.appendFileSync('watch_telemetry.log', line + '\n', 'utf8'));
}
function loadTemplateHash() {
  try {
    if (fs.existsSync(TEMPLATE_HASH_FILE)) {
      const j = JSON.parse(fs.readFileSync(TEMPLATE_HASH_FILE, 'utf8'));
      if (j && j.hash) templateHashBaseline = j.hash;
    }
  } catch {}
}
function saveTemplateHash(hash) {
  try { fs.writeFileSync(TEMPLATE_HASH_FILE, JSON.stringify({ hash }, null, 2), 'utf8'); } catch {}
}
loadTemplateHash();

// =============================
// Recarga segura on‑demand (401)
// =============================
async function safeReload(reason = 'unknown') {
  try {
    if (!currentPage || currentPage.isClosed()) return;
    if (isReloading) {
      console.log(`⏭️ Recarga omitida (ya recargando). Motivo: ${reason}`);
      return;
    }
    console.log(`♻️ Recarga segura por ${reason}...`);
    isReloading = true;
    await currentPage.reload();
    isReloading = false;
    console.log('Página recargada exitosamente (on‑demand).');
  } catch (e) {
    isReloading = false;
    console.log('Error en recarga segura:', e.message);
  }
}

// Fresh cookies pre‑shot
async function ensureFreshCookies(page) {
  if (!page) return;
  const maxAgeMs = 180000; // 180s si cambiaste el intervalo externo
  if ((Date.now() - lastCookieRefreshAt) > maxAgeMs) {
    try {
      await page.evaluate(() => window.getCookies?.());
      lastCookieRefreshAt = Date.now();
      console.log('🔄 Cookies refrescadas pre‑shot.');
    } catch (e) {
      console.log('⚠️ No se pudieron refrescar cookies pre‑shot:', e.message);
    }
  }
}

// =============================
// NET helpers (ax)
// =============================
async function getCookieMonedaExtranjera(datosValue) {
  if (!datosValue) {
    console.log("El valor 'datos' es nulo. No se puede obtener la cookie.");
    return null;
  }
  try {
    const response = await ax.post(
      'https://banescomonedaextranjera.banesco.com/CompraDeDivisas/Index',
      `datos=${encodeURIComponent(datosValue)}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'ASP.NET_SessionId=' } }
    );
    const setCookieHeader = response.headers['set-cookie'];
    let sessionId = null;
    if (setCookieHeader) {
      const match = setCookieHeader.join(';').match(/ASP\.NET_SessionId=([^;]+)/);
      if (match) sessionId = match[1];
    }
    return sessionId;
  } catch (e) {
    if (e?.response?.status === 401) await safeReload('401 al obtener cookie MonedaExtranjera');
    throw e;
  }
}

async function buy(montoFromUI) {
  if (buyingInFlight) return 'Compra en curso, omitida.';
  buyingInFlight = true;

  const type = (selectType === 'menudeo') ? 'Menudeo' : 'IntervencionCambiaria';

  try {
    if (!sessionCookieMoneda) return "No se han obtenido las cookies de sesión. Por favor, haga clic en 'Obtener cookies' primero.";

    await ensureFreshCookies(currentPage);

    if (!cuentas) {
      console.log('No se tienen las cuentas, intentando obtenerlas...');
      for (let i = 0; i < 3; i++) {
        try {
          const response = await ax.get(
            `https://banescomonedaextranjera.banesco.com/${type}/Index`,
            { headers: { 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda }, timeout: 12000 }
          );
          const html = response.data;
          const cuentasRegex = /var\s+cuentas\s*=\s*(\[\[.*?\]\])\s*\|\|\s*\[\];/s;
          const match = html.match(cuentasRegex);
          if (match && match[1]) {
            cuentas = JSON.parse(match[1]);
            console.log(`Intento ${i + 1}: Cuentas obtenidas exitosamente.`);
            break;
          } else {
            throw new Error("La respuesta del servidor no contiene la lista de cuentas.");
          }
        } catch (e) {
          if (e?.response?.status === 401) await safeReload('401 en Index al cargar cuentas');
          console.log(`Intento ${i + 1} fallido para obtener cuentas: ${e.message}`);
        }
        if (i < 2) {
          console.log('Esperando 1.5 segundos para reintentar...');
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    }

    if (!cuentas) return 'No se pudieron obtener las cuentas después de 3 intentos.';

    // Formato de monto según tipo
    let montoOperacion;
    if (selectType === 'menudeo') {
      montoOperacion = (montoFromUI || '100').replace('.', ',');
      if (!montoOperacion.includes(',')) montoOperacion += ',00';
    } else {
      montoOperacion = parseInt(montoFromUI || '100', 10).toString();
    }
    console.log(`Monto a enviar (${type}): ${montoOperacion}`);

    // Cuentas
    const cuentaBs  = cuentas.find(c => c[1] === 'Bs');
    const cuentaUsd = cuentas.find(c => c[1] === 'USD');
    if (!cuentaBs || !cuentaUsd) return `Cuentas Bs o USD no encontradas para ${type}.`;

    // Saldo Bs
    const response2 = await ax.post(
      `https://banescomonedaextranjera.banesco.com/${type}/ConsultaSaldoCuentas/`,
      `numCuenta=${encodeURIComponent(cuentaBs[0])}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'ASP.NET_SessionId='+sessionCookieMoneda } }
    );
    if (response2?.status === 401) await safeReload('401 ConsultaSaldoCuentas');
    const saldoBs = response2.data;
    if (!saldoBs) {
      cuentas = null;
      return 'Error al obtener saldo';
    }

    // Validación
    const response3 = await ax.post(
      `https://banescomonedaextranjera.banesco.com/${type}/validarCompra`,
      `Numcuentabs=${encodeURIComponent(cuentaBs[0])}|${encodeURIComponent(cuentaBs[3])}` +
      `&saldos=${encodeURIComponent(saldoBs)}` +
      `&Numcuentadol=${encodeURIComponent(cuentaUsd[0])}|${encodeURIComponent(cuentaUsd[2])}` +
      `&monto=${encodeURIComponent(montoOperacion)}` +
      `&destino=${encodeURIComponent(destino)}` +
      `&concepto=${encodeURIComponent(generarRandom6())}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'ASP.NET_SessionId='+sessionCookieMoneda } }
    );
    if (response3?.status === 401) await safeReload('401 validarCompra');

    const html2 = response3.data;
    const $ = cheerio.load(html2);
    const panelBodyText = $('.panel-body').text().trim();

    if (panelBodyText && panelBodyText.includes('Esta opción le permite confirmar que los datos ingresados')) {
      // Compra final
      const response4 = await ax.get(
        `https://banescomonedaextranjera.banesco.com/${type}/${type}Compra`,
        { headers: { 'Cookie': 'ASP.NET_SessionId='+sessionCookieMoneda } }
      );
      if (response4?.status === 401) await safeReload('401 CompraFinal');

      const html3 = response4.data;
      const $2 = cheerio.load(html3);
      let resultado = null;
      $2('tr').each((i, tr) => {
        const tds = $2(tr).find('td');
        if (tds.eq(0).text().trim() === 'Resultado:') {
          resultado = tds.eq(2).text().trim();
        }
      });
      return resultado || `Resultado final no encontrado en ${type}.`;
    } else {
      console.log(`[${new Date().toLocaleTimeString()}] - ` + (panelBodyText || "Respuesta desconocida del servidor."));
      return panelBodyText || `Respuesta desconocida en validación ${type}.`;
    }

  } catch (e) {
    if (e?.response?.status === 401) await safeReload('401 en buy()');
    if (isTransientNetworkError(e)) {
      console.log(`(transitorio) ${type}: ${e.message}. Próximo intento en 15s.`);
      return `Fallo transitorio en ${type}: ${e.message}`;
    } else {
      console.log(`Error en compra de ${type}:`, e.message);
      cuentas = null;
      return `Error en compra de ${type}`;
    }
  } finally {
    buyingInFlight = false;
  }
}

// =============================
// AUTO‑COMPRA (ahora SIEMPRE usa nuestro buy(amount))
// =============================
async function autoBuyStart(page) {
  if (!buyInterval) {
    buyInterval = setInterval(async () => {
      if (isReloading || buyingInFlight) return;
      console.log(`[${new Date().toLocaleTimeString()}] Intento de AUTO-COMPRA ejecutado.`);
      try {
        // Leer el monto del panel y llamar a nuestro flujo
        const amount = await page.evaluate(() => document.getElementById('montoInput')?.value || '100');
        const result = await buy(amount);
        // (Opcional) log al panel si quieres
        await page.evaluate((r) => window.printToConsole?.(`Auto: ${r?.substring ? r.substring(0,60) : r}`, /exitosa/i.test(r||'')?'green':/error|fallo/i.test(r||'')?'red':'blue'), result);
        if (result?.includes('Operación Exitosa')) {
          await page.evaluate(() => { try { window.notifySuccess?.(); document.getElementById('successModal').style.display = 'flex'; document.getElementById('cashRegisterSound').play(); } catch(_){} });
        }
      } catch (e) {
        console.log('Error durante auto-compra:', e.message);
      }
    }, 15 * 1000);
  }
}
function autoBuyStop() {
  if (buyInterval) {
    clearInterval(buyInterval);
    buyInterval = null;
    console.log('Autobuy detenido');
  }
}

// =============================
// VIGILANTE Intervención
// =============================
async function isIntervencionOpenDOM(page) {
  try {
    return await withTimeout(page.evaluate(() => {
      const CLOSED_TEXT = 'Estimado cliente el mecanismo seleccionado no está disponible en este momento';
      const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
      const intervRadio = radios.find(r => (r.parentElement?.innerText || '').includes('Intervención Cambiaria'));
      if (intervRadio && !intervRadio.checked) intervRadio.click();

      const bodyTxt = document.body?.innerText || '';
      const closedByText = bodyTxt.includes(CLOSED_TEXT);

      const btnComprar = Array.from(document.querySelectorAll('button, input[type="submit"]'))
        .find(b => /comprar/i.test(b.textContent || b.value || '') && !b.disabled && b.offsetParent !== null);

      return (!closedByText && !!btnComprar);
    }), 3500);
  } catch { return false; }
}
async function isIntervencionOpenServer() {
  try {
    if (!sessionCookieMoneda) return false;
    const type = 'IntervencionCambiaria';
    const resp = await withTimeout(ax.get(
      `https://banescomonedaextranjera.banesco.com/${type}/Index`,
      { headers: { 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda } }
    ), 7000);
    if (resp?.status === 401) await safeReload('401 Intervencion Index (server check)');
    const html = resp?.data || '';

    const CLOSED_TEXT = 'Estimado cliente el mecanismo seleccionado no está disponible en este momento';
    if (html.includes(CLOSED_TEXT)) return false;

    const m = html.match(/var\s+cuentas\s*=\s*(\[\[.*?\]\])\s*\|\|\s*\[\];/s);
    if (!m) return false;
    const ctas = JSON.parse(m[1]);
    const hasBs  = !!ctas.find(c => c[1] === 'Bs');
    const hasUSD = !!ctas.find(c => c[1] === 'USD');
    return hasBs && hasUSD;
  } catch { return false; }
}
async function dryRunValidarCompraAndHash() {
  try {
    if (!sessionCookieMoneda) return { ok: false };
    const type = 'IntervencionCambiaria';

    await ensureFreshCookies(currentPage);

    if (!cuentas) {
      const r = await withTimeout(ax.get(
        `https://banescomonedaextranjera.banesco.com/${type}/Index`,
        { headers: { 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda } }
      ), 7000);
      if (r?.status === 401) await safeReload('401 Intervencion Index (dry-run)');
      const m = (r?.data || '').match(/var\s+cuentas\s*=\s*(\[\[.*?\]\])\s*\|\|\s*\[\];/s);
      if (!m) return { ok: false, reason: 'no_cuentas' };
      cuentas = JSON.parse(m[1]);
    }

    const cuentaBs  = cuentas.find(c => c[1] === 'Bs');
    const cuentaUsd = cuentas.find(c => c[1] === 'USD');
    if (!cuentaBs || !cuentaUsd) return { ok: false, reason: 'no_ctas_bs_usd' };

    const rSaldo = await withTimeout(ax.post(
      `https://banescomonedaextranjera.banesco.com/${type}/ConsultaSaldoCuentas/`,
      `numCuenta=${encodeURIComponent(cuentaBs[0])}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda } }
    ), 7000);
    if (rSaldo?.status === 401) await safeReload('401 ConsultaSaldoCuentas (dry-run)');
    const saldoBs = rSaldo?.data;
    if (!saldoBs) return { ok: false, reason: 'no_saldo' };

    const montoOperacion = '1';
    const rValidar = await withTimeout(ax.post(
      `https://banescomonedaextranjera.banesco.com/${type}/validarCompra`,
      `Numcuentabs=${encodeURIComponent(cuentaBs[0])}|${encodeURIComponent(cuentaBs[3])}` +
      `&saldos=${encodeURIComponent(saldoBs)}` +
      `&Numcuentadol=${encodeURIComponent(cuentaUsd[0])}|${encodeURIComponent(cuentaUsd[2])}` +
      `&monto=${encodeURIComponent(montoOperacion)}` +
      `&destino=${encodeURIComponent(destino)}` +
      `&concepto=${encodeURIComponent(generarRandom6())}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda } }
    ), 7000);
    if (rValidar?.status === 401) await safeReload('401 validarCompra (dry-run)');

    const html = rValidar?.data || '';
    const isConfirm = html.includes('Esta opción le permite confirmar que los datos ingresados')
                   || /name=["']?__EVENTVALIDATION/i.test(html)
                   || />\s*Confirmar\s*</i.test(html);

    if (!isConfirm) return { ok: false, reason: 'no_confirm_tpl' };

    let fragment = html;
    try {
      const $ = cheerio.load(html);
      const body = $('.panel-body').html();
      if (body) fragment = body;
    } catch {}
    const h = sha256(normalizeHtml(fragment));

    let hashOK = true;
    if (templateHashBaseline) {
      hashOK = (h === templateHashBaseline);
    } else {
      saveTemplateHash(h);
      templateHashBaseline = h;
    }

    return { ok: true, hash: h, hashOK, htmlSize: html.length };
  } catch (e) {
    if (e?.response?.status === 401) await safeReload('401 dryRun');
    return { ok: false, reason: 'exception', error: e.message };
  }
}
async function isIntervencionOpenSafe(page) {
  tlog('tick_start', { reloading: isReloading });
  const [domOK, srvOK] = await Promise.all([isIntervencionOpenDOM(page), isIntervencionOpenServer()]);
  tlog('signal_dom_srv', { domOK, srvOK });
  if (!(domOK && srvOK)) return false;
  const dry = await dryRunValidarCompraAndHash();
  tlog('signal_dryrun', dry);
  return dry.ok && (templateHashBaseline ? dry.hashOK : true);
}
async function startIntervencionWatcher(page) {
  if (intervencionWatchInterval) return;
  intervencionArmed = false;
  console.log('🔵 Vigilante Intervención: ACTIVADO');
  await page.evaluate(() => window.printToConsole?.('🔵 Vigilante Intervención: ACTIVADO', 'blue'));

  intervencionWatchInterval = setInterval(async () => {
    if (intervencionWatchInFlight || isReloading) return;
    intervencionWatchInFlight = true;
    try {
      const open = await isIntervencionOpenSafe(page);
      tlog('signal_final', { open });

      if (open && !intervencionArmed) {
        intervencionArmed = true;
        selectType = 'intervencion';

        // Refrescar cookies y disparo inmediato con nuestro flujo (no clicks)
        try { await page.evaluate(() => window.getCookies?.()); lastCookieRefreshAt = Date.now(); } catch {}
        const amount = await page.evaluate(() => document.getElementById('montoInput')?.value || '100');
        console.log('⚡ Intervención abierta → disparo inmediato');
        const immediate = await buy(amount);
        await page.evaluate((r) => window.printToConsole?.(`Intervención (inmediato): ${r?.substring ? r.substring(0,60) : r}`, /exitosa/i.test(r||'')?'green':/error|fallo/i.test(r||'')?'red':'blue'), immediate);
        if (immediate?.includes('Operación Exitosa')) {
          await page.evaluate(() => { try { window.notifySuccess?.(); document.getElementById('successModal').style.display = 'flex'; document.getElementById('cashRegisterSound').play(); } catch(_){} });
        }

        // Y dejamos corriendo el bucle de 15s
        await autoBuyStart(page);
      }
      if (!open) intervencionArmed = false;
    } catch (e) {
      tlog('watcher_error', { error: e.message });
    } finally {
      intervencionWatchInFlight = false;
    }
  }, 15 * 1000);
}
function stopIntervencionWatcher() {
  if (intervencionWatchInterval) {
    clearInterval(intervencionWatchInterval);
    intervencionWatchInterval = null;
  }
  intervencionArmed = false;
  console.log('🔵 Vigilante Intervención: DESACTIVADO');
}

// =============================
// MAIN (LEGACY LAUNCH)
// =============================
(async () => {
  try { if (fs.existsSync('signal.txt')) fs.unlinkSync('signal.txt'); } catch {}

  const pathChromium = isNode64Bit() ? 'chrome-win/chrome.exe' : 'chrome-win32/chrome.exe';

  const browser = await chromium.launch({
    executablePath: pathChromium,
    headless: false,
    args: ['--start-maximized']
  });
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  currentPage = page;
  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);

  const accounts = JSON.parse(fs.readFileSync('accounts.json', 'utf8'));
  let functionsExposed = false;

  // Señal entre bots (cada 2s)
  setInterval(async () => {
    try {
      if (fs.existsSync('signal.txt')) {
        const stats = fs.statSync('signal.txt');
        const signalTime = stats.mtime.getTime();
        if (signalTime > lastSignalTimestamp) {
          console.log('[SEÑAL RECIBIDA] ¡Otro bot compró! Lanzando compra sincronizada...');
          lastSignalTimestamp = signalTime;
          // Compra sincronizada usando nuestro flujo
          const amount = await page.evaluate(() => document.getElementById('montoInput')?.value || '100');
          await buy(amount);
        }
      }
    } catch {}
  }, 2000);

  // Refresco de cookies (ajusta 60s/180s según prefieras)
  setInterval(async () => {
    try {
      if (page && !page.isClosed()) {
        console.log(`[${new Date().toLocaleTimeString()}] Refrescando cookies de Moneda Extranjera.`);
        await page.evaluate(() => { if (window.getCookies) window.getCookies(); });
        lastCookieRefreshAt = Date.now();
      }
    } catch (e) { console.log("Error en refresco de cookies automático."); }
  }, 180 * 1000); // <- aquí cada 180s como comentaste

  // Precarga de cuentas Menudeo (15s)
  setInterval(async () => {
    try {
      if (!sessionCookieMoneda || isReloading || cuentas) return;
      const r = await ax.get('https://banescomonedaextranjera.banesco.com/Menudeo/Index', {
        headers: { 'Cookie': 'ASP.NET_SessionId=' + sessionCookieMoneda }
      });
      if (r?.status === 401) { await safeReload('401 Menudeo Index (precarga)'); return; }
      const html = r.data || '';
      const m = html.match(/var\s+cuentas\s*=\s*(\[\[.*?\]\])\s*\|\|\s*\[\];/s);
      if (m) {
        cuentas = JSON.parse(m[1]);
        console.log('🟣 Precarga de cuentas lista (Menudeo).');
      }
    } catch {}
  }, 15000);

  // --- INYECCIÓN UI ---
  async function injectButtons(accounts) {
    if (!functionsExposed) {
      await page.exposeFunction('setSelectType', (type) => { selectType = type; });
      await page.exposeFunction('buy', buy);
      await page.exposeFunction('autoBuyStart', () => autoBuyStart(page));
      await page.exposeFunction('autoBuyStop', autoBuyStop);
      await page.exposeFunction('startIntervencionWatcher', () => startIntervencionWatcher(page));
      await page.exposeFunction('stopIntervencionWatcher', stopIntervencionWatcher);

      await page.exposeFunction('getCookies', async () => {
        try {
          const cookiesBanesco = await context.cookies('https://www.banesconline.com');
          sessionCookieBanesco = cookiesBanesco.find(c => c.name === 'ASP.NET_SessionId');
          await page.evaluate((sessionId1) => {
            if (window.printToConsole) window.printToConsole('Session (banesconline): ' + sessionId1, 'purple');
          }, sessionCookieBanesco ? sessionCookieBanesco.value : null);

          datosValue = await page.evaluate(async () => {
            await fetch('https://www.banesconline.com/Mantis/WebSite/MonedaExtranjera/IntervencionCambiariaCompra.aspx', { credentials: 'include' });
            const resp = await fetch('https://www.banesconline.com/Mantis/WebSite/MonedaExtranjera/PostData.aspx', { credentials: 'include' });
            const html = await resp.text();
            const tempDiv = document.createElement('div');
            tempDiv.innerHTML = html;
            return tempDiv.querySelector('input[name="datos"]')?.value || null;
          });
          await page.evaluate((datosValue) => window.printToConsole('Datos: ' + (datosValue ? datosValue.substring(0, 60) + '...' : 'null'), 'purple'), datosValue);

          sessionCookieMoneda = await getCookieMonedaExtranjera(datosValue);

          await page.evaluate((sessionId2) => {
            if (window.printToConsole) window.printToConsole('Session (banescomonedaextranjera): ' + sessionId2, 'purple');
          }, sessionCookieMoneda || null);

          cuentas = null;
          lastCookieRefreshAt = Date.now();
          await page.evaluate(() => window.printToConsole('Cookies actualizadas', 'purple-dark'));
        } catch (e) {
          console.error("Error en getCookies:", e);
          await page.evaluate(() => window.printToConsole('Error al obtener las cookies', 'red'));
        }
      });

      await page.exposeFunction('notifySuccess', () => {
        try {
          if (!fs.existsSync('signal.txt')) {
            fs.writeFileSync('signal.txt', Date.now().toString(), 'utf8');
            console.log('[SEÑAL EMITIDA] Notificando a otros bots...');
            setTimeout(() => {
              try {
                if (fs.existsSync('signal.txt')) {
                  fs.unlinkSync('signal.txt');
                  console.log('[SEÑAL LIMPIADA] Archivo de señal eliminado.');
                }
              } catch (e) {}
            }, 5000);
          }
        } catch (e) {
          console.log('Error al emitir la señal de éxito:', e.message);
        }
      });

      functionsExposed = true;
    }

    await page.evaluate((accounts) => {
      function addPanel() {
        if (document.getElementById('sidePanel')) return;
        if (!document.body) { setTimeout(addPanel, 50); return; }

        const style = document.createElement('style');
        style.textContent = `
          .modal-overlay { display: none; position: fixed; z-index: 100000; left: 0; top: 0; width: 100%; height: 100%; overflow: auto; background-color: rgba(0,0,0,0.5); justify-content: center; align-items: center; }
          .modal-content { background-color: #fefefe; margin: auto; padding: 40px; border: 1px solid #888; width: 80%; max-width: 500px; text-align: center; border-radius: 15px; box-shadow: 0 5px 15px rgba(0,0,0,0.3); }
          .modal-content h1 { color: #27ae60; font-size: 3em; margin: 0; }
          .close-button { color: #aaa; float: right; font-size: 28px; font-weight: bold; position: absolute; top: 10px; right: 25px; }
          .close-button:hover, .close-button:focus { color: black; text-decoration: none; cursor: pointer; }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'sidePanel';
        panel.style = `position:fixed; top:0; left:0; width:220px; height:100vh; background:rgba(255,255,255,0.97); border-radius:0 8px 8px 0; box-shadow:2px 0 8px rgba(0,0,0,0.12); z-index:99999; padding:20px 10px; display:flex; flex-direction:column; align-items:center; gap:15px;`;

        const audio = new Audio('https://www.myinstants.com/media/sounds/cash-register-sound-effect-hd.mp3');
        audio.id = 'cashRegisterSound';
        audio.preload = 'auto';

        const modal = document.createElement('div');
        modal.id = 'successModal';
        modal.className = 'modal-overlay';
        modal.innerHTML = `
          <div class="modal-content">
            <span class="close-button">&times;</span>
            <h1>¡Compra Exitosa! 😊</h1>
          </div>
        `;

        panel.appendChild(audio);
        document.body.appendChild(modal);

        const closeModal = () => modal.style.display = 'none';
        modal.querySelector('.close-button').onclick = closeModal;
        modal.onclick = (e) => { if(e.target === modal) closeModal(); };

        const refreshBtn = document.createElement('button');
        refreshBtn.textContent = 'Refrescar';
        refreshBtn.style = 'padding:10px;width:120px;';
        refreshBtn.onclick = () => { if (location.href !== 'https://www.banesconline.com/mantis/Website/Login.aspx') { location.reload(); } };

        const redirectBtn = document.createElement('button');
        redirectBtn.textContent = 'Login';
        redirectBtn.style = 'padding:10px;width:120px;';
        redirectBtn.onclick = () => location.href = 'https://www.banesconline.com/mantis/Website/Login.aspx';

        const rowDiv = document.createElement('div');
        rowDiv.style = 'display:flex;flex-direction:row;gap:10px;width:100%;justify-content:center;';
        rowDiv.appendChild(refreshBtn);
        rowDiv.appendChild(redirectBtn);

        const select = document.createElement('select');
        select.id = 'accountSelect';
        select.style = 'width:200px;padding:8px;';
        accounts.forEach(acc => {
          const opt = document.createElement('option');
          opt.value = acc.user;
          opt.textContent = acc.name;
          select.appendChild(opt);
        });

        const userBtn = document.createElement('button');
        userBtn.textContent = 'Ingresar usuario';
        userBtn.style = 'padding:10px;width:120px;';
        userBtn.onclick = () => {
          const user = document.getElementById('accountSelect').value;
          let input;
          for (const frame of document.getElementsByTagName('iframe')) {
            try {
              input = frame.contentDocument.getElementById('txtUsuario');
              if (input) break;
            } catch {}
          }
          if (input) {
            input.value = user;
            window.printToConsole('Usuario ingresado', 'blue');
          }
        };

        const passBtn = document.createElement('button');
        passBtn.textContent = 'Ingresar clave';
        passBtn.style = 'padding:10px;width:120px;';
        passBtn.onclick = () => {
          const user = document.getElementById('accountSelect').value;
          const account = accounts.find(acc => acc.user === user);
          if (!account) return;
          let input = document.getElementById('txtClave');
          if (!input) {
            for (const frame of document.getElementsByTagName('iframe')) {
              try {
                input = frame.contentDocument.getElementById('txtClave');
                if (input) break;
              } catch {}
            }
          }
          if (input) {
            input.value = account.password;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            window.printToConsole('Clave ingresada', 'blue');
          }
        };

        const rowDiv2 = document.createElement('div');
        rowDiv2.style = 'display:flex;flex-direction:row;gap:10px;width:100%;justify-content:center;';
        rowDiv2.appendChild(userBtn);
        rowDiv2.appendChild(passBtn);

        const keepSessionBtn = document.createElement('button');
        keepSessionBtn.textContent = 'Obtener cookies';
        keepSessionBtn.style = 'padding:10px;width:120px;';
        keepSessionBtn.onclick = () => {
          window.printToConsole('Obtener cookies...', 'purple');
          window.getCookies();
        };

        const selectTypeSelect = document.createElement('select');
        selectTypeSelect.id = 'selectModeDropdown';
        selectTypeSelect.style = 'padding:10px;width:120px;';
        ['menudeo', 'intervencion'].forEach(val => {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = val.charAt(0).toUpperCase() + val.slice(1);
          selectTypeSelect.appendChild(opt);
        });
        selectTypeSelect.value = localStorage.getItem('selectType') || 'menudeo';
        selectTypeSelect.onchange = async function() {
          localStorage.setItem('selectType', this.value);
          await window.setSelectType(this.value);
          window.printToConsole?.('Tipo seleccionado: ' + this.value, 'blue');
        };

        const rowDiv3 = document.createElement('div');
        rowDiv3.style = 'display:flex;flex-direction:row;gap:10px;width:100%;justify-content:center;';
        rowDiv3.appendChild(keepSessionBtn);
        rowDiv3.appendChild(selectTypeSelect);

        const montoLabel = document.createElement('label');
        montoLabel.textContent = 'Monto a comprar:';
        montoLabel.style = 'font-size:14px; margin-top:10px;';

        const montoInput = document.createElement('input');
        montoInput.id = 'montoInput';
        montoInput.type = 'text';
        montoInput.value = localStorage.getItem('lastMonto') || '100';
        montoInput.style = 'width:100px; padding: 8px; text-align:center;';
        montoInput.onchange = () => {
          localStorage.setItem('lastMonto', montoInput.value);
        };

        // Botón Vigilante (gris off / azul on)
        const watchBtn = document.createElement('button');
        watchBtn.textContent = 'Vigilar intervención';
        const setWatchStyle = (active) => {
          watchBtn.style = `padding:10px;width:200px;border:none;border-radius:4px;` +
                           `background:${active ? '#1e90ff' : '#7f8c8d'};color:white;`;
        };
        const watchActive = localStorage.getItem('watchIntervencionActive') === 'true';
        setWatchStyle(watchActive);
        watchBtn.onclick = async () => {
          watchBtn.disabled = true; setTimeout(() => watchBtn.disabled = false, 500);
          const active = localStorage.getItem('watchIntervencionActive') === 'true';
          if (!active) {
            localStorage.setItem('watchIntervencionActive', 'true');
            setWatchStyle(true);
            window.startIntervencionWatcher();
          } else {
            localStorage.setItem('watchIntervencionActive', 'false');
            setWatchStyle(false);
            window.stopIntervencionWatcher();
            window.printToConsole?.('Vigilante Intervención: DESACTIVADO', 'blue');
          }
        };
        setTimeout(() => {
          const active = localStorage.getItem('watchIntervencionActive') === 'true';
          if (active) window.startIntervencionWatcher();
        }, 0);

        const buyBtn = document.createElement('button');
        buyBtn.textContent = 'Comprar';
        buyBtn.style = 'padding:10px;width:120px;background:#27ae60;color:white;';
        buyBtn.onclick = async () => {
          const selectedMode = document.getElementById('selectModeDropdown').value;
          const amount = document.getElementById('montoInput').value;

          if (selectedMode === 'intervencion') {
            window.printToConsole('Intervención: Refrescando sesión...', 'blue');
            await window.getCookies();
            setTimeout(async () => {
              window.printToConsole('Iniciando compra manual...', 'blue');
              const result = await window.buy(amount);
              if (result?.includes('Operación Exitosa')) {
                window.notifySuccess();
                document.getElementById('successModal').style.display = 'flex';
                document.getElementById('cashRegisterSound').play();
                window.printToConsole('Compra Manual: ' + result.substring(0, 60), 'green');
              } else {
                window.printToConsole('Compra Manual: ' + (result || "Error").substring(0, 60), 'red');
              }
            }, 1000);
          } else {
            window.printToConsole('Menudeo: Iniciando compra rápida...', 'blue');
            const result = await window.buy(amount);
            if (result?.includes('Operación Exitosa')) {
              window.notifySuccess();
              document.getElementById('successModal').style.display = 'flex';
              document.getElementById('cashRegisterSound').play();
              window.printToConsole('Compra Manual: ' + result.substring(0, 60), 'green');
            } else {
              window.printToConsole('Compra Manual: ' + (result || "Error").substring(0, 60), 'red');
            }
          }
        };

        const autoBuyBtn = document.createElement('button');
        autoBuyBtn.textContent = 'Comprar auto';
        const autoBuyActive = localStorage.getItem('autoBuyActive') === 'true';
        autoBuyBtn.style = `padding:10px;width:120px;background:${autoBuyActive ? '#27ae60' : '#c0392b'};color:white;`;
        autoBuyBtn.onclick = async () => {
          const isActive = localStorage.getItem('autoBuyActive') === 'true';
          if (!isActive) {
            localStorage.setItem('autoBuyActive', 'true');
            autoBuyBtn.style.background = '#27ae60';
            window.printToConsole?.('Autobuy activado', 'blue');
            await window.autoBuyStart();
          } else {
            localStorage.setItem('autoBuyActive', 'false');
            autoBuyBtn.style.background = '#c0392b';
            window.printToConsole?.('Autobuy desactivado', 'blue');
            await window.autoBuyStop();
          }
        };

        const rowDiv4 = document.createElement('div');
        rowDiv4.style = 'display:flex;flex-direction:row;gap:10px;width:100%;justify-content:center;';
        rowDiv4.appendChild(buyBtn);
        rowDiv4.appendChild(autoBuyBtn);

        const consoleDiv = document.createElement('div');
        consoleDiv.id = 'customConsole';
        consoleDiv.style = `flex-grow:1; width:100%; overflow-y:auto; background:#f5f5f5; border-radius:6px; border:1px solid #ddd; padding:8px; font-size:13px; color:#222; box-sizing:border-box; display:flex; flex-direction:column; gap:4px;`;

        // Consola colorificada
        window.printToConsole = function(msg, colorHint) {
          const div = document.getElementById('customConsole');
          if (!div) return;
          const now = new Date().toLocaleTimeString();
          const line = document.createElement('div');
          line.textContent = `[${now}] ${msg}`;

          let color = '';
          const m = (msg || '').toLowerCase();
          if (colorHint === 'green' || /operación exitosa|compra exitosa/.test(m)) color = '#27ae60';
          else if (colorHint === 'red' || /error|fallo|no se pudo|rechazado/.test(m)) color = '#c0392b';
          else if (colorHint === 'purple-dark' || /cookies actualizadas/.test(m)) color = '#5b2c6f';
          else if (colorHint === 'purple' || /cookies|session|datos:/.test(m)) color = '#8e44ad';
          else if (colorHint === 'blue' || /vigilante|intervención|autobuy|iniciando|obtener cookies|refrescando/.test(m)) color = '#2c3e50';
          if (color) line.style.color = color;

          div.prepend(line);
        };

        // Render
        panel.appendChild(rowDiv);
        panel.appendChild(select);
        panel.appendChild(rowDiv2);
        panel.appendChild(rowDiv3);
        panel.appendChild(montoLabel);
        panel.appendChild(montoInput);

        // Botón vigilante
        const rowDivWatch = document.createElement('div');
        rowDivWatch.style = 'display:flex;flex-direction:row;gap:10px;width:100%;justify-content:center;margin-top:6px;';
        rowDivWatch.appendChild(watchBtn);
        panel.appendChild(rowDivWatch);

        panel.appendChild(rowDiv4);
        panel.appendChild(consoleDiv);
        document.body.appendChild(panel);
        document.body.style.marginLeft = '220px';
        document.body.style.paddingLeft = '10px';

        // Auto click iframe (como estaba)
        if (!window._iframeAutoClickObserver) {
          const observer = new MutationObserver(() => {
            const iframe = Array.from(document.getElementsByTagName('iframe')).find(f => f.id.includes('directorioIframe'));
            if (iframe && !iframe.dataset.observed) {
              iframe.dataset.observed = 'true';
              iframe.addEventListener('load', () => {
                try {
                  const btn = iframe.contentDocument.querySelector('input[type="submit"]');
                  if (btn) btn.click();
                } catch (e) {}
              });
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          window._iframeAutoClickObserver = observer;
        }
      }
      addPanel();
    }, accounts);
  }

  await page.goto('https://www.banesconline.com/mantis/Website/Login.aspx', { waitUntil: 'domcontentloaded' });
  await injectButtons(accounts);

  page.on('framenavigated', async () => {
    try { await injectButtons(accounts); }
    catch (e) { if (!e.message.includes('Execution context was destroyed')) console.error("Error on navigation:", e); }
  });

  page.on('close', () => { stopIntervencionWatcher(); });
})();
