const express = require('express');
const router = express.Router();
const nodemailer = require('nodemailer');
const { AppSetting, sequelize } = require('../models');
const { getRedisInspection, flushAppCache } = require('../utils/cache');
const { sendSuccess, sendError } = require('../utils/response');

const DEFAULT_APP_NAME = 'Book Distribute Management';
const DEFAULT_APP_SHORT_NAME = 'BDM';
const CONFIG_KEY = 'branding_profile';
const EMAIL_KEY = 'email_settings';

function buildDefaultConfig() {
  return {
    active_uid: 'default',
    profiles: [
      {
        uid: 'default',
        app_name: DEFAULT_APP_NAME,
        app_short_name: DEFAULT_APP_SHORT_NAME,
        shop_address: '',
        shop_phone: '',
        shop_gst: ''
      }
    ]
  };
}

function normalizeProfileEntry(p, fallbackUid) {
  return {
    uid: (p.uid && String(p.uid).trim()) || (p.id && String(p.id).trim()) || fallbackUid,
    app_name: (p.app_name && String(p.app_name).trim()) || DEFAULT_APP_NAME,
    app_short_name: (p.app_short_name && String(p.app_short_name).trim().toUpperCase()) || DEFAULT_APP_SHORT_NAME,
    shop_address: String(p.shop_address || '').trim(),
    shop_phone: String(p.shop_phone || '').trim(),
    shop_gst: String(p.shop_gst || '').trim().toUpperCase()
  };
}

// Read JSON config from app_settings (key: branding_profile), migrating legacy keys if present
async function loadAppConfigJson() {
  const configRow = await AppSetting.findOne({ where: { key: CONFIG_KEY }, raw: true });
  if (configRow && configRow.value) {
    try {
      const parsed = JSON.parse(configRow.value);
      if (parsed && Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        return {
          active_uid: parsed.active_uid || parsed.active_id || parsed.profiles[0].uid || parsed.profiles[0].id || 'default',
          profiles: parsed.profiles.map((p, idx) => normalizeProfileEntry(p, `uid-${idx + 1}`))
        };
      }
    } catch (e) {
      // Fallback to migration / default
    }
  }

  // Migrate previous app_config key if present
  const oldConfigRow = await AppSetting.findOne({ where: { key: 'app_config' }, raw: true });
  if (oldConfigRow && oldConfigRow.value) {
    try {
      const parsed = JSON.parse(oldConfigRow.value);
      if (parsed && Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        const migrated = {
          active_uid: parsed.active_uid || parsed.active_id || parsed.profiles[0].uid || parsed.profiles[0].id || 'default',
          profiles: parsed.profiles.map((p, idx) => normalizeProfileEntry(p, `uid-${idx + 1}`))
        };
        await AppSetting.upsert({ key: CONFIG_KEY, value: JSON.stringify(migrated) });
        await AppSetting.destroy({ where: { key: 'app_config' } });
        return migrated;
      }
    } catch (e) {
      // Ignore parse error
    }
  }

  // Check legacy individual flat keys
  const legacyRows = await AppSetting.findAll({
    where: { key: ['app_name', 'app_short_name', 'shop_address', 'shop_phone', 'shop_gst'] },
    raw: true
  });
  if (legacyRows.length > 0) {
    const map = {};
    for (const r of legacyRows) {
      if (r.value !== undefined && r.value !== null) map[r.key] = String(r.value).trim();
    }
    const migrated = {
      active_uid: 'default',
      profiles: [
        {
          uid: 'default',
          app_name: map.app_name || DEFAULT_APP_NAME,
          app_short_name: map.app_short_name || DEFAULT_APP_SHORT_NAME,
          shop_address: map.shop_address || '',
          shop_phone: map.shop_phone || '',
          shop_gst: map.shop_gst || ''
        }
      ]
    };
    await AppSetting.upsert({ key: CONFIG_KEY, value: JSON.stringify(migrated) });
    await AppSetting.destroy({
      where: { key: ['app_name', 'app_short_name', 'shop_address', 'shop_phone', 'shop_gst'] }
    });
    return migrated;
  }

  return buildDefaultConfig();
}

function formatConfigResponse(config) {
  const profiles = Array.isArray(config.profiles) && config.profiles.length > 0
    ? config.profiles
    : buildDefaultConfig().profiles;
  const active = profiles.find((p) => p.uid === config.active_uid) || profiles[0];

  return {
    active_uid: active.uid,
    app_name: (active.app_name && active.app_name.trim()) ? active.app_name.trim() : DEFAULT_APP_NAME,
    app_short_name: (active.app_short_name && active.app_short_name.trim()) ? active.app_short_name.trim() : DEFAULT_APP_SHORT_NAME,
    shop_address: active.shop_address || '',
    shop_phone: active.shop_phone || '',
    shop_gst: active.shop_gst || '',
    profiles
  };
}

