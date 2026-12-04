// Variantes de producto (color, talla, modelo…) a partir de las de AliExpress.
// Se guardan en caracteristicas._variantes (las claves que empiezan por «_» no se muestran como características):
//   [{ id: sku de AliExpress, o: { Color: 'Rojo', Talla: 'M' }, n: 'Rojo / M', d: diferencia de precio con el precio del producto, s: stock, img }]
// El precio de cada variante = precio del producto + d, así se respetan los precios que hayas cambiado a mano.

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

const MAX = 40;

// d: lo que devuelve AE.producto. aj: ajustes de precios. cat: categoría del producto.
function construir(d, aj, cat) {
  const ae = (d && d.aliexpress) || {};
  const skus = (ae.skus || []).filter(s => s && s.precio && s.o && Object.keys(s.o).length);
  if (skus.length < 2) return [];
  const envio = Number(ae.envio) || 0;
  const coste = s => s.precio + envio + (s.tasas || 0);
  // una sola entrada por combinación (la misma talla/color puede salir desde China y desde España): la mejor para el cliente
  const porCombo = new Map();
  for (const s of skus) {
    const k = JSON.stringify(Object.entries(s.o).sort());
    const a = porCombo.get(k);
    const mejor = !a || (s.stock > 0 && !(a.stock > 0)) || ((s.stock > 0) === (a.stock > 0) && ((s.espana && !a.espana) || (s.espana === a.espana && coste(s) < coste(a))));
    if (mejor) porCombo.set(k, s);
  }
  const lista = [...porCombo.values()];
  if (lista.length < 2) return [];
  const base = skus.find(s => String(s.id) === String(ae.base)) || lista.filter(s => s.stock > 0).sort((a, b) => coste(a) - coste(b))[0] || lista[0];
  const pBase = precioCon(aj, coste(base), cat);
  return lista.slice(0, MAX).map(s => {
    const p = precioCon(aj, coste(s), cat);
    return { id: String(s.id), o: s.o, n: Object.values(s.o).join(' / '), d: pBase && p ? Math.round((p - pBase) * 100) / 100 : 0, s: Math.max(0, Math.min(99, s.stock || 0)), img: s.img || undefined };
  }).sort((a, b) => a.n.localeCompare(b.n, 'es', { numeric: true }));
}

// Quita las claves internas («_…») para mostrar las características
const visibles = c => Object.fromEntries(Object.entries(c || {}).filter(([k]) => !String(k).startsWith('_')));
const deProducto = c => Array.isArray(c && c._variantes) ? c._variantes : [];

module.exports = { construir, precioCon, visibles, deProducto };
