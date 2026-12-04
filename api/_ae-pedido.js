// Pide en AliExpress los productos de un pedido de la tienda, con la dirección del cliente.
// Lo lanza el webhook de Stripe al pagarse un pedido (automático) o el botón del panel (reintento).
const { db } = require('./_srv.js');
const { avisar } = require('./_avisos.js');
const AE = require('./_aliexpress.js');

const esAE = u => { try { return AE.esAliExpress(new URL(u)); } catch (e) { return false; } };
const skuDeNotas = n => { const m = String(n || '').match(/Ref\. proveedor:\s*\d{6,}:(\d+)/); return m ? m[1] : null; };
const ahora = () => new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function pedirEnAliExpress(pedidoId, { manual = false } = {}) {
  const [p] = await db(`pedidos?id=eq.${pedidoId}&select=*`);
  if (!p) throw new Error('Pedido no encontrado');
  if (String(p.notas || '').startsWith('PRUEBA')) return { omitido: 'pedido de prueba' };
  if (!['pagado', 'pedido_proveedor'].includes(p.estado)) throw new Error('El pedido no está pagado');
  if (/^AE\s/.test(p.ref_proveedor || '') && !/procesando/i.test(p.ref_proveedor)) return { omitido: 'ya está pedido en AliExpress', ref: p.ref_proveedor };

  const ids = (p.productos || []).map(l => l.producto_id).filter(Boolean);
  if (!ids.length) return { omitido: 'sin productos' };
  const priv = await db(`productos_privado?producto_id=in.(${ids.join(',')})&select=producto_id,origen_url,notas`);
  const lineas = (p.productos || []).map(l => {
    const x = priv.find(v => v.producto_id === l.producto_id);
    return x && esAE(x.origen_url) ? { url: x.origen_url, sku_id: (l.variante && l.variante.id) || skuDeNotas(x.notas), cantidad: l.cantidad || 1, nombre: l.nombre } : null;
  }).filter(Boolean);
  if (!lineas.length) return { omitido: 'no hay productos de AliExpress en este pedido' };
  const faltan = (p.productos || []).length - lineas.length;   // productos de otros proveedores: se piden a mano

  // se «reserva» el pedido para no pedirlo dos veces si llegan dos avisos a la vez
  const reserva = await db(`pedidos?id=eq.${p.id}&or=(ref_proveedor.is.null,ref_proveedor.eq.)`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ ref_proveedor: 'AE procesando…' }) });
  if (!manual && (!reserva || !reserva.length)) return { omitido: 'ya tiene referencia del proveedor' };
  if (manual && (!reserva || !reserva.length)) await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ ref_proveedor: 'AE procesando…' }) });

  const [aj] = await db('ajustes?clave=eq.aliexpress&select=valor').catch(() => [null]);
  const pagar = !!(aj && aj.valor && aj.valor.pagarSolo);
  try {
    const r = await AE.crearPedido({ ref: `EO-${p.numero}`, cliente: p.cliente_nombre, direccion: p.direccion, telefono: p.cliente_telefono, lineas, pagar });
    const ref = 'AE ' + r.pedidos.join(', ');
    const nota = `AliExpress · Pedido ${r.pedidos.join(', ')} creado el ${ahora()}${pagar ? '' : ' (pendiente de pago en la app de AliExpress)'} · coste aprox. ${r.coste.toFixed(2).replace('.', ',')} €${faltan ? ` · OJO: ${faltan} producto${faltan > 1 ? 's son' : ' es'} de otro proveedor y hay que pedirlo${faltan > 1 ? 's' : ''} a mano` : ''}`;
    await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ ref_proveedor: ref, ...(faltan ? {} : { estado: 'pedido_proveedor' }), notas: [p.notas, nota].filter(Boolean).join('\n') }) });
    await avisar({ titulo: `📦 Pedido #${p.numero} hecho en AliExpress`, cuerpo: pagar ? `Nº ${r.pedidos.join(', ')}` : `Nº ${r.pedidos.join(', ')}\nPágalo en la app de AliExpress (Pedidos → Pendientes de pago)`, url: '/admin' }, true).catch(() => {});
    return { ok: true, pedidos: r.pedidos, coste: r.coste, pagado: pagar };
  } catch (e) {
    await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ ref_proveedor: null, notas: [p.notas, `AliExpress · No se pudo hacer el pedido (${ahora()}): ${e.message}`].filter(Boolean).join('\n') }) }).catch(() => {});
    await avisar({ titulo: `⚠️ Pedido #${p.numero}: no se ha podido pedir en AliExpress`, cuerpo: String(e.message).slice(0, 180) + '\nHazlo desde el panel.', url: '/admin' }, true).catch(() => {});
    throw e;
  }
}

