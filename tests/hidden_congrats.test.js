"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const indexPath = path.join(__dirname, "..", "index.html");
const html = fs.readFileSync(indexPath, "utf8");
const start = html.indexOf("<!-- GAME_LOGIC_START -->");
const end = html.indexOf("<!-- GAME_LOGIC_END -->");
if (start < 0 || end < start) throw new Error("GAME_LOGIC markers missing");
let block = html.slice(start, end);
block = block.replace(/^\s*<!-- GAME_LOGIC_START -->\s*/, "");
block = block.replace(/<script[^>]*>/, "");
block = block.replace(/<\/script>\s*$/, "");
const context = {};
vm.createContext(context);
vm.runInContext(block, context, { filename: indexPath });
const L = context.AgentTycoonLogic;
if (!L || typeof L.noteHiddenCongrats !== "function" || typeof L.defaultState !== "function") {
  throw new Error("AgentTycoonLogic did not export the hidden-congrats hook");
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function snapStats(state) {
  const out = {};
  L.STAT_KEYS.forEach(function (key) { out[key] = state.stats[key]; });
  return JSON.stringify(out);
}

function countId(state, id) {
  return L.normalizeHiddenCongrats(state && state.hiddenCongrats).filter(function (item) { return item.id === id; }).length;
}

function quarterOf(state, id) {
  const hit = L.normalizeHiddenCongrats(state && state.hiddenCongrats).find(function (item) { return item.id === id; });
  return hit ? hit.quarter : null;
}

function memoryStorage() {
  const bag = Object.create(null);
  return {
    getItem: function (key) { return Object.prototype.hasOwnProperty.call(bag, key) ? bag[key] : null; },
    setItem: function (key, value) { bag[key] = String(value); },
    removeItem: function (key) { delete bag[key]; }
  };
}

function seedList() {
  const out = ["AB12CD"];
  for (let n = 1; n <= 600; n += 1) out.push(L.seedFromNumber(n));
  return out;
}

function firstHit(label, fn) {
  const seeds = seedList();
  for (let i = 0; i < seeds.length; i += 1) {
    const hit = fn(seeds[i]);
    if (hit) return hit;
  }
  throw new Error(label + "：600 顆種子內沒有打到。不要放寬條件，也不要借用 simulate() 在未結束時寫入 retired 的後備。");
}

function openGame(seed, cards) {
  const options = { talents: {} };
  if (cards) options.agentCards = cards;
  return L.defaultState(seed, options);
}

function replay(seed, cards, actions) {
  let state = openGame(seed, cards);
  actions.forEach(function (action) {
    if (action.type === "upgrade") state = L.upgradeBuilding(state, "rd_lab");
    else if (action.type === "decision") state = L.chooseDecision(state, action.id);
    else if (action.type === "event") state = L.resolveEvent(state, action.option);
    else if (action.type === "settle") state = L.settleQuarter(state);
  });
  return state;
}

function playDecisions(seed, cards, decisions) {
  let state = openGame(seed, cards);
  const actions = [];
  decisions.forEach(function (id) {
    if (state.ending || state.phase !== "decision") return;
    actions.push({ type: "decision", id: id });
    state = L.chooseDecision(state, id);
    while (state.phase === "event" && !state.ending) {
      const event = L.getCurrentEvent(state);
      actions.push({ type: "event", id: event ? event.id : "", option: 0 });
      state = L.resolveEvent(state, 0);
    }
  });
  return { state: state, actions: actions };
}

function runPolicy(seed, decide, choose, stop) {
  let state = openGame(seed);
  const actions = [];
  let guard = 0;
  while (!state.ending && guard < 90) {
    guard += 1;
    if (stop && stop(state)) break;
    if (state.phase === "decision") {
      const id = decide(state);
      actions.push({ type: "decision", id: id });
      state = L.chooseDecision(state, id);
    } else if (state.phase === "event") {
      const event = L.getCurrentEvent(state);
      const option = choose(state, event);
      actions.push({ type: "event", id: event ? event.id : "", option: option });
      state = L.resolveEvent(state, option);
    } else {
      actions.push({ type: "settle" });
      state = L.settleQuarter(state);
    }
  }
  return { state: state, actions: actions };
}

function projected(state, decisionId) {
  const preview = L.previewDecision(state, decisionId);
  const effects = (preview.decision && preview.decision.effects) || {};
  return {
    cash: state.stats.cash + (Number(effects.cash) || 0),
    valuation: state.stats.valuation + (Number(effects.valuation) || 0),
    compute: state.stats.compute + (Number(effects.compute) || 0),
    reliability: state.stats.reliability + (Number(effects.reliability) || 0),
    buzz: state.stats.buzz + (Number(effects.buzz) || 0),
    techDebt: state.stats.techDebt + (Number(effects.techDebt) || 0)
  };
}

function instantLoss(state, stats) {
  if (!stats) return true;
  if (stats.cash < 0) return true;
  if (stats.valuation >= state.goal) return true;
  if (stats.techDebt >= L.ENDING_RULES.burnout.techDebt) return true;
  if (stats.reliability <= L.ENDING_RULES.burnout.reliability) return true;
  return false;
}

function probeDecision(state, decisionId, choose) {
  let next = L.chooseDecision(state, decisionId);
  let guard = 0;
  while (next.phase === "event" && !next.ending && guard < 8) {
    guard += 1;
    const event = L.getCurrentEvent(next);
    next = L.resolveEvent(next, choose(next, event));
  }
  return next;
}

function chooseScored(state, event, prefs) {
  prefs = prefs || {};
  if (!event) return 0;
  const options = L.eventOptions(event);
  if (prefs.forceFlag) {
    const flagged = options.findIndex(function (option) {
      return (option.flags || []).indexOf(prefs.forceFlag) >= 0;
    });
    if (flagged >= 0) return flagged;
  }
  if (prefs.forceEnding && event.id === prefs.forceEvent) {
    const ended = options.findIndex(function (option) { return option.ending === prefs.forceEnding; });
    if (ended >= 0) return ended;
  }
  let best = 0;
  let bestScore = -1e15;
  const quiet = L.ENDING_RULES.quietExit;
  options.forEach(function (option, index) {
    const effects = option.effects || {};
    const cash = state.stats.cash + (Number(effects.cash) || 0);
    const val = state.stats.valuation + (Number(effects.valuation) || 0);
    const rel = state.stats.reliability + (Number(effects.reliability) || 0);
    const debt = state.stats.techDebt + (Number(effects.techDebt) || 0);
    let score = (Number(effects.cash) || 0);
    score -= Math.max(0, Number(effects.techDebt) || 0) * 3;
    if (option.ending && option.ending !== prefs.allowEnding) score -= 1e12;
    if (cash < 0) score -= 1e9;
    if (debt >= L.ENDING_RULES.burnout.techDebt) score -= 1e8;
    if (rel <= L.ENDING_RULES.burnout.reliability) score -= 1e8;
    if (val >= state.goal) score -= 1e7;
    if (prefs.keepShadow) {
      if (val < 420) score -= 5000;
      if (cash > 115) score -= (cash - 115) * 8;
      if (cash < 36) score -= (36 - cash) * 6;
    }
    if (prefs.keepAcquire) {
      if (val < 360) score -= 4000;
      if (rel < 35) score -= 3000;
      if (debt > 108) score -= (debt - 108) * 40;
    }
    if (prefs.keepRetired) {
      const inQuiet = state.quarter > quiet.afterQuarter && cash >= quiet.cash && val >= quiet.valuation && rel >= quiet.reliability && debt <= quiet.techDebt;
      if (inQuiet) score -= 1e6;
      if (rel >= quiet.reliability) score -= (rel - quiet.reliability + 1) * 25;
      if (debt >= L.ENDING_RULES.burnout.techDebt - 8) score -= 2500;
    }
    if (prefs.cashForLab) {
      score += (Number(effects.cash) || 0) * 5;
      if (val >= state.goal - 100) score -= 4000;
      score -= Math.max(0, debt - 80) * 4;
    }
    if (score > bestScore) {
      bestScore = score;
      best = index;
    }
  });
  return best;
}

function chooseStayIndependent(state, event) {
  return chooseScored(state, event, { forceFlag: "stayed_independent", keepShadow: true });
}

function chooseAvoidAcquired(state, event) {
  if (event && event.id === "acquihire_ping") return 1;
  return 0;
}

function chooseTakeAcquired(state, event) {
  return chooseScored(state, event, {
    forceEnding: "acquired",
    forceEvent: "acquihire_ping",
    allowEnding: "acquired",
    keepAcquire: true
  });
}

function chooseRetired(state, event) {
  return chooseScored(state, event, { keepRetired: true });
}

function decideStay(state) {
  const ids = ["compute", "polish", "hype", "consult", "hire"];
  let fallback = null;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const stats = projected(state, id);
    if (instantLoss(state, stats)) continue;
    const probed = probeDecision(state, id, chooseStayIndependent);
    if ((probed.flags || []).indexOf("stayed_independent") >= 0 || countId(probed, "stayed_independent") === 1) return id;
    let score = 0;
    if (state.quarter >= 5 && stats.valuation >= 420 && stats.cash <= 115) score += 5000;
    if (stats.cash > 115) score -= (stats.cash - 115) * 3;
    if (stats.cash < 48) score -= (48 - stats.cash) * 4;
    if (stats.valuation < 420) score -= (420 - stats.valuation);
    if (stats.techDebt > 88) score -= (stats.techDebt - 88) * 12;
    if (stats.reliability < 18) score -= 300;
    if (stats.buzz > 78) score -= 200;
    if (!fallback || score > fallback.score) fallback = { id: id, score: score };
  }
  return fallback ? fallback.id : "consult";
}

