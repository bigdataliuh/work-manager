import "dotenv/config";
import { pathToFileURL } from "node:url";

import { ensureAuthSchema, hashPassword } from "./auth-repository.js";
import { getDbPool } from "./db.js";
import { ensureOrgSchema } from "./org-repository.js";

export const COMPANY_DEPARTMENTS = [
  // 一级部门（6 个）
  { name: "办公室", parent: null, sortOrder: 10, description: "综合行政、人力资源、党群人事与车队" },
  { name: "财务部", parent: null, sortOrder: 20, description: "公司财务管理、会计与出纳" },
  { name: "会展事业部", parent: null, sortOrder: 30, description: "会展策划、平面设计与执行运营" },
  { name: "文旅事业部+展览设计研究院", parent: null, sortOrder: 40, description: "文旅事业部与展览设计研究院分管板块" },
  { name: "数智产品部", parent: null, sortOrder: 50, description: "数智化产品研发与运营板块" },
  { name: "品牌活动部", parent: null, sortOrder: 60, description: "品牌活动策划与新媒体运营" },
  // 二级部门（4 个）
  { name: "文旅事业部", parent: "文旅事业部+展览设计研究院", sortOrder: 41, description: "文旅项目工程与现场运营" },
  { name: "展览设计研究院", parent: "文旅事业部+展览设计研究院", sortOrder: 42, description: "展览策划、设计与商务" },
  { name: "数智拓展", parent: "数智产品部", sortOrder: 51, description: "数智拓展研发、设计与策划" },
  { name: "数字平台", parent: "数智产品部", sortOrder: 52, description: "数字平台业务线" },
  // 三级部门（2 个，挂在数字平台下）
  { name: "文化消费", parent: "数字平台", sortOrder: 53, description: "文化消费运营" },
  { name: "公共文化", parent: "数字平台", sortOrder: 54, description: "公共文化运营与研发" }
];

