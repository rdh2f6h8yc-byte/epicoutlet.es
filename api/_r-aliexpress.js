// /api/admin?a=aliexpress&op=estado|url|token  (solo administrador)
const { esAdmin } = require('./_util.js');
const AE = require('./_aliexpress.js');
const { db } = require('./_srv.js');
const { claveInterna } = require('./_vigia.js');
const { pedirEnAliExpress } = require('./_ae-pedido.js');
const cuerpo = req => typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
const leerAj = async () => { const f = await db('ajustes?clave=eq.aliexpress&select=valor'); return (f && f[0] && f[0].valor) || {}; };

// Comprobar los productos de AliExpress por tandas (desde → siguiente): desde dónde se envían, coste real
// (producto + envío + aranceles) y beneficio. Actualiza el coste guardado. No cambia nada más.
async function comprobarProductos({ desde = 0 } = {}) {
  const { todas } = require('./_srv.js');
  const lista = await todas('productos_privado?origen_url=ilike.*aliexpress*&select=producto_id,origen_url,coste,productos!inner(id,nombre,precio,stock,publicado)&productos.publicado=eq.true&order=producto_id');
  const inicio = Date.now(), filas = []; let i = Math.max(0, desde), sinLeer = 0;
  const leer = async x => {
    for (let intento = 0; intento < 3; intento++) {
      try { return await AE.producto(new URL(x.origen_url)); }
      catch (e) { if (intento === 2 || /no está conectado|caducado/i.test(e.message)) throw e; await new Promise(r => setTimeout(r, 1200 * (intento + 1))); }
    }
  };
  const trabajador = async () => {
    while (i < lista.length && Date.now() - inicio < 45000) {
      const x = lista[i++];
      try {
        const d = await leer(x);
        const precio = Number(x.productos.precio), coste = d.precio;
        // beneficio aproximado: precio sin IVA − coste sin IVA (AliExpress cobra con IVA) − comisión de Stripe (~1,5 % + 0,25 €)
        const beneficio = coste != null ? Math.round((precio / 1.21 - coste / 1.21 - (precio * 0.015 + 0.25)) * 100) / 100 : null;
        filas.push({ id: x.producto_id, nombre: x.productos.nombre, precio, coste, beneficio, espana: !!(d.aliexpress && d.aliexpress.desde_espana) || (d.envio && d.envio.desde === 'ES'),
          fueraUE: !!d.fueraUE, desde: (d.envio && d.envio.desde) || (d.aliexpress && d.aliexpress.desde_espana ? 'ES' : ''), disponible: !!d.disponible });
        if (coste != null && Math.abs(coste - Number(x.coste || 0)) >= 0.01) await db(`productos_privado?producto_id=eq.${x.producto_id}`, { method: 'PATCH', body: JSON.stringify({ coste }) });
      } catch (e) { sinLeer++; if (/no está conectado|caducado/i.test(e.message)) throw e; }
    }
  };
  await Promise.all(Array.from({ length: 3 }, trabajador));
  return { ok: true, total: lista.length, desde, siguiente: i < lista.length ? i : null, sinLeer, filas };
}

