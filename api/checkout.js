// POST /api/checkout  { items: [{ id, qty }] }  → { url } de pago de Stripe
// Los precios y el stock se leen siempre de la base de datos, nunca del navegador.
const { db, stripe, leerEnvio, pagosActivos, redondo, usuario, validarCupon } = require('./_srv.js');
const { esAdmin } = require('./_util.js');
const CFG = require('../config.js');
const { leerProveedor } = require('./_proveedor.js');
const CUPON_PRUEBA = 'PRUEBA'; // todo gratis, solo con la sesión del panel abierta

async function agotadosEnProveedor(lineas) {
  try {
    const ids = lineas.map(l => l.producto_id).join(',');
    const priv = await db(`productos_privado?producto_id=in.(${ids})&origen_url=not.is.null&select=producto_id,origen_url`);
    const tope = new Promise(r => setTimeout(() => r('tiempo'), 5000));
    const res = await Promise.all(priv.map(x => Promise.race([leerProveedor(x.origen_url).catch(() => null), tope])
      .then(info => ({ x, info: info === 'tiempo' ? null : info }))));
    const agotados = [];
    for (const { x, info } of res) {
      if (!info || info.disponible) continue;          // sin respuesta o disponible → se vende
      const l = lineas.find(l => l.producto_id === x.producto_id); if (!l) continue;
      agotados.push(l);
      // se retira de la tienda (como hace la revisión) y no se vuelve a comprobar
      await db(`productos?id=eq.${x.producto_id}`, { method: 'PATCH', body: JSON.stringify({ stock: 0, publicado: false }) })
        .then(async () => {
          const [aj] = await db('ajustes?clave=eq.sync&select=valor'); const S = (aj && aj.valor) || {};
          S.retirados = S.retirados || {}; S.retirados[x.producto_id] = new Date().toISOString();
          if (S.ocultados) delete S.ocultados[x.producto_id];
          await db('ajustes', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ clave: 'sync', valor: S }) });
        }).catch(() => {});
    }
    return agotados;
  } catch (e) { return []; }
}

