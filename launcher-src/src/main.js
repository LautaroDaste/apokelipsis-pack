const path = require('path');
const os = require('os');
const fs = require('fs');
const { pathToFileURL, fileURLToPath } = require('url');
const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const { gameDir } = require('./core/paths');
const settings = require('./core/settings');
const sync = require('./core/sync');
const skins = require('./core/skins');
const { ensureJava } = require('./core/java');
const { preferDedicatedGpu } = require('./core/gpu');
const game = require('./core/game');
const status = require('./core/status');
const discord = require('./core/discord');
const { updateLauncherIfNeeded } = require('./core/selfupdate');

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

let win = null;
let busy = false;
let gameRunning = false;

function createWindow() {
  win = new BrowserWindow({
    width: 900,
    height: 620,
    minWidth: 760,
    minHeight: 580,
    backgroundColor: '#ffc994',
    autoHideMenuBar: true,
    title: 'APOKÉLIPSIS SMP',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      // Los sonidos de los botones suenan desde el primer hover, sin esperar a un clic.
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  // La ventana solo muestra la interfaz del launcher: no navega a otras páginas ni abre ventanas nuevas.
  win.webContents.on('will-navigate', (e, url) => {
    if (!isRendererUrl(url)) e.preventDefault();
  });
  win.webContents.on('will-redirect', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(RENDERER_FILE);
}

const RENDERER_FILE = path.join(__dirname, 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER_FILE).href;

function isRendererUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:') return false;
    return path.resolve(fileURLToPath(u)).toLowerCase() === path.resolve(RENDERER_FILE).toLowerCase();
  } catch {
    return false;
  }
}

// Solo la interfaz propia del launcher puede usar los canales IPC.
function trusted(event) {
  const frame = event.senderFrame;
  return (
    !!win &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    !!frame &&
    frame === win.webContents.mainFrame &&
    isRendererUrl(frame.url)
  );
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error('petición no autorizada');
    return listener(event, ...args);
  });
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// Envía progreso a la UI como máximo cada 80 ms (los textos nuevos siempre pasan).
let lastSent = 0;
function report(text, fraction) {
  const now = Date.now();
  if (text === null && now - lastSent < 80) return;
  lastSent = now;
  send('progress', { text, fraction });
}

async function exclusive(task) {
  if (busy) throw new Error('El launcher ya está trabajando, espera un momento');
  busy = true;
  try {
    return await task();
  } finally {
    busy = false;
  }
}

// Última comprobación correcta (lista firmada descargada y launcher al día).
let lastCheck = null;
const RECHECK_MS = 3 * 60 * 1000;

async function updatePack({ reuseRecent = false } = {}) {
  let manifest, offline, error;
  if (reuseRecent && lastCheck && Date.now() - lastCheck.at < RECHECK_MS) {
    // Se comprobó hace menos de 3 minutos (al abrir el launcher): no hace falta volver a
    // preguntar a GitHub. Los mods se revisan igual abajo (es rápido, usa la caché de huellas).
    ({ manifest } = lastCheck);
    offline = false;
  } else {
    report('Buscando actualizaciones...', null);
    ({ manifest, offline, error } = await sync.loadManifest());
  }
  if (!offline && !(lastCheck && lastCheck.manifest === manifest) && (await updateLauncherIfNeeded(manifest, report))) {
    // El launcher se está reinstalando solo; esta ventana se cierra enseguida.
    return { manifest, offline, error, result: { downloaded: 0, removed: 0 }, updating: true };
  }
  if (offline) {
    // Sin una lista verificada no se descarga nada: la guardada puede nombrar mods que ya no
    // existen en GitHub (daba "HTTP 404"). Igual no se deja jugar hasta poder comprobar.
    lastCheck = null;
    return { manifest, offline, error, result: { downloaded: 0, removed: 0 } };
  }
  settings.adoptOptionalDefaults(manifest);
  const result = await sync.installMods(manifest, settings.get().optional, report);
  await sync.installFiles(manifest, report);
  await sync.removeFiles(manifest);
  await sync.applyInitial(manifest, report);
  await sync.writeServerConfig(manifest);
  lastCheck = offline ? null : { at: lastCheck?.manifest === manifest ? lastCheck.at : Date.now(), manifest };
  return { manifest, offline, error, result };
}

