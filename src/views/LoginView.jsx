import React, { useEffect, useRef, useState } from "react";
import { getIsoWeekInfo } from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { Checkbox } from "../components/FormControls.jsx";

const REMEMBERED_USER_KEY = "wm_remembered_username_v1";

const CN_MONTHS = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
const CN_WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

// 周一到周日随日常节奏自动切换的短句
const WEEKDAY_LINES = {
  1: ["新的一周，", "先喝口水慢慢开工。"],
  2: ["稳步推进，", "离周五又近了一天。"],
  3: ["过完今天，", "这周就过半了。"],
  4: ["周四了，", "手头的活慢慢收口。"],
  5: ["今天周五，", "发完周报早点下班。"],
  0: ["周末还在忙，", "弄完就休息吧。"],
  6: ["周末还在忙，", "弄完就休息吧。"]
};

function getTimeGreeting(hour) {
  if (hour >= 5 && hour < 11) return "早上好";
  if (hour >= 11 && hour < 14) return "中午好";
  if (hour >= 14 && hour < 19) return "下午好";
  return "晚上好";
}

function buildDailyInfo(date = new Date()) {
  const dayOfWeek = date.getDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  const isoWeek = getIsoWeekInfo(date);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    yearMonth: `${date.getFullYear()} 年 ${CN_MONTHS[date.getMonth()]}`,
    weekLabel: `第 ${isoWeek.week} 周`,
    dayNum: pad(date.getDate()),
    weekdayLabel: CN_WEEKDAYS[dayOfWeek],
    dayTypeLabel: isWeekend ? "周末" : "工作日",
    greeting: getTimeGreeting(date.getHours()),
    clock: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    lines: WEEKDAY_LINES[dayOfWeek] || WEEKDAY_LINES[1]
  };
}

function resolveIsDark(themeMode) {
  if (themeMode === "dark") return true;
  if (themeMode === "light") return false;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.theme) {
    return document.documentElement.dataset.theme === "dark";
  }
  return Boolean(typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
}

function loadRememberedUsername() {
  try {
    return window.localStorage.getItem(REMEMBERED_USER_KEY) || "";
  } catch {
    return "";
  }
}

function AuthSplitShell({ themeMode, onChangeTheme, footerText, children }) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const daily = buildDailyInfo(now);
  const isDark = resolveIsDark(themeMode);

  function handleToggleTheme() {
    onChangeTheme?.(isDark ? "light" : "dark");
  }

  return (
    <div className="auth-split">
      {/* Left Brand & Live Daily Calendar Panel */}
      <aside className="auth-stage" aria-label="江苏文创工作台日签">
        <div className="auth-stage-frame" aria-hidden="true" />
        <img
          src="./assets/jiangsu-wenchuang-mark.png"
          alt=""
          aria-hidden="true"
          className="auth-stage-watermark"
        />

        <div className="auth-stage-top">
          <div className="auth-stage-brand">
            <div className="auth-stage-logo">
              <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
            </div>
            <span className="auth-stage-brand-name">江苏文创 · 工作台</span>
          </div>
        </div>

        <div className="auth-stage-body">
          <div className="auth-quote-block">
            <span className="auth-quote-rule" aria-hidden="true" />
            <h1 className="auth-quote-title">
              {daily.lines[0]}
              <br />
              <span className="auth-quote-line-sub">{daily.lines[1]}</span>
            </h1>
          </div>

          <div className="auth-daily-card" aria-label="今日日签">
            <div className="auth-daily-top">
              <span>{daily.yearMonth}</span>
              <span className="tabular">{daily.weekLabel}</span>
            </div>
            <div className="auth-daily-main">
              <div className="auth-daily-day tabular">{daily.dayNum}</div>
              <div className="auth-daily-meta">
                <span className="auth-daily-weekday">{daily.weekdayLabel}</span>
                <span className="auth-daily-type">{daily.dayTypeLabel}</span>
              </div>
            </div>
            <div className="auth-daily-foot">
              <span>{daily.greeting}</span>
              <span className="auth-daily-clock tabular">{daily.clock}</span>
            </div>
          </div>
        </div>

        <div className="auth-stage-footer">
          <span>江苏文创 · 内部工作台</span>
          <span className="auth-stage-rhythm">任务排期 · 每日推进 · 一键汇报</span>
        </div>
      </aside>

      {/* Right Clean Auth Stage */}
      <main className="auth-panel">
        <div className="auth-panel-top">
          <div className="auth-mobile-brand">
            <div className="auth-mobile-logo">
              <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
            </div>
            <div className="auth-mobile-brand-text">
              <div className="auth-mobile-title">江苏文创 · 工作台</div>
              <div className="auth-mobile-sub">{daily.lines[0]}{daily.lines[1]}</div>
            </div>
          </div>

          {onChangeTheme ? (
            <button
              type="button"
              className="auth-theme-btn"
              onClick={handleToggleTheme}
              aria-label={isDark ? "切换为浅色模式" : "切换为深色模式"}
            >
              {isDark ? <Icon.Sun size={14} /> : <Icon.Moon size={14} />}
              <span>{isDark ? "浅色模式" : "深色模式"}</span>
            </button>
          ) : null}
        </div>

        <div className="auth-panel-center">
          {children}
        </div>

        <footer className="auth-panel-footer">
          {footerText || "请使用公司统一分配的内部账号登录 · 首次登录将引导设置专属安全密码"}
        </footer>
      </main>
    </div>
  );
}

