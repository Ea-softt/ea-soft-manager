const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
function matches(password, stored) {
    if (typeof password !== 'string' || password.length > 256) return false;
    const [salt, hash] = String(stored).split(':');
    if (!salt || !/^[a-f0-9]{128}$/.test(hash || '')) return false;
    return crypto.timingSafeEqual(crypto.scryptSync(password, salt, 64), Buffer.from(hash, 'hex'));
}
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const emailOf = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const validPassword = (value) => typeof value === 'string' && value.length >= 12 && value.length <= 256;

function recoveryEmailConfigured(env) {
    if (env.EMAIL_PROVIDER === 'gmail') return require('./gmail-email').gmailConfigured(env);
    if (env.EMAIL_PROVIDER === 'sendgrid' || (!env.EMAIL_PROVIDER && env.SENDGRID_API_KEY)) {
        return Boolean(env.SENDGRID_API_KEY?.trim() && validEmail(emailOf(env.EMAIL_FROM)));
    }
    return Boolean((!env.EMAIL_PROVIDER || env.EMAIL_PROVIDER === 'smtp') &&
        env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD && env.SMTP_FROM);
}

async function deliverRecoveryEmail(env, mail, request = fetch) {
    if (!recoveryEmailConfigured(env)) throw new Error('Recovery email is not configured.');
    if (env.EMAIL_PROVIDER === 'gmail') return require('./gmail-email').deliverGmailEmail(env, mail, request);
    if (env.EMAIL_PROVIDER === 'sendgrid' || (!env.EMAIL_PROVIDER && env.SENDGRID_API_KEY)) {
        const response = await request('https://api.sendgrid.com/v3/mail/send', {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY.trim()}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                personalizations: [{ to: [{ email: mail.to }] }],
                from: { email: emailOf(env.EMAIL_FROM), name: 'EA-Soft Manager' },
                subject: mail.subject,
                content: [{ type: 'text/plain', value: mail.text }]
            }),
            signal: AbortSignal.timeout(20000)
        });
        if (response.status !== 202) throw new Error(`Recovery email provider rejected the request (HTTP ${response.status}).`);
        return;
    }
    // Load SMTP support only when selected; the HTTPS provider needs no extra dependency.
    return require('nodemailer').createTransport({
        host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 587), secure: Number(env.SMTP_PORT || 587) === 465,
        requireTLS: true, auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000
    }).sendMail({ ...mail, from: env.SMTP_FROM });
}

