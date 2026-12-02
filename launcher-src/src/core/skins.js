const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { nativeImage } = require('electron');
const { gameDir, userDataDir } = require('./paths');
const { USER_AGENT } = require('./download');

const customSkinFile = path.join(userDataDir, 'custom-skin.png');
// CustomSkinLoader (mod de cliente) carga las skins locales desde aquí.
const localSkinDir = path.join(gameDir, 'CustomSkinLoader', 'LocalSkin', 'skins');

const MAX_SKIN_BYTES = 1024 * 1024; // una skin de 64x64 pesa unos pocos KB

// Caché en disco: así la skin aparece al instante al abrir el launcher o al volver a
// escribir un nombre ya buscado, sin esperar a los tres pedidos seguidos a Mojang.
const cacheFile = path.join(userDataDir, 'skin-cache.json');
const FRESH_MS = 6 * 60 * 60 * 1000; // pasado esto se vuelve a preguntar a Mojang
const MAX_ENTRIES = 40;
const REQUEST_TIMEOUT_MS = 6000;
let diskCache = null;
const pending = new Map(); // búsquedas en curso, para no repetirlas

function loadCache() {
  if (diskCache) return diskCache;
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    diskCache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    diskCache = {};
  }
  return diskCache;
}

function saveCache() {
  const entries = Object.entries(diskCache).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
  diskCache = Object.fromEntries(entries);
  fsp.writeFile(cacheFile, JSON.stringify(diskCache)).catch(() => {});
}

// Lo último que se supo de ese nombre (aunque sea viejo), o null.
function cachedLookup(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(name)) return null;
  const entry = loadCache()[name.toLowerCase()];
  return entry && entry.result ? entry.result : null;
}

function toDataUrl(buffer) {
  return 'data:image/png;base64,' + Buffer.from(buffer).toString('base64');
}

// Si el nombre pertenece a una cuenta premium, devuelve su skin.
async function lookupPremium(name) {
  const key = name.toLowerCase();
  const entry = loadCache()[key];
  if (entry && Date.now() - entry.at < FRESH_MS) return entry.result;
  if (pending.has(key)) return pending.get(key);

  const job = fetchPremium(name)
    .then((result) => {
      diskCache[key] = { at: Date.now(), result };
      saveCache();
      return result;
    })
    .catch((err) => {
      // Sin internet o Mojang lento/limitando: mejor la skin conocida que ninguna.
      if (entry) return entry.result;
      throw err;
    })
    .finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

async function fetchPremium(name) {
  const headers = { 'User-Agent': USER_AGENT };
  const opts = () => ({ headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const profileRes = await fetch(
    `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`,
    opts()
  );
  if (profileRes.status === 204 || profileRes.status === 404) {
    return { premium: false };
  }
  if (!profileRes.ok) throw new Error(`Mojang respondió ${profileRes.status}`);
  const { id } = await profileRes.json();
  if (!/^[0-9a-f]{32}$/i.test(id || '')) throw new Error('Mojang devolvió un perfil no válido');

  const sessionRes = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`, opts());
  if (!sessionRes.ok) throw new Error(`Mojang respondió ${sessionRes.status}`);
  const session = await sessionRes.json();
  const prop = (session.properties || []).find((p) => p.name === 'textures');
  const textures = prop ? JSON.parse(Buffer.from(prop.value, 'base64').toString('utf8')).textures : {};

  let result = { premium: true, name: session.name, skin: null, slim: false };
  if (textures.SKIN && typeof textures.SKIN.url === 'string') {
    // Las skins oficiales solo se sirven desde textures.minecraft.net; cualquier otra URL se ignora.
    const skinUrl = new URL(textures.SKIN.url.replace(/^http:\/\//, 'https://'));
    if (skinUrl.protocol !== 'https:' || skinUrl.hostname !== 'textures.minecraft.net') {
      throw new Error('la skin premium viene de un sitio inesperado');
    }
    const img = await fetch(skinUrl, opts());
    if (!img.ok) throw new Error(`Mojang respondió ${img.status}`);
    const buffer = await img.arrayBuffer();
    if (buffer.byteLength > MAX_SKIN_BYTES) throw new Error('la skin premium es demasiado grande');
    result.skin = toDataUrl(buffer);
    result.slim = textures.SKIN.metadata?.model === 'slim';
  }
  return result;
}

function readCustom() {
  return fs.existsSync(customSkinFile) ? toDataUrl(fs.readFileSync(customSkinFile)) : null;
}

async function setCustom(sourcePath) {
  const st = await fsp.stat(sourcePath);
  if (!st.isFile() || st.size > MAX_SKIN_BYTES) throw new Error('El archivo elegido no es una skin válida');
  const { width, height } = nativeImage.createFromPath(sourcePath).getSize();
  if (width !== 64 || (height !== 64 && height !== 32)) {
    throw new Error(`La skin debe medir 64x64 o 64x32 píxeles (la elegida mide ${width}x${height})`);
  }
  await fsp.mkdir(path.dirname(customSkinFile), { recursive: true });
  await fsp.copyFile(sourcePath, customSkinFile);
  return readCustom();
}

async function clearCustom() {
  await fsp.rm(customSkinFile, { force: true });
}

// Antes de lanzar el juego: copia la skin propia para el nombre elegido, o la quita
// para que CustomSkinLoader use la skin premium (si la hay).
async function applyForGame(username) {
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) throw new Error('nombre de jugador no válido');
  const target = path.join(localSkinDir, `${username}.png`);
  if (fs.existsSync(customSkinFile)) {
    await fsp.mkdir(localSkinDir, { recursive: true });
    await fsp.copyFile(customSkinFile, target);
  } else {
    await fsp.rm(target, { force: true });
  }
}

module.exports = { lookupPremium, cachedLookup,readCustom, setCustom, clearCustom, applyForGame };
