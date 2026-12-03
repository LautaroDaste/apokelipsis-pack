const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config, gameDir, modsDir } = require('./paths');
const { readJson, fetchText, downloadFile, sha1File, pool, isSafeFileName, isInside, safeExtract } = require('./download');
const { isSigned } = require('./firma');
const { isNewer } = require('./version');

const manifestCachePath = path.join(gameDir, 'manifest-cache.json');
const hashCachePath = path.join(gameDir, '.hash-cache.json');
const removedDir = path.join(gameDir, 'mods-removed');

// Aunque la lista esté firmada, se valida igual (defensa en profundidad): si algo no cuadra,
// se rechaza entera y se sigue usando la última lista buena.
function validate(manifest) {
  if (!manifest || typeof manifest.minecraft !== 'string' || !Array.isArray(manifest.mods)) {
    throw new Error('el manifest no tiene un formato válido');
  }
  manifest.optional = Array.isArray(manifest.optional) ? manifest.optional : [];
  manifest.server = manifest.server && typeof manifest.server === 'object' ? manifest.server : {};
  for (const mod of [...manifest.mods, ...manifest.optional]) {
    if (!mod || !isSafeFileName(mod.file) || !mod.file.endsWith('.jar') || typeof mod.url !== 'string') {
      throw new Error(`el manifest trae un mod con un nombre de archivo no válido (${mod && mod.file})`);
    }
  }
  return manifest;
}

// Huellas de seguridad de una entrada del manifest (al descargar se usa la más fuerte que haya).
const hashesOf = (entry) => ({ sha1: entry.sha1, sha256: entry.sha256, sha512: entry.sha512, size: entry.size });

const manifestSigCachePath = manifestCachePath + '.sig';

// Última lista válida guardada (también se comprueba la firma, por si alguien la tocó).
function cachedManifest() {
  try {
    const text = fs.readFileSync(manifestCachePath, 'utf8');
    const sig = fs.readFileSync(manifestSigCachePath, 'utf8');
    return isSigned(text, sig) ? validate(JSON.parse(text)) : null;
  } catch {
    return null;
  }
}

// Descarga la lista de mods y su firma. Solo se acepta si la firma es de Apokelipsis;
// si no, se usa la última copia válida guardada.
async function loadManifest() {
  try {
    if (!config.manifestUrl || config.manifestUrl.includes('TU_USUARIO')) {
      throw new Error('el launcher todavía no tiene configurada la URL del manifest');
    }
    const sep = config.manifestUrl.includes('?') ? '&' : '?';
    const nocache = `${sep}t=${Date.now()}`;
    const sigUrl = config.manifestUrl.replace(/manifest\.json(\?.*)?$/, 'manifest.sig');
    const [text, sig] = await Promise.all([
      fetchText(`${config.manifestUrl}${nocache}`),
      fetchText(`${sigUrl}${nocache}`)
    ]);
    if (!isSigned(text, sig)) {
      throw new Error('la lista de mods no tiene una firma válida de Apokelipsis (se ignora por seguridad)');
    }
    const manifest = validate(JSON.parse(text));
    // Anti-rollback: una lista firmada pero más vieja que la guardada no se acepta (alguien podría
    // volver a subir una lista vieja para reinstalar versiones de mods con fallos conocidos).
    const previous = cachedManifest();
    if (previous?.packVersion && isNewer(previous.packVersion, manifest.packVersion || '0')) {
      throw new Error('la lista de mods publicada es más vieja que la que ya tienes (se ignora por seguridad)');
    }
    await fsp.mkdir(gameDir, { recursive: true });
    await fsp.writeFile(manifestCachePath, text);
    await fsp.writeFile(manifestSigCachePath, sig);
    return { manifest, offline: false };
  } catch (err) {
    const cached = cachedManifest();
    if (cached) return { manifest: cached, offline: true, error: err.message };
    throw new Error(`No se pudo obtener la lista de mods: ${err.message}`);
  }
}

// Mods opcionales activos, incluyendo sus dependencias ("requires").
function resolveOptional(manifest, choices) {
  const byId = new Map(manifest.optional.map((o) => [o.id, o]));
  const enabled = new Set();
  const add = (id) => {
    if (enabled.has(id) || !byId.has(id)) return;
    enabled.add(id);
    (byId.get(id).requires || []).forEach(add);
  };
  for (const mod of manifest.optional) {
    if (choices[mod.id] ?? mod.default ?? false) add(mod.id);
  }
  return enabled;
}

