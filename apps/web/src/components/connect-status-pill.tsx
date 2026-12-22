import {
  connectStatusClass,
  getConnectStatusLabel,
} from "@/lib/connect-shared";
import type { ConnectStatusKind } from "@/lib/connect-shared";

export function ConnectStatusPill({
  kind,
  status,
}: {
  kind: ConnectStatusKind;
  status: string;
}) {
  return (
    <span
      className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${connectStatusClass(status)}`}
    >
      {getConnectStatusLabel(status, kind)}
    </span>
  );
}