// Fetch branding_profile JSON config (active profile + all saved profiles)
router.get('/app', async (req, res) => {
  try {
    const config = await loadAppConfigJson();
    return sendSuccess(res, formatConfigResponse(config), 'App settings fetched', 200);
  } catch (error) {
    return sendSuccess(res, formatConfigResponse(buildDefaultConfig()), 'App settings fallback', 200);
  }
});

// Update or add branding profiles in branding_profile JSON
router.put('/app', async (req, res) => {
  try {
    const current = await loadAppConfigJson();
    const {
      active_uid,
      profiles,
      uid,
      app_name,
      app_short_name,
      shop_address,
      shop_phone,
      shop_gst
    } = req.body;

    let nextConfig = {
      active_uid: current.active_uid || 'default',
      profiles: Array.isArray(current.profiles) ? [...current.profiles] : buildDefaultConfig().profiles
    };

    if (Array.isArray(profiles) && profiles.length > 0) {
      nextConfig.profiles = profiles.map((p, idx) => normalizeProfileEntry(p, `uid-${idx + 1}`));
      if (active_uid && nextConfig.profiles.some((p) => p.uid === active_uid)) {
        nextConfig.active_uid = active_uid;
      } else {
        nextConfig.active_uid = nextConfig.profiles[0].uid;
      }
    } else {
      const targetUid = (uid && String(uid).trim()) || nextConfig.active_uid || 'default';
      const updatedEntry = {
        uid: targetUid,
        app_name: (app_name && String(app_name).trim()) ? String(app_name).trim() : DEFAULT_APP_NAME,
        app_short_name: (app_short_name && String(app_short_name).trim()) ? String(app_short_name).trim().toUpperCase() : DEFAULT_APP_SHORT_NAME,
        shop_address: shop_address !== undefined ? String(shop_address || '').trim() : '',
        shop_phone: shop_phone !== undefined ? String(shop_phone || '').trim() : '',
        shop_gst: shop_gst !== undefined ? String(shop_gst || '').trim().toUpperCase() : ''
      };

      const existingIdx = nextConfig.profiles.findIndex((p) => p.uid === targetUid);
      if (existingIdx >= 0) {
        nextConfig.profiles[existingIdx] = updatedEntry;
      } else {
        nextConfig.profiles.push(updatedEntry);
      }
      nextConfig.active_uid = active_uid || targetUid;
    }

    await AppSetting.upsert({ key: CONFIG_KEY, value: JSON.stringify(nextConfig) });

    return sendSuccess(res, formatConfigResponse(nextConfig), 'App settings updated', 200);
  } catch (error) {
    return sendError(res, 'Failed to update app settings', 500, error.message);
  }
});

async function resolveBrandingProfile(preferredUid) {
  const config = await loadAppConfigJson();
  const profiles = Array.isArray(config.profiles) && config.profiles.length > 0
    ? config.profiles
    : buildDefaultConfig().profiles;
  const cleanUid = preferredUid ? String(preferredUid).trim() : '';
  const matched = cleanUid ? profiles.find((p) => p.uid === cleanUid) : null;
  return matched || profiles.find((p) => p.uid === config.active_uid) || profiles[0];
}

async function loadEmailSettingsJson() {
  const defaults = {
    smtp_host: '',
    smtp_port: 587,
    smtp_secure: false,
    smtp_user: '',
    smtp_pass: '',
    from_name: DEFAULT_APP_NAME,
    from_email: '',
    enable_forgot_password_email: true,
    enable_bill_email: false
  };
  const row = await AppSetting.findOne({ where: { key: EMAIL_KEY }, raw: true });
  if (row && row.value) {
    try {
      const parsed = JSON.parse(row.value);
      return { ...defaults, ...parsed };
    } catch (e) {
      return defaults;
    }
  }
  return defaults;
}

function maskEmailSettings(cfg) {
  return {
    smtp_host: cfg.smtp_host || '',
    smtp_port: parseInt(cfg.smtp_port) || 587,
    smtp_secure: Boolean(cfg.smtp_secure),
    smtp_user: cfg.smtp_user || '',
    has_password: Boolean(cfg.smtp_pass),
    from_name: cfg.from_name || DEFAULT_APP_NAME,
    from_email: cfg.from_email || '',
    enable_forgot_password_email: cfg.enable_forgot_password_email !== false,
    enable_bill_email: Boolean(cfg.enable_bill_email)
  };
}