async function cachedSha1(file, cache) {
  const st = await fsp.stat(file);
  const key = path.basename(file);
  const hit = cache[key];
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.sha1;
  const sha1 = await sha1File(file);
  cache[key] = { size: st.size, mtime: st.mtimeMs, sha1 };
  return sha1;
}

// Windows bloquea el jar si Minecraft (javaw) sigue abierto o el antivirus lo está leyendo.
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      return await fsp.rename(from, to);
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      if (i >= 9) {
        throw new Error(`No se pudo mover ${path.basename(from)} porque está en uso. Cerrá Minecraft (y cualquier javaw.exe en el Administrador de tareas) y tocá Reintentar.`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function moveToRemoved(file) {
  await fsp.mkdir(removedDir, { recursive: true });
  const dest = path.join(removedDir, path.basename(file));
  await fsp.rm(dest, { force: true });
  await renameRetry(file, dest);
}

// Deja la carpeta mods exactamente como dice el manifest:
// descarga lo que falta o cambió, desactiva opcionales apagados (.jar.disabled)
// y mueve a mods-removed/ los jars del pack que el servidor ya no use.
async function installMods(manifest, choices, report) {
  await fsp.mkdir(modsDir, { recursive: true });
  const hashCache = readJson(hashCachePath) || {};
  const enabled = resolveOptional(manifest, choices);
  const wanted = [...manifest.mods, ...manifest.optional.filter((o) => enabled.has(o.id))];
  const wantedFiles = new Set(wanted.map((m) => m.file));
  const optionalFiles = new Set(manifest.optional.map((o) => o.file));
  const result = { downloaded: 0, removed: 0, disabled: 0 };

  // Solo tocamos jars que alguna vez instaló el launcher (están en la caché de hashes);
  // los mods que el jugador agregó por su cuenta se dejan tal cual.
  const ours = (name) => name in hashCache || name.replace(/\.disabled$/, '') in hashCache;

  report('Revisando mods instalados...', null);
  for (const name of await fsp.readdir(modsDir)) {
    const full = path.join(modsDir, name);
    if (!(await fsp.stat(full)).isFile()) continue;
    if (!wantedFiles.has(name) && !optionalFiles.has(name.replace(/\.disabled$/, '')) && !ours(name)) continue;

    if (name.endsWith('.jar')) {
      if (wantedFiles.has(name)) continue;
      if (optionalFiles.has(name)) {
        await fsp.rm(full + '.disabled', { force: true });
        await renameRetry(full, full + '.disabled');
        result.disabled++;
      } else {
        await moveToRemoved(full);
        result.removed++;
      }
    } else if (name.endsWith('.jar.disabled')) {
      if (!optionalFiles.has(name.slice(0, -'.disabled'.length))) {
        await moveToRemoved(full);
        result.removed++;
      }
    }
  }

  const missing = [];
  for (const mod of wanted) {
    const target = path.join(modsDir, mod.file);
    if (fs.existsSync(target) && (await cachedSha1(target, hashCache)) === mod.sha1) continue;

    const disabled = target + '.disabled';
    if (fs.existsSync(disabled) && (await cachedSha1(disabled, hashCache)) === mod.sha1) {
      await fsp.rm(target, { force: true });
      await renameRetry(disabled, target);
      continue;
    }
    missing.push(mod);
  }

  const totalBytes = missing.reduce((sum, m) => sum + (m.size || 0), 0);
  let doneBytes = 0;
  const fraction = () => (totalBytes ? doneBytes / totalBytes : null);

  await pool(missing, 3, async (mod) => {
    report(`Descargando ${mod.name || mod.file}...`, fraction());
    const dest = path.join(modsDir, mod.file);
    await downloadFile(mod.url, dest, {
      ...hashesOf(mod),
      onBytes: (n) => {
        doneBytes += n;
        report(null, fraction());
      }
    });
    const st = await fsp.stat(dest);
    hashCache[mod.file] = { size: st.size, mtime: st.mtimeMs, sha1: mod.sha1 };
    result.downloaded++;
  });

  await fsp.writeFile(hashCachePath, JSON.stringify(hashCache));
  return result;
}

// Archivos extra del pack (por ejemplo el fondo del menú en config/apokelipsis/).
// Se descargan si faltan o cambiaron; nunca se borra nada.
async function installFiles(manifest, report) {
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const hashCache = readJson(hashCachePath) || {};
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.url !== 'string') continue;
    const parts = f.path.split('/');
    if (parts.some((p) => !isSafeFileName(p))) continue;
    const target = path.join(gameDir, ...parts);
    if (!isInside(gameDir, target)) continue; // nunca fuera de la carpeta del juego
    if (fs.existsSync(target) && (await cachedSha1(target, hashCache)) === f.sha1) continue;
    report(`Descargando ${path.basename(f.path)}...`, f.size ? 0 : null);
    let done = 0;
    await downloadFile(f.url, target, {
      ...hashesOf(f),
      onBytes: (n) => {
        done += n;
        if (f.size) report(null, done / f.size);
      }
    });
  }
  await fsp.writeFile(hashCachePath, JSON.stringify(hashCache));
}

