import { useState, type ReactNode } from "react";
import { IconCollapse, IconConsole, IconLab, IconLogo, IconMenu, IconOverview, IconPresent, IconRefresh, IconTopology } from "../icons.js";
import { ROUTES, hashFor, type RouteId } from "../nav.js";
import { useStatus } from "../state/StatusProvider.js";
import type { ConnectionState } from "../state/metrics.js";

const NAV_ICONS: Record<RouteId, () => ReactNode> = {
  overview: () => <IconOverview />,
  topology: () => <IconTopology />,
  console: () => <IconConsole />,
  lab: () => <IconLab />,
  presentation: () => <IconPresent />,
};

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  checking: "Checking",
  connected: "Connected",
  partial: "Partially Connected",
  disconnected: "Disconnected",
};

export function ConnectionIndicator() {
  const { connection, metrics } = useStatus();
  return (
    <div
      className={`conn conn-${connection}`}
      role="status"
      title={`${metrics.agentsReachable} of ${metrics.agentsTotal} agents verified via /status`}
    >
      <span className="conn-dot" aria-hidden="true" />
      <span className="conn-label">{CONNECTION_LABEL[connection]}</span>
      <span className="conn-count">
        {connection === "checking" ? "" : `${metrics.agentsReachable}/${metrics.agentsTotal}`}
      </span>
    </div>
  );
}

function TopBar({ title, onMenu }: { title: string; onMenu: () => void }) {
  const { refresh, refreshing } = useStatus();
  return (
    <header className="topbar">
      <button type="button" className="icon-btn menu-btn" onClick={onMenu} aria-label="Open navigation">
        <IconMenu />
      </button>
      <h1 className="topbar-title">{title}</h1>
      <div className="topbar-spacer" />
      <a className="btn" href={hashFor("presentation")} title="Start Presentation Mode">
        Present
      </a>
      <ConnectionIndicator />
      <button type="button" className="icon-btn" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh status" title="Refresh status">
        <span className={refreshing ? "spin" : undefined}>
          <IconRefresh />
        </span>
      </button>
    </header>
  );
}

function Sidebar({ route, collapsed, open, onToggle, onClose }: { route: RouteId; collapsed: boolean; open: boolean; onToggle: () => void; onClose: () => void }) {
  return (
    <>
      <div className={`scrim${open ? " scrim-on" : ""}`} onClick={onClose} aria-hidden="true" />
      <aside className={`sidebar${collapsed ? " sidebar-collapsed" : ""}${open ? " sidebar-open" : ""}`} aria-label="Primary">
        <div className="brand">
          <IconLogo />
          <div className="brand-text">
            <span className="brand-name">RelayMesh</span>
            <span className="brand-sub">
              Command Center <span className="accent-glyph" aria-hidden="true">ab</span>
            </span>
          </div>
        </div>
        <nav className="nav">
          {ROUTES.map((r) => (
            <a
              key={r.id}
              href={r.hash}
              className={`nav-item${route === r.id ? " nav-active" : ""}`}
              aria-current={route === r.id ? "page" : undefined}
              title={collapsed ? r.label : undefined}
              onClick={onClose}
            >
              <span className="nav-icon">{NAV_ICONS[r.id]()}</span>
              <span className="nav-label">{r.label}</span>
            </a>
          ))}
        </nav>
        <button type="button" className="collapse-btn" onClick={onToggle} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-pressed={collapsed}>
          <span className={collapsed ? "flip" : undefined}>
            <IconCollapse />
          </span>
          <span className="nav-label">Collapse</span>
        </button>
      </aside>
    </>
  );
}

export function Shell({ route, children }: { route: RouteId; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const title = ROUTES.find((r) => r.id === route)?.label ?? "Overview";
  return (
    <div className={`shell${collapsed ? " shell-collapsed" : ""}`}>
      <Sidebar route={route} collapsed={collapsed} open={open} onToggle={() => setCollapsed((c) => !c)} onClose={() => setOpen(false)} />
      <div className="main">
        <TopBar title={title} onMenu={() => setOpen(true)} />
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
