function folded(value) {
  const characters = [];
  const origins = [];
  Array.from(String(value ?? '')).forEach((character, index) => {
    for (const lower of character.toLowerCase()) {
      characters.push(lower);
      origins.push(index);
    }
  });
  return { characters, origins };
}

function compareRank(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

// Rank: exact, prefix, substring, subsequence; then shortest span and earliest start.
// Positions refer to original Unicode code points, including case-fold expansions.
export function matchSkillText(value, query) {
  const { characters: source, origins } = folded(value);
  const { characters: target } = folded(String(query ?? '').trim());
  if (!target.length) return { rank: [0, 0, 0], indexes: [] };
  const prefixes = Array(target.length).fill(null);
  let best = null;
  for (let position = 0; position < source.length; position += 1) {
    for (let part = target.length - 1; part >= 0; part -= 1) {
      if (source[position] !== target[part]) continue;
      const previous = part === 0 ? [] : prefixes[part - 1];
      if (!previous) continue;
      const indexes = [...previous, position];
      // The latest starting prefix gives the tightest window for any future end.
      prefixes[part] = indexes;
      if (part !== target.length - 1) continue;
      const start = indexes[0];
      const span = position - start + 1;
      const contiguous = span === target.length;
      const tier = contiguous ? (start === 0 ? (span === source.length ? 0 : 1) : 2) : 3;
      const rank = [tier, span, start];
      if (!best || compareRank(rank, best.rank) < 0) {
        best = { rank, indexes: [...new Set(indexes.map((index) => origins[index]))] };
      }
    }
  }
  return best;
}

export function rankSkills(items, query, limit = Infinity) {
  const available = items.filter((item) => item.enabled !== false);
  if (!String(query ?? '').trim()) return available.slice(0, limit);
  return available.map((item, index) => {
    const name = matchSkillText(item.name, query);
    const secondary = [item.description, item.label]
      .map((value) => matchSkillText(value, query))
      .filter(Boolean)
      .sort((left, right) => compareRank(left.rank, right.rank))[0];
    const rank = name ? [0, ...name.rank] : secondary ? [1, ...secondary.rank] : null;
    return { item, index, rank };
  }).filter((entry) => entry.rank)
    .sort((left, right) => compareRank(left.rank, right.rank) || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}
