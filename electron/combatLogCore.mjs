// MythicLogs combat log engine.
// One parser shared by the website uploader (src/engine/logParser.ts) and the
// desktop app (electron/main.cjs), so both always produce identical reports.
//
// Accounting rules follow Warcraft Logs so the numbers line up with it:
//  - Damage done: players + their pets, enemy targets only, overkill excluded,
//    damage absorbed by enemy shields included.
//  - *_SUPPORT events (Augmentation Evoker) move the amount from the buffed
//    player to the supporting player.
//  - Healing: effective healing (amount - overheal) plus healing eaten by
//    heal-absorbs, plus absorb shields credited to the shield's caster.
//  - Damage taken: damage that landed plus damage absorbed by shields.
//  - Health redistribution (Spirit Link) is negative healing, not damage taken.

const SPEC_MAP = {
  250: ['Death Knight', 'Blood', 'tank'], 251: ['Death Knight', 'Frost (Rider)', 'dps'], 252: ['Death Knight', 'Unholy', 'dps'],
  577: ['Demon Hunter', 'Havoc (Aldrachi)', 'dps'], 581: ['Demon Hunter', 'Vengeance', 'tank'], 1480: ['Demon Hunter', 'Devourer', 'dps'],
  102: ['Druid', 'Balance', 'dps'], 103: ['Druid', 'Feral', 'dps'], 104: ['Druid', 'Guardian', 'tank'], 105: ['Druid', 'Restoration (Druid)', 'healer'],
  1467: ['Evoker', 'Devastation', 'dps'], 1468: ['Evoker', 'Preservation (Chronowarden)', 'healer'], 1473: ['Evoker', 'Augmentation', 'dps'],
  253: ['Hunter', 'Beast Mastery', 'dps'], 254: ['Hunter', 'Marksmanship', 'dps'], 255: ['Hunter', 'Survival', 'dps'],
  62: ['Mage', 'Arcane', 'dps'], 63: ['Mage', 'Fire (Sunfury)', 'dps'], 64: ['Mage', 'Frost (Mage)', 'dps'],
  268: ['Monk', 'Brewmaster', 'tank'], 269: ['Monk', 'Windwalker', 'dps'], 270: ['Monk', 'Mistweaver', 'healer'],
  65: ['Paladin', 'Holy (Herald of the Sun)', 'healer'], 66: ['Paladin', 'Protection (Lightsmith)', 'tank'], 70: ['Paladin', 'Retribution', 'dps'],
  256: ['Priest', 'Discipline', 'healer'], 257: ['Priest', 'Holy', 'healer'], 258: ['Priest', 'Shadow (Voidweaver)', 'dps'],
  259: ['Rogue', 'Assassination', 'dps'], 260: ['Rogue', 'Outlaw', 'dps'], 261: ['Rogue', 'Subtlety', 'dps'],
  262: ['Shaman', 'Elemental', 'dps'], 263: ['Shaman', 'Enhancement', 'dps'], 264: ['Shaman', 'Restoration (Shaman)', 'healer'],
  265: ['Warlock', 'Affliction', 'dps'], 266: ['Warlock', 'Demonology', 'dps'], 267: ['Warlock', 'Destruction', 'dps'],
  71: ['Warrior', 'Arms', 'dps'], 72: ['Warrior', 'Fury', 'dps'], 73: ['Warrior', 'Protection (Mountain Thane)', 'tank'],
};

// Shields that Warcraft Logs treats as plain damage reduction (neither healing nor damage taken).
const MITIGATION_ONLY_ABSORBS = new Set([1309497 /* Refractive Images */, 115069 /* Stagger */]);
// Friendly health redistribution: the damage half is negative healing for the owner.
const REDISTRIBUTION_DAMAGE = new Set([98021 /* Spirit Link */]);
const BLOODLUST_IDS = new Set([2825, 32182, 80353, 90355, 264667, 390386, 466904, 444257]);

// Known Midnight Omnium Folio rune spell IDs so passive COMBATANT_INFO starting auras
// resolve their names even if they never re-apply mid-pull.
const KNOWN_FOLIO_SPELLS = {
  1286721: 'Rune of Void-Touched Orbs',
  1263002: 'Rune of Unleashed Fire',
  1286970: 'Rune of Unleashed Fire',
  1287908: 'Rune of Self-Mending',
  1287955: 'Rune of Void-Tainted Shell',
  1287663: 'Rune of Lingering',
  1287665: 'Rune of Lingering',
  1287771: 'Rune of Masterful Cunning',
  1287772: 'Rune of Critical Power',
  1287774: 'Rune of Burning Haste',
  1325140: 'Rune of Critical Mass',
};

// Active mitigation per tank spec: [aura ids]
const ACTIVE_MITIGATION = {
  'Death Knight': { ids: [195181], name: 'Bone Shield' },
  'Demon Hunter': { ids: [203819], name: 'Demon Spikes' },
  Druid: { ids: [192081], name: 'Ironfur' },
  Monk: { ids: [215479], name: 'Shuffle' },
  Paladin: { ids: [132403], name: 'Shield of the Righteous' },
  Warrior: { ids: [132404], name: 'Shield Block' },
};

const INTERRUPT_SPELLS = new Set([
  1766, 2139, 6552, 47528, 57994, 96231, 106839, 116705, 147362, 183752, 187707, 351338, 15487, 19647, 119910,
  132409, 89766, 78675, 31935, 386071, 220543,
]);

const TAUNT_SPELLS = new Set([
  355,    // Taunt (Warrior)
  1161,   // Challenging Shout (Warrior)
  6795,   // Growl (Druid)
  62124,  // Hand of Reckoning (Paladin)
  204079, // Final Stand (Paladin)
  56222,  // Dark Command (Death Knight)
  49576,  // Death Grip (Death Knight)
  115546, // Provoke (Monk)
  185245, // Torment (Demon Hunter)
]);

const POWER_TYPES = {
  0: ['mana_points', 'Mana', '%'],
  1: ['rage', 'Rage', 'rage'],
  2: ['focus', 'Focus', 'focus'],
  3: ['energy', 'Energy', 'energy'],
  6: ['runic_power', 'Runic Power', 'RP'],
  8: ['astral_power', 'Astral Power', 'AP'],
  11: ['maelstrom', 'Maelstrom', 'maelstrom'],
  13: ['insanity', 'Insanity', 'insanity'],
  17: ['fury', 'Fury', 'fury'],
  18: ['fury', 'Fury', 'fury'],
  19: ['essence', 'Essence', 'essence'],
};

const REPLAY_INTERVAL_MS = 1000;
const DEATH_WINDOW_MS = 20000;

function splitFields(payload) {
  const raw = payload.split(',');
  if (payload.indexOf('"') === -1) return raw;
  // Re-join quoted fields that contain commas (e.g. "First In, Last Out").
  let needsFix = false;
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    if (f.charCodeAt(0) === 34 && (f.length === 1 || f.charCodeAt(f.length - 1) !== 34)) { needsFix = true; break; }
  }
  if (!needsFix) return raw;
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    let f = raw[i];
    if (f.charCodeAt(0) === 34 && (f.length === 1 || f.charCodeAt(f.length - 1) !== 34)) {
      while (i + 1 < raw.length) {
        i += 1;
        f += ',' + raw[i];
        if (raw[i].charCodeAt(raw[i].length - 1) === 34) break;
      }
    }
    out.push(f);
  }
  return out;
}

// Compact series encoding (keeps a 10-minute, 20-player replay around 50 KB).
// Positions: two base-90 characters per coordinate. Health: one character per sample (2% steps).
const B90 = 90;
const B90_OFFSET = 35; // '#' .. '|', skipping nothing that needs JSON escaping except '\' (92), remapped below
function enc90(n) {
  const v = Math.max(0, Math.min(B90 * B90 - 1, n | 0));
  return ch90(Math.floor(v / B90)) + ch90(v % B90);
}
function ch90(d) {
  const code = B90_OFFSET + d;
  return code === 92 ? '!' : String.fromCharCode(code);
}

function unquote(s) {
  if (!s) return '';
  return s.charCodeAt(0) === 34 ? s.slice(1, -1) : s;
}

function parseClock(line, sp) {
  // "11/25/2026 21:34:02.1312" or "11/25 21:34:02.131"
  const stamp = line.slice(0, sp);
  const space = stamp.indexOf(' ');
  const clock = stamp.slice(space + 1);
  const h = +clock.slice(0, 2);
  const m = +clock.slice(3, 5);
  const s = parseFloat(clock.slice(6));
  return Math.round((h * 3600 + m * 60 + s) * 1000);
}

