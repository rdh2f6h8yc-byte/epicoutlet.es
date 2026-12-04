// Conexión con la API oficial de AliExpress (Open Platform, app de Dropshipping).
// Claves en Vercel: ALIEXPRESS_APP_KEY y ALIEXPRESS_APP_SECRET (nunca en GitHub).
// El permiso de la cuenta (access_token / refresh_token) se guarda en ajustes → clave «aliexpress»,
// que solo puede leer el administrador.
const crypto = require('crypto');
const { db, CFG } = require('./_srv.js');

const GATEWAY = 'https://api-sg.aliexpress.com';
const SITIO = (CFG.sitioUrl || 'https://www.epicoutlet.es').replace(/\/$/, '');
const RETORNO = SITIO + '/admin';
const APP_KEY = () => process.env.ALIEXPRESS_APP_KEY || '';
const APP_SECRET = () => process.env.ALIEXPRESS_APP_SECRET || '';
const configurado = () => !!(APP_KEY() && APP_SECRET());

// Firma: parámetros ordenados por nombre, «nombrevalor» seguidos (con la ruta delante en las
// llamadas de sistema), HMAC-SHA256 con el App Secret, en hexadecimal y mayúsculas.
function firmar(params, ruta = '') {
  const cadena = ruta + Object.keys(params).filter(k => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort().map(k => k + params[k]).join('');
  return crypto.createHmac('sha256', APP_SECRET()).update(cadena, 'utf8').digest('hex').toUpperCase();
}

async function enviar(url, params) {
  const cuerpo = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') cuerpo.append(k, String(v));
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body: cuerpo, signal: ctl.signal });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { throw new Error(`AliExpress respondió algo inesperado (${r.status})`); }
    return j;
  } finally { clearTimeout(t); }
}

function errorDe(j) {
  if (!j) return 'sin respuesta';
  if (j.error_response) return j.error_response.msg || j.error_response.sub_msg || j.error_response.code;
  if (j.code && String(j.code) !== '0') return `${j.code}${j.message ? ': ' + j.message : ''}`;
  return null;
}

// Llamadas de sistema (/rest/auth/...)
async function sistema(ruta, extra) {
  if (!configurado()) throw new Error('Faltan ALIEXPRESS_APP_KEY y ALIEXPRESS_APP_SECRET en Vercel.');
  const p = { app_key: APP_KEY(), timestamp: Date.now(), sign_method: 'sha256', ...extra };
  p.sign = firmar(p, ruta);
  const j = await enviar(GATEWAY + '/rest' + ruta, p);
  const e = errorDe(j); if (e) throw new Error('AliExpress: ' + e);
  return j;
}

// Llamadas de negocio (/sync con method=aliexpress.ds....)
async function negocio(metodo, extra = {}) {
  const tk = await tokenVigente();
  const p = { app_key: APP_KEY(), method: metodo, timestamp: Date.now(), sign_method: 'sha256', access_token: tk, ...extra };
  p.sign = firmar(p);
  const j = await enviar(GATEWAY + '/sync', p);
  const e = errorDe(j); if (e) throw new Error('AliExpress: ' + e);
  return j;
}

/* ---------- permiso de la cuenta ---------- */
const leerAjuste = async () => { const f = await db('ajustes?clave=eq.aliexpress&select=valor'); return (f && f[0] && f[0].valor) || null; };
const guardarAjuste = v => db('ajustes', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ clave: 'aliexpress', valor: v }) });

function desdeToken(j, anterior = {}) {
  const ahora = Date.now();
  const ms = (abs, seg) => abs ? Number(abs) : seg ? ahora + Number(seg) * 1000 : null;
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token || anterior.refresh_token,
    expira: ms(j.expire_time, j.expires_in) || ahora + 24 * 3600e3,
    refresco_hasta: ms(j.refresh_token_valid_time, j.refresh_expires_in) || anterior.refresco_hasta || null,
    cuenta: j.user_nick || j.account || anterior.cuenta || '',
    conectado: new Date().toISOString()
  };
}

const urlAutorizar = () => `${GATEWAY}/oauth/authorize?response_type=code&force_auth=true&redirect_uri=${encodeURIComponent(RETORNO)}&client_id=${encodeURIComponent(APP_KEY())}&state=aliexpress`;