// Cada 3 horas (con la revisión de stock): pedidos de AliExpress sin seguimiento → si ya hay número,
// se pasa el pedido a «enviado» y se manda al cliente el correo con el seguimiento.
async function seguimientoAliExpress() {
  if (!AE.configurado()) return { revisados: 0 };
  const { correoEnviado } = require('./_correo.js');
  const lista = await db('pedidos?estado=eq.pedido_proveedor&ref_proveedor=like.AE%20*&or=(seguimiento.is.null,seguimiento.eq.)&select=*&order=pagado.asc&limit=25');
  let enviados = 0;
  for (const p of lista || []) {
    const nums = String(p.ref_proveedor).replace(/^AE\s*/, '').split(/[,\s]+/).filter(n => /^\d{6,}$/.test(n));
    if (!nums.length) continue;
    const segs = [], estados = [];
    for (const n of nums) { const e = await AE.estadoPedido(n); estados.push(e.estado); segs.push(...e.seguimiento); }
    if (segs.length) {
      const transportista = [...new Set(segs.map(s => s.empresa).filter(Boolean))].join(', ').slice(0, 80) || null;
      const seguimiento = [...new Set(segs.map(s => s.numero))].join(', ').slice(0, 200);
      const cambios = { transportista, seguimiento, estado: 'enviado', enviado: new Date().toISOString() };
      await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify(cambios) });
      const q = { ...p, ...cambios };
      if (q.cliente_email) await correoEnviado(q).catch(() => {});
      await avisar({ titulo: `🚚 Pedido #${p.numero} enviado`, cuerpo: `${transportista || 'Seguimiento'}: ${seguimiento}\nSe ha avisado al cliente por correo.`, url: '/admin' }).catch(() => {});
      enviados++;
    } else if (estados.some(e => /CANCEL|CLOSE|FAIL/i.test(e)) && !/cancelado en AliExpress/i.test(p.notas || '')) {
      await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ notas: [p.notas, `AliExpress · El pedido aparece cancelado en AliExpress (${ahora()}). Revísalo: vuelve a pedirlo o reembolsa al cliente.`].filter(Boolean).join('\n') }) });
      await avisar({ titulo: `⚠️ Pedido #${p.numero} cancelado en AliExpress`, cuerpo: 'Vuelve a pedirlo o reembolsa al cliente desde el panel.', url: '/admin' }, true).catch(() => {});
    } else if (estados.some(e => /WAIT.*PAY|PLACE_ORDER_SUCCESS/i.test(e)) && p.pagado && Date.now() - new Date(p.pagado).getTime() > 12 * 3600e3 && !/recordatorio de pago/i.test(p.notas || '')) {
      await db(`pedidos?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ notas: [p.notas, `AliExpress · Recordatorio de pago enviado (${ahora()}).`].filter(Boolean).join('\n') }) });
      await avisar({ titulo: `💳 Pedido #${p.numero}: falta pagarlo en AliExpress`, cuerpo: 'Lleva más de 12 h pendiente de pago. Ábrelo en la app de AliExpress → Pedidos → Pendientes de pago.', url: '/admin' }, true).catch(() => {});
    }
  }
  return { revisados: (lista || []).length, enviados };
}

module.exports = { pedirEnAliExpress, seguimientoAliExpress };