// SEO: título corto y claro, descripción y características de AliExpress para cada producto publicado (por tandas de 45 s)
async function mejorarSEO({ desde = 0 } = {}) {
  const { todas } = require('./_srv.js');
  const { mejoras } = require('./_seo.js');
  const lista = await todas('productos_privado?origen_url=ilike.*aliexpress*&select=producto_id,origen_url,productos!inner(id,nombre,descripcion,caracteristicas,marca,estado,categoria,publicado)&productos.publicado=eq.true&order=producto_id');
  const V = require('./_variantes.js');
  const [ajf] = await db('ajustes?clave=eq.precios&select=valor'); const aj = (ajf && ajf.valor) || {};
  const inicio = Date.now(); let i = Math.max(0, desde), hechos = 0, sinLeer = 0, conVariantes = 0; const ejemplos = [];
  const trabajador = async () => {
    while (i < lista.length && Date.now() - inicio < 45000) {
      const x = lista[i++], p = x.productos;
      let d = null;
      for (let intento = 0; intento < 3 && !d; intento++) {
        try { d = await AE.producto(new URL(x.origen_url)); }
        catch (e) { if (/no está conectado|caducado/i.test(e.message)) throw e; await new Promise(r => setTimeout(r, 1200 * (intento + 1))); }
      }
      if (!d) sinLeer++;
      const c = mejoras(p, d);   // sin datos del proveedor también acorta el título y escribe la descripción
      if (d) {   // variantes (color, talla…) con su precio y stock
        const vars = V.construir(d, aj, p.categoria);
        const actual = (c.caracteristicas || p.caracteristicas || {});
        if (vars.length) conVariantes++;
        if (JSON.stringify(vars) !== JSON.stringify(actual._variantes || [])) {
          const nc = { ...actual }; if (vars.length) nc._variantes = vars; else delete nc._variantes;
          c.caracteristicas = nc;
        }
      }
      if (Object.keys(c).length) {
        await db(`productos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify(c) });
        hechos++; if (c.nombre && ejemplos.length < 5) ejemplos.push({ antes: p.nombre, ahora: c.nombre });
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, trabajador));
  return { ok: true, total: lista.length, desde, siguiente: i < lista.length ? i : null, hechos, sinLeer, conVariantes, ejemplos };
}

// Catálogo centrado: ordena en joyas, juguetes, papelería y tecnología, y pasa a borrador lo que no encaja (vista previa o aplicar)
async function centrarCatalogo({ aplicar = false } = {}) {
  const { todas } = require('./_srv.js');
  const { clasificar } = require('./_catalogo.js');
  const prods = await todas('productos?publicado=eq.true&select=id,nombre,categoria&order=id');
  const borrador = [], mover = {}, motivos = {};
  for (const p of prods) {
    const c = clasificar(p);
    if (c.accion === 'borrador') { borrador.push({ id: p.id, nombre: p.nombre, motivo: c.motivo }); motivos[c.motivo] = (motivos[c.motivo] || 0) + 1; }
    else if (c.categoria && c.categoria !== p.categoria) (mover[c.categoria] = mover[c.categoria] || []).push(p.id);
  }
  const quedan = {};
  for (const p of prods) { const c = clasificar(p); if (c.accion !== 'borrador') quedan[c.categoria || p.categoria] = (quedan[c.categoria || p.categoria] || 0) + 1; }
  if (aplicar) {
    const ids = borrador.map(x => x.id);
    for (let k = 0; k < ids.length; k += 150) await db(`productos?id=in.(${ids.slice(k, k + 150).join(',')})`, { method: 'PATCH', body: JSON.stringify({ publicado: false }) });
    for (const [cat, lista] of Object.entries(mover)) for (let k = 0; k < lista.length; k += 150) await db(`productos?id=in.(${lista.slice(k, k + 150).join(',')})`, { method: 'PATCH', body: JSON.stringify({ categoria: cat }) });
  }
  return { ok: true, aplicado: aplicar, total: prods.length, aBorrador: borrador.length, motivos, quedan, ejemplos: borrador.slice(0, 40) };
}

// Precio de venta con tus ajustes (margen, IVA, redondeo): el mismo cálculo que el importador
function precioCon(aj, coste, cat) {
  const c = Number(coste); if (!(c > 0)) return null;
  const iva = Number(aj.iva) || 21;
  const margen = aj.cat && aj.cat[cat] != null && aj.cat[cat] !== '' ? Number(aj.cat[cat]) : Number(aj.margen != null ? aj.margen : 40);
  const x = (aj.costeConIva ? c / (1 + iva / 100) : c) * (1 + margen / 100) * (1 + iva / 100);
  if (aj.redondeo === 'no') return Math.round(x * 100) / 100;
  const fin = aj.redondeo === '99' ? 0.01 : 0.10;
  let r = Math.ceil(x) - fin; if (r < x - 1e-9) r += 1;
  return Math.round(r * 100) / 100;
}

// Acciones sobre los productos que elijas tras comprobar: pasar a borrador o recalcular el precio con el coste real
async function aplicar({ accion, ids }) {
  ids = (ids || []).map(String).filter(x => /^[0-9a-f-]{8,40}$/i.test(x));   // los productos tienen id UUID
  if (!ids.length) return { ok: true, hechos: 0 };
  if (accion === 'borrador') {
    for (let k = 0; k < ids.length; k += 150) await db(`productos?id=in.(${ids.slice(k, k + 150).join(',')})`, { method: 'PATCH', body: JSON.stringify({ publicado: false }) });
    return { ok: true, hechos: ids.length };
  }
  if (accion === 'precio') {
    const [ajf] = await db('ajustes?clave=eq.precios&select=valor'); const aj = (ajf && ajf.valor) || {};
    let hechos = 0;
    for (let k = 0; k < ids.length; k += 150) {
      const parte = ids.slice(k, k + 150).join(',');
      const priv = await db(`productos_privado?producto_id=in.(${parte})&select=producto_id,coste`);
      const prods = await db(`productos?id=in.(${parte})&select=id,categoria`);
      for (const p of prods) {
        const c = (priv.find(x => x.producto_id === p.id) || {}).coste;
        const nuevo = precioCon(aj, c, p.categoria);
        if (nuevo) { await db(`productos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ precio: nuevo, precio_anterior: null }) }); hechos++; }
      }
    }
    return { ok: true, hechos };
  }
  throw new Error('Acción no válida');
}

