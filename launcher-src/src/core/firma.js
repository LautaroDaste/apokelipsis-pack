const crypto = require('crypto');

// Claves públicas de los administradores de Apokelipsis. La lista de mods (manifest.json) se firma
// con una clave privada que existe solo en la PC de cada administrador. Si alguien sube una lista
// falsa a GitHub, la firma no coincide con ninguna y el launcher la rechaza.
// Para sumar a otro administrador: genera su clave en el panel de control (pestaña Administradores),
// pega aquí la clave pública que muestra y publica una versión nueva del launcher.
const PUBLIC_KEYS = [
  // Dueño del servidor
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAXxC7hKv200b/OPPbVTz9JjRlMMLBZU2UbVDMLcRrlk=
-----END PUBLIC KEY-----`,
  // Segundo administrador
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA7UFmwiqnxxVPICYUZBscxXA9nrtnwkOFFNfPTbpTgIo=
-----END PUBLIC KEY-----`,
  // Dueño del servidor (segundo ordenador)
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAErRTRcI6vkkJj2JK9fqnlg876leO9XrcfhuMvX+Ccy0=
-----END PUBLIC KEY-----`
];

function isSigned(text, signatureBase64) {
  try {
    const signature = Buffer.from(String(signatureBase64).trim(), 'base64');
    const data = Buffer.from(text, 'utf8');
    return PUBLIC_KEYS.some((key) => crypto.verify(null, data, key, signature));
  } catch {
    return false;
  }
}

module.exports = { isSigned };
