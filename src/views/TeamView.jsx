import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getTeamOverview } from "../sync.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { AnalyticsPanel } from "../components/AnalyticsPanel.jsx";
import { Icon } from "../components/Icons.jsx";
import { Avatar, EmptyState, PriorityBadge } from "../components/UI.jsx";

const TEAM_VIEW_MODE_KEY = "wm_team_view_mode_v1";

function loadSavedViewMode() {
  try {
    const val = window.localStorage.getItem(TEAM_VIEW_MODE_KEY);
    if (val === "tree" || val === "list" || val === "cards" || val === "analytics") return val;
  } catch {
    // ignore storage failures
  }
  return "tree";
}

function summarizeMembers(list) {
  let activeTasks = 0;
  let highPriority = 0;
  let todayTotal = 0;
  let todayDone = 0;
  let weekTotal = 0;
  let weekDone = 0;
  let overdue = 0;
  let blocked = 0;
  for (const m of list) {
    activeTasks += m.activeTaskCount || 0;
    highPriority += m.highPriorityCount || 0;
    todayTotal += m.todayPlanTotal || 0;
    todayDone += m.todayPlanDone || 0;
    weekTotal += m.weekPlanTotal || 0;
    weekDone += m.weekPlanDone || 0;
    overdue += m.overdueCount || 0;
    blocked += m.blockedCount || 0;
  }
  return {
    memberCount: list.length,
    activeTasks,
    highPriority,
    todayTotal,
    todayDone,
    todayRate: todayTotal > 0 ? Math.round((todayDone / todayTotal) * 100) : null,
    todaySummary: `${todayDone}/${todayTotal}`,
    weekTotal,
    weekDone,
    weekRate: weekTotal > 0 ? Math.round((weekDone / weekTotal) * 100) : null,
    overdue,
    blocked,
    riskCount: blocked + overdue
  };
}

function isSupportTitle(title) {
  return /助理|秘书|实习/.test(String(title || ""));
}

function isExecutiveUser(user) {
  if (!user) return false;
  if (user.isSuperAdmin && !user.departmentId) return true;
  const title = String(user.jobTitle || "");
  if (isSupportTitle(title)) return false;
  return title.includes("董事长") || title.includes("总经理") || title.includes("财务总监") || title.includes("副总经理");
}

function titleRank(user) {
  const title = String(user.jobTitle || "");
  const support = isSupportTitle(title);
  if (!support && title.includes("董事长")) return 10;
  if (!support && (title === "总经理" || (title.includes("总经理") && !title.includes("副")))) return 15;
  if (user.isSuperAdmin && !user.departmentId) return 18;
  if (!support && (title.includes("副总经理") || title.includes("财务总监"))) return 20;
  if (
    !support &&
    user.deptRole === "manager" &&
    (
      title.includes("市场总监") ||
      title.includes("部长") ||
      title.includes("院长") ||
      title.includes("主任") ||
      title.includes("项目经理")
    )
  ) {
    return 30;
  }
  if (user.deptRole === "manager") return 40;
  return 50;
}

function compareMembers(a, b, sortBy, { managersFirst = false } = {}) {
  if (managersFirst) {
    const aRank = titleRank(a.user);
    const bRank = titleRank(b.user);
    if (aRank !== bRank) return aRank - bRank;
  }
  if (sortBy === "blocked") {
    return ((b.blockedCount || 0) - (a.blockedCount || 0)) || ((b.overdueCount || 0) - (a.overdueCount || 0)) || ((b.activeTaskCount || 0) - (a.activeTaskCount || 0));
  }
  if (sortBy === "overdue") {
    return ((b.overdueCount || 0) - (a.overdueCount || 0)) || ((b.highPriorityCount || 0) - (a.highPriorityCount || 0)) || ((b.activeTaskCount || 0) - (a.activeTaskCount || 0));
  }
  if (sortBy === "name") {
    return String(a.user.displayName || a.user.username).localeCompare(String(b.user.displayName || b.user.username), "zh-CN");
  }
  return ((b.todayPlanTotal || 0) - (a.todayPlanTotal || 0)) || ((b.activeTaskCount || 0) - (a.activeTaskCount || 0)) || String(a.user.displayName || a.user.username).localeCompare(String(b.user.displayName || b.user.username), "zh-CN");
}

