// A local request names a known service, never a URL, executable or browser
// flag. The main process maps the identifiers to fixed HTTPS destinations.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OlangaBrowserActions = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const sites = new Map(), names = new Map();
  const catalog = [
    ['google', 'Google', 'google search'], ['youtube', 'YouTube', 'you tube'],
    ['gmail', 'Gmail', 'google mail', 'g mail'], ['docs', 'Google Docs', 'google documents'],
    ['sheets', 'Google Sheets', 'google spreadsheets'], ['slides', 'Google Slides'],
    ['calendar', 'Google Calendar'], ['drive', 'Google Drive'], ['maps', 'Google Maps'],
    ['github', 'GitHub', 'git hub'], ['espn', 'ESPN', 'espn.com', 'e s p n', 'e.s.p.n'], ['chatgpt', 'ChatGPT', 'chat gpt'],
    ['outlook', 'Outlook on the web', 'outlook web', 'outlook.com']
  ];
  for (const [id, name, ...aliases] of catalog) {
    sites.set(id, name);
    for (const alias of [name, ...aliases]) names.set(alias.toLowerCase(), id);
  }
  // A destination must contain a name from the catalog, even in a list of
  // Google shortcuts. Reject unrelated desktop steps before splitting them.
  const mentionsSite = new RegExp('\\b(?:' + [...names.keys()].map(name => name.replaceAll('.', '\\.')).join('|') + ')\\b', 'i');
  const browsers = new Map([['chrome', 'Chrome'], ['edge', 'Edge'], ['firefox', 'Firefox'], ['default', 'your default browser']]);
  const browserId = name => name.toLowerCase().replace(/^(?:google|microsoft|mozilla) /, '');
  const browserPrefix = /^(?:use ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox) to |in ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox),? |(?:open|launch) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox)(?:(?:,? (?:and(?: then)?|then)| (?:to|with)) |, (?=(?:go to|open|search|find|look up) )))/i;
  const browserSuffix = / (?:in|using|with|on) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox)$/i;
  const engines = new Set(['google', 'youtube', 'github', 'maps']);

  function valid(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !sites.has(value.site) || !browsers.has(value.browser)) return false;
    if (Object.keys(value).some(k => !['site', 'browser', 'query'].includes(k))) return false;
    if (!('query' in value)) return true;
    const query = value.query;
    return engines.has(value.site) && typeof query === 'string' && query.length <= 200 &&
      query.trim() === query && /[\p{L}\p{N}]/u.test(query) && !/[\x00-\x1f\x7f\[\]<>\\]/.test(query);
  }

  function parameters(command) {
    if (typeof command !== 'string' || command.length > 260) return null;
    const open = /^\[OPEN_SITE: ([a-z]+), ([a-z]+)\]$/.exec(command);
    const search = /^\[BROWSER_SEARCH: ([a-z]+), ([a-z]+), (.+)\]$/.exec(command);
    const value = open ? { site: open[1], browser: open[2] } :
      search && { site: search[1], browser: search[2], query: search[3] };
    return valid(value) ? value : null;
  }

  function describe(value) {
    return (value.query ? 'Search ' + sites.get(value.site) + ' for “' + value.query + '”' :
      'Open ' + sites.get(value.site)) + ' in ' + browsers.get(value.browser);
  }
  function action(value) {
    const { site, browser, query } = value;
    return {
      command: query ? '[BROWSER_SEARCH: ' + site + ', ' + browser + ', ' + query + ']' : '[OPEN_SITE: ' + site + ', ' + browser + ']',
      message: (query ? 'Searching ' : 'Opening ') + sites.get(site) + ' in ' + browsers.get(browser) + '…'
    };
  }

  // A named search is one destination. Resolve the whole request before
  // splitting conjunctions, including a dictated title like "Earth, Wind and Fire".
  function searchFields(body) {
    const direct = /^search (google maps|google|you ?tube|git ?hub) for (.+)$/i.exec(body);
    if (direct) return { engine: direct[1], terms: direct[2] };
    const reversed = /^(?:search for|look up|find) (.+) on (google maps|google|you ?tube|git ?hub)$/i.exec(body);
    if (reversed) return { engine: reversed[2], terms: reversed[1], endsWithEngine: true };
    const visited = /^(?:open|launch|go to|pull up|bring up) (google maps|google|you ?tube|git ?hub)(?: (?:in|using|with|on) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox))?(?:,? (?:and(?: then)?|then) |, )(?:search for|look up|find) (.+)$/i.exec(body);
    return visited && { engine: visited[1], browser: visited[2], terms: visited[3] };
  }

  function isSearch(text) {
    return !!searchFields(text.replace(browserPrefix, '').replace(browserSuffix, ''));
  }

  const quotedTerms = /^(?:"([^"]+)"|“([^”]+)”)$/;

  // Only a closing quote or a named destination after the query marks
  // the end of dictated content. An unbounded title can contain “then”.
  function boundedSearch(text) {
    const fields = searchFields(text.replace(browserPrefix, '').replace(browserSuffix, ''));
    if (!fields || (!fields.endsWithEngine && !quotedTerms.test(fields.terms))) return null;
    const result = parse(text);
    return result?.length === 1 && result[0].command.startsWith('[BROWSER_SEARCH: ') ? result[0] : null;
  }

  function searchAction({ engine, terms, browser: via }, browser) {
    if (via && browser !== 'default') return null;
    const quoted = quotedTerms.exec(terms);
    if (!quoted && (/^["“]|["”]$/.test(terms) || browserSuffix.test(terms) ||
        /\b(?:in|with|using|on) (?:safari|brave|opera|vivaldi|arc)$/i.test(terms) ||
        /(?:\band(?: then)?|\bthen|[,;])\s+(?:open|close|start|set|send|forward|delete|play|pause|move|add|launch|search|go to|tell|show|write|click|find|read|turn|mute|raise|lower|remind|cancel|stop|run|use)\b/i.test(terms))) return null;
    const query = (quoted?.[1] || quoted?.[2] || terms).trim();
    const value = { site: names.get(engine.toLowerCase()), query, browser: via ? browserId(via) : browser };
    return valid(value) ? [action(value)] : null;
  }

  // Only whole, known site names can inherit a browser. Never pull the
  // following task or timer into a tab title or query.
  function group(parts, start, aliases) {
    if (!/^(?:open|launch|use|in|go to|pull up|bring up) /i.test(parts[start])) return null;
    const min = parts[start].includes(',') ? 1 : 2;
    for (let end = Math.min(start + 4, parts.length); end >= start + min; end--) {
      const actions = parse(parts.slice(start, end).join(' and '), aliases);
      if (actions?.length > 1 && actions.every(item => item.command.startsWith('[OPEN_SITE: '))) {
        return { actions, end };
      }
    }
    return null;
  }

  function parse(text, aliases = []) {
    if (typeof text !== 'string' || !mentionsSite.test(text) || !/^(?:open|launch|go to|pull up|bring up|use|in|search|find|look up)\b/i.test(text)) return null;
    const prefix = browserPrefix.exec(text);
    const suffix = browserSuffix.exec(text);
    if (prefix && suffix) return null;
    const browser = prefix || suffix ? browserId(prefix?.[1] || prefix?.[2] || prefix?.[3] || suffix[1]) : 'default';
    const body = text.slice(prefix?.[0].length || 0, suffix?.index);
    const search = searchFields(body);
    if (search) return searchAction(search, browser);
    const opened = /^(?:open|launch|go to|bring up|pull up) (.+)$/i.exec(body) || (prefix?.[3] && !/^search /i.test(body) && [body, body]);
    if (opened) {
      const entries = opened[1].split(/,?\s+and\s+|,\s*/i).map((part, i) => i ? part.replace(/^(?:open|launch|go to) /i, '') : part);
      // A locally saved app name takes precedence over a website nickname.
      if (!prefix && !suffix && Array.isArray(aliases) && aliases.some(alias => entries.some(entry => entry.trim().toLowerCase() === (typeof alias?.alias === 'string' ? alias.alias.toLowerCase() : '')))) return null;
      const ids = entries.map(entry => {
        const name = entry.trim().toLowerCase();
        // “My Google Calendar” names a service. “My calendar” does not.
        return names.get(name.replace(/^my (?=google (?:calendar|drive|docs|sheets|slides|mail)$|g ?mail$)/, ''));
      });
      // "Gmail and Docs" names a Google suite. A lone "calendar" could
      // just as easily refer to the user's desktop app.
      if (ids.some(id => ['gmail', 'docs', 'sheets', 'slides', 'calendar', 'drive'].includes(id))) {
        for (let i = 0; i < ids.length; i++) {
          if (!ids[i] && /^(?:docs|sheets|slides|calendar|drive)$/i.test(entries[i].trim())) ids[i] = entries[i].trim().toLowerCase();
        }
      }
      if (ids.length > 4 || ids.some(id => !id) || new Set(ids).size !== ids.length) return null;
      return ids.map(site => action({ site, browser }));
    }
    return null;
  }
  function followUp(text) {
    const match = /^(?:(?:actually|no|instead)[, ]+)?(?:(?:open|show|try) (?:it|that|that page|that link|that search) (?:in|using|with)|(?:use|try)) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox|(?:(?:my|the) )?default browser)(?: instead)?$/i.exec(text);
    if (!match) return null;
    return /default browser$/i.test(match[1]) ? 'default' : browserId(match[1]);
  }

  function reopen(command, browser) {
    const value = parameters(command);
    if (!value || !browsers.has(browser)) return null;
    return action({ ...value, browser });
  }

  return Object.freeze({ valid, parse, group, boundedSearch, isSearch, followUp, reopen, parameters, describe, siteName: id => sites.get(id), browserName: id => browsers.get(id) });
});