module.exports = async (req, res) => {
  if (CFG.catalogoPausado) return res.status(409).json({ error: 'Estamos renovando el catálogo: ahora mismo no se pueden hacer pedidos.' });
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  if (!pagosActivos()) return res.status(503).json({ error: 'Los pagos todavía no están activados en la tienda.' });
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    const items = (Array.isArray(body && body.items) ? body.items : [])
      .map(i => ({ slug: String(i.id || '').replace(/[^a-z0-9-]/gi, '').slice(0, 120), qty: Math.max(1, Math.min(20, parseInt(i.qty, 10) || 1)), v: i.v ? String(i.v).replace(/[^0-9a-z_-]/gi, '').slice(0, 40) : null }))
      .filter(i => i.slug).slice(0, 50);
    if (!items.length) return res.status(400).json({ error: 'El carrito está vacío.' });
    const cupon = String((body && body.cupon) || '').trim().toUpperCase();
    let prueba = false;
    if (cupon === CUPON_PRUEBA) {
      if (await esAdmin(req)) prueba = true;
      else return res.status(400).json({ error: 'El código de descuento no es válido.', cupon: false });
    }
    const cliente = prueba ? null : await usuario(req);   // cliente con cuenta (opcional)

    const lista = items.map(i => `"${i.slug}"`).join(',');
    const prods = await db(`productos?select=id,slug,nombre,precio,stock,imagenes,publicado,caracteristicas&slug=in.(${encodeURIComponent(lista)})`);

    const lineas = [], problemas = [];
    for (const it of items) {
      const p = prods.find(x => x.slug === it.slug);
      if (!p || !p.publicado || p.stock <= 0) { problemas.push({ id: it.slug, v: it.v, stock: 0 }); continue; }
      // variantes (color, talla…): el precio y el stock de la variante se leen de la base de datos
      const vars = Array.isArray((p.caracteristicas || {})._variantes) ? p.caracteristicas._variantes : [];
      let v = null;
      if (vars.length) {
        v = vars.find(x => String(x.id) === String(it.v || ''));
        if (!v) { problemas.push({ id: it.slug, v: it.v, stock: 0 }); continue; }
      }
      const disp = v ? Math.min(p.stock, Math.max(0, parseInt(v.s, 10) || 0)) : p.stock;
      if (disp <= 0) { problemas.push({ id: it.slug, v: it.v, stock: 0 }); continue; }
      if (it.qty > disp) { problemas.push({ id: it.slug, v: it.v, stock: disp }); continue; }
      const precio = Math.round((Number(p.precio) + (v ? Number(v.d) || 0 : 0)) * 100) / 100;
      lineas.push({ producto_id: p.id, slug: p.slug, nombre: v ? `${p.nombre} — ${v.n}` : p.nombre, precio, cantidad: it.qty,
        imagen: (v && v.img) || (p.imagenes || [])[0] || null, caracteristicas: p.caracteristicas, variante: v ? { id: String(v.id), nombre: v.n } : undefined });
    }
    if (problemas.length) return res.status(409).json({ error: 'Algún producto se ha agotado o no queda esa cantidad. Hemos actualizado tu carrito.', problemas });

    // Comprobación en directo en el proveedor antes de cobrar (la revisión diaria no ve lo que se agota durante el día).
    // Si el proveedor no contesta a tiempo, se deja comprar: no se pierde una venta por un fallo suyo.
    if (!prueba) {
      const agotados = await agotadosEnProveedor(lineas);
      if (agotados.length) {
        return res.status(409).json({ error: 'Lo sentimos, algún producto se acaba de agotar. Lo hemos quitado de tu carrito.', problemas: agotados.map(p => ({ id: p.slug, v: p.variante ? p.variante.id : undefined, stock: 0 })) });
      }
    }

    if (prueba) lineas.forEach(l => { l.precio = 0; });
    const subtotal = redondo(lineas.reduce((a, l) => a + l.precio * l.cantidad, 0));
    let cup = null;
    if (cupon && !prueba) {
      cup = await validarCupon(cupon, subtotal);
      if (!cup.ok) return res.status(400).json({ error: cup.error, cupon: false });
    }
    const descuento = cup ? cup.descuento : 0;
    const env = await leerEnvio();
    const envio = prueba || (cup && cup.envioGratis) ? 0 : env.gratisDesde != null && subtotal >= env.gratisDesde ? 0 : redondo(env.precio);
    const [pedido] = await db('pedidos', { method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ estado: 'pendiente', productos: lineas.map(({ caracteristicas, ...l }) => l), subtotal, envio, total: redondo(subtotal - descuento + envio), notas: prueba ? 'PRUEBA · cupón de administrador (gratis, no resta stock)' : null }) });
    // Campos de la versión 2 (si aún no se ha ejecutado el SQL nuevo, se ignoran sin romper el pago)
    const extra = {};
    if (cliente) { extra.user_id = cliente.id; extra.cliente_email = cliente.email; }
    if (cup) { extra.cupon = cup.codigo; extra.descuento = descuento; }
    if (Object.keys(extra).length) await db(`pedidos?id=eq.${pedido.id}`, { method: 'PATCH', body: JSON.stringify(extra) }).catch(() => {});
    let cuponStripe = null;
    if (descuento > 0) cuponStripe = await stripe('coupons', { amount_off: Math.round(descuento * 100), currency: 'eur', duration: 'once', max_redemptions: 1, name: `Cupón ${cup.codigo}`.slice(0, 40) });

    const origen = (req.headers.origin && /^https?:\/\//.test(req.headers.origin)) ? req.headers.origin : `https://${req.headers.host}`;
    const pz = require('./_plazo.js').plazoVarios(lineas.map(l => l.caracteristicas));
    const datos = {
      mode: 'payment',
      locale: 'es',
      client_reference_id: pedido.id,
      success_url: `${origen}/gracias?s={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origen}/carrito`,
      line_items: lineas.map(l => ({
        quantity: l.cantidad,
        price_data: {
          currency: 'eur',
          unit_amount: Math.round(l.precio * 100),
          product_data: { name: l.nombre.slice(0, 250), images: l.imagen && /^https:\/\//.test(l.imagen) ? [l.imagen] : undefined }
        }
      })),
      shipping_address_collection: { allowed_countries: ['ES'] },
      phone_number_collection: { enabled: true },
      shipping_options: [{ shipping_rate_data: {
        type: 'fixed_amount',
        display_name: prueba ? 'Envío gratis (pedido de prueba)' : envio ? `Envío a domicilio (${pz.min}–${pz.max} días laborables)` : `Envío gratis (${pz.min}–${pz.max} días laborables)`,
        fixed_amount: { amount: Math.round(envio * 100), currency: 'eur' },
        delivery_estimate: { minimum: { unit: 'business_day', value: pz.min }, maximum: { unit: 'business_day', value: pz.max } }
      } }],
      metadata: { pedido_id: pedido.id, numero: pedido.numero, prueba: prueba ? 'si' : 'no' },
      payment_intent_data: prueba ? undefined : { metadata: { pedido_id: pedido.id, numero: pedido.numero }, description: `Pedido #${pedido.numero} · EpicOutlet.es` },
      customer_email: cliente && cliente.email ? cliente.email : undefined,
      discounts: cuponStripe ? [{ coupon: cuponStripe.id }] : undefined
    };
    // Recuperar carritos: Stripe pide permiso para correos y, si no se paga en 2 h, avisa con un enlace para terminar la compra
    const extraCarrito = prueba ? {} : { consent_collection: { promotions: 'auto' }, after_expiration: { recovery: { enabled: true } }, expires_at: Math.floor(Date.now() / 1000) + 2 * 3600 };
    let sesion;
    try { sesion = await stripe('checkout/sessions', { ...datos, ...extraCarrito }); }
    catch (e) { if (!Object.keys(extraCarrito).length) throw e; sesion = await stripe('checkout/sessions', datos); } // si la cuenta no admite la recuperación, se paga igual
    await db(`pedidos?id=eq.${pedido.id}`, { method: 'PATCH', body: JSON.stringify({ stripe_session: sesion.id }) });
    return res.status(200).json({ url: sesion.url });
  } catch (e) {
    console.error('checkout', e);
    if (/no-cost|amount|minimum/i.test(e.message || '')) return res.status(500).json({ error: 'Stripe no ha aceptado el pedido de 0 €: activa «Pedidos sin coste» (No-cost orders) en Stripe → Configuración → Checkout. Detalle: ' + e.message });
    return res.status(500).json({ error: 'No se ha podido iniciar el pago. Inténtalo de nuevo en unos minutos.' });
  }
};