async function sendConfiguredEmail({ to, subject, text, html }) {
  const cfg = await loadEmailSettingsJson();
  if (!cfg.smtp_host || !cfg.smtp_user || !cfg.smtp_pass) {
    return { sent: false, reason: 'SMTP not configured' };
  }
  const transporter = nodemailer.createTransport({
    host: cfg.smtp_host,
    port: parseInt(cfg.smtp_port) || 587,
    secure: Boolean(cfg.smtp_secure),
    auth: {
      user: cfg.smtp_user,
      pass: cfg.smtp_pass
    }
  });
  const fromAddr = cfg.from_email || cfg.smtp_user;
  const fromHeader = cfg.from_name ? `"${cfg.from_name}" <${fromAddr}>` : fromAddr;
  await transporter.sendMail({
    from: fromHeader,
    to,
    subject,
    text,
    html
  });
  return { sent: true };
}

// Fetch email_settings JSON config (password masked)
router.get('/email', async (req, res) => {
  try {
    const cfg = await loadEmailSettingsJson();
    return sendSuccess(res, maskEmailSettings(cfg), 'Email settings fetched', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch email settings', 500, error.message);
  }
});

// Update email_settings JSON config
router.put('/email', async (req, res) => {
  try {
    const current = await loadEmailSettingsJson();
    const {
      smtp_host,
      smtp_port,
      smtp_secure,
      smtp_user,
      smtp_pass,
      from_name,
      from_email,
      enable_forgot_password_email,
      enable_bill_email
    } = req.body;

    const next = {
      smtp_host: smtp_host !== undefined ? String(smtp_host || '').trim() : current.smtp_host,
      smtp_port: smtp_port !== undefined ? (parseInt(smtp_port) || 587) : current.smtp_port,
      smtp_secure: smtp_secure !== undefined ? Boolean(smtp_secure) : current.smtp_secure,
      smtp_user: smtp_user !== undefined ? String(smtp_user || '').trim() : current.smtp_user,
      smtp_pass: (smtp_pass !== undefined && String(smtp_pass).trim() !== '') ? String(smtp_pass).trim() : current.smtp_pass,
      from_name: from_name !== undefined ? String(from_name || '').trim() : current.from_name,
      from_email: from_email !== undefined ? String(from_email || '').trim() : current.from_email,
      enable_forgot_password_email: enable_forgot_password_email !== undefined
        ? Boolean(enable_forgot_password_email)
        : current.enable_forgot_password_email,
      enable_bill_email: enable_bill_email !== undefined
        ? Boolean(enable_bill_email)
        : current.enable_bill_email
    };

    await AppSetting.upsert({ key: EMAIL_KEY, value: JSON.stringify(next) });
    return sendSuccess(res, maskEmailSettings(next), 'Email settings saved successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to save email settings', 500, error.message);
  }
});

// Send a test email using configured SMTP settings
router.post('/email/test', async (req, res) => {
  try {
    const cfg = await loadEmailSettingsJson();
    const targetEmail = (req.body.test_email && String(req.body.test_email).trim()) || cfg.from_email || cfg.smtp_user;
    if (!targetEmail) {
      return sendError(res, 'Please provide a recipient test email address', 400);
    }
    const result = await sendConfiguredEmail({
      to: targetEmail,
      subject: `Test Email - ${cfg.from_name || DEFAULT_APP_NAME}`,
      text: `Your SMTP email settings are working properly for ${cfg.from_name || DEFAULT_APP_NAME}.`,
      html: `<p>Your SMTP email settings are working properly for <strong>${cfg.from_name || DEFAULT_APP_NAME}</strong>.</p>`
    });
    if (!result.sent) {
      return sendError(res, result.reason || 'SMTP not configured', 400);
    }
    return sendSuccess(res, { to: targetEmail }, `Test email sent to ${targetEmail}`, 200);
  } catch (error) {
    return sendError(res, `Failed to send test email: ${error.message}`, 400, error.message);
  }
});

// Live Database & Redis Cache inspection endpoint
router.get('/cache-status', async (req, res) => {
  try {
    const dbStart = Date.now();
    await sequelize.query('SELECT 1');
    const dbLatencyMs = Date.now() - dbStart;
    const redisInfo = await getRedisInspection();

    return sendSuccess(res, {
      database: {
        connected: true,
        dialect: sequelize.getDialect(),
        latency_ms: dbLatencyMs
      },
      redis: redisInfo
    }, 'System & Redis cache status fetched', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch cache status', 500, error.message);
  }
});

// Flush all cached Redis keys (ibc:*)
router.post('/cache-flush', async (req, res) => {
  try {
    const deletedCount = await flushAppCache();
    return sendSuccess(res, { deleted_keys: deletedCount }, `Cleared ${deletedCount} cached key(s)`, 200);
  } catch (error) {
    return sendError(res, 'Failed to flush Redis cache', 500, error.message);
  }
});

router.loadAppConfigJson = loadAppConfigJson;
router.resolveBrandingProfile = resolveBrandingProfile;
router.loadEmailSettingsJson = loadEmailSettingsJson;
router.sendConfiguredEmail = sendConfiguredEmail;

module.exports = router;