export const COMPANY_USERS = [
  // 公司层最高权限（陈虹、吕菽菲）
  { username: "chenhong", displayName: "陈虹", role: "admin", adminLevel: 1, isSuperAdmin: true, department: null, deptRole: "member" },
  { username: "lvshufei", displayName: "吕菽菲", role: "admin", adminLevel: 1, isSuperAdmin: true, department: null, deptRole: "member" },
  // 独立账号（不属于公司层管理员）
  { username: "zhangli", displayName: "张莉", role: "user", department: null, deptRole: "member" },

  // 办公室（6 人）
  { username: "shaoying", displayName: "邵颖", role: "user", department: "办公室", deptRole: "manager" },
  { username: "dongkexin", displayName: "董可欣", role: "user", department: "办公室", deptRole: "member" },
  { username: "liuweiqiang", displayName: "刘维强", role: "user", department: "办公室", deptRole: "member" },
  { username: "zhaobei", displayName: "赵蓓", role: "user", department: "办公室", deptRole: "member" },
  { username: "jianglei", displayName: "江磊", role: "user", department: "办公室", deptRole: "member" },
  { username: "zhuminghong", displayName: "朱明鸿", role: "user", department: "办公室", deptRole: "member" },

  // 财务部（5 人）
  { username: "zhangyingbo", displayName: "张颖波", role: "user", department: "财务部", deptRole: "manager" },
  { username: "lvhui", displayName: "吕慧", role: "user", department: "财务部", deptRole: "manager" },
  { username: "luliqing", displayName: "鲁礼青", role: "user", department: "财务部", deptRole: "member" },
  { username: "zhangxiaoyan", displayName: "张小燕", role: "user", department: "财务部", deptRole: "member" },
  { username: "dongmingzhu", displayName: "董明珠", role: "user", department: "财务部", deptRole: "member" },

  // 会展事业部（11 人）
  { username: "miaocencen", displayName: "缪岑岑", role: "user", department: "会展事业部", deptRole: "manager" },
  { username: "jiangyizhen", displayName: "姜懿珍", role: "user", department: "会展事业部", deptRole: "manager" },
  { username: "liyong", displayName: "李勇", role: "user", department: "会展事业部", deptRole: "manager" },
  { username: "zhaoyue", displayName: "赵玥", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "chenchen", displayName: "陈晨", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "huyujie", displayName: "胡钰洁", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "chenjunru", displayName: "陈俊汝", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "tangyi", displayName: "汤仪", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "fanjiayun", displayName: "范佳韵", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "zhangxiang", displayName: "张想", role: "user", department: "会展事业部", deptRole: "member" },
  { username: "zhuxinyue", displayName: "朱昕月", role: "user", department: "会展事业部", deptRole: "member" },

  // 文旅事业部+展览设计研究院（1 + 3 + 3 = 7 人）
  { username: "zhangchangjian", displayName: "张昌健", role: "user", department: "文旅事业部+展览设计研究院", deptRole: "manager" },
  { username: "zhangxiaoyue", displayName: "张箫月", role: "user", department: "文旅事业部", deptRole: "manager" },
  { username: "mipeng", displayName: "米鹏", role: "user", department: "文旅事业部", deptRole: "member" },
  { username: "liuxiaojian", displayName: "刘晓剑", role: "user", department: "文旅事业部", deptRole: "member" },
  { username: "chaiyu", displayName: "柴彧", role: "user", department: "展览设计研究院", deptRole: "manager" },
  { username: "zhangnian", displayName: "张念", role: "user", department: "展览设计研究院", deptRole: "member" },
  { username: "ruanweiqi", displayName: "阮玮琪", role: "user", department: "展览设计研究院", deptRole: "member" },

  // 数智产品部（2 + 7 + 1 + 1 + 2 = 13 人）
  { username: "liuhaiqing", displayName: "刘海庆", role: "user", department: "数智产品部", deptRole: "manager" },
  { username: "tanglinchao", displayName: "汤林超", role: "user", department: "数智产品部", deptRole: "manager" },
  // 刘昊沿用已有 admin 账号（不改现有密码、不强制改密；对其他所有角色隐身展示为普通数智拓展主管）
  {
    username: "admin",
    displayName: "刘昊",
    role: "admin",
    adminLevel: 1,
    isSuperAdmin: true,
    department: "数智拓展",
    deptRole: "manager",
    isExistingRoot: true
  },
  { username: "lvmenglin", displayName: "吕梦琳", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "xujun", displayName: "徐军", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "zhaowendong", displayName: "赵文东", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "buyanwen", displayName: "卜彦文", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "zoukexuan", displayName: "邹可萱", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "mengxiangyun", displayName: "孟祥芸", role: "user", department: "数智拓展", deptRole: "member" },
  { username: "xuqin", displayName: "徐秦", role: "user", department: "数字平台", deptRole: "manager" },
  { username: "chenyun", displayName: "陈芸", role: "user", department: "文化消费", deptRole: "member" },
  { username: "zhouxingfang", displayName: "周兴芳", role: "user", department: "公共文化", deptRole: "member" },
  { username: "lidanqing", displayName: "李丹青", role: "user", department: "公共文化", deptRole: "member" },

  // 品牌活动部（4 人）
  { username: "guoyajing", displayName: "郭雅婧", role: "user", department: "品牌活动部", deptRole: "manager" },
  { username: "zhouting", displayName: "周婷", role: "user", department: "品牌活动部", deptRole: "member" },
  { username: "zhaoyitong", displayName: "赵翊彤", role: "user", department: "品牌活动部", deptRole: "member" },
  { username: "liusiyu", displayName: "柳思雨", role: "user", department: "品牌活动部", deptRole: "member" }
];