function decideAcquire(state) {
  const ids = ["consult", "hype", "polish", "compute", "hire"];
  if ((state.fundraiseCount || 0) === 0 && state.stats.techDebt <= 48) ids.push("fundraise");
  let fallback = null;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const stats = projected(state, id);
    if (instantLoss(state, stats)) continue;
    if (stats.techDebt > 108) continue;
    const probed = probeDecision(state, id, chooseTakeAcquired);
    if (probed.ending === "acquired") return id;
    let score = probed.ending ? -2000 : 120;
    if (state.quarter >= 4 && stats.valuation >= 360 && stats.reliability >= 35 && stats.techDebt <= 108) score += 600;
    if (stats.valuation < 360) score -= (360 - stats.valuation);
    if (stats.reliability < 35) score -= (35 - stats.reliability) * 8;
    if (stats.techDebt > 90) score -= (stats.techDebt - 90) * 10;
    if (stats.cash < 36) score -= 150;
    if (!fallback || score > fallback.score) fallback = { id: id, score: score };
  }
  return fallback ? fallback.id : "consult";
}

function decideRetired(state) {
  const ids = [];
  function add(id) {
    if (id && ids.indexOf(id) < 0) ids.push(id);
  }
  add(L.autoDecision(state));
  ["consult", "polish", "hype", "compute"].forEach(add);
  let fallback = null;
  const quiet = L.ENDING_RULES.quietExit;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const stats = projected(state, id);
    if (instantLoss(state, stats)) continue;
    const probed = probeDecision(state, id, chooseRetired);
    if (probed.ending === "retired") return id;
    let score = 0;
    if (!probed.ending) {
      score += 300 + (Number(probed.quarter) || 0) * 20;
      if (probed.quarter > quiet.afterQuarter) {
        const quietShape = probed.stats.cash >= quiet.cash && probed.stats.valuation >= quiet.valuation && probed.stats.reliability >= quiet.reliability && probed.stats.techDebt <= quiet.techDebt;
        if (quietShape) score -= 5000;
        if (probed.stats.reliability < quiet.reliability) score += 120;
        if (probed.stats.cash < quiet.cash && probed.stats.cash >= 0) score += 40;
        if (probed.stats.techDebt > quiet.techDebt && probed.stats.techDebt < L.ENDING_RULES.burnout.techDebt) score += 40;
      }
      if (probed.stats.techDebt > 100) score -= (probed.stats.techDebt - 100) * 8;
      if (probed.stats.cash < 24) score -= 120;
      if (probed.stats.valuation >= state.goal - 40) score -= 200;
    } else if (probed.ending === "quiet_exit") {
      score -= 4000;
    } else {
      score -= 1500;
    }
    if (!fallback || score > fallback.score) fallback = { id: id, score: score };
  }
  return fallback ? fallback.id : "consult";
}

