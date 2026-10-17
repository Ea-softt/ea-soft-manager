const fs = require('node:fs');
const { RouterOSAPI } = require('routeros-client');

function switchTargets(env) {
    if (!env.NETWORK_RESTART_SWITCHES_FILE) return [];
    const targets = JSON.parse(fs.readFileSync(env.NETWORK_RESTART_SWITCHES_FILE, 'utf8'));
    if (!Array.isArray(targets) || targets.length > 30) throw Error('Configure at most 30 managed switches.');
    const hosts = new Set();
    for (const target of targets) {
        if (target.type !== 'routeros' || typeof target.name !== 'string' || !target.name.trim() ||
            typeof target.host !== 'string' || !target.host || typeof target.user !== 'string' || !target.user ||
            typeof target.password !== 'string' || !target.password || hosts.has(target.host) ||
            target.host === (env.MIKROTIK_HOST || '192.168.10.1') ||
            !Number.isInteger(target.port ?? 8728) || (target.port ?? 8728) < 1 || (target.port ?? 8728) > 65535) {
            throw Error('Each switch needs a unique RouterOS management address, name and API credentials.');
        }
        hosts.add(target.host);
    }
    return targets;
}

async function rebootSwitch(target) {
    const api = new RouterOSAPI({ host: target.host, port: target.port || 8728, user: target.user, password: target.password, timeout: 10 });
    api.on('error', () => {});
    try { await api.connect(); await api.write('/system/reboot'); }
    finally { await api.close().catch(() => {}); }
}

function installSystemRestart(app, requireAdmin, { env, router, read, save, requestRestart, executeSwitch = rebootSwitch }) {
    let running = false;
    const getJob = () => read().operations?.networkRestart || null;
    function store(job) {
        const data = read();
        data.operations ||= { expenses: [], audit: [], requests: [] };
        data.operations.networkRestart = job;
        save(data);
    }
    function configuration() {
        let switches = [], error = '';
        try { switches = switchTargets(env); }
        catch { error = 'Switch restart configuration is invalid. Check the server switch configuration file.'; }
        return { switches, error };
    }
    function view() {
        const { switches, error } = configuration();
        return { success: true, allReady: Boolean(requestRestart && switches.length && !error), routerReady: true,
            message: error || (!switches.length ? 'Switch restart access is not configured. Managed switch details are required; unmanaged switches need remote power control.' : !requestRestart ? 'Run the backend under PM2 to include the backend restart.' : 'Configured switches restart first, then MikroTik, then the backend.'),
            targets: [...switches.map(target => ({ name: target.name, kind: 'Switch', address: target.host })),
                { name: env.TOWN_ID || 'Main town', kind: 'MikroTik router', address: env.MIKROTIK_HOST || '192.168.10.1' },
                ...(requestRestart ? [{ name: 'All towns backend', kind: 'Backend' }] : [])],
            running, job: getJob() };
    }
    app.get('/api/admin/network/restart-system', requireAdmin, (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(view()); });
    app.post('/api/admin/network/restart-system', requireAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const mode = req.body?.mode;
        if (!['router', 'all'].includes(mode) || req.body?.confirmation !== 'RESTART') return res.status(400).json({ message: 'Confirm the listed equipment restart.' });
        const { switches, error } = configuration();
        if (mode === 'all' && (error || !switches.length || !requestRestart)) return res.status(503).json({ message: view().message });
        const previous = getJob();
        if (running || (previous && Date.now() - previous.startedAt < 120000)) return res.status(409).json({ message: 'A restart was recently requested. Wait two minutes and check device recovery before retrying.' });
        const job = { mode, startedAt: Date.now(), state: 'running', results: [] };
        try { store(job); } catch { return res.status(500).json({ message: 'Could not save restart intent. No equipment was restarted.' }); }
        running = true;
        res.once('finish', () => {
            void (async () => {
                const targets = mode === 'all' ? switches : [];
                // List switches downstream first: rebooting an upstream switch can remove access to the rest.
                for (const target of targets) {
                    try { await executeSwitch(target); job.results.push({ name: target.name, state: 'acknowledged' }); }
                    catch { job.results.push({ name: target.name, state: 'unconfirmed', message: 'Switch reboot was not confirmed. It may be restarting or unreachable. Check it before retrying.' }); }
                    store(job);
                }
                try { await router('/system/reboot'); job.results.push({ name: 'MikroTik router', state: 'acknowledged' }); }
                catch { job.results.push({ name: 'MikroTik router', state: 'unconfirmed', message: 'Router reboot was not confirmed. Check router power, connectivity and reboot permissions before retrying.' }); }
                job.state = job.results.some(result => result.state === 'unconfirmed') ? 'needs-check' : 'commands-acknowledged';
                job.finishedAt = Date.now();
                store(job);
                if (mode === 'all' && requestRestart) requestRestart();
            })().catch(error => { console.error('Equipment restart job failed:', error.message); }).finally(() => { running = false; });
        });
        res.status(202).json({ success: true, message: mode === 'all' ? 'Equipment restart requested. Switches, MikroTik and backend will restart. Wait for the network to recover, then sign in again.' : 'MikroTik restart requested. Customers will disconnect while it reboots. Check restart results before retrying.' });
    });
}
module.exports = { installSystemRestart, switchTargets };
