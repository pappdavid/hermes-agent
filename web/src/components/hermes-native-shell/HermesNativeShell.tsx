import { Activity, Menu, Radio, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import type { StatusResponse } from "@/lib/api";
import { cn } from "@/lib/utils";

interface HermesNativeStatusBandProps {
  appLabel: string;
  mobileOpen: boolean;
  onOpenNavigation: () => void;
  routeLabel: string;
  status: StatusResponse | null;
}

function formatRuntimeTimestamp(value?: string | null): string {
  if (!value) return "Awaiting signal";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Awaiting signal";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

/** Shared command/status band. Kept route-agnostic so plugins receive it too. */
export function HermesNativeStatusBand({
  appLabel,
  mobileOpen,
  onOpenNavigation,
  routeLabel,
  status,
}: HermesNativeStatusBandProps) {
  const online = status?.gateway_running === true;
  const authLabel = status
    ? status.auth_required
      ? "Nous gated"
      : "Local session"
    : "Checking access";
  const updatedLabel = formatRuntimeTimestamp(status?.gateway_updated_at);

  return (
    <header className="hermes-native-status-band">
      <div className="hermes-native-status-primary">
        <button
          type="button"
          className="hermes-native-menu"
          onClick={onOpenNavigation}
          aria-label="Open navigation"
          aria-expanded={mobileOpen}
          aria-controls="app-sidebar"
        >
          <Menu className="h-4 w-4" />
        </button>
        <div className="min-w-0">
          <p className="hermes-native-kicker">{appLabel} / native operations</p>
          <h1 className="hermes-native-route-title">{routeLabel}</h1>
        </div>
        <div className="hermes-native-runtime" role="status">
          <Radio className={cn("h-3.5 w-3.5", online ? "text-emerald-400" : "text-amber-300")} />
          <span>{online ? "System online" : "System checking"}</span>
        </div>
      </div>

      <div className="hermes-native-command-strip" aria-label="Hermes runtime context">
        <RuntimeDatum
          icon={<Activity className="h-3.5 w-3.5" />}
          label="Gateway"
          value={online ? "Alive" : status?.gateway_state || "Checking"}
          tone={online ? "success" : "warning"}
        />
        <RuntimeDatum label="Active sessions" value={String(status?.active_sessions ?? 0)} />
        <RuntimeDatum label="Last signal" value={updatedLabel} />
        <RuntimeDatum label="Build" value={status?.version ? `v${status.version}` : "Unknown"} />
        <RuntimeDatum
          icon={<ShieldCheck className="h-3.5 w-3.5" />}
          label="Access"
          value={authLabel}
        />
      </div>
    </header>
  );
}

function RuntimeDatum({
  icon,
  label,
  tone,
  value,
}: {
  icon?: ReactNode;
  label: string;
  tone?: "success" | "warning";
  value: string;
}) {
  return (
    <div className="hermes-native-runtime-datum">
      {icon}
      <span className="hermes-native-runtime-label">{label}</span>
      <strong
        className={cn(
          "hermes-native-runtime-value",
          tone === "success" && "text-emerald-300",
          tone === "warning" && "text-amber-300",
        )}
      >
        {value}
      </strong>
    </div>
  );
}

interface HermesNativeContentFrameProps {
  children: ReactNode;
  chat: boolean;
  docs: boolean;
  route: string;
}

/** Stable page chrome around every built-in and plugin route. */
export function HermesNativeContentFrame({
  children,
  chat,
  docs,
  route,
}: HermesNativeContentFrameProps) {
  return (
    <div
      data-native-route={route}
      className={cn(
        "hermes-native-content-frame",
        chat && "hermes-native-content-frame--chat",
        docs && "hermes-native-content-frame--docs",
      )}
    >
      <div className="hermes-native-content-grid">{children}</div>
    </div>
  );
}
