// Títulos y descripciones de producto pensados para Google y para que el cliente entienda qué compra.
// Los títulos de AliExpress son listas de palabras clave de 150 caracteres; aquí se dejan en una frase clara.

const RELLENO = /\b(20\d\d|nuev[oa]s?|new|original|hot|venta caliente|m[aá]s vendid[oa]s?|best ?seller|envío gratis|free shipping|dropshipping|gota de env[ií]o|al por mayor|wholesale|alta calidad|high quality|1 ?pc|1 ?pcs|pcs)\b/gi;
const FINAL_FEO = /\s+(de|del|para|con|y|e|o|u|a|en|el|la|los|las|un|una|por|sin|tipo|estilo|-|–|&)$/i;
const MARCAS = ['Apple', 'Samsung', 'Xiaomi', 'Huawei', 'Sony', 'Nintendo', 'Lego', 'Disney', 'Navidad', 'Halloween', 'Bluetooth', 'Android', 'Windows', 'Tesla', 'Toyota', 'Bmw', 'Audi', 'Mercedes', 'Volkswagen', 'Seat', 'Ford', 'Honda', 'Lenovo', 'Dji', 'Gopro', 'Montessori', 'Baofeng', 'Anker', 'Ugreen', 'Baseus', 'Logitech', 'Pandora'];

function capitalizar(t, marca) {
  const proteger = new Set([...String(marca || '').split(/\s+/), ...MARCAS].filter(Boolean).map(x => x.toLowerCase()));
  let primero = true;
  return t.split(' ').map(w => {
    let r = w;
    // «Juguete Sensorial Antiestrés» → «juguete sensorial antiestrés», pero se respetan siglas (USB, LED, TDAH) y modelos (X12, 4K)
    if (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñü]+$/.test(w) && !proteger.has(w.toLowerCase())) r = w.toLowerCase();
    if (primero && r) { r = r.charAt(0).toUpperCase() + r.slice(1); primero = false; }
    return r;
  }).join(' ');
}

function tituloCorto(nombre, marca, max = 70) {
  let t = String(nombre || '').replace(RELLENO, ' ').replace(/[【】\[\]{}|]/g, ' ').replace(/\s*,\s*,+/g, ',').replace(/\s+/g, ' ').replace(/^[\s,.\-–]+|[\s,.\-–]+$/g, '');
  if (!t) return String(nombre || '').trim();
  const trozos = t.split(/\s*[,;]\s*/).filter(Boolean);
  let out = trozos[0];
  for (const tr of trozos.slice(1)) { if ((out + ', ' + tr).length > max) break; out += ', ' + tr; }
  if (out.length > max) {
    out = out.slice(0, max + 1).replace(/\s+\S*$/, '');
  }
  for (let k = 0; k < 4; k++) out = out.replace(FINAL_FEO, '').replace(/[\s,.\-–]+$/, '');
  if (out.length < 12) out = t.slice(0, max).replace(/\s+\S*$/, '');
  return capitalizar(out, marca);
}

// ¿La descripción que hay sirve? (vacía, igual al título o basura de la ficha del proveedor → no)
function descripcionUtil(desc, nombre) {
  const d = String(desc || '').replace(/\s+/g, ' ').trim();
  if (d.length < 120) return false;
  if (nombre && d.toLowerCase().startsWith(String(nombre).toLowerCase().slice(0, 60)) && d.length < String(nombre).length + 80) return false;
  const letras = (d.match(/[a-záéíóúñ]/gi) || []).length;
  if (letras / d.length < 0.6) return false;
  if (/[一-鿿]/.test(d)) return false;   // texto en chino
  return true;
}

const OMITIR = /^(se envía desde|plazo de entrega|variante|origen|origin|place of origin|lugar de origen|model number|número de modelo|certificaci|cn|hign-concerned|high-concerned|semi_choice|choice|is_customized)/i;

function limpiarDescripcion(desc) {
  return String(desc || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l && !/aliexpress|whatsapp|wechat|contact us|cont[aá]ctenos|feedback|5 estrellas|five star|tienda de|our store|nuestra tienda|https?:\/\//i.test(l))
    .join('\n').slice(0, 3000).trim();
}

// Descripción escrita a partir del título completo y de las características del producto
function descripcionDe({ nombre, titulo, caracteristicas, marca, estado }) {
  const spec = Object.entries(caracteristicas || {}).filter(([k, v]) => k && v && !String(k).startsWith('_') && typeof v !== 'object' && !OMITIR.test(k) && String(v).length < 80).slice(0, 8);
  const extra = String(nombre || '').split(/\s*,\s*/).slice(1).filter(x => x.length > 3 && x.length < 70).slice(0, 5);
  const L = [];
  L.push(`${titulo || tituloCorto(nombre, marca)}${marca ? ` de ${marca}` : ''}.${estado && estado !== 'Nuevo' ? '' : ' Producto nuevo, con su embalaje.'}`);
  const lim = x => { x = x.replace(RELLENO, ' ').replace(/\s+/g, ' ').trim(); for (let k = 0; k < 4; k++) x = x.replace(FINAL_FEO, '').trim(); return x; };
  const tl = String(titulo || '').toLowerCase();
  const ex = extra.map(lim).filter(x => x.length > 3 && !tl.includes(x.toLowerCase()));
  if (ex.length) L.push('Más detalles: ' + ex.map(x => x.charAt(0).toLowerCase() + x.slice(1)).join(', ') + '.');
  if (spec.length) L.push('Características:\n' + spec.map(([k, v]) => `• ${k}: ${v}`).join('\n'));
  L.push('Envío a toda España con número de seguimiento. Tienes 14 días para devolverlo y 3 años de garantía. Pago seguro con tarjeta, Apple Pay o Google Pay.');
  return L.join('\n\n');
}

// Cambios para un producto: título corto, descripción útil, características y marca del proveedor si faltan
function mejoras(p, d) {
  const cambios = {};
  const original = (d && d.nombre) || p.nombre;
  const titulo = tituloCorto(original, p.marca || (d && d.marca));
  if (titulo && titulo !== p.nombre && String(p.nombre || '').length > 75) cambios.nombre = titulo;
  const carac = { ...((d && d.caracteristicas) || {}), ...(p.caracteristicas || {}) };
  if (d && d.caracteristicas) for (const k of ['Se envía desde', 'Plazo de entrega']) if (d.caracteristicas[k]) carac[k] = d.caracteristicas[k];
  if (JSON.stringify(carac) !== JSON.stringify(p.caracteristicas || {})) cambios.caracteristicas = carac;
  if (!p.marca && d && d.marca && d.marca.length < 40) cambios.marca = d.marca;
  if (!descripcionUtil(p.descripcion, p.nombre)) {
    const delProv = limpiarDescripcion(d && d.descripcion);
    cambios.descripcion = descripcionUtil(delProv, original)
      ? `${descripcionDe({ nombre: original, titulo: cambios.nombre || p.nombre, caracteristicas: {}, marca: cambios.marca || p.marca, estado: p.estado }).split('\n\n')[0]}\n\n${delProv}`
      : descripcionDe({ nombre: original, titulo: cambios.nombre || p.nombre, caracteristicas: carac, marca: cambios.marca || p.marca, estado: p.estado });
  }
  return cambios;
}

module.exports = { tituloCorto, descripcionDe, descripcionUtil, mejoras };