// Mensaje para cuando no se pudo confirmar que el launcher y los mods están en su última versión.
function sinComprobar(error) {
  const detalle = /firma|más vieja/.test(error || '')
    ? 'La lista publicada no se pudo verificar.'
    : 'No hay conexión con el servidor de actualizaciones.';
  return `${detalle} Para jugar hace falta tener la última versión: revisa tu internet y toca «Reintentar».`;
}

function packInfo(manifest) {
  return manifest
    ? {
        packVersion: manifest.packVersion || null,
        minecraft: manifest.minecraft,
        optional: manifest.optional,
        serverAddress: manifest.server.address || ''
      }
    : { packVersion: null, minecraft: null, optional: [], serverAddress: '' };
}

handle('settings:get', () => ({
  settings: settings.get(),
  totalMemMb: Math.floor(os.totalmem() / 1024 / 1024),
  customSkin: skins.readCustom(),
  savedSkin: skins.cachedLookup(settings.get().username),
  ...packInfo(sync.cachedManifest())
}));

handle('settings:set', (_e, partial) => settings.set(partial));

handle('update:check', () =>
  exclusive(async () => {
    const { manifest, offline, error, result, updating } = await updatePack();
    if (!updating) report(null, 1);
    return {
      ...packInfo(manifest),
      choices: settings.get().optional,
      offline,
      error,
      aviso: offline ? sinComprobar(error) : null,
      result,
      updating: !!updating
    };
  })
);

handle('server:status', () => {
  const manifest = sync.cachedManifest();
  return status.getStatus(manifest?.server?.address || '');
});

handle('skin:lookup', async (_e, name) => {
  if (!USERNAME_RE.test(name)) return { premium: false };
  try {
    return await skins.lookupPremium(name);
  } catch (err) {
    return { premium: false, error: err.message };
  }
});

handle('skin:choose', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Elige tu skin',
    filters: [{ name: 'Skin de Minecraft (PNG)', extensions: ['png'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return null;
  return skins.setCustom(filePaths[0]);
});

handle('skin:clear', () => skins.clearCustom());

handle('folder:open', async () => {
  fs.mkdirSync(gameDir, { recursive: true });
  const err = await shell.openPath(gameDir);
  if (err) throw new Error(err);
});

handle('game:launch', () =>
  exclusive(async () => {
    if (gameRunning) throw new Error('Minecraft ya se está ejecutando');
    const { username, ramMb } = settings.get();
    if (!USERNAME_RE.test(username)) {
      throw new Error('El nombre debe tener entre 3 y 16 caracteres (letras, números o _)');
    }

    const { manifest, updating, offline, error } = await updatePack({ reuseRecent: true });
    if (updating) return; // el launcher se está actualizando y se vuelve a abrir solo
    // Solo se juega con el launcher y el pack al día: si no se pudo comprobar, no se abre el juego.
    if (offline) throw new Error(sinComprobar(error));
    await sync.applyPreset(manifest, report);
    await skins.applyForGame(username);
    const javaPath = await ensureJava(report);
    await preferDedicatedGpu(javaPath);

    await game.launch({
      username,
      ramMb,
      manifest,
      javaPath,
      report,
      // Cuando aparece la ventana del juego, el launcher se cierra
      // (el proceso sigue en segundo plano hasta que se cierre Minecraft).
      onLine: discord.fromGameLog,
      onStarted: () => {
        discord.setState('menu');
        if (win && !win.isDestroyed()) win.destroy();
        win = null;
      },
      onClose: (code) => {
        gameRunning = false;
        if (code === 0 || code === null) {
          discord.stop();
          app.quit();
          return;
        }
        // Si el juego falló, vuelve a abrir el launcher con el error.
        discord.setState('launcher');
        if (!win) createWindow();
        win.webContents.once('did-finish-load', () => send('game:error', { code }));
      }
    });
    gameRunning = true;
  })
);

// Nada dentro del launcher puede pedir cámara, micrófono, notificaciones, etc.,
// ni crear <webview> o ventanas extra.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  createWindow();
  discord.setState('launcher');
});
app.on('before-quit', () => discord.stop());
app.on('window-all-closed', () => {
  if (!gameRunning) app.quit();
});
