// Catálogo centrado: EpicOutlet = regalos originales (joyas y accesorios, juguetes y juegos, papelería bonita y gadgets tech).
// Lo que no encaja (ropa de maternidad, herramientas, cocina, coche…) y lo que usa marcas o personajes con derechos pasa a borrador.
// Pasar a borrador no borra nada: se puede volver a publicar desde el panel.

const N = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// Marcas y personajes con derechos: Google Merchant suspende por imitaciones y no se pueden vender sin licencia
const PROTEGIDO = /\b(hello ?kitty|sanrio|kuromi|cinnamoroll|my ?melody|pompompurin|pochacco|pokemon|pikachu|disney|marvel|spider-?man|avengers|stitch|mickey|minnie|frozen|elsa|barbie|genshin|naruto|one piece|dragon ?ball|demon slayer|kimetsu|jujutsu|attack on titan|chainsaw man|harry potter|hogwarts|star wars|mandalorian|baby yoda|lego|jorge el curioso|curious george|devil ?may ?cry|dmc|nintendo|super ?mario|zelda|sonic|minecraft|roblox|fortnite|among us|squishmallow|labubu|pop ?mart|sylvanian|peppa|paw patrol|patrulla canina|bluey|cocomelon|batman|superman|dc comics|hama|chanel|gucci|louis vuitton|dior|cartier|tiffany|pandora|rolex|nike|adidas|banda de rock famos|beatles|yellow submarine|bts|blackpink|stanley|owala|labubus?|death note|jjk|gojo|geto|tomodachi|eevee|umbreon|espeon|sylveon|jolteon|flareon|vin diesel|toretto|rapidos? y furiosos?|sitcom|circo magico|xilion|swarovski|rilakkuma|shin-?chan|needoh|schylling|snot-?rod|wingo|hunters|tetris|undertale|kpop demon|pixar|cars)\b/;

const PAP_FUERTE = /boligrafo|lapiz|lapices|estuche|cuaderno|libreta|notas adhesivas|borrador|rotulador|resaltador|tijeras de oficina|cortador de papel|grapadora/;
const JUG_FUERTE = /llavero|masa de juego|plastilina|kits? de modelos?|juguete|rompecabezas|puzzle|maqueta|juego de mesa|juegos de mesa|peluche|montessori|antiestres|fidget|squishy/;
const FUERA = [   // [regla, motivo, ¿se salva si es claramente papelería o juguete?]
  [/sexual|erotic|para adultos.*pareja|lenceria|bdsm/, 'Contenido para adultos'],
  [/(para|de) (los )?(perros|gatos|mascotas)\b|juguetes? (\w+ )?para (perros|gatos|mascotas)|cachorro|gatito/, 'Productos para mascotas', 'pap'],
  [/maternidad|embaraz|lactancia|premama|postparto|posparto/, 'Ropa y cuidado de maternidad'],
  [/\bpanal|cochecito|portabebe|babero|banera|alfombrilla de bano|cambiador|chupete|biberon|sacaleches/, 'Cuidado del bebé', 'ambos'],
  [/destornillador|alicate|martillo|llave inglesa|taladro|lijadora|\bbroca|sierra\b|soldador|tenaza|cortador de alambre|cortaalambre|pinzas para cuentas|herramienta|cierre de langosta|alambre de|abalorios para hacer|accesorios de joyeria diy|hallazgos de joyeria|fornituras|kit de costura|punzon|cuentas sueltas|para hacer joyas|venta al por mayor|\blote\b|escoba|recogedor|azulejo|lechada|pintura de diamantes|moldes? de silicona/, 'Herramientas y materiales', 'ambos'],
  [/rodillo|hornear|reposteria|pizza|sarten|cuchillo de cocina|molde para (pastel|tarta|galleta)|utensilio de cocina/, 'Cocina'],
  [/automo|(?<!llaveros? de )coche\b(?! de juguete)|pedal de freno|volante de coche|parabrisas|neumatico/, 'Coche', 'ambos'],
  [/salon de belleza|moxibusti|meridiano|depilaci|extension(es)? de pesta|unas postizas|esmalte de unas|pincel.*unas|unas diy/, 'Belleza profesional'],
  [/pantalon|vaquero|jeans|vestido|falda|camison|bata\b|pijama|ropa interior|bragas|sujetador|camiseta|sudadera|chaqueta|abrigo|calcetin|leggings/, 'Ropa', 'ambos']
];

const CATS = [
  ['papeleria', /boligrafo|lapiz|lapices|estuche|portalapices|cuaderno|libreta|notas adhesivas|post-?it|pegatina|borrador|goma de borrar|pluma estilografica|pluma\b|rotulador|marcador|agenda|washi|papeleria|grapadora|sello|bloc de notas|cinta adhesiva decorativa|clip|marcapaginas|tijeras escolares|material escolar/],
  ['juguetes', /juguete|juego de mesa|juegos de mesa|squishy|fidget|antiestres|rompecabezas|puzzle|peluche|montessori|mordedor|consola|sensorial|bloques de construccion|muneca|maqueta|kit de modelo|modelo de ensamblaje|cubo magico|yoyo|pelota|cometa|burbujas|slime|plastilina|arcilla/],
  ['joyas', /collar|pendiente|anillo|pulsera|gargantilla|broche|alfiler|llavero|colgante|cadena para (el )?telefono|cadena para movil|joyeria|joya|aretes|tobillera|horquilla|pinza para (el )?pelo|pasador|diadema|coletero|bandeja de exhibicion|joyero|reloj|gafas de sol|bolso|cartera|monedero|cinturon/],
  ['tecnologia', /auricular|cascos|altavoz|smartwatch|reloj inteligente|cargador|power ?bank|bateria externa|\bled\b|lampara|luz nocturna|proyector|usb|bluetooth|funda para (iphone|movil|telefono|airpods)|soporte para (movil|telefono|tablet)|tablet|teclado|raton|webcam|camara|mini ventilador|humidificador|gadget|electronic/]
];
const DESDE_AE = { 'joyas y accesorios': 'joyas', 'material de oficina y escolar': 'papeleria', 'bebe y juguetes': 'juguetes', 'juguetes': 'juguetes', bebe: 'juguetes' };
const AE_FUERA = /bricolaje|maternidad|automocion|belleza|hogar y jardin|ropa|cocina/;

function clasificar({ nombre, categoria }) {
  const t = N(nombre), c = N(categoria);
  const marca = t.match(PROTEGIDO);
  if (marca) return { accion: 'borrador', motivo: `Marca o personaje con derechos (${marca[1]})` };
  let cat = null;
  for (const [k, re] of CATS) if (re.test(t)) { cat = k; break; }
  // Juguetes de madera, maquetas y juegos van a juguetes aunque digan «herramienta» o «kit»
  const salva = { pap: PAP_FUERTE.test(t), ambos: PAP_FUERTE.test(t) || JUG_FUERTE.test(t) };
  for (const [re, motivo, salvo] of FUERA) if (re.test(t) && !(salvo && salva[salvo])) return { accion: 'borrador', motivo };
  if (!cat) cat = DESDE_AE[c] || null;
  if (!cat && AE_FUERA.test(c)) return { accion: 'borrador', motivo: 'Fuera de la temática de la tienda' };
  if (!cat) return { accion: 'mantener', categoria: categoria };
  return { accion: 'mantener', categoria: cat };
}

module.exports = { clasificar, PROTEGIDO };
