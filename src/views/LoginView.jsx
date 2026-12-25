import React, { useEffect, useMemo, useRef, useState } from "react";
import { getIsoWeekInfo } from "../data.js";
import { buildDailyCardInfo } from "../chineseCalendar.js";
import { Icon } from "../components/Icons.jsx";
import { Checkbox } from "../components/FormControls.jsx";

const REMEMBERED_USER_KEY = "wm_remembered_username_v1";
const CAL_WEEKDAY_HEADERS = ["一", "二", "三", "四", "五", "六", "日"];

function formatLiveClock(date) {
  const h = date.getHours();
  const pad = (n) => String(n).padStart(2, "0");
  const greeting = h >= 5 && h < 11 ? "早上好" : h >= 11 && h < 14 ? "中午好" : h >= 14 && h < 19 ? "下午好" : "晚上好";
  return { greeting, clock: `${pad(h)}:${pad(date.getMinutes())}` };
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
  const [hoveredMarkText, setHoveredMarkText] = useState("");

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const dayStamp = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const daily = useMemo(
    () => buildDailyCardInfo(now, { isoWeek: getIsoWeekInfo(now) }),
    // Recompute calendar grid & upcoming nodes only when the calendar date changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dayStamp]
  );
  const { greeting, clock } = formatLiveClock(now);
  const isDark = resolveIsDark(themeMode);

  function handleToggleTheme() {
    onChangeTheme?.(isDark ? "light" : "dark");
  }

  const stageToneClass = daily.isSolemn
    ? "is-solemn"
    : daily.tone === "festive"
      ? "is-festive"
      : "";

  const defaultCalHint = daily.calendar.markCount > 0 ? `本月 ${daily.calendar.markCount} 个节点` : daily.weekLabel;

  return (
    <div className="auth-split">
      {/* Left Brand & Rich Daily Calendar Panel */}
      <aside className={`auth-stage ${stageToneClass}`.trim()} aria-label="江苏文创工作台日签">
        <div className="auth-stage-grid" aria-hidden="true" />
        <div className="auth-stage-frame" aria-hidden="true" />

        <svg className="auth-stage-arcs" viewBox="0 0 520 520" fill="none" aria-hidden="true">
          <circle cx="370" cy="150" r="110" stroke="rgba(255,255,255,0.09)" strokeWidth="1" />
          <circle cx="370" cy="150" r="185" stroke="rgba(255,255,255,0.065)" strokeWidth="1" strokeDasharray="3 6" />
          <circle cx="370" cy="150" r="265" stroke="rgba(255,255,255,0.05)" strokeWidth="1" />
          <line x1="100" y1="150" x2="520" y2="150" stroke="rgba(255,255,255,0.045)" strokeWidth="1" />
          <line x1="370" y1="0" x2="370" y2="420" stroke="rgba(255,255,255,0.045)" strokeWidth="1" />
        </svg>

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
          {daily.topMeta ? (
            <span className="auth-stage-top-meta tabular">{daily.topMeta}</span>
          ) : null}
        </div>

        <div className="auth-stage-body">
          <div className="auth-quote-block">
            <div className="auth-quote-eyebrow">
              <span className="auth-quote-rule" aria-hidden="true" />
              {daily.specialLabel ? (
                <span className="auth-quote-badge">{daily.specialLabel}</span>
              ) : null}
            </div>
            <h1 className="auth-quote-title">
              {daily.lines[0]}
              <br />
              <span className="auth-quote-line-sub">{daily.lines[1]}</span>
            </h1>
          </div>

          {/* 2-Column Frosted Glass Daily + Mini Month Calendar Panel */}
          <div className="auth-daily-panel" aria-label="今日日签与本月日历">
            <div className="auth-daily-left">
              <div className="auth-daily-ym">{daily.yearMonth}</div>
              <div className="auth-daily-center">
                <div className="auth-daily-day tabular">{daily.dayNum}</div>
                <div className="auth-daily-meta">
                  <span className="auth-daily-weekday">{daily.weekdayLabel}</span>
                  <span className="auth-daily-type">{daily.cardMetaSub}</span>
                </div>
              </div>
              <div className="auth-daily-foot">
                <span>{greeting}</span>
                <span className="auth-daily-clock tabular">{clock}</span>
              </div>
            </div>

            <div className="auth-daily-divider" aria-hidden="true" />

            <div className="auth-cal-wrap">
              <div className="auth-cal-head">
                <span className="auth-cal-title">{daily.monthCn}日历</span>
                <span className="auth-cal-hint tabular">{hoveredMarkText || defaultCalHint}</span>
              </div>
              <div className="auth-cal-grid">
                {CAL_WEEKDAY_HEADERS.map((dow) => (
                  <span key={dow} className="auth-cal-dow">{dow}</span>
                ))}
                {Array.from({ length: daily.calendar.leadingEmpty }, (_, i) => (
                  <span key={`e-${i}`} className="auth-cal-day is-empty" aria-hidden="true" />
                ))}
                {daily.calendar.days.map((cell) => {
                  const dotCls = cell.mark?.tone === "festive"
                    ? "is-festive"
                    : cell.mark?.tone === "solemn"
                      ? "is-solemn"
                      : "";
                  const markHint = cell.mark ? `${daily.monthNum}月${cell.day}日 · ${cell.mark.label}` : "";
                  return (
                    <span
                      key={cell.day}
                      className={`auth-cal-day tabular${cell.isWeekend ? " is-weekend" : ""}${cell.isToday ? " is-today" : ""}${cell.mark ? " has-mark" : ""}`}
                      onMouseEnter={markHint ? () => setHoveredMarkText(markHint) : undefined}
                      onMouseLeave={markHint ? () => setHoveredMarkText("") : undefined}
                    >
                      {cell.day}
                      {cell.mark && !cell.isToday ? (
                        <span className={`auth-cal-dot ${dotCls}`.trim()} aria-hidden="true" />
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Slim Upcoming Nodes & Year Progress Strip */}
          <div className="auth-upcoming-strip" aria-label="近期节点与年度进度">
            <div className="auth-upcoming-list">
              {daily.upcoming.map((item) => (
                <span key={`${item.month}-${item.day}-${item.label}`} className="auth-upcoming-item">
                  <span className="auth-upcoming-days tabular">{item.daysLabel}</span>
                  <span>{item.label}</span>
                </span>
              ))}
            </div>
            <div className="auth-year-prog tabular">
              <span>{daily.yearNum} 已过 {daily.yearProgressPct}%</span>
              <span className="auth-year-prog-track" aria-hidden="true">
                <span className="auth-year-prog-fill" style={{ width: `${daily.yearProgressPct}%` }} />
              </span>
            </div>
          </div>
        </div>

        <div className="auth-stage-footer">
          <span className="auth-stage-rhythm">任务排期 · 每日推进 · 一键汇报</span>
        </div>
      </aside>

      {/* Right Clean Auth Stage */}
      <main className="auth-panel">
        {/* Mobile-only Rich Daily Calendar Card (preserves lunar/solar/memorial craft on <=860px) */}
        <section className={`auth-mobile-daily ${stageToneClass}`.trim()} aria-label="江苏文创工作台日签">
          <div className="auth-mobile-daily-grid" aria-hidden="true" />
          <img
            src="./assets/jiangsu-wenchuang-mark.png"
            alt=""
            aria-hidden="true"
            className="auth-mobile-daily-watermark"
          />

          <div className="auth-mobile-daily-top">
            <div className="auth-mobile-daily-brand">
              <div className="auth-mobile-daily-logo">
                <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
              </div>
              <span className="auth-mobile-daily-brand-name">江苏文创 · 工作台</span>
            </div>
            <div className="auth-mobile-daily-top-right">
              {daily.topMeta ? (
                <span className="auth-mobile-daily-meta tabular">{daily.topMeta}</span>
              ) : null}
              {onChangeTheme ? (
                <button
                  type="button"
                  className="auth-mobile-theme-btn"
                  onClick={handleToggleTheme}
                  aria-label={isDark ? "切换为浅色模式" : "切换为深色模式"}
                >
                  {isDark ? <Icon.Sun size={14} /> : <Icon.Moon size={14} />}
                </button>
              ) : null}
            </div>
          </div>

          <div className="auth-mobile-daily-main">
            <div className="auth-mobile-daily-date">
              <div className="auth-mobile-daily-num tabular">{daily.dayNum}</div>
              <div className="auth-mobile-daily-sub">
                <span className="auth-mobile-daily-ym">{daily.yearMonth}</span>
                <span className="auth-mobile-daily-wk">{daily.weekdayLabel} · {daily.cardMetaSub}</span>
              </div>
            </div>

            <div className="auth-mobile-daily-quote">
              {daily.specialLabel ? (
                <span className="auth-mobile-daily-badge">{daily.specialLabel}</span>
              ) : null}
              <div className="auth-mobile-daily-lines">
                <span>{daily.lines[0]}</span>
                <span className="auth-mobile-daily-line-sub">{daily.lines[1]}</span>
              </div>
            </div>
          </div>

          <div className="auth-mobile-daily-foot tabular">
            <div className="auth-mobile-daily-upcoming">
              {daily.upcoming.slice(0, 2).map((item) => (
                <span key={`${item.month}-${item.day}-${item.label}`} className="auth-mobile-daily-chip">
                  <strong>{item.daysLabel}</strong> {item.label}
                </span>
              ))}
            </div>
            <span className="auth-mobile-daily-clock">{greeting} {clock}</span>
          </div>
        </section>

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

        <footer className="auth-panel-footer" aria-hidden={!footerText || undefined}>
          {footerText || ""}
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
      setLocalError("请输入账号");
      userInputRef.current?.focus();
      return;
    }
    if (!password) {
      setLocalError("请输入密码");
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
          <h2 className="auth-heading">账号登录</h2>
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
            <label className="field-label" htmlFor="login-user">账号</label>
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
              placeholder="请输入账号"
              autoComplete="username"
              autoFocus={!username}
            />
          </div>
        </div>

        <div className="auth-field">
          <div className="auth-field-head">
            <label className="field-label" htmlFor="login-pass">密码</label>
            <span className="auth-field-hint">忘记密码请联系管理员</span>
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
              placeholder="请输入密码"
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
      footerText="设置完成后将自动进入工作台"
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
