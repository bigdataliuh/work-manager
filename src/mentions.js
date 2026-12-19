const RECENT_MENTIONS_KEY = "wm_recent_mentions_v1";
const MAX_RECENT_MENTIONS = 8;

const MENTION_STOP_RE = /[\s@,，。；;:：、()（）[\]【】「」『』{}<>《》"'“”‘’!?！？/—–·~]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;
const CJK_RE = /[\u4e00-\u9fff]/;

let activeRecentScopeUserId = null;

export function setRecentMentionsScope(userId) {
  activeRecentScopeUserId = userId ? String(userId) : null;
}

function getRecentStorageKey(userId = activeRecentScopeUserId) {
  return userId ? `${RECENT_MENTIONS_KEY}:${userId}` : RECENT_MENTIONS_KEY;
}

export function clearRecentMentions(userId = activeRecentScopeUserId) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (userId) window.localStorage.removeItem(getRecentStorageKey(userId));
    // Also clean legacy global unscoped key so shared browsers never leak previous users' contacts
    window.localStorage.removeItem(RECENT_MENTIONS_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getMentionLabel(user) {
  if (!user) return "";
  return String(user.displayName || user.display_name || user.username || "").trim();
}

export function isDuplicateDisplayName(user, users = []) {
  if (!user || !Array.isArray(users) || users.length < 2) return false;
  const label = getMentionLabel(user).toLowerCase();
  if (!label) return false;
  let count = 0;
  for (const u of users) {
    if (getMentionLabel(u).toLowerCase() === label) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

export function formatMentionToken(user, users = []) {
  if (!user) return "";
  const list = Array.isArray(users) ? users : [];
  // When two active colleagues share the exact same Chinese displayName, fall back to unique @username
  if (list.length && isDuplicateDisplayName(user, list) && user.username) {
    return `@${String(user.username).trim()}`;
  }
  const label = getMentionLabel(user);
  return label ? `@${label}` : "";
}

export function scanMentionOccurrences(text) {
  const input = String(text || "");
  const results = [];
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== "@") continue;
    if (i > 0 && EMAIL_LOCAL_RE.test(input[i - 1])) continue;
    let end = i + 1;
    while (end < input.length && !MENTION_STOP_RE.test(input[end])) {
      end += 1;
    }
    const token = input.slice(i + 1, end);
    if (token) {
      results.push({ start: i, end, token });
    }
    i = end - 1;
  }
  return results;
}

export function hasMentionSyntax(text) {
  return scanMentionOccurrences(text).length > 0;
}

export function findMentionTriggerAtCaret(text, caret) {
  const before = String(text || "").slice(0, caret);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (ch === "@") {
      if (i > 0 && EMAIL_LOCAL_RE.test(before[i - 1])) return null;
      return { query: before.slice(i + 1), start: i, end: caret };
    }
    if (MENTION_STOP_RE.test(ch)) return null;
  }
  return null;
}

function sameUser(a, b) {
  if (!a || !b) return false;
  if (a.id !== undefined && b.id !== undefined) return Number(a.id) === Number(b.id);
  const au = String(a.username || "").trim().toLowerCase();
  const bu = String(b.username || "").trim().toLowerCase();
  if (au && bu) return au === bu;
  return getMentionLabel(a).toLowerCase() === getMentionLabel(b).toLowerCase();
}

function buildUserLookup(users = []) {
  const exactMap = new Map();
  const chinesePrefixes = [];
  const seenPrefix = new Set();

  const displayCounts = new Map();
  for (const user of users) {
    if (!user) continue;
    const d = String(user.displayName || user.display_name || "").trim().toLowerCase();
    if (d) displayCounts.set(d, (displayCounts.get(d) || 0) + 1);
  }

  for (const user of users) {
    if (!user) continue;
    const username = String(user.username || "").trim().toLowerCase();
    const displayName = String(user.displayName || user.display_name || "").trim();
    const displayLower = displayName.toLowerCase();
    if (username) exactMap.set(username, user);
    // Only bind Chinese displayName when unique (prevents ambiguous routing on duplicate names)
    if (displayLower && displayCounts.get(displayLower) === 1) {
      exactMap.set(displayLower, user);
      if (CJK_RE.test(displayName) && displayName.length >= 2 && !seenPrefix.has(displayLower)) {
        seenPrefix.add(displayLower);
        chinesePrefixes.push({ name: displayLower, rawLen: displayName.length, user });
      }
    }
  }

  chinesePrefixes.sort((a, b) => b.name.length - a.name.length);
  return { exactMap, chinesePrefixes };
}

function resolveOccurrence(token, lookup) {
  const lower = String(token || "").toLowerCase();
  if (!lower) return null;
  const direct = lookup.exactMap.get(lower);
  if (direct) return { user: direct, matchedLen: token.length };
  const asciiPrefix = /^[a-z0-9._-]+/.exec(lower);
  if (asciiPrefix && asciiPrefix[0].length < lower.length && CJK_RE.test(lower[asciiPrefix[0].length])) {
    const asciiMatched = lookup.exactMap.get(asciiPrefix[0]);
    if (asciiMatched) return { user: asciiMatched, matchedLen: asciiPrefix[0].length };
  }
  const prefixEntry = lookup.chinesePrefixes.find((entry) => lower.startsWith(entry.name));
  if (prefixEntry) return { user: prefixEntry.user, matchedLen: prefixEntry.rawLen };
  return null;
}

export function findMentionedUsers(text, users = []) {
  if (!text || !Array.isArray(users) || !users.length) return [];
  const lookup = buildUserLookup(users);
  const found = [];
  const seenIds = new Set();

  for (const { token } of scanMentionOccurrences(text)) {
    const resolved = resolveOccurrence(token, lookup);
    if (resolved?.user) {
      const matched = resolved.user;
      const key = matched.id ?? matched.username ?? matched.displayName;
      if (!seenIds.has(key)) {
        seenIds.add(key);
        found.push(matched);
      }
    }
  }
  return found;
}

function collectUserAliases(user) {
  const list = [];
  const displayName = String(user?.displayName || user?.display_name || "").trim();
  const username = String(user?.username || "").trim();
  if (displayName) list.push({ raw: displayName, lower: displayName.toLowerCase(), isCjk: CJK_RE.test(displayName) && displayName.length >= 2 });
  if (username && username.toLowerCase() !== displayName.toLowerCase()) {
    list.push({ raw: username, lower: username.toLowerCase(), isCjk: false });
  }
  list.sort((a, b) => b.raw.length - a.raw.length);
  return list;
}

export function isUserMentionedInText(text, user, users = []) {
  if (!text || !user) return false;
  if (Array.isArray(users) && users.length) {
    // Longest-match resolution across full roster prevents @张三 from falsely matching @张三丰
    const lookup = buildUserLookup(users);
    for (const { token } of scanMentionOccurrences(text)) {
      const resolved = resolveOccurrence(token, lookup);
      if (resolved?.user && sameUser(resolved.user, user)) return true;
    }
    return false;
  }
  const aliases = collectUserAliases(user);
  if (!aliases.length) return false;
  for (const { token } of scanMentionOccurrences(text)) {
    const lower = token.toLowerCase();
    for (const alias of aliases) {
      if (lower === alias.lower || (alias.isCjk && lower.startsWith(alias.lower))) {
        return true;
      }
    }
  }
  return false;
}

export function appendUserMention(text, user, users = []) {
  const base = String(text || "");
  const token = formatMentionToken(user, users);
  if (!token) return base;
  if (isUserMentionedInText(base, user, users)) return base;
  const trimmedEnd = base.replace(/\s+$/, "");
  return trimmedEnd ? `${trimmedEnd} ${token}` : token;
}

export function removeUserMention(text, user, users = []) {
  const input = String(text || "");
  if (!input || !user) return input;
  const useRosterLookup = Array.isArray(users) && users.length > 0;
  const lookup = useRosterLookup ? buildUserLookup(users) : null;
  const aliases = useRosterLookup ? null : collectUserAliases(user);
  if (!useRosterLookup && !aliases.length) return input;

  const occurrences = scanMentionOccurrences(input);
  let output = input;

  for (let idx = occurrences.length - 1; idx >= 0; idx -= 1) {
    const occ = occurrences[idx];
    let matchedLen = 0;

    if (useRosterLookup) {
      // Only remove when the longest-matching colleague for this @token IS the target user (protects @张三丰 when removing 张三!)
      const resolved = resolveOccurrence(occ.token, lookup);
      if (resolved?.user && sameUser(resolved.user, user)) {
        matchedLen = resolved.matchedLen;
      }
    } else {
      const lower = occ.token.toLowerCase();
      for (const alias of aliases) {
        if (lower === alias.lower) {
          matchedLen = occ.token.length;
          break;
        }
        if (alias.isCjk && lower.startsWith(alias.lower)) {
          matchedLen = alias.raw.length;
          break;
        }
      }
    }

    if (!matchedLen) continue;
    let cutStart = occ.start;
    let cutEnd = occ.start + 1 + matchedLen;

    // Clean adjacent single space or dangling Chinese pause punctuation cleanly
    if (cutEnd < output.length && output[cutEnd] === " ") {
      cutEnd += 1;
    } else if (cutStart > 0 && output[cutStart - 1] === " ") {
      cutStart -= 1;
    } else if (cutStart === 0 && cutEnd < output.length && output[cutEnd] === "、") {
      cutEnd += 1;
    } else if (cutStart > 0 && output[cutStart - 1] === "、") {
      cutStart -= 1;
    }

    output = output.slice(0, cutStart) + output.slice(cutEnd);
  }

  return output.replace(/[ \t]{2,}/g, " ").trim();
}

export function loadRecentMentionIds(userId = activeRecentScopeUserId) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(getRecentStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0) : [];
  } catch {
    return [];
  }
}

