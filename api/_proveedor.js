// Lectura del proveedor (stock y precio). La usan la revisión diaria (/api/sincronizar)
// y el pago (/api/checkout), que lo comprueba en directo antes de cobrar.
const { UA, extraerHTML, shopifyBase, desdeShopify } = require('./_util.js');
const espera = ms => new Promise(r => setTimeout(r, ms));

async function conTiempo(url, opt = {}, ms = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opt, signal: ctl.signal, redirect: 'follow' }); } finally { clearTimeout(t); }
}

const basesShopify = {};
function baseDe(origen) {
  // se guarda la promesa para que las peticiones en paralelo esperen a la misma respuesta
  if (!basesShopify[origen]) basesShopify[origen] = (async () => {
    for (let intento = 0; intento < 2; intento++) {
      try { const r = await conTiempo(origen + '/', { headers: { 'User-Agent': UA } }); if (r.ok) return shopifyBase(await r.text(), origen + '/'); } catch (e) {}
      await espera(1500);
    }
    return null;
  })();
  return basesShopify[origen];
}

// Lee disponibilidad y precio del proveedor. Devuelve { disponible, precio }, o null si no se ha podido saber
// (bloqueo, demasiadas peticiones, error del servidor…): en ese caso no se toca nada.
async function pedirJS(url) {
  for (let intento = 0; intento < 2; intento++) {
    const r = await conTiempo(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (r.status === 429 || r.status >= 500) { await espera(1200); continue; }
    return r;
  }
  return null;
}
async function leerProveedor(url) {
  const u = new URL(url);
  // AliExpress: API oficial de dropshipping (si no está conectado o falla, no se toca nada)
  const AE = require('./_aliexpress.js');
  if (AE.esAliExpress(u)) {
    try { const d = await AE.producto(u); return { disponible: !!d.disponible, precio: d.precio, stock: d.aliexpress ? d.aliexpress.stock : null, aliexpress: true, skus: d.aliexpress ? d.aliexpress.skus : [] }; }
    catch (e) { return null; }
  }
  const handle = (u.pathname.match(/\/products\/([^/?#]+)/) || [])[1];
  if (handle) {
    const sb = await baseDe(u.origin);
    if (sb) {
      // Tienda Shopify (aunque la web sea a medida): su respuesta es la fiable
      const r = await pedirJS(`${sb}/products/${handle}.js`);
      if (!r) return null;
      if (r.status === 404) return { disponible: false, precio: null, retirado: true };
      if (!r.ok) return null;
      const txt = await r.text();
      if (!/^\s*\{/.test(txt)) return null;               // página de bloqueo o de verificación, no datos
      const d = desdeShopify(JSON.parse(txt), u.origin);
      return { disponible: d.disponible, precio: d.precio };
    }
  }
  const r = await conTiempo(url, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!r.ok) return null;                                  // un 404 de una web desconocida no basta para darlo por retirado
  const d = await extraerHTML((await r.text()).slice(0, 3000000), r.url || url);
  if (!d.nombre) return null;
  return { disponible: d.disponible !== false, precio: d.precio };
}

module.exports = { leerProveedor, conTiempo, espera, pedirJS, baseDe };
