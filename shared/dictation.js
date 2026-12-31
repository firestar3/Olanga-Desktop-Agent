// Optional edits to a reviewed transcript. No interpretation or dispatch.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OlangaDictation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const markers = new Map([
    ['comma', ','], ['period', '.'], ['full stop', '.'], ['question mark', '?'],
    ['exclamation point', '!'], ['exclamation mark', '!'], ['new line', '\n'], ['new paragraph', '\n\n']
  ]);
  const boundary = /\b(new paragraph|new line|question mark|exclamation (?:mark|point)|full stop|comma|period)\b/;
  const spokenEnd = /\b(?:period|full stop|question mark|exclamation (?:mark|point))$/;
  const numberToken = /^(?:\d+|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)$/i;
  const question = /^(?:who|what|where|when|why|how|(?:can|could|would|will|should|do|did|have) (?:i|you|we)|is (?:it|there|this|that)|are (?:you|we|there)|does (?:it|this|that))\b/i;
  const greeting = /^(hello|hi|thanks|thank you|good (?:morning|afternoon|evening)) +/i;
  const sentence = /^(?:hello|hi|thanks|thank you|i|we|my|our|the|this|that|please|it|you|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
  // The local model can omit the apostrophe or put the last "t" in a
  // separate token. Match known contractions, not words like "went".
  const negated = /\b(?:no|not|never|cannot)\b|n't\b|\b(?:ai|are|ca|could|did|does|do|had|has|have|is|might|must|need|should|was|were|wo|would) *n[ ']*t\b/i;
  const unfinished = /\b(?:if|unless|whether|until|when|while|because|although|provided|as long as|so that)$/i;
  // Preserve deliberately mixed-case words such as iPhone and eBay
  // when the user corrects the first word before applying a preview.
  const capitalize = text => /^[a-z][a-z0-9]*[A-Z]/.test(text) ? text : text[0].toUpperCase() + text.slice(1);

  // An explicit “one comma two comma and three” is a list. A lone
  // separator in a price or an ID remains ambiguous.
  function spokenList(parts, at) {
    let i = at + 1;
    while (parts[i + 1] === 'comma') {
      const item = parts[i].trim();
      if (numberToken.test(item) && !/\d/.test(item)) i += 2;
      else break;
    }
    if (i === at + 1) return false;
    const end = /^(?:and|or) +([a-z]+)\b/i.exec(parts[i].trimStart());
    return !!end && numberToken.test(end[1]);
  }

  // “I am free period” and “I have a free period” need different
  // treatment. Require a noun phrase, a time unit or a numbered class.
  function literalPeriod(words) {
    if (!/\bperiod\b/i.test(words)) return false;
    // A number alone is ambiguous (“wait one minute period”).
    const duration = /\b(?:a|the|this|that|my|your|her|his|our|their|each|next|last|current) ([a-z0-9]+)[ -](?:minute|hour|day|week|month|year) period\b/gi;
    for (const [, count] of words.matchAll(duration)) if (numberToken.test(count)) return true;
    return /\b(?:fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|1st|2nd|3rd|(?:[4-9]|1[0-2])th) period\b/i.test(words) ||
      /\b(?:a|the|this|that|my|your|her|his|our|their|each|next|last|current) (?:free|pay|billing|waiting|notice|study|lunch) period\b/i.test(words) ||
      /\b(?:in|during|before|after|for) period (?:[1-9]|1[0-2]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i.test(words);
  }

  function formatPhrase(text) {
    if (typeof text !== 'string' || text.length > 1000 || !/^[a-z0-9][a-z0-9' -]+$/i.test(text)) return null;
    // Only punctuate plain dictation. Don't reinterpret a punctuation
    // lesson, a literal token or a period of time as a formatting instruction.
    // A deletion can leave two spaces. Ignore them for these checks
    // without changing the user's text or the positions of word checks.
    const words = text.replace(/ {2,}/g, ' ');
    if (/\b(?:literal|literally|punctuation|spell|word|symbol|character|called|named|means?)\b/i.test(words) ||
        /\b(?:an?|the|this|that|my|your|her|his|our|their|next|last|first|second|third|class|trial|grace|time|school) (?:period|full stop|comma|question mark|exclamation (?:mark|point)|new (?:line|paragraph))\b/i.test(words) ||
        /\b(?:period of|new line (?:of|cinema)|comma[ -]separated|(?:warranty|cooling[ -]off) period)\b/i.test(words) ||
        literalPeriod(words) ||
        /\breplace (?:comma|period) with (?:comma|period)\b/i.test(words)) return null;
    const parts = text.trim().split(boundary);
    let ending = '';
    const inferEnding = parts.length === 1;
    // A single spoken ending still allows a comma after the greeting.
    // Leave names, lists and explicit punctuation in place.
    if (inferEnding || (parts.length === 3 && !parts[2] && spokenEnd.test(parts[1]))) {
      if (inferEnding && parts[0].split(/ +/).length < 4) return null;
      const lead = greeting.exec(parts[0]);
      const rest = lead && parts[0].slice(lead[0].length);
      const separate = rest && (question.test(rest) || /^(?:i|we|please)\b/i.test(rest));
      if (inferEnding) {
        const ask = question.test(separate ? rest : parts[0]);
        if (!separate && !ask && !sentence.test(parts[0])) return null;
        ending = ask ? '?' : '.';
      }
      if (separate) parts[0] = lead[1] + ', ' + rest;
    }
    let output = '', start = true;
    for (let i = 0; i < parts.length; i++) {
      if (i % 2) {
        // A hyphen or apostrophe joins the marker to a literal word.
        if (/[-']$/.test(parts[i - 1]) || /^[-']/.test(parts[i + 1])) return null;
        const mark = markers.get(parts[i]);
        // The local model generally spells numbers out, but a correction
        // may contain digits. Leave an ambiguous amount or ID untouched.
        if (mark === '.' || mark === ',') {
          const left = parts[i - 1].trimEnd().split(/[ -]/).at(-1);
          const right = parts[i + 1].trimStart().split(/[ -]/, 1)[0];
          if (numberToken.test(left) && numberToken.test(right) &&
              (mark !== ',' || /\d/.test(left) || !spokenList(parts, i))) return null;
        }
        const line = mark.startsWith('\n');
        if (!output || (!parts[i - 1].trim() && !line) || ((line || mark === ',') && !parts[i + 1].trim())) return null;
        output += mark;
        start = mark !== ',';
        continue;
      }
      const phrase = parts[i].trim().replace(/\b(?:i|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g, capitalize);
      if (!phrase) continue;
      if (output && !output.endsWith('\n')) output += ' ';
      output += start ? capitalize(phrase) : phrase;
    }
    output += ending;
    return output && output !== text && output.length <= 1000 ? output : null;
  }

  // Use only complete decoder segments. A pause between fragments such
  // as “do not” and “open it” is insufficient evidence for punctuation.
  function format(text, review) {
    const breaks = review?.breaks;
    if (Array.isArray(breaks) && breaks.length && breaks.length <= 20 &&
        typeof text === 'string' && text.length <= 1000) {
      // Explicit line breaks take priority over the decoder's pauses.
      // Don't split around a literal punctuation word or a list either.
      const spoken = boundary.test(text);
      const whole = formatPhrase(text);
      if (spoken && (!whole || /\bnew (?:line|paragraph)\b/.test(text))) return whole;
      const tokens = text.trim().split(/\s+/);
      const parts = [];
      let start = 0;
      for (const end of [...breaks, tokens.length]) {
        if (!Number.isInteger(end) || end <= start || end > tokens.length) return null;
        const phrase = tokens.slice(start, end).join(' ');
        // A pause in “I do not think / we should send it” must not turn
        // the second half into an affirmative sentence.
        if (end < tokens.length && !spokenEnd.test(phrase) && (negated.test(phrase) || unfinished.test(phrase))) return whole;
        const piece = formatPhrase(phrase);
        if (!piece || (spoken && (!/[.!?]$/.test(piece) || (!sentence.test(phrase) && !question.test(phrase))))) return whole;
        parts.push(piece);
        start = end;
      }
      const output = parts.join(' ');
      if (output.length <= 1000) return output;
    }
    return formatPhrase(text);
  }

  // The local model sometimes hears a spoken comma as another word.
  // Offer a separate, reversible preview only with aligned uncertainty,
  // an explicit ending mark and a greeting or repeated list separators.
  function previewCommas(text, review) {
    if (typeof text !== 'string' || text.length > 1000 || !spokenEnd.test(text)) return null;
    const uncertain = new Set(uncertainRanges(text, review).map(range => range.index));
    if (!uncertain.size) return null;
    const words = text.split(/\s+/);
    // These words have literal uses. Only suggest an edit
    // when the greeting has a single uncertain word before "I" or "we".
    if (uncertain.size === 1 && uncertain.has(1) &&
        /^(?:hello|hi|thanks) (?:comment|common|calm) (?:i|we)\b/.test(text)) {
      words[1] = 'comma';
      return formatPhrase(words.join(' '));
    }
    // The final consonant in “comic” can be the start of “can” or
    // “could” after a spoken comma. Require one unreliable word and a
    // complete spoken question. Leave conflicting readings alone.
    const [at] = uncertain;
    if (uncertain.size === 1 && words[at] === 'comic' && !review.breaks?.length && text.endsWith(' question mark')) {
      const prefix = words.slice(0, at).join(' ') + ' ';
      const request = words.slice(at + 1, -2).join(' ');
      const earlier = review.alternative;
      if (greeting.exec(prefix)?.[0] === prefix &&
          (!earlier || (earlier.index === at && ['comma', 'karma', 'calmer'].includes(earlier.word))) &&
          /^(?:can|could) (?:i|we|you) \S/.test(request) && !boundary.test(request)) {
        words[at] = 'comma';
        return formatPhrase(words.join(' '));
      }
    }
    const changes = [];
    const marked = [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const split = word === 'com' && words[i + 1] === 'a' && uncertain.has(i + 1);
      if (uncertain.has(i) && (word === 'karma' || word === 'calmer' || split)) {
        changes.push(marked.length);
        marked.push('comma');
        if (split) i++;
      } else marked.push(word);
    }
    if (!changes.length) return null;
    const proposal = marked.join(' ');
    const afterGreeting = changes[0] === marked.indexOf('comma') &&
      /^(?:hello|hi|thanks|thank you|good (?:morning|afternoon|evening)) comma (?:i|we|you|can|could|please|thank|how|are|would|it)\b/.test(proposal);
    const list = changes.length > 1 && changes[0] > 0 && /^(?:and|or)$/.test(marked[changes.at(-1) + 1]) &&
      changes.every((place, i) => !i || (place - changes[i - 1] >= 2 && place - changes[i - 1] <= 6));
    if (!(afterGreeting && changes.length === 1) && !list) return null;
    return formatPhrase(proposal);
  }

  function uncertainRanges(text, review) {
    if (typeof text !== 'string' || text.length > 1000 || !Array.isArray(review?.uncertain)) return [];
    const words = Array.from(text.matchAll(/\S+/g));
    const ranges = [];
    for (const i of review.uncertain) {
      if (!Number.isInteger(i) || !words[i] || i <= (ranges.at(-1)?.index ?? -1)) return [];
      const { index: start, 0: word } = words[i];
      ranges.push({ index: i, start, end: start + word.length, word });
    }
    return ranges;
  }

  // Anchor an edit to the selection reported before the input changed.
  // A text search cannot tell which occurrence of a repeated word changed.
  // Keep original token IDs so the next check stays in reading order.
  function remapWordChecks(before, after, ranges, selection) {
    if (!selection || typeof before !== 'string' || typeof after !== 'string' ||
        before.length > 1000 || after.length > 1000 || !Array.isArray(ranges)) return null;
    let { start, end, type } = selection;
    if (!Number.isInteger(start) || !Number.isInteger(end) ||
        start < 0 || start > end || end > before.length) return null;
    const shift = after.length - before.length;
    if (start === end && shift < 0) {
      if (/Backward$/.test(type)) start += shift;
      else if (/Forward$/.test(type)) end -= shift;
      else return null;
    }
    if (start < 0 || end > before.length || end + shift < start ||
        !after.startsWith(before.slice(0, start)) || !after.endsWith(before.slice(end))) return null;
    const kept = [];
    for (const range of ranges) {
      const delta = range.end <= start ? 0 : range.start >= end ? shift : null;
      if (delta === null) continue;
      const from = range.start + delta, to = range.end + delta;
      if (after.slice(from, to) !== range.word || (from && !/\s/.test(after[from - 1])) ||
          (to < after.length && !/\s/.test(after[to]))) continue;
      kept.push({ ...range, start: from, end: to });
    }
    return kept;
  }

  return { format, previewCommas, uncertainRanges, remapWordChecks };
});