function labFull(state) {
  const lab = L.normalizeBuildings(state.buildings, state.seed).rd_lab;
  return !!lab && lab.staff.length >= L.buildingCapacity(lab.level);
}

function labLevelOf(state) {
  return L.normalizeBuildings(state.buildings, state.seed).rd_lab.level;
}

function decideLab(state) {
  if (!labFull(state)) {
    const hireStats = projected(state, "hire");
    if (!instantLoss(state, hireStats) && state.stats.cash >= 90 && hireStats.techDebt < 108) return "hire";
  }
  if (state.stats.techDebt >= 78) {
    const polishStats = projected(state, "polish");
    if (!instantLoss(state, polishStats)) return "polish";
  }
  const ids = ["consult", "polish"];
  if ((state.fundraiseCount || 0) < 2 && state.stats.techDebt <= 36) ids.push("fundraise");
  let best = null;
  ids.forEach(function (id) {
    const stats = projected(state, id);
    if (instantLoss(state, stats)) return;
    let score = stats.cash;
    if (id === "consult") score += 40;
    if (stats.techDebt > 96) score -= 500;
    if (stats.valuation > state.goal - 180) score -= 350;
    if (!best || score > best.score) best = { id: id, score: score };
  });
  return best ? best.id : "consult";
}

function runLab(seed, levelCap) {
  const cards = ["salesbot", "support", "ops"];
  let state = openGame(seed, cards);
  const actions = [];
  let guard = 0;
  const cap = levelCap || 3;
  while (!state.ending && guard < 120) {
    guard += 1;
    const lab = L.normalizeBuildings(state.buildings, state.seed).rd_lab;
    if (state.phase === "event") {
      const event = L.getCurrentEvent(state);
      const option = chooseScored(state, event, { cashForLab: true });
      actions.push({ type: "event", id: event ? event.id : "", option: option });
      state = L.resolveEvent(state, option);
      continue;
    }
    if (state.phase !== "decision") {
      actions.push({ type: "settle" });
      state = L.settleQuarter(state);
      continue;
    }
    if (lab.level >= 3) {
      if (countId(state, "rd_lab_lv3") < 1) {
        const id = instantLoss(state, projected(state, "polish")) ? "consult" : "polish";
        actions.push({ type: "decision", id: id });
        state = L.chooseDecision(state, id);
        while (state.phase === "event" && !state.ending) {
          const event = L.getCurrentEvent(state);
          const option = chooseScored(state, event, { cashForLab: true });
          actions.push({ type: "event", id: event ? event.id : "", option: option });
          state = L.resolveEvent(state, option);
        }
      }
      break;
    }
    const cost = L.buildingUpgradeCost(lab);
    const cushion = lab.level >= 4 ? 0 : 70;
    if (lab.level < cap && labFull(state) && state.stats.cash >= cost + cushion) {
      const nextVal = state.stats.valuation + Math.ceil(cost / 4);
      const endsBeforeTarget = lab.level + 1 < 3 && nextVal >= state.goal;
      if (!endsBeforeTarget) {
        actions.push({ type: "upgrade", id: "rd_lab" });
        state = L.upgradeBuilding(state, "rd_lab");
        continue;
      }
    }
    const decisionId = decideLab(state);
    actions.push({ type: "decision", id: decisionId });
    state = L.chooseDecision(state, decisionId);
  }
  return { state: state, actions: actions, cards: cards };
}

