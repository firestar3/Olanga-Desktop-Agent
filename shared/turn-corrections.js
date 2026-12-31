(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./fast-intents'));
  else root.OlangaTurnCorrections = factory(root.OlangaIntents);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (intents) {
  const TTL_MS = 60000;
  const operation = command => /^\[([A-Z_]+)/.exec(command)?.[1] || '';
  function createPlan(commands) { return commands.map(command => ({ command, operation: operation(command), state: 'pending' })); }
  function correctedLevel(text) {
    const match = /^(?:actually|no|instead)[, ]+(?:(?:set|make|change)(?: it| that| the volume)?(?: to)?\s+)?(\d{1,3}|[a-z]+(?:[ -][a-z]+)??)(?:\s*(?:%|per\s*cent))?$/i.exec(text);
    if (!match) return null;
    return intents?.correctionLevel?.(match[1]) ?? (/^\d{1,3}$/.test(match[1]) ? Number(match[1]) : null);
  }

  // Require an explicit change of mind. A standalone number or an old
  // assistant reply never authorizes a volume or timer change.
  function resolve(text, { steps = [], at = 0, now = Date.now() } = {}) {
    const clean = String(text || '').trim().replace(/[.!?]+$/, '').trim();
    const current = Number.isFinite(at) && now >= at && now - at <= TTL_MS;
    const level = correctedLevel(clean);
    if (level !== null) {
      const candidates = steps.filter(step => step.operation === 'VOLUME_SET');
      if (level > 100) return { kind: 'clarify', message: 'Choose a volume between 0 and 100 percent.' };
      if (!current || candidates.length !== 1 || !['pending', 'working', 'completed'].includes(candidates[0].state)) return { kind: 'clarify', message: 'Which setting should I change? For example, say “set volume to 30 percent.”' };
      return { kind: 'volume', index: steps.indexOf(candidates[0]), command: '[VOLUME_SET: ' + level + ']', message: 'Setting volume to ' + level + ' percent.' };
    }
    const seconds = intents?.correctedDuration?.(clean);
    if (current && seconds) {
      const timers = steps.filter(step => step.operation === 'SET_TIMER');
      if (timers.length === 1 && timers[0].state === 'pending') {
        const match = /^\[SET_TIMER: \d+, ([^\[\]\r\n]+)\]$/.exec(timers[0].command);
        if (match) return { kind: 'timer', index: steps.indexOf(timers[0]), command: '[SET_TIMER: ' + seconds + ', ' + match[1] + ']', message: 'I updated the pending timer.' };
      }
    }
    const timer = /^(?:(?:please |(?:can|could) you (?:please )?)|keep .{1,80} open[, ]+but\s+)?(?:cancel|skip) (?:(?:the|that) )?(?:pending |queued )?timer(?: step)?(?: please)?$/i.test(clean);
    if (timer && current && steps.some(step => step.operation === 'SET_TIMER')) {
      const candidates = steps.filter(step => step.operation === 'SET_TIMER' && step.state === 'pending');
      if (candidates.length === 1) return { kind: 'cancel-pending', index: steps.indexOf(candidates[0]), message: 'The pending timer step was cancelled. Other steps are unchanged.' };
      return { kind: 'clarify', message: 'There is no single pending timer step. If a timer has already started, say “cancel timer” followed by its name.' };
    }
    return null;
  }
  function inline(text) {
    if (typeof text !== 'string' || text.length > 1000 || !/\bactually\b/i.test(text)) return text;
    const match = /^(.*\bvolume\s+(?:to\s+)?)(\d{1,3}|[a-z]+(?:[ -][a-z]+)??)(?:\s*(?:%|per\s*cent))?\s*[,;]?\s+(actually[, ]+.+?)[.!?]*$/i.exec(text.trim());
    if (!match || intents?.correctionLevel?.(match[2]) == null) return text;
    const level = correctedLevel(match[3]);
    return level === null || level > 100 ? text : match[1] + level + '%';
  }
  return { TTL_MS, createPlan, resolve, inline };
});
