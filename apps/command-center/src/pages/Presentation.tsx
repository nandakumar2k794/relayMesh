import { useCallback, useEffect, useReducer, useState } from "react";
import { hashFor } from "../nav.js";
import { AUTO_ADVANCE_MS, initialState, keyToAction, progressFraction, reduce } from "../presentation/controller.js";
import { LivePanel } from "../presentation/LivePanel.js";
import { SceneDiagram } from "../presentation/SceneDiagram.js";
import { FUTURE_FEATURES, IMPLEMENTED_FEATURES, SCENES, SCENE_COUNT, buildNarrationScript } from "../presentation/scenes.js";
import { useStatus } from "../state/StatusProvider.js";

function exit(): void {
  window.location.hash = hashFor("overview");
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function ReliabilityScene() {
  return (
    <div className="pres-lists">
      <div className="pres-list-card">
        <h3>Implemented</h3>
        <ul>
          {IMPLEMENTED_FEATURES.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      </div>
      <div className="pres-list-card">
        <h3>What the repository tests cover</h3>
        <ul>
          <li>Protocol validation and storage operations</li>
          <li>Node identity, signing and key files</li>
          <li>Two-agent delivery, duplicates and receipts</li>
          <li>Retry, restart recovery and shutdown</li>
          <li>Dashboard client, gateway allow-list and state logic</li>
        </ul>
        <p className="pres-note">No test counts are shown. They are not measured by this dashboard.</p>
      </div>
    </div>
  );
}

function ArchitectureScene() {
  return (
    <div className="pres-lists">
      <div className="pres-list-card">
        <h3>Current architecture</h3>
        <ul>
          <li>Independent relay agents, one SQLite database each</li>
          <li>Direct HTTP link to one configured neighbor</li>
          <li>Hop receipts recorded at the sender</li>
          <li>Read-only GET /status consumed by this dashboard</li>
        </ul>
      </div>
      <div className="pres-list-card pres-future">
        <h3>
          Future work <span className="tag tag-warn">Not implemented</span>
        </h3>
        <ul>
          {FUTURE_FEATURES.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function Presentation() {
  const { snapshots } = useStatus();
  const [state, dispatch] = useReducer((s: ReturnType<typeof initialState>, a: Parameters<typeof reduce>[1]) => reduce(s, a, SCENE_COUNT), undefined, initialState);
  const [copied, setCopied] = useState<"idle" | "ok" | "failed">("idle");
  const scene = SCENES[state.index] ?? SCENES[0];

  // Auto-advance: one timer per scene; restarts on manual navigation, stops when paused.
  useEffect(() => {
    if (!state.playing) return;
    const t = setTimeout(() => dispatch({ type: "tick" }), AUTO_ADVANCE_MS);
    return () => clearTimeout(t);
  }, [state.index, state.playing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const action = keyToAction(e.key);
      if (action === null) return;
      if (action === "exit") {
        exit();
        return;
      }
      // Let a focused button handle Space itself to avoid a double toggle.
      if (action.type === "toggle" && e.target instanceof HTMLElement && e.target.tagName === "BUTTON") return;
      e.preventDefault();
      dispatch(action);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const copy = useCallback(async () => {
    setCopied((await copyText(buildNarrationScript())) ? "ok" : "failed");
    setTimeout(() => setCopied("idle"), 2500);
  }, []);

  if (scene === undefined) return null;
  const pct = Math.round(progressFraction(state.index, SCENE_COUNT) * 100);

  return (
    <div className="presentation" role="dialog" aria-label="Presentation Mode">
      <header className="pres-top">
        <div className="pres-brand">RelayMesh</div>
        <div className="pres-progress-text" aria-live="polite">
          Scene {state.index + 1} of {SCENE_COUNT}
        </div>
        <div className="pres-spacer" />
        <button type="button" className="btn" onClick={() => void copy()}>
          {copied === "ok" ? "Narration copied" : copied === "failed" ? "Copy failed" : "Copy narration script"}
        </button>
        <button type="button" className="btn" onClick={exit}>
          Exit (Esc)
        </button>
      </header>
      <div className="pres-bar" role="progressbar" aria-valuemin={1} aria-valuemax={SCENE_COUNT} aria-valuenow={state.index + 1}>
        <div className="pres-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      <main className="pres-stage" key={scene.id}>
        <div className="pres-heading">
          <h2>{scene.title}</h2>
          <span className={`tag ${scene.label === "Live data" ? "tag-success" : "tag-info"}`}>{scene.label}</span>
        </div>
        <div className="pres-visual">
          <SceneDiagram scene={scene.id} />
          {scene.id === "reliability" && <ReliabilityScene />}
          {scene.id === "architecture" && <ArchitectureScene />}
          {scene.label === "Live data" && (
            <section className="pres-live" aria-label="Live data from GET /status">
              <h3>Live from GET /status</h3>
              <LivePanel scene={scene.id} snapshots={snapshots} />
              <p className="pres-note">The diagram above is illustrative. Only this panel shows real values.</p>
            </section>
          )}
        </div>
        <p className="pres-caption">{scene.caption}</p>
      </main>

      <footer className="pres-controls">
        <button type="button" className="btn" onClick={() => dispatch({ type: "prev" })} disabled={state.index === 0}>
          Previous
        </button>
        <button type="button" className="btn btn-primary" onClick={() => dispatch({ type: "toggle" })} aria-pressed={state.playing}>
          {state.playing ? "Pause" : "Play"}
        </button>
        <button type="button" className="btn" onClick={() => dispatch({ type: "next" })} disabled={state.index === SCENE_COUNT - 1}>
          Next
        </button>
        <span className="pres-auto">{state.playing ? `Auto-advance on (${AUTO_ADVANCE_MS / 1000}s per scene)` : "Auto-advance off"}</span>
        <div className="pres-dots">
          {SCENES.map((s, i) => (
            <button
              key={s.id}
              type="button"
              className={`pres-dot${i === state.index ? " pres-dot-on" : ""}`}
              aria-label={`Go to scene ${i + 1}: ${s.title}`}
              onClick={() => dispatch({ type: "goto", index: i })}
            />
          ))}
        </div>
      </footer>
    </div>
  );
}