export function LoadingScreen({ themeMode, onChangeTheme }) {
  return (
    <AuthSplitShell themeMode={themeMode} onChangeTheme={onChangeTheme}>
      <div className="auth-status-box">
        <div className="auth-status-logo">
          <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
        </div>
        <h2 className="auth-heading">正在连接工作空间…</h2>
        <p className="auth-desc">正在校验登录状态并同步您的最新日程</p>
        <div className="auth-loading-bar" aria-hidden="true">
          <span className="auth-loading-bar-inner" />
        </div>
      </div>
    </AuthSplitShell>
  );
}

export function ServiceUnavailableScreen({ onRetry, themeMode, onChangeTheme }) {
  return (
    <AuthSplitShell themeMode={themeMode} onChangeTheme={onChangeTheme}>
      <div className="auth-form-wrap" role="alert">
        <h2 className="auth-heading">服务暂时不可用</h2>
        <p className="auth-desc">暂时无法连接到工作台服务器</p>
        <div className="alert-box warning" style={{ marginTop: 24 }}>
          <Icon.CloudOff size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>请检查当前网络连接，或稍后点击下方按钮重新连接。</span>
        </div>
        <button type="button" className="auth-submit-btn" onClick={onRetry}>
          <Icon.Refresh size={15} />
          <span>重新连接</span>
        </button>
      </div>
    </AuthSplitShell>
  );
}

