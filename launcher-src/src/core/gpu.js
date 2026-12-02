const path = require('path');
const { execFile } = require('child_process');

// En notebooks con dos placas (integrada + NVIDIA/AMD), Windows suele abrir Java con la integrada.
// Esto escribe lo mismo que "Configuración › Pantalla › Gráficos › Alto rendimiento" para el javaw.exe
// del juego. Va en HKCU (no pide administrador). En una PC con una sola placa no cambia nada:
// Windows usa la única que hay. Si el jugador ya eligió algo para ese javaw.exe, se respeta.
const KEY = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';

function reg(args) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 5000 }, (err) => resolve(!err));
  });
}

async function preferDedicatedGpu(javaPath) {
  if (process.platform !== 'win32' || !javaPath) return;
  try {
    const exists = await reg(['query', KEY, '/v', javaPath]);
    if (exists) return;
    await reg(['add', KEY, '/v', javaPath, '/t', 'REG_SZ', '/d', 'GpuPreference=2;', '/f']);
  } catch {
    // Si falla, el juego se abre igual con la placa que elija Windows.
  }
}

module.exports = { preferDedicatedGpu };