export function recordRecentMention(userId, scopeUserId = activeRecentScopeUserId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return;
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const prev = loadRecentMentionIds(scopeUserId).filter((item) => item !== id);
    const next = [id, ...prev].slice(0, MAX_RECENT_MENTIONS);
    window.localStorage.setItem(getRecentStorageKey(scopeUserId), JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export function rankMentionCandidates(users = [], { query = "", recentIds = [], currentDeptId = null } = {}) {
  const q = String(query || "").trim().toLowerCase();
  const safeRecentIds = Array.isArray(recentIds) ? recentIds : [];
  const recentRank = new Map(safeRecentIds.map((id, index) => [Number(id), index]));
  const activeUsers = (Array.isArray(users) ? users : []).filter((u) => u && (u.displayName || u.username));

  if (!q) {
    return [...activeUsers].sort((a, b) => {
      const aRecent = recentRank.has(Number(a.id)) ? recentRank.get(Number(a.id)) : 999;
      const bRecent = recentRank.has(Number(b.id)) ? recentRank.get(Number(b.id)) : 999;
      if (aRecent !== bRecent) return aRecent - bRecent;

      const aSameDept = currentDeptId && Number(a.departmentId) === Number(currentDeptId) ? 0 : 1;
      const bSameDept = currentDeptId && Number(b.departmentId) === Number(currentDeptId) ? 0 : 1;
      if (aSameDept !== bSameDept) return aSameDept - bSameDept;

      return getMentionLabel(a).localeCompare(getMentionLabel(b), "zh-CN");
    });
  }

  const scored = [];
  for (const user of activeUsers) {
    const name = String(user.displayName || "").toLowerCase();
    const uname = String(user.username || "").toLowerCase();
    const dept = String(user.departmentName || "").toLowerCase();
    const title = String(user.jobTitle || "").toLowerCase();

    let score = 999;
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (uname === q) score = 2;
    else if (uname.startsWith(q)) score = 3;
    else if (name.includes(q)) score = 4;
    else if (uname.includes(q)) score = 5;
    else if (dept.includes(q)) score = 6;
    else if (title.includes(q)) score = 7;

    if (score < 999) {
      scored.push({
        user,
        score,
        recent: recentRank.has(Number(user.id)) ? recentRank.get(Number(user.id)) : 999,
        sameDept: currentDeptId && Number(user.departmentId) === Number(currentDeptId) ? 0 : 1
      });
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.recent !== b.recent) return a.recent - b.recent;
    if (a.sameDept !== b.sameDept) return a.sameDept - b.sameDept;
    return getMentionLabel(a.user).localeCompare(getMentionLabel(b.user), "zh-CN");
  });

  return scored.map((entry) => entry.user);
}

export function groupUsersByDepartment(users = [], currentDeptId = null) {
  const map = new Map();
  for (const user of Array.isArray(users) ? users : []) {
    if (!user || (!user.displayName && !user.username)) continue;
    const deptKey = user.departmentId ? String(user.departmentId) : "__none__";
    const deptName = user.departmentName || "未分配部门";
    if (!map.has(deptKey)) {
      map.set(deptKey, {
        key: deptKey,
        departmentId: user.departmentId ? Number(user.departmentId) : null,
        name: deptName,
        isOwnDept: Boolean(currentDeptId && user.departmentId && Number(user.departmentId) === Number(currentDeptId)),
        users: []
      });
    }
    map.get(deptKey).users.push(user);
  }

  const groups = [...map.values()];
  groups.forEach((group) => {
    group.users.sort((a, b) => {
      const aMgr = a.deptRole === "manager" ? 0 : 1;
      const bMgr = b.deptRole === "manager" ? 0 : 1;
      if (aMgr !== bMgr) return aMgr - bMgr;
      return getMentionLabel(a).localeCompare(getMentionLabel(b), "zh-CN");
    });
  });

  groups.sort((a, b) => {
    if (a.isOwnDept !== b.isOwnDept) return a.isOwnDept ? -1 : 1;
    if (a.key === "__none__") return 1;
    if (b.key === "__none__") return -1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return groups;
}
