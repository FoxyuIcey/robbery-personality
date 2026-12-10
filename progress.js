const theatreProgress = (() => {
  const lists = ['collection', 'loot19', 'ends19', 'read19', 'parallelRead'];
  const preferences = ['cast', 'seen'];
  const prefix = 'theatre:progress:';
  const memory = new Map();
  const storage = {
    getItem(key) {
      if (memory.has(key)) return memory.get(key);
      try { return localStorage.getItem(key); } catch { return null; }
    },
    setItem(key, value) {
      try {
        localStorage.setItem(key, value);
        memory.delete(key);
      } catch {
        memory.set(key, value);
      }
    }
  };

  function parse(value) {
    try { return JSON.parse(value); } catch { return null; }
  }

  function runs(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(run => run && typeof run.key === 'string'
      && Array.isArray(run.path) && run.path.every(step => typeof step === 'string')).map(run => ({
        key: run.key,
        path: run.path,
        flags: Object.fromEntries(Object.entries(run.flags || {}).sort(([a], [b]) => a.localeCompare(b)))
      }));
  }

  // The left side wins for legacy preferences without timestamps and for duplicate paths.
  function merge(left = {}, right = {}) {
    const merged = {};
    for (const key of lists) {
      const values = [left[key], right[key]].flatMap(list => Array.isArray(list) ? list : []);
      const type = key === 'loot19' || key === 'ends19' ? 'number' : 'string';
      merged[key] = [...new Set(values.filter(value => typeof value === type))].sort();
    }
    merged.rewriteV2 = [...new Map([...runs(right.rewriteV2), ...runs(left.rewriteV2)]
      .map(run => [run.key, run])).values()].sort((a, b) => a.key.localeCompare(b.key));
    merged.pass19 = left.pass19 === true || left.pass19 === 'true'
      || right.pass19 === true || right.pass19 === 'true';
    merged.preferenceTimes = {};
    for (const key of preferences) {
      const candidates = [left, right].filter(progress => key === 'cast'
        ? ['white', 'black'].includes(progress[key])
        : [true, false, 'true', 'false'].includes(progress[key]));
      const time = progress => Number(progress.preferenceTimes?.[key]) || 0;
      const winner = candidates.reduce((best, next) => time(next) > time(best) ? next : best, candidates[0]);
      if (winner) {
        merged[key] = key === 'seen' ? String(winner[key]) === 'true' : winner[key];
        merged.preferenceTimes[key] = time(winner);
      }
    }
    return merged;
  }

  function read(owner) {
    const saved = parse(storage.getItem(prefix + owner));
    if (saved && typeof saved === 'object') return merge(saved);
    if (owner !== 'guest') return merge();
    const legacy = {};
    for (const key of [...lists, 'rewriteV2']) legacy[key] = parse(storage.getItem(key));
    for (const key of ['pass19', ...preferences]) legacy[key] = storage.getItem(key);
    return merge(legacy);
  }

  let owner = 'guest';
  let active = read(owner);

  function persist() {
    const value = JSON.stringify(active);
    if (storage.getItem(prefix + owner) !== value) storage.setItem(prefix + owner, value);
  }

  function set(key, value) {
    const latest = merge(read(owner), active);
    const delta = {};
    if (preferences.includes(key)) {
      if (String(latest[key]) !== String(value)) {
        delta[key] = value;
        delta.preferenceTimes = { [key]: Math.max(Date.now(), (latest.preferenceTimes[key] || 0) + 1) };
      }
    } else {
      delta[key] = key === 'pass19' ? value : parse(value);
    }
    active = merge(latest, delta);
    persist();
    if (owner !== 'guest') window.dispatchEvent(new Event('theatre-progress-dirty'));
  }

  function apply(progress = {}) {
    active = merge(progress, merge(read(owner), active));
    persist();
    return active;
  }

  const store = {};
  for (const key of [...lists, 'rewriteV2', 'pass19', ...preferences]) {
    Object.defineProperty(store, key, {
      get: () => key === 'cast' ? active[key] : JSON.stringify(active[key]),
      set: value => set(key, value)
    });
  }
  return {
    store,
    merge,
    prefix,
    browserSaved: () => !memory.has(prefix + owner),
    snapshot: () => merge(read(owner), active),
    apply,
    select(nextOwner, inheritGuest) {
      const guest = inheritGuest ? merge(read('guest'), owner === 'guest' ? active : {}) : {};
      owner = nextOwner;
      active = read(owner);
      return apply(guest);
    }
  };
})();
