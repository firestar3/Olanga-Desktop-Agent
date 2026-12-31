'use strict';

const path = require('node:path');
const { stat } = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { APP_CATALOG } = require('../shared/app-catalog');
const destinations = require('../shared/browser-actions');
const browsers = APP_CATALOG.filter(entry => ['chrome', 'edge', 'firefox'].includes(entry.id));

function launch(executable, target) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [target], { detached: true, shell: false, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// No paths, command line options, hosts or URL templates come from a renderer.
const homes = Object.freeze({
  google: 'https://www.google.com/', youtube: 'https://www.youtube.com/',
  gmail: 'https://mail.google.com/', calendar: 'https://calendar.google.com/',
  docs: 'https://docs.google.com/document/', sheets: 'https://docs.google.com/spreadsheets/',
  slides: 'https://docs.google.com/presentation/', drive: 'https://drive.google.com/',
  maps: 'https://www.google.com/maps/', github: 'https://github.com/',
  espn: 'https://www.espn.com/', outlook: 'https://outlook.live.com/', chatgpt: 'https://chatgpt.com/'
});
const searches = Object.freeze({
  google: ['https://www.google.com/search', 'q'],
  youtube: ['https://www.youtube.com/results', 'search_query'],
  github: ['https://github.com/search', 'q'],
  maps: ['https://www.google.com/maps/search/?api=1', 'query']
});
const failure = message => ({ ok: false, verified: false, dispatched: false, message });

function createBrowserNavigation({ openExternal, launchBrowser = launch, fileInfo = stat,
  env = process.env, platform = process.platform }) {
  let current;
  const cancel = () => { current?.abort(); current = null; };

  async function navigate(browserId, resolve, subject, errorMessage) {
    const browser = browsers.find(item => item.id === browserId);
    if (!browser && browserId !== 'default') return failure('Choose a supported browser.');
    if (browser && platform !== 'win32') return failure('Opening a specific browser currently requires Windows.');
    cancel();
    const controller = current = new AbortController();
    const { signal } = controller;
    const label = browser?.name || 'your default browser';
    const cancelled = () => failure('Browser request cancelled.');
    let requested = false;
    try {
      let executable;
      if (browser) {
        const roots = { ProgramFiles: env.ProgramFiles, ProgramFilesX86: env['ProgramFiles(x86)'], LocalAppData: env.LOCALAPPDATA };
        for (const entry of browser.paths) {
          if (!roots[entry.root] || !path.win32.isAbsolute(roots[entry.root])) continue;
          const candidate = path.win32.join(roots[entry.root], entry.path);
          try { if ((await fileInfo(candidate)).isFile()) { executable = candidate; break; } }
          catch { /* Check the next catalog entry. */ }
          if (signal.aborted) return cancelled();
        }
        if (signal.aborted) return cancelled();
        if (!executable) return { ...failure('I couldn’t find ' + label + ' in a standard install location. Try the default browser instead.'), code: 'browser-missing' };
      }
      const result = await resolve(signal);
      if (signal.aborted) return cancelled();
      if (!result?.target) return failure(result?.message || errorMessage);
      const target = result.target;
      requested = true;
      if (browser) await launchBrowser(executable, target);
      else await openExternal(target);
      return { ok: true, verified: false, dispatched: true, message: 'I asked ' + label + ' to open ' + subject + '.' };
    } catch {
      if (requested) return { ...failure('I couldn’t confirm whether ' + label + ' received the link.'), dispatched: true };
      if (signal.aborted) return cancelled();
      return failure(errorMessage);
    } finally {
      if (current === controller) current = null;
    }
  }

  function openSite(payload) {
    if (!destinations.valid(payload)) return Promise.resolve(failure('Choose a supported site and browser.'));
    const { site, browser, query } = payload;
    const name = destinations.siteName(site);
    const subject = query ? 'your ' + name + ' search' : name;
    return navigate(browser, () => {
      if (!query) return { target: homes[site] };
      const [base, key] = searches[site];
      const url = new URL(base);
      url.searchParams.set(key, query);
      return { target: url.href };
    }, subject, 'I couldn’t send that request to your browser.');
  }
  return { navigate, openSite, cancel };
}

module.exports = { createBrowserNavigation, failure };
