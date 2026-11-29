#!/usr/bin/env node
// Genera manifest.json a partir de:
//   pack.json      -> versión de Minecraft/Fabric, datos del servidor, URL base del repo
//                     y "clientMods": slugs de Modrinth obligatorios solo en el cliente
//   mods/          -> los mods del modpack. Se clasifican solos:
//                       - solo servidor  -> no se instalan en los jugadores
//                       - solo cliente   -> opcionales (el jugador puede apagarlos), salvo que
//                                           un mod obligatorio los necesite o estén en "requiredClient"
//                       - ambos lados    -> obligatorios
//   optional.json  -> mods opcionales extra fuera del modpack (normalmente vacío)
//
// Los mods que existen en Modrinth se descargan desde Modrinth; el resto desde tu repo (baseUrl).
// Uso: node generate-manifest.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { modInfo } = require('./modinfo');

// Partes de la configuración que el administrador puede reiniciar por separado.
const RESET_PARTS = ['opcionales', 'opciones', 'controles', 'configs', 'packs'];

const ROOT = __dirname;
const UA = 'apokelipsis-pack-tool/1.0';
const MODRINTH = 'https://api.modrinth.com/v2';

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^﻿/, ''));
const sha1 = (file) => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
// SHA-512: la huella fuerte que comprueban los launchers nuevos (SHA-1 queda para los viejos).
const sha512 = (file) => crypto.createHash('sha512').update(fs.readFileSync(file)).digest('hex');
// Cambia cuando la lista gana campos nuevos, para que se vuelva a generar y firmar.
const MANIFEST_FORMAT = 2;
const jarsIn = (dir) =>
  fs.existsSync(path.join(ROOT, dir))
    ? fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.jar')).sort()
    : [];

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  if (!res.ok) throw new Error(`Modrinth respondió ${res.status} para ${url}`);
  return res.json();
}

// Describe jars locales y busca en Modrinth cuáles están publicados allí (por sha1).
async function describeLocal(dir, baseUrl) {
  const entries = jarsIn(dir).map((file) => {
    const full = path.join(ROOT, dir, file);
    return { file, sha1: sha1(full), sha512: sha512(full), size: fs.statSync(full).size };
  });
  let found = {};
  if (entries.length) {
    found = await api(`${MODRINTH}/version_files`, {
      method: 'POST',
      body: JSON.stringify({ hashes: entries.map((e) => e.sha1), algorithm: 'sha1' })
    });
  }
  return entries.map((e) => {
    const version = found[e.sha1];
    const remote = version?.files.find((f) => f.hashes.sha1 === e.sha1);
    return {
      ...e,
      url: remote ? remote.url : `${baseUrl}/${dir}/${encodeURIComponent(e.file)}`,
      projectId: version?.project_id,
      deps: (version?.dependencies || [])
        .filter((d) => d.dependency_type === 'required' && d.project_id)
        .map((d) => d.project_id)
    };
  });
}

async function resolveModrinth(slug, pack) {
  const params = new URLSearchParams({
    loaders: JSON.stringify(['fabric']),
    game_versions: JSON.stringify([pack.minecraft])
  });
  const versions = await api(`${MODRINTH}/project/${slug}/version?${params}`);
  // Siempre la más nueva (aunque sea beta): así las versiones de mods relacionados
  // (por ejemplo Iris y Sodium) coinciden entre sí.
  const version = versions[0];
  if (!version) throw new Error(`"${slug}" no tiene versión para Fabric ${pack.minecraft}`);
  const file = version.files.find((f) => f.primary) || version.files[0];
  return {
    file: file.filename,
    url: file.url,
    sha1: file.hashes.sha1,
    sha512: file.hashes.sha512,
    size: file.size,
    projectId: version.project_id,
    deps: version.dependencies
      .filter((d) => d.dependency_type === 'required' && d.project_id)
      .map((d) => d.project_id)
  };
}

// La clave privada vive FUERA de OneDrive (C:\Users\<tú>\apokelipsis-firma\clave-privada.pem), para
// que no se suba a la nube junto con esta carpeta. APOKELIPSIS_CLAVE permite indicar otra ruta.
const KEY_DIR = path.join(require('os').homedir(), 'apokelipsis-firma');