// Archivos que se sacaron del pack (por ejemplo un shader viejo). Solo se borran si son
// exactamente el archivo que publicamos (misma huella): nunca algo propio del jugador.
async function removeFiles(manifest) {
  const list = Array.isArray(manifest.removeFiles) ? manifest.removeFiles : [];
  for (const f of list) {
    if (!f || typeof f.path !== 'string' || !/^[0-9a-f]{40}$/.test(f.sha1)) continue;
    const parts = f.path.split('/');
    if (parts.length < 2 || parts.some((p) => !isSafeFileName(p))) continue;
    // mods: para jars que installMods no reconoce como nuestros (faltan en .hash-cache.json).
    if (!['resourcepacks', 'shaderpacks', 'mods'].includes(parts[0])) continue;
    const target = path.join(gameDir, ...parts);
    if (!isInside(gameDir, target) || !fs.existsSync(target)) continue;
    try {
      if ((await sha1File(target)) === f.sha1) await fsp.rm(target, { force: true });
    } catch {
      // Si está en uso se intenta de nuevo la próxima vez.
    }
  }
}

// Configuración inicial del modpack (inicial.zip). Cuando cambia, solo crea los archivos que
// falten (configs de mods nuevos): nunca pisa la configuración que el jugador ya tiene.
// Con overwrite (reinicio pedido por el administrador) sí reemplaza todo lo que trae el zip.
async function applyInitial(manifest, report, { overwrite = false } = {}) {
  if (!manifest.initial) return;
  const markFile = path.join(gameDir, '.inicial-aplicado');
  const applied = fs.existsSync(markFile) ? (await fsp.readFile(markFile, 'utf8')).trim() : '';
  if (!overwrite && applied === manifest.initial.sha1) return;

  report('Preparando configuración...', null);
  const zipPath = path.join(gameDir, 'inicial.zip.tmp');
  await downloadFile(manifest.initial.url, zipPath, hashesOf(manifest.initial));
  await safeExtract(zipPath, gameDir, {
    maxBytes: 256 * 1024 * 1024,
    shouldWrite: (target) => overwrite || !fs.existsSync(target)
  });
  await fsp.rm(zipPath, { force: true });
  await fsp.writeFile(markFile, manifest.initial.sha1);
}

// Config que lee el mod del menú para el botón "Jugar".
async function writeServerConfig(manifest) {
  const dir = path.join(gameDir, 'config');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, 'apokelipsis.json'),
    JSON.stringify(
      {
        serverName: manifest.server.name || 'Apokelipsis',
        serverAddress: manifest.server.address || ''
      },
      null,
      2
    )
  );
}

// Configuración predeterminada del pack (options.txt: video, controles, packs de texturas...).
// - La primera vez que se abre el juego se aplica entera.
// - Después nunca se pisa lo que el jugador cambió: solo se agregan las opciones que todavía no
//   están en su options.txt (por ejemplo, las teclas de un mod nuevo).
// - El administrador puede reiniciar cada parte por separado (manifest.resets): opciones del juego,
//   controles, packs de texturas o configs de mods (inicial.zip). Cada parte cuyo número subió se
//   vuelve a aplicar entera, una sola vez por cada reinicio. Los mods opcionales se reinician en
//   settings.adoptOptionalDefaults.
// La pantalla del narrador siempre se salta.
const presetMarkPath = path.join(gameDir, '.config-predeterminada.json');
const legacyAppliedPath = path.join(gameDir, '.opciones-aplicadas.json');

