const { Router } = require('express');
const pool = require('../db');
const { authMiddleware } = require('../middleware/auth');

const router = Router();

const DEFAULT_DOCLOG_URL =
  process.env.DOCLOG_API_URL ||
  'https://dev.doclog.aeondelightasia.online/api/integration/reference';

// ==================== GET SAVED DOCLOG API CONFIG (Admin only) ====================
router.get('/config', authMiddleware, async (req, res) => {
  try {
    if (!req.user.admin) return res.status(403).json({ error: 'Admin access required' });
    const { rows } = await pool.query(
      "SELECT id, value, display_value FROM system_config WHERE type = 'DOCLOG_API' ORDER BY sort_order"
    );
    const map = {};
    rows.forEach(r => { map[r.value] = r.display_value; });
    res.json({
      url: map.url || DEFAULT_DOCLOG_URL,
      api_key: map.api_key || process.env.DOCLOG_API_KEY || '',
      default_prefix: map.default_prefix || '',
    });
  } catch (err) {
    console.error('GET /api-testing/config error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==================== SAVE DOCLOG API CONFIG (Admin only) ====================
router.put('/config', authMiddleware, async (req, res) => {
  try {
    if (!req.user.admin) return res.status(403).json({ error: 'Admin access required' });
    const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
    const apiKey = typeof req.body.api_key === 'string' ? req.body.api_key.trim() : '';
    const defaultPrefix = typeof req.body.default_prefix === 'string' ? req.body.default_prefix.trim().toUpperCase() : '';

    const entries = [
      { key: 'url', val: url || DEFAULT_DOCLOG_URL, order: 1 },
      { key: 'api_key', val: apiKey, order: 2 },
      { key: 'default_prefix', val: defaultPrefix, order: 3 },
    ];

    const { rows: existing } = await pool.query(
      "SELECT id, value FROM system_config WHERE type = 'DOCLOG_API'"
    );

    for (const item of entries) {
      const found = existing.find(r => r.value === item.key);
      if (found) {
        await pool.query(
          'UPDATE system_config SET display_value = $1, sort_order = $2 WHERE id = $3',
          [item.val, item.order, found.id]
        );
      } else {
        await pool.query(
          "INSERT INTO system_config (type, value, display_value, sort_order) VALUES ('DOCLOG_API', $1, $2, $3)",
          [item.key, item.val, item.order]
        );
      }
    }

    res.json({ saved: true });
  } catch (err) {
    console.error('PUT /api-testing/config error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==================== FETCH DOCLOG STAFF LIST (Admin only) ====================
function resolveStaffUrl(rawUrl) {
  const trimmed = (rawUrl || DEFAULT_DOCLOG_URL).trim();
  if (/\/api\/integration\/staff(\?|$)/i.test(trimmed)) return trimmed;
  if (/\/api\/integration\/reference(\?|$)/i.test(trimmed)) {
    return trimmed.replace(/\/api\/integration\/reference/i, '/api/integration/staff');
  }
  const parsed = new URL(trimmed);
  parsed.pathname = '/api/integration/staff';
  parsed.search = '';
  return parsed.toString();
}

router.post('/doclog/staff', authMiddleware, async (req, res) => {
  try {
    if (!req.user.admin) return res.status(403).json({ error: 'Admin access required' });

    const rawUrl = typeof req.body.url === 'string' ? req.body.url.trim() : '';
    const apiKey = typeof req.body.apiKey === 'string' ? req.body.apiKey.trim() : '';

    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      return res.status(400).json({ error: 'A valid http(s) API Endpoint URL is required' });
    }
    if (!apiKey) {
      return res.status(400).json({ error: 'API Key (X-API-Key) is required' });
    }

    let staffUrl;
    try {
      staffUrl = resolveStaffUrl(rawUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid API Endpoint URL' });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    let upstreamRes;
    try {
      upstreamRes = await fetch(staffUrl, {
        method: 'GET',
        headers: {
          'X-API-Key': apiKey,
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const rawText = await upstreamRes.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    if (!upstreamRes.ok) {
      return res.status(upstreamRes.status).json({
        ok: false,
        status: upstreamRes.status,
        staffUrl,
        error: (parsed && parsed.error) || rawText || `HTTP ${upstreamRes.status}`,
      });
    }

    const staff = Array.isArray(parsed && parsed.staff)
      ? parsed.staff
      : Array.isArray(parsed)
        ? parsed
        : [];

    res.json({
      ok: true,
      status: upstreamRes.status,
      staffUrl,
      staff,
    });
  } catch (err) {
    console.error('POST /api-testing/doclog/staff error:', err.message);
    const isTimeout = err.name === 'AbortError';
    res.status(502).json({
      ok: false,
      error: isTimeout ? 'Request timed out after 15 seconds' : err.message,
    });
  }
});

// ==================== CALL DOCLOG INTEGRATION API (Admin only) ====================
router.post('/doclog', authMiddleware, async (req, res) => {
  try {
    if (!req.user.admin) return res.status(403).json({ error: 'Admin access required' });

    const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
    const apiKey = typeof req.body.apiKey === 'string' ? req.body.apiKey.trim() : '';
    const payload = req.body.payload && typeof req.body.payload === 'object' ? req.body.payload : {};

    if (!url || !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: 'A valid http(s) API Endpoint URL is required' });
    }
    if (!apiKey) {
      return res.status(400).json({ error: 'API Key (X-API-Key) is required' });
    }

    // Build clean JSON body matching AEON Document Log API schema
    const body = {
      date: payload.date || undefined,
      prefix: payload.prefix || undefined,
      sender: payload.sender || undefined,
      senderEmail: payload.senderEmail || undefined,
      draftedBy: payload.draftedBy || undefined,
      draftedByEmail: payload.draftedByEmail || undefined,
      sendTo: payload.sendTo || '',
      description: payload.description || '',
      remarks: payload.remarks || '',
      dryRun: payload.dryRun === true,
    };
    // Remove undefined keys for cleaner request payload
    Object.keys(body).forEach(k => {
      if (body[k] === undefined) delete body[k];
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const start = Date.now();

    let upstreamRes;
    try {
      upstreamRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const durationMs = Date.now() - start;
    const rawText = await upstreamRes.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }

    res.json({
      ok: upstreamRes.ok,
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      durationMs,
      requestBody: body,
      response: parsed,
    });
  } catch (err) {
    console.error('POST /api-testing/doclog error:', err.message);
    const isTimeout = err.name === 'AbortError';
    res.status(502).json({
      ok: false,
      error: isTimeout ? 'Request timed out after 15 seconds' : err.message,
    });
  }
});

module.exports = router;