function installAdminAuth(app, { env = process.env, file = env.ADMIN_ACCOUNT_FILE || path.join(__dirname, 'data', 'admin-account.json'), sendMail, now = Date.now } = {}) {
    let account;
    function save(next) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
        account = next;
    }
    if (fs.existsSync(file)) {
        account = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!validEmail(account.email) || !account.passwordHash) throw new Error('Invalid admin account file.');
    } else if (validEmail(emailOf(env.ADMIN_EMAIL)) && env.ADMIN_PASSWORD_HASH) {
        save({ email: emailOf(env.ADMIN_EMAIL), passwordHash: env.ADMIN_PASSWORD_HASH });
    }
    const staffFile = file + '.staff.json';
    let staff = fs.existsSync(staffFile) ? JSON.parse(fs.readFileSync(staffFile, 'utf8')) : [];
    function saveStaff(next = staff) {
        fs.mkdirSync(path.dirname(staffFile), { recursive: true });
        fs.writeFileSync(staffFile + '.tmp', JSON.stringify(next), { mode: 0o600 });
        fs.renameSync(staffFile + '.tmp', staffFile);
        staff = next;
    }
    const publicUser = ({ id, name, email, role, isSuperuser, tenantId, businessName }) => ({
        id, name, email, role,
        isSuperuser: Boolean(isSuperuser),
        tenantId: tenantId || null,
        businessName: businessName || ''
    });
    const tenantsFile = file + '.tenants.json';
    let tenants = fs.existsSync(tenantsFile) ? JSON.parse(fs.readFileSync(tenantsFile, 'utf8')) : [];
    function saveTenants(next = tenants) {
        fs.mkdirSync(path.dirname(tenantsFile), { recursive: true });
        fs.writeFileSync(tenantsFile + '.tmp', JSON.stringify(next), { mode: 0o600 });
        fs.renameSync(tenantsFile + '.tmp', tenantsFile);
        tenants = next;
    }
    const sessions = new Map();
    const limits = new Map();
    let reset = null;
    function rateLimit(req, res, next) {
        const time = now();
        for (const [key, item] of limits) if (item.until <= time) limits.delete(key);
        const key = `${req.ip}:${req.path}`;
        const item = limits.get(key) || { count: 0, until: time + 15 * 60000 };
        if (limits.size >= 5000 && !limits.has(key)) return res.status(429).json({ message: 'Too many requests. Try again later.' });
        limits.set(key, item);
        if (++item.count > 10) return res.status(429).json({ message: 'Too many attempts. Try again in 15 minutes.' });
        next();
    }
    function requireSession(req, res, next) {
        const token = (req.get('Authorization') || '').replace(/^Bearer /, '');
        const session = sessions.get(digest(token));
        if (!session || session.expires <= now()) {
            sessions.delete(digest(token));
            return res.status(401).json({ message: 'Your session has expired. Please sign in again.' });
        }
        req.sessionKey = digest(token);
        req.staff = session.user;
        next();
    }
    function requireAdmin(req, res, next) {
        requireSession(req, res, () => {
            if (req.staff.role !== 'manager') return res.status(403).json({ message: 'Manager access required.' });
            next();
        });
    }
    requireAdmin.requireSession = requireSession;
    requireAdmin.verifyPassword = (id, password) => matches(password, id === 'owner' ? account?.passwordHash : staff.find((user) => user.id === id)?.passwordHash);
    app.use('/api/admin', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    app.get('/api/admin/staff', requireAdmin, (_req, res) => res.json({ success: true, staff: staff.map(publicUser) }));
    function revokeStaffSessions(id) {
        for (const [key, session] of sessions) if (session.user.id === id) sessions.delete(key);
    }
    app.put('/api/admin/staff/:id/role', requireAdmin, (req, res) => {
        const role = req.body?.role;
        if (!['agent', 'manager'].includes(role)) return res.status(400).json({ message: 'Choose Agent or Manager.' });
        if (req.params.id === 'owner' || req.params.id === req.staff.id) return res.status(400).json({ message: 'You cannot change your own role or the original owner account.' });
        const user = staff.find((item) => item.id === req.params.id);
        if (!user) return res.status(404).json({ message: 'Staff account not found.' });
        const updated = { ...user, role };
        if (user.role !== role) {
            saveStaff(staff.map((item) => item.id === user.id ? updated : item));
            revokeStaffSessions(user.id);
        }
        res.json({ success: true, user: publicUser(updated) });
    });
    app.delete('/api/admin/staff/:id', requireAdmin, (req, res) => {
        if (req.params.id === 'owner' || req.params.id === req.staff.id) return res.status(400).json({ message: 'You cannot delete your own account or the original owner account.' });
        const user = staff.find((item) => item.id === req.params.id);
        if (!user) return res.status(404).json({ message: 'Staff account not found.' });
        saveStaff(staff.filter((item) => item.id !== user.id));
        revokeStaffSessions(user.id);
        if (reset?.email === user.email) reset = null;
        res.json({ success: true });
    });
    app.post('/api/admin/staff', requireAdmin, rateLimit, (req, res) => {
        const { name, password, role } = req.body || {};
        const email = emailOf(req.body?.email);
        if (typeof name !== 'string' || !name.trim() || name.length > 100 || !validEmail(email) || !validPassword(password) || !['agent', 'manager'].includes(role)) {
            return res.status(400).json({ message: 'Enter a name, valid email, role, and password of 12–256 characters.' });
        }
        if (email === account?.email || staff.some((user) => user.email === email)) return res.status(409).json({ message: 'This email is already registered.' });
        const user = { id: crypto.randomUUID(), name: name.trim(), email, role, passwordHash: hashPassword(password) };
        staff.push(user);
        saveStaff();
        res.status(201).json({ success: true, user: publicUser(user) });
    });
    function requireSuperuser(req, res, next) {
        requireAdmin(req, res, () => {
            if (!req.staff?.isSuperuser) return res.status(403).json({ message: 'Superuser access required.' });
            next();
        });
    }
    app.get('/api/admin/superuser/tenants', requireSuperuser, (_req, res) => {
        const dataRoot = path.dirname(file);
        const list = tenants.map((t) => {
            const tenantDir = path.join(dataRoot, 'tenants', t.id);
            let townCount = 0;
            let voucherCount = 0;
            let revenue = 0;
            try {
                const townsPath = path.join(tenantDir, 'towns.json');
                if (fs.existsSync(townsPath)) {
                    const parsed = JSON.parse(fs.readFileSync(townsPath, 'utf8'));
                    if (Array.isArray(parsed?.towns)) townCount = parsed.towns.length;
                }
                const mgrPath = path.join(tenantDir, 'manager-data.json');
                if (fs.existsSync(mgrPath)) {
                    const mgr = JSON.parse(fs.readFileSync(mgrPath, 'utf8'));
                    if (Array.isArray(mgr?.vouchers)) voucherCount = mgr.vouchers.length;
                    if (Array.isArray(mgr?.sales)) revenue = mgr.sales.filter(s => !s.reportDeletedAt).reduce((sum, s) => sum + Number(s.amount || 0), 0);
                }
            } catch {}
            return {
                id: t.id,
                name: t.name,
                businessName: t.businessName || '',
                email: t.email,
                suspended: Boolean(t.suspended),
                createdAt: t.createdAt || null,
                lastLoginAt: t.lastLoginAt || null,
                townCount,
                voucherCount,
                revenue
            };
        });
        res.json({ success: true, tenants: list });
    });
    app.post('/api/admin/superuser/tenants', requireSuperuser, (req, res) => {
        const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        const businessName = typeof req.body?.businessName === 'string' ? req.body.businessName.trim() : '';
        const email = emailOf(req.body?.email);
        const password = req.body?.password;
        if (!name || name.length > 100 || !businessName || businessName.length > 120 || !validEmail(email) || !validPassword(password)) {
            return res.status(400).json({ message: 'Enter admin name, business name, valid email, and password of 12–256 characters.' });
        }
        if (email === account?.email || staff.some(u => u.email === email) || tenants.some(t => t.email === email)) {
            return res.status(409).json({ message: 'This email is already registered.' });
        }
        const tenant = {
            id: crypto.randomUUID(),
            name,
            businessName,
            email,
            role: 'manager',
            isSuperuser: false,
            suspended: false,
            createdAt: now(),
            lastLoginAt: null,
            passwordHash: hashPassword(password)
        };
        tenants.push(tenant);
        saveTenants();
        res.status(201).json({ success: true, tenant: { id: tenant.id, name: tenant.name, businessName: tenant.businessName, email: tenant.email, suspended: false, createdAt: tenant.createdAt } });
    });
    app.put('/api/admin/superuser/tenants/:id', requireSuperuser, (req, res) => {
        const tenant = tenants.find(t => t.id === req.params.id);
        if (!tenant) return res.status(404).json({ message: 'Admin account not found.' });
        if (typeof req.body?.name === 'string' && req.body.name.trim()) tenant.name = req.body.name.trim().slice(0, 100);
        if (typeof req.body?.businessName === 'string' && req.body.businessName.trim()) tenant.businessName = req.body.businessName.trim().slice(0, 120);
        if (typeof req.body?.suspended === 'boolean') {
            tenant.suspended = req.body.suspended;
            if (tenant.suspended) revokeStaffSessions(tenant.id);
        }
        if (typeof req.body?.password === 'string' && req.body.password.length > 0) {
            if (!validPassword(req.body.password)) return res.status(400).json({ message: 'Password must be 12–256 characters.' });
            tenant.passwordHash = hashPassword(req.body.password);
            revokeStaffSessions(tenant.id);
        }
        saveTenants();
        res.json({ success: true });
    });
    app.delete('/api/admin/superuser/tenants/:id', requireSuperuser, (req, res) => {
        const tenant = tenants.find(t => t.id === req.params.id);
        if (!tenant) return res.status(404).json({ message: 'Admin account not found.' });
        tenants = tenants.filter(t => t.id !== req.params.id);
        saveTenants();
        revokeStaffSessions(req.params.id);
        res.json({ success: true });
    });
    app.post('/api/admin/session', rateLimit, (req, res) => {
        if (!account) return res.status(503).json({ message: 'Admin account setup is required on the server.' });
        const email = emailOf(req.body?.email);
        const tenant = tenants.find((item) => item.email === email);
        const user = email === account.email
            ? { ...account, id: 'owner', name: 'Superuser', role: 'manager', isSuperuser: true, tenantId: null, businessName: 'EA-Soft Platform' }
            : tenant
                ? { ...tenant, role: 'manager', isSuperuser: false, tenantId: tenant.id }
                : staff.find((item) => item.email === email);
        const passwordOK = matches(req.body?.password, user?.passwordHash || account.passwordHash);
        if (!passwordOK || !user) return res.status(401).json({ message: 'Email or password is incorrect.' });
        if (tenant?.suspended) return res.status(403).json({ message: 'Your admin account is suspended. Contact the Superuser.' });
        if (tenant) {
            tenant.lastLoginAt = now();
            saveTenants();
        }
        for (const [key, session] of sessions) if (session.expires <= now()) sessions.delete(key);
        if (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(digest(token), { expires: now() + 8 * 3600000, user: publicUser(user) });
        res.json({ success: true, token, ...publicUser(user) });
    });
    app.delete('/api/admin/session', requireSession, (req, res) => {
        sessions.delete(req.sessionKey);
        res.json({ success: true });
    });
    app.put('/api/admin/account', requireAdmin, rateLimit, (req, res) => {
        if (req.staff.id !== 'owner') {
            const user = staff.find((item) => item.id === req.staff.id);
            if (!user || !matches(req.body?.currentPassword, user.passwordHash)) return res.status(400).json({ message: 'Current password is incorrect.' });
            const email = emailOf(req.body?.email);
            const password = req.body?.newPassword;
            if (!validEmail(email) || (password && !validPassword(password))) return res.status(400).json({ message: 'Enter a valid email and a password of 12–256 characters.' });
            if (email === account.email || staff.some((item) => item.id !== user.id && item.email === email)) return res.status(409).json({ message: 'This email is already registered.' });
            user.email = email;
            if (password) user.passwordHash = hashPassword(password);
            saveStaff();
            for (const [key, session] of sessions) if (session.user.id === user.id) sessions.delete(key);
            return res.json({ success: true });
        }
        if (!matches(req.body?.currentPassword, account.passwordHash)) return res.status(400).json({ message: 'Current password is incorrect.' });
        const email = emailOf(req.body?.email);
        const password = req.body?.newPassword;
        if (staff.some((user) => user.email === email)) return res.status(409).json({ message: 'This email is already registered.' });
        if (!validEmail(email) || (password && !validPassword(password))) return res.status(400).json({ message: 'Enter a valid email and a password of 12–256 characters.' });
        save({ email, passwordHash: password ? hashPassword(password) : account.passwordHash });
        reset = null;
        sessions.clear();
        res.json({ success: true });
    });
    app.post('/api/admin/forgot-password', rateLimit, async (req, res) => {
        if (!sendMail && !recoveryEmailConfigured(env)) return res.status(503).json({ message: 'Password recovery email is not configured. Contact the administrator.' });
        const message = 'If that email matches your account, a reset code will arrive shortly. It expires in 15 minutes.';
        const target = emailOf(req.body?.email) === account?.email ? account : staff.find((user) => user.email === emailOf(req.body?.email));
        if (!target) return res.json({ success: true, message });
        if (reset && reset.sentAt + 60000 > now()) return res.json({ success: true, message });
        const code = crypto.randomBytes(6).toString('hex').toUpperCase();
        const pending = { email: target.email, hash: digest(code), expires: now() + 15 * 60000, sentAt: now(), attempts: 0 };
        reset = pending;
        try {
            const deliver = sendMail || ((mail) => deliverRecoveryEmail(env, mail));
            await deliver({ from: env.SMTP_FROM, to: target.email, subject: 'EA-Soft Manager password reset', text: `Your password reset code is: ${code}\n\nEnter this code in EA-Soft Manager within 15 minutes. If you did not request this, ignore this email.` });
            res.json({ success: true, message });
        } catch {
            if (reset === pending) reset = null;
            res.status(503).json({ message: 'Could not send the recovery email. Please try again later.' });
        }
    });
    app.post('/api/admin/reset-password', rateLimit, (req, res) => {
        if (!reset || reset.expires <= now() || reset.attempts >= 5) return res.status(400).json({ message: 'Reset code is invalid or expired. Request a new code.' });
        reset.attempts += 1;
        const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
        if (emailOf(req.body?.email) !== reset.email || !crypto.timingSafeEqual(Buffer.from(digest(code)), Buffer.from(reset.hash))) return res.status(400).json({ message: 'Reset code is invalid or expired.' });
        if (!validPassword(req.body?.password)) return res.status(400).json({ message: 'Use a password of 12–256 characters.' });
        if (reset.email === account.email) save({ email: account.email, passwordHash: hashPassword(req.body.password) });
        else {
            const user = staff.find((item) => item.email === reset.email);
            if (!user) return res.status(400).json({ message: 'Reset code is invalid or expired.' });
            user.passwordHash = hashPassword(req.body.password);
            saveStaff();
        }
        if (reset.email === account.email) sessions.clear();
        else for (const [key, session] of sessions) if (session.user.email === reset.email) sessions.delete(key);
        reset = null;
        res.json({ success: true });
    });
    return requireAdmin;
}
module.exports = { installAdminAuth, hashPassword, recoveryEmailConfigured, deliverRecoveryEmail };
