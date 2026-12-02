const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { app } = require('electron');
const { downloadFile } = require('./download');
const { isNewer } = require('./version');

/**
 * Si el manifest trae una versión más nueva del launcher, descarga el instalador,
 * lo ejecuta en silencio (se reinstala y vuelve a abrir el launcher) y cierra este.
 * Devuelve true si se está actualizando.
 */
async function updateLauncherIfNeeded(manifest, report) {
  const info = manifest.launcher;
  // shortcut: el instalador publicado es solo para Windows; en Mac se baja el .dmg nuevo a mano.
  if (process.platform !== 'win32') return false;
  if (!info || !info.url || !info.version || !app.isPackaged) return false;
  if (!isNewer(info.version, app.getVersion())) return false;

  report(`Actualizando el launcher a la versión ${info.version}...`, 0);
  // Carpeta temporal con nombre al azar: otro programa no puede adivinarla y dejar ahí un .exe.
  const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'apokelipsis-'));
  const installer = path.join(dir, 'Instalar Apokelipsis.exe');
  let done = 0;
  await downloadFile(info.url, installer, {
    sha1: info.sha1,
    sha256: info.sha256,
    sha512: info.sha512,
    size: info.size,
    onBytes: (n) => {
      done += n;
      if (info.size) report(null, done / info.size);
    }
  });

  report('Instalando la nueva versión...', null);
  // /S = sin ventanas; --force-run = abrir el launcher al terminar.
  spawn(installer, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
  setTimeout(() => app.quit(), 500);
  return true;
}

module.exports = { updateLauncherIfNeeded, isNewer };