function findKey() {
  const candidates = [process.env.APOKELIPSIS_CLAVE, path.join(KEY_DIR, 'clave-privada.pem')].filter(Boolean);
  const found = candidates.find((f) => fs.existsSync(f));
  if (found) return found;
  if (fs.existsSync(path.join(ROOT, 'herramientas', 'clave-privada.pem'))) {
    throw new Error('La clave de firma está en "herramientas", dentro de OneDrive. Muévela a '
      + `${KEY_DIR} (y borra la copia de OneDrive y de su papelera).`);
  }
  throw new Error(`Falta la clave de firma (${path.join(KEY_DIR, 'clave-privada.pem')}). `
    + 'Sin ella los launchers no aceptan la lista. Cópiala desde tu respaldo (pendrive) a esa carpeta.');
}

async function main() {
  // Se busca la clave antes de tocar nada: sin ella no se puede firmar la lista.
  const keyFile = findKey();
  const pack = readJson('pack.json');
  const baseUrl = pack.baseUrl.replace(/\/$/, '');
  const optionalDefs = fs.existsSync(path.join(ROOT, 'optional.json')) ? readJson('optional.json') : [];

  console.log('Analizando los mods del modpack...');
  const local = await describeLocal('mods', baseUrl);

  // Lado de cada mod: el fabric.mod.json manda; si dice "*", se usa lo que indica Modrinth.
  const projectIds = [...new Set(local.map((m) => m.projectId).filter(Boolean))];
  const projects = projectIds.length
    ? await api(`${MODRINTH}/projects?ids=${encodeURIComponent(JSON.stringify(projectIds))}`)
    : [];
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const provider = new Map();
  // "optionalClient" en pack.json: mods que declaran ambos lados pero el jugador puede apagar.
  const optionalClient = new Set(pack.optionalClient || []);
  for (const m of local) {
    m.info = modInfo(path.join(ROOT, 'mods', m.file));
    const p = projectById.get(m.projectId);
    const env = m.info?.environment || '*';
    m.side = optionalClient.has(m.info?.id) || env === 'client' ? 'client'
      : env === 'server' ? 'server'
      : p?.client_side === 'unsupported' ? 'server'
      : p?.server_side === 'unsupported' ? 'client'
      : 'both';
    m.title = p?.title || m.info?.name || m.file;
    m.text = (p?.description || m.info?.description || '').trim();
    if (m.info) [m.info.id, ...m.info.provides].forEach((id) => provider.set(id, m));
  }
  const depsOf = (m) => (m.info?.depends || []).map((id) => provider.get(id)).filter((d) => d && d !== m);
  const forced = new Set(pack.requiredClient || []);

  // 1) Los mods solo de servidor no se instalan, salvo que un mod del cliente los necesite.
  const kept = new Set(local.filter((m) => m.side !== 'server'));
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of [...kept]) for (const d of depsOf(m)) if (!kept.has(d)) { kept.add(d); changed = true; }
  }
  // 2) Obligatorios: los de ambos lados (y los forzados en pack.json), más lo que ellos necesiten.
  const required = new Set([...kept].filter((m) => m.side !== 'client' || forced.has(m.info?.id)));
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of [...required]) for (const d of depsOf(m)) if (!required.has(d)) { required.add(d); changed = true; }
  }
  // 3) Opcionales: los mods solo de cliente que nadie obligatorio necesita (por ejemplo Punchy).
  const optionalMods = [...kept].filter((m) => !required.has(m));
  const optionalId = (m) => m.info?.id || m.file;

  const mods = local.filter((m) => required.has(m));
  for (const slug of pack.clientMods || []) {
    const info = await resolveModrinth(slug, pack);
    if (!mods.some((m) => m.projectId === info.projectId)) mods.push(info);
    console.log(`  ${slug} (cliente): ${info.file}`);
  }
  // Datos de los mods opcionales (descripciones.json, por id del mod; se edita con el panel de control).
  // Cada valor puede ser solo la descripción ("texto") o { "nombre", "descripcion", "activado" }.
  // Si falta la descripción, se usa la original del mod.
  const spanishRaw = fs.existsSync(path.join(ROOT, 'descripciones.json')) ? readJson('descripciones.json') : {};
  const optMeta = (id) => {
    const v = spanishRaw[id];
    if (typeof v === 'string') return { descripcion: v };
    return v && typeof v === 'object' ? v : {};
  };
  const spanish = Object.fromEntries(Object.keys(spanishRaw).map((id) => [id, optMeta(id).descripcion]).filter(([, d]) => d));
  const optional = optionalMods
    .map((m) => ({
      id: optionalId(m),
      name: optMeta(optionalId(m)).nombre || m.title,
      description: spanish[optionalId(m)] || (m.text.length > 120 ? m.text.slice(0, 117) + '...' : m.text),
      default: optMeta(optionalId(m)).activado !== false,
      requires: depsOf(m).filter((d) => optionalMods.includes(d)).map(optionalId),
      file: m.file,
      url: m.url,
      sha1: m.sha1,
      sha512: m.sha512,
      size: m.size
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const skipped = local.filter((m) => !kept.has(m));
  console.log(`  ${mods.length} obligatorios, ${optional.length} opcionales (solo cliente), ${skipped.length} solo servidor (no se instalan)`);
  console.log('  Solo servidor: ' + skipped.map((m) => m.title).join(', '));
  console.log('  Opcionales: ' + optional.map((m) => m.name).join(', '));
  const untranslated = optional.filter((o) => !spanish[o.id]);
  if (untranslated.length) {
    console.warn('  AVISO: sin descripción en español (agrégalas en descripciones.json): ' + untranslated.map((o) => o.id).join(', '));
  }

  // Mods opcionales extra fuera del modpack (optional.json); normalmente vacío.
  const localOptional = new Map((await describeLocal('optional', baseUrl)).map((e) => [e.file, e]));
  for (const def of optionalDefs) {
    let info;
    if (def.modrinth) info = await resolveModrinth(def.modrinth, pack);
    else if (def.file && localOptional.has(def.file)) info = localOptional.get(def.file);
    else throw new Error(`El opcional "${def.id}" necesita "modrinth" o un "file" existente en optional/`);
    // Si el modpack ya lo trae como obligatorio, no tiene sentido ofrecerlo como opcional.
    if (mods.some((m) => (info.projectId && m.projectId === info.projectId) || m.file === info.file)) {
      console.log(`  ${def.name || def.id}: ya está en los obligatorios, se omite`);
      continue;
    }
    optional.push({ ...def, ...info });
    console.log(`  ${def.name || def.id}: ${info.file}`);
  }

  // Avisa de dependencias que no estén en el pack.
  const present = new Set([...mods, ...optionalMods, ...optional].map((m) => m.projectId).filter(Boolean));
  const missingDeps = [...mods, ...optional].flatMap((mod) =>
    (mod.deps || []).filter((dep) => !present.has(dep)).map((dep) => ({ mod, dep }))
  );
  if (missingDeps.length) {
    const ids = [...new Set(missingDeps.map((m) => m.dep))];
    const projects = await api(`${MODRINTH}/projects?ids=${encodeURIComponent(JSON.stringify(ids))}`);
    const names = new Map(projects.map((p) => [p.id, p.title]));
    for (const { mod, dep } of missingDeps) {
      console.warn(`  AVISO: ${mod.file} necesita "${names.get(dep) || dep}", que no está en el pack`);
    }
  }

  // Opciones de Minecraft que vienen por defecto (mismo formato que options.txt).
  const optionsFile = path.join(ROOT, 'opciones-predeterminadas.txt');
  const defaultOptions = {};
  if (fs.existsSync(optionsFile)) {
    for (const line of fs.readFileSync(optionsFile, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) defaultOptions[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }

  // Archivos extra: todo lo que haya en files/ se copia a la carpeta del juego con la misma ruta
  // (por ejemplo files/resourcepacks/x.zip -> resourcepacks/x.zip). Los que estén en Modrinth
  // (packs de texturas, shaders) se descargan desde allí.
  console.log('Analizando archivos extra...');
  const files = [];
  const walk = (dir, rel) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, relPath);
      else if (!/\.(txt|part|tmp)$/i.test(entry.name) && !/^(Thumbs\.db|desktop\.ini|\.DS_Store)$/i.test(entry.name)) {
        files.push({
          path: relPath,
          url: `${baseUrl}/files/${relPath.split('/').map(encodeURIComponent).join('/')}`,
          sha1: sha1(full),
          sha512: sha512(full),
          size: fs.statSync(full).size
        });
      }
    }
  };
  walk(path.join(ROOT, 'files'), '');
  if (files.length) {
    const found = await api(`${MODRINTH}/version_files`, {
      method: 'POST',
      body: JSON.stringify({ hashes: files.map((f) => f.sha1), algorithm: 'sha1' })
    });
    for (const f of files) {
      const remote = found[f.sha1]?.files.find((x) => x.hashes.sha1 === f.sha1);
      if (remote) f.url = remote.url;
    }
  }

  // Archivos que se sacaron del pack (pack.json "archivosQuitados": [{ path, sha1 }]): el launcher
  // los borra de la carpeta del juego solo si siguen siendo exactamente los que publicamos.
  const removeFiles = (Array.isArray(pack.archivosQuitados) ? pack.archivosQuitados : [])
    .filter((f) => f && typeof f.path === 'string' && /^[0-9a-f]{40}$/.test(f.sha1))
    .map((f) => ({ path: f.path, sha1: f.sha1 }));

  // Configuración inicial: inicial.zip se descomprime en la carpeta del juego la primera vez
  // (solo crea los archivos que falten; nunca pisa lo que el jugador ya tiene).
  let initial = null;
  const initialFile = path.join(ROOT, 'inicial.zip');
  if (fs.existsSync(initialFile)) {
    initial = { url: `${baseUrl}/inicial.zip`, sha1: sha1(initialFile), sha512: sha512(initialFile), size: fs.statSync(initialFile).size };
  }

  // Instalador del launcher (para que se actualice solo en las PCs de los jugadores).
  // El instalador vive en GitHub Releases y no se sube al repositorio, así que otros administradores
  // no lo tienen: su huella queda guardada en pack.json (la anota quien sí tiene el archivo).
  // Nunca se publica una lista sin launcher: si no hay forma de saber su huella, se frena.
  let launcher = null;
  if (pack.launcher?.version) {
    // "url" en pack.json permite alojar el instalador fuera del repo (por ejemplo en GitHub Releases,
    // que acepta archivos de más de 100 MB).
    if (pack.launcher.url && !/^https:\/\//.test(pack.launcher.url)) {
      throw new Error('pack.json: "launcher.url" tiene que empezar con https://');
    }
    const url = pack.launcher.url || `${baseUrl}/${pack.launcher.file.split('/').map(encodeURIComponent).join('/')}`;
    const full = pack.launcher.file ? path.join(ROOT, pack.launcher.file) : null;
    // Si pack.json ya trae la huella (la anota el panel a partir del archivo de GitHub Releases),
    // manda esa: el instalador guardado en esta PC puede ser de otra versión.
    if (pack.launcher.sha512 && pack.launcher.sha1 && pack.launcher.size) {
      launcher = { version: pack.launcher.version, url, sha1: pack.launcher.sha1, sha512: pack.launcher.sha512, size: pack.launcher.size };
    } else if (full && fs.existsSync(full)) {
      launcher = { version: pack.launcher.version, url, sha1: sha1(full), sha512: sha512(full), size: fs.statSync(full).size };
      if (pack.launcher.sha512 !== launcher.sha512 || pack.launcher.size !== launcher.size || pack.launcher.sha1 !== launcher.sha1) {
        const packJson = readJson('pack.json');
        packJson.launcher = { ...packJson.launcher, sha1: launcher.sha1, sha512: launcher.sha512, size: launcher.size };
        fs.writeFileSync(path.join(ROOT, 'pack.json'), JSON.stringify(packJson, null, 2) + '\n');
      }
    } else {
      throw new Error(`No tengo el instalador del launcher ${pack.launcher.version} en esta PC ni su huella en pack.json. `
        + 'Pídele al dueño del servidor que publique una vez desde su panel (así queda anotada) y vuelve a intentarlo.');
    }
  }

  // Perfil de Fabric (clase principal y librerías que se ejecutan): va dentro de la lista firmada
  // para que el launcher no dependa de lo que conteste meta.fabricmc.net en el momento de jugar.
  // Se quitan las fechas, que Fabric regenera en cada consulta.
  const { releaseTime, time, ...fabricProfile } = await api(
    `https://meta.fabricmc.net/v2/versions/loader/${pack.minecraft}/${pack.fabricLoader}/profile/json`
  );

  const clean = ({ projectId, deps, modrinth, info, side, title, text, ...rest }) => rest;
  const manifest = {
    format: MANIFEST_FORMAT,
    packVersion: pack.packVersion,
    minecraft: pack.minecraft,
    fabricLoader: pack.fabricLoader,
    fabricProfile,
    server: pack.server,
    // Reinicio de todo (lo usan los launchers anteriores a los reinicios por partes).
    resetVersion: Number.isInteger(pack.reinicioConfig) ? pack.reinicioConfig : 0,
    // Reinicios por partes: cada número sube cuando el administrador pide reiniciar esa parte
    // de la configuración de todos los jugadores (opcionales, opciones, controles, configs, packs).
    resets: Object.fromEntries(
      RESET_PARTS.map((k) => {
        const base = Number.isInteger(pack.reinicioConfig) ? pack.reinicioConfig : 0;
        const v = pack.reinicios?.[k];
        return [k, Number.isInteger(v) && v > base ? v : base];
      })
    ),
    launcher,
    defaultOptions,
    mods: mods.map(clean),
    optional: optional.map(clean),
    files,
    removeFiles,
    initial,
    // Mods solo de servidor: los launchers no los usan; sirven para que el panel de otro
    // administrador pueda bajarlos y tener la carpeta mods completa.
    serverOnly: skipped.map((m) => ({ file: m.file, url: m.url, sha1: m.sha1, sha512: m.sha512, size: m.size }))
  };

  // ¿Qué cambió respecto de la lista anterior? Si cambió algo, sube el número de versión.
  const previousFile = path.join(ROOT, 'manifest.json');
  const previous = fs.existsSync(previousFile) ? readJson('manifest.json') : null;
  const fingerprint = (m) => {
    const map = new Map();
    for (const x of [...(m?.mods || []), ...(m?.optional || [])]) map.set(`mods/${x.file}`, x.sha1);
    for (const x of m?.files || []) map.set(x.path, x.sha1);
    for (const x of m?.serverOnly || []) map.set(`mods/${x.file} (solo servidor)`, x.sha1);
    if (m?.initial) map.set('configuración inicial', m.initial.sha1);
    if (m?.launcher) map.set(`launcher ${m.launcher.version}`, m.launcher.sha1);
    map.set('opciones predeterminadas', JSON.stringify(m?.defaultOptions || {}));
    map.set('servidor', JSON.stringify(m?.server || {}));
    map.set('reinicio de configuración', String(m?.resetVersion || 0));
    for (const k of RESET_PARTS) map.set(`reinicio de ${k}`, String(m?.resets?.[k] ?? m?.resetVersion ?? 0));
    for (const o of m?.optional || []) map.set(`opcional ${o.id}`, JSON.stringify([o.name, o.description, o.default]));
    map.set('formato de la lista', String(m?.format || 1));
    map.set('perfil de Fabric', JSON.stringify(m?.fabricProfile || null));
    return map;
  };
  const before = fingerprint(previous);
  const after = fingerprint(manifest);
  const added = [...after.keys()].filter((k) => !before.has(k));
  const removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k));
  const anyChange = !previous || added.length || removed.length || changed.length;
  if (anyChange && previous) {
    const v = String(pack.packVersion || '1.0.0').split('.').map(Number);
    v[v.length - 1] = (v[v.length - 1] || 0) + 1;
    pack.packVersion = v.join('.');
    manifest.packVersion = pack.packVersion;
    const packText = fs.readFileSync(path.join(ROOT, 'pack.json'), 'utf8').replace(/^﻿/, '');
    fs.writeFileSync(path.join(ROOT, 'pack.json'),
      packText.replace(/"packVersion"\s*:\s*"[^"]*"/, `"packVersion": "${pack.packVersion}"`));
  }
  if (anyChange) fs.writeFileSync(previousFile, JSON.stringify(manifest, null, 2) + '\n');

  // Firma digital: el launcher solo acepta una lista firmada con la clave privada (ver findKey).
  // Así, aunque alguien entrara a la cuenta de GitHub, no podría meter mods ni launchers falsos.
  // Siempre con saltos de línea tipo Linux (LF), que es como lo guarda y lo sirve GitHub.
  const lfText = fs.readFileSync(previousFile, 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(previousFile, lfText);
  const signature = crypto.sign(null, Buffer.from(lfText, 'utf8'), fs.readFileSync(keyFile, 'utf8'));
  fs.writeFileSync(path.join(ROOT, 'manifest.sig'), signature.toString('base64') + '\n');

  // Los archivos que se descargan de Modrinth no hace falta subirlos a GitHub (algunos pesan
  // más de 100 MB, el límite de GitHub): se anotan en .gitignore para que GitHub Desktop los ignore.
  const hostedPaths = new Set([
    ...[...mods, ...optional].filter((m) => m.url.startsWith(baseUrl)).map((m) => `mods/${m.file}`),
    ...files.filter((f) => f.url.startsWith(baseUrl)).map((f) => `files/${f.path}`)
  ]);
  const ignored = [
    ...jarsIn('mods').map((f) => `mods/${f}`).filter((p) => !hostedPaths.has(p)),
    ...files.filter((f) => !f.url.startsWith(baseUrl)).map((f) => `files/${f.path}`),
    ...(launcher && !launcher.url.startsWith(baseUrl) ? [pack.launcher.file] : []),
    // Cualquier instalador en launcher/ (el nombre cambió entre versiones): siempre va a GitHub Releases.
    ...(fs.existsSync(path.join(ROOT, 'launcher'))
      ? fs.readdirSync(path.join(ROOT, 'launcher')).filter((f) => /\.exe$/i.test(f)).map((f) => `launcher/${f}`)
      : [])
  ].filter((p, i, all) => p && all.indexOf(p) === i);
  const gitignorePath = path.join(ROOT, '.gitignore');
  const MARK = '# --- generado por el .bat (no editar debajo de esta línea) ---';
  const head = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8').split(MARK)[0].trimEnd() : '';
  const escapeGit = (p) => '/' + p.replace(/([\[\]*?!#\\])/g, '\\$1');
  fs.writeFileSync(gitignorePath, `${head}\n\n${MARK}\n${ignored.map(escapeGit).join('\n')}\n`.trimStart());

  // Anota cómo quedaron los archivos: el hook de Git frena el Commit si después cambian sin publicar.
  require('./estado-publicado').guardar();

  // Resumen en español.
  const label = (k) => k.replace(/^mods\//, 'mod: ').replace(/^files\//, 'archivo: ');
  console.log('');
  if (!previous) console.log('Lista creada por primera vez.');
  else if (!anyChange) console.log('No hay cambios: la lista ya estaba al día. No hace falta publicar nada.');
  else {
    console.log(`Cambios (versión del pack ${pack.packVersion}):`);
    added.forEach((k) => console.log(`  + agregado   ${label(k)}`));
    removed.forEach((k) => console.log(`  - quitado    ${label(k)}`));
    changed.forEach((k) => console.log(`  * cambiado   ${label(k)}`));
  }
  console.log(`\nEn total: ${mods.length} mods obligatorios, ${optional.length} opcionales, ${files.length} archivos extra.`);
  const tooBig = [...mods, ...optional, ...files, ...(initial ? [initial] : []), ...(launcher ? [launcher] : [])]
    .filter((m) => m.url.startsWith(baseUrl) && m.size > 99 * 1048576);
  tooBig.forEach((m) => console.warn(`  AVISO: ${decodeURIComponent(m.url.slice(baseUrl.length + 1))} pesa más de 99 MB y GitHub no lo va a aceptar.`));
  return anyChange;
}

main().catch((err) => {
  console.error('\nERROR: ' + err.message);
  console.error('Revisa tu conexión a internet y vuelve a intentarlo. Si sigue fallando, pásale este mensaje a Claude.');
  process.exit(1);
});