function labBudget(state) {
  const lab = L.normalizeBuildings(state.buildings, state.seed).rd_lab;
  let level = lab.level;
  let staff = lab.staff.length;
  let hires = 0;
  const costs = [];
  while (level < 3) {
    const cap = L.buildingCapacity(level);
    while (staff < cap) {
      hires += 1;
      staff += 1;
    }
    costs.push(L.buildingUpgradeCost({ level: level }));
    staff += 1;
    level += 1;
  }
  const hire = L.DECISIONS.find(function (item) { return item.id === "hire"; }).effects;
  const consult = L.DECISIONS.find(function (item) { return item.id === "consult"; }).effects;
  const earlyCash = costs.slice(0, costs.length - 1).reduce(function (sum, value) { return sum + value; }, 0);
  const cashNeeded = earlyCash + hires * (0 - hire.cash) + costs[costs.length - 1] - state.stats.cash;
  const slots = state.maxQuarters - hires;
  const decisionCashUpper = slots * Math.round(consult.cash * 1.2);
  return {
    hires: hires,
    costs: costs,
    cashNeeded: cashNeeded,
    decisionCashUpper: decisionCashUpper,
    slots: slots
  };
}

function expectOnce(label, seed, cards, actions, id) {
  const first = replay(seed, cards, actions);
  const second = replay(seed, cards, actions);
  assert(countId(first, id) === 1, label + " 應正好出現一次，實際 " + countId(first, id));
  assert(countId(second, id) === 1, label + " 重播應正好出現一次");
  assert(quarterOf(first, id) === quarterOf(second, id), label + " 重播季數不同：" + quarterOf(first, id) + " / " + quarterOf(second, id));
  const storage = memoryStorage();
  assert(L.saveToStorage(storage, first) === true, label + " 存檔失敗");
  const loaded = L.loadFromStorage(storage);
  assert(JSON.stringify(loaded.hiddenCongrats) === JSON.stringify(L.normalizeHiddenCongrats(first.hiddenCongrats)), label + " 讀檔後清單變了");
  return first;
}

