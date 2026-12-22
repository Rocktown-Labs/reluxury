import {
  connectStatusClass,
  getConnectStatusLabel,
} from "@/lib/connect-shared";

export function ConnectStatusPill({
  label,
  status,
}: {
  label?: string;
  status: string;
}) {
  return (
    <span
      className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${connectStatusClass(status)}`}
    >
      {label ?? getConnectStatusLabel(status)}
    </span>
  );
}
