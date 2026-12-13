import { useEffect, useState } from "react";

/** Minimaler Router: Die Oberfläche hat nur wenige Seiten, dafür reicht die History-API. */

export function navigate(path: string, options: { replace?: boolean } = {}): void {
  if (path === window.location.pathname + window.location.search) return;
  if (options.replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function current(): string {
  return window.location.pathname + window.location.search;
}

/** Pfad und Suchteil der Adresse; ändert sich bei navigate() und bei Zurück/Vor. */
export function useLocation(): { path: string; search: URLSearchParams } {
  const [location, setLocation] = useState(current);
  useEffect(() => {
    const onChange = () => setLocation(current());
    window.addEventListener("popstate", onChange);
    return () => window.removeEventListener("popstate", onChange);
  }, []);
  const [path, search = ""] = location.split("?");
  return { path: path ?? "/", search: new URLSearchParams(search) };
}

export function usePath(): string {
  return useLocation().path;
}

/** Liest einen Parameter aus der Adresse, z.B. ?error=mfa_required. */
export function queryParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}
