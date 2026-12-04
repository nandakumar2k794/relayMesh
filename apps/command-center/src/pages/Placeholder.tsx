import { hashFor } from "../nav.js";

/** Minimal stand-in for pages built in later tasks. Intentionally not styled like a feature. */
export function Placeholder({ name, task }: { name: string; task: number }) {
  return (
    <section className="placeholder">
      <h2>{name}</h2>
      <p>Not built yet. Scheduled for task {task} of the Command Center plan.</p>
      <a className="link" href={hashFor("overview")}>
        Back to Overview
      </a>
    </section>
  );
}