function buildOrgForest(departments, members) {
  const byId = new Map();
  for (const dept of departments || []) {
    byId.set(Number(dept.id), {
      id: Number(dept.id),
      name: dept.name,
      parentId: dept.parentId ? Number(dept.parentId) : null,
      description: dept.description || "",
      sortOrder: Number(dept.sortOrder || 0),
      children: [],
      directMembers: [],
      allMembers: [],
      stats: summarizeMembers([])
    });
  }

  const executives = [];
  const unassigned = [];
  for (const item of members || []) {
    const did = item.user?.departmentId ? Number(item.user.departmentId) : null;
    if (did && byId.has(did)) {
      byId.get(did).directMembers.push(item);
    } else if (isExecutiveUser(item.user)) {
      executives.push(item);
    } else {
      unassigned.push(item);
    }
  }

  const roots = [];
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (nodes) => {
    nodes.sort((a, b) => (a.sortOrder - b.sortOrder) || (a.id - b.id));
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(roots);

  const computeSubtree = (node, depth = 0, path = []) => {
    node.depth = depth;
    node.path = [...path, node.name];
    const collected = [...node.directMembers];
    for (const child of node.children) {
      computeSubtree(child, depth + 1, node.path);
      collected.push(...child.allMembers);
    }
    node.allMembers = collected;
    node.stats = summarizeMembers(collected);
  };
  for (const r of roots) computeSubtree(r, 0, []);

  const pruneEmpty = (nodes) => {
    const kept = [];
    for (const n of nodes) {
      const prunedChildren = pruneEmpty(n.children);
      if (n.directMembers.length > 0 || prunedChildren.length > 0) {
        kept.push({ ...n, children: prunedChildren });
      }
    }
    return kept;
  };

  return { roots, byId, executives, unassigned, pruneEmpty };
}

function collectDepartmentSections(node, depth = 0, out = []) {
  out.push({
    key: `dept:${node.id}`,
    deptId: node.id,
    title: node.name,
    path: node.path,
    description: node.description,
    depth,
    members: node.directMembers,
    subtreeStats: node.stats,
    directStats: summarizeMembers(node.directMembers),
    hasChildren: node.children.length > 0
  });
  for (const child of node.children) {
    collectDepartmentSections(child, depth + 1, out);
  }
  return out;
}

function roleTagForMember(user) {
  const title = String(user.jobTitle || "").trim();
  if (user.isSuperAdmin && !user.departmentId) {
    return { label: title || "公司管理层", cls: "badge-exec" };
  }
  if (user.deptRole === "manager" && user.departmentId) {
    return { label: title || "主管", cls: "badge-manager" };
  }
  if (title) {
    return { label: title, cls: "badge-title" };
  }
  return null;
}

const MemberRow = React.memo(function MemberRow({ item, currentUserId, showDept, onSelectWorkspace }) {
  const isSelf = item.user.id === currentUserId;
  const weekPct = item.weekPlanTotal ? Math.round((item.weekPlanDone / item.weekPlanTotal) * 100) : 0;
  const roleTag = roleTagForMember(item.user);
  const hasRisk = (item.blockedCount || 0) > 0 || (item.overdueCount || 0) > 0;

  return (
    <div
      className={`org-member-row ${hasRisk ? "has-risk" : ""}`}
      role="button"
      tabIndex={0}
      onClick={() => onSelectWorkspace(item.user)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelectWorkspace(item.user);
        }
      }}
    >
      <div className="org-member-identity">
        <Avatar name={item.user.displayName || item.user.username} seed={item.user.username} size={34} />
        <div className="org-member-name-wrap">
          <div className="org-member-name-line">
            <span className="org-member-name">{item.user.displayName || item.user.username}</span>
            {roleTag ? <span className={`badge ${roleTag.cls}`}>{roleTag.label}</span> : null}
            {isSelf ? <span className="badge badge-active">本人</span> : null}
            {showDept && item.user.departmentName ? <span className="badge badge-neutral">{item.user.departmentName}</span> : null}
          </div>
          <div className="org-member-sub">
            @{item.user.username}
            {item.updatedAt ? ` · 更新于 ${new Date(item.updatedAt).toLocaleDateString("zh-CN")}` : " · 尚未同步"}
          </div>
        </div>
      </div>

      <div className="org-member-tasks">
        {!item.topTasks?.length ? (
          <span className="org-member-empty">当前无进行中任务</span>
        ) : (
          <>
            {item.topTasks.slice(0, 2).map((task) => (
              <div key={task.id} className="org-member-task-chip" title={task.name}>
                <PriorityBadge priority={task.priority} />
                {task.blocked ? <span className="badge badge-blocked" style={{ padding: "0 4px", fontSize: 10 }}>阻塞</span> : null}
                <span className="org-member-task-title">{task.name}</span>
              </div>
            ))}
            {item.activeTaskCount > 2 ? (
              <span className="org-member-more tabular">+{item.activeTaskCount - 2} 项</span>
            ) : null}
          </>
        )}
      </div>

      <div className="org-member-stats tabular">
        <div className="org-stat-cell" title="今日计划完成 / 总数">
          <span className="org-stat-val">{item.todayPlanDone}/{item.todayPlanTotal}</span>
          <span className="org-stat-lbl">今日</span>
        </div>
        <div className="org-stat-cell" title="活跃任务数（高优先级数）">
          <span className="org-stat-val">
            {item.activeTaskCount}
            {item.highPriorityCount > 0 ? <small className="org-stat-high"> · 高{item.highPriorityCount}</small> : null}
          </span>
          <span className="org-stat-lbl">活跃任务</span>
        </div>
        <div className="org-stat-progress" title="本周计划完成率">
          <div className="org-stat-progress-top">
            <span>本周</span>
            <span>{item.weekPlanTotal ? `${weekPct}%` : "—"}</span>
          </div>
          <div className="progress-bar" style={{ height: 5 }}>
            <div className={`progress-bar-fill ${weekPct === 100 && item.weekPlanTotal > 0 ? "done" : ""}`} style={{ width: `${weekPct}%` }} />
          </div>
        </div>
        <div className="org-stat-risk">
          {item.blockedCount > 0 ? <span className="badge badge-blocked tabular">阻塞 {item.blockedCount}</span> : null}
          {item.overdueCount > 0 ? <span className="badge badge-high tabular">逾期 {item.overdueCount}</span> : null}
          {!hasRisk ? (
            <span className="org-stat-ok">{item.activeTaskCount > 0 ? "正常" : "空闲"}</span>
          ) : null}
        </div>
      </div>

      <div className="org-member-action">
        <span className="btn btn-secondary btn-sm">
          工作台 <Icon.ArrowRight size={12} />
        </span>
      </div>
    </div>
  );
});

