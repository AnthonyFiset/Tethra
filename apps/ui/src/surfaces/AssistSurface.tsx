import { AssistSettingsPanel } from "../components/AssistSettingsModal";
import { SurfaceShell } from "./SurfaceShell";

export function AssistSurface({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged?: () => void;
}): React.JSX.Element {
  return (
    <SurfaceShell
      title="Assist"
      description="Add a provider to turn Assist on. Until one is saved, the terminal shows a setup prompt instead of a request that cannot run."
      onClose={onClose}
    >
      <AssistSettingsPanel embedded onChanged={onChanged} />
    </SurfaceShell>
  );
}