async function canjearCodigo(code) {
  const j = await sistema('/auth/token/create', { code });
  if (!j.access_token) throw new Error('AliExpress no ha devuelto el permiso. Vuelve a pulsar «Conectar».');
  const ant = await leerAjuste().catch(() => null) || {};
  const v = { ...ant, ...desdeToken(j) }; await guardarAjuste(v); return v;
}

async function tokenVigente() {
  const v = await leerAjuste();
  if (!v || !v.access_token) throw new Error('AliExpress no está conectado. Ve a Importar → Conectar AliExpress.');
  // se renueva solo cuando le queda menos de un día
  if (v.expira && v.expira - Date.now() < 24 * 3600e3 && v.refresh_token && (!v.refresco_hasta || v.refresco_hasta > Date.now())) {
    try {
      const j = await sistema('/auth/token/refresh', { refresh_token: v.refresh_token });
      if (j.access_token) { const n = { ...v, ...desdeToken(j, v) }; await guardarAjuste(n); return n.access_token; }
    } catch (e) { if (v.expira < Date.now()) throw new Error('El permiso de AliExpress ha caducado. Vuelve a pulsar «Conectar AliExpress».'); }
  }
  if (v.expira && v.expira < Date.now()) throw new Error('El permiso de AliExpress ha caducado. Vuelve a pulsar «Conectar AliExpress».');
  return v.access_token;
}

async function estado() {
  const v = await leerAjuste().catch(() => null);
  return { configurado: configurado(), conectado: !!(v && v.access_token && (!v.expira || v.expira > Date.now())), cuenta: v && v.cuenta, expira: v && v.expira, caducado: !!(v && v.expira && v.expira < Date.now()) };
}

/* ---------- productos ---------- */
const esAliExpress = u => /(^|\.)aliexpress\.[a-z.]+$/i.test(u.hostname) || /(^|\.)a\.aliexpress\.com$/i.test(u.hostname);
function idDeUrl(u) {
  const m = u.pathname.match(/\/item\/(?:[^/]*?)(\d{6,})\.html/) || u.href.match(/[?&](?:productId|product_id|itemId)=(\d{6,})/);
  return m ? m[1] : null;
}
const comoLista = x => Array.isArray(x) ? x : x && typeof x === 'object' ? (Object.values(x).find(Array.isArray) || []) : [];
const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? n : null; };
const texto = html => String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
const ESPANA = /^(es|spain|españa|espana)$/i;
// Envíos desde fuera de la UE (≤150 €): AliExpress cobra 3 € de arancel + 2 € de gestión por artículo, más IVA (21 %)
const TASAS_FUERA_UE = Math.round((3 + 2) * 1.21 * 100) / 100;   // 6,05 €
const PAISES_UE = /^(ES|PT|FR|DE|IT|PL|NL|BE|CZ|AT|IE|SK|HU|RO|BG|GR|SE|DK|FI|LU|SI|HR|EE|LV|LT|MT|CY)$/;
const desdeUE = (sku, env) => !!(sku && sku.espana) || !!(env && PAISES_UE.test(env.desde || ''));

async function resolverCorto(url) {   // enlaces cortos de la app (a.aliexpress.com/_xxx, s.click…)
  let u = url;
  for (let k = 0; k < 4 && !idDeUrl(u); k++) {
    try {
      const r = await fetch(u.href, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } });
      const loc = r.headers.get('location'); if (!loc) break;
      u = new URL(loc, u.href);
    } catch (e) { break; }
  }
  return u;
}

