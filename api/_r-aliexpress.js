// /api/admin?a=aliexpress&op=estado|url|token  (solo administrador)
const { esAdmin } = require('./_util.js');
const AE = require('./_aliexpress.js');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!(await esAdmin(req))) return res.status(401).json({ error: 'No autorizado. Vuelve a entrar en el panel.' });
  const op = String(req.query.op || 'estado');
  try {
    if (op === 'estado') return res.status(200).json(await AE.estado());
    if (!AE.configurado()) return res.status(400).json({ error: 'Faltan ALIEXPRESS_APP_KEY y ALIEXPRESS_APP_SECRET en Vercel (Settings → Environment Variables). Después vuelve a desplegar.' });
    if (op === 'url') return res.status(200).json({ url: AE.urlAutorizar() });
    if (op === 'token') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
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
