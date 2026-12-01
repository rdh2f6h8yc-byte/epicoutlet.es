// Vigilante de la revisión de stock.
// El plan gratuito de Vercel solo deja un cron al día, así que la propia tienda se encarga del resto:
// cuando entra cualquier visita (o Google lee el feed o el sitemap), se mira cómo va la revisión y
// · si hace más de 3 h de la última revisión completa → empieza una nueva;
// · si hay una a medias que lleva más de 3 min sin avanzar → la reanuda donde se quedó.
// La llamada va firmada con la clave interna del servidor (no hay ninguna clave pública nueva).
const crypto = require('crypto');
const { db, claveSupabase, CFG } = require('./_srv.js');

const BASE = (CFG.sitioUrl || 'https://www.epicoutlet.es').replace(/\/$/, '');
const CADA_MS = 3 * 3600e3;          // una revisión completa cada 3 horas
const PARADA_MS = 3 * 60000;         // una revisión sin latido en 3 minutos se considera parada
const MIRAR_CADA_MS = 2 * 60000;     // cada instancia mira como mucho cada 2 minutos

const claveInterna = () => crypto.createHmac('sha256', String(claveSupabase() || 'x')).update('eo-sync').digest('hex');

let ultimaMirada = 0;
async function vigilar() {
  if (CFG.catalogoPausado) return;   // catálogo en pausa: no hay nada que revisar
  if (Date.now() - ultimaMirada < MIRAR_CADA_MS) return;
  ultimaMirada = Date.now();
  try {
    const f = await db('ajustes?clave=eq.sync&select=valor');
    const S = (f && f[0] && f[0].valor) || {};
    const ahora = Date.now();
    const latido = S.latido || S.enCurso;
    const toca = S.enCurso
      ? !latido || ahora - new Date(latido).getTime() > PARADA_MS
      : !S.ultima || !S.ultima.fecha || ahora - new Date(S.ultima.fecha).getTime() > CADA_MS;
    if (!toca) return;
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
    await fetch(`${BASE}/api/sincronizar?vigia=1`, { method: 'POST', headers: { 'x-sync-clave': claveInterna() }, signal: ctl.signal }).catch(() => {});
    clearTimeout(t);
  } catch (e) {}
}

module.exports = { vigilar, claveInterna, BASE, CADA_MS };
