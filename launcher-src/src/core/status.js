const net = require('net');
const dns = require('dns').promises;

// Consulta el estado de un servidor de Minecraft con el mismo protocolo que usa la lista de
// servidores del juego ("Server List Ping"). Devuelve jugadores conectados y máximo.

function varInt(value) {
  const bytes = [];
  do {
    let b = value & 0x7f;
    value >>>= 7;
    if (value !== 0) b |= 0x80;
    bytes.push(b);
  } while (value !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buf, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (true) {
    if (pos >= buf.length) return null;
    const b = buf[pos++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, size: pos - offset };
    shift += 7;
    if (shift > 35) throw new Error('VarInt demasiado grande');
  }
}

function packet(id, payload) {
  const body = Buffer.concat([varInt(id), payload]);
  return Buffer.concat([varInt(body.length), body]);
}

async function resolve(address) {
  let [host, port] = address.trim().split(':');
  port = Number(port) || 25565;
  if (!address.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    // Registro SRV (_minecraft._tcp.dominio), igual que hace el juego.
    try {
      const [srv] = await dns.resolveSrv(`_minecraft._tcp.${host}`);
      if (srv) return { host: srv.name, port: srv.port, original: host };
    } catch {
      /* sin SRV */
    }
  }
  return { host, port, original: host };
}

async function ping(address, timeoutMs = 5000) {
  const { host, port, original } = await resolve(address);
  return new Promise((resolvePromise, reject) => {
    const socket = net.createConnection({ host, port });
    let data = Buffer.alloc(0);
    const fail = (err) => {
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(timeoutMs, () => fail(new Error('tiempo de espera agotado')));
    socket.on('error', fail);

    socket.on('connect', () => {
      const hostBuf = Buffer.from(original, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port);
      const handshake = packet(0x00, Buffer.concat([varInt(767), varInt(hostBuf.length), hostBuf, portBuf, varInt(1)]));
      socket.write(Buffer.concat([handshake, packet(0x00, Buffer.alloc(0))]));
    });

    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      // Una respuesta de estado normal pesa pocos KB: un servidor que manda más se corta.
      if (data.length > 256 * 1024) return fail(new Error('respuesta demasiado grande'));
      try {
        const len = readVarInt(data, 0);
        if (!len || data.length < len.size + len.value) return; // falta llegar más
        let offset = len.size;
        const id = readVarInt(data, offset);
        offset += id.size;
        const strLen = readVarInt(data, offset);
        offset += strLen.size;
        const json = JSON.parse(data.slice(offset, offset + strLen.value).toString('utf8'));
        socket.destroy();
        resolvePromise({
          online: true,
          players: json.players?.online ?? 0,
          max: json.players?.max ?? 0
        });
      } catch (err) {
        fail(err);
      }
    });
  });
}

async function getStatus(address) {
  if (!address) return { configured: false };
  try {
    return { configured: true, ...(await ping(address)) };
  } catch {
    return { configured: true, online: false };
  }
}

module.exports = { getStatus };