function scanCopy() {
  const corpus = L.HIDDEN_CONGRATS.map(function (item) { return item.title + "\n" + item.body; }).join("\n");
  const lower = corpus.toLowerCase();
  assert(corpus.indexOf("AIWFF") < 0, "文案含 AIWFF");
  assert(corpus.indexOf("雷神") < 0, "文案含雷神");
  L.NAME_HINTS.forEach(function (group) {
    group.names.forEach(function (name) {
      const needle = String(name || "");
      if (!needle) return;
      assert(lower.indexOf(needle.toLowerCase()) < 0, "文案含 NAME_HINTS 名稱：" + needle);
    });
  });
  assert(L.HIDDEN_CONGRATS.length === 8, "隱藏文案應為 8 筆");
  assert(html.indexOf('id="hiddenCongrats"') >= 0, "畫面缺恭喜層");
  assert(html.indexOf("本局解鎖的隱藏事件") >= 0, "結算頁缺隱藏事件列表");
}

function assertNoStatChange() {
  const opened = openGame("AB12CD", ["salesbot", "support"]);
  const before = snapStats(opened);
  const noted = L.noteHiddenCongrats(opened, 1);
  const again = L.noteHiddenCongrats(noted, 9);
  assert(snapStats(opened) === before, "noteHiddenCongrats 改到了原狀態的數值");
  assert(snapStats(noted) === before, "noteHiddenCongrats 改到了六圍");
  assert(snapStats(again) === before, "第二次紀錄改到了六圍");
  assert(countId(again, "sales_support_pair") === 1, "直接呼叫應只留一筆");
  assert(quarterOf(again, "sales_support_pair") === 1, "重複呼叫不該改季數");
  assert((opened.hiddenCongrats || []).length === 0, "開局當下不該先寫入隱藏清單");
}

