const fs = require('fs');
const os = require('os');
const path = require('path');
const { userDataDir } = require('./paths');
const { readJson } = require('./download');

const file = path.join(userDataDir, 'settings.json');

const USERNAME_RE = /^[A-Za-z0-9_]{0,16}$/;
const MOD_ID_RE = /^[A-Za-z0-9._+-]{1,128}$/;
const MIN_RAM = 2048;
const MAX_RAM = Math.max(16384, Math.floor(os.totalmem() / 1024 / 1024));

const DEFAULTS = {
  username: '',
  ramMb: 6144, // el modpack tiene más de 130 mods
  optional: {}, // id del mod opcional -> true/false (elección propia del jugador)
  optionalReset: null // último reinicio de configuración del servidor ya aplicado a los opcionales
};

// Solo se guardan las claves conocidas y con valores válidos: lo que llega de la ventana
// (o de un settings.json editado a mano) nunca se usa tal cual.
function sanitize(partial, base) {
  const out = { ...base };
  if (!partial || typeof partial !== 'object') return out;
  if (typeof partial.username === 'string' && USERNAME_RE.test(partial.username)) {
    out.username = partial.username;
  }
  const ram = Number(partial.ramMb);
  if (Number.isInteger(ram)) out.ramMb = Math.min(Math.max(ram, MIN_RAM), MAX_RAM);
  if (partial.optional && typeof partial.optional === 'object' && !Array.isArray(partial.optional)) {
    const optional = Object.create(null);
    for (const [id, on] of Object.entries(partial.optional).slice(0, 500)) {
      if (MOD_ID_RE.test(id) && typeof on === 'boolean') optional[id] = on;
    }
    out.optional = { ...optional };
  }
  if (partial.optionalReset === null || (Number.isInteger(partial.optionalReset) && partial.optionalReset >= 0)) {
    out.optionalReset = partial.optionalReset;
  }
  return out;
}

let current = sanitize(readJson(file), DEFAULTS);

function get() {
  return current;
}

function set(partial) {
  current = sanitize(partial, current);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(current, null, 2));
  return current;
}

// Los mods opcionales funcionan como los controles: lo que el servidor tenga encendido o apagado
// es solo el valor inicial. La primera vez que el launcher ve un mod opcional guarda ese valor
// como elección del jugador, así que si después el administrador cambia el predeterminado,
// a los jugadores que ya lo tenían no les cambia nada (solo a los nuevos).
// Si el administrador pide reiniciar los mods opcionales (manifest.resets.opcionales sube), se
// borran las elecciones y se vuelven a tomar las predeterminadas del servidor, una vez por reinicio.
function adoptOptionalDefaults(manifest) {
  const legacy = Number.isInteger(manifest.resetVersion) ? manifest.resetVersion : 0;
  const resetVersion = Number.isInteger(manifest.resets?.opcionales) ? manifest.resets.opcionales : legacy;
  const prevReset = current.optionalReset;
  const reset = Number.isInteger(prevReset) && resetVersion > prevReset;
  const choices = reset ? {} : { ...current.optional };
  let changed = reset || !Number.isInteger(prevReset);
  for (const mod of manifest.optional || []) {
    if (!mod || !MOD_ID_RE.test(mod.id) || typeof choices[mod.id] === 'boolean') continue;
    choices[mod.id] = !!mod.default;
    changed = true;
  }
  if (changed) set({ optional: choices, optionalReset: Math.max(resetVersion, Number.isInteger(prevReset) ? prevReset : 0) });
  return { reset };
}

module.exports = { get, set, adoptOptionalDefaults };
