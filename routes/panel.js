// =====================================================
// PANEL DEL SUPERADMIN · LISTADO DE SISTEMAS
//
// Los sistemas no se cargan a mano: se leen de la cuenta de
// Railway. Cada servicio con dominio público aparece solo. Si
// creás un sistema nuevo en Railway, aparece en el panel sin
// tocar código.
//
// Variables de entorno (en Railway, servicio gestiontec):
//   PANEL_CLAVE    clave para entrar al panel
//   RAILWAY_TOKEN  token de cuenta de Railway, solo lectura de
//                  la consulta de proyectos. Se crea en Railway:
//                  Account Settings → Tokens.
//
// RAILWAY_PROJECT_ID lo pone Railway solo: sirve para no listar
// el propio panel.
// =====================================================

const express = require('express');
const crypto = require('crypto');

const router = express.Router();

const VIGENCIA_MS = 8 * 60 * 60 * 1000;
const TIEMPO_MAXIMO_MS = 5000;

// Intentos fallidos por IP: 10 cada 15 minutos.
const INTENTOS_MAX = 10;
const VENTANA_INTENTOS_MS = 15 * 60 * 1000;
const intentos = new Map();

// La lista de proyectos cambia poco: se guarda 5 minutos.
const VIGENCIA_LISTA_MS = 5 * 60 * 1000;
let listaEnCache = { hasta: 0, sistemas: [] };

const RAILWAY_API = 'https://backboard.railway.com/graphql/v2';

const CONSULTA_PROYECTOS = `
query {
  me {
    workspaces {
      projects {
        edges {
          node {
            id
            name
            description
            services {
              edges {
                node {
                  id
                  name
                  serviceInstances {
                    edges {
                      node {
                        domains {
                          serviceDomains { domain }
                          customDomains { domain }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;


// -----------------------------------------------------
// TOKEN FIRMADO
// Formato: vencimiento . hmac(vencimiento)
// -----------------------------------------------------

function firmar(valor) {
    return crypto
        .createHmac('sha256', process.env.PANEL_CLAVE)
        .update('panel|' + valor)
        .digest('base64url');
}

function crearToken() {
    const vencimiento = String(Date.now() + VIGENCIA_MS);
    return `${vencimiento}.${firmar(vencimiento)}`;
}

function tokenValido(token) {

    const [vencimiento, firma] = String(token || '').split('.');

    if (!vencimiento || !firma) return false;

    const esperada = Buffer.from(firmar(vencimiento));
    const recibida = Buffer.from(firma);

    if (esperada.length !== recibida.length) return false;
    if (!crypto.timingSafeEqual(esperada, recibida)) return false;

    return Date.now() < Number(vencimiento);
}


// -----------------------------------------------------
// CONTROL DE INTENTOS
// -----------------------------------------------------

function demasiadosIntentos(ip) {

    const registro = intentos.get(ip);
    if (!registro) return false;

    if (Date.now() > registro.hasta) {
        intentos.delete(ip);
        return false;
    }

    return registro.cuenta >= INTENTOS_MAX;
}

function registrarFallo(ip) {

    const ahora = Date.now();
    const registro = intentos.get(ip);

    if (!registro || ahora > registro.hasta) {
        intentos.set(ip, { cuenta: 1, hasta: ahora + VENTANA_INTENTOS_MS });
    } else {
        registro.cuenta += 1;
    }
}


// -----------------------------------------------------
// DESCUBRIR LOS SISTEMAS EN RAILWAY
// -----------------------------------------------------

async function consultarRailway() {

    const respuesta = await fetch(RAILWAY_API, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.RAILWAY_TOKEN}`
        },
        body: JSON.stringify({ query: CONSULTA_PROYECTOS }),
        signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS)
    });

    const datos = await respuesta.json().catch(() => ({}));

    if (!respuesta.ok || datos.errors || !datos.data) {
        throw new Error('Railway no devolvió la lista de proyectos');
    }

    return datos.data.me.workspaces;
}


// Dominio de un servicio: primero el propio (custom), si no el de Railway.
function dominioDe(servicio) {

    for (const instancia of servicio.serviceInstances.edges) {

        const dominios = instancia.node.domains || {};

        const dominio =
            dominios.customDomains?.[0]?.domain ||
            dominios.serviceDomains?.[0]?.domain;

        if (dominio) return dominio;
    }

    return null;
}


