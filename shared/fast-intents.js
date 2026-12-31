(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./nba'), require('./task-dates'), require('./browser-actions'));
  else root.OlangaIntents = factory(root.OlangaNBA, root.OlangaTaskDates, root.OlangaBrowserActions);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (nba, taskDates, browserActions) {
  const likedSongs = /^(?:(?:my|the|your)\s+)?(?:liked|saved|favorite|favourite)\s+(?:songs|tracks|music)(?:\s+playlist)?$/i;
  const namedMusic = /^(?:(my|the)\s+)?(playlist|album|artist|song|track)\s+(.+)$/i;
  const appNames = /^(?:spotify|discord|chrome|google chrome|edge|microsoft edge|firefox|notepad|calculator|word|excel|powerpoint|outlook|teams|slack|vs code|visual studio code|file explorer)$/i;
  const numberWords = { zero: 0, a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, half: 0.5 };
  function number(value) {
    if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
    const half = /^(.+?) and a half$/i.exec(value);
    if (half) return number(half[1]) + 0.5;
    const words = value.toLowerCase().split(/[ -]+/);
    if (words.length === 1) return numberWords[words[0]];
    if (words.length === 2 && /^(?:one|a)$/.test(words[0]) && words[1] === 'hundred') return 100;
    // “An hour” is one hour. A clipped “five thirty a…” must never become 5:31.
    if (words.length === 2 && numberWords[words[0]] >= 20 && numberWords[words[0]] < 100 &&
        !/^an?$/.test(words[1]) && numberWords[words[1]] >= 1 && numberWords[words[1]] < 10) {
      return numberWords[words[0]] + numberWords[words[1]];
    }
    return NaN;
  }
  function action(command, message) { return { command, message }; }
  function duration(input) {
    let text = input.trim().toLowerCase()
      .replace(/([a-z\d])-(?=(?:seconds?|minutes?|hours?|secs?|mins?|hrs?)\b)/g, '$1 ')
      .replace(/(\d|\b)(hrs?|mins?|secs?)\b/g, (_, prefix, unit) => prefix + ({ h: 'hours', m: 'minutes', s: 'seconds' })[unit[0]]);
    let total = 0, count = 0;
    while (text) {
      const match = /^(\d+(?:\.\d+)?|[a-z -]+?)\s*(seconds?|minutes?|hours?)(?=$|\s|\d)/i.exec(text);
      if (!match) return null;
      const value = number(match[1].replace(/^half (?:a|an)$/, 'half'));
      if (!Number.isFinite(value) || value < 0) return null;
      const unit = /^hour/.test(match[2]) ? 3600 : /^minute/.test(match[2]) ? 60 : 1;
      total += value * unit;
      text = text.slice(match[0].length).trim();
      // "an hour and a half" adds half of the unit that was just named.
      if (/^and a half(?=$|\s)/.test(text)) { total += unit / 2; text = text.slice('and a half'.length).trim(); }
      text = text.replace(/^and\s+/, '');
      if (++count > 3) return null;
    }
    return total > 0 && total <= 86400 && Number.isInteger(total) ? total : null;
  }
  function unquote(text) { return text.replace(/^["“]|["”]$/g, '').trim(); }
  function musicName(target) {
    const credit = /^["“]([^"“”]+)["”]\s+by\s+(.+)$/i.exec(target);
    return credit ? credit[1].trim() + ' by ' + unquote(credit[2]) : unquote(target);
  }
  const hourWords = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  // Returns "h:mm", "h:mm AM" or "h:mm PM", optionally followed by " tomorrow".
  // A bare hour such as "at 5" keeps no meridiem: the next occurrence is chosen
  // when the alarm is created, never while parsing.
  function clockTime(input) {
    let text = String(input || '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\b([ap])\.?\s?m\b\.?/g, '$1m').replace(/\s+/g, ' ');
    let meridiem = null, tomorrow = false;
    const take = pattern => {
      const found = pattern.exec(text);
      if (found) text = `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`.replace(/\s+/g, ' ').trim();
      return !!found;
    };
    const setMeridiem = value => { meridiem = meridiem && meridiem !== value ? 'conflict' : value; };
    if (take(/\btomorrow\b/)) tomorrow = true;
    if (take(/\b(?:in the morning|this morning|morning)\b/)) setMeridiem('AM');
    if (take(/\b(?:in the (?:afternoon|evening)|this (?:afternoon|evening)|afternoon|evening|tonight|at night|night)\b/)) setMeridiem('PM');
    text = text.replace(/^(?:at|by|for) /, '').trim();
    const suffix = /(?:^|(?<=\d)| )(am|pm)$/.exec(text);
    if (suffix) { setMeridiem(suffix[1].toUpperCase()); text = text.slice(0, suffix.index).trim(); }
    let hour, minute = 0, twentyFourHour = false, found;
    if (/^(?:noon|midday)$/.test(text)) { hour = 12; setMeridiem('PM'); }
    else if (text === 'midnight') { hour = 12; setMeridiem('AM'); }
    else if ((found = /^(\d{1,2})(?:[:.]?(\d{2}))?(?: o'?clock)?$/.exec(text))) {
      hour = Number(found[1]); minute = found[2] ? Number(found[2]) : 0;
      twentyFourHour = (found[1].length === 2 && found[1][0] === '0') || hour === 0 || hour > 12;
    } else if ((found = /^([a-z]+)(?: (o'?clock|oh [a-z]+|[a-z]+(?:[ -][a-z]+)?))?$/.exec(text)) && hourWords[found[1]]) {
      hour = hourWords[found[1]];
      if (found[2] && !/^o'?clock$/.test(found[2])) {
        if (/^(?:oh )?an?$/.test(found[2])) return null;
        const leadingZero = found[2].startsWith('oh ');
        minute = number(leadingZero ? found[2].slice(3) : found[2]);
        if (!Number.isInteger(minute) || minute < 1 || minute > (leadingZero ? 9 : 59)) return null;
      }
    } else return null;
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59 || meridiem === 'conflict') return null;
    if (twentyFourHour) {
      if (hour > 23 || (meridiem && (hour >= 12 ? 'PM' : 'AM') !== meridiem)) return null;
      meridiem = hour >= 12 ? 'PM' : 'AM';
      hour = hour % 12 || 12;
    } else if (hour < 1 || hour > 12) return null;
    return `${hour}:${String(minute).padStart(2, '0')}${meridiem ? ` ${meridiem}` : ''}${tomorrow ? ' tomorrow' : ''}`;
  }
  // Reminder text is the user's own words. It is spoken back later and never
  // becomes a command, so it may contain conjunctions or other command words.
  function reminderText(value) {
    const text = unquote(String(value || '').trim().replace(/^(?:to|that|about)\s+/i, ''));
    return text.length >= 2 && text.length <= 120 && !/^(?:me|it|that|this)$/i.test(text) ? text : null;
  }
  function reminder(textValue, whenValue) {
    let body = textValue, when = whenValue.trim();
    const moved = /\s+((?:tomorrow|tonight)(?: (?:morning|afternoon|evening|night))?)$/i.exec(body);
    if (moved) { body = body.slice(0, moved.index); when = `${moved[1]} ${when}`; }
    const text = reminderText(body);
    if (!text) return null;
    const relative = /^(?:in|after|for) (.+)$/i.exec(when);
    const seconds = relative ? duration(relative[1]) : null;
    if (seconds) return action(`[SET_REMINDER: ${seconds}, ${text}]`, 'Setting your reminder…');
    const time = clockTime(when.replace(/^for\s+/i, ''));
    return time ? action(`[SET_ALARM: ${time}, ${text}]`, 'Setting your reminder…') : null;
  }
  const REMINDER_PATTERNS = [
    [/^remind me (?:to|that|about) (.+) ((?:in|after) .+)$/i, 1, 2],
    [/^remind me (?:to|that|about) (.+) ((?:at|by) .+)$/i, 1, 2],
    [/^remind me ((?:in|after) .+?) (?:to|that|about) (.+)$/i, 2, 1],
    [/^remind me ((?:at|by|tomorrow|tonight|this) .+?) (?:to|that|about) (.+)$/i, 2, 1],
    [/^(?:set|create|add|make) (?:a |an )?reminder ((?:for|in|at|after) .+?) (?:to|that|about) (.+)$/i, 2, 1],
    [/^(?:set|create|add|make) (?:a |an )?reminder (?:to|that|about) (.+) ((?:in|after|at|by|for) .+)$/i, 1, 2]
  ];
  // Free-text commands keep the whole request when splitting on "and" or
  // "then" cannot produce a complete supported list.
  const FREE_TEXT_COMMAND = /^\[(?:SET_REMINDER|SET_ALARM|REMEMBER|FORGET):/;
  function resolveApp(text, options) {
    if (appNames.test(text)) return text;
    const alias = (Array.isArray(options?.aliases) ? options.aliases : []).find(item => typeof item?.alias === 'string' && item.alias.toLowerCase() === text.toLowerCase());
    return alias && appNames.test(alias.target) ? alias.target : null;
  }
  // Local-only controls. Keep an exact target in the plan, and keep the
  // action out of the provider's command vocabulary.
  function timerChangeParameters(command) {
    const match = /^\[CHANGE_TIMER: (pause|resume|reset|extend|shorten|check), (\d{1,5})(?:, ([^,\[\]\x00-\x1f]{1,100}))?\]$/.exec(command);
    if (!match || (match[3] && !match[3].trim())) return null;
    const change = match[1], seconds = Number(match[2]);
    if (['extend', 'shorten', 'reset'].includes(change) ? seconds < 1 || seconds > 86400 : seconds !== 0) return null;
    return { change, seconds, target: match[3]?.trim() || '' };
  }

  function correctedDuration(input) {
    if (typeof input !== 'string' || input.length > 160 || /[\[\]\r\n]/.test(input)) return null;
    const match = /^(?:(?:actually|no|instead)[, ]+(?:(?:make|set|change) (?:it|that)(?: to)? )?|(?:make|set|change) (?:it|that)(?: to)? )(.+?)(?: instead)?$/i.exec(requestBody(input));
    return match ? duration(match[1]) : null;
  }

  function correctionLevel(value) {
    if (typeof value !== 'string' || !/^(?:\d{1,3}|[a-z]+(?:[ -][a-z]+)?)$/i.test(value) || /(?:^|[ -])(?:an?|half)$/i.test(value)) return null;
    const level = number(value);
    return Number.isSafeInteger(level) ? level : null;
  }

  // Only the transcript dialog may offer these edits. The parser and the
  // automatic push-to-talk path always receive the original words.
  function suggestCommandCorrections(input, options = {}) {
    if (typeof input !== 'string' || input.length > 160 || !/^[a-z0-9 ]+$/i.test(input)) return [];
    const text = input.trim().toLowerCase();
    const body = text.replace(/^(?:an?|the) /, '');
    const article = body !== text;
    const ambiguous = /^on mute (?:my |the )?(?:(?:pc|windows|desktop|computer|system|master) )?(?:speakers|audio|volume|sound)$/.test(body);
    const choices = [];
    // Reuse the exact system audio grammar. A leading article is never
    // enough evidence to mute, toggle, or act on an unspecified device.
    if (ambiguous || (article && /^(?:un ?mute|turn) /.test(body) && volumeAction(body)?.command === '[VOLUME_MUTE_OFF]')) {
      if (ambiguous) choices.push(['Mute system audio', '[VOLUME_MUTE_ON]']);
      choices.push(['Unmute system audio', '[VOLUME_MUTE_OFF]']);
    } else if (article && /^use (?:chrome|firefox|edge) to open .+ box scores? on (?:espn|e s p n)$/.test(body)) {
      const score = nba?.parseBoxScore(body);
      if (!score || score.game !== 'latest' || !browserActions) return [];
      const team = nba.NBA_TEAMS.find(entry => entry.id === score.team);
      if (!team) return [];
      choices.push(['Use ' + browserActions.browserName(score.browser) + ' to open the ' + team.name + ' box score on ESPN',
        '[OPEN_BOX_SCORE: ' + team.id + ', ' + score.browser + ', latest]']);
    } else return [];
    if (parse(text, options)) return [];
    for (const [edit, command] of choices) {
      const plan = parse(edit, options);
      if (plan?.length !== 1 || plan[0].command !== command) return [];
    }
    return choices.map(([edit]) => edit);
  }

  // This is an editing aid for general dictation. Never call it from parse()
  // or a shortcut. The original transcript must remain the default.
  function suggestDictationCorrection(input, options = {}, review = null) {
    if (typeof input !== 'string' || input.length > 160) return null;
    const text = input.trim().toLowerCase();
    if (!/^[a-z0-9 ]+$/.test(text) ||
        (!/\b(?:volume two |spot of i\b|started )/.test(text) && !review?.alternative) ||
        /\b(?:no|not|never|dont|without|if|unless|except|before|after|when|instead|later|tomorrow|until|only|once)\b/.test(text)) return null;
    const parts = text.split(/ (and then|and|then) /);
    if (parts.length > 3 || parts.some(part => !part) || parse(text, options)) return null;
    // A recognizer can change a browser name at the last instant. Only
    // restore its own previous word in a complete, unambiguous score query.
    if (review?.alternative && browserActions && parts.length === 1 && / box scores? on (?:espn|e s p n) (?:in|using|with) [a-z]+$/.test(text)) {
      const { word, index } = review.alternative;
      const tokens = text.split(' ');
      if (!['chrome', 'edge', 'firefox'].includes(word) || index !== tokens.length - 1 ||
          !Array.isArray(review.uncertain) || !review.uncertain.includes(index) || tokens[index][0] !== word[0]) return null;
      const edit = tokens.slice(0, -1).join(' ').replace(/\be s p n\b/, 'ESPN') + ' ' + browserActions.browserName(word);
      const score = nba?.parseBoxScore(edit);
      if (score?.browser !== word || score.game !== 'latest') return null;
      const expected = '[OPEN_BOX_SCORE: ' + score.team + ', ' + word + ', latest]';
      const plan = parse(edit, options);
      return plan?.length === 1 && plan[0].command === expected ? edit[0].toUpperCase() + edit.slice(1) : null;
    }

    // Only a complete app or playback instruction may precede a correction.
    // Leave messages, song titles, searches and other free text alone.
    const first = parts[0].replace(/^(open|launch|play|resume|pause|put on) spot of i( for me)?$/, '$1 Spotify$2')
      .replace(/^put spot of i on$/, 'put Spotify on')
      .replace(/\bspotify(?= (?:for me|on)$|$)/, 'Spotify');
    const paired = parts.length === 3;
    if (paired) {
      if (!/^(?:open|launch|play|resume|pause|put) [a-z0-9 ]+$/i.test(first)) return null;
      const head = parse(first);
      if (head?.length !== 1 || !/^\[(?:OPEN_APP: |MEDIA_(?:PLAY|PAUSE)\])/.test(head[0].command)) return null;
    }
    let tail = paired ? parts[2] : first;
    let expected;
    const volume = /^(set|said|raise|increase|lower|decrease|adjust|change|turn) ((?:(?:my|the) )?(?:(?:pc|desktop|windows|computer|system) )?volume) two ([a-z0-9 ]+) percent(?: please)?$/.exec(tail);
    if (volume) {
      const level = correctionLevel(volume[3]);
      // Require a complete two-digit level after the homophone. Never
      // reinterpret "two percent", a relative change, or "two hundred".
      if (level === null || level < 10 || level > 99 || /^0/.test(volume[3]) || (volume[1] === 'said' && !paired)) return null;
      tail = (volume[1] === 'said' ? 'set' : volume[1]) + ' ' + volume[2] + ' to ' + level + '%';
      expected = /^\[VOLUME_SET: /;
    } else if (paired && /^started (?:a )?timer for [a-z0-9 ]+ (?:seconds?|minutes?|hours?)$/.test(tail)) {
      tail = tail.replace(/^started (?:a )?timer/, 'start a timer');
      expected = /^\[SET_TIMER: /;
    } else if (paired && /^started (?:a )?[a-z0-9 ]+ (?:second|minute|hour) timer$/.test(tail)) {
      tail = tail.replace(/^started (?:a )?/, 'start a ');
      expected = /^\[SET_TIMER: /;
    } else if (!paired && first !== parts[0]) {
      expected = /^\[(?:OPEN_APP: spotify|MEDIA_(?:PLAY|PAUSE))\]$/i;
    } else return null;

    const suggestion = paired ? [first, parts[1], tail].join(' ') : tail;
    const actions = parse(suggestion);
    if (actions?.length !== (paired ? 2 : 1) || !expected.test(actions.at(-1).command)) return null;
    if (options.aliases?.length || options.playlists?.length) {
      const personalized = parse(suggestion, options);
      if (personalized?.length !== actions.length || actions.some((a, i) => a.command !== personalized[i].command)) return null;
    }
    return suggestion[0].toUpperCase() + suggestion.slice(1);
  }

  function countdownAction(text, options = {}) {
    if (!options || !/^(?:pause|resume|continue|add|extend|give|take|remove|subtract|shorten|how|check|reset|change|make|set|actually|no|instead)\b/i.test(text)) return null;
    const control = (change, target, seconds = 0) => {
      if (target === null || !Number.isInteger(seconds)) return null;
      const command = '[CHANGE_TIMER: ' + change + ', ' + seconds + (target ? ', ' + target : '') + ']';
      if (!timerChangeParameters(command)) return null;
      const verb = { pause: 'Pausing', resume: 'Resuming', check: 'Checking', reset: 'Resetting', extend: 'Extending', shorten: 'Shortening' }[change];
      return action(command, verb + ' your timer…');
    };
    const target = value => {
      const raw = value.replace(/^(?:the|my|that|this) /i, '').trim();
      if (/^timer$/i.test(raw)) return '';
      if (/^it$/i.test(raw)) return options.timerReference ?? null;
      const named = /^(?:timer (?:called |named )?(.+)|(.+) timer)$/i.exec(raw);
      if (named) return unquote(named[1] || named[2]) || null;
      // Bare names only match existing countdowns. Reserved music words
      // retain their meaning even if a timer happens to have the same name.
      if (/^(?:music|song|playback|spotify|it|alarm|reminder)$/i.test(raw)) return null;
      return Array.isArray(options.timerNames) ? options.timerNames.find(name => typeof name === 'string' && name.toLowerCase() === raw.toLowerCase()) || null : null;
    };
    if (options.timerReference) {
      const seconds = correctedDuration(text);
      if (seconds) return control('reset', options.timerReference, seconds);
    }
    let match;
    if ((match = /^(?:reset|change) (.+?) to (.+)$/i.exec(text))) {
      return control('reset', target(match[1]), duration(match[2]));
    }
    if ((match = /^(pause|resume|continue) (.+)$/i.exec(text))) {
      return control(match[1].toLowerCase() === 'pause' ? 'pause' : 'resume', target(match[2]));
    }
    if ((match = /^(?:add (.+?) to|(?:take|remove|subtract) (.+?) (?:off|from)) (.+)$/i.exec(text))) {
      return control(match[1] ? 'extend' : 'shorten', target(match[3]), duration(match[1] || match[2]));
    }
    if ((match = /^(extend|shorten) (.+?) by (.+)$/i.exec(text))) {
      return control(match[1].toLowerCase() === 'extend' ? 'extend' : 'shorten', target(match[2]), duration(match[3]));
    }
    if ((match = /^(?:how (?:much time|long) (?:is |do i have )?left (?:on|for)|how much longer (?:is )?on|check) (.+)$/i.exec(text))) {
      const label = target(match[1]);
      return label ? control('check', label) : null;
    }
    if ((options.hasActiveTimers || options.timerReference) &&
        (match = /^(?:give me|add) (.+?) more (seconds?|minutes?|hours?)$/i.exec(text))) {
      return control('extend', options.timerReference || '', duration(match[1] + ' ' + match[2]));
    }
    if ((options.timerReference || options.hasActiveTimers) && (match = /^(?:add (.+)|give me (.+) more)$/i.exec(text))) {
      return control('extend', options.timerReference || '', duration(match[1] || match[2]));
    }
    return null;
  }

  function requestBody(input) {
    return input.trim().replace(/^(?:(?:hey|okay|ok)[, ]+)?olanga[, ]+/i, '').replace(/^(?:please\s+(?:can|could|would)\s+you(?:\s+please)?|(?:can|could|would)\s+you(?:\s+please)?|please)\s+/i, '').replace(/(?:,?\s+please)?[.!?]*$/i, '').trim();
  }
  // These phrases need a recent, verified window receipt from the renderer.
  // Standalone parsing, saved routines and provider plans cannot infer a target.
  function layoutFollowUp(input) {
    if (typeof input !== 'string' || input.length > 180 || /[\[\]\r\n]/.test(input)) return null;
    const text = requestBody(input).replace(/^(?:and |now |actually,? )/i, '');
    if (/^maximi[sz]e (?:it|that window)$/i.test(text)) return 'maximize';
    const move = /^(?:move|put|snap|arrange) (?:it|that window) (?:over )?(?:to |on )?(?:the )?(left|right|other side)(?: (?:side|half))?(?: of (?:the |my )?screen)?$/i.exec(text);
    return move ? move[1].toLowerCase() : null;
  }
  function pairLayoutFollowUp(input) {
    if (typeof input !== 'string' || input.length > 180 || /[\[\]\r\n]/.test(input)) return null;
    const text = requestBody(input).replace(/^(?:and |now |actually,? )/i, '');
    if (/^(?:move|put|snap|arrange|tile) (?:them|both(?: (?:apps|windows))?|(?:those|the) (?:two )?(?:apps|windows)) (?:side[ -]by[ -]side|next to (?:each other|one another))$/i.test(text)) return 'pair';
    if (/^(?:swap (?:them|their (?:sides|positions|places)|(?:those|the) (?:two )?windows)|switch (?:their )?sides)$/i.test(text)) return 'swap';
    return null;
  }
  function windowPairNames(input, options = {}) {
    if (typeof input !== 'string' || input.length > 300 || /[\[\]\r\n]/.test(input)) return null;
    const names = requestBody(input).split(/(?:,\s*(?:and\s+)?|\s+and\s+)/i);
    if (names.length !== 2) return null;
    const pair = names.map(name => resolveApp(unquote(name.trim()), options));
    return pair.every(Boolean) && appIdentity(pair[0]) !== appIdentity(pair[1]) ? pair : null;
  }
  function namedLayout(name, layout, options = {}) {
    if (!['left', 'right', 'maximize'].includes(layout) || typeof name !== 'string' || name.length > 150 || /[\[\]\r\n]/.test(name)) return null;
    const app = resolveApp(requestBody(name), options);
    if (!app) return null;
    return single(layout === 'maximize' ? 'maximize ' + app : 'move ' + app + ' to the ' + layout, options);
  }
  // "By" changes the current level. Require an explicit direction, unit
  // and whole step so an incomplete amount cannot become an absolute level.
  function volumeAdjustment(text) {
    const match = /^(?:(raise|increase|lower|decrease|drop|turn up|turn down) (?:the |my )?(?:system |master )?volume|(?:turn )?(?:the |my )?(?:system |master )?volume (up|down)) by ([a-z\d -]+?)\s*(?:%|per\s*cent|(?:percentage )?points?)$/i.exec(text);
    if (!match || /\b(?:an?|half)\b/i.test(match[3])) return null;
    const points = number(match[3]);
    if (!Number.isInteger(points) || points < 1 || points > 100) return null;
    const up = /^(?:raise|increase|(?:turn )?up)$/i.test(match[1] || match[2]);
    return action('[VOLUME_' + (up ? 'RAISE' : 'LOWER') + '_BY: ' + points + ']',
      (up ? 'Raising' : 'Lowering') + ' the volume by ' + points + (points === 1 ? ' point…' : ' points…'));
  }

  // Keep device names and polite endings literal everywhere outside a
  // complete volume request, including song titles and task descriptions.
  function volumeAction(input) {
    const text = input.replace(/ for me$/i, '').replace(/\b(?:computer|desktop|windows|pc)(?:'s)? (?=(?:volume|sound|audio|speakers)\b)/i, 'system ');
    let match;
    if (/^(?:what(?:'s| is) (?:the |my )?(?:system |master )?volume(?: (?:level|at))?|(?:check|show(?: me)?|get) (?:the |my )?(?:system |master )?volume)$/i.test(text)) {
      return action('[VOLUME_STATUS]', 'Checking system volume…');
    }
    const systemMute = systemMuteRequest.exec(text);
    if (systemMute || /^turn (?:the |my )?(?:system )?(?:sound|volume) back on$/i.test(text)) {
      const mute = systemMute?.[1].toLowerCase() === 'mute';
      return action(mute ? '[VOLUME_MUTE_ON]' : '[VOLUME_MUTE_OFF]', mute ? 'Muting system audio…' : 'Unmuting system audio…');
    }
    if (/^toggle (?:the )?(?:system|volume|audio|sound) mute$/i.test(text)) return action('[VOLUME_MUTE]', 'Toggling system mute…');
    if (/\bby\b/i.test(text)) {
      const change = volumeAdjustment(text);
      if (change) return change;
    }
    const absolute = text.replace(/^put ((?:(?:the|my) )?(?:(?:system|master) )?volume) (?:at|to) /i, 'set $1 to ')
      .replace(/^turn (up|down) ((?:(?:the|my) )?(?:(?:system|master) )?volume) (to|at) /i, 'turn $2 $1 $3 ');
    if ((match = /^(?:(set|raise|increase|lower|drop|decrease|turn|change|adjust|make)\s+)?(?:(?:the|my)\s+)?(?:(?:system|master)\s+)?volume(?:\s+(up|down))?\s+(?:(to|at)\s*)?([\w. -]+?)\s*(?:%|per\s*cent)?$/i.exec(absolute))) {
      // Directional wording without "to"/"at" can mean a relative change.
      // Do not turn "volume down 10%" into an absolute target of 10%.
      const directional = /^(?:raise|increase|lower|drop|decrease)$/i.test(match[1] || '') || !!match[2];
      const amount = match[4].trim();
      // "Half" without a percent unit usually means half volume, while a bare
      // article is an incomplete target. Let interpretation resolve either.
      if (/^(?:half|a|an)$/i.test(amount) && !/(?:%|per\s*cent)$/i.test(text)) return null;
      const level = number(amount);
      if ((!directional || match[3]) && Number.isFinite(level) && level >= 0 && level <= 100) return action(`[VOLUME_SET: ${level}]`, `Setting the volume to ${level}%…`);
    }
    if (/^(?:turn (?:it|(?:the |my )?(?:system |master )?volume) up|turn up (?:the |my )?(?:system |master )?volume|volume up|louder|(?:raise|increase) (?:the |my )?(?:system |master )?volume)$/i.test(text)) return action('[VOLUME_UP]', 'Turning the volume up…');
    if (/^(?:turn (?:it|(?:the |my )?(?:system |master )?volume) down|turn down (?:the |my )?(?:system |master )?volume|volume down|quieter|lower (?:the )?volume|decrease (?:the |my )?(?:system |master )?volume)$/i.test(text)) return action('[VOLUME_DOWN]', 'Turning the volume down…');
    return null;
  }

  const resumeMusic = /^(?:(?:put on (?:spotify|(?:my |the )?music)|put (?:spotify|my music) on|play something on spotify)(?: for me)?|(?:play|resume) spotify for me)$/i;

  const trackNavigation = /^(?:(?:skip to (?:the )?|play the )(next|previous)|go back one) (?:track|song)(?: (?:on|in|using) spotify)?$/i;
  function changeTrack(direction) {
    return /^next$/i.test(direction) ? action('[MEDIA_NEXT]', 'Skipping to the next track…') :
      action('[MEDIA_PREV]', 'Going to the previous track…');
  }
  const systemMuteRequest = /^(mute|un ?mute) (?:the |my )?(?:(?:system|master) )?(?:volume|audio|sound|speakers)$/i;
  const windowSide = /^(.+?) (?:over )?(?:to |on )?(?:the )?(left|right)(?: (?:side|half))?(?: of (?:the |my )?screen)?$/i;
  function boxScoreAction(score) {
    return action('[OPEN_BOX_SCORE: ' + score.team + ', ' + score.browser + ', ' + score.game + ']', 'Finding the box score on ESPN…');
  }
  // “Start” can also name a saved playlist, so leave it to the full parser.
  function catalogLaunch(text) {
    const name = /^(?:open|launch)\s+(.+)$/i.exec(text)?.[1];
    return name && appNames.test(name) ? action('[OPEN_APP: ' + name + ']', 'Opening ' + name + '…') : null;
  }

  function canEndAppLaunch(input) {
    const match = typeof input === 'string' && /^(?:open|launch) \[unk\] (.+)$/i.exec(input.trim());
    return !!match && appNames.test(match[1]);
  }

  function single(input, options) {
    const text = requestBody(input);
    const launch = catalogLaunch(text);
    if (launch) return launch;
    const plain = text.replace(/[’‘]/g, "'");
    let match;
    if (/\b(?:volume|sound|speakers|audio|mute|unmute|louder|quieter)\b|^turn it (?:up|down)$/i.test(plain)) {
      const volume = volumeAction(plain);
      if (volume) return volume;
    }
    const score = nba?.parseBoxScore(plain);
    if (score) return boxScoreAction(score);
    const scoreRequest = nba?.parseScore(plain);
    if (scoreRequest) return scoreAction(scoreRequest.team, scoreRequest.game);
    if (/^(?:what(?:'s| is) the (?:current )?time(?: right now| now)?|what time is it(?: right now| now)?|(?:tell me|check) the time)$/i.test(plain)) return action('[TIME_STATUS]', 'Checking the time…');
    if (/^(?:what(?:'s| is) (?:the date|the day|today(?:'s date)?)(?: today)?|what (?:day|date) is (?:it|today)(?: today)?|(?:tell me|check) (?:the |today's )?date)$/i.test(plain)) return action('[DATE_STATUS]', 'Checking the date…');
    if (/^(?:help|what (?:else )?can you do|what can i (?:say|ask)(?: you)?|what (?:commands|things) (?:do you (?:know|support|understand)|can you do|can i say)|how (?:can|do) you help(?: me)?|(?:show|list|tell)(?: me)? (?:your|the|all(?: your)?) commands)$/i.test(plain)) return action('[HELP]', 'Here is what I can do…');
    if (/^(?:never ?mind|forget (?:it|that|about it)|nothing|no thanks?|no,? thank you|that'?s all|that is all|that(?:'ll| will) be all|ignore that)$/i.test(plain)) return action('[DISMISS]', 'Okay.');
    if (/^(?:brief me|(?:give me |read me |start |play )?(?:my |the |a |today's )?(?:daily |morning |evening )?(?:briefing|brief|rundown)|(?:what(?:'s| is| does)|how(?:'s| is| does)) my day look(?:ing)?(?: like)?(?: today)?|what(?:'s| is) on my (?:agenda|plate)(?: today| for today)?)$/i.test(plain)) return action('[DAILY_BRIEFING]', 'Preparing your briefing…');
    if (/^(?:what do you (?:remember|know)(?: about me)?|what (?:have i|did i) (?:asked|ask|told|tell) you to remember|what(?:'s| is) in your memory|(?:show|read)(?: me)? my memory|(?:list|show|read)(?: me)? (?:my |your |all(?: my| your)? )?memories)$/i.test(plain)) return action('[MEMORY_STATUS]', 'Checking what you asked me to remember…');
    if ((match = /^remember that (.+)$/i.exec(plain)) || (match = /^remember ((?:my|mine|i|i'm|i am|i've|i have|our|we|we're|we've)\s.+)$/i.exec(plain))) {
      const fact = match[1].trim();
      if (fact.length >= 3 && fact.length <= 300 && !/^to\s/i.test(fact)) return action(`[REMEMBER: ${fact}]`, 'Saving that to memory…');
    }
    if ((match = /^forget (?:that |about )?(.+)$/i.exec(plain)) && match[1].trim().length >= 2 && !/^(?:it|that|this|everything)$/i.test(match[1].trim())) return action(`[FORGET: ${match[1].trim()}]`, 'Updating your memories…');
    if ((match = /^(?:set|create|make|add|start) (?:an |a |my )?alarm (?:for |at )?(.+?)(?: (?:called|named|labell?ed) (.+))?$/i.exec(plain)) || (match = /^alarm (?:for |at )(.+?)(?: (?:called|named) (.+))?$/i.exec(plain))) {
      const label = match[2] ? reminderText(match[2]) : 'Alarm', time = clockTime(match[1]);
      if (time && label) return action(`[SET_ALARM: ${time}, ${label}]`, 'Setting your alarm…');
      const relative = /^in (.+)$/i.exec(match[1]), seconds = relative && duration(relative[1]);
      if (seconds && label) return action(`[SET_TIMER: ${seconds}, ${label}]`, 'Setting your timer…');
    }
    if ((match = /^wake me(?: up)? (.+)$/i.exec(plain))) {
      const time = clockTime(match[1]);
      if (time) return action(`[SET_ALARM: ${time}, Wake up]`, 'Setting your alarm…');
      const relative = /^in (.+)$/i.exec(match[1]), seconds = relative && duration(relative[1]);
      if (seconds) return action(`[SET_TIMER: ${seconds}, Wake up]`, 'Setting your timer…');
    }
    for (const [pattern, textIndex, whenIndex] of REMINDER_PATTERNS) {
      const result = (match = pattern.exec(plain)) && reminder(match[textIndex], match[whenIndex]);
      if (result) return result;
    }
    if (options?.timerReference && /^(?:cancel|stop) that timer$/i.test(plain) && /^[\w-]{1,100}$/.test(options.timerReference)) {
      return action('[CANCEL_TIMER: ' + options.timerReference + ']', 'Cancelling that timer…');
    }
    if ((match = /^(cancel|stop|delete|dismiss|end|silence|turn off|shut off) (?:the |my |this |that )?(timer|alarm|reminder)$/i.exec(plain))) {
      const timerKind = match[2].toLowerCase();
      const silenceBell = timerKind === 'alarm' && /^(?:stop|dismiss|silence|turn off|shut off)$/i.test(match[1]);
      return { ...action('[STOP_TIMER]', 'Stopping the ' + timerKind + '…'), timerKind, silenceBell };
    }
    if (/^(?:dismiss(?: it)?|stop (?:the )?(?:ringing|beeping))$/i.test(plain)) {
      return { ...action('[STOP_TIMER]', 'Stopping the alarm…'), timerKind: 'ringing' };
    }
    if (/^(?:(?:show(?: me)?|list|check) (?:all )?(?:my |the )?(?:active |running )?timers|what timers (?:are running|do i have)|(?:is (?:my |the )?timer still running|are (?:any |my )?timers running))$/i.test(text)) return action('[TIMER_STATUS]', 'Checking your timers…');
    // Bare follow-ups need a real countdown. With multiple timers, return
    // their labelled status rather than guessing which one the user means.
    const remaining = /^(?:how (?:much time|long) (?:is left|remains|do i have left)|how much longer(?: is left| is)?|(?:how much time|how long) left|time left)( on (?:my |the |that )?timer)?$/i.exec(text);
    if (remaining && (remaining[1] || options?.hasActiveTimers)) return action('[TIMER_STATUS]', 'Checking your timers…');
    if (/^(?:cancel|clear|stop|delete) all (?:my |the )?timers$/i.test(text)) return action('[CLEAR_ALL_TIMERS]', 'Clearing your timers…');
    if ((match = /^(?:cancel|stop|delete) (?:the |my )?timer(?: (?:called|named))? (.+)$/i.exec(text)) || (match = /^(?:cancel|stop|delete) (?:the |my )?(.+?) timer$/i.exec(text))) {
      // Reject contradictory speech like “stop resume the timer”. A quoted
      // name or “timer called …” is an explicit request for a literal label.
      if (!/^(?:cancel|stop|delete) (?:the |my )?timer (?:called|named) /i.test(text) && !/^["“]/.test(match[1]) &&
          (/^(?:pause|resume|cancel|stop|start|delete|clear|reset|restart|don't|do not)\b/i.test(match[1]) ||
           /\b(?:a|an|that|this|my|the|your|to)$/i.test(match[1]))) return null;
      return { ...action(`[CANCEL_TIMER: ${unquote(match[1])}]`, 'Cancelling your timer…'), timerKind: 'timer' };
    }
    const dated = taskDates?.parse(plain, options?.now);
    if (dated) return dated;
    if (/^(?:(?:show(?: me)?|list|read|check) (?:all )?(?:my |the )?(?:tasks|checklist|to[ -]do list)|what(?:'s| is) on (?:my |the )?(?:checklist|to[ -]do list))$/i.test(plain)) return action('[TASK_STATUS]', 'Checking your checklist…');
    if ((match = /^add (.+?) to (?:my |the )?(?:tasks|checklist|to[ -]do list)$/i.exec(text)) && !match[1].includes(',')) return action(`[ADD_TASK: ${unquote(match[1])}]`, 'Adding your task…');
    if ((match = /^mark (?:the |my )?task (.+?) (?:as )?(?:done|complete|completed)$/i.exec(text))) return action(`[COMPLETE_TASK: ${unquote(match[1])}]`, 'Updating your checklist…');
    if ((match = /^(?:complete|finish|check off) (?:the |my )?task (.+)$/i.exec(text))) return action(`[COMPLETE_TASK: ${unquote(match[1])}]`, 'Updating your checklist…');
    if ((match = /^(?:remove|delete) (?:the |my )?task (.+)$/i.exec(text))) return action(`[REMOVE_TASK: ${unquote(match[1])}]`, 'Updating your checklist…');
    if ((match = /^(?:reopen|uncheck) (?:the |my )?task (.+)$/i.exec(text))) return action(`[UNCOMPLETE_TASK: ${unquote(match[1])}]`, 'Updating your checklist…');
    if (/^(?:move|snap|arrange|put|tile) /i.test(text) && (match = windowSide.exec(text.slice(text.indexOf(' ') + 1)))) {
      const app = resolveApp(unquote(match[1]), options);
      if (app) return action(`[ARRANGE_APP: ${app}, ${match[2].toLowerCase()}]`, `Moving ${app} to the ${match[2].toLowerCase()}…`);
    }
    if ((match = /^maximize (.+)$/i.exec(text))) {
      const app = resolveApp(unquote(match[1]), options);
      if (app) return action(`[ARRANGE_APP: ${app}, maximize]`, `Maximizing ${app}…`);
    }
    const clock = countdownAction(plain, options);
    if (clock) return clock;
    if (/^(?:what(?:'s| is) (?:this song|playing)(?: (?:on spotify|right now))?|what (?:song|track) is (?:this|playing)(?: (?:on spotify|right now))?)$/i.test(plain)) return action('[MEDIA_STATUS]', 'Checking the current song…');
    // A bare "stop" still pauses playback. The assistant substitutes STOP_TIMER
    // only while a timer, alarm or reminder is actually ringing.
    if (/^stop(?: it)?$/i.test(text)) return { ...action('[MEDIA_PAUSE]', 'Pausing playback…'), stopsAlarm: true };
    if (/^(?:pause|stop)(?: (?:the |my )?(?:music|song|playback|spotify|it))?(?: on spotify)?$/i.test(text)) return action('[MEDIA_PAUSE]', 'Pausing playback…');
    if (/^(?:play (?:me )?(?:some music|a song|a track) (?:on|in|using) spotify|start playing (?:(?:my |the )?music(?: (?:on|in|using) spotify)?|spotify))$/i.test(text) ||
        /^(?:resume|continue|play)(?: (?:the |my )?(?:music|song|playback|spotify|it))?(?: (?:on|in|using) spotify)?$/i.test(text)) {
      return action('[MEDIA_PLAY]', 'Resuming playback…');
    }
    if (/^(?:skip(?: (?:this|the))?(?: (?:song|track))?|next(?: (?:song|track))?)(?: on spotify)?$/i.test(text)) return changeTrack('next');
    if (/^(?:previous|last|go back(?: to the previous)?)(?: (?:song|track))?(?: on spotify)?$/i.test(text)) return changeTrack('previous');
    const navigation = trackNavigation.exec(text);
    if (navigation && !/^play /i.test(text)) return changeTrack(navigation[1] || 'previous');
    if (/^(?:reload|restart) spotify(?: and (?:resume|play)(?: (?:the |my )?(?:current )?(?:song|music))?)?$/i.test(text)) return action('[SPOTIFY_RELOAD]', 'Restarting Spotify…');
    if ((match = /^(?:play|put on|start|listen to)\s+(.+?)(?:\s+(?:on|in|using)\s+spotify)?$/i.exec(text))) {
      const target = match[1].trim();
      // A scheduled request must not start a song immediately. Quoted
      // titles retain their literal words, including an apparent clock time.
      const when = /(?:^|\s)at (.+)$/i.exec(target);
      const later = /\sin (.+)$/i.exec(target);
      if (when && (clockTime(when[1]) || /^\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?$/i.test(when[1]))) return null;
      if (later && (duration(later[1]) || /^(?:\d+|[a-z-]+) (?:minutes?|hours?|days?)$/i.test(later[1]))) return null;
      // "raise volume by 10%" is not a song credit. Leave an ambiguous
      // playback-plus-level request intact for clarification.
      if (/^spotify\s+.*\bvolume\b/i.test(target)) return null;
      if (likedSongs.test(target)) return action('[SPOTIFY_LIKED]', 'Opening your Liked Songs…');
      const saved = (Array.isArray(options?.playlists) ? options.playlists : []).find(item => typeof item?.alias === 'string' && item.alias.toLowerCase() === unquote(target.replace(/^my\s+/i, '')).toLowerCase());
      if (saved && typeof saved.target === 'string' && saved.target.length <= 100 && !/[\[\]\r\n]/.test(saved.target)) return action(`[SPOTIFY_LIBRARY: ${saved.target}]`, 'Finding your saved playlist…');
      // A saved collection keeps priority, even if its name is Spotify.
      if (resumeMusic.test(text)) return action('[MEDIA_PLAY]', 'Resuming playback…');
      // A saved playlist can be called "the next song". Only unquoted,
      // whole requests without an artist or a title marker navigate the queue.
      if (navigation) return changeTrack(navigation[1]);
      const named = namedMusic.exec(target);
      if (named) {
        const kind = named[2].toLowerCase();
        const name = musicName(named[3]);
        if (!name || name.length > 300) return null;
        if (kind === 'playlist' && likedSongs.test(name)) return action('[SPOTIFY_LIKED]', 'Opening your Liked Songs…');
        const type = kind === 'playlist' && named[1]?.toLowerCase() === 'my' ? 'LIBRARY' : kind === 'track' ? 'SONG' : kind.toUpperCase();
        return action(`[SPOTIFY_${type}: ${name}]`, `Finding ${name} on Spotify…`);
      }
      // A quoted title, explicit artist or Spotify destination supplies a
      // concrete search. Leave recommendations and unspecific playback to
      // interpretation; "start Chrome" must still mean opening the app.
      if (/^(?:play|put on|listen to)\s/i.test(text) &&
          (/^["“].+["”]$/.test(target) || /\S\s+by\s+\S/i.test(target) || /\s+(?:on|in|using)\s+spotify$/i.test(text)) &&
          !/^(?:(?:a|an|some|any|random|my|your)\s|something\b|anything\b|music\b|songs?\b|tracks?\b|albums?\b|artists?\b|playlists?\b)/i.test(target)) {
        const name = musicName(target);
        if (name && name.length <= 300) return action(`[SPOTIFY_SONG: ${name}]`, `Finding ${name} on Spotify…`);
      }
    } else if (resumeMusic.test(text)) {
      return action('[MEDIA_PLAY]', 'Resuming playback…');
    }
    if ((match = /^(?:open|launch|start)\s+(.+)$/i.exec(text))) {
      const name = unquote(match[1]);
      const app = resolveApp(name, options) ||
        (/ for me$/i.test(match[1]) ? resolveApp(name.slice(0, -7), options) : null);
      if (app) return action(`[OPEN_APP: ${app}]`, `Opening ${app}…`);
    }
    const sites = browserActions?.parse(text, options?.aliases);
    if (sites?.length === 1 && sites[0].command.startsWith('[OPEN_SITE: ')) return sites[0];
    if ((match = /^(?:set|start)(?:(?: (?:a|one))? timer for| a)?\s+(.+?)(?: timer)?(?: (?:called|named|for) (.+))?$/i.exec(text))) {
      const seconds = duration(match[1]);
      if (seconds) return action(`[SET_TIMER: ${seconds}, ${match[2] ? unquote(match[2]) : 'Timer'}]`, 'Setting your timer…');
    }
    if ((match = /^(?:set|start) (?:a |an |my )?([^,]{1,80}?) timer for (.+)$/i.exec(text)) ||
        (match = /^(?:set|start) (?:a |my )?timer (?:called|named) ([^,]{1,80}?) for (.+)$/i.exec(text))) {
      const seconds = duration(match[2]), label = unquote(match[1]);
      if (seconds && label && !/^(?:a|an|my)$/i.test(label)) return action('[SET_TIMER: ' + seconds + ', ' + label + ']', 'Setting your timer…');
    }
    if ((match = /^(?:set|start) (?:a |an )?([a-z\d. -]+?(?:seconds?|minutes?|hours?|secs?|mins?|hrs?)) ([a-z][a-z -]{0,79}) timer$/i.exec(text))) {
      const seconds = duration(match[1]);
      if (seconds && !/\b(?:timer|instead|unless|but|not|never)\b/i.test(match[2])) return action('[SET_TIMER: ' + seconds + ', ' + match[2] + ']', 'Setting your timer…');
    }
    return null;
  }
  // A sticky expression reads the original string in place; scanning a long
  // ordinary question no longer allocates a suffix at every character.
  const clauseSeparator = /[,;.]?\s+(?:and(?:\s+then)?|then)\s+/iy;
  const listSeparator = /(?:[,;]\s*|\.\s+)(?=(?:please\s+)?(?:open|launch|go to|search|find|look up|snap|tile|arrange|move|put|maximize|set|start|add|extend|shorten|check|show|list|mute|un ?mute|turn|raise|lower|drop|pause|play|(?:hit|press)(?= play\b)|resume|skip|remind|use)\s+)/iy;
  // Commas in dictated text are content ("remind me to sit, open the
  // letter..."). Accept punctuation alone only after a bounded command.
  function canSeparateList(text) {
    // In “In Chrome, open Gmail” the comma ends the browser prefix.
    if (/^in (?:chrome|google chrome|edge|microsoft edge|firefox|mozilla firefox)$/i.test(requestBody(text))) return false;
    return !/^(?:(?:hey|okay|ok)[, ]+)?olanga$/i.test(text.trim()) &&
      !/\b(?:remind|reminder|remember|forget|task|labelled|labeled|song|artist|playlist|album|track|by)\b/i.test(text.replace(/\bside[ -]by[ -]side\b/gi, ''));
  }
  function clauses(input) {
    // A short unstressed "and" can disappear in speech. Only recover the
    // boundary between a complete Spotify action and an explicit volume
    // target. Titles, dictated text and unknown words are not separators.
    if (/\bspotify\s+(?:set|raise|turn|increase|lower|decrease|change|adjust)\s+/i.test(input)) {
      const pair = /^((?:open|launch|play|resume|pause) spotify) ((?:set|raise|turn|increase|lower|decrease|change|adjust) (?:(?:the|my) )?(?:(?:system|master|pc|computer|windows|desktop) )?volume (?:up |down )?(?:to|at)\s*[\w. -]+(?:%|per\s*cent)?)$/i.exec(requestBody(input));
      if (pair && single(pair[2])?.command.startsWith('[VOLUME_SET: ')) return [pair[1], pair[2]];
    }
    const parts = [];
    const hasSearch = /\b(?:search|look up|find)\b/i.test(input);
    let start = 0;
    let quote = null;
    for (let index = 0; index < input.length; index++) {
      const character = input[index];
      if (quote) {
        if (character === quote) quote = null;
      } else if (character === '"' || character === '“') {
        quote = character === '“' ? '”' : '"';
      } else if (character === ',' || character === ';' || character === '.' || /\s/.test(character)) {
        clauseSeparator.lastIndex = index;
        let end = clauseSeparator.test(input) ? clauseSeparator.lastIndex : 0;
        if (!end && (character === ',' || character === ';' || character === '.')) {
          listSeparator.lastIndex = index;
          if (listSeparator.test(input) && canSeparateList(input.slice(start, index))) end = listSeparator.lastIndex;
        }
        if (end) {
          parts.push(input.slice(start, index).trim());
          index = end - 1;
          start = end;
          // Keep a trailing search intact, including commas and conjunctions.
          // Its parser must validate the whole tail before any step can run.
          if (hasSearch && browserActions?.isSearch(requestBody(input.slice(start)))) break;
        }
      }
    }
    if (quote) return null;
    parts.push(input.slice(start).trim());
    return parts;
  }
  // Resolve "it" and abbreviated launch lists only against the immediately
  // preceding explicit local action. No names from prior turns or app titles.
  function linkedAction(text, previous, options) {
    // "Turn it down to 30%" needs a media or volume referent. The same
    // phrase after a light, a timer or an unrelated app is ambiguous.
    if (/^\[(?:MEDIA_(?:PLAY|PAUSE|NEXT|PREV)\]|SPOTIFY_(?:SONG|ALBUM|PLAYLIST|ARTIST|LIBRARY|LIKED)\b|OPEN_APP: spotify\]|VOLUME_)/i.test(previous?.command || '')) {
      if (/^set it (?:to|at) .+(?:%|per\s*cent)$/i.test(text)) {
        const result = single(text.replace(/^set it /i, 'set volume '), options);
        if (result?.command.startsWith('[VOLUME_SET: ')) return result;
      }
      const level = /^(turn it (?:up|down)|(?:raise|lower|increase|decrease) it) ((?:to|by) .+)$/i.exec(requestBody(text));
      if (level) {
        const result = single(level[1].replace(/\bit\b/i, 'volume') + ' ' + level[2], options);
        if (result?.command.startsWith('[VOLUME_')) return result;
      }
    }
    if (/^\[SET_TIMER: /.test(previous?.command || '') && /^(?:a|an) .*\btimer\b/i.test(text)) {
      const extra = single('set ' + text.trim(), options);
      if (extra?.command.startsWith('[SET_TIMER: ')) return extra;
    }
    const opened = /^\[OPEN_APP: (.+)\]$/.exec(previous?.command || '')?.[1];
    if (!opened) return null;
    const part = text.replace(/[.!?]+$/, '').trim();
    if (/^spotify$/i.test(opened) && /^(?:(?:hit|press) play|play (?:something|some music))$/i.test(part)) return single('resume Spotify', options);
    if (/^(?:snap|move|put|arrange|maximize) it(?: |$)/i.test(part)) return single(part.replace(/\bit\b/i, () => opened), options);
    const app = resolveApp(unquote(part), options);
    return app ? single('open ' + app, options) : null;
  }
  const appIdentity = name => name.toLowerCase().replace(/^(?:google|microsoft) /, '').replace('visual studio code', 'vs code');
  // Expand only closed, fully named targets. Never infer apps from a window
  // title, or split a playlist, note, reminder or other free-text field.
  function expandLocalParts(parts, options) {
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const raw = parts[i], part = requestBody(raw);
      const position = /^(?:put|arrange|snap|move|tile) (.+)$/i.exec(part);
      if (position) {
        const following = requestBody(parts[i + 1] || '');
        // Both halves must resolve before either is moved. This form moves
        // existing windows only, and cannot launch a missing application.
        const first = windowSide.exec(position[1]);
        const second = first && windowSide.exec(following);
        if (second && !/^(?:move|snap|arrange|put|tile|open|launch) /i.test(following)) {
          const names = windowPairNames(first[1] + ' and ' + second[1], options);
          if (!names || first[2].toLowerCase() === second[2].toLowerCase()) return null;
          out.push('snap ' + names[0] + ' ' + first[2], 'snap ' + names[1] + ' ' + second[2]);
          i++;
          continue;
        }
        const adjacent = /^(.+?) (?:next to|beside) (.+)$/i.exec(position[1]);
        const next = /^(.+?) (?:side[ -]by[ -]side|next to (?:each other|one another))$/i.exec(following);
        const pair = adjacent ? windowPairNames(adjacent[1] + ' and ' + adjacent[2], options) :
          next && windowPairNames(position[1] + ' and ' + next[1], options);
        if (pair) {
          out.push('snap ' + pair[0] + ' left', 'snap ' + pair[1] + ' right');
          if (!adjacent) i++;
          continue;
        }
      }
      const launch = /^(?:open|launch) (.+?)(?: on (?:the )?(left|right)(?: side)?)?$/i.exec(part);
      if (launch) {
        const next = requestBody(parts[i + 1] || '');
        if (!launch[2] && i + 1 < parts.length) {
          const listed = launch[1].includes(',');
          // Local speech transcripts usually omit commas. Both app names
          // and the entire trailing layout phrase still have to resolve.
          const spoken = !listed && /^(.{1,80}?) ((?:put|snap|move|tile|arrange) .+)$/i.exec(next);
          const follow = spoken ? spoken[2] : parts[i + (listed ? 1 : 2)];
          if (pairLayoutFollowUp(follow) === 'pair') {
            const other = (spoken ? spoken[1] : next).replace(/^(?:open|launch) /i, '');
            const pair = windowPairNames(listed ? launch[1] : launch[1] + ' and ' + other, options);
            if (pair) {
              out.push('open ' + pair[0], 'open ' + pair[1], 'snap ' + pair[0] + ' left', 'snap ' + pair[1] + ' right');
              i += listed || spoken ? 1 : 2;
              continue;
            }
          }
        }
        const together = !/^(?:snap|move|arrange|put) /i.test(next) && /^(?:open |launch )?(.+?) (side[ -]by[ -]side|next to (?:each other|one another)|on (?:the )?(left|right)(?: side)?)$/i.exec(next);
        const adjacent = /^(.+?) (?:next to|beside) (.+)$/i.exec(launch[1]);
        if ((together && !adjacent) || (adjacent && !launch[2])) {
          const a = resolveApp(unquote(adjacent ? adjacent[1] : launch[1]), options);
          const b = resolveApp(unquote(adjacent ? adjacent[2] : together[1]), options);
          if (!a || !b || appIdentity(a) === appIdentity(b)) return null;
          const firstSide = launch[2]?.toLowerCase(), secondSide = adjacent ? null : together[3]?.toLowerCase();
          if (!!firstSide !== !!secondSide || (firstSide && firstSide === secondSide)) return null;
          out.push('open ' + a, 'snap ' + a + ' ' + (firstSide || 'left'), 'open ' + b, 'snap ' + b + ' ' + (secondSide || 'right'));
          if (!adjacent) i++;
          continue;
        }
        if (launch[2]) {
          const target = resolveApp(unquote(launch[1]), options);
          if (!target) return null;
          out.push('open ' + target, 'snap ' + target + ' ' + launch[2]);
          continue;
        }
        if (launch[1].includes(',') && !/["“”]/.test(launch[1])) {
          if (browserActions?.parse(part, options?.aliases)?.length) { out.push(part); continue; }
          const apps = launch[1].split(',').map(item => resolveApp(item.trim(), options));
          if (apps.some(app => !app) || new Set(apps.map(appIdentity)).size !== apps.length) return null;
          out.push(...apps.map(app => 'open ' + app));
          continue;
        }
      }

      // "At 40%" requests a level before playback starts. An unqualified
      // "at 7" may be a clock time and never becomes a volume setting.
      const level = /^((?:play|resume|continue|put on|open|start|listen to) .+) (?:at|with (?:the )?volume (?:set )?(?:to|at)) ([a-z\d. -]{1,52}?)\s*(?:%|per\s*cent)(?: volume)?( on spotify)?$/i.exec(part);
      if (level) {
        const amount = number(level[2].trim());
        if (!Number.isFinite(amount) || amount < 0 || amount > 100 || /^(?:an?|half)$/i.test(level[2])) return null;
        const playback = level[1] + (level[3] || '');
        const command = single(playback, options)?.command || '';
        if (!/^\[(?:MEDIA_PLAY\]|SPOTIFY_(?:LIKED\]|(?:SONG|LIBRARY|ALBUM|ARTIST|PLAYLIST): )|OPEN_APP: spotify\])/i.test(command)) return null;
        out.push('set volume to ' + amount + '%', playback);
        continue;
      }
      const timers = /^(?:set|start) (?:two )?timers for (.+)$/i.exec(part);
      if (timers) {
        const second = requestBody(parts[i + 1] || '');
        let first = timers[1];
        const sharedUnit = /^([a-z\d. -]+?)\s*(seconds?|minutes?|hours?)$/i.exec(second);
        if (sharedUnit && Number.isFinite(number(sharedUnit[1])) && Number.isFinite(number(first))) first += ' ' + sharedUnit[2];
        if (!duration(first) || !duration(second) || duration(requestBody(parts[i + 2] || ''))) return null;
        out.push('set a timer for ' + first, 'set a timer for ' + second);
        i++;
        continue;
      }
      out.push(raw);
    }
    return out;
  }

  // An omitted unit can only come from one explicit duration in the
  // immediately preceding timer, never from a label, the clock or history.
  function anotherTimer(text, previous, options) {
    const body = requestBody(text);
    const next = /^(?:another(?: one| timer)?|a second (?:one|timer)|one(?= for )) (?:for )?(.+)$/i.exec(body);
    const one = /^(?:a|an) (.+?) one(?: ((?:named|called) .+))?$/i.exec(body);
    if (!next && !one) return null;
    const value = next ? next[1] : one[1] + (one[2] ? ' ' + one[2] : '');
    if (/\btimer$/i.test(value)) {
      const explicit = 'set a ' + value;
      if (single(explicit, options)?.command.startsWith('[SET_TIMER: ')) return explicit;
    }
    const [, amount, label = ''] = /^(.+?)(?: timer)?( (?:named|called) .+)?$/i.exec(value);
    let time = amount;
    if (!duration(time)) {
      if (!Number.isFinite(number(amount)) || /^(?:a|an)$/i.test(amount)) return null;
      const prior = previous.text.replace(/\btimer (?:named|called) .+? for /i, 'timer for ').replace(/ (?:named|called) .+$/i, '');
      const units = [...prior.matchAll(/(?:\b|\d)(seconds?|minutes?|hours?|secs?|mins?|hrs?)\b/gi)];
      if (units.length !== 1 || /\band\b/i.test(prior)) return null;
      time += ' ' + units[0][1];
      if (!duration(time)) return null;
    }
    return 'set a timer for ' + time + label;
  }

  function compound(parts, options, limit) {
    const merged = [];
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      const group = browserActions?.group(parts, i, options?.aliases);
      if (group) {
        if (merged.length + group.actions.length > limit) return null;
        for (const action of group.actions) merged.push({ text: part, action });
        i = group.end - 1;
        continue;
      }
      const previous = merged.at(-1);
      // Resolve a due date against a newly requested task before dispatch.
      // Editing by title afterwards could select another task with the same name.
      const due = previous?.action?.command.startsWith('[ADD_TASK: ') &&
        /^(?:make|set) (?:it|that) due (.+)$/i.exec(requestBody(part));
      if (due) {
        if (previous.action.command.includes(',')) return null;
        const dated = taskDates?.parse(requestBody(previous.text) + ' due ' + due[1], options?.now);
        if (!dated?.command.startsWith('[ADD_TASK: ')) return null;
        previous.action = dated;
        continue;
      }
      if (previous?.action?.command.startsWith('[SET_TIMER: ') && /^(?:another |a second |one for |an? .+ one\b)/i.test(part)) {
        part = anotherTimer(part, previous, options) || part;
      }
      const durationPart = part.replace(/\s+(?:named|called|for)\s+.+$/i, '').replace(/ timer$/i, '');
      if (previous && (/^a half(?=$|\s)/i.test(part) ||
          (/^\[SET_TIMER: /.test(previous.action?.command || '') && duration(durationPart) && !/\b(?:named|called)\b/i.test(previous.text)))) {
        previous.text += ' and ' + part;
        previous.action = single(previous.text, options);
      } else {
        let currentOptions = options;
        if (previous && /\b(?:it|more)\b/i.test(part)) {
          const prior = previous.action?.command || '';
          const created = /^\[SET_TIMER: \d+, (.+)\]$/.exec(prior);
          const changed = timerChangeParameters(prior);
          if (created || changed || options.timerReference) {
            const timerReference = created?.[1] || changed?.target;
            currentOptions = { ...options, timerReference };
          }
        }
        const search = i === parts.length - 1 && /\b(?:search|look up|find)\b/i.test(part) &&
          browserActions?.isSearch(requestBody(part));
        let current;
        if (search) {
          // Dictated content (reminders, titles, tasks, memories) isn't a safe
          // source for a query. Only follow self-contained local operations.
          if (!merged.every(item => /^\[(?:OPEN_APP:|OPEN_SITE:|ARRANGE_APP:|SET_TIMER:|VOLUME_|MEDIA_)/.test(item.action?.command || ''))) return null;
          const result = browserActions.parse(requestBody(part), options?.aliases);
          if (result?.length !== 1 || !result[0].command.startsWith('[BROWSER_SEARCH: ')) return null;
          current = result[0];
        } else {
          current = single(part, currentOptions) || linkedAction(part, previous?.action, options);
        }
        const espn = /^\[OPEN_SITE: espn, (chrome|edge|firefox|default)\]$/.exec(previous?.action?.command || '');
        // An explicit ESPN tab supplies the site for “find the ... box score”.
        // Only accept a known team and game, never an arbitrary search.
        if (espn && !current && /^(?:find|look up|search for) /i.test(requestBody(part))) {
          const score = nba?.parseBoxScore('go to ESPN and ' + requestBody(part));
          if (score) current = boxScoreAction(score);
        }
        if (espn && current?.command.startsWith('[OPEN_BOX_SCORE: ')) {
          const box = nba.boxScoreParameters(current.command);
          if (!box || (espn[1] !== 'default' && box.browser !== 'default' && espn[1] !== box.browser)) return null;
          if (box.browser === 'default') current.command = current.command.replace(', default,', ', ' + espn[1] + ',');
          merged.pop();
        }
        // "Open Chrome and show the ... box score" is one navigation.
        // Don't first launch an empty tab and then use a different browser.
        const browser = /^\[OPEN_APP: (?:(?:Google|Microsoft) )?(Chrome|Edge|Firefox)\]$/i.exec(previous?.action?.command || '');
        const navigation = /^\[(?:OPEN_BOX_SCORE|OPEN_SITE|BROWSER_SEARCH): [a-z]+, ([a-z]+)(?:, |\])/.exec(current?.command || '');
        if (browser && navigation) {
          const requested = browser[1].toLowerCase();
          if (navigation[1] !== 'default' && navigation[1] !== requested) return null;
          if (navigation[1] === 'default') current.command = current.command.replace(', default', ', ' + requested);
          merged.pop();
        }
        if (merged.length === limit) return null;
        merged.push({ text: part, action: current });
      }
    }
    return merged.every(item => item.action) ? merged.map(item => item.action) : null;
  }
  function sequenceParameters(command) {
    const match = /^\[TIMER_SEQUENCE: ([1-9]\d{0,4}), ([^,\[\]\x00-\x1f]{1,80}), ([1-9]\d{0,4}), ([^,\[\]\x00-\x1f]{1,80})\]$/.exec(command);
    if (!match || Number(match[1]) > 86400 || Number(match[3]) > 86400 || !match[2].trim() || !match[4].trim()) return null;
    return { seconds: Number(match[1]), label: match[2].trim(), nextTimer: { seconds: Number(match[3]), label: match[4].trim() } };
  }

  function isTimerSequence(text) {
    return typeof text === 'string' && text.length <= 1000 && /\bfollowed by\b/i.test(text) &&
      /^(?:start|set) .*\btimer\b.*\bfollowed by\b/i.test(requestBody(text));
  }

  // Keep both durations in one local operation. Only a second countdown
  // can follow the first. No arbitrary command is stored for later.
  function timerSequence(text, options) {
    const parts = requestBody(text).split(/,? followed by /i);
    if (parts.length !== 2 || parts.some(part => clauses(part)?.length !== 1)) return null;
    const first = single(parts[0], options);
    if (!first?.command.startsWith('[SET_TIMER: ')) return null;
    const tail = parts[1];
    let second = /^another\b/i.test(tail) ? anotherTimer(tail, { text: parts[0] }, options) :
      /^(?:set|start) /i.test(tail) ? tail : 'set ' + tail;
    if (!second) return null;
    if (!/\btimer\b/i.test(second)) second += ' timer';
    const last = single(second, options);
    if (!last?.command.startsWith('[SET_TIMER: ')) return null;
    const values = [first, last].map(item => item.command.slice('[SET_TIMER: '.length, -1));
    const command = '[TIMER_SEQUENCE: ' + values.join(', ') + ']';
    return sequenceParameters(command) ? [action(command, 'Starting the first timer…')] : null;
  }

  // Bulk deletion of persistent records requires a standalone instruction.
  // “Show tomorrow's checklist and delete everything” has no clear target.
  function bulkDeletion(input) {
    if (typeof input !== 'string' || input.length > 1000 || /[\[\]\r\n]/.test(input) ||
        !/\b(?:forget|delete|clear|erase|wipe|empty|remove)\s/i.test(input)) return null;
    const identify = body => {
      if (/^(?:forget everything|(?:forget|delete|clear|erase|wipe) (?:everything you (?:remember|know)(?: about me)?|(?:all (?:of )?(?:my |your |the )?|my |your )(?:saved )?memories|your memory))$/i.test(body)) return 'memories';
      if (/^(?:(?:clear|delete|remove|erase) all (?:of )?(?:the |my )?tasks|(?:clear|empty) (?:my |the )(?:checklist|to[ -]do list))$/i.test(body)) return 'tasks';
      if (/^(?:forget|delete|remove|clear|erase|wipe) (?:everything|it all|all(?: of it)?)$/i.test(body)) return 'ambiguous';
      return null;
    };
    const text = requestBody(input).replace(/\s+/g, ' ');
    const direct = identify(text);
    if (direct) return direct;
    const parts = clauses(text);
    return parts?.length > 1 && parts.some(part => identify(requestBody(part))) ? 'separate' : null;
  }

  // Keep ordinary speech prefixes at the start of a request. Never rewrite a
  // title, task or query that contains these words later in the sentence.
  const directLead = /^(?:go ahead and |i (?:need|want) you to |(?:i would|i['’]d) like you to )(?=(?:open|launch|play|resume|start|pause|set|turn|raise|lower|check|show|use|find|search) )/i;
  function directRequest(text, options) {
    if (!/\b(?:go (?:ahead|(?:and )?(?:play|pause|resume))|you to|open up)\b/i.test(text)) return text;
    const body = requestBody(text);
    // Keep the full object for the normal timer and playback checks. Never
    // drop an arbitrary leading word or change the transcript shown for review.
    let goal = body.replace(directLead, '').replace(/^go (?:(?:ahead )?and )?(?=play .|(?:pause|resume)(?: |$))/i, '');
    if (/^open up .+/i.test(goal) && !resolveApp(goal.slice(5), options)) goal = goal.replace(/^open up /i, 'open ');
    return goal === body ? text : goal;
  }

  // Interpret prohibitions and future requests before a provider can
  // mistake an app name, song or volume in them for an immediate action.
  const declined = /^(?:(?:actually|no|wait)[, ]+)?(?:please )?(?:(?:i said )?(?:do not|don'?t|never|not)(?: ever| you dare)?|i (?:do not|don'?t) (?:want|need) you to|i (?:want|need|asked) you not to|i(?: am not|'m not| was not| wasn'?t) asking you to|i (?:did not|didn'?t|never) (?:say|said|ask(?:ed)?(?: you)?)(?: to)?) (.+)$/i;
  const actionVerb = /^(?:open|launch|listen to|put (?:on|(?:my |the )?(?:(?:pc|windows|desktop|computer|system|master) )?(?:volume|music|spotify))|use (?:chrome|google chrome|firefox|mozilla firefox|edge|microsoft edge|spotify) to|play|pause|resume|start|stop|close|quit|exit|turn|set|change|adjust|mute|un ?mute|on mute|raise|lower|increase|decrease|skip|move|snap|arrange|add|delete|forget|clear|cancel|remove|run|send|click|shut|restart|save|search|show|go (?:ahead|back|to|(?:and )?(?:play|pause|resume))|touch|mark|check|reopen|complete|write|type)\b/i;
  const vetoFiller = /^(?:(?:a|an|the|uh|um|that|yeah|\[unk\])[, ]+){1,2}/i;
  function deniedAction(plain) {
    // A speech recognizer can leave a filler in front of a refusal. Only
    // ignore it for this veto. Never remove words to produce an action.
    const denied = declined.exec(plain.replace(vetoFiller, ''));
    return !!denied && (actionVerb.test(denied[1]) || /^(?:share|find|look up|pull up|bring up)\b/i.test(denied[1]));
  }

  function actionRestriction(input) {
    if (typeof input !== 'string' || input.length > 6000 ||
        !/\b(?:on mute|do not|don['’]?t|(?:did|was)n['’]?t|never|not|at|in|after|if|when|once|tomorrow|tonight|later|unless|[a-z]+day)\b/i.test(input)) return null;
    const body = requestBody(directRequest(input)).replace(/[’‘]/g, "'");
    // Quoted names can contain both instructions and times.
    const plain = body.replace(/"[^"]*"|“[^”]*”/g, 'title');
    if (deniedAction(plain)) return /\b(?:but|instead|just)\b/i.test(plain) ? 'mixed' : 'denied';
    if (/^(?:remind|remember|search|look up|find|write|type)\b/i.test(plain)) return null;
    // A future spoken cue never authorizes work now. Match the cue at the
    // start and require an instruction, leaving questions and titles alone.
    const cue = /^(?:only )?(?:if|when|once) (?:i|we) (?:ask(?: you)?|say (?:so|go|start|now|title)|tell you(?: to)?|give (?:you )?the (?:go[- ]ahead|signal))[, ]+(?:then )?(.+)$/i.exec(plain);
    if (cue && actionVerb.test(requestBody(cue[1]))) return 'conditional';
    // Speech can split "unmute" as "on mute". These have opposite
    // readings. Keep the entire request local and ask for a clear direction.
    if (/\bon mute\b/i.test(plain) && (clauses(plain) || [plain]).some(part =>
      /^on mute (?:the |my )?(?:(?:pc|windows|desktop|computer|system|master)(?:'s)? )?(?:speakers|audio|volume|sound)\b/i.test(requestBody(part.replace(vetoFiller, ''))))) {
      return 'unclear-mute';
    }
    if (/\b(?:do not|don'?t|(?:did|was)n'?t|never|not)\b/i.test(plain)) {
      // “His name is Marc, not Mark” contrasts two names. Require the
      // complete statement, without an object, trailing request or instruction.
      if (/^(?:my|his|her|their) (?:(?:first|middle|last) )?name is \p{L}[\p{L}\p{M}'’-]{0,63},[ \t]*not \p{L}[\p{L}\p{M}]{0,63}\.?$/iu.test(input.trim())) return null;
      // Keep "don't go and pause" together when checking a later clause.
      const commands = plain.replace(/\bgo and (?=(?:play|pause|resume)\b)/gi, 'go ');
      if (commands.split(/(?:[,;.]\s*|\s+(?:and(?: then)?|then|but)\s+)/i).some(deniedAction)) return 'mixed';
    }
    if (actionVerb.test(plain) && /\b(?:only if|unless) (?:i|you|we|it|the|my)\b/i.test(plain)) return 'conditional';
    // "If I Ask" can be a song title. Only treat a trailing condition as
    // a veto when it follows a complete, independent device command.
    const eventCue = /\b(?:only )?(?:after|when|once) (?:(?:the|my) timer (?:ends|expires|finishes|goes off|rings|runs out)|(?:i|we) get (?:home|back))\b/i.exec(plain);
    if (eventCue?.index === 0) {
      const next = plain.slice(eventCue[0].length).replace(/^[, ]+(?:then )?/i, '');
      if (actionVerb.test(requestBody(next))) return 'conditional';
    }
    const condition = / (?:only )?(?:if (?:i|we|you|it|asked|requested|needed)|(?:when|once) (?:i|we) (?:ask|say|tell|give))\b/i.exec(plain) || eventCue;
    if (condition) {
      const prefix = plain.slice(0, condition.index).trim().replace(/,$/, '');
      const last = clauses(prefix)?.at(-1);
      if (last && deviceRequest(requestBody(last), / (?:on|in|using) spotify$/i.test(plain))) return 'conditional';
    }
    if (!/\b(?:at|after|tomorrow|tonight|later|[a-z]+day|in \d+ ?[hms]|in [^,;]{1,46}(?:seconds?|minutes?|hours?|days?|secs?|mins?|hrs?))\b/i.test(plain)) return null;
    if (delayedLead(plain)) return 'scheduled';
    const parts = clauses(plain);
    return (parts || [plain]).some(part => delayedAction(requestBody(part))) ? 'scheduled' : null;
  }

  // Check only the words before a timing cue. A bare "play the song"
  // still needs its title, as in "play the song Tomorrow on Spotify".
  function playbackTarget(request, onSpotify) {
    const match = /^(?:play|put on|start|listen to) (.+)$/i.exec(request);
    if (!match) return false;
    const target = match[1].replace(/ (?:on|in|using) spotify$/i, '');
    if (/^(?:(?:my|the) )?(?:song|track|album|artist|playlist)$/i.test(target)) return false;
    return namedMusic.test(target) || likedSongs.test(target) || target === 'title' ||
      /\S by \S/i.test(target) || onSpotify || target !== match[1];
  }

  function deviceRequest(request, onSpotify = false) {
    return resumeMusic.test(request) || trackNavigation.test(request) ||
      /^(?:pause|resume|(?:play|pause|resume) (?:spotify|(?:the |my )?music)(?: at .+)?|(?:open|launch|close|quit|restart) [\w ]+)$/i.test(request) ||
      (/\b(?:volume|sound|audio|speakers|mute|unmute)\b/i.test(request) && !!volumeAction(request)) ||
      playbackTarget(request, onSpotify) || !!nba?.parseBoxScore(request);
  }

  function isDelay(text) {
    return /^\d+ ?[hms]$/i.test(text) || !!duration(text);
  }

  function delayedLead(plain) {
    const day = /^(?:(?:on |next |this )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow|tonight)(?: morning| afternoon| evening| night)?[, ]+/i.exec(plain);
    const rest = day ? plain.slice(day[0].length) : plain;
    if (day && actionVerb.test(requestBody(rest))) return true;
    const time = /^(in|after|at) (.+)$/i.exec(rest);
    if (!time) return false;
    // Look for a complete time followed by an instruction, with or without
    // a comma. "In Chrome" and "at 9 pm what is on my calendar" are not cues.
    for (const split of time[2].slice(0, 56).matchAll(/[, ]+/g)) {
      const next = time[2].slice(split.index + split[0].length);
      if (!actionVerb.test(requestBody(next))) continue;
      const value = time[2].slice(0, split.index);
      if (!/^at$/i.test(time[1]) && isDelay(value)) return true;
      if (!/^in$/i.test(time[1]) && clockTime(value)) return true;
    }
    return false;
  }

  function delayedAction(plain) {
    if (!/^(?:(?:play|listen to|start|put (?:on|spotify|my music)|skip|go back|resume|use (?:chrome|google chrome|edge|microsoft edge|firefox|mozilla firefox) to open|open|launch|close|quit|pause|restart)\s|(?:put|set|change|raise|increase|lower|decrease|drop|turn|mute|un ?mute|adjust)\b.*\b(?:volume|audio|sound|speakers)\b)/i.test(plain)) return false;
    // “Play Spotify at 25 percent” is an immediate volume request.
    const target = plain.replace(/\s+(?:on|in|using) Spotify$/i, '');
    const after = /\bafter ([^,;]{1,55})$/i.exec(target);
    if (after && (isDelay(after[1]) || clockTime(after[1])) && deviceRequest(target.slice(0, after.index).trim(), target !== plain)) return true;
    const at = /\bat ([^,;]{1,55})$/i.exec(target);
    if (at && !/%|\bper\s*cent\b/i.test(at[1]) && clockTime(at[1]) &&
        !(/\b(?:volume|sound|audio) at /i.test(target) && correctionLevel(at[1]) !== null)) return true;
    const later = /\bin ([^,;]{1,55})$/i.exec(target);
    if (later && (isDelay(later[1]) || /^(?:\d+|[a-z-]+) (?:minutes?|hours?|days?)$/i.test(later[1]))) return true;
    const day = / (?:on )?(?:(?:this|next) )?(?:tomorrow|tonight|later|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: morning| afternoon| evening| night)?$/i.exec(target);
    if (!day) return false;
    const request = target.slice(0, day.index);
    // Keep title phrases such as “Last Friday Night” together.
    if (/\b(?:last|before|after|until)$/i.test(request)) return false;
    return deviceRequest(request, target !== plain) || /.+\b(?:volume|audio|sound) .+$/i.test(request);
  }

  function parse(input, options = {}, forReview = false) {
    if (typeof input !== 'string' || !input.trim() || input.length > 1000 || /[\[\]\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/.test(input)) return null;
    const original = input.trim();
    const launch = catalogLaunch(original);
    if (launch) return [launch];
    const text = directRequest(original, options);
    if (actionRestriction(text)) return null;
    const clear = bulkDeletion(text);
    if (clear === 'memories') return [action('[CLEAR_MEMORIES]', 'Clearing your memories…')];
    if (clear === 'tasks') return [action('[CLEAR_ALL_TASKS]', 'Clearing your checklist…')];
    if (clear) return null;
    if (isTimerSequence(text)) return timerSequence(text, options);
    // Keep an explicit site search in one field, including conjunctions.
    // An invalid/ambiguous search cannot fall through into partial commands.
    if (/\b(?:search|look up|find)\b/i.test(text)) {
      const body = requestBody(text);
      const pair = /^(.+?),?\s+(?:and )?then\s+(.+)$/i.exec(body);
      const search = pair && browserActions?.boundedSearch?.(pair[1]);
      if (search) {
        if (clauses(pair[2])?.length !== 1) return null;
        const tail = single(pair[2], options);
        return /^\[(?:SET_TIMER: |TIME_STATUS\]|DATE_STATUS\]|TIMER_STATUS\]|VOLUME_STATUS\])/.test(tail?.command || '') ? [search, tail] : null;
      }
      if (browserActions?.isSearch(body)) return browserActions.parse(body, options?.aliases) || null;
    }
    if (/(?:\band\b|,)/i.test(text)) {
      const sites = browserActions?.parse(requestBody(text), options?.aliases);
      if (sites) return sites;
    }
    let parts = clauses(text);
    if (!parts) return null;
    // Only a few whole commands take precedence over a successful compound
    // parse. Defer the free-text fallback instead of parsing every plan twice.
    const checkWhole = parts.length === 1 || /\bbox[ -]?scores?\b|\b(?:reload|restart) spotify\b/i.test(text);
    const complete = checkWhole ? single(text, options) : null;
    if (complete?.command === '[SPOTIFY_RELOAD]' || complete?.command.startsWith('[OPEN_BOX_SCORE: ')) return [complete];
    // Expand only direct requests that can express multiple operations.
    // The same action limit is applied after every expansion.
    if (parts.length > 1 || ((!complete || complete.command.startsWith('[SPOTIFY_')) && /\b(?:open|launch|play|resume|continue|start|put|move|arrange|snap|tile|listen to)\b/i.test(text))) {
      parts = expandLocalParts(parts, options);
      if (!parts) return null;
    }
    if (parts.length === 1) return complete ? [complete] : null;
    // Only the interactive assistant may offer larger plans for review.
    // Every other caller keeps the existing four-step execution boundary.
    const actions = compound(parts, options, forReview === true ? 12 : 4);
    if (actions) return actions;
    const fallback = checkWhole ? complete : single(text, options);
    return fallback && FREE_TEXT_COMMAND.test(fallback.command) ? [fallback] : null;
  }
  // Push-to-talk only. Require the whole last live hypothesis, a matching
  // final word alignment and a narrow local plan. Never infer a task from a
  // stripped unknown token, a remembered alias or a one-word fragment.
  function pushShortcut(text, partial, words) {
    if (typeof text !== 'string' || text !== partial || !/^[a-z]+(?: [a-z]+){1,19}$/.test(text)) return null;
    const tokens = text.split(' ');
    if (!Array.isArray(words) || tokens.length !== words.length) return null;
    let previous = 0;
    for (const [index, word] of words.entries()) {
      if (!word || word.word !== tokens[index] || !Number.isFinite(word.conf) || word.conf < 0.98 || word.conf > 1 ||
          !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < 0 || word.end <= word.start ||
          word.end > 12 || word.start < previous - 0.01 || (index && word.start - previous > 0.65)) return null;
      previous = word.end;
    }
    if (previous - words[0].start < 0.35 || /\b(?:no|not|never|unless|if|later|instead|or|then|cancel|stop)\b/.test(text)) return null;
    // Navigation can overlap a named playlist. Only the full request
    // path can check the current saved names and the intended player.
    const body = requestBody(text);
    if (directRequest(text) !== text || trackNavigation.test(body) || resumeMusic.test(body) || / for me$/i.test(body)) return null;
    const actions = parse(text);
    if (!actions || actions.length !== 1) return null;
    const command = actions[0].command;
    if (/^\[(?:TIME_STATUS|DATE_STATUS|TIMER_STATUS|VOLUME_STATUS|MEDIA_STATUS|MEDIA_NEXT|MEDIA_PREV|MEDIA_PAUSE|MEDIA_PLAY)\]$/.test(command)) {
      return actions;
    }
    if (command.startsWith('[OPEN_APP: ') && /^(?:open|launch|start) /.test(text)) return actions;
    if (/^\[SET_TIMER: \d+, (?:Timer|focus|tea|break|work|study)\]$/i.test(command) &&
        /^(?:set|start) /.test(text) && /\btimer\b/.test(text)) return actions;
    return null;
  }
  const isDismissal = text => typeof text === 'string' && text.trim().length > 0 && text.length <= 200 && single(text.trim(), {})?.command === '[DISMISS]';
  function scoreAction(team, game) {
    return action('[NBA_SCORE: ' + team + ', ' + game + ']', game === 'next' ? 'Checking the schedule…' : 'Checking the score…');
  }

  // References are resolved by the renderer from a fresh, completed read.
  // These actions cannot be reconstructed from remembered chat text.
  function scoreFollowUp(input, previous) {
    if (!nba || typeof input !== 'string' || input.length > 180 || /[\[\]\r\n]/.test(input)) return null;
    if (!previous && !/\bbox[ -]?scores?\b/i.test(input)) return null;
    const text = requestBody(input).replace(/[’‘]/g, "'").replace(/^(?:and |now )/i, '');
    if (previous?.question) {
      const team = nba.namedTeam(text);
      if (team) return { command: '[OPEN_BOX_SCORE: ' + team + ', ' + previous.browser + ', latest]', message: 'Finding the box score on ESPN…' };
    }
    if (/^(?:go to|open|launch|use|in|pull up|show)\b/i.test(text) && /\bbox[ -]?scores?\b/i.test(text) &&
        new Set(text.toLowerCase().match(/\b(?:chrome|firefox|edge)\b/g)).size > 1) return { conflict: true };
    const box = nba.parseBoxScore(text, true);
    if (box && !box.team) {
      if (previous?.team && previous.game === 'next') return { upcoming: true };
      if (!previous?.receipt) return { question: true, browser: box.browser };
      return { command: '[OPEN_BOX_SCORE: ' + previous.team + ', ' + box.browser + ', ' + previous.game + ']',
        message: 'Opening that box score…', receipt: previous.receipt };
    }
    if (!previous?.team) return null;
    if (/^(?:when (?:do|will) they play (?:next|again)|who do they play next|when(?:'s| is) their next game)$/i.test(text)) return scoreAction(previous.team, 'next');
    if (/^(?:did they win their last game|what was their last score)$/i.test(text)) return scoreAction(previous.team, 'final');
    if (/^(?:what(?:'s| is) the score(?: now)?|did they win|refresh the score|how are they doing(?: now)?)$/i.test(text)) return scoreAction(previous.team, 'latest');
    return null;
  }
  // Only explicit re-open requests use the last browser handoff. No URL,
  // arbitrary app name or query can be supplied through the follow-up.
  function browserFollowUp(input, previous) {
    if (!browserActions || typeof input !== 'string' || input.length > 120 || /[\[\]\r\n]/.test(input)) return null;
    if (!/\b(?:chrome|edge|firefox|browser)\b/i.test(input)) return null;
    const browser = browserActions.followUp(requestBody(input));
    if (!browser) return null;
    const site = browserActions.reopen(previous?.command, browser);
    if (site) return site;
    const box = nba?.boxScoreParameters(previous?.command);
    if (box && (previous.receipt || previous.missing)) {
      return { command: '[OPEN_BOX_SCORE: ' + box.team + ', ' + browser + ', ' + box.game + ']',
        message: 'Opening the box score in ' + browserActions.browserName(browser) + '…', receipt: previous.receipt };
    }
    return { answer: 'Which page should I open in ' + browserActions.browserName(browser) + '? Please name the site or search.' };
  }

  return { parse, canEndAppLaunch, suggestDictationCorrection, suggestCommandCorrections, actionRestriction, bulkDeletion, pushShortcut, taskDates, browserActions, layoutFollowUp, pairLayoutFollowUp, windowPairNames, namedLayout, sequenceParameters, isTimerSequence, timerChangeParameters, correctionLevel, correctedDuration, duration, clockTime, isDismissal, clauses, browserFollowUp, scoreFollowUp, scoreParameters: nba?.scoreParameters, boxScoreParameters: nba?.boxScoreParameters, isLikedSongs: text => likedSongs.test(String(text).trim()) };
});
