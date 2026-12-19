import { useCallback, useEffect, useState } from "react";

const THEME_KEY = "work-mgr-theme";
const DENSITY_KEY = "work-mgr-density";
const HOME_VIEW_KEY = "work-mgr-home-view";

function readPref(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

export function usePreferences() {
  const [themeMode, setThemeModeState] = useState(() => readPref(THEME_KEY, "system"));
  const [density, setDensityState] = useState(() => readPref(DENSITY_KEY, "comfortable"));
  const [homeView, setHomeViewState] = useState(() => readPref(HOME_VIEW_KEY, "today"));

  const applyTheme = useCallback((mode) => {
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    const resolved = mode === "dark" || (mode === "system" && prefersDark) ? "dark" : "light";
    document.documentElement.dataset.theme = resolved;
  }, []);

  useEffect(() => {
    applyTheme(themeMode);
    if (themeMode !== "system") return undefined;
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!media) return undefined;
    const listener = () => applyTheme("system");
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", listener);
      return () => media.removeEventListener("change", listener);
    }
    if (typeof media.addListener === "function") {
      media.addListener(listener);
      return () => media.removeListener(listener);
    }
    return undefined;
  }, [themeMode, applyTheme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  const setThemeMode = useCallback((next) => {
    setThemeModeState(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const setDensity = useCallback((next) => {
    setDensityState(next);
    try {
      localStorage.setItem(DENSITY_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const setHomeView = useCallback((next) => {
    setHomeViewState(next);
    try {
      localStorage.setItem(HOME_VIEW_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  return { themeMode, setThemeMode, density, setDensity, homeView, setHomeView };
}