export function TeamView({
  todayKey,
  weekStart,
  weekEnd,
  currentUser,
  isSuperAdmin,
  departments = [],
  persistedStateRef = null,
  onSelectWorkspace,
  onOpenCollabTask,
  onGoToDepartmentReport,
  onToast
}) {
  const initialSaved = persistedStateRef?.current || {};
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [analyticsRefreshTick, setAnalyticsRefreshTick] = useState(0);
  const [viewMode, setViewMode] = useState(() => initialSaved.viewMode || loadSavedViewMode()); // tree | list | cards | analytics
  const [selectedNode, setSelectedNode] = useState(() => initialSaved.selectedNode || "all"); // all | dept:<id> | exec | unassigned
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [collapsedSections, setCollapsedSections] = useState(() => new Set());
  const [query, setQuery] = useState(() => initialSaved.search || "");
  const [activityFilter, setActivityFilter] = useState(() => initialSaved.filter || "all"); // all | active | risk
  const [sortBy, setSortBy] = useState(() => initialSaved.sortBy || "load"); // load | blocked | overdue | name
  const scrollContainerRef = useRef(null);

  // Persist UI state across subordinate workspace visits
  useEffect(() => {
    if (!persistedStateRef) return;
    persistedStateRef.current = {
      ...(persistedStateRef.current || {}),
      viewMode,
      selectedNode,
      filter: activityFilter,
      sortBy,
      search: query
    };
  }, [persistedStateRef, viewMode, selectedNode, activityFilter, sortBy, query]);

  useEffect(() => {
    const savedScroll = persistedStateRef?.current?.scrollTop || 0;
    if (savedScroll > 0 && scrollContainerRef.current) {
      window.requestAnimationFrame(() => {
        if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = savedScroll;
      });
    }
  }, [persistedStateRef]);

  const changeViewMode = useCallback((mode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(TEAM_VIEW_MODE_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  // Expand all parent departments by default when departments load
  useEffect(() => {
    if (!departments.length) return;
    setExpandedIds((prev) => {
      if (prev.size > 0) return prev;
      return new Set(departments.map((d) => Number(d.id)));
    });
  }, [departments]);

  const refreshReqIdRef = useRef(0);

  const refresh = useCallback(async () => {
    const reqId = ++refreshReqIdRef.current;
    setLoading(true);
    setAnalyticsRefreshTick((t) => t + 1);
    try {
      const list = await getTeamOverview({ today: todayKey, weekStart, weekEnd });
      if (reqId !== refreshReqIdRef.current) return;
      setMembers(list);
    } catch (error) {
      if (reqId !== refreshReqIdRef.current) return;
      console.error(error);
      const detail = error?.status === 401
        ? "登录态已失效，请刷新页面重新登录"
        : (error?.message || "请点击刷新重试");
      onToast?.(`团队总览加载失败：${detail}`, "error");
    } finally {
      if (reqId === refreshReqIdRef.current) setLoading(false);
    }
  }, [todayKey, weekStart, weekEnd, onToast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const fullOrg = useMemo(() => {
    const forest = buildOrgForest(departments, members);
    const visibleRoots = isSuperAdmin ? forest.roots : forest.pruneEmpty(forest.roots);
    return { ...forest, visibleRoots };
  }, [departments, members, isSuperAdmin]);

  const matchesFilters = useCallback((item) => {
    if (activityFilter === "active" && !item.activeTaskCount && !item.todayPlanTotal) return false;
    if (activityFilter === "risk" && !(item.blockedCount > 0 || item.overdueCount > 0)) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      String(item.user.displayName || "").toLowerCase().includes(q) ||
      String(item.user.username || "").toLowerCase().includes(q) ||
      String(item.user.departmentName || "").toLowerCase().includes(q) ||
      String(item.user.jobTitle || "").toLowerCase().includes(q) ||
      (item.topTasks || []).some((t) => String(t.name || "").toLowerCase().includes(q))
    );
  }, [activityFilter, query]);

  const selectedDeptId = selectedNode.startsWith("dept:") ? Number(selectedNode.slice(5)) : null;

  const scopedMembers = useMemo(() => {
    if (selectedNode === "exec") return fullOrg.executives;
    if (selectedNode === "unassigned") return fullOrg.unassigned;
    if (selectedDeptId && fullOrg.byId.has(selectedDeptId)) {
      return fullOrg.byId.get(selectedDeptId).allMembers;
    }
    return members;
  }, [selectedNode, selectedDeptId, fullOrg, members]);

  const kpis = useMemo(() => summarizeMembers(scopedMembers), [scopedMembers]);

  const filteredFlat = useMemo(() => {
    return scopedMembers
      .filter(matchesFilters)
      .sort((a, b) => compareMembers(a, b, sortBy));
  }, [scopedMembers, matchesFilters, sortBy]);

  const treeSections = useMemo(() => {
    const rawSections = [];
    if (selectedNode === "exec") {
      rawSections.push({
        key: "exec",
        deptId: null,
        title: "公司管理层",
        path: ["公司管理层"],
        description: "公司高层管理团队",
        depth: 0,
        members: fullOrg.executives,
        hasChildren: false
      });
    } else if (selectedNode === "unassigned") {
      rawSections.push({
        key: "unassigned",
        deptId: null,
        title: "未分配部门",
        path: ["未分配部门"],
        description: "暂未归属具体部门的成员",
        depth: 0,
        members: fullOrg.unassigned,
        hasChildren: false
      });
    } else if (selectedDeptId && fullOrg.byId.has(selectedDeptId)) {
      collectDepartmentSections(fullOrg.byId.get(selectedDeptId), 0, rawSections);
    } else {
      if (fullOrg.executives.length) {
        rawSections.push({
          key: "exec",
          deptId: null,
          title: "公司管理层",
          path: ["公司管理层"],
          description: "公司高层管理团队",
          depth: 0,
          members: fullOrg.executives,
          hasChildren: false
        });
      }
      for (const root of fullOrg.visibleRoots) {
        collectDepartmentSections(root, 0, rawSections);
      }
      if (fullOrg.unassigned.length) {
        rawSections.push({
          key: "unassigned",
          deptId: null,
          title: "未分配部门",
          path: ["未分配部门"],
          description: "暂未归属具体部门的成员",
          depth: 0,
          members: fullOrg.unassigned,
          hasChildren: false
        });
      }
    }

    const hasFilter = Boolean(query.trim()) || activityFilter !== "all";
    return rawSections
      .map((sec) => {
        const matched = sec.members
          .filter(matchesFilters)
          .sort((a, b) => compareMembers(a, b, sortBy, { managersFirst: true }));
        return {
          ...sec,
          matchedMembers: matched,
          stats: summarizeMembers(matched)
        };
      })
      .filter((sec) => {
        if (hasFilter) return sec.matchedMembers.length > 0;
        return sec.members.length > 0 || sec.hasChildren;
      });
  }, [selectedNode, selectedDeptId, fullOrg, query, activityFilter, matchesFilters, sortBy]);

  const totalTreeMatched = useMemo(
    () => treeSections.reduce((sum, s) => sum + s.matchedMembers.length, 0),
    [treeSections]
  );

  const hasOrgTree = fullOrg.visibleRoots.length > 1 || fullOrg.visibleRoots.some((r) => r.children.length > 0);
  const selectedLabel = useMemo(() => {
    if (selectedNode === "exec") return "公司管理层";
    if (selectedNode === "unassigned") return "未分配部门";
    if (selectedDeptId && fullOrg.byId.has(selectedDeptId)) {
      return fullOrg.byId.get(selectedDeptId).path.join(" / ");
    }
    return isSuperAdmin ? "全公司架构" : (currentUser?.departmentName || "本部门架构");
  }, [selectedNode, selectedDeptId, fullOrg, isSuperAdmin, currentUser]);

  const toggleExpand = (deptId) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(deptId)) next.delete(deptId);
      else next.add(deptId);
      return next;
    });
  };

  const toggleSection = (key) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderTreeNodes = (nodes, depth = 0) => nodes.map((node) => {
    const key = `dept:${node.id}`;
    const isSelected = selectedNode === key;
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedIds.has(node.id);
    const risk = node.stats.riskCount;

    return (
      <div key={node.id} className="org-tree-branch">
        <div
          className={`org-tree-node ${isSelected ? "active" : ""}`}
          style={{ paddingLeft: 10 + depth * 16 }}
          onClick={() => setSelectedNode(key)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setSelectedNode(key);
            }
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              className="org-tree-caret"
              aria-label={isExpanded ? "收起子部门" : "展开子部门"}
              onClick={(e) => {
                e.stopPropagation();
                toggleExpand(node.id);
              }}
            >
              {isExpanded ? <Icon.ChevronDown size={13} /> : <Icon.ChevronRight size={13} />}
            </button>
          ) : (
            <span className="org-tree-caret-spacer" />
          )}

          <span className="org-tree-name" title={node.name}>{node.name}</span>

          <span className="org-tree-meta tabular">
            {risk > 0 ? <span className="org-tree-risk-dot" title={`阻塞/逾期 ${risk} 项`}>{risk}</span> : null}
            {node.stats.activeTasks > 0 ? (
              <span className="org-tree-task-pill" title={`活跃任务 ${node.stats.activeTasks} 项`}>
                {node.stats.activeTasks}项
              </span>
            ) : null}
            <span className="org-tree-count">{node.stats.memberCount}</span>
          </span>
        </div>

        {hasChildren && isExpanded ? (
          <div className="org-tree-children">
            {renderTreeNodes(node.children, depth + 1)}
          </div>
        ) : null}
      </div>
    );
  });

  const deptSelectOptions = useMemo(() => {
    const opts = [{ value: "all", label: isSuperAdmin ? "全公司部门" : `${currentUser?.departmentName || "全部可见"}（含子部门）` }];
    const walk = (nodes, depth = 0) => {
      for (const n of nodes) {
        const prefix = depth > 0 ? `${"　".repeat(depth)}└ ` : "";
        opts.push({ value: `dept:${n.id}`, label: `${prefix}${n.name} (${n.stats.memberCount}人)` });
        walk(n.children, depth + 1);
      }
    };
    walk(fullOrg.visibleRoots, 0);
    if (fullOrg.executives.length) {
      opts.push({ value: "exec", label: `公司管理层 (${fullOrg.executives.length}人)` });
    }
    if (fullOrg.unassigned.length) {
      opts.push({ value: "unassigned", label: `未分配部门 (${fullOrg.unassigned.length}人)` });
    }
    return opts;
  }, [fullOrg, isSuperAdmin, currentUser]);

  const analyticsDeptParam = selectedNode === "unassigned" || selectedNode === "exec"
    ? "unassigned"
    : selectedDeptId;

  return (
    <div
      className="stage-scroll"
      ref={scrollContainerRef}
      onScroll={(e) => {
        if (persistedStateRef?.current) {
          persistedStateRef.current.scrollTop = e.currentTarget.scrollTop;
        }
      }}
    >
      <div className="stage-container">
        {/* KPI Strip (hidden in Leadership Dashboard to avoid stacking duplicate KPI rows) */}
        {viewMode !== "analytics" ? (
          <div className="kpi-grid">
            <div className="card kpi-card">
              <span className="kpi-label"><Icon.Users size={14} /> {selectedNode === "all" ? (isSuperAdmin ? "可见成员" : `${currentUser?.departmentName || "本部门"}成员`) : "当前范围成员"}</span>
              <span className="kpi-value tabular">{kpis.memberCount}</span>
            </div>
            <div className="card kpi-card">
              <span className="kpi-label"><Icon.ListTodo size={14} /> 活跃任务总量</span>
              <span className="kpi-value tabular">{kpis.activeTasks}</span>
            </div>
            <div className="card kpi-card">
              <span className="kpi-label"><Icon.CheckCircle size={14} /> 今日团队完成率</span>
              <span className="kpi-value tabular" style={{ color: "var(--accent)" }}>
                {kpis.todayRate === null ? "—" : `${kpis.todayRate}%`}
                <span style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 8 }}>{kpis.todaySummary}</span>
              </span>
            </div>
            <div className="card kpi-card">
              <span className="kpi-label"><Icon.AlertOctagon size={14} /> 阻塞 / 逾期</span>
              <span className="kpi-value tabular" style={{ color: (kpis.blocked + kpis.overdue) > 0 ? "var(--danger-text)" : "var(--success-text)" }}>
                {kpis.blocked} / {kpis.overdue}
              </span>
            </div>
          </div>
        ) : null}

        {/* Unified Toolbar */}
        <div className="team-toolbar">
          <div className="team-toolbar-left">
            <div className="segmented" role="tablist" aria-label="团队展示视图">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "tree"}
                className={`segmented-item ${viewMode === "tree" ? "active" : ""}`}
                onClick={() => changeViewMode("tree")}
              >
                <Icon.OrgTree size={13} /> 架构树
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "list"}
                className={`segmented-item ${viewMode === "list" ? "active" : ""}`}
                onClick={() => changeViewMode("list")}
              >
                <Icon.List size={13} /> 列表视图
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "cards"}
                className={`segmented-item ${viewMode === "cards" ? "active" : ""}`}
                onClick={() => changeViewMode("cards")}
              >
                <Icon.LayoutGrid size={13} /> 卡片视图
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "analytics"}
                className={`segmented-item ${viewMode === "analytics" ? "active" : ""}`}
                onClick={() => changeViewMode("analytics")}
              >
                <Icon.BarChart size={13} /> 领导看板
              </button>
            </div>

            {viewMode !== "analytics" ? (
              <div className="search-box">
                <Icon.Search size={14} className="search-box-icon" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索成员、部门或任务…"
                  aria-label="搜索团队成员"
                />
                {query ? (
                  <button type="button" className="search-box-clear" aria-label="清空搜索" onClick={() => setQuery("")}>
                    <Icon.X size={13} />
                  </button>
                ) : null}
              </div>
            ) : null}

            {viewMode !== "tree" && (hasOrgTree || fullOrg.executives.length > 0 || fullOrg.unassigned.length > 0) ? (
              <CustomSelect
                variant="compact"
                value={selectedNode}
                onChange={setSelectedNode}
                options={deptSelectOptions}
                ariaLabel="按部门筛选"
              />
            ) : null}

            {viewMode !== "analytics" ? (
              <div className="team-filter-pills">
                {[
                  { key: "all", label: "全部" },
                  { key: "active", label: "仅看有任务" },
                  { key: "risk", label: "阻塞/逾期" }
                ].map((pill) => (
                  <button
                    key={pill.key}
                    type="button"
                    className={`pill-btn ${activityFilter === pill.key ? "active" : ""}`}
                    onClick={() => setActivityFilter(pill.key)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="team-toolbar-right">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onGoToDepartmentReport?.(selectedDeptId)}
            >
              <Icon.FileText size={14} /> {selectedDeptId ? "生成本部门周报" : "一键生成汇总周报"}
            </button>
            {viewMode !== "analytics" ? (
              <CustomSelect
                variant="compact"
                value={sortBy}
                onChange={setSortBy}
                options={[
                  { value: "load", label: "按今日负荷排序" },
                  { value: "blocked", label: "按阻塞告警排序" },
                  { value: "overdue", label: "按逾期风险排序" },
                  { value: "name", label: "按姓名排序" }
                ]}
                ariaLabel="排序方式"
              />
            ) : null}
            <button type="button" className="btn btn-secondary" onClick={refresh} disabled={loading}>
              <Icon.Refresh size={14} /> 刷新
            </button>
          </div>
        </div>

        {viewMode === "analytics" ? (
          <AnalyticsPanel
            todayKey={todayKey}
            departmentId={analyticsDeptParam}
            scopeLabel={selectedLabel}
            refreshSignal={analyticsRefreshTick}
            onDrillDepartment={(deptId) => setSelectedNode(deptId ? `dept:${deptId}` : "all")}
            onOpenCollabTask={onOpenCollabTask}
            onSelectWorkspace={onSelectWorkspace}
            onToast={onToast}
          />
        ) : loading && !members.length ? (
          <div className="card" style={{ padding: 40, textAlign: "center", color: "var(--ink-muted)" }}>
            正在汇总团队进度…
          </div>
        ) : viewMode === "tree" ? (
          /* ===================== Mode 1: Interactive Org Tree + Grouped List ===================== */
          <div className={`org-split-layout ${hasOrgTree ? "" : "single-col"}`}>
            {hasOrgTree ? (
              <aside className="card org-tree-sidebar" aria-label="公司组织架构树">
                <div className="org-tree-header">
                  <div className="org-tree-header-title">
                    <Icon.Building size={14} />
                    <span>组织架构</span>
                  </div>
                  <div className="org-tree-header-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setExpandedIds(new Set(departments.map((d) => Number(d.id))))}
                      title="展开全部部门"
                    >
                      展开
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setExpandedIds(new Set())}
                      title="仅显示一级部门"
                    >
                      收起
                    </button>
                  </div>
                </div>

                <div className="org-tree-body">
                  <div
                    className={`org-tree-node org-tree-root ${selectedNode === "all" ? "active" : ""}`}
                    onClick={() => setSelectedNode("all")}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedNode("all");
                      }
                    }}
                  >
                    <Icon.OrgTree size={14} style={{ flexShrink: 0, color: "var(--accent)" }} />
                    <span className="org-tree-name">{isSuperAdmin ? "江苏文创 · 全公司" : `${currentUser?.departmentName || "全部部门"}`}</span>
                    <span className="org-tree-meta tabular">
                      <span className="org-tree-count">{members.length}</span>
                    </span>
                  </div>

                  {renderTreeNodes(fullOrg.visibleRoots, 0)}

                  {fullOrg.executives.length > 0 ? (
                    <div
                      className={`org-tree-node ${selectedNode === "exec" ? "active" : ""}`}
                      style={{ paddingLeft: 10, marginTop: 4, borderTop: "1px dashed var(--border-subtle)", paddingTop: 8 }}
                      onClick={() => setSelectedNode("exec")}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedNode("exec");
                        }
                      }}
                    >
                      <span className="org-tree-caret-spacer" />
                      <span className="org-tree-name">公司管理层</span>
                      <span className="org-tree-meta tabular">
                        <span className="org-tree-count">{fullOrg.executives.length}</span>
                      </span>
                    </div>
                  ) : null}

                  {fullOrg.unassigned.length > 0 ? (
                    <div
                      className={`org-tree-node ${selectedNode === "unassigned" ? "active" : ""}`}
                      style={{ paddingLeft: 10, marginTop: 2 }}
                      onClick={() => setSelectedNode("unassigned")}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedNode("unassigned");
                        }
                      }}
                    >
                      <span className="org-tree-caret-spacer" />
                      <span className="org-tree-name">未分配部门</span>
                      <span className="org-tree-meta tabular">
                        <span className="org-tree-count">{fullOrg.unassigned.length}</span>
                      </span>
                    </div>
                  ) : null}
                </div>
              </aside>
            ) : null}

            <div className="org-main-pane">
              <div className="org-pane-banner">
                <div className="org-pane-breadcrumb">
                  <Icon.Building size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                  <strong>{selectedLabel}</strong>
                  <span className="badge badge-neutral tabular">{totalTreeMatched} 人</span>
                  {selectedNode !== "all" ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedNode("all")}>
                      {isSuperAdmin ? "返回全公司" : "返回全部可见"}
                    </button>
                  ) : null}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setCollapsedSections(new Set())}
                  >
                    全部展开
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setCollapsedSections(new Set(treeSections.map((s) => s.key)))}
                  >
                    全部折叠
                  </button>
                </div>
              </div>

              {!totalTreeMatched ? (
                <EmptyState
                  icon={<Icon.Users size={22} />}
                  title="当前筛选下没有匹配的成员"
                  description={activityFilter !== "all" || query ? "试试切换回「全部」筛选或清空搜索关键词。" : "该部门下暂未分配成员。"}
                />
              ) : (
                <div className="org-section-list">
                  {treeSections.map((section) => {
                    if (!section.matchedMembers.length) return null;
                    const collapsed = collapsedSections.has(section.key);
                    const secStats = section.stats;
                    return (
                      <section
                        key={section.key}
                        className={`card org-dept-section depth-${Math.min(section.depth, 2)}`}
                      >
                        <button
                          type="button"
                          className="org-dept-section-head"
                          onClick={() => toggleSection(section.key)}
                        >
                          <div className="org-dept-section-left">
                            {collapsed ? <Icon.ChevronRight size={15} /> : <Icon.ChevronDown size={15} />}
                            {section.depth > 0 && section.path?.length > 1 ? (
                              <span className="org-dept-path-parent">{section.path.slice(0, -1).join(" / ")} /</span>
                            ) : null}
                            <span className="org-dept-section-title">{section.title}</span>
                            <span className="badge badge-neutral tabular">{section.matchedMembers.length} 人</span>
                            {secStats.activeTasks > 0 ? (
                              <span className="badge badge-active tabular">活跃 {secStats.activeTasks}</span>
                            ) : null}
                            {secStats.blocked > 0 ? (
                              <span className="badge badge-blocked tabular">阻塞 {secStats.blocked}</span>
                            ) : null}
                            {secStats.overdue > 0 ? (
                              <span className="badge badge-high tabular">逾期 {secStats.overdue}</span>
                            ) : null}
                          </div>
                          <div className="org-dept-section-right tabular">
                            {secStats.todayTotal > 0 ? (
                              <span>今日 {secStats.todayDone}/{secStats.todayTotal}</span>
                            ) : (
                              <span style={{ color: "var(--ink-faint)" }}>今日无排期</span>
                            )}
                          </div>
                        </button>

                        {!collapsed ? (
                          <div className="org-member-list">
                            {section.matchedMembers.map((item) => (
                              <MemberRow
                                key={item.user.id}
                                item={item}
                                currentUserId={currentUser?.id}
                                showDept={false}
                                onSelectWorkspace={onSelectWorkspace}
                              />
                            ))}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : !filteredFlat.length ? (
          <EmptyState
            icon={<Icon.Users size={22} />}
            title="没有匹配的团队成员"
            description="试试清空搜索词、切换筛选条件或选择其他部门。"
          />
        ) : viewMode === "list" ? (
          /* ===================== Mode 2: Compact Global Table / List View ===================== */
          <div className="card org-flat-list-card">
            <div className="org-flat-list-head">
              <span>成员与部门 ({filteredFlat.length})</span>
              <span>当前重点任务</span>
              <span>今日 / 活跃 / 本周进度 / 状态</span>
              <span style={{ textAlign: "right" }}>操作</span>
            </div>
            <div className="org-member-list">
              {filteredFlat.map((item) => (
                <MemberRow
                  key={item.user.id}
                  item={item}
                  currentUserId={currentUser?.id}
                  showDept
                  onSelectWorkspace={onSelectWorkspace}
                />
              ))}
            </div>
          </div>
        ) : (
          /* ===================== Mode 3: Rich Card Grid View ===================== */
          <div className="member-grid">
            {filteredFlat.map((item) => {
              const weekPct = item.weekPlanTotal ? Math.round((item.weekPlanDone / item.weekPlanTotal) * 100) : 0;
              const isSelf = item.user.id === currentUser?.id;
              const roleTag = roleTagForMember(item.user);
              return (
                <div key={item.user.id} className="card member-card">
                  <div className="member-head">
                    <Avatar name={item.user.displayName || item.user.username} seed={item.user.username} size={38} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 700, fontSize: 14.5, color: "var(--ink-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {item.user.displayName || item.user.username}
                        </span>
                        {roleTag ? <span className={`badge ${roleTag.cls}`}>{roleTag.label}</span> : null}
                        {isSelf ? <span className="badge badge-active">本人</span> : null}
                        {item.user.departmentName ? <span className="badge badge-neutral">{item.user.departmentName}</span> : null}
                        {item.blockedCount > 0 ? <span className="badge badge-blocked tabular">阻塞 {item.blockedCount}</span> : null}
                        {item.overdueCount > 0 ? <span className="badge badge-high tabular">逾期 {item.overdueCount}</span> : null}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        @{item.user.username} · {item.updatedAt ? `更新于 ${new Date(item.updatedAt).toLocaleDateString("zh-CN")}` : "尚未同步"}
                      </div>
                    </div>
                  </div>

                  <div className="member-metrics tabular">
                    <div>
                      <div className="member-metric-val">{item.todayPlanDone}/{item.todayPlanTotal}</div>
                      <div className="member-metric-label">今日计划</div>
                    </div>
                    <div>
                      <div className="member-metric-val">{item.activeTaskCount}</div>
                      <div className="member-metric-label">活跃任务</div>
                    </div>
                    <div>
                      <div className="member-metric-val">{item.highPriorityCount}</div>
                      <div className="member-metric-label">高优先级</div>
                    </div>
                  </div>

                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, color: "var(--ink-muted)", marginBottom: 4 }}>
                      <span>本周计划完成率</span>
                      <span className="tabular">{item.weekPlanTotal ? `${item.weekPlanDone}/${item.weekPlanTotal} (${weekPct}%)` : "本周暂无排期"}</span>
                    </div>
                    <div className="progress-bar">
                      <div className={`progress-bar-fill ${weekPct === 100 && item.weekPlanTotal > 0 ? "done" : ""}`} style={{ width: `${weekPct}%` }} />
                    </div>
                  </div>

                  <div className="member-tasks-preview">
                    {!item.topTasks?.length ? (
                      <div style={{ fontSize: 12, color: "var(--ink-faint)" }}>当前无进行中任务</div>
                    ) : (item.topTasks || []).map((task) => (
                      <div key={task.id} className="member-task-line">
                        <PriorityBadge priority={task.priority} />
                        {task.blocked ? <span className="badge badge-blocked" style={{ padding: "0 4px", fontSize: 10 }}>阻塞</span> : null}
                        <span>{task.name}</span>
                      </div>
                    ))}
                  </div>

                  <button type="button" className="btn btn-secondary btn-block" onClick={() => onSelectWorkspace(item.user)}>
                    进入工作台 <Icon.ArrowRight size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