// Un proyecto con un solo servicio web se muestra con el nombre del
// proyecto. Si tiene varios (frontend y backend), se muestra el servicio.
function nombreDe(proyecto, servicio, cantidadWeb) {

    if (cantidadWeb === 1 || servicio.name === proyecto.name) {
        return proyecto.name;
    }

    return `${proyecto.name} · ${servicio.name}`;
}


async function descubrirSistemas() {

    if (Date.now() < listaEnCache.hasta) return listaEnCache.sistemas;

    const workspaces = await consultarRailway();
    const propio = process.env.RAILWAY_PROJECT_ID;
    const sistemas = [];

    for (const workspace of workspaces) {
        for (const arista of workspace.projects.edges) {

            const proyecto = arista.node;

            if (propio && proyecto.id === propio) continue;

            const conDominio = proyecto.services.edges
                .map(e => ({ servicio: e.node, dominio: dominioDe(e.node) }))
                .filter(item => item.dominio);

            for (const { servicio, dominio } of conDominio) {
                sistemas.push({
                    id: servicio.id,
                    nombre: nombreDe(proyecto, servicio, conDominio.length),
                    descripcion: proyecto.description || '',
                    url: 'https://' + dominio
                });
            }
        }
    }

    sistemas.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

    listaEnCache = { hasta: Date.now() + VIGENCIA_LISTA_MS, sistemas };
    return sistemas;
}


// -----------------------------------------------------
// SALUD DE CADA SISTEMA
// Cualquier respuesta menor a 500 cuenta como "en línea": el
// sistema contesta, aunque la raíz redirija o pida login.
// -----------------------------------------------------

async function estadoDe(url) {

    const inicio = Date.now();

    try {
        const respuesta = await fetch(url, {
            signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS)
        });

        return {
            estado: respuesta.status < 500 ? 'en_linea' : 'caido',
            tiempo_ms: Date.now() - inicio
        };

    } catch {
        return { estado: 'caido', tiempo_ms: Date.now() - inicio };
    }
}


// -----------------------------------------------------
// RUTAS
// -----------------------------------------------------

router.post('/login', (req, res) => {

    const ip = req.ip;

    if (!process.env.PANEL_CLAVE) {
        return res.status(503).json({ error: 'Falta configurar PANEL_CLAVE en Railway' });
    }

    if (demasiadosIntentos(ip)) {
        return res.status(429).json({
            error: 'Demasiados intentos. Esperá unos minutos y volvé a probar'
        });
    }

    const clave = String(req.body?.clave || '');
    const esperada = Buffer.from(process.env.PANEL_CLAVE);
    const recibida = Buffer.from(clave);

    const correcta =
        esperada.length === recibida.length &&
        crypto.timingSafeEqual(esperada, recibida);

    if (!correcta) {
        registrarFallo(ip);
        return res.status(401).json({ error: 'Clave incorrecta' });
    }

    intentos.delete(ip);
    return res.json({ token: crearToken() });
});


router.get('/sistemas', async (req, res) => {

    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!process.env.PANEL_CLAVE || !tokenValido(token)) {
        return res.status(401).json({ error: 'Tu sesión venció. Volvé a entrar' });
    }

    if (!process.env.RAILWAY_TOKEN) {
        return res.status(503).json({ error: 'Falta configurar RAILWAY_TOKEN en Railway' });
    }

    let sistemas;

    try {
        sistemas = await descubrirSistemas();
    } catch (falla) {
        return res.status(502).json({ error: falla.message });
    }

    const lista = await Promise.all(sistemas.map(async (sistema) => ({
        ...sistema,
        ...(await estadoDe(sistema.url))
    })));

    return res.json({ sistemas: lista });
});


// -----------------------------------------------------
// CREAR TIENDA EN PEREGRINAR
// El panel no habla con Peregrinar desde el navegador: esta ruta
// valida la sesión del panel y reenvía el pedido con la clave de
// integración, que nunca sale del servidor.
// -----------------------------------------------------

