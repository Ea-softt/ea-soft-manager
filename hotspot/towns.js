const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const crypto = require('node:crypto');
const net = require('node:net');
const { installAdminAuth } = require('./admin-auth');
const { installWorkspaceBackup, applyPendingRestore } = require('./workspace-backup');

function readTownConfig(env) {
    const configFile = env.TOWNS_FILE || path.join(__dirname, 'data', 'towns.json');
    let config;
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); }
    catch (error) {
        if (error.code !== 'ENOENT' || env.TOWNS_FILE) throw error;
        config = [{ id: 'default', name: env.DEFAULT_TOWN_NAME || 'Main town' }];
    }
    return config;
}
function loadTowns(env, config = readTownConfig(env)) {
    const defaultFile = env.DATA_FILE || path.join(__dirname, 'data', 'manager.json');
    if (!Array.isArray(config) || !config.length || config.length > 100) throw new Error('Town configuration must contain 1–100 towns.');
    const ids = new Set();
    const hosts = new Set();
    const towns = config.map((town) => {
        if (!town || typeof town.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(town.id) || town.id === 'all' || ids.has(town.id)) throw new Error('Town IDs must be unique lowercase letters, numbers, and hyphens; all is reserved.');
        if (typeof town.name !== 'string' || !town.name.trim() || town.name.length > 80) throw new Error('Each town needs a name of 1–80 characters.');
        ids.add(town.id);
        const townEnv = { ...env };
        if (town.id !== 'default') {
            // Never inherit the first router's credentials for another town.
            for (const key of Object.keys(townEnv)) if (key.startsWith('MIKROTIK_')) delete townEnv[key];
            delete townEnv.NETWORK_INVENTORY_FILE;
            delete townEnv.NETWORK_RESTART_SWITCHES_FILE;
            if (!town.router || !town.router.MIKROTIK_HOST || !town.router.MIKROTIK_USERNAME || !town.router.MIKROTIK_PASSWORD) throw new Error(`Configure router host, username, and password for town ${town.id}.`);
            for (const [key, value] of Object.entries(town.router)) {
                if (!/^(MIKROTIK_(HOST|PORT|USERNAME|PASSWORD|REQUEST_TIMEOUT_MS|SSH_PORT|SSH_USERNAME|SSH_PASSWORD|SSH_HOST_SHA256)|NETWORK_(WAN_INTERFACE|INVENTORY_FILE|RESTART_SWITCHES_FILE))$/.test(key) || typeof value !== 'string') throw new Error(`Invalid router setting for town ${town.id}. Use string values.`);
                townEnv[key] = value;
            }
        } else if (town.router) throw new Error('The default town uses the existing .env router settings.');
        const host = `${(townEnv.MIKROTIK_HOST || '192.168.10.1').toLowerCase()}:${townEnv.MIKROTIK_PORT || '8728'}`;
        if (hosts.has(host)) throw new Error('Each town must use a different router address.');
        hosts.add(host);
        townEnv.DATA_FILE = town.id === 'default' ? defaultFile : path.join(path.dirname(defaultFile), 'towns', `${town.id}.json`);
        townEnv.TOWN_ID = town.id;
        return { id: town.id, name: town.name.trim(), env: townEnv };
    });
    if (!ids.has('default')) throw new Error('Keep the default town to preserve existing records and payments.');
    return towns;
}

