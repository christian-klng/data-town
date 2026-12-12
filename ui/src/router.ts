import { useEffect, useState } from "react";

/** Minimaler Router: Die Oberfläche hat nur wenige Seiten, dafür reicht die History-API. */

export function navigate(path: string): void {
  if (path === window.location.pathname + window.location.search) return;
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onChange = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onChange);
    return () => window.removeEventListener("popstate", onChange);
  }, []);
  return path;
}

/** Liest einen Parameter aus der Adresse, z.B. ?error=mfa_required. */
export function queryParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}
