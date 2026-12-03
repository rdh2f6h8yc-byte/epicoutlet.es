// Plazo estimado de entrega según desde dónde se envía cada producto (igual que en la tienda, index.html → plazo()).
// Almacén en España o la UE → 3–7 días laborables; almacén internacional → según el plazo del proveedor, o 8–15.
const PAISES_UE_TXT = /espa|spain|portugal|francia|france|alemania|germany|italia|italy|polonia|poland|b[ée]lgica|belgium|pa[ií]ses bajos|netherlands|chequia|czech|austria|irlanda|ireland/i;
function plazo(c) {
  const sp = (c && typeof c === 'object') ? c : {};
  const desde = Object.entries(sp).find(([k]) => /env[ií]a desde|ships from/i.test(k));
  if (desde && PAISES_UE_TXT.test(desde[1])) return { min: 3, max: 7, local: true };
  const pl = Object.entries(sp).find(([k]) => /plazo de entrega/i.test(k));
  const dias = pl ? parseInt(String(pl[1]).replace(/\D+/g, ' ').trim(), 10) : NaN;
  if (dias > 0 && dias < 60) { const max = Math.max(5, Math.round(dias * 5 / 7) + 1); return { min: Math.max(3, Math.round(max * 0.55)), max, local: false }; }
  return { min: 8, max: 15, local: false };
}
function plazoVarios(lista) {
  return (lista || []).reduce((a, c) => { const q = plazo(c); return { min: Math.max(a.min, q.min), max: Math.max(a.max, q.max), local: a.local && q.local }; }, { min: 3, max: 7, local: true });
}
module.exports = { plazo, plazoVarios };