async function producto(url) {
  if (!idDeUrl(url)) url = await resolverCorto(url);
  const id = idDeUrl(url);
  if (!id) throw new Error('No encuentro el número del producto en ese enlace de AliExpress. Copia el enlace de la ficha (…/item/1005….html).');
  const j = await negocio('aliexpress.ds.product.get', { product_id: id, ship_to_country: 'ES', target_currency: 'EUR', target_language: 'es' });
  const raiz = j.aliexpress_ds_product_get_response || j;
  if (raiz.rsp_code && String(raiz.rsp_code) !== '200') throw new Error('AliExpress: ' + (raiz.rsp_msg || raiz.rsp_code));
  const r = raiz.result || {};
  const base = r.ae_item_base_info_dto || {};
  const fotos = String((r.ae_multimedia_info_dto || {}).image_urls || '').split(';').map(s => s.trim()).filter(s => /^https?:\/\//.test(s))
    .map(s => s.replace(/^http:/, 'https:'));

  // Variantes: precio, stock y desde dónde se envía
  const skus = comoLista(r.ae_item_sku_info_dtos).map(s => {
    const props = comoLista(s.ae_sku_property_dtos).map(p => ({ n: p.sku_property_name || '', v: p.property_value_definition_name || p.sku_property_value || '' }));
    const desde = (props.find(p => /ships? from|enviar desde|env[ií]o desde|lugar de env/i.test(p.n)) || {}).v || '';
    return {
      id: s.sku_id, attr: s.sku_attr || s.id || '', precio: num(s.offer_sale_price) || num(s.sku_price), pvp: num(s.sku_price),
      stock: num(s.sku_available_stock != null ? s.sku_available_stock : s.ipm_sku_stock) || 0,
      desde, espana: ESPANA.test(String(desde).trim()) || /espa|spain/i.test(desde),
      nombre: props.filter(p => !/ships? from|enviar desde|env[ií]o desde/i.test(p.n)).map(p => p.v).join(' / '),
      o: Object.fromEntries(props.filter(p => p.n && p.v && !/ships? from|enviar desde|env[ií]o desde|lugar de env/i.test(p.n)).map(p => [p.n, p.v])),
      img: (comoLista(s.ae_sku_property_dtos).map(p => p.sku_image).find(Boolean) || '').replace(/^\/\//, 'https://').replace(/^http:/, 'https:')
    };
  }).filter(s => s.precio);

  const conStock = skus.filter(s => s.stock > 0);
  const deEspana = conStock.filter(s => s.espana);
  const elegido = (deEspana.length ? deEspana : conStock.length ? conStock : skus).sort((a, b) => a.precio - b.precio)[0] || {};

  const caracteristicas = {};
  for (const p of comoLista(r.ae_item_properties)) { if (p.attr_name && p.attr_value && !/^(none|no brand|ninguno|other|otro)$/i.test(String(p.attr_value).trim()) && Object.keys(caracteristicas).length < 20) caracteristicas[String(p.attr_name).slice(0, 60)] = String(p.attr_value).slice(0, 200); }
  if (elegido.nombre) caracteristicas['Variante'] = elegido.nombre;
  if (elegido.desde) caracteristicas['Se envía desde'] = elegido.espana ? 'España' : elegido.desde;
  // coste real = producto + envío a España (para que el margen también cubra el envío)
  const env = elegido.precio ? await envioPara(id, elegido.id, 1, elegido.espana) : null;
  const log = r.logistics_info_dto || {};
  const tasas = elegido.precio && !desdeUE(elegido, env) ? TASAS_FUERA_UE : 0;   // aranceles y gestión de aduanas
  if (env && env.dias && env.dias < 99) caracteristicas['Plazo de entrega'] = `${env.dias} días como máximo`;
  else if (log.delivery_time) caracteristicas['Plazo de entrega'] = `${log.delivery_time} días`;

  const marca = (comoLista(r.ae_item_properties).find(p => /^(brand name|marca)$/i.test(p.attr_name || '')) || {}).attr_value || '';
  return {
    tipo: 'producto', url: `https://es.aliexpress.com/item/${id}.html`, proveedor: 'aliexpress',
    ventas: num(base.sales_count != null ? base.sales_count : base.order_count != null ? base.order_count : base.lastest_volume) || 0,
    valoracion: num(base.avg_evaluation_rating) || null, opiniones: num(base.evaluation_count) || 0,
    // coste real = producto + envío + (si viene de fuera de la UE) aranceles y gestión
    nombre: String(base.subject || '').trim(), precio: elegido.precio ? Math.round((elegido.precio + (env ? env.precio : 0) + tasas) * 100) / 100 : null, pvp: null,
    envio: env ? { precio: env.precio, dias: env.dias, servicio: env.code, desde: env.desde } : null, tasas, fueraUE: !!tasas,   // su «precio original» no vale como precio tachado
    moneda: 'EUR', imagenes: fotos, descripcion: texto(base.detail || base.mobile_detail).slice(0, 6000), marca: /^(none|no brand|ninguno)$/i.test(marca) ? '' : marca,
    sku: [id, elegido.id].filter(Boolean).join(':'), caracteristicas, estado: 'Nuevo', disponible: (elegido.stock || 0) > 0,
    aliexpress: { product_id: id, sku_id: elegido.id || null, sku_attr: elegido.attr || '', desde_espana: !!elegido.espana, variantes: skus.length, stock: elegido.stock || 0,
      skus: skus.map(s => ({ id: s.id, attr: s.attr, espana: s.espana, desde: s.desde, stock: s.stock, precio: s.precio, nombre: s.nombre, o: s.o, img: s.img, tasas: desdeUE(s, { desde: s.desde }) ? 0 : TASAS_FUERA_UE })),
      envio: env ? env.precio : 0, base: elegido.id || null }
  };
}

/* ---------- listas: búsquedas y categorías de AliExpress ---------- */
// Admite enlaces de búsqueda (…/w/wholesale-auriculares.html?shipFromCountry=ES) y de categoría
// (…/category/100005062/…html). Devuelve 50 productos por página; el detalle de cada uno se lee al importar.
function busquedaDeUrl(u) {
  const q = u.searchParams;
  let palabra = q.get('SearchText') || q.get('searchText') || q.get('keywords') || q.get('q') || '';
  const w = u.pathname.match(/\/w\/wholesale-([^/]+?)\.html/i);
  if (!palabra && w) palabra = decodeURIComponent(w[1]).replace(/[-+]/g, ' ');
  const c = u.pathname.match(/\/category\/(\d+)/i);
  const cat = q.get('categoryId') || q.get('catId') || (c ? c[1] : '');
  if (!palabra && c) { const n = u.pathname.match(/\/category\/\d+\/([^/.]+)\.html/i); if (n) palabra = decodeURIComponent(n[1]).replace(/[-+]/g, ' '); }
  return { palabra: palabra.trim(), cat, desde: (q.get('shipFromCountry') || '').toUpperCase(), pagina: Math.max(1, parseInt(q.get('_p'), 10) || 1) };
}
// busca en cualquier parte de la respuesta la lista de productos (los nombres de campo varían)
function productosDe(o, prof = 0) {
  if (!o || typeof o !== 'object' || prof > 7) return null;
  if (Array.isArray(o)) {
    if (o.length && o.every(x => x && typeof x === 'object') && o.some(x => x.itemId || x.item_id || x.product_id || x.productId)) return o;
    for (const x of o) { const r = productosDe(x, prof + 1); if (r) return r; }
    return null;
  }
  for (const v of Object.values(o)) { const r = productosDe(v, prof + 1); if (r) return r; }
  return null;
}
function totalDe(o, prof = 0) {
  if (!o || typeof o !== 'object' || prof > 6) return null;
  for (const [k, v] of Object.entries(o)) {
    if (/^(totalCount|total_count|total_record_count|totalResults)$/i.test(k) && isFinite(+v)) return +v;
    const r = typeof v === 'object' ? totalDe(v, prof + 1) : null; if (r != null) return r;
  }
  return null;
}
const POR_PAGINA = 50;
async function lista(url) {
  const b = busquedaDeUrl(url);
  if (!b.palabra && !b.cat) throw new Error('Pega el enlace de un producto, de una búsqueda (es.aliexpress.com/w/wholesale-...) o de una categoría de AliExpress.');
  const j = await negocio('aliexpress.ds.text.search', {
    keyWord: b.palabra || undefined, categoryId: b.cat || undefined, local: 'es_ES', countryCode: 'ES', currency: 'EUR',
    sortBy: 'orders,desc', pageSize: POR_PAGINA, pageIndex: b.pagina
  });
  const filas = productosDe(j) || [];
  const total = totalDe(j);
  const productos = filas.map(x => {
    const id = String(x.itemId || x.item_id || x.product_id || x.productId || '').replace(/\D/g, '');
    const foto = x.itemMainPic || x.item_main_pic || x.product_main_image_url || x.imageUrl || '';
    return {
      url: `https://es.aliexpress.com/item/${id}.html`,
      nombre: String(x.title || x.product_title || x.subject || '').trim(),
      precio: num(x.targetSalePrice || x.salePrice || x.target_sale_price || x.sale_price || x.app_sale_price),
      pvp: null,
      imagenes: foto ? [String(foto).replace(/^\/\//, 'https://').replace(/^http:/, 'https:')] : [],
      disponible: true, estado: 'Nuevo'
    };
  }).filter(p => /\d{6,}/.test(p.url) && p.nombre);
  const sig = new URL(url.href); sig.searchParams.set('_p', String(b.pagina + 1));
  return {
    tipo: 'lista', completos: false, proveedor: 'aliexpress', origen: 'https://es.aliexpress.com', url: url.href, pagina: b.pagina,
    titulo: `AliExpress: ${b.palabra || 'categoría ' + b.cat}${b.desde === 'ES' ? ' (envío desde España)' : ''}`,
    soloEspana: b.desde === 'ES',
    hayMas: total != null ? b.pagina * POR_PAGINA < total : productos.length >= POR_PAGINA - 5,
    siguiente: sig.href, total, productos
  };
}

/* ---------- pedidos ---------- */
// Provincia a partir del código postal (las dos primeras cifras)
const PROVINCIAS = ['', 'Álava', 'Albacete', 'Alicante', 'Almería', 'Ávila', 'Badajoz', 'Baleares', 'Barcelona', 'Burgos', 'Cáceres', 'Cádiz', 'Castellón', 'Ciudad Real', 'Córdoba',
  'A Coruña', 'Cuenca', 'Girona', 'Granada', 'Guadalajara', 'Gipuzkoa', 'Huelva', 'Huesca', 'Jaén', 'León', 'Lleida', 'La Rioja', 'Lugo', 'Madrid', 'Málaga', 'Murcia', 'Navarra',
  'Ourense', 'Asturias', 'Palencia', 'Las Palmas', 'Pontevedra', 'Salamanca', 'Santa Cruz de Tenerife', 'Cantabria', 'Segovia', 'Sevilla', 'Soria', 'Tarragona', 'Teruel', 'Toledo',
  'Valencia', 'Valladolid', 'Bizkaia', 'Zamora', 'Zaragoza', 'Ceuta', 'Melilla'];
const provinciaDe = (cp, estado) => PROVINCIAS[parseInt(String(cp || '').slice(0, 2), 10)] || estado || '';

function buscarLista(o, campo, prof = 0) {   // primera lista de objetos que tengan ese campo
  if (!o || typeof o !== 'object' || prof > 7) return null;
  if (Array.isArray(o)) { if (o.some(x => x && typeof x === 'object' && x[campo] != null)) return o; for (const x of o) { const r = buscarLista(x, campo, prof + 1); if (r) return r; } return null; }
  for (const v of Object.values(o)) { const r = buscarLista(v, campo, prof + 1); if (r) return r; }
  return null;
}

// Formas de envío de una variante a España: se prefiere la que sale de España y, después, la más barata y rápida
// precio del envío: «shipping_fee_format» trae el importe con moneda; «shipping_fee_cent» a veces viene en céntimos
function precioEnvio(o) {
  const f = String(o.shipping_fee_format || '').replace(/[^\d,.]/g, '');
  if (f) { const n = parseFloat(f.includes(',') && !f.includes('.') ? f.replace(',', '.') : f.replace(/,/g, '')); if (isFinite(n)) return n; }
  const c = String(o.shipping_fee_cent == null ? '' : o.shipping_fee_cent);
  if (!c) return 0;
  return /[.,]/.test(c) ? num(c) || 0 : (parseInt(c, 10) || 0) / 100;
}

async function envioPara(productId, skuId, cantidad, desdeEspana) {
  try {
    const j = await negocio('aliexpress.ds.freight.query', { queryDeliveryReq: JSON.stringify({
      quantity: cantidad, shipToCountry: 'ES', productId: String(productId), selectedSkuId: skuId ? String(skuId) : undefined,
      language: 'es_ES', locale: 'es_ES', source: 'any', currency: 'EUR' }) });
    const ops = (buscarLista(j, 'code') || []).map(o => ({
      code: o.code, empresa: o.company || '', desde: String(o.ship_from_country || '').toUpperCase(),
      precio: o.free_shipping === true || o.free_shipping === 'true' ? 0 : precioEnvio(o),
      dias: num(o.max_delivery_days) || 99
    }));
    if (!ops.length) return null;
    if (desdeEspana) {
      const es = ops.filter(o => o.desde === 'ES');
      // variante de almacén en España sin opción española en la respuesta: no se fuerza ninguna forma de envío
      // (AliExpress usa la de esa variante) para no acabar enviándolo desde China
      if (!es.length) return { code: null, empresa: '', desde: 'ES', precio: Math.min(...ops.map(o => o.precio)), dias: Math.min(...ops.map(o => o.dias)), incierto: true };
      return es.sort((a, b) => a.precio - b.precio || a.dias - b.dias)[0];
    }
    return ops.sort((a, b) => a.precio - b.precio || a.dias - b.dias)[0];
  } catch (e) { return null; }
}

// Crea el pedido en AliExpress. lineas: [{ url, sku_id, cantidad }]. Devuelve los números de pedido de AliExpress.
async function crearPedido({ ref, cliente, direccion, telefono, lineas, pagar = false }) {
  const items = [];
  let coste = 0;
  for (const l of lineas) {
    const d = await producto(new URL(l.url));
    const ae = d.aliexpress || {};
    const sku = (ae.skus || []).find(s => String(s.id) === String(l.sku_id || '')) || (ae.skus || []).find(s => String(s.id) === String(ae.sku_id)) || {};
    if (!sku.attr && ae.variantes > 1) throw new Error(`No encuentro la variante de «${d.nombre.slice(0, 50)}» en AliExpress`);
    if (sku.stock != null && sku.stock < l.cantidad) throw new Error(`«${d.nombre.slice(0, 50)}» ya no tiene stock suficiente en AliExpress`);
    const env = await envioPara(ae.product_id, sku.id, l.cantidad, sku.espana);
    items.push({ product_id: Number(ae.product_id), product_count: l.cantidad, sku_attr: sku.attr || '', logistics_service_name: env && env.code ? env.code : undefined, order_memo: '' });
    coste += (sku.precio || 0) * l.cantidad + (env ? env.precio : 0) + (desdeUE(sku, env) ? 0 : TASAS_FUERA_UE);
  }
  const tel = String(telefono || '').replace(/[^\d+]/g, '');
  const movil = tel.replace(/^\+?34/, '').replace(/^\+/, '');
  const dir = direccion || {};
  const nombre = String(cliente || '').trim();
  const pet = {
    out_order_id: String(ref || '').slice(0, 64),
    logistics_address: {
      full_name: nombre, contact_person: nombre, address: dir.line1 || '', address2: dir.line2 || '', city: dir.city || '',
      province: provinciaDe(dir.postal_code, dir.state), zip: dir.postal_code || '', country: dir.country || 'ES',
      phone_country: '+34', mobile_no: movil, locale: 'es_ES'
    },
    product_items: items
  };
  const j = await negocio('aliexpress.ds.order.create', {
    param_place_order_request4_open_api_d_t_o: JSON.stringify(pet),
    ds_extend_request: JSON.stringify({ payment: { pay_currency: 'EUR', try_to_pay: pagar ? 'true' : 'false' } })
  });
  const r = (j.aliexpress_ds_order_create_response || {}).result || j.result || {};
  if (r.is_success === false || r.error_code) throw new Error('AliExpress no ha aceptado el pedido: ' + (r.error_msg || r.error_code || 'motivo desconocido'));
  const nums = comoLista(r.order_list).map(String).filter(Boolean);
  if (!nums.length) throw new Error('AliExpress no ha devuelto el número de pedido');
  return { pedidos: nums, coste: Math.round(coste * 100) / 100 };
}

// Estado y seguimiento de un pedido de AliExpress
async function estadoPedido(orderId) {
  let estado = '', segs = [];
  try {
    const j = await negocio('aliexpress.trade.ds.order.get', { single_order_query: JSON.stringify({ order_id: String(orderId) }) });
    const r = (j.aliexpress_trade_ds_order_get_response || {}).result || j.result || {};
    estado = String(r.order_status || '');
    segs = (buscarLista(r, 'logistics_no') || []).map(l => ({ numero: l.logistics_no, empresa: l.logistics_service || l.logistics_company || '' }));
  } catch (e) {}
  if (!segs.length) {
    try {
      const t = await negocio('aliexpress.ds.order.tracking.get', { ae_order_id: String(orderId), language: 'es_ES' });
      segs = (buscarLista(t, 'mail_no') || []).map(l => ({ numero: l.mail_no, empresa: l.carrier_name || '' }));
    } catch (e) {}
  }
  return { estado, seguimiento: segs.filter(s => s.numero) };
}

module.exports = { TASAS_FUERA_UE, estadoPedido, crearPedido, provinciaDe, lista, idDeUrl, configurado, urlAutorizar, canjearCodigo, estado, producto, esAliExpress, negocio, firmar, RETORNO };
