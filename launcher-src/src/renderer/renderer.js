const api = window.apokelipsis;
const $ = (id) => document.getElementById(id);

const els = {
  homeView: $('homeView'),
  modsView: $('modsView'),
  openMods: $('openMods'),
  closeMods: $('closeMods'),
  modList: $('modList'),
  settings: $('settings'),
  openSettings: $('openSettings'),
  closeSettings: $('closeSettings'),
  ram: $('ram'),
  ramValue: $('ramValue'),
  ramHint: $('ramHint'),
  openFolder: $('openFolder'),
  clearSkin: $('clearSkin'),
  skinButton: $('skinButton'),
  head: $('head'),
  skinNote: $('skinNote'),
  username: $('username'),
  usernameHint: $('usernameHint'),
  play: $('play'),
  statusText: $('statusText'),
  progress: $('progress'),
  progressFill: $('progressFill')
};

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

let optional = [];
let choices = {};
let busy = false;
let customSkin = null;
let premium = null;
let lookupTimer = null;
let lookupSeq = 0;

function cleanError(err) {
  return String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/* ---------------- Estado / progreso ---------------- */

function setStatus(text, { error = false } = {}) {
  els.statusText.textContent = text;
  els.statusText.classList.toggle('error', error);
}

function setProgress(fraction) {
  if (fraction === null || fraction === undefined) {
    els.progress.classList.add('indeterminate');
    els.progressFill.style.width = '';
  } else {
    els.progress.classList.remove('indeterminate');
    els.progressFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
  }
}

function setBusy(value) {
  busy = value;
  els.play.disabled = value;
  els.skinButton.disabled = value;
  els.modList.querySelectorAll('button').forEach((b) => (b.disabled = value));
  if (!value) setProgress(0);
}

api.onProgress(({ text, fraction }) => {
  if (text) setStatus(text);
  setProgress(fraction);
});

api.onGameError(({ code }) => {
  setStatus(`Minecraft se cerró con un error (código ${code}). Revisa logs/launcher.log en los archivos locales.`, { error: true });
});

/* ---------------- Cabeza de la skin ---------------- */

// Cara de Steve (8x8) para cuando no hay skin.
const STEVE = [
  'HHHHHHHH',
  'HHHHHHHH',
  'HSSSSSSH',
  'SSSSSSSS',
  'SWESSEWS',
  'SSSNNSSS',
  'SSMSSMSS',
  'SSMMMMSS'
];
const STEVE_COLORS = { H: '#3b2a14', S: '#b98a6c', W: '#ffffff', E: '#4c3d8f', N: '#7a4e3a', M: '#6a4030' };

function drawHead(dataUrl) {
  const ctx = els.head.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, 8, 8);
  if (!dataUrl) {
    STEVE.forEach((row, y) =>
      [...row].forEach((c, x) => {
        ctx.fillStyle = STEVE_COLORS[c];
        ctx.fillRect(x, y, 1, 1);
      })
    );
    return;
  }
  const img = new Image();
  img.onload = () => {
    ctx.clearRect(0, 0, 8, 8);
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8); // cara
    ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8); // capa del pelo/sombrero
  };
  img.src = dataUrl;
}

function refreshSkin() {
  if (customSkin) {
    drawHead(customSkin);
    els.skinNote.textContent = 'Skin propia';
  } else if (premium?.skin) {
    drawHead(premium.skin);
    els.skinNote.textContent = 'Skin premium';
  } else {
    drawHead(null);
    els.skinNote.textContent = 'Skin por defecto';
  }
  els.clearSkin.hidden = !customSkin;
}

function setUsernameHint(text, kind) {
  els.usernameHint.textContent = text || ' ';
  els.usernameHint.className = 'hint' + (kind ? ` ${kind}` : '');
}

// Resultados ya conocidos en esta sesión: al volver a escribir un nombre se muestran al instante.
const knownSkins = new Map();

function applyLookup(result) {
  premium = result.premium ? result : null;
  setUsernameHint(result.premium ? 'Cuenta premium: se usa su skin' : '', result.premium ? 'ok' : '');
  refreshSkin();
}

