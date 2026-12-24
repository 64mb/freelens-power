import { useEffect, useState } from "react";

export function isPowerLogsWorkspace(): boolean {
  return (
    !!document.querySelector('[data-testid="power-logs-page"]') || /\/power-logs\/?$/.test(window.location.pathname)
  );
}

export function usePowerLogsWorkspace(): boolean {
  const [active, setActive] = useState(isPowerLogsWorkspace);
  useEffect(() => {
    const update = (event: Event) => {
      const value = (event as CustomEvent<{ active?: unknown }>).detail?.active;
      if (typeof value === "boolean") setActive(value);
    };
    window.addEventListener("power-logs-workspace-change", update);
    return () => window.removeEventListener("power-logs-workspace-change", update);
  }, []);
  return active;
}
