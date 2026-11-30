// Helpers shared by Electron regressions for the real start screen and document store.
const fs = require('node:fs');
const waitFor = async (run, expression) => {
  for (let i = 0; i < 240; i++) {
    if (await run(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out: ' + expression);
};

async function enterProject(run, resume = false) {
  const selector = resume ? '.start-screen .resume-card' : '.start-screen button';
  const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => ${resume ? 'true' : "b.textContent.includes('打开示例')"})`;
  await waitFor(run, `!!(${button})`);
  await run(`${button}.click()`);
  await waitFor(run, "!!document.querySelector('canvas') && !document.querySelector('.start-screen')");
  await run(`window.__storedProject = async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('aero-p15');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('session', 'readonly').objectStore('session').get('current');
        request.onsuccess = () => resolve(request.result?.session.history.present.project ?? null);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }; void 0`);
  await waitFor(run, 'window.__storedProject().then(Boolean)');
}

async function readPackageProject(file) {
  const { unpackSession } = await import('../src/core/aeproj/package.ts');
  const { session } = await unpackSession(fs.readFileSync(file));
  return session.history.present.project;
}

async function uploadPackage(run, file) {
  const data = fs.readFileSync(file).toString('base64');
  await run(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), c => c.charCodeAt(0));
    const input = document.querySelector('input[accept=".aeproj,.json"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'project.aeproj'));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

const failAutosave = `(() => {
  window.__originalPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function(...args) {
    if (this.name === 'session') throw new DOMException('Test quota', 'QuotaExceededError');
    return window.__originalPut.apply(this, args);
  };
})()`;
const restoreAutosave = 'IDBObjectStore.prototype.put = window.__originalPut; delete window.__originalPut';

module.exports = { enterProject, readPackageProject, uploadPackage, failAutosave, restoreAutosave };
