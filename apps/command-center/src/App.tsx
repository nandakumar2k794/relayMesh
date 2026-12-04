import { Shell } from "./components/Shell.js";
import { useRoute, type RouteId } from "./nav.js";
import { MessageConsole } from "./pages/MessageConsole.js";
import { Overview } from "./pages/Overview.js";
import { Presentation } from "./pages/Presentation.js";
import { TestingLab } from "./pages/TestingLab.js";
import { Topology } from "./pages/Topology.js";
import { StatusProvider } from "./state/StatusProvider.js";

function Page({ route }: { route: RouteId }) {
  switch (route) {
    case "overview":
      return <Overview />;
    case "topology":
      return <Topology />;
    case "console":
      return <MessageConsole />;
    case "lab":
      return <TestingLab />;
    case "presentation":
      return <Presentation />;
  }
}

export function App() {
  const route = useRoute();
  return (
    <StatusProvider>
      <Shell route={route}>
        <Page route={route} />
      </Shell>
    </StatusProvider>
  );
}
