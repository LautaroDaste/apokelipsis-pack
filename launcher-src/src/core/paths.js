const path = require('path');
const { app } = require('electron');
const config = require('../../launcher-config.json');

// La app se llamaba «Apokelipsis Launcher» y Electron guarda los datos (ajustes, skin, sesión)
// en una carpeta con el nombre de la app. Se fija la carpeta vieja para que los jugadores no
// pierdan nada al cambiar el nombre a «Apokélipsis SMP».
app.setPath('userData', path.join(app.getPath('appData'), 'Apokelipsis Launcher'));

// Carpeta del juego: %APPDATA%\.apokelipsis
const gameDir = path.join(app.getPath('appData'), config.gameFolder || '.apokelipsis');

module.exports = {
  config,
  gameDir,
  modsDir: path.join(gameDir, 'mods'),
  logsDir: path.join(gameDir, 'logs'),
  userDataDir: app.getPath('userData')
};
