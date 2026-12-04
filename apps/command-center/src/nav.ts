import { useEffect, useState } from "react";

export type RouteId = "overview" | "topology" | "console" | "lab" | "presentation";

export interface RouteDef {
  id: RouteId;
  label: string;
  hash: string;
}

export const ROUTES: readonly RouteDef[] = [
  { id: "overview", label: "Overview", hash: "#/overview" },
  { id: "topology", label: "Network Topology", hash: "#/topology" },
  { id: "console", label: "Message Console", hash: "#/console" },
  { id: "lab", label: "Testing Lab", hash: "#/lab" },
  { id: "presentation", label: "Presentation Mode", hash: "#/presentation" },
];

/** Map a location hash to a route; unknown or empty hashes fall back to Overview. */
export function routeFromHash(hash: string): RouteId {
  return ROUTES.find((r) => r.hash === hash)?.id ?? "overview";
}

export function hashFor(id: RouteId): string {
  return ROUTES.find((r) => r.id === id)?.hash ?? "#/overview";
}

export function useRoute(): RouteId {
  const [route, setRoute] = useState<RouteId>(() => routeFromHash(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(routeFromHash(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