function createMultiTownApp({ env = process.env, createTownApp, authInstaller = installAdminAuth, requestRestart } = {}) {
    let savedConfig = readTownConfig(env);
    const towns = loadTowns(env, savedConfig);
    applyPendingRestore(env, towns);
    const radiusTownIds = towns.map((town) => town.id);
    let jobsStarted = false;
    const app = express();
    let backupService;
    app.use(cors({ origin: env.FRONTEND_ORIGIN || '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'x-paystack-signature', 'Authorization'] }));
    app.use((req, res, next) => backupService?.restoring && req.path !== '/api/admin/restart' ? res.status(503).json({ message: 'Restore is pending. Restart the backend to apply the backup.' }) : next());
    const normalJson = express.json({ limit: '1mb', verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } });
    const backupJson = express.json({ limit: '32mb' });
    app.use((req, res, next) => (req.path === '/api/admin/backup/preview' ? backupJson : normalJson)(req, res, next));
    const requireAdmin = authInstaller(app, { env });
    const tenantApps = new Map();
    function getTenantApp(tenantId) {
        if (!tenantApps.has(tenantId)) {
            const tenantDir = path.join(__dirname, 'data', 'tenants', tenantId);
            fs.mkdirSync(tenantDir, { recursive: true });
            const tenantTownsFile = path.join(tenantDir, 'towns.json');
            if (!fs.existsSync(tenantTownsFile)) {
                fs.writeFileSync(tenantTownsFile, JSON.stringify({ towns: [] }));
            }
            const tenantConfigFile = path.join(tenantDir, 'config.json');
            const savedTenantConfig = fs.existsSync(tenantConfigFile) ? JSON.parse(fs.readFileSync(tenantConfigFile, 'utf8')) : {};
            const tenantEnv = {
                ...env,
                BUSINESS_NAME: savedTenantConfig.businessName || '',
                MIKROTIK_HOST: savedTenantConfig.mikrotikHost || '',
                MIKROTIK_PORT: String(savedTenantConfig.mikrotikPort || '8728'),
                MIKROTIK_USER: savedTenantConfig.mikrotikUser || '',
                MIKROTIK_PASS: savedTenantConfig.mikrotikPassword || '',
                MIKROTIK_PASSWORD: savedTenantConfig.mikrotikPassword || '',
                SMS_PROVIDER: savedTenantConfig.smsProvider || '',
                SMS_API_KEY: savedTenantConfig.smsApiKey || '',
                SMS_SENDER_ID: savedTenantConfig.smsSenderId || '',
                PAYSTACK_SECRET_KEY: savedTenantConfig.paystackSecretKey || '',
                PAYSTACK_PUBLIC_KEY: savedTenantConfig.paystackPublicKey || '',
                TOWNS_FILE: tenantTownsFile,
                DATA_DIR: tenantDir,
                MANAGER_DATA_FILE: path.join(tenantDir, 'manager-data.json'),
                VOUCHER_AUTH_MODE: 'local'
            };
            const tenantManager = createMultiTownApp({
                env: tenantEnv,
                createTownApp,
                authInstaller: () => requireAdmin,
                requestRestart
            });
            tenantApps.set(tenantId, tenantManager);
        }
        return tenantApps.get(tenantId).app;
    }
    app.get('/api/public/branding', (_req, res) => {
        res.json({ businessName: env.BUSINESS_NAME || 'EA-Soft Hotspot' });
    });
    app.get('/api/admin/tenant/config', requireAdmin, (req, res) => {
        const cfgDir = req.staff?.tenantId ? path.join(__dirname, 'data', 'tenants', req.staff.tenantId) : path.join(__dirname, 'data');
        const cfgFile = path.join(cfgDir, 'config.json');
        const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
        res.json({
            success: true,
            config: {
                businessName: cfg.businessName || req.staff?.businessName || '',
                mikrotikHost: cfg.mikrotikHost || '',
                mikrotikPort: cfg.mikrotikPort || '8728',
                mikrotikUser: cfg.mikrotikUser || '',
                mikrotikPassword: cfg.mikrotikPassword ? '••••••••' : '',
                smsProvider: cfg.smsProvider || '',
                smsApiKey: cfg.smsApiKey ? '••••••••' : '',
                smsSenderId: cfg.smsSenderId || '',
                paystackPublicKey: cfg.paystackPublicKey || '',
                paystackSecretKey: cfg.paystackSecretKey ? '••••••••' : ''
            }
        });
    });
    app.put('/api/admin/tenant/config', requireAdmin, (req, res) => {
        const cfgDir = req.staff?.tenantId ? path.join(__dirname, 'data', 'tenants', req.staff.tenantId) : path.join(__dirname, 'data');
        fs.mkdirSync(cfgDir, { recursive: true });
        const cfgFile = path.join(cfgDir, 'config.json');
        const prev = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
        const body = req.body || {};
        const next = {
            businessName: String(body.businessName ?? prev.businessName ?? '').trim().slice(0, 120),
            mikrotikHost: String(body.mikrotikHost ?? prev.mikrotikHost ?? '').trim().slice(0, 253),
            mikrotikPort: String(body.mikrotikPort ?? prev.mikrotikPort ?? '8728').trim().slice(0, 10),
            mikrotikUser: String(body.mikrotikUser ?? prev.mikrotikUser ?? '').trim().slice(0, 128),
            mikrotikPassword: body.mikrotikPassword && body.mikrotikPassword !== '••••••••' ? String(body.mikrotikPassword) : (prev.mikrotikPassword || ''),
            smsProvider: String(body.smsProvider ?? prev.smsProvider ?? '').trim().slice(0, 64),
            smsApiKey: body.smsApiKey && body.smsApiKey !== '••••••••' ? String(body.smsApiKey).trim() : (prev.smsApiKey || ''),
            smsSenderId: String(body.smsSenderId ?? prev.smsSenderId ?? '').trim().slice(0, 32),
            paystackPublicKey: String(body.paystackPublicKey ?? prev.paystackPublicKey ?? '').trim().slice(0, 128),
            paystackSecretKey: body.paystackSecretKey && body.paystackSecretKey !== '••••••••' ? String(body.paystackSecretKey).trim() : (prev.paystackSecretKey || '')
        };
        fs.writeFileSync(cfgFile, JSON.stringify(next, null, 2), { mode: 0o600 });
        if (req.staff?.tenantId) tenantApps.delete(req.staff.tenantId);
        res.json({ success: true });
    });
    app.use((req, res, next) => {
        if (req.path.startsWith('/api/admin/superuser') || req.path.startsWith('/api/admin/tenant/config') || req.path === '/api/admin/session' || req.path === '/api/admin/restart') return next();
        if (!req.path.startsWith('/api/towns') && !req.path.startsWith('/api/admin')) return next();
        requireAdmin.requireSession(req, res, () => {
            if (req.staff?.tenantId) return getTenantApp(req.staff.tenantId)(req, res, next);
            return next();
        });
    });
    let restartPending = false;
    app.post('/api/admin/restart', requireAdmin, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!requestRestart) return res.status(503).json({ success: false, message: 'Restart is available when this backend runs under PM2. Start it with PM2 as ea-soft-api.' });
        if (restartPending) return res.status(202).json({ success: true, message: 'Backend restart is already scheduled. Sign in again shortly.' });
        restartPending = true;
        // Respond before exiting. PM2 restarts the process without needing the router.
        res.once('finish', () => {
            try { requestRestart(); }
            catch (error) { restartPending = false; console.error('Backend restart failed:', error.message); }
        });
        res.status(202).json({ success: true, message: 'Backend restart scheduled for all towns. Wait a few seconds, then sign in again.' });
    });
    if (env.VOUCHER_AUTH_MODE && !['local', 'radius'].includes(env.VOUCHER_AUTH_MODE)) throw new Error('VOUCHER_AUTH_MODE must be local or radius.');
    const shared = env.VOUCHER_AUTH_MODE === 'radius' ? { reservations: new Set() } : null;
    const instances = new Map(towns.map((town) => [town.id, createTownApp(town.env, requireAdmin, shared, requestRestart)]));
    backupService = installWorkspaceBackup(app, { env, towns, instances, requireAdmin, requestRestart,
        stopJobs() { jobsStarted = false; backupService?.stopJobs(); for (const instance of instances.values()) instance.stopJobs(); } });
    if (shared) {
        const { createSharedVouchers, installRadiusRest } = require('./shared-vouchers');
        const service = createSharedVouchers({ instances });
        // Keep the reservation set captured by each town factory.
        const reservations = shared.reservations;
        Object.assign(shared, service, { reservations });
        installRadiusRest(app, shared, { secret: env.RADIUS_REST_SECRET, townIds: radiusTownIds });
    }
    function publicSettings(town) {
        return { id: town.id, name: town.name, host: town.env.MIKROTIK_HOST || '192.168.10.1',
            port: Number(town.env.MIKROTIK_PORT || 8728), username: town.env.MIKROTIK_USERNAME || '',
            sshConfigured: Boolean(town.env.MIKROTIK_SSH_HOST_SHA256) };
    }
    app.get('/api/admin/towns/settings', requireAdmin, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, towns: towns.map(publicSettings) });
    });
    app.post('/api/admin/towns', requireAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        let newConfig, town, instance;
        try {
            const body = req.body || {};
            const name = typeof body.name === 'string' ? body.name.trim() : '';
            const host = typeof body.host === 'string' ? body.host.trim() : '';
            const username = typeof body.username === 'string' ? body.username.trim() : '';
            const password = body.password;
            if (!name || name.length > 80) throw new Error('Enter a town name of 1–80 characters.');
            if (!host || host.length > 253 || (!net.isIP(host) && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host))) throw new Error('Enter the router IP address or hostname, without a URL or port.');
            if (!username || username.length > 128 || typeof password !== 'string' || !password || password.length > 256) throw new Error('Enter the router username and password.');
            const port = Number(body.port ?? 8728);
            const sshPort = Number(body.sshPort === '' ? 22 : (body.sshPort ?? 22));
            if (![port, sshPort].every((v) => Number.isInteger(v) && v > 0 && v <= 65535)) throw new Error('Ports must be whole numbers between 1 and 65535.');
            const fingerprint = typeof body.sshFingerprint === 'string' ? body.sshFingerprint.trim().toLowerCase() : '';
            if (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('The SSH fingerprint must contain 64 hexadecimal characters.');
            const id = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'town') + '-' + crypto.randomBytes(4).toString('hex');
            const router = { MIKROTIK_HOST: host, MIKROTIK_PORT: String(port), MIKROTIK_USERNAME: username, MIKROTIK_PASSWORD: password,
                MIKROTIK_SSH_PORT: String(sshPort), ...(fingerprint ? { MIKROTIK_SSH_HOST_SHA256: fingerprint } : {}) };
            newConfig = [...savedConfig, { id, name, router }];
            town = loadTowns(env, newConfig).at(-1);
            if (fs.existsSync(town.env.DATA_FILE)) throw new Error('A record file already exists for this town ID. Please try again.');
        } catch (error) { return res.status(400).json({ success: false, message: error.message }); }
        const configFile = env.TOWNS_FILE || path.join(__dirname, 'data', 'towns.json');
        const temporary = configFile + '.' + crypto.randomUUID() + '.tmp';
        try {
            if (JSON.stringify(readTownConfig(env)) !== JSON.stringify(savedConfig)) return res.status(409).json({ success: false, message: 'Town configuration changed on the server. Restart the backend before adding another town.' });
            instance = createTownApp(town.env, requireAdmin, shared, requestRestart);
            fs.mkdirSync(path.dirname(configFile), { recursive: true });
            fs.writeFileSync(temporary, JSON.stringify(newConfig, null, 2), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, configFile);
        } catch {
            if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
            return res.status(500).json({ success: false, message: 'Could not save the town on the server. Check configuration directory permissions.' });
        }
        savedConfig = newConfig;
        towns.push(town);
        instances.set(town.id, instance);
        radiusTownIds.push(town.id);
        if (jobsStarted) instance.startJobs();
        res.status(201).json({ success: true, town: publicSettings(town) });
    });
    app.get('/api/agent/towns', requireAdmin.requireSession || requireAdmin, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, towns: towns.map(({ id, name }) => ({ id, name })) });
    });
    app.get('/api/admin/towns', requireAdmin, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, sharedVouchers: Boolean(shared), towns: towns.map(({ id, name }) => ({ id, name })) });
    });
    app.get('/api/admin/towns/overview', requireAdmin, (_req, res) => {
        const sales = [];
        const usageHistories = [];
        const summaries = towns.map(({ id, name }) => {
            try {
                const data = instances.get(id).readManagerData();
                usageHistories.push(data.dataUsage);
                sales.push(...data.sales.map((sale) => ({ ...sale, id: `${id}:${sale.id}`, townId: id })));
                return { id, name, available: true, vouchers: data.vouchers.length,
                    active: data.vouchers.filter((v) => v.status === 'active' && (v.expiresAt == null || v.expiresAt > Date.now())).length,
                    revenue: data.sales.filter((sale) => !sale.reportDeletedAt).reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0) };
            } catch { return { id, name, available: false }; }
        });
        res.set('Cache-Control', 'no-store');
        const dataUsage = usageHistories.length === towns.length && usageHistories.every((history) => history && Array.isArray(history.days))
            ? { startedAt: Math.min(...usageHistories.map((history) => history.startedAt)), coverageStartedAt: Math.max(...usageHistories.map((history) => history.startedAt)), days: usageHistories.flatMap((history) => history.days) } : null;
        res.json({ success: true, towns: summaries, sales, dataUsage, complete: summaries.every((town) => town.available) });
    });
    app.use('/api/towns/:townId', (req, res, next) => {
        const instance = instances.get(req.params.townId);
        if (!instance) return res.status(404).json({ success: false, message: 'Unknown town.' });
        req.url = '/api' + req.url;
        instance.app(req, res, next);
    });
    // Select the destination from the webhook payload; the destination handler
    // verifies the original raw signature and independently verifies the payment.
    app.post('/api/paystack/webhook', (req, res, next) => {
        let metadata = req.body?.data?.metadata || {};
        try { if (typeof metadata === 'string') metadata = JSON.parse(metadata); }
        catch { return res.status(400).json({ success: false, message: 'Invalid payment metadata.' }); }
        const instance = instances.get(metadata.town_id || 'default');
        if (!instance) return res.status(400).json({ success: false, message: 'Unknown payment town.' });
        instance.app(req, res, next);
    });
    // Existing portals continue to operate on the original router.
    app.use(instances.get('default').app);
    return { app, get townCount() { return towns.length; },
        startJobs() { jobsStarted = true; backupService.startJobs(); for (const instance of instances.values()) instance.startJobs(); },
        stopJobs() { jobsStarted = false; backupService.stopJobs(); for (const instance of instances.values()) instance.stopJobs(); } };
}

module.exports = { loadTowns, createMultiTownApp };
