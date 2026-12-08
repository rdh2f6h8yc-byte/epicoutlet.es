// /api/sincronizar — comprueba cada día stock y precio de los productos en su proveedor.
// · Si el proveedor lo tiene agotado → stock 0 (desaparece de la tienda) y se recuerda su stock anterior.
// · Si vuelve a haber → se recupera el stock anterior.
// · Si el proveedor cambia el precio → se actualiza el coste y se avisa; si ya vende igual o más caro que tú, se oculta.
// Lo lanza el cron de Vercel (vercel.json) cada mañana, o el administrador con «Comprobar ahora».
// Trabaja por tandas: si no le da tiempo, se vuelve a llamar a sí mismo para seguir.
const crypto = require('crypto');
const { db, claveSupabase, todas, CFG } = require('./_srv.js');
// Para seguir por tandas se llama a sí misma por el dominio público: la dirección interna de Vercel
// (xxx.vercel.app) está protegida y rechaza la llamada, y la revisión se quedaba a medias.
const BASE = (CFG.sitioUrl || 'https://www.epicoutlet.es').replace(/\/$/, '');
const { UA, esAdmin, extraerHTML, shopifyBase, desdeShopify, estadoDe } = require('./_util.js');
const { leerProveedor, conTiempo, espera, pedirJS, baseDe } = require('./_proveedor.js');
const { avisar } = require('./_avisos.js');

// Vercel corta cada llamada a los 60 s: se trabaja 30 s por tanda y se guarda el avance a menudo
const PRESUPUESTO_MS = 28000, PARALELO = 3, PARADO_MS = 2 * 60000;
const { claveInterna } = require('./_vigia.js');

async function permitido(req) {
  if (req.headers['x-sync-clave'] && req.headers['x-sync-clave'] === claveInterna()) return req.query && req.query.vigia ? 'vigia' : 'interno';
  const cs = process.env.CRON_SECRET;
  if (cs && req.headers.authorization === 'Bearer ' + cs) return 'cron';
  if (!cs && /vercel-cron/i.test(req.headers['user-agent'] || '')) return 'cron';
  if (await esAdmin(req)) return 'admin';
  return null;
}

/* ---------- Pedidos atascados: aviso al iPhone ---------- */
async function revisarAtascados() {
  try {
    const h24 = new Date(Date.now() - 24 * 3600e3).toISOString(), d4 = new Date(Date.now() - 4 * 864e5).toISOString();
    const sinPedir = await db(`pedidos?estado=eq.pagado&pagado=lt.${h24}&select=numero`);
    const sinSeg = await db(`pedidos?estado=eq.pedido_proveedor&seguimiento=is.null&actualizado=lt.${d4}&select=numero`);
    const partes = [];
    if (sinPedir.length) partes.push(`${sinPedir.map(p => '#' + p.numero).join(', ')} sin pedir al proveedor desde hace más de 24 h`);
    if (sinSeg.length) partes.push(`${sinSeg.map(p => '#' + p.numero).join(', ')} sin número de seguimiento desde hace más de 4 días`);
    if (partes.length) await avisar({ titulo: '⚠️ Pedidos atascados', cuerpo: partes.join(' · '), url: '/admin', etiqueta: 'atascados' }, true);
  } catch (e) {}
}