function groupSynergy(id, cards, absentCards, alsoAbsent) {
  const opened = openGame("AB12CD", cards);
  assert((opened.hiddenCongrats || []).length === 0, id + " 在開局就被寫入");
  const played = playDecisions("AB12CD", cards, ["consult", "consult"]);
  expectOnce(id, "AB12CD", cards, played.actions, id);
  assert(quarterOf(played.state, id) === quarterOf(replay("AB12CD", cards, played.actions.slice(0, Math.ceil(played.actions.length / 2))), id) || countId(played.state, id) === 1, id + " 缺紀錄");
  const negative = playDecisions("AB12CD", absentCards, ["consult"]);
  assert(countId(negative.state, id) === 0, id + " 拿掉一張卡仍出現");
  (alsoAbsent || []).forEach(function (other) {
    assert(countId(played.state, other) === 0, id + " 不該另開 " + other);
  });
}

function groupStrategies() {
  const service = firstHit("以服務養研發", function (seed) {
    const played = playDecisions(seed, ["coder"], ["consult", "consult", "polish", "polish"]);
    if (countId(played.state, "service_to_product") !== 1) return null;
    return { seed: seed, cards: ["coder"], actions: played.actions, state: played.state };
  });
  expectOnce("以服務養研發", service.seed, service.cards, service.actions, "service_to_product");
  const serviceShort = playDecisions(service.seed, service.cards, ["consult", "consult", "polish"]);
  assert(countId(serviceShort.state, "service_to_product") === 0, "少一次非募資決策仍解開以服務養研發");

  const forward = firstHit("前線部署工程師", function (seed) {
    const played = playDecisions(seed, ["ops"], ["compute", "hire"]);
    if (countId(played.state, "forward_deployed_engineers") !== 1) return null;
    return { seed: seed, cards: ["ops"], actions: played.actions };
  });
  expectOnce("前線部署工程師", forward.seed, forward.cards, forward.actions, "forward_deployed_engineers");
  const forwardShort = playDecisions(forward.seed, forward.cards, ["compute"]);
  assert(countId(forwardShort.state, "forward_deployed_engineers") === 0, "少一次招人仍解開前線部署工程師");
}

function groupIndependent() {
  const found = firstHit("留在獨立公司", function (seed) {
    const played = runPolicy(seed, decideStay, chooseStayIndependent, function (state) {
      return countId(state, "stayed_independent") === 1;
    });
    if (countId(played.state, "stayed_independent") !== 1) return null;
    const saw = played.actions.some(function (action) { return action.type === "event" && action.id === "shadow_acquihire_offer"; });
    if (!saw) return null;
    return { seed: seed, actions: played.actions };
  });
  expectOnce("留在獨立公司", found.seed, null, found.actions, "stayed_independent");
  let flipped = openGame(found.seed);
  let flippedOption = false;
  found.actions.forEach(function (action) {
    if (flipped.ending) return;
    if (action.type === "event" && action.id === "shadow_acquihire_offer") {
      const event = L.getCurrentEvent(flipped);
      const options = L.eventOptions(event);
      const alt = options.findIndex(function (option, index) {
        return index !== action.option && (option.flags || []).indexOf("stayed_independent") < 0;
      });
      flipped = L.resolveEvent(flipped, alt < 0 ? 0 : alt);
      flippedOption = true;
      return;
    }
    if (flippedOption) return;
    if (action.type === "decision") flipped = L.chooseDecision(flipped, action.id);
    else if (action.type === "event") flipped = L.resolveEvent(flipped, action.option);
    else if (action.type === "upgrade") flipped = L.upgradeBuilding(flipped, "rd_lab");
    else if (action.type === "settle") flipped = L.settleQuarter(flipped);
  });
  assert(flippedOption, "反例沒有遇到收購邀約");
  assert(countId(flipped, "stayed_independent") === 0, "選了另一個選項仍跳出留在獨立公司");
}