export function checkStrongPassword(password, currentPassword = "") {
  const value = String(password || "");
  const minLength = value.length >= 8;
  const maxLength = value.length <= 128;
  const hasUpper = /[A-Z]/.test(value);
  const hasLower = /[a-z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  const notSame = !currentPassword || value !== currentPassword;
  return {
    minLength,
    maxLength,
    hasUpper,
    hasLower,
    hasDigit,
    notSame,
    ok: minLength && maxLength && hasUpper && hasLower && hasDigit && notSame
  };
}

export function PasswordStrengthChecklist({ password, currentPassword = "" }) {
  const check = checkStrongPassword(password, currentPassword);
  const rules = [
    { key: "len", pass: check.minLength && check.maxLength, label: "长度 8–128 位" },
    { key: "upper", pass: check.hasUpper, label: "包含大写字母 (A-Z)" },
    { key: "lower", pass: check.hasLower, label: "包含小写字母 (a-z)" },
    { key: "digit", pass: check.hasDigit, label: "包含数字 (0-9)" }
  ];
  return (
    <div className="pw-checklist" aria-label="密码强度要求">
      {rules.map((rule) => (
        <div key={rule.key} className={`pw-rule ${rule.pass ? "pass" : ""}`}>
          <span className="pw-rule-dot">
            {rule.pass ? <Icon.Check size={10} strokeWidth={2.6} /> : null}
          </span>
          <span>{rule.label}</span>
        </div>
      ))}
    </div>
  );
}

export function LoginView({ onSubmit, error, sessionNotice, onClearError, loading, themeMode, onChangeTheme }) {
  const [username, setUsername] = useState(() => loadRememberedUsername());
  const [rememberUsername, setRememberUsername] = useState(() => Boolean(loadRememberedUsername()));
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [localError, setLocalError] = useState("");
  const userInputRef = useRef(null);
  const passInputRef = useRef(null);

  const visibleError = error || localError;

  function handlePasswordKeyEvent(event) {
    if (typeof event.getModifierState === "function") {
      setCapsLockOn(Boolean(event.getModifierState("CapsLock")));
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    const trimmed = username.trim();
    if (!trimmed) {
      setLocalError("请输入登录账号");
      userInputRef.current?.focus();
      return;
    }
    if (!password) {
      setLocalError("请输入登录密码");
      passInputRef.current?.focus();
      return;
    }
    setLocalError("");
    try {
      if (rememberUsername) window.localStorage.setItem(REMEMBERED_USER_KEY, trimmed);
      else window.localStorage.removeItem(REMEMBERED_USER_KEY);
    } catch { /* ignore */ }
    onSubmit(trimmed, password);
  }

  return (
    <AuthSplitShell themeMode={themeMode} onChangeTheme={onChangeTheme}>
      <form className="auth-form-wrap" onSubmit={handleSubmit} noValidate>
        <div className="auth-head">
          <h2 className="auth-heading">登录工作台</h2>
          <p className="auth-desc">使用公司统一分配的内部账号继续</p>
        </div>

        {sessionNotice ? (
          <div className="alert-box warning" role="status">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{sessionNotice}</span>
          </div>
        ) : null}

        <div className="auth-field">
          <div className="auth-field-head">
            <label className="field-label" htmlFor="login-user">登录账号</label>
          </div>
          <div className="auth-input-shell">
            <span className="auth-input-icon" aria-hidden="true">
              <Icon.User size={15} />
            </span>
            <input
              ref={userInputRef}
              id="login-user"
              className="auth-input"
              value={username}
              onChange={(event) => {
                setUsername(event.target.value);
                if (localError) setLocalError("");
                if (error) onClearError?.();
              }}
              placeholder="请输入公司分配的登录账号"
              autoComplete="username"
              autoFocus={!username}
            />
          </div>
        </div>

        <div className="auth-field">
          <div className="auth-field-head">
            <label className="field-label" htmlFor="login-pass">登录密码</label>
            <span className="auth-field-hint">忘记密码请联系管理员重置</span>
          </div>
          <div className="auth-input-shell">
            <span className="auth-input-icon" aria-hidden="true">
              <Icon.Lock size={15} />
            </span>
            <input
              ref={passInputRef}
              id="login-pass"
              className="auth-input has-toggle"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (localError) setLocalError("");
                if (error) onClearError?.();
              }}
              onKeyDown={handlePasswordKeyEvent}
              onKeyUp={handlePasswordKeyEvent}
              placeholder="请输入登录密码"
              autoComplete="current-password"
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showPassword ? "隐藏密码" : "显示密码"}
              onClick={() => setShowPassword((prev) => !prev)}
            >
              {showPassword ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
          {capsLockOn ? (
            <div className="auth-caps-hint">
              提示：当前键盘大写锁定（Caps Lock）已开启
            </div>
          ) : null}
        </div>

        <div className="auth-remember-row">
          <label
            className="auth-remember-label"
            onClick={() => setRememberUsername((prev) => !prev)}
          >
            <Checkbox checked={rememberUsername} onChange={setRememberUsername} ariaLabel="记住账号" />
            <span>记住账号</span>
          </label>
        </div>

        {visibleError ? (
          <div className="alert-box danger" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{visibleError}</span>
          </div>
        ) : null}

        <button
          type="submit"
          className="auth-submit-btn"
          disabled={loading}
        >
          <span>{loading ? "登录中…" : "进入工作台"}</span>
          {!loading ? <Icon.ArrowRight size={16} className="auth-submit-arrow" /> : null}
        </button>
      </form>
    </AuthSplitShell>
  );
}

