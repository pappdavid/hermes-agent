import type { ComponentType } from "react";
import {
  BarChart3,
  BookOpen,
  Clock,
  Cpu,
  FileText,
  FolderOpen,
  History,
  Columns3,
  KeyRound,
  MessageSquare,
  Package,
  Plug,
  Puzzle,
  Radio,
  Settings,
  ShieldCheck,
  Terminal,
  Users,
  Webhook,
  Wrench,
} from "lucide-react";

export interface NavItem {
  icon: ComponentType<{ className?: string }>;
  label: string;
  labelKey?: string;
  path: string;
}

interface BuiltInNavOptions {
  embeddedChat: boolean;
  showTokenAnalytics: boolean;
}

const CHAT_NAV_ITEM: NavItem = {
  path: "/chat",
  labelKey: "chat",
  label: "Chat",
  icon: Terminal,
};

const BUILTIN_NAV_REST: NavItem[] = [
  {
    path: "/sessions",
    labelKey: "sessions",
    label: "Sessions",
    icon: MessageSquare,
  },
  {
    path: "/kanban",
    label: "Kanban",
    icon: Columns3,
  },
  { path: "/files", label: "Files", icon: FolderOpen },
  {
    path: "/analytics",
    labelKey: "analytics",
    label: "Analytics",
    icon: BarChart3,
  },
  {
    path: "/models",
    labelKey: "models",
    label: "Models",
    icon: Cpu,
  },
  { path: "/logs", labelKey: "logs", label: "Logs", icon: FileText },
  { path: "/cron", labelKey: "cron", label: "Cron", icon: Clock },
  { path: "/cron/results", label: "Cron Results", icon: History },
  { path: "/skills", labelKey: "skills", label: "Skills", icon: Package },
  { path: "/plugins", labelKey: "plugins", label: "Plugins", icon: Puzzle },
  { path: "/mcp", label: "MCP", icon: Plug },
  { path: "/channels", label: "Channels", icon: Radio },
  { path: "/webhooks", label: "Webhooks", icon: Webhook },
  { path: "/pairing", label: "Pairing", icon: ShieldCheck },
  { path: "/profiles", labelKey: "profiles", label: "Profiles", icon: Users },
  { path: "/config", labelKey: "config", label: "Config", icon: Settings },
  { path: "/env", labelKey: "keys", label: "Keys", icon: KeyRound },
  { path: "/system", label: "System", icon: Wrench },
  {
    path: "/docs",
    labelKey: "documentation",
    label: "Documentation",
    icon: BookOpen,
  },
];

export function getBuiltInNavItems({
  embeddedChat,
  showTokenAnalytics,
}: BuiltInNavOptions): NavItem[] {
  const items = embeddedChat
    ? [CHAT_NAV_ITEM, ...BUILTIN_NAV_REST]
    : BUILTIN_NAV_REST;

  return showTokenAnalytics
    ? items
    : items.filter((item) => item.path !== "/analytics");
}

/** Parent list pages should not remain active when a dedicated child is open. */
export function requiresExactNavMatch(path: string): boolean {
  return path === "/sessions" || path === "/cron" || path === "/kanban";
}
