import app from "../../package.json" with { type: "json" };

export function buildMoneiUserAgent(): string {
  return `MONEI/Calcom/${app.version} (Node ${process.version})`;
}