// «Top ventas»: de los productos de AliExpress publicados y con stock, los que más se venden en AliExpress
async function marcarTop(n) {
  const { todas } = require('./_srv.js');
  const lista = await todas('productos_privado?origen_url=ilike.*aliexpress*&select=producto_id,origen_url,productos!inner(id,nombre,stock,publicado)&productos.publicado=eq.true&productos.stock=gt.0&order=producto_id');
  if (!lista.length) throw new Error('No hay productos de AliExpress publicados y con stock.');
  const inicio = Date.now(), datos = []; let i = 0, sinLeer = 0;
  const trabajador = async () => {
    while (i < lista.length && Date.now() - inicio < 45000) {
      const x = lista[i++];
      try { const d = await AE.producto(new URL(x.origen_url)); if (d.disponible) datos.push({ id: x.producto_id, nombre: x.productos.nombre, ventas: d.ventas || 0, valoracion: d.valoracion }); }
      catch (e) { sinLeer++; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, trabajador));
  if (!datos.length) throw new Error('No he podido leer las ventas en AliExpress. ¿Está conectado?');
  // más vendidos primero; a igualdad, mejor valorados
  datos.sort((a, b) => b.ventas - a.ventas || (b.valoracion || 0) - (a.valoracion || 0));
  const elegidos = datos.slice(0, n);
  await db('productos?top=eq.true', { method: 'PATCH', body: JSON.stringify({ top: false }) });
  await db(`productos?id=in.(${elegidos.map(x => x.id).join(',')})`, { method: 'PATCH', body: JSON.stringify({ top: true }) });
  return { ok: true, revisados: datos.length + sinLeer, total: lista.length, sinLeer, top: elegidos };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const op0 = String(req.query.op || '');
  // Pedido automático tras el pago: lo lanza el propio servidor (webhook de Stripe) con la clave interna
  if (op0 === 'pedir' && req.headers['x-sync-clave'] && req.headers['x-sync-clave'] === claveInterna()) {
    try {
      const aj = await leerAj();
      if (aj.auto === false) return res.status(200).json({ omitido: 'pedido automático desactivado' });
      return res.status(200).json(await pedirEnAliExpress(String(cuerpo(req).id || ''), { manual: false }));
    } catch (e) { return res.status(200).json({ error: e.message }); }
  }
  if (!(await esAdmin(req))) return res.status(401).json({ error: 'No autorizado. Vuelve a entrar en el panel.' });
  const op = String(req.query.op || 'estado');
  try {
    if (op === 'estado') { const aj = await leerAj().catch(() => ({})); return res.status(200).json({ ...(await AE.estado()), auto: aj.auto !== false, pagarSolo: !!aj.pagarSolo }); }
    if (op === 'opciones' && req.method === 'POST') {   // pedido automático sí/no, pagar solo sí/no
      const b = cuerpo(req), aj = await leerAj();
      if (typeof b.auto === 'boolean') aj.auto = b.auto;
      if (typeof b.pagarSolo === 'boolean') aj.pagarSolo = b.pagarSolo;
      await db('ajustes', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ clave: 'aliexpress', valor: aj }) });
      return res.status(200).json({ ok: true, auto: aj.auto !== false, pagarSolo: !!aj.pagarSolo });
    }
    if (op === 'sintachado' && req.method === 'POST') {   // quita el precio tachado de los productos de AliExpress
      const { todas } = require('./_srv.js');
      const ids = (await todas('productos_privado?origen_url=ilike.*aliexpress*&select=producto_id&order=producto_id')).map(x => x.producto_id);
      let n = 0;
      for (let k = 0; k < ids.length; k += 150) {
        const r = await db(`productos?id=in.(${ids.slice(k, k + 150).join(',')})&precio_anterior=not.is.null`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ precio_anterior: null }) });
        n += (r || []).length;
      }
      return res.status(200).json({ ok: true, quitados: n });
    }
    if (op === 'comprobar' && req.method === 'POST') return res.status(200).json(await comprobarProductos({ desde: parseInt(cuerpo(req).desde, 10) || 0 }));
    if (op === 'centrar' && req.method === 'POST') return res.status(200).json(await centrarCatalogo({ aplicar: cuerpo(req).aplicar === true }));
    if (op === 'seo' && req.method === 'POST') return res.status(200).json(await mejorarSEO({ desde: parseInt(cuerpo(req).desde, 10) || 0 }));
    if (op === 'aplicar' && req.method === 'POST') return res.status(200).json(await aplicar(cuerpo(req)));
    if (op === 'top' && req.method === 'POST') return res.status(200).json(await marcarTop(Math.min(30, Math.max(4, parseInt(cuerpo(req).n, 10) || 12))));
    if (op === 'pedir' && req.method === 'POST') return res.status(200).json(await pedirEnAliExpress(String(cuerpo(req).id || ''), { manual: true }));
    if (!AE.configurado()) return res.status(400).json({ error: 'Faltan ALIEXPRESS_APP_KEY y ALIEXPRESS_APP_SECRET en Vercel (Settings → Environment Variables). Después vuelve a desplegar.' });
    if (op === 'url') return res.status(200).json({ url: AE.urlAutorizar() });
    if (op === 'token') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
      const b = cuerpo(req);
      const code = String(b.code || '').trim();
      if (!code) return res.status(400).json({ error: 'Falta el código de AliExpress.' });
      const v = await AE.canjearCodigo(code);
      return res.status(200).json({ ok: true, cuenta: v.cuenta, expira: v.expira });
    }
    return res.status(404).json({ error: 'No encontrado' });
  } catch (e) {
    return res.status(502).json({ error: e.message || 'Error con AliExpress' });
  }
};