async function lookupUsername(name) {
  const seq = ++lookupSeq;
  const result = await api.lookupSkin(name);
  if (!result.error) knownSkins.set(name.toLowerCase(), result);
  if (seq !== lookupSeq) return;
  applyLookup(result);
}

els.username.addEventListener('input', () => {
  const name = els.username.value.replace(/[^A-Za-z0-9_]/g, '');
  if (name !== els.username.value) els.username.value = name;
  clearTimeout(lookupTimer);
  lookupSeq++;
  premium = null;
  refreshSkin();

  if (!USERNAME_RE.test(name)) {
    setUsernameHint(name ? 'Entre 3 y 16 letras, números o _' : '', name ? 'error' : '');
    return;
  }
  setUsernameHint('');
  const known = knownSkins.get(name.toLowerCase());
  if (known) applyLookup(known);
  lookupTimer = setTimeout(() => {
    api.setSettings({ username: name });
    if (!known) lookupUsername(name);
  }, known ? 300 : 250);
});

els.username.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.play.click();
});

els.skinButton.addEventListener('click', async () => {
  try {
    const skin = await api.chooseSkin();
    if (skin) {
      customSkin = skin;
      refreshSkin();
      setStatus('Skin cargada');
    }
  } catch (err) {
    setStatus(cleanError(err), { error: true });
  }
});

els.clearSkin.addEventListener('click', async () => {
  await api.clearSkin();
  customSkin = null;
  refreshSkin();
  setStatus('Skin propia quitada');
});

/* ---------------- Configuración ---------------- */

