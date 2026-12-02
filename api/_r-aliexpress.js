// /api/admin?a=aliexpress&op=estado|url|token  (solo administrador)
const { esAdmin } = require('./_util.js');
const AE = require('./_aliexpress.js');
const { db } = require('./_srv.js');
const { claveInterna } = require('./_vigia.js');
const { pedirEnAliExpress } = require('./_ae-pedido.js');
const cuerpo = req => typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
const leerAj = async () => { const f = await db('ajustes?clave=eq.aliexpress&select=valor'); return (f && f[0] && f[0].valor) || {}; };

// Comprobar todos los productos de AliExpress: desde dónde se envían, coste real y si dejan beneficio.
// Con «ocultar», los que vienen de fuera de la UE o dan pérdidas pasan a borrador (no se borran).
async function comprobarProductos({ ocultar = [] } = {}) {
  const { todas } = require('./_srv.js');
  const lista = await todas('productos_privado?origen_url=ilike.*aliexpress*&select=producto_id,origen_url,coste,productos!inner(id,nombre,precio,stock,publicado)&productos.publicado=eq.true&order=producto_id');
  const inicio = Date.now(), filas = []; let i = 0, sinLeer = 0;
  const trabajador = async () => {
    while (i < lista.length && Date.now() - inicio < 50000) {
      const x = lista[i++];
      try {
        const d = await AE.producto(new URL(x.origen_url));
        const precio = Number(x.productos.precio), coste = d.precio;
        // beneficio aproximado: precio sin IVA − coste (el coste de AliExpress ya lleva IVA) − comisión de Stripe (~1,5 % + 0,25 €)
        const beneficio = coste != null ? Math.round((precio / 1.21 - coste / 1.21 - (precio * 0.015 + 0.25)) * 100) / 100 : null;
        filas.push({ id: x.producto_id, nombre: x.productos.nombre, precio, coste, beneficio, espana: !!(d.aliexpress && d.aliexpress.desde_espana) || (d.envio && d.envio.desde === 'ES'),
          fueraUE: !!d.fueraUE, desde: (d.envio && d.envio.desde) || (d.aliexpress && d.aliexpress.desde_espana ? 'ES' : ''), disponible: !!d.disponible });
        if (coste != null && Math.abs(coste - Number(x.coste || 0)) >= 0.01) await db(`productos_privado?producto_id=eq.${x.producto_id}`, { method: 'PATCH', body: JSON.stringify({ coste }) });
      } catch (e) { sinLeer++; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, trabajador));
  let ocultados = 0;
  if (ocultar.length) {
    const ids = filas.filter(f => (ocultar.includes('fueraUE') && f.fueraUE) || (ocultar.includes('perdidas') && f.beneficio != null && f.beneficio <= 0) || (ocultar.includes('agotados') && !f.disponible)).map(f => f.id);
    for (let k = 0; k < ids.length; k += 150) { await db(`productos?id=in.(${ids.slice(k, k + 150).join(',')})`, { method: 'PATCH', body: JSON.stringify({ publicado: false }) }); }
    ocultados = ids.length;
  }
  return {
    ok: true, total: lista.length, revisados: filas.length, sinLeer, incompleto: i < lista.length, ocultados,
    espana: filas.filter(f => f.espana).length, fueraUE: filas.filter(f => f.fueraUE).length,
    perdidas: filas.filter(f => f.beneficio != null && f.beneficio <= 0).length, agotados: filas.filter(f => !f.disponible).length,
    filas: filas.sort((a, b) => (b.fueraUE - a.fueraUE) || ((a.beneficio ?? 0) - (b.beneficio ?? 0)))
  };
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
    if (op === 'comprobar' && req.method === 'POST') { const b = cuerpo(req); return res.status(200).json(await comprobarProductos({ ocultar: Array.isArray(b.ocultar) ? b.ocultar : [] })); }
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
