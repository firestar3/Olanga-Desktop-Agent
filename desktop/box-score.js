'use strict';

const { randomUUID } = require('node:crypto');
const { NBA_TEAMS, TEAM_ALIASES } = require('../shared/nba');
const { createBrowserNavigation, failure } = require('./browser-navigation');

function scoreMessage(event, team) {
  const id = side => {
    const raw = side?.abbr?.toLowerCase();
    return TEAM_ALIASES[raw] || raw;
  };
  const [us, them] = id(event.home) === team.id ? [event.home, event.away] : [event.away, event.home];
  const opponent = NBA_TEAMS.find(other => other.id === id(them));
  const date = new Date(event.startAt);
  if (id(us) !== team.id || !opponent || opponent.id === team.id || !Number.isFinite(date.getTime())) return null;
  const ours = team.name.split(' ').at(-1), theirs = opponent.name.split(' ').at(-1);
  if (event.state === 'pre') {
    const when = date.toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    return 'The ' + ours + ' play the ' + theirs + ' on ' + when + '.';
  }
  if (![us.score, them.score].every(value => Number.isInteger(value) && value >= 0 && value <= 400)) return null;
  const result = us.score + ' to ' + them.score;
  if (event.state === 'final') {
    const when = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    if (us.score === them.score) return null;
    return 'The ' + ours + (us.score > them.score ? ' beat the ' : ' lost to the ') + theirs + ' ' + result + ' on ' + when + '.';
  }
  if (event.state !== 'live') return null;
  const score = us.score === them.score ? 'The ' + ours + ' and ' + theirs + ' are tied at ' + us.score :
    'The ' + ours + (us.score > them.score ? ' lead the ' : ' trail the ') + theirs + ' ' + result;
  if (/^(?:halftime|half time)$/i.test(event.detail)) return score + ' at halftime.';
  const quarter = ['', 'the first quarter', 'the second quarter', 'the third quarter', 'the fourth quarter'][event.period];
  const period = quarter || (event.period > 4 ? 'overtime' : '');
  const clock = /^(?:[0-9]|1[0-2]):[0-5]\d$/.test(event.clock) && !/^0:00$/.test(event.clock);
  return score + (period ? (clock ? ' with ' + event.clock + ' left' : '') + ' in ' + period : '') + '.';
}

function createBoxScoreController(options) {
  const browser = options.browserNavigation || createBrowserNavigation(options);
  const now = options.now || Date.now;
  let lookup, lastGame;
  let revision = 0;

  // A subsequent "open the box score" must point to the game just read.
  // Only the native side sees the event ID. Never take a URL from a feed.
  async function read(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).some(key => !['team', 'game'].includes(key))) return failure('Invalid score request.');
    const team = NBA_TEAMS.find(item => item.id === payload.team);
    const game = payload.game;
    if (!team || !['latest', 'live', 'final', 'next'].includes(game)) return failure('Choose an NBA team.');
    revision++;
    lookup?.abort();
    lastGame = null;
    const controller = lookup = new AbortController();
    try {
      const event = await options.sports.findScore(team.id, game, controller.signal);
      if (controller.signal.aborted) return failure('Score request cancelled.');
      if (!event) {
        const what = { live: 'live game', final: 'completed game', next: 'scheduled game', latest: 'score' }[game];
        return failure('ESPN has no ' + what + ' available for the ' + team.name + '.');
      }
      const matches = game === 'latest' ? ['live', 'final'].includes(event.state) :
        event.state === (game === 'next' ? 'pre' : game);
      if (!matches) return failure('I couldn’t verify the requested game on ESPN.');
      const message = scoreMessage(event, team);
      if (!message) return failure('I couldn’t verify the score from ESPN.');
      const result = { ok: true, verified: true, message };
      if (event.state !== 'pre' && typeof event.id === 'string' && /^[1-9]\d{0,23}$/.test(event.id)) {
        lastGame = { team: team.id, game, id: event.id, receipt: randomUUID(), at: now() };
        result.receipt = lastGame.receipt;
      }
      return result;
    } catch {
      return failure(controller.signal.aborted ? 'Score request cancelled.' : 'I couldn’t check ESPN. Please try again.');
    } finally {
      if (lookup === controller) lookup = null;
    }
  }

  async function open(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).some(key => !['team', 'browser', 'game', 'receipt'].includes(key))) return failure('Invalid box score request.');
    const team = NBA_TEAMS.find(item => item.id === payload.team);
    const game = payload.game;
    if (!team || !['latest', 'live', 'final'].includes(game)) return failure('Choose an NBA team and a supported browser.');
    const version = ++revision;
    lookup?.abort();
    let selected;
    const result = await browser.navigate(payload.browser, async signal => {
      let id;
      if (Object.hasOwn(payload, 'receipt')) {
        const age = now() - lastGame?.at;
        if (!lastGame || lastGame.receipt !== payload.receipt || lastGame.team !== team.id || lastGame.game !== game || age < 0 || age > 60000) {
          return failure('That score is out of date. Ask for the team’s box score again.');
        }
        id = lastGame.id;
      } else id = await options.sports.findBoxScore(team.id, game, signal);
      if (typeof id !== 'string' || !/^[1-9]\d{0,23}$/.test(id)) {
        return failure('ESPN has no ' + (game === 'live' ? 'live ' : game === 'final' ? 'completed ' : '') + 'box score available for the ' + team.name + '.');
      }
      // Preserve the exact matchup if the user changes browser. Reusing a
      // receipt never extends its lifetime, even after a successful handoff.
      selected = Object.hasOwn(payload, 'receipt') ? lastGame : { team: team.id, game, id, receipt: randomUUID(), at: now() };
      // Never open a link supplied by the feed.
      return { target: 'https://www.espn.com/nba/boxscore/_/gameId/' + id };
    }, 'the ' + team.name + ' box score', 'I couldn’t get the ' + team.name + ' box score from ESPN. Please try again.');
    if (version === revision && selected && result.ok && result.dispatched === true) {
      lastGame = selected;
      return { ...result, receipt: selected.receipt };
    }
    return result;
  }
  function cancel() { revision++; lookup?.abort(); browser.cancel(); }
  return { read, open, cancel };
}

module.exports = { createBoxScoreController };