function groupLab() {
  const seeds = seedList();
  const endings = {};
  let found = null;
  for (let i = 0; i < seeds.length; i += 1) {
    const played = runLab(seeds[i], 3);
    const ending = played.state.ending || "unfinished";
    endings[ending] = (endings[ending] || 0) + 1;
    if (countId(played.state, "rd_lab_lv3") === 1 && labLevelOf(played.state) >= 3) {
      found = { seed: seeds[i], actions: played.actions, cards: played.cards };
      break;
    }
  }
  if (!found) {
    const opened = openGame("AB12CD", ["salesbot", "support", "ops"]);
    console.log("rd_lab_lv3 blocked endings=" + JSON.stringify(endings) + " budget=" + JSON.stringify(labBudget(opened)));
    throw new Error("研發實驗室擴建：600 顆種子內没有打到 3 級；未放寬條件");
  }
  const replayed = expectOnce("研發實驗室擴建", found.seed, found.cards, found.actions, "rd_lab_lv3");
  const capped = runLab(found.seed, 2);
  assert(countId(capped.state, "rd_lab_lv3") === 0, "停在等級 2 仍解開擴建");
  assert(labLevelOf(capped.state) === 2, "等級上限測試沒有停在 2");
  console.log("rd_lab_lv3 hit " + found.seed + " quarter=" + quarterOf(replayed, "rd_lab_lv3"));
}

function endingIsRule(state) {
  if (!state || !state.ending) return false;
  if (state.ending === "retired") return state.quarter > state.maxQuarters && state.stats.cash >= 0;
  if (state.ending === "quiet_exit") {
    const rule = L.ENDING_RULES.quietExit;
    return state.quarter > rule.afterQuarter && state.stats.cash >= rule.cash && state.stats.valuation >= rule.valuation && state.stats.reliability >= rule.reliability && state.stats.techDebt <= rule.techDebt;
  }
  if (state.ending === "ipo") return state.stats.valuation >= state.goal;
  if (state.ending === "bankrupt") return state.stats.cash < 0;
  if (state.ending === "burnout") return state.stats.techDebt >= L.ENDING_RULES.burnout.techDebt || state.stats.reliability <= L.ENDING_RULES.burnout.reliability;
  if (state.ending === "acquired") return (state.flags || []).indexOf("accepted_acquihire") >= 0;
  return false;
}

function huntEndings() {
  const plans = [
    { id: "ipo", decide: function (s) { return s.stats.cash < 40 || s.stats.techDebt > 100 || s.stats.reliability < 10 ? "polish" : "fundraise"; }, choose: chooseAvoidAcquired },
    { id: "bankrupt", decide: function (s) { return s.stats.cash >= 60 ? "compute" : "hire"; }, choose: chooseAvoidAcquired },
    { id: "burnout", decide: function (s) { return s.stats.cash < 50 ? "consult" : "hype"; }, choose: chooseAvoidAcquired },
    { id: "quiet_exit", decide: function (s) { return L.autoDecision(s); }, choose: chooseAvoidAcquired },
    { id: "retired", decide: decideRetired, choose: chooseRetired },
    { id: "acquired", decide: decideAcquire, choose: chooseTakeAcquired }
  ];
  plans.forEach(function (plan) {
    const found = firstHit(plan.id, function (seed) {
      const played = runPolicy(seed, plan.decide, plan.choose);
      if (played.state.ending !== plan.id || !endingIsRule(played.state)) return null;
      return { seed: seed, state: played.state };
    });
    assert(found.state.ending === plan.id, plan.id + " 結局不符");
  });
}

scanCopy();
assertNoStatChange();
const pairRules = L.computeAgentSynergies(["salesbot", "support"]).map(function (rule) { return rule.id; });
assert(pairRules.indexOf("revenue_loop") >= 0 && pairRules.indexOf("commercial_stack") >= 0, "小業＋安捏母湯應同時命中兩條 synergy");
groupSynergy("sales_support_pair", ["salesbot", "support"], ["salesbot", "coder"], ["revenue_loop", "commercial_stack"]);
groupSynergy("devops_pair", ["coder", "ops"], ["coder"], ["balanced_pod"]);
groupSynergy("lab_stack", ["research", "coder"], ["research"], []);
groupSynergy("balanced_pod", ["salesbot", "coder", "ops"], ["coder", "ops"], []);
groupStrategies();
groupIndependent();
groupLab();
huntEndings();
console.log("hidden_congrats.test.js ok");
