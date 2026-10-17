const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('src/main.js', 'utf8');
async function main() {
  let deadline, transportOptions, duration, aborted = false;
  const context = vm.createContext({
    AbortController,
    setTimeout: (callback, ms) => { deadline = callback; duration = ms; return 1; },
    clearTimeout() {},
    performApiRequestTransport: (_path, options) => {
      transportOptions = options;
      options.signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => {});
    }
  });
  vm.runInContext(source.slice(source.indexOf('async function performApiRequest('), source.indexOf('async function performApiRequestTransport(')), context);
  const pending = vm.runInContext("performApiRequest('/api/towns/default/admin/network/internet')", context);
  assert.equal(duration, 15000);
  deadline();
  await assert.rejects(pending, /timed out/);
  assert.equal(aborted, true);
  assert.ok(transportOptions.signal);
  context.performApiRequestTransport = async () => ({ success: true });
  const result = await vm.runInContext("performApiRequest('/api/admin/restart', {method:'POST'})", context);
  assert.equal(duration, 15000);
  assert.equal(result.success, true);
  await vm.runInContext("performApiRequest('/api/towns/default/admin/terminal')", context);
  assert.equal(duration, 60000, 'Terminal retains time for bounded commands');
  console.log('Request timeout checks passed: network/state/restart deadline, browser cancellation and terminal allowance.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
