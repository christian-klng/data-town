import { createContext, useCallback, useContext, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { api, type City } from "./api";
import logoUrl from "./assets/logo.png";

// ---- Daten der Stadt, geteilt von Seitenleiste und Seiten ------------------------------------------------------

interface CityState {
  city: City | null;
  error: string | null;
  reload: () => Promise<void>;
}

export const CityContext = createContext<CityState>({ city: null, error: null, reload: async () => undefined });

export function useCity(): CityState {
  return useContext(CityContext);
}

export function useCityLoader(): CityState {
  const [city, setCity] = useState<City | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setCity(await api.get<City>("/api/city"));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => {
    void reload();
    // Synchronisierung und neue Verbindungen laufen im Hintergrund: beim Zurückkehren zum Tab neu laden.
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => document.visibilityState === "visible" && void reload(), 60_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [reload]);
  return { city, error, reload };
}

export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="dt-header">
      <span className="dt-crumb">
        <span style={{ color: "var(--dt-muted)" }}>Data Town</span>
        <span style={{ color: "#C4C4CA" }}>/</span>
        {title}
      </span>
      {children && <span style={{ display: "flex", gap: 6, alignItems: "center" }}>{children}</span>}
    </header>
  );
}


/** Logo von ai up (https://ai-up.club), daneben der Name der App. */
export function Logo({ style }: { style?: CSSProperties }) {
  return (
    <div className="dt-logo" style={style}>
      <img className="dt-logo-mark" src={logoUrl} alt="" aria-hidden="true" />
      Data Town
    </div>
  );
}
