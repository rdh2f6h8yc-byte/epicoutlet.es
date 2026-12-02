// /api/admin?a=aliexpress&op=estado|url|token  (solo administrador)
const { esAdmin } = require('./_util.js');
const AE = require('./_aliexpress.js');
const { db } = require('./_srv.js');
const { claveInterna } = require('./_vigia.js');
const { pedirEnAliExpress } = require('./_ae-pedido.js');
const cuerpo = req => typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
const leerAj = async () => { const f = await db('ajustes?clave=eq.aliexpress&select=valor'); return (f && f[0] && f[0].valor) || {}; };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const op0 = String(req.query.op || '');
  // Pedido automático tras el pago: lo lanza el propio servidor (webhook de Stripe) con la clave interna
  if (op0 === 'pedir' && req.headers['x-sync-clave'] && req.headers['x-sync-clave'] === claveInterna()) {
    try {
      const aj = await leerAj();
      if (aj.auto === false) return res.status(200).json({ omitido: 'pedido automático desactivado' });
      return res.status(200).json(await pedirEnAliExpress(String(cuerpo(req).id || ''), { manual: false }));
    } catch (e) { return res.status(200).json({ error: e.message }); }
  }
  if (!(await esAdmin(req))) return res.status(401).json({ error: 'No autorizado. Vuelve a entrar en el panel.' });
  const op = String(req.query.op || 'estado');
  try {
    if (op === 'estado') { const aj = await leerAj().catch(() => ({})); return res.status(200).json({ ...(await AE.estado()), auto: aj.auto !== false, pagarSolo: !!aj.pagarSolo }); }
    if (op === 'opciones' && req.method === 'POST') {   // pedido automático sí/no, pagar solo sí/no
      const b = cuerpo(req), aj = await leerAj();
      if (typeof b.auto === 'boolean') aj.auto = b.auto;
      if (typeof b.pagarSolo === 'boolean') aj.pagarSolo = b.pagarSolo;
      await db('ajustes', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ clave: 'aliexpress', valor: aj }) });
      return res.status(200).json({ ok: true, auto: aj.auto !== false, pagarSolo: !!aj.pagarSolo });
    }
    if (op === 'pedir' && req.method === 'POST') return res.status(200).json(await pedirEnAliExpress(String(cuerpo(req).id || ''), { manual: true }));
    if (!AE.configurado()) return res.status(400).json({ error: 'Faltan ALIEXPRESS_APP_KEY y ALIEXPRESS_APP_SECRET en Vercel (Settings → Environment Variables). Después vuelve a desplegar.' });
    if (op === 'url') return res.status(200).json({ url: AE.urlAutorizar() });
    if (op === 'token') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
      const b = cuerpo(req);
      const code = String(b.code || '').trim();
      if (!code) return res.status(400).json({ error: 'Falta el código de AliExpress.' });
      const v = await AE.canjearCodigo(code);
      return res.status(200).json({ ok: true, cuenta: v.cuenta, expira: v.expira });
    }
    return res.status(404).json({ error: 'No encontrado' });
  } catch (e) {
    return res.status(502).json({ error: e.message || 'Error con AliExpress' });
  }
};