const PEREGRINAR_URL = process.env.PEREGRINAR_URL ||
    'https://gestiontec-tiendas.up.railway.app';

const CAMPOS_TIENDA = ['nombre', 'slug', 'dominio', 'admin_nombre', 'admin_email', 'admin_password'];

router.post('/tiendas', async (req, res) => {

    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!process.env.PANEL_CLAVE || !tokenValido(token)) {
        return res.status(401).json({ error: 'Tu sesión venció. Volvé a entrar' });
    }

    if (!process.env.PEREGRINAR_INTEGRACION_CLAVE) {
        return res.status(503).json({
            error: 'Falta configurar PEREGRINAR_INTEGRACION_CLAVE en Railway'
        });
    }

    // Solo se reenvían los campos conocidos, como texto.
    const cuerpo = {};
    for (const campo of CAMPOS_TIENDA) {
        const valor = req.body?.[campo];
        if (valor !== undefined && valor !== null && valor !== '') {
            cuerpo[campo] = String(valor).trim();
        }
    }

    let respuesta;

    try {
        respuesta = await fetch(PEREGRINAR_URL + '/api/integracion/tiendas', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Integracion-Clave': process.env.PEREGRINAR_INTEGRACION_CLAVE
            },
            body: JSON.stringify(cuerpo),
            signal: AbortSignal.timeout(15000)
        });
    } catch {
        return res.status(502).json({ error: 'No se pudo conectar con la plataforma de tiendas' });
    }

    const datos = await respuesta.json().catch(() => ({}));

    if (!respuesta.ok) {
        return res.status(respuesta.status).json({
            error: datos.error || 'La plataforma de tiendas no pudo crear la tienda'
        });
    }

    // Lo que devuelve Peregrinar: tienda, administrador y mensaje.
    return res.status(201).json(datos.data || datos);
});


// -----------------------------------------------------
// LISTAR Y CAMBIAR EL ESTADO DE LAS TIENDAS
// Mismo reenvío que la creación: sesión del panel afuera, clave
// de integración adentro.
// -----------------------------------------------------

function sesionVigente(req, res) {

    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!process.env.PANEL_CLAVE || !tokenValido(token)) {
        res.status(401).json({ error: 'Tu sesión venció. Volvé a entrar' });
        return false;
    }

    if (!process.env.PEREGRINAR_INTEGRACION_CLAVE) {
        res.status(503).json({
            error: 'Falta configurar PEREGRINAR_INTEGRACION_CLAVE en Railway'
        });
        return false;
    }

    return true;
}


async function reenviarAPeregrinar(res, metodo, ruta, cuerpo = null) {

    let respuesta;

    try {
        respuesta = await fetch(PEREGRINAR_URL + '/api/integracion' + ruta, {
            method: metodo,
            headers: {
                'Content-Type': 'application/json',
                'X-Integracion-Clave': process.env.PEREGRINAR_INTEGRACION_CLAVE
            },
            body: cuerpo ? JSON.stringify(cuerpo) : undefined,
            signal: AbortSignal.timeout(15000)
        });
    } catch {
        return res.status(502).json({ error: 'No se pudo conectar con la plataforma de tiendas' });
    }

    const datos = await respuesta.json().catch(() => ({}));

    if (!respuesta.ok) {
        return res.status(respuesta.status).json({
            error: datos.error || 'La plataforma de tiendas no respondió bien'
        });
    }

    return res.json(datos.data ?? datos);
}


router.get('/tiendas', async (req, res) => {
    if (!sesionVigente(req, res)) return;
    return reenviarAPeregrinar(res, 'GET', '/tiendas');
});


router.patch('/tiendas/:id/estado', async (req, res) => {

    if (!sesionVigente(req, res)) return;

    const id = String(req.params.id || '');
    const estado = String(req.body?.estado || '');

    // Solo se reenvía un id con formato UUID y un estado conocido.
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(400).json({ error: 'Tienda inválida' });
    }

    if (!['activo', 'suspendido', 'inactivo'].includes(estado)) {
        return res.status(400).json({ error: 'Elegí un estado válido' });
    }

    return reenviarAPeregrinar(res, 'PATCH', `/tiendas/${id}/estado`, { estado });
});