/* ---------- Importación automática de novedades ---------- */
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
const slugify = t => String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'producto';
async function importarNovedades(inicio) {
  const fila = await db('ajustes?clave=in.(autoimport,precios)&select=clave,valor');
  const auto = ((fila.find(x => x.clave === 'autoimport') || {}).valor || {}).lista || [];
  const aj = (fila.find(x => x.clave === 'precios') || {}).valor || {};
  if (!auto.length) return { nuevos: 0 };
  const ya = new Set((await todas('productos_privado?origen_url=not.is.null&select=origen_url&order=producto_id')).map(x => x.origen_url));
  let total = 0; const nombres = [];
  for (const a of auto) {
    let nuevos = 0;
    try {
      const u = new URL(a.url);
      if (/(^|\.)outlet-pc\./i.test(u.hostname)) continue;   // proveedor que no permite revender
      const r = await conTiempo(a.url, { headers: { 'User-Agent': UA } });
      if (!r.ok) continue;
      const sb = shopifyBase(await r.text(), a.url); if (!sb) continue;
      const col = u.pathname.match(/\/collections\/([^/?#]+)/);
      for (let pag = 1; pag <= 8 && Date.now() - inicio < PRESUPUESTO_MS && nuevos < 60; pag++) {
        const rj = await pedirJS(`${col ? `${sb}/collections/${col[1]}` : sb}/products.json?limit=250&page=${pag}`);
        if (!rj || !rj.ok) break;
        const prods = ((await rj.json()).products || []);
        for (const sp of prods) {
          if (nuevos >= 60 || Date.now() - inicio > PRESUPUESTO_MS) break;
          const d = desdeShopify(sp, u.origin);
          if (ya.has(d.url) || !d.disponible || !d.precio) continue;
          const precio = precioCon(aj, d.precio, a.coleccion); if (!precio) continue;
          const fotos = (d.imagenes || []).slice(0, a.fotos || 4);
          const estado = a.estado && a.estado !== 'auto' ? a.estado : (estadoDe(sp.tags, sp.title) || 'Nuevo');
          const filaP = { slug: `${slugify(d.nombre)}-${Math.random().toString(36).slice(2, 6)}`, nombre: String(d.nombre).slice(0, 250), categoria: a.coleccion, estado, marca: d.marca || null, precio,
            precio_anterior: aj.usarPvp !== false && d.pvp && d.pvp > precio ? d.pvp : null, stock: a.stock || 1, descripcion: d.descripcion || '', caracteristicas: d.caracteristicas || {},
            imagenes: fotos, top: false, publicado: !!a.publicar && fotos.length > 0 };
          try {
            const [nuevo] = await db('productos', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(filaP) });
            await db('productos_privado', { method: 'POST', body: JSON.stringify({ producto_id: nuevo.id, coste: d.precio, proveedor: u.hostname, origen_url: d.url, notas: d.sku ? `Ref. proveedor: ${d.sku}` : 'Importado automáticamente' }) });
            ya.add(d.url); nuevos++; if (nombres.length < 5) nombres.push(filaP.nombre.slice(0, 50));
          } catch (e) { console.error('autoimport', e.message); }
        }
        if (prods.length < 250) break;
      }
    } catch (e) { console.error('autoimport', e.message); }
    a.ultima = new Date().toISOString(); a.nuevos = nuevos; total += nuevos;
  }
  await db('ajustes?clave=eq.autoimport', { method: 'PATCH', body: JSON.stringify({ valor: { lista: auto } }) }).catch(() => {});
  if (total) await avisar({ titulo: `🆕 ${total} producto${total > 1 ? 's' : ''} nuevo${total > 1 ? 's' : ''} importado${total > 1 ? 's' : ''}`, cuerpo: nombres.join(' · ') + (total > nombres.length ? '…' : ''), url: '/admin', etiqueta: 'autoimport' }).catch(() => {});
  return { nuevos: total };
}

// Lanza la siguiente tanda y comprueba que de verdad ha arrancado (su primer latido); si no, lo reintenta.
async function pasarRelevo(S, miLatido) {
  for (let intento = 0; intento < 2; intento++) {
    try { await conTiempo(`${BASE}/api/sincronizar?r=${S.id}`, { method: 'POST', headers: { 'x-sync-clave': claveInterna() } }, 2500); } catch (e) {}
    for (let k = 0; k < 7; k++) {
      await espera(1000);
      const f = await db('ajustes?clave=eq.sync&select=valor').catch(() => null);
      const v = f && f[0] && f[0].valor;
      if (!v || v.id !== S.id || !v.enCurso || (v.latido && v.latido !== miLatido)) return true;   // la siguiente ya está trabajando
    }
  }
  return false;   // si aun así no arranca, el vigilante la reanudará con la próxima visita
}

const eur = n => Number(n).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const quien = await permitido(req);
  if (!quien) return res.status(401).json({ error: 'No autorizado' });
  const inicio = Date.now();
  const continuar = quien === 'interno';
  const nuevaId = () => crypto.randomBytes(6).toString('hex');
  if (continuar && req.query && req.query.fase === 'importar') {
    const r = await importarNovedades(inicio).catch(e => ({ error: e.message }));
    return res.status(200).json({ ok: true, importacion: r });
  }
  if (!continuar && quien !== 'vigia') await revisarAtascados();
  // seguimiento de los pedidos hechos en AliExpress (cada vez que empieza una revisión, también la de cada 3 h)
  if (!continuar) { try { await require('./_ae-pedido.js').seguimientoAliExpress(); } catch (e) { console.error('seguimiento AE', e.message); } }
  // Catálogo en pausa: no se revisa ni se importa nada del proveedor (los avisos de pedidos atascados sí siguen)
  if (CFG.catalogoPausado) return res.status(200).json({ ok: true, pausado: true });

  const fila = await db('ajustes?clave=eq.sync&select=valor').catch(() => []);
  let S = (fila && fila[0] && fila[0].valor) || {};
  S.ocultados = S.ocultados || {};
  S.retirados = S.retirados || {};
  // una tanda que no es de la revisión en marcha (por ejemplo, de una que se reinició) se para
  if (continuar && (!S.enCurso || !S.ronda || (req.query.r && S.id && req.query.r !== S.id))) return res.status(200).json({ ok: true, obsoleta: true });
  let reanudada = false;
  if (!continuar) {
    const latido = S.latido || S.enCurso;
    if (S.enCurso && latido && Date.now() - new Date(latido).getTime() < PARADO_MS) return res.status(200).json({ ok: true, yaEnCurso: true });
    if (S.enCurso && S.ronda && S.cursor) { reanudada = true; S.manual = S.manual || quien === 'admin'; S.id = S.id || nuevaId(); }   // se quedó a medias: sigue donde iba
    else S = { ...S, id: nuevaId(), manual: quien === 'admin', enCurso: new Date().toISOString(), cursor: 0, ronda: { revisados: 0, sinLeer: 0, agotados: [], retiradosYa: 0, vuelven: [], precios: [], perdidas: [], pendientes: [] } };
  }
  const guardar = () => { S.latido = new Date().toISOString(); return db('ajustes', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ clave: 'sync', valor: S }) }); };
  await guardar().catch(() => {});
  if (!continuar) {
    // si dos avisos llegan a la vez, solo sigue el último que se ha apuntado
    const miId = S.id; await espera(400);
    const f2 = await db('ajustes?clave=eq.sync&select=valor').catch(() => null);
    if (f2 && f2[0] && f2[0].valor && f2[0].valor.id !== miId) return res.status(200).json({ ok: true, yaEnCurso: true });
  }

  // Solo se revisan los productos publicados: los retirados por estar agotados no se vuelven a comprobar
  const listaTodos = await todas('productos_privado?origen_url=not.is.null&select=producto_id,coste,origen_url,productos!inner(id,nombre,precio,stock,publicado,caracteristicas)&productos.publicado=eq.true&order=producto_id');
  // AliExpress limita las consultas diarias de la API: sus productos se revisan una vez al día (las demás vueltas, no).
  // Al pagar se sigue comprobando cada producto en directo.
  if (S.ronda.conAE == null) S.ronda.conAE = !S.aeRevisado || Date.now() - new Date(S.aeRevisado).getTime() > 20 * 3600e3 || S.manual;
  // Productos de outlet-pc: no se comprueban en la revisión automática (ni disponibilidad ni precio); se gestionan a mano
  const SIN_REVISAR = /(^|\/\/|\.)outlet-pc\./i;
  const revisables = listaTodos.filter(x => !SIN_REVISAR.test(x.origen_url || ''));
  const lista = S.ronda.conAE ? revisables : revisables.filter(x => !/aliexpress\./i.test(x.origen_url || ''));
  const R = S.ronda;
  R.retiradosYa = R.retiradosYa || 0; R.agotados = R.agotados || []; R.pendientes = R.pendientes || [];
  let i = S.cursor || 0;

  async function revisar(x) {
    const p = x.productos; if (!p) return;
    let info = null;
    try { info = await leerProveedor(x.origen_url); } catch (e) {}
    R.revisados++;
    if (!info) { R.sinLeer++; return; }
    const nombre = String(p.nombre || '').slice(0, 90);
    const oculto = S.ocultados[p.id];
    if (!info.disponible) {
      // no se retira todavía: se apunta y se decide al final (freno de seguridad).
      // «ya»: estaba oculto de antes (stock 0); no cuenta para el freno.
      R.pendientes.push({ id: p.id, nombre, stock: p.stock, tipo: 'agotado', retirado: !!info.retirado, ya: !(p.stock > 0) });
      return;
    }
    // precio del proveedor
    if (info.precio && x.coste != null && Math.abs(info.precio - Number(x.coste)) >= 0.01 && Math.abs(info.precio - Number(x.coste)) / Number(x.coste) > 0.005) {
      await db(`productos_privado?producto_id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ coste: info.precio }) });
      R.precios.push({ id: p.id, nombre, antes: Number(x.coste), ahora: info.precio, tuPrecio: Number(p.precio) });
    }
    if (info.precio && Number(p.precio) <= info.precio) {
      if (p.stock > 0) R.pendientes.push({ id: p.id, nombre, stock: p.stock, tipo: 'perdida', coste: info.precio, tuPrecio: Number(p.precio) });
      return;
    }
    if (oculto && p.stock === 0) {
      await db(`productos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ stock: oculto }) });
      R.vuelven.push({ id: p.id, nombre });
    } else if (info.aliexpress && !(p.stock > 0) && info.stock > 0) {
      // AliExpress tiene stock: si en la tienda se quedó a 0 por una venta, se repone
      await db(`productos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ stock: Math.min(5, info.stock) }) });
      R.vuelven.push({ id: p.id, nombre });
    }
    if (oculto) delete S.ocultados[p.id];
    // stock de cada variante (color, talla…) al día
    const vars = p.caracteristicas && Array.isArray(p.caracteristicas._variantes) ? p.caracteristicas._variantes : null;
    if (vars && info.skus && info.skus.length) {
      let cambia = false;
      const nuevas = vars.map(v => {
        const misma = info.skus.filter(k => String(k.id) === String(v.id) || (k.o && v.o && JSON.stringify(Object.entries(k.o).sort()) === JSON.stringify(Object.entries(v.o).sort())));
        if (!misma.length) return v;
        const st = Math.max(0, Math.min(99, Math.max(...misma.map(k => k.stock || 0))));
        if (st !== v.s) { cambia = true; return { ...v, s: st }; }
        return v;
      });
      if (cambia) await db(`productos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ caracteristicas: { ...p.caracteristicas, _variantes: nuevas } }) });
    }
  }

  let tandas = 0;
  while (i < lista.length && Date.now() - inicio < PRESUPUESTO_MS) {
    await Promise.all(lista.slice(i, i + PARALELO).map(x => revisar(x).catch(() => { R.sinLeer++; })));
    i += PARALELO;
    if (++tandas % 6 === 0) { S.cursor = i; await guardar().catch(() => {}); }   // si Vercel corta, no se pierde el avance
  }
  S.cursor = i;

  if (i < lista.length) {
    await guardar();
    const relevo = await pasarRelevo(S, S.latido);
    return res.status(202).json({ ok: true, sigue: true, relevo, revisados: R.revisados, total: lista.length });
  }

  // terminado: freno de seguridad. Si de golpe salen agotados muchísimos, lo más probable es que el
  // proveedor nos esté bloqueando o haya cambiado su web: no se oculta nada y se avisa.
  const pend = R.pendientes || []; delete R.pendientes;
  const limite = Math.max(15, Math.round(R.revisados * 0.25));
  const nuevos = pend.filter(x => !x.ya);
  R.frenado = nuevos.length > limite || R.sinLeer > Math.max(20, R.revisados * 0.3);
  if (R.frenado) R.sinOcultar = nuevos.length;
  else {
    // Agotados en el proveedor → se retiran de la tienda (despublicados) y no se vuelven a comprobar
    const ago = pend.filter(x => x.tipo === 'agotado'), hoy = new Date().toISOString();
    for (let k = 0; k < ago.length; k += 100) {
      const parte = ago.slice(k, k + 100);
      try {
        await db(`productos?id=in.(${parte.map(x => x.id).join(',')})`, { method: 'PATCH', body: JSON.stringify({ stock: 0, publicado: false }) });
        for (const x of parte) {
          S.retirados[x.id] = hoy; delete S.ocultados[x.id];
          if (x.ya) R.retiradosYa++; else R.agotados.push({ id: x.id, nombre: x.nombre, retirado: x.retirado });
        }
      } catch (e) {}
    }
    // Proveedor más caro que tú → se oculta (stock 0) y se sigue comprobando por si baja
    for (const x of pend.filter(x => x.tipo === 'perdida')) {
      try {
        await db(`productos?id=eq.${x.id}`, { method: 'PATCH', body: JSON.stringify({ stock: 0 }) });
        S.ocultados[x.id] = x.stock;
        R.perdidas.push({ id: x.id, nombre: x.nombre, coste: x.coste, tuPrecio: x.tuPrecio });
      } catch (e) {}
    }
  }
  if (R.conAE) S.aeRevisado = new Date().toISOString();
  S.ultima = { fecha: new Date().toISOString(), total: lista.length, ...R };
  delete S.enCurso; delete S.ronda; delete S.cursor; delete S.latido;
  await guardar();
  const partes = [];
  if (R.frenado) partes.push(`⚠️ ${R.sinOcultar} productos parecían agotados y ${R.sinLeer} no se han podido leer: puede que el proveedor esté bloqueando la revisión. No se ha ocultado nada`);
  if (R.agotados.length) partes.push(`${R.agotados.length} agotado${R.agotados.length > 1 ? 's' : ''} en el proveedor (retirado${R.agotados.length > 1 ? 's' : ''} de la tienda)`);
  if (R.retiradosYa) partes.push(`${R.retiradosYa} que ya estaban agotados, retirados para no volver a comprobarlos`);
  if (R.perdidas.length) partes.push(`${R.perdidas.length} con el proveedor más caro que tú (ocultos)`);
  if (R.precios.length) partes.push(`${R.precios.length} cambio${R.precios.length > 1 ? 's' : ''} de precio`);
  if (R.vuelven.length) partes.push(`${R.vuelven.length} vuelve${R.vuelven.length > 1 ? 'n' : ''} a estar a la venta`);
  // Después, la importación automática de novedades (en otra llamada, con su propio tiempo)
  try {
    await conTiempo(`${BASE}/api/sincronizar?fase=importar`, { method: 'POST', headers: { 'x-sync-clave': claveInterna() } }, 2500);
  } catch (e) {}
  if (partes.length || S.manual) await avisar({ titulo: '🔄 Stock de proveedores revisado', cuerpo: (partes.length ? partes.join(' · ') : `${R.revisados} productos revisados, sin cambios`) + '. Toca para ver el detalle.', url: '/admin#sync', etiqueta: 'sync' }).catch(() => {});
  if (S.manual) { delete S.manual; await guardar().catch(() => {}); }
  return res.status(200).json({ ok: true, terminado: true, ...S.ultima });
};
