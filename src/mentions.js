const RECENT_MENTIONS_KEY = "wm_recent_mentions_v1";
const MAX_RECENT_MENTIONS = 8;

const MENTION_STOP_RE = /[\s@,，。；;:：、()[\]{}<>《》"'“”‘’!?！？]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;
const CJK_RE = /[\u4e00-\u9fff]/;

export function getMentionLabel(user) {
  if (!user) return "";
  return String(user.displayName || user.display_name || user.username || "").trim();
}

export function formatMentionToken(user) {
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

function buildUserLookup(users = []) {
  const exactMap = new Map();
  const chinesePrefixes = [];
  const seenPrefix = new Set();

  for (const user of users) {
    if (!user) continue;
    const username = String(user.username || "").trim().toLowerCase();
    const displayName = String(user.displayName || user.display_name || "").trim();
    const displayLower = displayName.toLowerCase();
    if (username) exactMap.set(username, user);
    if (displayLower) {
      exactMap.set(displayLower, user);
      if (CJK_RE.test(displayName) && displayName.length >= 2 && !seenPrefix.has(displayLower)) {
        seenPrefix.add(displayLower);
        chinesePrefixes.push({ name: displayLower, user });
      }
    }
  }

  chinesePrefixes.sort((a, b) => b.name.length - a.name.length);
  return { exactMap, chinesePrefixes };
}

export function findMentionedUsers(text, users = []) {
  if (!text || !Array.isArray(users) || !users.length) return [];
  const { exactMap, chinesePrefixes } = buildUserLookup(users);
  const found = [];
  const seenIds = new Set();

  for (const { token } of scanMentionOccurrences(text)) {
    const lower = token.toLowerCase();
    let matched = exactMap.get(lower);
    if (!matched) {
      const prefixEntry = chinesePrefixes.find((entry) => lower.startsWith(entry.name));
      if (prefixEntry) matched = prefixEntry.user;
    }
    if (matched) {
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

export function isUserMentionedInText(text, user) {
  if (!text || !user) return false;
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

export function appendUserMention(text, user) {
  const base = String(text || "");
  const token = formatMentionToken(user);
  if (!token) return base;
  if (isUserMentionedInText(base, user)) return base;
  const trimmedEnd = base.replace(/\s+$/, "");
  return trimmedEnd ? `${trimmedEnd} ${token}` : token;
}

export function removeUserMention(text, user) {
  const input = String(text || "");
  if (!input || !user) return input;
  const aliases = collectUserAliases(user);
  if (!aliases.length) return input;

  const occurrences = scanMentionOccurrences(input);
  let output = input;

  for (let idx = occurrences.length - 1; idx >= 0; idx -= 1) {
    const occ = occurrences[idx];
    const lower = occ.token.toLowerCase();
    let matchedLen = 0;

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

    if (!matchedLen) continue;
    let cutStart = occ.start;
    let cutEnd = occ.start + 1 + matchedLen;

    // Clean adjacent single space cleanly without breaking surrounding text or punctuation
    if (cutEnd < output.length && output[cutEnd] === " ") {
      cutEnd += 1;
    } else if (cutStart > 0 && output[cutStart - 1] === " ") {
      cutStart -= 1;
    }

    output = output.slice(0, cutStart) + output.slice(cutEnd);
  }

  return output.replace(/[ \t]{2,}/g, " ").trim();
}

export function loadRecentMentionIds() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(RECENT_MENTIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0) : [];
  } catch {
    return [];
  }
}

export function recordRecentMention(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return;
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const prev = loadRecentMentionIds().filter((item) => item !== id);
    const next = [id, ...prev].slice(0, MAX_RECENT_MENTIONS);
    window.localStorage.setItem(RECENT_MENTIONS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export function rankMentionCandidates(users = [], { query = "", recentIds = [], currentDeptId = null } = {}) {
  const q = String(query || "").trim().toLowerCase();
  const recentRank = new Map(recentIds.map((id, index) => [Number(id), index]));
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
  for (const user of users) {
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