function parseDate(line, sp) {
  const stamp = line.slice(0, sp);
  const datePart = stamp.slice(0, stamp.indexOf(' '));
  const bits = datePart.split('/');
  const month = +bits[0];
  const day = +bits[1];
  const year = bits[2] ? +bits[2] : new Date().getFullYear();
  if (!month || !day) return null;
  return new Date(year, month - 1, day);
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function difficultyLabel(id) {
  const n = +id;
  if (n === 16) return 'Mythic';
  if (n === 15) return 'Heroic';
  if (n === 14) return 'Normal';
  if (n === 17 || n === 7) return 'LFR';
  if (n === 8) return 'Mythic+';
  return 'Heroic';
}

const isPlayerGuid = (g) => typeof g === 'string' && g.charCodeAt(0) === 80 && g.startsWith('Player-');
const isNpcGuid = (g) => typeof g === 'string' && (g.startsWith('Creature-') || g.startsWith('Vehicle-'));
const npcIdOf = (g) => {
  const parts = g.split('-');
  return parts.length >= 6 ? parts[5] : '';
};

/**
 * @param {{ shouldIncludePull?: (index: number, encounterId: number) => boolean, onPull?: (pull: object) => void }} [options]
 *   onPull is called with each finished pull as soon as its ENCOUNTER_END line is processed (live logging).
 */
export function createCombatLogParser(options = {}) {
  const pulls = [];
  const spellNames = new Map(); // id -> name, across the whole log
  const playerNames = new Map(); // guid -> { name, realm }
  const mapBounds = new Map(); // uiMapId -> { name, x0, x1, y0, y1 }
  let zoneName = '';
  let logDate = null;
  let pullCounter = 0;
  let cur = null;
  let activeChallenge = null;

  function resolveChallengeOwner(guid) {
    if (!activeChallenge || !guid) return null;
    if (isPlayerGuid(guid)) return guid;
    let g = activeChallenge.owners.get(guid);
    let hops = 0;
    while (g && !isPlayerGuid(g) && hops < 4) {
      g = activeChallenge.owners.get(g);
      hops += 1;
    }
    return isPlayerGuid(g) ? g : null;
  }

  function getChallengePlayer(guid) {
    if (!activeChallenge || !isPlayerGuid(guid)) return null;
    let cp = activeChallenge.players.get(guid);
    if (!cp) {
      const info = playerNames.get(guid) || { name: 'Unknown', realm: '' };
      cp = {
        guid,
        name: info.name,
        realm: info.realm,
        class: 'Warrior',
        spec: 'DPS',
        role: 'dps',
        itemLevel: 0,
        damage: 0,
        healing: 0,
        damageTaken: 0,
        deaths: 0,
        abil: new Map(),
        heal: new Map(),
      };
      activeChallenge.players.set(guid, cp);
    }
    return cp;
  }

  function startChallengeMode(payload, t, line, sp) {
    if (!logDate) logDate = parseDate(line, sp);
    const affixMatch = payload.match(/\[([^\]]*)\]/);
    const affixes = affixMatch
      ? affixMatch[1]
          .split(',')
          .map((x) => parseInt(x.trim(), 10))
          .filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const cleanedPayload = payload.replace(/\[[^\]]*\]/, '');
    const f = splitFields(cleanedPayload);
    const dungeonName = unquote(f[1]) || zoneName || 'Mythic+ Dungeon';
    const instanceId = parseInt(f[2], 10) || 0;
    const challengeModeId = parseInt(f[3], 10) || 0;
    const keystoneLevel = parseInt(f[4], 10) || 0;
    if (dungeonName && !/^unknown/i.test(dungeonName)) zoneName = dungeonName;
    activeChallenge = {
      dungeonName,
      instanceId,
      challengeModeId,
      keystoneLevel,
      affixes,
      startClock: t,
      players: new Map(),
      owners: new Map(),
      deaths: 0,
      pullRefs: [],
    };
  }

  function recordChallengeEvent(ev, f) {
    if (!activeChallenge) return;
    if (ev === 'SPELL_SUMMON') {
      if (f[1] && f[5]) activeChallenge.owners.set(f[5], f[1]);
      return;
    }
    if (ev === 'UNIT_DIED') {
      if (isPlayerGuid(f[5])) {
        activeChallenge.deaths += 1;
        const cp = getChallengePlayer(f[5]);
        if (cp) cp.deaths += 1;
      }
      return;
    }
    if (
      ev === 'SPELL_DAMAGE' ||
      ev === 'SPELL_PERIODIC_DAMAGE' ||
      ev === 'RANGE_DAMAGE' ||
      ev === 'SWING_DAMAGE' ||
      ev === 'DAMAGE_SPLIT'
    ) {
      const isSwing = ev.startsWith('SWING_');
      const ai = isSwing ? 28 : 31;
      let amt = +f[ai] || 0;
      const overkill = +f[ai + 2] || 0;
      if (overkill > 0) amt = Math.max(0, amt - overkill);
      if (amt <= 0) return;
      const destGuid = f[5];
      if (isPlayerGuid(destGuid)) {
        const dp = getChallengePlayer(destGuid);
        if (dp) dp.damageTaken += amt;
        return;
      }
      const owner = resolveChallengeOwner(f[1]);
      if (!owner) return;
      const cp = getChallengePlayer(owner);
      if (!cp) return;
      cp.damage += amt;
      const spellId = isSwing ? 1 : parseInt(f[9], 10) || 0;
      const spellName = isSwing ? 'Melee' : unquote(f[10]) || spellNames.get(spellId) || `Spell ${spellId}`;
      let ab = cp.abil.get(spellId);
      if (!ab) {
        ab = { id: spellId, name: spellName, total: 0, count: 0 };
        cp.abil.set(spellId, ab);
      }
      ab.total += amt;
      ab.count += 1;
      return;
    }
    if (ev === 'SPELL_HEAL' || ev === 'SPELL_PERIODIC_HEAL') {
      const amt = +f[31] || 0;
      const over = +f[33] || 0;
      const absorbed = +f[34] || 0;
      const eff = Math.max(0, amt - over) + absorbed;
      if (eff <= 0) return;
      const owner = resolveChallengeOwner(f[1]);
      if (!owner) return;
      const cp = getChallengePlayer(owner);
      if (!cp) return;
      cp.healing += eff;
      const spellId = parseInt(f[9], 10) || 0;
      const spellName = unquote(f[10]) || spellNames.get(spellId) || `Spell ${spellId}`;
      let ab = cp.heal.get(spellId);
      if (!ab) {
        ab = { id: spellId, name: spellName, total: 0, count: 0 };
        cp.heal.set(spellId, ab);
      }
      ab.total += eff;
      ab.count += 1;
    }
  }

  function finishChallengeMode(payload) {
    if (!activeChallenge) return;
    const f = splitFields(payload);
    const totalTimeMs = parseInt(f[4], 10) || 0;
    if (totalTimeMs <= 0) return; // Ignore Blizzard's zeroed pre-key CHALLENGE_MODE_END

    const ch = activeChallenge;
    activeChallenge = null;
    const success = parseInt(f[2], 10) === 1;
    const keystoneLevel = parseInt(f[3], 10) || ch.keystoneLevel;
    const keystoneScore = Math.round((parseFloat(f[5]) || 0) * 10) / 10;
    const durationSeconds = Math.max(1, Math.round(totalTimeMs / 1000));
    const durationExact = Math.max(0.1, totalTimeMs / 1000);

    for (const ref of ch.pullRefs) {
      ref.timed = success;
      ref.keystoneLevel = keystoneLevel;
      if (ch.incompleteRun) ref.incompleteRun = true;
      if (options.onPull) {
        options.onPull(ref);
      }
    }

    const players = Array.from(ch.players.values())
      .filter((cp) => cp.damage > 0 || cp.healing > 0)
      .map((cp) => {
        const info = playerNames.get(cp.guid);
        const name = (cp.name && cp.name !== 'Unknown' ? cp.name : info?.name) || 'Unknown';
        const realm = cp.realm || info?.realm || '';
        const abilities = Array.from(cp.abil.values())
          .sort((a, b) => b.total - a.total)
          .slice(0, 12)
          .map((a) => ({
            id: a.id,
            name: a.name,
            total: a.total,
            count: a.count,
            critCount: 0,
            critRate: 0,
            min: 0,
            max: 0,
          }));
        const healAbilities = Array.from(cp.heal.values())
          .sort((a, b) => b.total - a.total)
          .slice(0, 12)
          .map((a) => ({
            id: a.id,
            name: a.name,
            total: a.total,
            count: a.count,
            critCount: 0,
            critRate: 0,
            min: 0,
            max: 0,
          }));
        return {
          guid: cp.guid,
          name,
          realm,
          class: cp.class,
          spec: cp.spec,
          role: cp.role,
          itemLevel: cp.itemLevel,
          damage: cp.damage,
          dps: Math.round(cp.damage / durationExact),
          healing: cp.healing,
          hps: Math.round(cp.healing / durationExact),
          overhealing: 0,
          damageTaken: cp.damageTaken,
          dtps: Math.round(cp.damageTaken / durationExact),
          deaths: cp.deaths,
          exactIlvlParse: -1,
          parse: -1,
          abilities,
          healAbilities,
          damageTakenAbilities: [],
        };
      })
      .sort((a, b) => b.dps - a.dps);

    if (players.length === 0) return;

    pullCounter += 1;
    const runPull = {
      id: `pull-${pullCounter}`,
      pullNumber: pullCounter,
      encounterId: ch.challengeModeId,
      bossName: ch.dungeonName,
      zoneName: ch.dungeonName,
      dungeonName: ch.dungeonName,
      difficulty: 'Mythic+',
      durationSeconds,
      durationFormatted: fmtClock(durationSeconds),
      isKill: success,
      timed: success,
      isMythicPlusRun: true,
      incompleteRun: Boolean(ch.incompleteRun),
      keystoneLevel,
      challengeModeId: ch.challengeModeId,
      affixes: ch.affixes,
      keystoneScore,
      totalDeaths: ch.deaths,
      wipePercentage: success ? 0 : 1,
      startTime: 0,
      endTime: totalTimeMs,
      totalDamage: players.reduce((s, p) => s + p.damage, 0),
      totalHealing: players.reduce((s, p) => s + p.healing, 0),
      totalDamageTaken: players.reduce((s, p) => s + p.damageTaken, 0),
      players,
      deaths: [],
      parserVersion: 6,
    };

    const includeOk = !options.shouldIncludePull || Boolean(options.shouldIncludePull(runPull.pullNumber, runPull.encounterId));
    const shouldEmit = includeOk && (!options.shouldEmitPull || Boolean(options.shouldEmitPull(runPull.pullNumber, runPull.encounterId)));
    if (shouldEmit) {
      if (options.retainPulls !== false) {
        pulls.push(runPull);
      }
      if (options.onPull) options.onPull(runPull);
    }
  }

  function rememberPlayer(guid, rawName) {
    if (!rawName || playerNames.has(guid)) return;
    const cleaned = unquote(rawName);
    if (!cleaned || cleaned === 'nil' || cleaned === 'Unknown') return;
    const dash = cleaned.indexOf('-');
    const name = dash === -1 ? cleaned : cleaned.slice(0, dash);
    const rest = dash === -1 ? '' : cleaned.slice(dash + 1);
    const realm = rest.replace(/-(EU|US|KR|TW|CN)$/i, '');
    playerNames.set(guid, { name, realm });
  }

  function newPlayer(guid) {
    return {
      guid,
      specId: 0,
      class: 'Warrior',
      spec: 'DPS',
      role: 'dps',
      itemLevel: 0,
      damage: 0,
      healing: 0,
      overhealing: 0,
      damageTaken: 0,
      mitigatedTaken: 0,
      absorbedTaken: 0,
      blockedTaken: 0,
      hitsTaken: 0,
      avoided: 0,
      deaths: 0,
      abil: new Map(),
      heal: new Map(),
      taken: new Map(),
      recent: [],
      lastHp: 100,
      lastFullHpAt: 0,
      casts: [],
      castEvents: [], // #11: Recorded SPELL_CAST_SUCCESS timestamps { t, id, name, target }
      dtBySec: new Map(), // #11: Recorded damage taken per integer second (sec -> amount)
      power: null, // { type, samples: [], gen, spent, wasted, sum, n, peak, max }
      interrupts: { ok: 0, casts: 0, spells: new Map(), events: [] },
      dispels: { count: 0, purges: 0, reaction: 0, reactionN: 0, spells: new Map(), events: [] },
    };
  }

  function getPlayer(guid) {
    let p = cur.players.get(guid);
    if (!p) {
      if (cur.roster) return null; // only combatants registered for this encounter
      p = newPlayer(guid);
      cur.players.set(guid, p);
    }
    return p;
  }

  function resolveOwner(guid) {
    if (isPlayerGuid(guid)) return guid;
    let g = cur.owners.get(guid);
    let hops = 0;
    while (g && !isPlayerGuid(g) && hops < 4) {
      g = cur.owners.get(g);
      hops += 1;
    }
    return g && isPlayerGuid(g) ? g : null;
  }

  function isFriendly(guid, flagsHex) {
    if (isPlayerGuid(guid)) return true;
    if (cur.owners.has(guid)) return true;
    const flags = parseInt(flagsHex, 16);
    return (flags & 0x10) !== 0 && (flags & 0x40) === 0;
  }

  function bump(map, id, name, amount, crit, extra) {
    let a = map.get(id);
    if (!a) {
      a = { id, name, total: 0, count: 0, critCount: 0, min: Infinity, max: 0, overheal: 0 };
      map.set(id, a);
    }
    a.total += amount;
    if (amount > 0) {
      a.count += 1;
      if (crit) a.critCount += 1;
      if (amount < a.min) a.min = amount;
      if (amount > a.max) a.max = amount;
    }
    if (extra) a.overheal += extra;
    return a;
  }

  function pushRecent(p, entry) {
    p.recent.push(entry);
    if (p.recent.length > 500) p.recent.splice(0, 200);
  }

  // Advanced-log unit snapshot: position, health and power of the "info" unit.
  function readInfo(f, ii, t) {
    const guid = f[ii];
    if (!guid || guid.length < 10 || guid.charCodeAt(0) === 48) return;
    const maxHp = +f[ii + 3];
    if (!(maxHp > 0)) return;
    const hp = +f[ii + 2];
    const x = +f[ii + 14];
    const y = +f[ii + 15];
    const idx = Math.floor(t / REPLAY_INTERVAL_MS);
    const isPlayer = isPlayerGuid(guid);

    if (isPlayer) {
      const p = cur.players.get(guid);
      if (!p) return;
      const ilvl = +f[ii + 18];
      if (ilvl > 100 && ilvl < 2000) p.itemLevel = ilvl;
      const pct = Math.max(0, Math.min(100, (hp / maxHp) * 100));
      p.lastHp = pct;
      if (pct >= 99.5) p.lastFullHpAt = t;
      const powerType = +f[ii + 10];
      const meta = POWER_TYPES[powerType];
      if (meta && f[ii + 10].indexOf('|') === -1) {
        const curP = +f[ii + 11];
        const maxP = +f[ii + 12];
        if (maxP > 0) {
          if (!p.power || p.power.type !== powerType) {
            p.power = { type: powerType, samples: [], gen: 0, spent: 0, wasted: 0, sum: 0, n: 0, peak: 0, max: maxP };
          }
          const pw = p.power;
          pw.max = maxP;
          pw.sum += curP;
          pw.n += 1;
          if (curP > pw.peak) pw.peak = curP;
          pw.samples[idx] = curP;
        }
      }
      trackUnit(guid, idx, x, y, pct, 'player');
      return;
    }

    const ownerField = f[ii + 1];
    if (isPlayerGuid(ownerField)) {
      cur.owners.set(guid, ownerField);
      return;
    }
    if (!isNpcGuid(guid)) return;
    if (cur.owners.has(guid)) return;
    if (maxHp >= 2000000000) return; // totems and other scripted helpers
    let h = cur.hostiles.get(guid);
    if (!h) {
      h = { guid, name: '', npcId: npcIdOf(guid), maxHp, hp, firstT: t, lastT: t, minHp: hp, died: false, hits: 0, sawZero: false, revives: 0 };
      cur.hostiles.set(guid, h);
    }
    const hpPctNow = (hp / maxHp) * 100;
    if (hpPctNow <= 2) {
      h.sawZero = true;
    } else if (h.sawZero && hpPctNow >= 20) {
      h.revives = (h.revives || 0) + 1;
      h.sawZero = false;
    }
    h.hp = hp;
    h.maxHp = maxHp;
    h.lastT = t;
    if (hp < h.minHp) h.minHp = hp;
    if (hp > maxHp * 0.01) h.died = false;
    trackUnit(guid, idx, x, y, Math.max(0, Math.min(100, hpPctNow)), 'npc');
  }

  function trackUnit(guid, idx, x, y, hpPct, kind) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return;
    let u = cur.track.get(guid);
    if (!u) {
      u = { kind, xs: [], ys: [], hp: [], first: idx, last: idx };
      cur.track.set(guid, u);
    }
    u.xs[idx] = x;
    u.ys[idx] = y;
    u.hp[idx] = hpPct;
    u.last = idx;
  }

  function nameHostile(guid, rawName) {
    const h = cur.hostiles.get(guid);
    if (h && !h.name) h.name = unquote(rawName);
  }

  function hostileAbility(srcGuid, srcName, spellId, spellName, school) {
    const key = npcIdOf(srcGuid) || srcGuid;
    let h = cur.enemySources.get(key);
    if (!h) {
      h = { key, name: unquote(srcName), damage: 0, healing: 0, abilities: new Map(), guids: new Set() };
      cur.enemySources.set(key, h);
    }
    h.guids.add(srcGuid);
    let a = h.abilities.get(spellId);
    if (!a) {
      a = { id: spellId, name: spellName, school, damage: 0, healing: 0, hits: 0, casts: 0, max: 0, targets: new Map() };
      h.abilities.set(spellId, a);
    }
    return { h, a };
  }

  function auraKey(spellId, dest) {
    return spellId + '|' + dest;
  }

  function auraStart(spellId, name, dest, src, t, isDebuff, stacks) {
    const key = auraKey(spellId, dest);
    let a = cur.auras.get(key);
    if (!a) {
      a = { id: spellId, name, dest, src, isDebuff, active: false, since: 0, total: 0, applied: 0, stacks: 0, maxStacks: 0 };
      cur.auras.set(key, a);
    }
    if (!a.active) {
      a.active = true;
      a.since = t;
      a.applied += 1;
      a.stacks = stacks || 1;
    } else if (stacks) {
      a.stacks = stacks;
    }
    if (a.stacks > a.maxStacks) a.maxStacks = a.stacks;
    if (src && !a.src) a.src = src;
    return a;
  }

  function auraEnd(spellId, name, dest, src, t, isDebuff) {
    const key = auraKey(spellId, dest);
    let a = cur.auras.get(key);
    if (!a) {
      // Was already up when the pull started.
      a = { id: spellId, name, dest, src, isDebuff, active: true, since: 0, total: 0, applied: 1, stacks: 1, maxStacks: 1 };
      cur.auras.set(key, a);
    }
    if (a.active) {
      a.total += Math.max(0, t - a.since);
      a.active = false;
      a.lastEnd = t;
    }
    return a;
  }

  function startPull(f, t, line, sp) {
    pullCounter += 1;
    const encounterId = parseInt(f[1], 10) || 0;
    if (!logDate) logDate = parseDate(line, sp);
    cur = {
      index: pullCounter,
      include: options.shouldIncludePull ? !!options.shouldIncludePull(pullCounter, encounterId) : true,
      encounterId,
      bossName: unquote(f[2]) || 'Boss Encounter',
      zone: zoneName,
      difficulty: difficultyLabel(f[3]),
      instanceId: f[5],
      startClock: t,
      dayOffset: 0,
      lastClock: t,
      players: new Map(),
      roster: false,
      owners: new Map(),
      hostiles: new Map(),
      enemySources: new Map(),
      track: new Map(),
      auras: new Map(),
      deaths: [],
      casts: [],
      bloodlust: [],
      debuffDamage: new Map(),
      debuffEvents: new Map(), // #11: spellId -> Map<sec, { a: applies, d: damage }>
      dispellable: new Set(),
      aggroEvents: new Map(), // enemyName -> Array<{ t, guid }>
      taunts: [], // Array<{ t, guid, enemyName, spellName }>
      playerTauntCounts: new Map(), // guid -> count
      uiMapId: 0,
    };
  }

  function relTime(clock) {
    if (clock < cur.lastClock - 43200000) cur.dayOffset += 86400000;
    cur.lastClock = clock;
    return clock + cur.dayOffset - cur.startClock;
  }

  function handleCombatantInfo(payload) {
    const f = payload.split(',');
    const guid = f[1];
    if (!isPlayerGuid(guid)) return;
    if (!cur.roster) {
      cur.roster = true;
      cur.players.clear();
    }
    const p = newPlayer(guid);
    const specId = parseInt(f[25], 10) || parseInt(f[24], 10) || 0;
    p.specId = specId;
    const spec = SPEC_MAP[specId];
    if (spec) {
      p.class = spec[0];
      p.spec = spec[1];
      p.role = spec[2];
    }
    cur.players.set(guid, p);

    // Talents: [(nodeId,entryId,rank),...] is the first bracket group.
    const tal = /\[\((\d+,\d+,\d+(?:\),\(\d+,\d+,\d+)*)\)\]/.exec(payload);
    p.talents = tal ? tal[1].split('),(').flatMap((x) => x.split(',').map(Number)) : [];

    // Auras already active at pull start: [...],[srcGuid,spellId,stacks,...],
    const open = payload.lastIndexOf('[Player-');
    const altOpen = payload.lastIndexOf(',[');
    const start = open !== -1 ? open : altOpen + 1;
    const close = payload.indexOf(']', start);
    if (start > 0 && close > start) {
      const bits = payload.slice(start + 1, close).split(',');
      for (let i = 0; i + 1 < bits.length; i += 3) {
        const src = bits[i];
        const id = parseInt(bits[i + 1], 10);
        if (!id || !isPlayerGuid(src)) continue;
        cur.auras.set(auraKey(id, guid), {
          id, name: '', dest: guid, src, isDebuff: false, active: true, since: 0, total: 0, applied: 1, stacks: 1, maxStacks: 1, seeded: true,
        });
      }
    }
  }

  function handleDamage(ev, f, t, support) {
    const isSwing = ev === 'SWING_DAMAGE';
    const ii = isSwing ? 9 : 12;
    const ai = isSwing ? 28 : 31;
    const srcGuid = f[1];
    const dstGuid = f[5];
    const spellId = isSwing ? 1 : parseInt(f[9], 10) || 0;
    const spellName = isSwing ? 'Melee' : unquote(f[10]);
    if (!isSwing && spellId && !spellNames.has(spellId)) spellNames.set(spellId, spellName);

    if (!support) readInfo(f, ii, t);

    let amount = +f[ai] || 0;
    const base = +f[ai + 1] || 0;
    const overkill = +f[ai + 2];
    const absorbedField = +f[ai + 6] || 0;
    const blocked = +f[ai + 5] || 0;
    const crit = f[ai + 7] === '1';
    if (overkill > 0) amount = Math.max(0, amount - overkill);

    const dstFriendly = isFriendly(dstGuid, f[7]);
    const owner = resolveOwner(srcGuid);

    if (support) {
      if (dstFriendly) return;
      const supporter = f[f.length - 1];
      if (owner) {
        const sp = getPlayer(owner);
        if (sp) sp.damage -= amount;
      }
      if (isPlayerGuid(supporter)) {
        const ev2 = getPlayer(supporter);
        if (ev2) {
          ev2.damage += amount;
          bump(ev2.abil, spellId, spellName, amount, false);
        }
      }
      return;
    }

    if (ev === 'DAMAGE_SPLIT') {
      // Soul Link style splits: the redirected share still counts against the player.
      if (isPlayerGuid(srcGuid) && !isPlayerGuid(dstGuid)) {
        const p = getPlayer(srcGuid);
        if (p) {
          const share = amount + absorbedField;
          p.damageTaken += share;
          const dtSec = Math.max(0, Math.floor(t / 1000));
          p.dtBySec.set(dtSec, (p.dtBySec.get(dtSec) || 0) + share);
          bump(p.taken, spellId, spellName, share, false);
        }
        return;
      }
    }

    if (REDISTRIBUTION_DAMAGE.has(spellId)) {
      if (owner) {
        const p = getPlayer(owner);
        if (p) {
          p.healing -= amount;
          bump(p.heal, -spellId, `${spellName} (Damage)`, -amount, false);
        }
      }
      return;
    }

    // Damage done by players and their pets (enemy targets only).
    if (owner && !dstFriendly && ev !== 'DAMAGE_SPLIT') {
      const p = getPlayer(owner);
      if (p) {
        p.damage += amount;
        bump(p.abil, spellId, spellName, amount, crit);
      }
      if (isNpcGuid(dstGuid)) {
        nameHostile(dstGuid, f[6]);
        const h = cur.hostiles.get(dstGuid);
        if (h) h.hits += 1;
      }
    }

    // Damage taken by players.
    if (isPlayerGuid(dstGuid)) {
      const p = getPlayer(dstGuid);
      if (p) {
        p.damageTaken += amount;
        const dtSec = Math.max(0, Math.floor(t / 1000));
        if (amount > 0) p.dtBySec.set(dtSec, (p.dtBySec.get(dtSec) || 0) + amount);
        p.hitsTaken += 1;
        p.blockedTaken += blocked;
        const landed = amount + absorbedField;
        if (base > landed) p.mitigatedTaken += base - landed;
        bump(p.taken, spellId, spellName, amount, crit);
        const hpPct = f[ii] === dstGuid && +f[ii + 3] > 0 ? (+f[ii + 2] / +f[ii + 3]) * 100 : p.lastHp;
        pushRecent(p, {
          t, k: 'd', s: owner ? (playerNames.get(owner)?.name || unquote(f[2])) : unquote(f[2]), a: spellName, i: spellId,
          v: amount, o: overkill > 0 ? overkill : 0, b: absorbedField, h: hpPct,
        });

        if (!owner && isNpcGuid(srcGuid)) {
          const srcNameClean = unquote(f[2]) || 'Enemy';
          if (isSwing) {
            let list = cur.aggroEvents.get(srcNameClean);
            if (!list) {
              list = [];
              cur.aggroEvents.set(srcNameClean, list);
            }
            list.push({ t, guid: dstGuid, npcId: npcIdOf(srcGuid) });
          }
          const { h, a } = hostileAbility(srcGuid, f[2], spellId, spellName, parseInt(isSwing ? '1' : f[11], 16) || 1);
          const dealt = amount + absorbedField;
          h.damage += dealt;
          a.damage += dealt;
          a.hits += 1;
          if (dealt > a.max) a.max = dealt;
          a.targets.set(dstGuid, (a.targets.get(dstGuid) || 0) + dealt);
          cur.debuffDamage.set(spellId + '|' + dstGuid, (cur.debuffDamage.get(spellId + '|' + dstGuid) || 0) + dealt);
          cur.debuffDamage.set(spellName + '|' + dstGuid, (cur.debuffDamage.get(spellName + '|' + dstGuid) || 0) + dealt);
          if (spellId && dealt > 0) {
            const dSec = Math.max(0, Math.floor(t / 1000));
            let secMap = cur.debuffEvents.get(spellId);
            if (!secMap) {
              secMap = new Map();
              cur.debuffEvents.set(spellId, secMap);
            }
            const bucket = secMap.get(dSec) || { a: 0, d: 0 };
            bucket.d += dealt;
            secMap.set(dSec, bucket);
          }
        } else if (!owner) {
          // Environmental / unattributed sources still feed the debuff damage tally.
          const envDealt = amount + absorbedField;
          cur.debuffDamage.set(spellId + '|' + dstGuid, (cur.debuffDamage.get(spellId + '|' + dstGuid) || 0) + envDealt);
          if (spellId && envDealt > 0) {
            const dSec = Math.max(0, Math.floor(t / 1000));
            let secMap = cur.debuffEvents.get(spellId);
            if (!secMap) {
              secMap = new Map();
              cur.debuffEvents.set(spellId, secMap);
            }
            const bucket = secMap.get(dSec) || { a: 0, d: 0 };
            bucket.d += envDealt;
            secMap.set(dSec, bucket);
          }
        }
      }
    }
  }

  function handleHeal(ev, f, t, support) {
    const srcGuid = f[1];
    const dstGuid = f[5];
    const spellId = parseInt(f[9], 10) || 0;
    const spellName = unquote(f[10]);
    if (spellId && !spellNames.has(spellId)) spellNames.set(spellId, spellName);
    if (!support) readInfo(f, 12, t);

    const amount = +f[31] || 0;
    const overheal = +f[33] || 0;
    const absorbed = +f[34] || 0;
    const crit = f[35] === '1';
    const effective = Math.max(0, amount - overheal) + absorbed;
    const owner = resolveOwner(srcGuid);

    if (support) {
      const supporter = f[f.length - 1];
      if (owner) {
        const p = getPlayer(owner);
        if (p) p.healing -= effective;
      }
      if (isPlayerGuid(supporter)) {
        const p = getPlayer(supporter);
        if (p) {
          p.healing += effective;
          bump(p.heal, spellId, spellName, effective, false);
        }
      }
      return;
    }

    if (owner) {
      const p = getPlayer(owner);
      if (p) {
        p.healing += effective;
        p.overhealing += overheal;
        bump(p.heal, spellId, spellName, effective, crit, overheal);
      }
    } else if (isNpcGuid(srcGuid) && !cur.owners.has(srcGuid)) {
      const { h, a } = hostileAbility(srcGuid, f[2], spellId, spellName, parseInt(f[11], 16) || 1);
      h.healing += effective;
      a.healing += effective;
    }

    if (isPlayerGuid(dstGuid)) {
      const p = cur.players.get(dstGuid);
      if (p && overheal > 0) p.lastFullHpAt = t;
      if (p && effective > 0) {
        const hpPct = f[12] === dstGuid && +f[15] > 0 ? (+f[14] / +f[15]) * 100 : p.lastHp;
        pushRecent(p, {
          t, k: 'h', s: owner ? (playerNames.get(owner)?.name || unquote(f[2])) : unquote(f[2]), a: spellName, i: spellId,
          v: effective, o: 0, b: 0, h: hpPct,
        });
      }
    }
  }

  function handleAbsorb(f, t, support) {
    // Spell form: src(1-4) dst(5-8) spell(9-11) caster(12-15) shield(16-18) amount(19)
    // Swing form: src(1-4) dst(5-8) caster(9-12) shield(13-15) amount(16)
    const first = f[9];
    const swing = first.charCodeAt(0) < 48 || first.charCodeAt(0) > 57;
    const ci = swing ? 9 : 12;
    const amount = +f[ci + 7] || 0;
    if (amount <= 0) return;
    const shieldId = parseInt(f[ci + 4], 10) || 0;
    const shieldName = unquote(f[ci + 5]);
    if (shieldId && !spellNames.has(shieldId)) spellNames.set(shieldId, shieldName);
    const dstGuid = f[5];
    const casterOwner = resolveOwner(f[ci]);

    if (support) {
      const supporter = f[f.length - 1];
      if (casterOwner) {
        const p = getPlayer(casterOwner);
        if (p) p.healing -= amount;
      }
      if (isPlayerGuid(supporter)) {
        const p = getPlayer(supporter);
        if (p) {
          p.healing += amount;
          bump(p.heal, shieldId, shieldName, amount, false);
        }
      }
      return;
    }

    const dstFriendly = isFriendly(dstGuid, f[7]);
    if (!dstFriendly) {
      // Damage soaked by an enemy shield still counts as damage done.
      const owner = resolveOwner(f[1]);
      if (owner) {
        const p = getPlayer(owner);
        if (p) {
          p.damage += amount;
          const sid = swing ? 1 : parseInt(f[9], 10) || 0;
          bump(p.abil, sid, swing ? 'Melee' : unquote(f[10]), amount, false);
        }
      }
      return;
    }

    if (MITIGATION_ONLY_ABSORBS.has(shieldId)) return;

    if (casterOwner) {
      const p = getPlayer(casterOwner);
      if (p) {
        p.healing += amount;
        bump(p.heal, shieldId, shieldName, amount, false);
      }
    }
    if (isPlayerGuid(dstGuid)) {
      const p = getPlayer(dstGuid);
      if (p) {
        const attackId = swing ? 1 : parseInt(f[9], 10) || 0;
        const attackName = swing ? 'Melee' : unquote(f[10]);
        if (REDISTRIBUTION_DAMAGE.has(attackId)) return;
        p.damageTaken += amount;
        p.absorbedTaken += amount;
        const dtSec = Math.max(0, Math.floor(t / 1000));
        if (amount > 0) p.dtBySec.set(dtSec, (p.dtBySec.get(dtSec) || 0) + amount);
        bump(p.taken, attackId, attackName, amount, false);
      }
    }
  }

  function handleAura(ev, f, t) {
    const dstGuid = f[5];
    if (!isPlayerGuid(dstGuid) || !cur.players.has(dstGuid)) return;
    const spellId = parseInt(f[9], 10) || 0;
    if (!spellId) return;
    const name = unquote(f[10]);
    if (!spellNames.has(spellId)) spellNames.set(spellId, name);
    const isDebuff = f[12] === 'DEBUFF';
    const srcGuid = f[1];
    const srcLabel = isPlayerGuid(srcGuid) ? srcGuid : unquote(f[2]);
    if (ev === 'SPELL_AURA_APPLIED') {
      const a = auraStart(spellId, name, dstGuid, srcLabel, t, isDebuff, 1);
      a.name = name;
      a.isDebuff = isDebuff;
      a.lastApplied = t;
      if (isDebuff) {
        const dSec = Math.max(0, Math.floor(t / 1000));
        let secMap = cur.debuffEvents.get(spellId);
        if (!secMap) {
          secMap = new Map();
          cur.debuffEvents.set(spellId, secMap);
        }
        const bucket = secMap.get(dSec) || { a: 0, d: 0 };
        bucket.a += 1;
        secMap.set(dSec, bucket);
      }
      if (BLOODLUST_IDS.has(spellId) && (cur.bloodlust.length === 0 || t - cur.bloodlust[cur.bloodlust.length - 1] > 30000)) {
        cur.bloodlust.push(t);
      }
    } else if (ev === 'SPELL_AURA_REMOVED') {
      const a = auraEnd(spellId, name, dstGuid, srcLabel, t, isDebuff);
      a.name = name;
      a.isDebuff = isDebuff;
    } else {
      // REFRESH / APPLIED_DOSE / REMOVED_DOSE
      const stacks = ev === 'SPELL_AURA_REFRESH' ? 0 : parseInt(f[13], 10) || 0;
      const key = auraKey(spellId, dstGuid);
      let a = cur.auras.get(key);
      if (!a || !a.active) {
        a = auraStart(spellId, name, dstGuid, srcLabel, a ? t : 0, isDebuff, stacks || 1);
      } else if (stacks) {
        a.stacks = stacks;
        if (stacks > a.maxStacks) a.maxStacks = stacks;
      }
      a.name = name;
      a.isDebuff = isDebuff;
    }
  }

  function handleDeath(f, t) {
    const guid = f[5];
    if (f[9] === '1') {
      // Feign Death and scripted "unconscious" boss phases.
      const h = cur.hostiles.get(guid);
      if (h) h.died = true;
      return;
    }
    if (isNpcGuid(guid)) {
      const h = cur.hostiles.get(guid);
      if (h) {
        h.died = true;
        h.hp = 0;
        h.diedAt = t;
      }
      return;
    }
    if (!isPlayerGuid(guid)) return;
    const p = cur.players.get(guid);
    if (!p) return;
    p.deaths += 1;
    // Like Warcraft Logs: the recap starts at the last moment the player was at full health
    // (capped at 20 seconds before the death).
    const windowStart = t - DEATH_WINDOW_MS;
    let events = p.recent.filter((e) => e.t >= windowStart);
    let spanStart = events.length ? events[0].t : t;
    if (p.lastFullHpAt > windowStart && p.lastFullHpAt < t) {
      spanStart = p.lastFullHpAt;
      const trimmed = events.filter((e) => e.t > spanStart || (e.t === spanStart && e.k === 'd'));
      if (trimmed.some((e) => e.k === 'd')) events = trimmed;
    }
    let killing = null;
    let lastDamage = null;
    let damageTaken = 0;
    let healingReceived = 0;
    for (const e of events) {
      if (e.k === 'd') {
        damageTaken += e.v + e.o;
        lastDamage = e;
        if (e.o > 0) killing = e;
      } else {
        healingReceived += e.v;
      }
    }
    const final = killing || lastDamage;
    const lastHits = events.filter((e) => e.k === 'd').slice(-3).map((e) => e.a);
    const damageEvents = events.filter((e) => e.k === 'd');
    const oneShot = damageEvents.length <= 1;
    // Keep every hit plus the meaningful heals, newest last.
    const shown = events.filter((e) => e.k === 'd' || e.v >= 15000).slice(-12);
    cur.deaths.push({
      t,
      guid,
      killingAbility: killing ? killing.a : (lastDamage ? lastDamage.a : 'Unknown'),
      killingAbilityId: final ? final.i : 0,
      killingSource: final ? final.s : 'Unknown',
      hadKillingBlow: !!killing,
      amount: final ? final.v + final.o : 0,
      overkill: killing ? killing.o : 0,
      overSeconds: oneShot ? 0 : (t - spanStart) / 1000,
      oneShot,
      lastHits,
      damageTaken,
      healingReceived,
      events: shown,
    });
    p.recent = [];
    p.lastHp = 0;
    // Everything on a dead player drops.
    for (const a of cur.auras.values()) {
      if (a.dest === guid && a.active) {
        a.total += Math.max(0, t - a.since);
        a.active = false;
      }
    }
  }

  function handleLine(rawLine) {
    const sp = rawLine.indexOf('  ');
    if (sp === -1) return;
    const comma = rawLine.indexOf(',', sp);
    const ev = comma === -1 ? rawLine.slice(sp + 2).trim() : rawLine.slice(sp + 2, comma);

    if (!cur) {
      if (ev === 'CHALLENGE_MODE_START') {
        startChallengeMode(rawLine.slice(sp + 2).trimEnd(), parseClock(rawLine, sp), rawLine, sp);
      } else if (ev === 'CHALLENGE_MODE_END') {
        finishChallengeMode(rawLine.slice(sp + 2).trimEnd());
      } else if (ev === 'ENCOUNTER_START') {
        const f = splitFields(rawLine.slice(sp + 2).trimEnd());
        startPull(f, parseClock(rawLine, sp), rawLine, sp);
      } else if (ev === 'ZONE_CHANGE') {
        const f = splitFields(rawLine.slice(sp + 2).trimEnd());
        const cand = unquote(f[2]);
        if (cand && !/^unknown/i.test(cand)) zoneName = cand;
      } else if (ev === 'MAP_CHANGE') {
        const f = splitFields(rawLine.slice(sp + 2).trimEnd());
        mapBounds.set(+f[1], { name: unquote(f[2]), x0: +f[3], x1: +f[4], y0: +f[5], y1: +f[6] });
      } else if (activeChallenge && (ev === 'SPELL_SUMMON' || ev === 'UNIT_DIED' || ev.includes('_DAMAGE') || ev.includes('_HEAL'))) {
        const f = splitFields(rawLine.slice(sp + 2).trimEnd());
        if (isPlayerGuid(f[1])) rememberPlayer(f[1], f[2]);
        if (isPlayerGuid(f[5])) rememberPlayer(f[5], f[6]);
        recordChallengeEvent(ev, f);
      } else if (ev.startsWith('SPELL_AURA_APPLIED') || ev === 'SPELL_CAST_SUCCESS') {
        // Keep learning spell names between pulls so pre-pull buffs can be labelled.
        const f = rawLine.slice(sp + 2, sp + 400).split(',');
        const id = parseInt(f[9], 10);
        if (id && !spellNames.has(id) && f[10] && f[10].charCodeAt(0) === 34 && f[10].charCodeAt(f[10].length - 1) === 34) {
          spellNames.set(id, unquote(f[10]));
        }
        if (isPlayerGuid(f[1])) rememberPlayer(f[1], f[2]);
      }
      return;
    }

    const payload = rawLine.slice(sp + 2).trimEnd();

    if (ev === 'CHALLENGE_MODE_END') {
      finishChallengeMode(payload);
      return;
    }
    if (ev === 'ENCOUNTER_END') {
      finishPull(splitFields(payload), relTime(parseClock(rawLine, sp)));
      return;
    }
    if (ev === 'ENCOUNTER_START') {
      // Missing ENCOUNTER_END (disconnect / reload): drop the unfinished pull so numbering
      // stays in step with the desktop app's encounter picker.
      cur = null;
      pullCounter -= 1;
      startPull(splitFields(payload), parseClock(rawLine, sp), rawLine, sp);
      return;
    }
    if (!cur.include) return;
    if (ev === 'COMBATANT_INFO') {
      handleCombatantInfo(payload);
      return;
    }
    if (ev === 'MAP_CHANGE') {
      const f = splitFields(payload);
      mapBounds.set(+f[1], { name: unquote(f[2]), x0: +f[3], x1: +f[4], y0: +f[5], y1: +f[6] });
      return;
    }

    const f = splitFields(payload);
    const t = relTime(parseClock(rawLine, sp));
    if (isPlayerGuid(f[1])) rememberPlayer(f[1], f[2]);
    if (isPlayerGuid(f[5])) rememberPlayer(f[5], f[6]);
    if (activeChallenge) recordChallengeEvent(ev, f);

    switch (ev) {
      case 'SPELL_DAMAGE':
      case 'SPELL_PERIODIC_DAMAGE':
      case 'RANGE_DAMAGE':
      case 'SWING_DAMAGE':
      case 'DAMAGE_SPLIT':
        handleDamage(ev, f, t, false);
        break;
      case 'SPELL_DAMAGE_SUPPORT':
      case 'SPELL_PERIODIC_DAMAGE_SUPPORT':
      case 'RANGE_DAMAGE_SUPPORT':
      case 'SWING_DAMAGE_LANDED_SUPPORT':
        handleDamage('SPELL_DAMAGE', f, t, true);
        break;
      case 'SWING_DAMAGE_LANDED':
        // Same hit as SWING_DAMAGE; only used for the target's health/position snapshot.
        readInfo(f, 9, t);
        break;
      case 'SPELL_HEAL':
      case 'SPELL_PERIODIC_HEAL':
        handleHeal(ev, f, t, false);
        break;
      case 'SPELL_HEAL_SUPPORT':
      case 'SPELL_PERIODIC_HEAL_SUPPORT':
        handleHeal(ev, f, t, true);
        break;
      case 'SPELL_ABSORBED':
        handleAbsorb(f, t, false);
        break;
      case 'SPELL_ABSORBED_SUPPORT':
        handleAbsorb(f, t, true);
        break;
      case 'SPELL_HEAL_ABSORBED': {
        // A friendly heal-absorb (Light of the Martyr) is negative healing for whoever applied it.
        if (isPlayerGuid(f[1])) {
          const p = getPlayer(f[1]);
          const amount = +f[19] || 0;
          if (p && amount > 0) {
            p.healing -= amount;
            const id = parseInt(f[9], 10) || 0;
            bump(p.heal, -id, unquote(f[10]), -amount, false);
          }
        }
        break;
      }
      case 'SPELL_AURA_APPLIED':
      case 'SPELL_AURA_REMOVED':
      case 'SPELL_AURA_REFRESH':
      case 'SPELL_AURA_APPLIED_DOSE':
      case 'SPELL_AURA_REMOVED_DOSE':
        handleAura(ev, f, t);
        break;
      case 'SPELL_SUMMON': {
        const owner = resolveOwner(f[1]);
        if (owner) cur.owners.set(f[5], owner);
        break;
      }
      case 'SPELL_CAST_SUCCESS': {
        readInfo(f, 12, t);
        const spellId = parseInt(f[9], 10) || 0;
        const name = unquote(f[10]);
        if (spellId && !spellNames.has(spellId)) spellNames.set(spellId, name);
        const src = f[1];
        if (isPlayerGuid(src)) {
          const p = cur.players.get(src);
          if (p) {
            if (INTERRUPT_SPELLS.has(spellId)) {
              p.interrupts.casts += 1;
              if (p.interrupts.events.length < 200) {
                p.interrupts.events.push({ t: Number((t / 1000).toFixed(2)), kind: 'cast' });
              }
            }
            if (p.castEvents.length < 600 && name) {
              const targetRaw = unquote(f[6]);
              p.castEvents.push({
                t: Number((t / 1000).toFixed(2)),
                id: spellId,
                name,
                ...(targetRaw && targetRaw !== 'nil' ? { target: targetRaw } : {}),
              });
            }
            if (TAUNT_SPELLS.has(spellId)) {
              cur.playerTauntCounts.set(src, (cur.playerTauntCounts.get(src) || 0) + 1);
              cur.taunts.push({
                t,
                guid: src,
                enemyName: unquote(f[6]) || cur.bossName || 'Boss',
                spellName: name || 'Taunt',
              });
            }
            // Casts per spell name: the damage/heal events of a spell often use a different id than its cast.
            if (!p.castCounts) p.castCounts = new Map();
            p.castCounts.set(name, (p.castCounts.get(name) || 0) + 1);
            if (p.power && f[12] === src) {
              const cost = +f[25] || 0;
              if (cost > 0) p.power.spent += cost;
            }
          }
        } else if (isNpcGuid(src) && !cur.owners.has(src)) {
          nameHostile(src, f[2]);
          const { a } = hostileAbility(src, f[2], spellId, name, parseInt(f[11], 16) || 1);
          a.casts += 1;
          const h = cur.hostiles.get(src);
          if (h && h.maxHp > 20000000 && cur.casts.length < 400) {
            cur.casts.push({ t, n: name, i: spellId, s: unquote(f[2]) });
          }
        }
        break;
      }
      case 'SPELL_ENERGIZE':
      case 'SPELL_PERIODIC_ENERGIZE': {
        readInfo(f, 12, t);
        const p = cur.players.get(f[5]);
        if (p && p.power && +f[33] === p.power.type) {
          const gained = +f[31] || 0;
          const over = +f[32] || 0;
          p.power.gen += gained;
          p.power.wasted += over;
        }
        break;
      }
      case 'SPELL_INTERRUPT': {
        const owner = resolveOwner(f[1]);
        const p = owner ? cur.players.get(owner) : null;
        if (p) {
          p.interrupts.ok += 1;
          const intSpell = unquote(f[13]);
          const intEnemy = unquote(f[6]);
          const key = intSpell + '|' + intEnemy;
          p.interrupts.spells.set(key, (p.interrupts.spells.get(key) || 0) + 1);
          if (p.interrupts.events.length < 200) {
            p.interrupts.events.push({
              t: Number((t / 1000).toFixed(2)),
              kind: 'ok',
              spell: intSpell,
              enemy: intEnemy,
            });
          }
        }
        break;
      }
      case 'SPELL_DISPEL':
      case 'SPELL_STOLEN': {
        const owner = resolveOwner(f[1]);
        const p = owner ? cur.players.get(owner) : null;
        const removedId = parseInt(f[12], 10) || 0;
        const removedName = unquote(f[13]);
        if (removedId && !spellNames.has(removedId)) spellNames.set(removedId, removedName);
        const friendlyTarget = isFriendly(f[5], f[7]);
        if (friendlyTarget) cur.dispellable.add(removedId);
        if (p) {
          if (friendlyTarget) {
            p.dispels.count += 1;
            const aura = cur.auras.get(auraKey(removedId, f[5]));
            if (aura && aura.lastApplied !== undefined) {
              p.dispels.reaction += Math.max(0, t - aura.lastApplied);
              p.dispels.reactionN += 1;
            }
          } else {
            p.dispels.purges += 1;
          }
          p.dispels.spells.set(removedName, (p.dispels.spells.get(removedName) || 0) + 1);
          if (p.dispels.events.length < 200) {
            p.dispels.events.push({
              t: Number((t / 1000).toFixed(2)),
              kind: friendlyTarget ? 'dispel' : 'purge',
              spell: removedName,
            });
          }
        }
        break;
      }
      case 'SWING_MISSED':
      case 'SPELL_MISSED':
      case 'RANGE_MISSED': {
        const p = cur.players.get(f[5]);
        if (p) {
          const kind = ev === 'SWING_MISSED' ? f[9] : f[12];
          if (kind === 'DODGE' || kind === 'PARRY' || kind === 'MISS') p.avoided += 1;
          if (ev === 'SWING_MISSED' && isNpcGuid(f[1]) && !cur.owners.has(f[1])) {
            const srcNameClean = unquote(f[2]) || 'Enemy';
            let list = cur.aggroEvents.get(srcNameClean);
            if (!list) {
              list = [];
              cur.aggroEvents.set(srcNameClean, list);
            }
            list.push({ t, guid: f[5], npcId: npcIdOf(f[1]) });
          }
        }
        break;
      }
      case 'UNIT_DIED':
      case 'UNIT_DESTROYED':
        handleDeath(f, t);
        break;
      case 'ENVIRONMENTAL_DAMAGE': {
        const p = cur.players.get(f[5]);
        const amount = +f[f.length - 10] || 0;
        if (p && amount > 0) {
          p.damageTaken += amount;
          const label = unquote(f[f.length - 11] || 'Environment');
          bump(p.taken, -1, label.charAt(0) + label.slice(1).toLowerCase(), amount, false);
          pushRecent(p, { t, k: 'd', s: 'Environment', a: label.charAt(0) + label.slice(1).toLowerCase(), i: 0, v: amount, o: 0, b: 0, h: p.lastHp });
        }
        break;
      }
      default:
        break;
    }
  }

  function computeWipePercent() {
    const all = Array.from(cur.hostiles.values()).filter((h) => h.maxHp >= 1000000);
    if (all.length === 0) return 100;
    // A boss is a unique NPC (single spawn) with a large health pool that the raid actually damaged.
    const spawnCount = new Map();
    for (const h of all) spawnCount.set(h.npcId, (spawnCount.get(h.npcId) || 0) + 1);
    const topHp = Math.max(...all.map((h) => h.maxHp));
    let bosses = all.filter((h) => spawnCount.get(h.npcId) === 1 && h.maxHp >= topHp * 0.15 && h.hits >= 10);
    if (bosses.length === 0) bosses = all.filter((h) => h.maxHp >= topHp * 0.5);
    cur.bossGuids = new Set(bosses.map((b) => b.guid));
    // Track multi-phase encounters (sequential boss spawns >15s apart or boss revives after hitting <=2% HP).
    const sortedBosses = [...bosses].sort((a, b) => a.firstT - b.firstT);
    const firstBossStart = sortedBosses[0]?.firstT ?? 0;
    let sequentialSpawns = 0;
    let maxRevives = 0;
    for (let i = 0; i < sortedBosses.length; i++) {
      const b = sortedBosses[i];
      if ((b.revives || 0) > maxRevives) maxRevives = b.revives || 0;
      if (i > 0 && b.firstT - firstBossStart >= 15000) sequentialSpawns += 1;
    }
    cur.wipePhase = 1 + sequentialSpawns + maxRevives;
    const alive = bosses.filter((b) => b.hp > 0 && !b.died);
    if (alive.length === 0) return bosses.length ? 0.1 : 100;
    const hp = alive.reduce((s, b) => s + b.hp, 0);
    const max = alive.reduce((s, b) => s + b.maxHp, 0);
    return Math.max(0.1, Math.min(100, Math.round((hp / max) * 1000) / 10));
  }

  function fillSeries(arr, len, interpolate) {
    const out = new Array(len);
    let prev = -1;
    for (let i = 0; i < len; i++) {
      if (arr[i] !== undefined) {
        if (prev === -1) {
          for (let j = 0; j < i; j++) out[j] = arr[i];
        } else if (i - prev > 1) {
          for (let j = prev + 1; j < i; j++) {
            out[j] = interpolate ? arr[prev] + ((arr[i] - arr[prev]) * (j - prev)) / (i - prev) : arr[prev];
          }
        }
        out[i] = arr[i];
        prev = i;
      }
    }
    if (prev === -1) return null;
    for (let j = prev + 1; j < len; j++) out[j] = arr[prev];
    return out;
  }

  function downsample(arr, points) {
    if (!arr || arr.length === 0) return [];
    const n = Math.min(points, arr.length);
    const out = [];
    for (let i = 0; i < n; i++) {
      const from = Math.floor((i * arr.length) / n);
      const to = Math.max(from + 1, Math.floor(((i + 1) * arr.length) / n));
      let sum = 0;
      for (let j = from; j < to; j++) sum += arr[j];
      out.push({ idx: from, value: sum / (to - from) });
    }
    return out;
  }

  function buildReplay(durationMs, nameOf) {
    const len = Math.max(1, Math.ceil(durationMs / REPLAY_INTERVAL_MS) + 1);
    const units = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const candidates = [];
    for (const [guid, u] of cur.track) {
      if (u.kind === 'player') {
        const p = cur.players.get(guid);
        if (!p) continue;
        candidates.push({ guid, u, kind: 'player', p });
      } else {
        const h = cur.hostiles.get(guid);
        if (!h || !h.name) continue;
        const life = h.lastT - h.firstT;
        const isBoss = cur.bossGuids && cur.bossGuids.has(guid);
        if (!isBoss && (life < 5000 || h.maxHp < 3000000)) continue;
        candidates.push({ guid, u, kind: isBoss ? 'boss' : 'add', h });
      }
    }
    // Keep the payload bounded: every boss, then the longest-lived adds.
    const adds = candidates.filter((c) => c.kind === 'add').sort((a, b) => (b.h.lastT - b.h.firstT) - (a.h.lastT - a.h.firstT)).slice(0, 24);
    const keep = candidates.filter((c) => c.kind !== 'add').concat(adds);

    for (const c of keep) {
      const xs = fillSeries(c.u.xs, len, true);
      const ys = fillSeries(c.u.ys, len, true);
      const hp = fillSeries(c.u.hp, len, false);
      if (!xs || !ys) continue;
      for (let i = 0; i < len; i++) {
        if (xs[i] < minX) minX = xs[i];
        if (xs[i] > maxX) maxX = xs[i];
        if (ys[i] < minY) minY = ys[i];
        if (ys[i] > maxY) maxY = ys[i];
      }
      c.xs = xs;
      c.ys = ys;
      c.hpS = hp;
    }
    if (!Number.isFinite(minX)) return null;

    const deathsByGuid = new Map();
    for (const d of cur.deaths) {
      if (!deathsByGuid.has(d.guid)) deathsByGuid.set(d.guid, []);
      deathsByGuid.get(d.guid).push(Math.round(d.t / 100) / 10);
    }

    for (const c of keep) {
      if (!c.xs) continue;
      let from = 0;
      let to = len - 1;
      if (c.kind !== 'player') {
        from = Math.max(0, Math.floor(c.h.firstT / REPLAY_INTERVAL_MS));
        to = Math.min(len - 1, Math.ceil((c.h.diedAt !== undefined ? c.h.diedAt : c.h.lastT) / REPLAY_INTERVAL_MS));
      }
      let pos = '';
      let hp = '';
      for (let i = from; i <= to; i++) {
        // Half-yard resolution, relative to the bounding box.
        pos += enc90(Math.round((c.xs[i] - minX) * 2)) + enc90(Math.round((c.ys[i] - minY) * 2));
        hp += ch90(Math.round((c.hpS ? c.hpS[i] : 100) / 2));
      }
      if (c.kind === 'player') {
        units.push({
          id: c.guid, name: nameOf(c.guid), kind: 'player', class: c.p.class, spec: c.p.spec, role: c.p.role,
          pos, hp, deaths: deathsByGuid.get(c.guid) || [],
        });
      } else {
        units.push({ id: c.guid, name: c.h.name, kind: c.kind, pos, hp, from, to, maxHp: c.h.maxHp });
      }
    }

    const bounds = mapBounds.get(cur.uiMapId) || null;
    return {
      intervalMs: REPLAY_INTERVAL_MS,
      samples: len,
      // World-space box (yards) that the half-yard offsets are relative to.
      box: { minX: Math.round(minX * 10) / 10, maxX: Math.round(maxX * 10) / 10, minY: Math.round(minY * 10) / 10, maxY: Math.round(maxY * 10) / 10 },
      map: bounds ? { id: cur.uiMapId, name: bounds.name, x0: bounds.x0, x1: bounds.x1, y0: bounds.y0, y1: bounds.y1 } : null,
      units,
      casts: cur.casts.map((c) => ({ t: Math.round(c.t / 100) / 10, name: c.n, id: c.i, source: c.s })),
      bloodlust: cur.bloodlust.map((t) => Math.round(t / 100) / 10),
    };
  }

  function finishPull(f, endT) {
    const pull = cur;
    cur = null;
    if (!pull.include) return;
    cur = pull; // helpers below read `cur`

    const reportedMs = f ? parseInt(f[6], 10) || 0 : 0;
    const durationMs = Math.max(1000, reportedMs || endT);
    const durationSeconds = Math.max(1, Math.floor(durationMs / 1000));
    const durationExact = durationMs / 1000;
    const isKill = f ? f[5] === '1' : false;

    // Most common map id among tracked snapshots is not logged per unit, so use the last MAP_CHANGE.
    let lastMap = 0;
    for (const id of mapBounds.keys()) lastMap = id;
    cur.uiMapId = lastMap;

    // Close out auras still running at the end of the pull.
    for (const a of cur.auras.values()) {
      if (a.active) {
        a.total += Math.max(0, durationMs - a.since);
        a.active = false;
      }
      if (!a.name) a.name = spellNames.get(a.id) || KNOWN_FOLIO_SPELLS[a.id] || '';
    }

    const wipePercentage = isKill ? 0 : computeWipePercent();
    if (isKill) computeWipePercent();

    const nameOf = (guid) => playerNames.get(guid)?.name || `Player-${guid.slice(-4)}`;
    const classOf = (guid) => cur.players.get(guid)?.class || 'Warrior';

    const finishAbilities = (map, limit, castCounts) =>
      Array.from(map.values())
        .filter((a) => a.total !== 0)
        .sort((a, b) => b.total - a.total)
        .slice(0, limit)
        .map((a) => ({
          id: Math.abs(a.id),
          name: a.name,
          total: Math.round(a.total),
          count: a.count,
          ...(castCounts && castCounts.get(a.name) ? { casts: castCounts.get(a.name) } : {}),
          critCount: a.critCount,
          critRate: a.count > 0 ? Math.round((a.critCount / a.count) * 100) : 0,
          min: a.min === Infinity ? 0 : a.min,
          max: a.max,
          ...(a.overheal ? { overheal: a.overheal } : {}),
        }));

    const isFolioRune = (id, name) => Number(id) >= 1200000 && /^Rune of /i.test(String(name || '').trim());
    const folioByPlayer = new Map();
    const recordFolio = (guid, id, name) => {
      if (!isFolioRune(id, name)) return;
      let map = folioByPlayer.get(guid);
      if (!map) {
        map = new Map();
        folioByPlayer.set(guid, map);
      }
      const cleanName = String(name).trim();
      const key = cleanName.toLowerCase();
      if (!map.has(key)) map.set(key, { id: Math.abs(Number(id)), name: cleanName });
    };
    for (const a of cur.auras.values()) {
      if (a.dest && a.name) recordFolio(a.dest, a.id, a.name);
    }

    const activeList = Array.from(cur.players.values()).filter(
      (p) => cur.roster || p.damage > 0 || p.healing > 0 || p.damageTaken > 0
    );

    const players = activeList
      .map((p) => {
        for (const a of p.abil.values()) recordFolio(p.guid, a.id, a.name);
        for (const a of p.heal.values()) recordFolio(p.guid, a.id, a.name);
        const folioRunes = folioByPlayer.has(p.guid) ? Array.from(folioByPlayer.get(p.guid).values()) : [];
        const damage = Math.max(0, Math.round(p.damage));
        const healing = Math.max(0, Math.round(p.healing));
        const mitigatedAmount = p.mitigatedTaken;
        const am = p.role === 'tank' ? ACTIVE_MITIGATION[p.class] : null;
        let amUptimeMs = 0;
        if (am) {
          for (const id of am.ids) {
            const a = cur.auras.get(auraKey(id, p.guid));
            if (a) amUptimeMs += a.total;
          }
        }
        return {
          guid: p.guid,
          name: nameOf(p.guid),
          realm: playerNames.get(p.guid)?.realm || '',
          class: p.class,
          spec: p.spec,
          role: p.role,
          itemLevel: p.itemLevel || 0,
          ...(p.talents && p.talents.length ? { talents: p.talents } : {}),
          ...(folioRunes.length ? { folioRunes } : {}),
          damage,
          dps: Math.round(damage / durationExact),
          exactIlvlParse: -1,
          parse: 0,
          healing,
          hps: Math.round(healing / durationExact),
          overhealing: Math.round(p.overhealing),
          damageTaken: Math.round(p.damageTaken),
          dtps: Math.round(p.damageTaken / durationExact),
          deaths: p.deaths,
          abilities: finishAbilities(p.abil, 12, p.castCounts),
          healingAbilities: finishAbilities(p.heal, 10, p.castCounts),
          damageTakenAbilities: finishAbilities(p.taken, 8),
          cooldownsUsed: [],
          mitigation: {
            unmitigated: Math.round(p.damageTaken + mitigatedAmount),
            mitigated: Math.round(mitigatedAmount),
            absorbed: Math.round(p.absorbedTaken),
            blocked: Math.round(p.blockedTaken),
            hitsTaken: p.hitsTaken,
            avoided: p.avoided,
            mitigatedPercent: p.damageTaken + mitigatedAmount > 0 ? Math.round((mitigatedAmount / (p.damageTaken + mitigatedAmount)) * 1000) / 10 : 0,
            ...(am ? { activeMitigationName: am.name, activeMitigationUptime: Math.min(100, Math.round((amUptimeMs / durationMs) * 1000) / 10) } : {}),
          },
          damageTakenTimeline: Array.from(p.dtBySec.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([sec, amt]) => [sec, Math.round(amt)]),
          castEvents: p.castEvents,
        };
      })
      .sort((a, b) => b.damage - a.damage);

    // Parse scores (0-100 vs other players of the same spec) are computed by the site from
    // all uploaded logs (src/utils/parseRanking.ts); -1 means "not ranked".
    for (const p of players) {
      p.parse = -1;
      p.exactIlvlParse = -1;
    }

    const deaths = cur.deaths.map((d) => ({
      timestamp: fmtClock(d.t / 1000),
      timestampMs: Math.round(d.t),
      playerName: nameOf(d.guid),
      playerClass: classOf(d.guid),
      killingAbility: d.killingAbility,
      killingAbilityId: d.killingAbilityId,
      killingSource: d.killingSource,
      hadKillingBlow: d.hadKillingBlow,
      amount: Math.round(d.amount),
      overkill: Math.round(d.overkill),
      overSeconds: Math.round(d.overSeconds * 10) / 10,
      oneShot: d.oneShot,
      lastHits: d.lastHits,
      damageTaken: Math.round(d.damageTaken),
      healingReceived: Math.round(d.healingReceived),
      eventsLeadingUp: d.events.map((e) => ({
        timeOffset: `-${((d.t - e.t) / 1000).toFixed(1)}s`,
        type: e.k === 'd' ? 'damage' : 'heal',
        source: e.s,
        ability: e.a,
        abilityId: e.i,
        amount: Math.round(e.v + e.o),
        ...(e.o ? { overkill: Math.round(e.o) } : {}),
        ...(e.b ? { absorbed: Math.round(e.b) } : {}),
        currentHpPercent: Math.max(0, Math.round(e.h)),
      })),
    }));

    // ---- Buffs & debuffs ----
    const buffAgg = new Map();
    const debuffAgg = new Map();
    for (const a of cur.auras.values()) {
      if (!a.name || a.total <= 0) continue;
      const target = a.isDebuff ? debuffAgg : buffAgg;
      let g = target.get(a.id);
      if (!g) {
        g = { id: a.id, name: a.name, applied: 0, total: 0, maxStacks: 0, players: [], sources: new Map() };
        target.set(a.id, g);
      }
      g.applied += a.applied;
      g.total += a.total;
      if (a.maxStacks > g.maxStacks) g.maxStacks = a.maxStacks;
      g.players.push({ guid: a.dest, ms: a.total, stacks: a.maxStacks, applied: a.applied });
      const srcLabel = isPlayerGuid(a.src) ? nameOf(a.src) : a.src || '';
      if (srcLabel) g.sources.set(srcLabel, (g.sources.get(srcLabel) || 0) + 1);
    }
    const raidSize = Math.max(1, players.length);
    const pctOf = (ms) => Math.min(100, Math.round((ms / durationMs) * 1000) / 10);
    const categorize = (g, avgPct) => {
      const n = g.name.toLowerCase();
      if (BLOODLUST_IDS.has(g.id)) return 'raid_buff';
      if (n.includes('potion') || n.includes('healthstone')) return 'potion';
      if (n.includes('flask') || n.includes('well fed') || n.includes('augment') || n.includes('rune of') || n.includes('oil')) return 'utility';
      if (g.players.length >= raidSize * 0.75 && avgPct >= 85) return 'raid_buff';
      if (avgPct < 40) return 'cooldown';
      return 'utility';
    };
    const buffsData = Array.from(buffAgg.values())
      .map((g) => {
        const avgMs = g.total / g.players.length;
        const avgPct = pctOf(avgMs);
        return {
          id: g.id,
          name: g.name,
          icon: '',
          category: categorize(g, avgPct),
          uptimePercent: avgPct,
          uptimeSeconds: Math.round(avgMs / 1000),
          appliedCount: g.applied,
          playerCount: g.players.length,
          score: g.total,
          players: g.players
            .sort((a, b) => b.ms - a.ms)
            .map((x) => ({ name: nameOf(x.guid), uptimePercent: pctOf(x.ms) })),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map(({ score, ...rest }) => rest);

    const debuffsData = Array.from(debuffAgg.values())
      .map((g) => {
        const source = Array.from(g.sources.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Encounter';
        let damage = 0;
        const affected = g.players.map((x) => {
          const dmg = cur.debuffDamage.get(g.id + '|' + x.guid) || cur.debuffDamage.get(g.name + '|' + x.guid) || 0;
          damage += dmg;
          return {
            name: nameOf(x.guid), stacks: x.stacks, damageTaken: Math.round(dmg),
            applications: x.applied, uptimePercent: pctOf(x.ms),
          };
        });
        const fromPlayer = g.players.length > 0 && Array.from(g.sources.keys()).every((s) => players.some((p) => p.name === s));
        return {
          id: g.id,
          name: g.name,
          icon: '',
          source,
          type: cur.dispellable.has(g.id) ? 'magic' : 'mechanic',
          applicationsCount: g.applied,
          maxStacks: g.maxStacks,
          uptimePercent: pctOf(g.total / g.players.length),
          totalDamageCaused: Math.round(damage),
          dispellable: cur.dispellable.has(g.id),
          targetCount: g.players.length,
          fromPlayer,
          affectedPlayers: affected.sort((a, b) => b.damageTaken - a.damageTaken || b.uptimePercent - a.uptimePercent),
          events: Array.from((cur.debuffEvents.get(g.id) || new Map()).entries())
            .sort((a, b) => a[0] - b[0])
            .map(([sec, b]) => ({ t: sec, a: b.a, d: Math.round(b.d) })),
        };
      })
      .sort((a, b) => Number(a.fromPlayer) - Number(b.fromPlayer) || b.totalDamageCaused - a.totalDamageCaused || b.applicationsCount - a.applicationsCount)
      .slice(0, 32);

    // ---- Interrupts & dispels ----
    const interruptsData = activeList
      .filter((p) => p.interrupts.ok > 0 || p.interrupts.casts > 0)
      .map((p) => {
        const casts = Math.max(p.interrupts.casts, p.interrupts.ok);
        return {
          playerGuid: p.guid,
          playerName: nameOf(p.guid),
          playerClass: p.class,
          interruptsSuccessful: p.interrupts.ok,
          interruptsMissed: casts - p.interrupts.ok,
          interruptPercent: casts > 0 ? Math.round((p.interrupts.ok / casts) * 100) : 0,
          stunsCount: 0,
          disorientsCount: 0,
          silencesCount: 0,
          spellsInterrupted: Array.from(p.interrupts.spells.entries())
            .map(([key, count]) => ({ spellName: key.split('|')[0], enemyName: key.split('|')[1], count }))
            .sort((a, b) => b.count - a.count),
          events: p.interrupts.events,
        };
      })
      .sort((a, b) => b.interruptsSuccessful - a.interruptsSuccessful);

    const dispelsData = activeList
      .filter((p) => p.dispels.count > 0 || p.dispels.purges > 0)
      .map((p) => ({
        playerGuid: p.guid,
        playerName: nameOf(p.guid),
        playerClass: p.class,
        dispelsCount: p.dispels.count,
        offensivePurges: p.dispels.purges,
        avgReactionTimeSec: p.dispels.reactionN > 0 ? Math.round((p.dispels.reaction / p.dispels.reactionN) / 100) / 10 : 0,
        dispelledAbilities: Array.from(p.dispels.spells.entries())
          .map(([debuffName, count]) => ({ debuffName, count, icon: '' }))
          .sort((a, b) => b.count - a.count),
        events: p.dispels.events,
      }))
      .sort((a, b) => b.dispelsCount + b.offensivePurges - (a.dispelsCount + a.offensivePurges));

    // ---- Enemy abilities ----
    const bossNpcIds = new Set();
    if (cur.bossGuids) for (const g of cur.bossGuids) bossNpcIds.add(npcIdOf(g));
    const bossHostiles = Array.from(cur.enemySources.values())
      .filter((h) => h.damage > 0 || h.healing > 0)
      .sort((a, b) => b.damage - a.damage)
      .slice(0, 12)
      .map((h) => ({
        guid: h.key,
        name: h.name,
        type: bossNpcIds.has(h.key) ? 'boss' : 'add',
        totalDamageDealt: Math.round(h.damage),
        dps: Math.round(h.damage / durationExact),
        totalHealingDone: Math.round(h.healing),
        hps: Math.round(h.healing / durationExact),
        abilities: Array.from(h.abilities.values())
          .filter((a) => a.damage > 0 || a.healing > 0)
          .sort((a, b) => b.damage - a.damage)
          .slice(0, 14)
          .map((a) => ({
            id: a.id,
            name: a.name,
            source: h.name,
            school: schoolName(a.school),
            damageTotal: Math.round(a.damage),
            dps: Math.round(a.damage / durationExact),
            healingTotal: Math.round(a.healing),
            hps: Math.round(a.healing / durationExact),
            hits: a.hits,
            casts: a.casts,
            avgHit: a.hits > 0 ? Math.round(a.damage / a.hits) : 0,
            maxHit: Math.round(a.max),
            targetsHitCount: a.targets.size,
            targetPlayers: Array.from(a.targets.entries())
              .sort((x, y) => y[1] - x[1])
              .slice(0, 6)
              .map(([guid, dmg]) => ({ name: nameOf(guid), class: classOf(guid), damage: Math.round(dmg) })),
          })),
      }));

    // ---- Real Boss/Add Aggro Timeline & Estimated Threat ----
    const meleeHitsByPlayer = new Map();
    const aggroSecByPlayer = new Map();
    const enemiesByPlayer = new Map();
    const aggroTimeline = [];
    for (const [enemyName, evs] of cur.aggroEvents.entries()) {
      if (!evs || evs.length === 0) continue;
      evs.sort((a, b) => a.t - b.t);
      const isBossEnemy = evs.some((e) => bossNpcIds.has(e.npcId));
      const segments = [];
      for (const e of evs) {
        const sec = Math.max(0, Math.round((e.t / 1000) * 10) / 10);
        meleeHitsByPlayer.set(e.guid, (meleeHitsByPlayer.get(e.guid) || 0) + 1);
        let eset = enemiesByPlayer.get(e.guid);
        if (!eset) {
          eset = new Set();
          enemiesByPlayer.set(e.guid, eset);
        }
        eset.add(enemyName);
        const last = segments[segments.length - 1];
        if (last && last.targetGuid === e.guid && sec - last.endSec <= 12) {
          last.endSec = sec;
          last.hits += 1;
        } else {
          const pl = cur.players.get(e.guid);
          segments.push({
            targetGuid: e.guid,
            targetName: nameOf(e.guid),
            targetClass: pl?.class || 'Warrior',
            targetRole: pl?.role || 'dps',
            startSec: sec,
            endSec: sec,
            hits: 1,
          });
        }
      }
      for (const seg of segments) {
        const dur = Math.max(1.5, seg.endSec - seg.startSec);
        aggroSecByPlayer.set(seg.targetGuid, (aggroSecByPlayer.get(seg.targetGuid) || 0) + dur);
      }
      const enemyTaunts = cur.taunts
        .filter((x) => x.enemyName.toLowerCase() === enemyName.toLowerCase())
        .slice(0, 80)
        .map((x) => ({
          sec: Math.max(0, Math.round((x.t / 1000) * 10) / 10),
          timestamp: fmtClock(x.t / 1000),
          playerName: nameOf(x.guid),
          playerClass: classOf(x.guid),
          spellName: x.spellName,
        }));
      aggroTimeline.push({
        enemyName,
        isBoss: isBossEnemy,
        totalMeleeHits: evs.length,
        segments: segments.slice(0, 60),
        taunts: enemyTaunts,
      });
    }
    aggroTimeline.sort((a, b) => Number(b.isBoss) - Number(a.isBoss) || b.totalMeleeHits - a.totalMeleeHits);
    const trimmedAggroTimeline = aggroTimeline.slice(0, 10);

    const rawThreat = players.map((p) => {
      const tankMult = p.role === 'tank' ? 5.0 : 1.0;
      const taunts = cur.playerTauntCounts.get(p.guid) || 0;
      const estThreat = Math.round(p.damage * tankMult + p.healing * 0.5 + taunts * 50000);
      return {
        playerGuid: p.guid,
        playerName: p.name,
        playerClass: p.class,
        role: p.role,
        currentThreat: estThreat,
        threatPercent: 0,
        isCurrentTarget: false,
        tps: Math.round(estThreat / durationExact),
        tauntCount: taunts,
        meleeHitsTaken: meleeHitsByPlayer.get(p.guid) || 0,
        aggroSeconds: Math.round((aggroSecByPlayer.get(p.guid) || 0) * 10) / 10,
        enemiesTanked: Array.from(enemiesByPlayer.get(p.guid) || []).slice(0, 6),
      };
    });
    rawThreat.sort((a, b) => b.currentThreat - a.currentThreat);
    const topThreat = rawThreat[0]?.currentThreat || 1;
    const primaryBossSegs = trimmedAggroTimeline[0]?.segments || [];
    const lastBossTargetGuid = primaryBossSegs[primaryBossSegs.length - 1]?.targetGuid || rawThreat[0]?.playerGuid;
    const threatData = rawThreat.map((t, idx) => ({
      ...t,
      threatPercent: Math.round((t.currentThreat / topThreat) * 100),
      isCurrentTarget: t.playerGuid === lastBossTargetGuid,
      ...(idx === 0 && trimmedAggroTimeline.length > 0 ? { aggroTimeline: trimmedAggroTimeline } : {}),
    }));

    // ---- Replay + resources ----
    const replay = buildReplay(durationMs, nameOf);
    const resourcesData = buildResources(replay, durationMs, nameOf, activeList);

    const stableStartMs = Number.isFinite(pull.startClock) ? Math.round(pull.startClock) : 0;
    const stablePullId =
      stableStartMs > 0
        ? `pull-${pull.encounterId || 0}-${stableStartMs}`
        : `pull-${pull.index}`;

    const builtPull = {
      id: stablePullId,
      pullNumber: pull.index,
      encounterId: pull.encounterId,
      bossName: pull.bossName,
      zoneName: pull.zone || zoneName || pull.bossName,
      difficulty: pull.difficulty,
      durationSeconds,
      durationFormatted: fmtClock(durationSeconds),
      isKill,
      wipePercentage,
      ...(cur.wipePhase && cur.wipePhase > 1 ? { wipePhase: cur.wipePhase } : {}),
      startTime: 0,
      endTime: durationMs,
      totalDamage: players.reduce((s, p) => s + p.damage, 0),
      totalHealing: players.reduce((s, p) => s + p.healing, 0),
      totalDamageTaken: players.reduce((s, p) => s + p.damageTaken, 0),
      players,
      deaths,
      bossHostiles,
      threatData,
      buffsData,
      debuffsData,
      interruptsData,
      dispelsData,
      resourcesData,
      ...(replay ? { replay } : {}),
      ...(activeChallenge && pull.difficulty === 'Mythic+'
        ? {
            isMythicPlusRun: false,
            keystoneLevel: activeChallenge.keystoneLevel,
            challengeModeId: activeChallenge.challengeModeId,
            dungeonName: activeChallenge.dungeonName,
            affixes: activeChallenge.affixes,
          }
        : {}),
      parserVersion: 6,
    };
    if (activeChallenge && pull.difficulty === 'Mythic+') {
      // Explicit pending timer state until CHALLENGE_MODE_END finalizes timed = true | false
      if (builtPull.timed === undefined) {
        builtPull.timed = null;
      }
      for (const p of players) {
        const cp = getChallengePlayer(p.guid);
        if (cp) {
          if (p.name && p.name !== 'Unknown') cp.name = p.name;
          if (p.realm) cp.realm = p.realm;
          if (p.class) cp.class = p.class;
          if (p.spec && p.spec !== 'DPS') cp.spec = p.spec;
          if (p.role) cp.role = p.role;
          if (p.itemLevel > 0) cp.itemLevel = p.itemLevel;
        }
      }
      activeChallenge.pullRefs.push(builtPull);
    }
    const shouldEmit = !options.shouldEmitPull || Boolean(options.shouldEmitPull(pull.index, pull.encounterId));
    if (shouldEmit) {
      if (options.retainPulls !== false) {
        pulls.push(builtPull);
      }
      if (options.onPull) options.onPull(builtPull);
    }
    cur = null;
  }

  function buildResources(replay, durationMs, nameOf, activeList) {
    const out = [];
    const POINTS = 60;

    const lenAll = Math.max(1, Math.ceil(durationMs / REPLAY_INTERVAL_MS) + 1);
    const stepSec = Math.max(1, Math.round((lenAll / Math.min(POINTS, lenAll)) * (REPLAY_INTERVAL_MS / 1000) * 10) / 10);
    {
      const hpPlayers = [];
      for (const p of activeList) {
        const tr = cur.track.get(p.guid);
        const series = tr ? fillSeries(tr.hp, lenAll, false) : null;
        if (!series) continue;
        const u = { id: p.guid, name: nameOf(p.guid), class: p.class, spec: p.spec };
        const avg = series.reduce((s, v) => s + v, 0) / series.length;
        let low = 100;
        for (const v of series) if (v < low) low = v;
        hpPlayers.push({
          playerGuid: u.id,
          playerName: u.name,
          playerClass: u.class,
          spec: u.spec,
          avgResource: Math.round(avg * 10) / 10,
          peakResource: 100,
          lowestResource: Math.round(low),
          resourceGenerated: 0,
          resourceSpent: 0,
          resourceWasted: 0,
          efficiencyPercent: Math.round(avg),
          series: downsample(series, POINTS).map((s) => Math.round(s.value)),
          stepSec,
          deaths: p.deaths,
        });
      }
      if (hpPlayers.length) {
        out.push({
          resource: 'hit_points', label: 'Health', unit: '%',
          applicableClasses: Array.from(new Set(hpPlayers.map((p) => p.playerClass))),
          playersData: hpPlayers.sort((a, b) => a.avgResource - b.avgResource),
        });
      }
    }

    const len = Math.max(1, Math.ceil(durationMs / REPLAY_INTERVAL_MS) + 1);
    const byType = new Map();
    for (const p of activeList) {
      const pw = p.power;
      if (!pw || pw.n < 5) continue;
      const meta = POWER_TYPES[pw.type];
      if (!meta) continue;
      const isMana = pw.type === 0;
      // Rage, runic power etc. are logged in tenths.
      const scale = isMana ? 1 : pw.max >= 5000 ? 100 : pw.max >= 1000 ? 10 : 1;
      const filled = fillSeries(pw.samples, len, false) || [];
      const series = filled.map((v) => (isMana ? (v / pw.max) * 100 : v / scale));
      const gen = pw.gen;
      const wasted = pw.wasted;
      const entry = {
        playerGuid: p.guid,
        playerName: nameOf(p.guid),
        playerClass: p.class,
        spec: p.spec,
        avgResource: Math.round((isMana ? (pw.sum / pw.n / pw.max) * 100 : pw.sum / pw.n / scale) * 10) / 10,
        peakResource: Math.round(isMana ? (pw.peak / pw.max) * 100 : pw.peak / scale),
        maxResource: isMana ? 100 : Math.round(pw.max / scale),
        resourceGenerated: Math.round(gen),
        resourceSpent: Math.round(pw.spent / scale),
        resourceWasted: Math.round(wasted),
        efficiencyPercent: gen > 0 ? Math.max(0, Math.round(((gen - wasted) / gen) * 100)) : 100,
        series: downsample(series, POINTS).map((s) => Math.round(s.value)),
        stepSec,
      };
      const key = meta[0];
      if (!byType.has(key)) byType.set(key, { resource: key, label: meta[1], unit: meta[2], applicableClasses: [], playersData: [] });
      const group = byType.get(key);
      group.playersData.push(entry);
      if (!group.applicableClasses.includes(p.class)) group.applicableClasses.push(p.class);
    }
    for (const g of byType.values()) out.push(g);
    return out;
  }

  function schoolName(mask) {
    switch (mask) {
      case 1: return 'Physical';
      case 2: return 'Holy';
      case 4: return 'Fire';
      case 8: return 'Nature';
      case 16: return 'Frost';
      case 32: return 'Shadow';
      case 64: return 'Arcane';
      case 124: case 127: case 126: return 'Chaos';
      default:
        if (mask & 32) return 'Shadow';
        if (mask & 8) return 'Nature';
        if (mask & 4) return 'Fire';
        if (mask & 16) return 'Frost';
        return 'Physical';
    }
  }

  return {
    /** Date of the first encounter seen in the log (null until one has started). */
    get logDate() {
      return logDate;
    },
    processLine(line) {
      if (line.length > 20) handleLine(line);
    },
    markActiveChallengeIncomplete() {
      if (activeChallenge) activeChallenge.incompleteRun = true;
    },
    finish() {
      // A log that ends mid-pull: keep it as a wipe unless the caller is selecting encounters by id.
      if (cur && !options.shouldIncludePull) finishPull(null, cur.lastClock + cur.dayOffset - cur.startClock);
      cur = null;
      return { pulls, zoneName: pulls[0]?.zoneName || zoneName, logDate };
    },
  };
}
