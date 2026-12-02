const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const USER_AGENT = 'ApokelipsisLauncher/1.0';

// Algoritmos aceptados para comprobar descargas, del más fuerte al más débil.
// SHA-1 solo se usa si la lista no trae otro (listas viejas): ya no es resistente a colisiones.
const HASHES = ['sha512', 'sha256', 'sha1'];

function strongestHash({ sha512, sha256, sha1 } = {}) {
  const known = { sha512, sha256, sha1 };
  const algo = HASHES.find((a) => typeof known[a] === 'string' && known[a]);
  return algo ? { algo, value: known[algo].toLowerCase() } : null;
}

// true si `file` es un nombre de archivo simple (sin carpetas, sin "..", sin caracteres raros).
function isSafeFileName(file) {
  return (
    typeof file === 'string' &&
    file.length > 0 &&
    file.length <= 200 &&
    file === path.basename(file) &&
    !/[\\/:*?"<>|\u0000-\u001f]/.test(file) &&
    file !== '.' &&
    file !== '..'
  );
}

// true si `target` queda dentro de `root` (después de resolver "..").
function isInside(root, target) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(root), norm(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Solo se descarga por HTTPS.
function assertHttps(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('dirección de descarga no válida');
  }
  if (parsed.protocol !== 'https:') throw new Error(`descarga no segura rechazada (${parsed.protocol})`);
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} al pedir ${url}`);
  return res.text();
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} al pedir ${url}`);
  return res.json();
}

const MAX_DOWNLOAD = 1024 * 1024 * 1024; // 1 GB: ningún archivo del pack se acerca a esto

// Descarga a un .part, verifica el hash y lo mueve a su sitio. Reintenta 3 veces.
// Sin un hash conocido no se descarga nada: así ningún archivo llega sin comprobar.
async function downloadFile(url, dest, { sha1, sha256, sha512, size, onBytes } = {}) {
  assertHttps(url);
  const expected = strongestHash({ sha1, sha256, sha512 });
  if (!expected) throw new Error(`No se pudo descargar ${path.basename(dest)}: falta su huella de seguridad`);
  const maxBytes = Number.isFinite(size) && size > 0 ? size : MAX_DOWNLOAD;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  let lastError;

  for (let attempt = 1; attempt <= 4; attempt++) {
    let received = 0;
    // Si la conexión se queda 30 s sin mandar datos, se corta y se reintenta.
    const controller = new AbortController();
    let stall = setTimeout(() => controller.abort(), 30000);
    const alive = () => {
      clearTimeout(stall);
      stall = setTimeout(() => controller.abort(), 30000);
    };
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      // Una redirección nunca puede terminar en HTTP sin cifrar.
      assertHttps(res.url || url);
      alive();

      const hash = crypto.createHash(expected.algo);
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          alive();
          hash.update(chunk);
          received += chunk.length;
          if (received > maxBytes) return cb(new Error('el archivo descargado es más grande de lo esperado'));
          if (onBytes) onBytes(chunk.length);
          cb(null, chunk);
        }
      });
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(tmp));
      clearTimeout(stall);

      if (hash.digest('hex') !== expected.value) {
        throw new Error(`el archivo descargado está corrupto (${expected.algo} no coincide)`);
      }
      await fsp.rm(dest, { force: true });
      await fsp.rename(tmp, dest);
      return;
    } catch (err) {
      clearTimeout(stall);
      lastError = controller.signal.aborted ? new Error('la conexión se quedó sin respuesta') : err;
      if (onBytes && received) onBytes(-received);
      await fsp.rm(tmp, { force: true });
    }
  }
  throw new Error(`No se pudo descargar ${path.basename(dest)}: ${lastError.message}`);
}

// Ejecuta tareas con un límite de concurrencia.
async function pool(items, limit, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift());
  });
  await Promise.all(runners);
}

// Extrae un zip dentro de `destDir` sin confiar en el zip: ignora rutas que salgan de la carpeta,
// enlaces simbólicos y nombres repetidos, y corta si descomprimido pasa de `maxBytes` (zip bomb).
// `shouldWrite(target)` permite saltar archivos (por ejemplo, los que ya existen).
async function safeExtract(zipPath, destDir, { maxBytes = 1024 * 1024 * 1024, shouldWrite } = {}) {
  const AdmZip = require('adm-zip');
  const root = path.resolve(destDir);
  await fsp.mkdir(root, { recursive: true });
  const realRoot = await fsp.realpath(root);
  const sameDir = (a, b) => path.relative(a, b) === '' || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase());
  const seen = new Set();
  let total = 0;
  for (const entry of new AdmZip(zipPath).getEntries()) {
    if (entry.isDirectory) continue;
    const parts = entry.entryName.split(/[\\/]/).filter(Boolean);
    if (!parts.length || parts.some((p) => p === '..' || p.includes(':'))) continue;
    const target = path.join(root, ...parts);
    if (!isInside(root, target)) continue;
    const key = target.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Bits de tipo Unix en el atributo externo: 0o120000 = enlace simbólico.
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue;
    if (shouldWrite && !shouldWrite(target)) continue;

    const declared = entry.header.size;
    if (total + declared > maxBytes) throw new Error('el archivo comprimido es demasiado grande');
    const data = entry.getData();
    total += data.length;
    if (data.length !== declared || total > maxBytes) throw new Error('el archivo comprimido está dañado');

    await fsp.mkdir(path.dirname(target), { recursive: true });
    // Si en el camino hay un enlace simbólico (puesto por otro programa), no se escribe a través de él.
    const real = await fsp.realpath(path.dirname(target));
    if (!sameDir(realRoot, real) && !isInside(realRoot, real)) continue;
    const existing = await fsp.lstat(target).catch(() => null);
    if (existing && !existing.isFile()) continue;
    await fsp.writeFile(target, data, { flag: 'w' });
  }
}

module.exports = {
  USER_AGENT,
  sha1File,
  readJson,
  fetchText,
  fetchJson,
  downloadFile,
  pool,
  isSafeFileName,
  isInside,
  safeExtract
};