function updateRamLabel() {
  const mb = Number(els.ram.value);
  els.ramValue.textContent = `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
  const fill = ((mb - els.ram.min) / (els.ram.max - els.ram.min)) * 100;
  els.ram.style.setProperty('--fill', `${fill}%`);
}

els.ram.addEventListener('input', updateRamLabel);
els.ram.addEventListener('change', () => api.setSettings({ ramMb: Number(els.ram.value) }));

els.openSettings.addEventListener('click', () => (els.settings.hidden = false));
els.closeSettings.addEventListener('click', () => (els.settings.hidden = true));
els.settings.addEventListener('click', (e) => {
  if (e.target === els.settings) els.settings.hidden = true;
});
els.openFolder.addEventListener('click', () =>
  api.openFolder().catch((err) => setStatus(cleanError(err), { error: true }))
);

/* ---------------- Mods opcionales ---------------- */

function showMods(show) {
  els.modsView.hidden = !show;
  els.homeView.hidden = show;
  els.openMods.hidden = show;
}
els.openMods.addEventListener('click', () => showMods(true));
els.closeMods.addEventListener('click', () => showMods(false));

const isOn = (mod) => choices[mod.id] ?? !!mod.default;

function setMod(id, on) {
  const byId = new Map(optional.map((m) => [m.id, m]));
  const visit = (modId, value) => {
    if (!byId.has(modId) || (choices[modId] === value && isOn(byId.get(modId)) === value)) return;
    choices[modId] = value;
    if (value) {
      // Encender un mod enciende también lo que necesita.
      (byId.get(modId).requires || []).forEach((dep) => visit(dep, true));
    } else {
      // Apagar un mod apaga lo que depende de él.
      optional.filter((m) => (m.requires || []).includes(modId)).forEach((m) => visit(m.id, false));
    }
  };
  visit(id, on);
  api.setSettings({ optional: choices });
  renderMods();
}

function renderMods() {
  els.modList.innerHTML = '';
  if (!optional.length) {
    els.modList.innerHTML = '<div class="empty">Todavía no hay mods opcionales.</div>';
    return;
  }
  const names = new Map(optional.map((m) => [m.id, m.name]));
  for (const mod of optional) {
    const row = document.createElement('div');
    row.className = 'mod';

    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('strong');
    name.textContent = mod.name || mod.id;
    info.appendChild(name);
    if (mod.description) {
      const desc = document.createElement('span');
      desc.textContent = mod.description;
      info.appendChild(desc);
    }
    if (mod.requires?.length) {
      const req = document.createElement('em');
      req.textContent = 'Necesita: ' + mod.requires.map((r) => names.get(r) || r).join(', ');
      info.appendChild(req);
    }

    const on = isOn(mod);
    const toggle = document.createElement('button');
    toggle.className = 'toggle' + (on ? ' on' : '');
    toggle.textContent = on ? 'Encendido' : 'Apagado';
    toggle.disabled = busy;
    toggle.addEventListener('click', () => setMod(mod.id, !on));

    row.append(info, toggle);
    els.modList.appendChild(row);
  }
}

/* ---------------- Jugar ---------------- */

els.play.addEventListener('click', async () => {
  if (busy) return;
  // Sin confirmar que el launcher y los mods están al día, el botón vuelve a comprobar en vez de jugar.
  if (!upToDate) {
    await checkUpdates();
    return;
  }
  if (!USERNAME_RE.test(els.username.value)) {
    setUsernameHint('Escribe tu nombre para jugar', 'error');
    els.username.focus();
    return;
  }
  clearTimeout(lookupTimer);
  await api.setSettings({ username: els.username.value, ramMb: Number(els.ram.value) });
  setBusy(true);
  try {
    await api.launch();
    setStatus('Abriendo Minecraft…');
  } catch (err) {
    setBusy(false);
    const msg = cleanError(err);
    if (/última versión/.test(msg)) setUpToDate(false);
    setStatus(msg, { error: true });
  }
});

let upToDate = false;
function setUpToDate(value) {
  upToDate = value;
  els.play.textContent = value ? 'JUGAR' : 'REINTENTAR';
  els.play.classList.toggle('retry', !value);
}

/* ---------------- Estado del servidor ---------------- */

async function refreshServerStatus() {
  const box = $('serverStatus');
  const text = $('serverText');
  try {
    const s = await api.serverStatus();
    box.classList.toggle('online', !!s.online);
    box.classList.toggle('offline', s.configured && !s.online);
    if (!s.configured) text.textContent = 'Servidor: próximamente';
    else if (s.online) text.textContent = `Online · ${s.players}/${s.max} jugadores`;
    else text.textContent = 'Servidor offline';
  } catch {
    text.textContent = 'Servidor: sin datos';
  }
}

/* ---------------- Inicio ---------------- */

async function checkUpdates() {
  setBusy(true);
  setStatus('Buscando actualizaciones…');
  setProgress(null);
  try {
    const info = await api.checkUpdates();
    if (info.updating) {
      // Se descarga e instala la versión nueva del launcher; se vuelve a abrir solo.
      setStatus('Actualizando el launcher, se volverá a abrir solo...');
      return;
    }
    optional = info.optional || [];
    // El launcher pudo guardar los valores iniciales de mods nuevos o aplicar un reinicio del servidor.
    if (info.choices) choices = { ...info.choices };
    renderMods();
    if (info.offline) {
      setUpToDate(false);
      setStatus(info.aviso || 'No se pudo comprobar si hay actualizaciones. Revisa tu internet y toca «Reintentar».', { error: true });
    } else {
      setUpToDate(true);
      setStatus(info.result.downloaded ? 'Actualizado. ¡Listo para jugar!' : '¡Listo para jugar!');
    }
  } catch (err) {
    setUpToDate(false);
    setStatus(cleanError(err), { error: true });
  } finally {
    setBusy(false);
  }
}

async function init() {
  const data = await api.getSettings();
  choices = { ...data.settings.optional };
  customSkin = data.customSkin;
  optional = data.optional || [];
  renderMods();

  // Máximo: memoria del equipo menos 2 GB para Windows (tope 16 GB).
  const max = Math.max(2048, Math.min(16384, Math.floor((data.totalMemMb - 2048) / 512) * 512));
  els.ram.max = max;
  els.ram.value = Math.min(data.settings.ramMb, max);
  els.ramHint.textContent = `Tu equipo tiene ${(data.totalMemMb / 1024).toFixed(1)} GB. Recomendado: 4–6 GB.`;
  updateRamLabel();

  els.username.value = data.settings.username || '';
  // La skin guardada de la última vez se muestra ya; la búsqueda de abajo la actualiza.
  if (data.savedSkin && USERNAME_RE.test(els.username.value)) applyLookup(data.savedSkin);
  else refreshSkin();
  if (USERNAME_RE.test(els.username.value)) lookupUsername(els.username.value);
  else els.username.focus();

  refreshServerStatus();
  await checkUpdates();
  // Después de actualizar ya se conoce la dirección más reciente del servidor.
  refreshServerStatus();
  setInterval(refreshServerStatus, 30000);
}

init();

/* ---------------- Sonidos de los botones ---------------- */

// Se generan con Web Audio (no hacen falta archivos). Son ráfagas muy cortas de ruido
// filtrado, como un clic de verdad: un roce apenas audible al pasar el mouse y un clic
// suave al pulsar.
(function uiSounds() {
  const CLICKABLE = 'button, input[type="range"]';
  let audio = null;
  let noise = null;
  let hovered = null;

  function setup() {
    audio = audio || new AudioContext();
    if (audio.state === 'suspended') audio.resume();
    if (!noise) {
      noise = audio.createBuffer(1, Math.round(audio.sampleRate * 0.05), audio.sampleRate);
      const data = noise.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
  }

  // Ruido filtrado con caída exponencial: freq marca el "color" del clic, decay su largo.
  function click({ freq, q, decay, volume }) {
    try {
      setup();
      const now = audio.currentTime;
      const src = audio.createBufferSource();
      src.buffer = noise;
      const filter = audio.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = freq;
      filter.Q.value = q;
      const gain = audio.createGain();
      gain.gain.setValueAtTime(volume, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + decay);
      src.connect(filter).connect(gain).connect(audio.destination);
      src.start(now);
      src.stop(now + decay + 0.01);
    } catch {
      // Sin audio no pasa nada: los sonidos son solo decoración.
    }
  }

  const hoverSound = () => click({ freq: 4200, q: 1.2, decay: 0.012, volume: 0.05 });
  const clickSound = () => {
    click({ freq: 2400, q: 1.5, decay: 0.022, volume: 0.35 });
    click({ freq: 600, q: 0.9, decay: 0.03, volume: 0.18 }); // un poco de cuerpo
  };
  // Muesca de la barra de RAM: más aguda cuanta más memoria.
  const slideSound = (fraction) => click({ freq: 1600 + fraction * 2400, q: 2.5, decay: 0.015, volume: 0.22 });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.type !== 'range') return;
    slideSound((el.value - el.min) / (el.max - el.min || 1));
  });

  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest(CLICKABLE);
    if (el === hovered) return;
    hovered = el;
    if (el && !el.disabled) hoverSound();
  });

  document.addEventListener('click', (e) => {
    const el = e.target.closest('button');
    if (el && !el.disabled) clickSound();
  }, true);
})();

/* ---------------- Fondo: Pokéballs que suben despacio ---------------- */

(function pokeballs() {
  const canvas = $('bg');
  const ctx = canvas.getContext('2d');
  const COLOR = 'rgba(214, 112, 30, 0.16)'; // naranja del fondo, un poco más oscuro
  const balls = Array.from({ length: 6 }, (_, i) => ({
    x: (i + 0.5) / 6 + (Math.random() - 0.5) * 0.08,
    y: Math.random(),
    r: 26 + Math.random() * 30,
    speed: 0.012 + Math.random() * 0.012, // fracción de la altura por segundo
    phase: Math.random() * Math.PI * 2
  }));

  function resize() {
    canvas.width = innerWidth;
    canvas.height = innerHeight;
  }
  addEventListener('resize', resize);
  resize();

  // Silueta de Pokéball: círculo con la franja y el botón recortados.
  function drawBall(x, y, r, angle) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.fillStyle = COLOR;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000'; // opaco: recorta del todo la franja y el aro del botón
    ctx.fillRect(-r, -r * 0.12, r * 2, r * 0.24);
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.36, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = COLOR;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const t = now / 1000;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const b of balls) {
      b.y -= b.speed * dt;
      if (b.y < -0.15) {
        b.y = 1.15;
        b.x = 0.05 + Math.random() * 0.9;
      }
      const x = b.x * canvas.width + Math.sin(t * 0.35 + b.phase) * 24;
      drawBall(x, b.y * canvas.height, b.r, Math.sin(t * 0.5 + b.phase) * 0.3);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