const PRESET_PARTS = ['opciones', 'controles', 'configs', 'packs'];
// A qué parte pertenece cada línea de options.txt.
const partOf = (key) =>
  key.startsWith('key_') ? 'controles' : key === 'resourcePacks' || key === 'incompatibleResourcePacks' ? 'packs' : 'opciones';

async function applyPreset(manifest, report) {
  const file = path.join(gameDir, 'options.txt');
  const resetVersion = Number.isInteger(manifest.resetVersion) ? manifest.resetVersion : 0;
  const wanted = Object.fromEntries(
    PRESET_PARTS.map((k) => [k, Number.isInteger(manifest.resets?.[k]) ? manifest.resets[k] : resetVersion])
  );
  let mark = readJson(presetMarkPath);
  if (!mark || !Number.isInteger(mark.resetVersion)) {
    // Jugadores que ya tenían el juego antes de este sistema: su configuración se respeta.
    const existing = fs.existsSync(file) || fs.existsSync(legacyAppliedPath);
    mark = existing ? { resetVersion, resets: wanted } : null;
  }
  // Marcas de launchers anteriores (un solo número para todo).
  const done = (k) => (Number.isInteger(mark?.resets?.[k]) ? mark.resets[k] : mark?.resetVersion ?? 0);
  const reset = Object.fromEntries(PRESET_PARTS.map((k) => [k, !mark || wanted[k] > done(k)]));

  if (mark && PRESET_PARTS.some((k) => reset[k])) report('Aplicando la configuración del servidor...', null);
  if (mark && reset.configs) await applyInitial(manifest, report, { overwrite: true });

  const lines = fs.existsSync(file) ? (await fsp.readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean) : [];
  const keyOf = (line) => line.slice(0, line.indexOf(':'));
  const present = new Set(lines.filter((l) => l.includes(':')).map(keyOf));
  const setLine = (key, value) => {
    const i = lines.findIndex((l) => l.startsWith(key + ':'));
    if (i >= 0) lines[i] = `${key}:${value}`;
    else lines.push(`${key}:${value}`);
  };
  for (const [key, value] of Object.entries(manifest.defaultOptions || {})) {
    if (!/^[A-Za-z0-9_.\-]{1,128}$/.test(key) || typeof value !== 'string' || /[\r\n]/.test(value)) continue;
    if (reset[partOf(key)] || !present.has(key)) setLine(key, value);
  }
  // Packs que el administrador agregó a los predeterminados después de que el jugador ya tenía su
  // lista: se suman al final sin tocar los que el jugador activó o desactivó.
  const parseList = (v) => {
    try {
      const a = JSON.parse(v);
      return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : null;
    } catch {
      return null;
    }
  };
  const defaultPacks = parseList(manifest.defaultOptions?.resourcePacks) || [];
  // shortcut: las marcas viejas no guardan la lista; se asume la de antes de Fluid & Foolish
  // (agregado el 2026-11-20). Se puede sacar cuando todos tengan launcher 1.4.17 o más.
  const seen = Array.isArray(mark?.defaultPacks)
    ? mark.defaultPacks
    : defaultPacks.filter((p) => p !== 'file/Fluid & Foolish 1.0.1.zip');
  if (mark && !reset.packs) {
    const added = defaultPacks.filter((p) => !seen.includes(p));
    const line = lines.find((l) => l.startsWith('resourcePacks:'));
    const mine = line ? parseList(line.slice('resourcePacks:'.length)) : null;
    if (added.length && mine) {
      const next = [...mine, ...added.filter((p) => !mine.includes(p))];
      if (next.length !== mine.length) setLine('resourcePacks', JSON.stringify(next));
    }
  }
  setLine('onboardAccessibility', 'false');

  await fsp.mkdir(gameDir, { recursive: true });
  await fsp.writeFile(file, lines.join('\n') + '\n');
  // Nunca baja: una lista sin estos números no hace que se repita un reinicio ya aplicado.
  const applied = Object.fromEntries(PRESET_PARTS.map((k) => [k, mark ? Math.max(done(k), wanted[k]) : wanted[k]]));
  await fsp.writeFile(presetMarkPath, JSON.stringify({ resetVersion, resets: applied, defaultPacks }, null, 2));
  await fsp.rm(legacyAppliedPath, { force: true });
}

module.exports = {
  loadManifest,
  cachedManifest,
  resolveOptional,
  installMods,
  installFiles,
  removeFiles,
  applyInitial,
  writeServerConfig,
  applyPreset
};
