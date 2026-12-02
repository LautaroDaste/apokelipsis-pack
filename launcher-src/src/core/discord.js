const net = require('net');
const { config } = require('./paths');

// Estado en Discord ("Jugando a Apokélipsis SMP"). Habla directo con la app de Discord por su
// tubería local (el mismo protocolo que usan los juegos), sin librerías extra. Si Discord no
// está abierto, no pasa nada: se reintenta cada 15 s en silencio.

const CLIENT_ID = typeof config.discordClientId === 'string' && /^\d{17,20}$/.test(config.discordClientId)
  ? config.discordClientId
  : null;
const IMAGE = config.discordImage || 'logo';

const STATES = {
  launcher: 'En el launcher',
  menu: 'En el menú',
  server: 'En el server',
  solo: 'En un mundo propio'
};

let sock = null;
let ready = false;
let buffer = Buffer.alloc(0);
let retry = null;
let current = null; // { state, since }
let nonce = 0;

function frame(op, data) {
  const json = Buffer.from(JSON.stringify(data), 'utf8');
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(json.length, 4);
  return Buffer.concat([head, json]);
}

function write(op, data) {
  if (sock && !sock.destroyed) sock.write(frame(op, data));
}

function pushActivity() {
  if (!ready || !current) return;
  write(1, {
    cmd: 'SET_ACTIVITY',
    nonce: String(++nonce),
    args: {
      pid: process.pid,
      activity: {
        state: STATES[current.state],
        timestamps: { start: current.since },
        assets: { large_image: IMAGE, large_text: 'Apokélipsis SMP' },
        instance: false
      }
    }
  });
}

function scheduleRetry() {
  ready = false;
  if (sock) sock.destroy();
  sock = null;
  if (!retry) retry = setTimeout(() => ((retry = null), connect(0)), 15000);
}

// Discord abre discord-ipc-0, y si está ocupado (dos Discord, PTB, Canary) -1, -2...
function connect(i) {
  if (!CLIENT_ID || sock) return;
  // En Mac Discord abre un socket en la carpeta temporal del usuario.
  const ipc = process.platform === 'win32' ? `\\\\?\\pipe\\discord-ipc-${i}` : `${process.env.TMPDIR || '/tmp/'}/discord-ipc-${i}`.replace(/\/+/g, '/');
  const s = net.createConnection(ipc);
  sock = s;
  buffer = Buffer.alloc(0);
  s.once('connect', () => write(0, { v: 1, client_id: CLIENT_ID }));
  s.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const op = buffer.readInt32LE(0);
      const len = buffer.readInt32LE(4);
      if (buffer.length < 8 + len) break;
      let msg = null;
      try {
        msg = JSON.parse(buffer.subarray(8, 8 + len).toString('utf8'));
      } catch {}
      buffer = buffer.subarray(8 + len);
      if (op === 3) write(4, msg); // ping → pong
      else if (op === 2) return scheduleRetry(); // Discord cerró la conexión
      else if (msg && msg.evt === 'READY') {
        ready = true;
        pushActivity();
      }
    }
  });
  s.on('error', () => {
    if (sock !== s) return;
    sock = null;
    if (!ready && i < 9) connect(i + 1);
    else scheduleRetry();
  });
  s.on('close', () => {
    if (sock === s) scheduleRetry();
  });
  s.unref();
}

function setState(state) {
  if (!STATES[state]) return;
  // El contador "hace X min" se reinicia al cambiar de lugar (launcher → menú → server).
  if (current && current.state === state) return;
  current = { state, since: Date.now() };
  if (!sock) connect(0);
  pushActivity();
}

// Lee el log de Minecraft línea por línea para saber dónde está el jugador.
function fromGameLog(line) {
  if (/Connecting to (?!voice)\S+, \d+/.test(line)) setState('server');
  else if (/Starting integrated minecraft server/.test(line)) setState('solo');
  else if (/\[voicechat\] Disconnecting voicechat|Marked data stale on disconnect|lost connection: /.test(line)) {
    if (current && current.state !== 'menu') setState('menu');
  }
}

function stop() {
  if (retry) clearTimeout(retry);
  retry = null;
  if (ready) write(1, { cmd: 'SET_ACTIVITY', nonce: String(++nonce), args: { pid: process.pid } });
  ready = false;
  if (sock) sock.end();
  sock = null;
}

module.exports = { setState, fromGameLog, stop };
