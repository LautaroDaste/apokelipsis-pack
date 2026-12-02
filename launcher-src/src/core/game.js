const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Client } = require('minecraft-launcher-core');
const { gameDir, logsDir } = require('./paths');
const { fetchJson } = require('./download');

// UUID offline estándar (el mismo que calcula un servidor con online-mode=false).
function offlineUuid(name) {
  const md5 = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  return md5.toString('hex');
}

const VERSION_RE = /^[0-9A-Za-z.+_-]{1,40}$/;

// MCLC recalcula el SHA-1 de los ~4000 archivos de Minecraft (800 MB) en cada arranque. Se guarda
// la huella junto al tamaño y la fecha de cada archivo: si no cambiaron, no se vuelve a leer entero.
const Handler = require('minecraft-launcher-core/components/handler');
const hashCacheFile = path.join(gameDir, '.mclc-hash-cache.json');
let hashCache = null;
let hashCacheDirty = false;
if (!Handler.prototype.__apokelipsisCache) {
  const original = Handler.prototype.checkSum;
  Handler.prototype.checkSum = async function (hash, file) {
    if (!hashCache) {
      try {
        hashCache = JSON.parse(fs.readFileSync(hashCacheFile, 'utf8')) || {};
      } catch {
        hashCache = {};
      }
    }
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      return false;
    }
    const hit = hashCache[file];
    if (hit && hit.size === st.size && hit.mtime === st.mtimeMs && hit.sha1 === hash) return true;
    const ok = await original.call(this, hash, file);
    if (ok) {
      hashCache[file] = { size: st.size, mtime: st.mtimeMs, sha1: hash };
      hashCacheDirty = true;
    }
    return ok;
  };
  Handler.prototype.__apokelipsisCache = true;
}
function saveHashCache() {
  if (!hashCacheDirty || !hashCache) return;
  hashCacheDirty = false;
  fsp.writeFile(hashCacheFile, JSON.stringify(hashCache)).catch(() => {});
}

// Perfil de Fabric Loader para la versión de Minecraft del manifest. Si la lista firmada trae el
// perfil (fabricProfile), se usa ese y siempre se reescribe: así la clase principal y las librerías
// que se ejecutan quedan fijadas por tu firma y no dependen de lo que conteste meta.fabricmc.net.
async function ensureFabricProfile(minecraft, loader, pinned) {
  if (!VERSION_RE.test(minecraft || '') || (loader && !VERSION_RE.test(loader))) {
    throw new Error('la versión de Minecraft o de Fabric del manifest no es válida');
  }
  if (!loader) {
    const loaders = await fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${minecraft}`);
    loader = loaders.find((l) => l.loader.stable)?.loader.version || loaders[0].loader.version;
    if (!VERSION_RE.test(loader || '')) throw new Error('Fabric devolvió una versión no válida');
  }
  const id = `fabric-loader-${loader}-${minecraft}`;
  const file = path.join(gameDir, 'versions', id, `${id}.json`);
  if (pinned && typeof pinned === 'object') {
    if (pinned.id !== id || pinned.inheritsFrom !== minecraft) {
      throw new Error('el perfil de Fabric del manifest no corresponde a esta versión');
    }
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify(pinned, null, 2));
  } else if (!fs.existsSync(file)) {
    const profile = await fetchJson(
      `https://meta.fabricmc.net/v2/versions/loader/${minecraft}/${loader}/profile/json`
    );
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify(profile, null, 2));
  }
  return id;
}

async function launch({ username, ramMb, manifest, javaPath, report, onStarted, onClose, onLine, quickPlay }) {
  report('Preparando Fabric...', null);
  const versionId = await ensureFabricProfile(manifest.minecraft, manifest.fabricLoader, manifest.fabricProfile);

  await fsp.mkdir(logsDir, { recursive: true });
  const log = fs.createWriteStream(path.join(logsDir, 'launcher.log'));

  const uuid = offlineUuid(username);
  const client = new Client();
  let started = false;

  // Mientras Java carga los mods (hasta que aparece la ventana) se muestra la etapa y una barra
  // calculada con lo que tardó el arranque anterior en esta PC.
  const timingFile = path.join(gameDir, '.ultimo-arranque.json');
  let expectedMs = 45000;
  try {
    const saved = JSON.parse(fs.readFileSync(timingFile, 'utf8')).ventanaMs;
    if (Number.isFinite(saved) && saved > 5000 && saved < 600000) expectedMs = saved;
  } catch {}
  let javaStartedAt = null;
  let stage = 'Abriendo Minecraft...';
  let ticker = null;
  const tick = () => {
    if (started || !javaStartedAt) return;
    const frac = Math.min(0.97, (Date.now() - javaStartedAt) / expectedMs);
    report(stage, frac);
  };
  const STAGES = [
    [/Loading Minecraft .* with Fabric/, 'Cargando mods...'],
    [/Vanilla bootstrap took/, 'Preparando Minecraft...'],
    [/Launching Cobblemon/, 'Iniciando Cobblemon...'],
    [/Showdown has been started/, 'Iniciando el resto de los mods...']
  ];

  client.on('progress', (e) => {
    if (!javaStartedAt) report(`Descargando Minecraft (${e.type})...`, e.total ? e.task / e.total : null);
  });
  client.on('debug', (line) => log.write(`[launcher] ${line}\n`));
  client.on('data', (line) => {
    log.write(line);
    if (onLine) onLine(line);
    if (started) return;
    if (!javaStartedAt) {
      javaStartedAt = Date.now();
      ticker = setInterval(tick, 250);
    }
    for (const [re, text] of STAGES) if (re.test(line)) stage = text;
    // "Backend library" se imprime justo cuando se crea la ventana del juego.
    if (/Backend library/.test(line)) {
      started = true;
      clearInterval(ticker);
      fsp.writeFile(timingFile, JSON.stringify({ ventanaMs: Date.now() - javaStartedAt })).catch(() => {});
      report('Minecraft se está ejecutando', 1);
      if (onStarted) onStarted();
    }
  });
  client.on('close', (code) => {
    clearInterval(ticker);
    log.end(`\n[launcher] Minecraft se cerró con código ${code}\n`);
    onClose(code);
  });

  report('Iniciando Minecraft...', null);
  const proc = await client.launch({
    root: gameDir,
    javaPath,
    authorization: {
      access_token: uuid,
      client_token: uuid,
      uuid,
      name: username,
      user_properties: '{}',
      meta: { type: 'mojang', demo: false }
    },
    version: { number: manifest.minecraft, type: 'release', custom: versionId },
    // Toda la memoria desde el principio: con 120+ mods la carga llena el heap varias veces y,
    // si empieza chico, Java pierde tiempo agrandándolo y limpiándolo mientras arranca.
    memory: { max: `${ramMb}M`, min: `${ramMb}M` },
    // Recolector de basura ajustado para Minecraft con muchos mods (menos pausas y tirones).
    customArgs: [
      '-XX:+UseG1GC',
      '-XX:+ParallelRefProcEnabled',
      '-XX:MaxGCPauseMillis=200',
      '-XX:+UnlockExperimentalVMOptions',
      '-XX:+DisableExplicitGC',
      '-XX:G1NewSizePercent=30',
      '-XX:G1MaxNewSizePercent=40',
      '-XX:G1HeapRegionSize=8M',
      '-XX:G1ReservePercent=20'
    ],
    quickPlay
  });
  saveHashCache();
  if (!proc) throw new Error('Minecraft no pudo iniciarse. Revisa logs/launcher.log en los archivos locales.');
  return proc;
}

module.exports = { launch };