export function ForcePasswordChangeView({ user, onSubmit, onLogout, onClearError, error, loading, themeMode, onChangeTheme }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);

  const strength = checkStrongPassword(newPassword, currentPassword);
  const confirmMismatch = Boolean(confirmPassword && confirmPassword !== newPassword);
  const sameAsOld = Boolean(currentPassword && newPassword && currentPassword === newPassword);
  const tooLong = newPassword.length > 128;
  const canSubmit = Boolean(!loading && currentPassword && strength.ok && confirmPassword === newPassword);

  function handleKeyEvent(event) {
    if (typeof event.getModifierState === "function") {
      setCapsLockOn(Boolean(event.getModifierState("CapsLock")));
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit(currentPassword, newPassword);
  }

  return (
    <AuthSplitShell
      themeMode={themeMode}
      onChangeTheme={onChangeTheme}
      footerText="设置专属密码后即可进入工作台"
    >
      <form className="auth-form-wrap auth-form-wrap-wide" onSubmit={handleSubmit}>
        <div className="auth-head">
          <h2 className="auth-heading">你好，{user?.displayName || user?.username}</h2>
          <p className="auth-desc">账号 @{user?.username} · 首次登录需设置专属安全密码</p>
        </div>

        <div className="alert-box info">
          <Icon.Shield size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>为保障账号与部门数据安全，请先将初始密码修改为<strong> 8–128 位且同时包含大写字母、小写字母和数字</strong>的新密码。</span>
        </div>

        <div className="auth-field">
          <label className="field-label" htmlFor="fp-current">当前初始密码</label>
          <div className="auth-input-shell">
            <span className="auth-input-icon" aria-hidden="true">
              <Icon.Lock size={15} />
            </span>
            <input
              id="fp-current"
              className="auth-input has-toggle"
              type={showCurrent ? "text" : "password"}
              value={currentPassword}
              onChange={(event) => {
                setCurrentPassword(event.target.value);
                if (error) onClearError?.();
              }}
              onKeyDown={handleKeyEvent}
              onKeyUp={handleKeyEvent}
              placeholder="请输入刚才登录用的初始密码"
              autoComplete="current-password"
              autoFocus
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showCurrent ? "隐藏密码" : "显示密码"}
              onClick={() => setShowCurrent((prev) => !prev)}
            >
              {showCurrent ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
        </div>

        <div className="auth-field">
          <label className="field-label" htmlFor="fp-new">设置新密码</label>
          <div className="auth-input-shell">
            <span className="auth-input-icon" aria-hidden="true">
              <Icon.Shield size={15} />
            </span>
            <input
              id="fp-new"
              className="auth-input has-toggle"
              type={showNew ? "text" : "password"}
              value={newPassword}
              onChange={(event) => {
                setNewPassword(event.target.value);
                if (error) onClearError?.();
              }}
              onKeyDown={handleKeyEvent}
              onKeyUp={handleKeyEvent}
              placeholder="请输入 8 位以上新密码（大小写字母 + 数字）"
              autoComplete="new-password"
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showNew ? "隐藏密码" : "显示密码"}
              onClick={() => setShowNew((prev) => !prev)}
            >
              {showNew ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
          {capsLockOn ? (
            <div className="auth-caps-hint">
              提示：当前键盘大写锁定（Caps Lock）已开启
            </div>
          ) : null}
        </div>

        <PasswordStrengthChecklist password={newPassword} currentPassword={currentPassword} />

        {tooLong ? (
          <div className="alert-box warning" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>密码长度不能超过 128 位。</span>
          </div>
        ) : null}

        {sameAsOld ? (
          <div className="alert-box warning" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>新密码不能与初始密码相同，请换一个更安全的密码。</span>
          </div>
        ) : null}

        <div className="auth-field">
          <label className="field-label" htmlFor="fp-confirm">确认新密码</label>
          <div className="auth-input-shell">
            <span className="auth-input-icon" aria-hidden="true">
              <Icon.Shield size={15} />
            </span>
            <input
              id="fp-confirm"
              className="auth-input"
              type={showNew ? "text" : "password"}
              value={confirmPassword}
              onChange={(event) => {
                setConfirmPassword(event.target.value);
                if (error) onClearError?.();
              }}
              placeholder="请再次输入新密码"
              autoComplete="new-password"
            />
          </div>
          {confirmMismatch ? (
            <div className="auth-inline-error">两次输入的新密码不一致</div>
          ) : null}
        </div>

        {error ? (
          <div className="alert-box danger" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{error}</span>
          </div>
        ) : null}

        <button type="submit" className="auth-submit-btn" disabled={!canSubmit}>
          <span>{loading ? "正在保存新密码…" : "确认修改并进入工作台"}</span>
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-block auth-logout-btn"
          disabled={loading}
          onClick={onLogout}
        >
          <Icon.LogOut size={14} /> 退出登录，切换其他账号
        </button>
      </form>
    </AuthSplitShell>
  );
}
