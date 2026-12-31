(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OlangaNBA = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const NBA_TEAMS = Object.freeze([
    ['atl', 'Atlanta Hawks'], ['bos', 'Boston Celtics'], ['bkn', 'Brooklyn Nets'], ['cha', 'Charlotte Hornets'],
    ['chi', 'Chicago Bulls'], ['cle', 'Cleveland Cavaliers'], ['dal', 'Dallas Mavericks'], ['den', 'Denver Nuggets'],
    ['det', 'Detroit Pistons'], ['gs', 'Golden State Warriors'], ['hou', 'Houston Rockets'], ['ind', 'Indiana Pacers'],
    ['lac', 'LA Clippers'], ['lal', 'Los Angeles Lakers'], ['mem', 'Memphis Grizzlies'], ['mia', 'Miami Heat'],
    ['mil', 'Milwaukee Bucks'], ['min', 'Minnesota Timberwolves'], ['no', 'New Orleans Pelicans'], ['ny', 'New York Knicks'],
    ['okc', 'Oklahoma City Thunder'], ['orl', 'Orlando Magic'], ['phi', 'Philadelphia 76ers'], ['phx', 'Phoenix Suns'],
    ['por', 'Portland Trail Blazers'], ['sac', 'Sacramento Kings'], ['sa', 'San Antonio Spurs'], ['tor', 'Toronto Raptors'],
    ['utah', 'Utah Jazz'], ['wsh', 'Washington Wizards']
  ].map(([id, name]) => Object.freeze({ id, name })));
  const TEAM_ALIASES = Object.freeze({ gsw: 'gs', nop: 'no', nyk: 'ny', sas: 'sa', uta: 'utah', was: 'wsh', brk: 'bkn' });
  const browsers = new Map([['google chrome', 'chrome'], ['chrome', 'chrome'], ['edge', 'edge'], ['microsoft edge', 'edge'], ['firefox', 'firefox'], ['mozilla firefox', 'firefox']]);
  const teams = new Map();
  for (const team of NBA_TEAMS) {
    const name = team.name.toLowerCase();
    for (const alias of [name, name.split(' ').at(-1), team.id]) teams.set(alias, team);
  }
  for (const [alias, canonical] of Object.entries({
    ...TEAM_ALIASES, 'los angeles clippers': 'lac', 'la lakers': 'lal', 'trail blazers': 'por',
    sixers: 'phi', 'seventy sixers': 'phi', 'philadelphia sixers': 'phi', 'philadelphia seventy sixers': 'phi'
  })) {
    teams.set(alias, teams.get(canonical));
  }
  const namedTeam = name => {
    const key = name.toLowerCase().trim().replace(/^the /, '').replace(/(?:'s|')$/, '');
    // "No" is a response, not a spoken abbreviation for New Orleans.
    return key !== 'no' ? teams.get(key)?.id : undefined;
  };
  function parseScore(input) {
    if (typeof input !== 'string' || input.length > 180 || !/\b(?:score|doing|winning|win|play|game)\b/i.test(input)) return null;
    const text = input.toLowerCase().replace(/\s+/g, ' ').trim();
    const forms = [
      ['next', /^(?:when (?:do|will) (.+?) play (?:next|again)|when(?:'s| is) (?:the )?(.+?) next game|who (?:do|will) (.+?) play next)$/],
      ['live', /^(?:are (.+?) winning|who(?:'s| is) winning (.+?) game|what(?:'s| is) (?:the )?live score (?:in|of|for) (.+?)(?: game)?)$/],
      ['final', /^(?:did (.+?) win (?:their|the) last game|what was (?:the )?score (?:in|of|for) (.+?)(?: last)? game|what was (.+?) (?:last|final) score)$/],
      ['latest', /^(?:how are (.+?) doing|did (.+?) win|(?:what(?:'s| is)|check|tell me|give me|show me) (?:the )?score (?:in|of|for) (.+?)(?: game)?|(?:what(?:'s| is)|check|tell me|give me|show me) (?:the )?(.+?)(?: game)? score)(?: right now| now)?$/]
    ];
    for (const [game, expression] of forms) {
      const match = expression.exec(text);
      if (!match) continue;
      const team = namedTeam(match.slice(1).find(Boolean));
      if (team) return { team, game };
    }
    return null;
  }
  function scoreParameters(command) {
    const match = /^\[NBA_SCORE: ([a-z]+), (latest|live|final|next)\]$/.exec(command);
    return match && NBA_TEAMS.some(team => team.id === match[1]) ? { team: match[1], game: match[2] } : null;
  }

  // Team, browser and game selection are closed identifiers. No web addresses,
  // search terms or free text cross the native navigation boundary.
  function parseBoxScore(input, allowReference = false) {
    if (!/\bbox[ -]?scores?\b/i.test(input)) return null;
    let text = input.toLowerCase().replace(/\s+/g, ' ').replace(/\be[ .-]s[ .-]p[ .-]n\b\.?(?= |$)/g, 'espn').trim();
    // A site-first request is one destination. Never launch the ESPN
    // homepage or a blank browser before opening the requested box score.
    const siteFirst = /^(?:open|go to|pull up) espn(?:\.com)? (?:in|using|with|on) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox)(?:(?:,? (?:and(?: then)?|then)| to) |, )(.+)$/.exec(text);
    if (siteFirst) text = 'use ' + siteFirst[1] + ' to open espn and ' + siteFirst[2];
    const prefix = /^(?:use (.+?) to |in ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox),? |(?:open|launch) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox)(?:,? (to|and(?: then)?|then) |, (?=(?:go to|open|show|find|look up|pull up) )))/.exec(text);
    if (prefix) text = text.slice(prefix[0].length);
    if (prefix?.[4] === 'to' && !/^(?:open|show|pull|bring|search|look|find|go) /i.test(text)) text = 'open ' + text;
    const suffix = / (?:and )?(?:using|in|with|on) ((?:google )?chrome|(?:microsoft )?edge|(?:mozilla )?firefox)$/.exec(text);
    if (suffix) text = text.slice(0, suffix.index);
    if (prefix && suffix) return null;
    const browser = prefix || suffix ? browsers.get(prefix?.[1] || prefix?.[2] || prefix?.[3] || suffix?.[1]) : 'default';
    const site = /^(?:open|go to|pull up) espn(?:\.com)?(?:(?:,? (?:and(?: then)?|then)| to) |, )(.+)$/.exec(text);
    if (site) {
      if (/\bespn\b/.test(site[1])) return null;
      text = site[1] + ' on espn';
    }
    const verb = /^(?:open|show(?: me)?|pull up|bring up|search for|look up|find|go to) (?:the )?/.exec(text);
    if (!browser || !verb) return null;
    text = text.slice(verb[0].length);
    if (/ (?:on|from|at) espn(?:\.com)?$/.test(text)) text = text.replace(/ (?:on|from|at) espn(?:\.com)?$/, '');
    else if (/^espn(?:\.com|'s)? /.test(text)) text = text.replace(/^espn(?:\.com|'s)? (?:the )?/, '');
    else if (!/^(?:open|show|pull|bring) /.test(verb[0])) return null;
    if (allowReference && /^(?:(?:its|their|that|that game's) )?box[ -]?score$/.test(text)) return { browser };
    // “For their last game” means the last completed game, even when
    // another game is live. Reject a second, conflicting qualifier.
    const after = /^(.+?) box[ -]?scores? (?:for|of) (?:their|the) (last|latest|most recent|live|current) game$/.exec(text);
    if (after) {
      const team = namedTeam(after[1]);
      return team ? { team, browser, game: gameSelection(after[2]) } : null;
    }
    const match = /^(?:(.+?) box[ -]?scores?|box[ -]?scores? (?:for|of) (?:the )?(.+))$/.exec(text);
    if (!match) return null;
    let target = match[1] || match[2];
    const when = /^(latest|most recent|last|live|current) | (latest|most recent|last|live|current)$/.exec(target);
    if (when) target = target.replace(when[0], '');
    const team = namedTeam(target.replace(/ game(?:'s)?$/, ''));
    if (!team) return null;
    return { team, browser, game: gameSelection(when?.[1] || when?.[2]) };
  }
  function gameSelection(qualifier) {
    return qualifier === 'last' ? 'final' : ['current', 'live'].includes(qualifier) ? 'live' : 'latest';
  }
  function boxScoreParameters(command) {
    const match = /^\[OPEN_BOX_SCORE: ([a-z]+), (chrome|edge|firefox|default), (latest|live|final)\]$/.exec(command);
    return match && NBA_TEAMS.some(team => team.id === match[1]) ? { team: match[1], browser: match[2], game: match[3] } : null;
  }
  return Object.freeze({ NBA_TEAMS, TEAM_ALIASES, namedTeam, parseScore, scoreParameters, parseBoxScore, boxScoreParameters });
});