// -----------------------------------------------------
// GESTIÓN DE CADA SISTEMA
// Lee tiendas, academias y médicos con sus claves de integración.
// Cada sistema se consulta por separado: si uno falla, los demás
// se muestran igual y el error queda en "errores".
// -----------------------------------------------------

const ACADEMIAS_API = process.env.ACADEMIAS_API_URL || 'https://backend-production-4284.up.railway.app';
const ACADEMIAS_LOGIN = process.env.ACADEMIAS_LOGIN_URL || 'https://frontend-production-a062.up.railway.app';
const MEDICOS_API = process.env.MEDICOS_API_URL || 'https://gestiontec-medical.up.railway.app';

async function leerSistema(base, ruta, clave) {

    if (!clave) {
        throw new Error('Falta cargar la clave de integración de este sistema en Railway');
    }

    const respuesta = await fetch(base + '/' + ruta.replace(/^\//, ''), {
        headers: { 'X-Integracion-Clave': clave },
        signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS)
    });

    const datos = await respuesta.json().catch(() => ({}));

    if (!respuesta.ok) {
        throw new Error(datos.error || datos.mensaje || `El sistema respondió ${respuesta.status}`);
    }

    return datos;
}

function tiendasNormalizadas(datos) {
    return (datos.data || datos || []).map(t => ({
        id: t.id,
        nombre: t.nombre,
        identificador: t.slug,
        estado: t.estado,
        activo: t.estado === 'activo',
        plan: t.plan,
        dominio: t.dominio || null,
        // Con dominio propio, el login es de ese dominio. Sin dominio,
        // el link de la plataforma con la tienda elegida.
        login_url: t.dominio
            ? `https://${t.dominio}/login/`
            : `${PEREGRINAR_URL}/login/?tienda=${encodeURIComponent(t.slug)}`,
        creado_en: t.created_at || null
    }));
}

function academiasNormalizadas(datos) {
    return (datos.academias || []).map(a => ({
        id: a.id,
        nombre: a.nombre,
        identificador: a.identificador,
        activo: a.activo === true,
        estado: a.activo ? 'activo' : 'inactivo',
        login_url: ACADEMIAS_LOGIN,
        creado_en: a.creado_en || null
    }));
}

function medicosNormalizados(datos) {
    return (datos.consultorios || []).map(c => ({
        id: c.id,
        nombre: c.nombre,
        activo: c.activo === true,
        estado: c.activo ? 'activo' : 'inactivo',
        administrador: c.administrador || null,
        usuarios: c.usuarios ?? 0,
        pacientes: c.pacientes ?? 0,
        turnos: c.turnos ?? 0,
        ultimo_turno: c.ultimo_turno || null,
        login_url: MEDICOS_API,
        creado_en: c.creado_en || null
    }));
}

router.get('/gestion', async (req, res) => {

    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!process.env.PANEL_CLAVE || !tokenValido(token)) {
        return res.status(401).json({ error: 'Tu sesión venció. Volvé a entrar' });
    }

    const [tiendas, academias, medicos] = await Promise.allSettled([
        leerSistema(PEREGRINAR_URL + '/api/integracion', 'tiendas', process.env.PEREGRINAR_INTEGRACION_CLAVE)
            .then(tiendasNormalizadas),
        leerSistema(ACADEMIAS_API + '/integracion', 'academias', process.env.ACADEMIAS_INTEGRACION_CLAVE)
            .then(academiasNormalizadas),
        leerSistema(MEDICOS_API + '/integracion', 'consultorios', process.env.MEDICOS_INTEGRACION_CLAVE)
            .then(medicosNormalizados)
    ]);

    const errores = {};
    const resultado = { tiendas: [], academias: [], medicos: [] };

    const reparto = [['tiendas', tiendas], ['academias', academias], ['medicos', medicos]];

    for (const [clave, resultadoSistema] of reparto) {
        if (resultadoSistema.status === 'fulfilled') {
            resultado[clave] = resultadoSistema.value;
        } else {
            errores[clave] = resultadoSistema.reason?.message || 'No se pudo leer este sistema';
        }
    }

    return res.json({ ...resultado, errores });
});


module.exports = router;
