const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { gameDir } = require('./paths');
const { downloadFile, fetchJson, safeExtract } = require('./download');

const { execFile } = require('child_process');

const isMac = process.platform === 'darwin';
const runtimeDir = path.join(gameDir, 'runtime', 'java-21');

function findJava(dir, depth = 0) {
  if (!fs.existsSync(dir) || depth > 3) return null;
  const exe = path.join(dir, 'bin', process.platform === 'win32' ? 'javaw.exe' : 'java');
  if (fs.existsSync(exe)) return exe;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const found = findJava(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

// Pide a Adoptium el último JRE 21 y su huella SHA-256 (publicada por Eclipse junto al archivo).
async function latestJre(arch) {
  const query = new URLSearchParams({
    architecture: arch,
    image_type: 'jre',
    os: isMac ? 'mac' : 'windows',
    vendor: 'eclipse'
  });
  const releases = await fetchJson(`https://api.adoptium.net/v3/assets/latest/21/hotspot?${query}`);
  const pkg = (Array.isArray(releases) ? releases : [])
    .map((r) => r?.binary?.package)
    .find((p) => p && (isMac ? /\.tar\.gz$/i : /\.zip$/i).test(p.name || '') && /^[0-9a-f]{64}$/i.test(p.checksum || ''));
  if (!pkg) throw new Error('Adoptium no devolvió un Java 21 válido');
  const host = new URL(pkg.link).hostname;
  if (!/(^|\.)github\.com$|(^|\.)adoptium\.net$/.test(host)) {
    throw new Error(`Java 21 viene de un sitio inesperado (${host})`);
  }
  return { url: pkg.link, sha256: pkg.checksum, size: pkg.size };
}

// Minecraft 1.21.1 necesita Java 21. Se descarga un JRE de Eclipse Temurin la primera vez.
async function ensureJava(report) {
  const existing = findJava(runtimeDir);
  if (existing) return existing;

  if (process.platform !== 'win32' && !isMac) return 'java'; // en Linux se usa el Java del sistema

  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const jre = await latestJre(arch);
  const zipPath = path.join(gameDir, 'runtime', 'java-21.zip');

  report('Descargando Java 21...', 0);
  let bytes = 0;
  const total = jre.size || 47_000_000;
  await downloadFile(jre.url, zipPath, {
    sha256: jre.sha256,
    size: jre.size,
    onBytes: (n) => {
      bytes += n;
      report(null, Math.min(bytes / total, 0.99));
    }
  });

  report('Instalando Java 21...', null);
  await fsp.rm(runtimeDir, { recursive: true, force: true });
  if (isMac) {
    // Adoptium solo da .tar.gz para Mac; ya se comprobó su SHA-256, así que se usa el tar del sistema.
    await fsp.mkdir(runtimeDir, { recursive: true });
    await new Promise((ok, fail) => execFile('/usr/bin/tar', ['-xzf', zipPath, '-C', runtimeDir], (e) => (e ? fail(e) : ok())));
  } else {
    await safeExtract(zipPath, runtimeDir, { maxBytes: 600 * 1024 * 1024 });
  }
  await fsp.rm(zipPath, { force: true });

  const exe = findJava(runtimeDir);
  if (!exe) throw new Error('No se encontró Java después de instalarlo');
  return exe;
}

module.exports = { ensureJava };
