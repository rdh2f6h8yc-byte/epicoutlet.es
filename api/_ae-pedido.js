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
    return x && esAE(x.origen_url) ? { url: x.origen_url, sku_id: skuDeNotas(x.notas), cantidad: l.cantidad || 1, nombre: l.nombre } : null;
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

module.exports = { pedirEnAliExpress };