export async function seedCompanyOrg() {
  await ensureAuthSchema();
  await ensureOrgSchema();

  const pool = getDbPool();
  const deptIdByName = new Map();
  let deptCreated = 0;
  let deptUpdated = 0;

  for (const dept of COMPANY_DEPARTMENTS) {
    const parentId = dept.parent ? deptIdByName.get(dept.parent) : null;
    if (dept.parent && !parentId) {
      throw new Error(`Parent department not found: ${dept.parent} (for ${dept.name})`);
    }
    const [existing] = await pool.query("SELECT id FROM departments WHERE name = ? LIMIT 1", [dept.name]);
    if (existing.length) {
      const id = Number(existing[0].id);
      await pool.query(
        "UPDATE departments SET parent_id = ?, description = ?, sort_order = ? WHERE id = ?",
        [parentId, dept.description || "", dept.sortOrder || 0, id]
      );
      deptIdByName.set(dept.name, id);
      deptUpdated += 1;
    } else {
      const [result] = await pool.query(
        "INSERT INTO departments (name, parent_id, description, sort_order) VALUES (?, ?, ?, ?)",
        [dept.name, parentId, dept.description || "", dept.sortOrder || 0]
      );
      deptIdByName.set(dept.name, Number(result.insertId));
      deptCreated += 1;
    }
  }

  let usersCreated = 0;
  let usersUpdated = 0;
  const seededUsernames = new Set();

  for (const entry of COMPANY_USERS) {
    const username = entry.username.trim().toLowerCase();
    seededUsernames.add(username);
    const departmentId = entry.department ? deptIdByName.get(entry.department) : null;
    if (entry.department && !departmentId) {
      throw new Error(`Department not found for user ${username}: ${entry.department}`);
    }

    const role = entry.role === "admin" ? "admin" : "user";
    const isSuper = role === "admin" && Boolean(entry.isSuperAdmin);
    const adminLevel = role === "admin" ? (isSuper ? 1 : Number(entry.adminLevel || 3)) : 3;
    const deptRole = departmentId && entry.deptRole === "manager" ? "manager" : "member";

    const [existing] = await pool.query("SELECT id FROM users WHERE username = ? LIMIT 1", [username]);
    if (existing.length) {
      // Idempotent update: NEVER overwrite existing password_hash or user_states.
      const userId = Number(existing[0].id);
      if (entry.isExistingRoot) {
        await pool.query(
          "UPDATE users SET display_name = ?, role = ?, admin_level = ?, is_super_admin = ?, department_id = ?, dept_role = ?, must_change_password = 0, is_active = 1 WHERE id = ?",
          [entry.displayName, role, adminLevel, isSuper ? 1 : 0, departmentId, deptRole, userId]
        );
      } else {
        await pool.query(
          "UPDATE users SET display_name = ?, role = ?, admin_level = ?, is_super_admin = ?, department_id = ?, dept_role = ?, is_active = 1 WHERE id = ?",
          [entry.displayName, role, adminLevel, isSuper ? 1 : 0, departmentId, deptRole, userId]
        );
      }
      usersUpdated += 1;
    } else {
      if (entry.isExistingRoot) {
        throw new Error(`Expected existing root account '${username}' was not found in database.`);
      }
      const passwordHash = await hashPassword(username);
      await pool.query(
        "INSERT INTO users (username, display_name, role, admin_level, is_super_admin, department_id, dept_role, password_hash, must_change_password, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)",
        [username, entry.displayName, role, adminLevel, isSuper ? 1 : 0, departmentId, deptRole, passwordHash]
      );
      usersCreated += 1;
    }
  }

  const [allUsers] = await pool.query("SELECT id, username, display_name, is_active FROM users ORDER BY id ASC");
  const otherUsers = allUsers
    .filter((u) => !seededUsernames.has(String(u.username || "").toLowerCase()))
    .map((u) => ({ id: Number(u.id), username: u.username, displayName: u.display_name, isActive: Boolean(u.is_active) }));

  return {
    departments: { total: COMPANY_DEPARTMENTS.length, created: deptCreated, updated: deptUpdated },
    users: { totalRoster: COMPANY_USERS.length, created: usersCreated, updated: usersUpdated, dbTotal: allUsers.length },
    otherUsers
  };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  try {
    const summary = await seedCompanyOrg();
    console.log("[seed-org] summary:", JSON.stringify(summary, null, 2));
  } finally {
    await getDbPool().end();
  }
}
