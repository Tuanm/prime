// A device's tunnel, as the gateway sees one: the lease is only for a member that is connected, so an end-to-end test that makes a member
// take the lease first opens the tunnel the member's space would hold, and keeps it alive as the space does.
export async function openTunnel(base: string, deviceId: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(base.replace(/^http/i, "ws") + "/device/ws/" + encodeURIComponent(deviceId), { headers: { "x-device-token": token } } as never);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("the tunnel of " + deviceId + " did not open")), 30_000);
    ws.addEventListener("open", () => (clearTimeout(t), resolve()), { once: true });
    ws.addEventListener("error", () => (clearTimeout(t), reject(new Error("the tunnel of " + deviceId + " failed to open"))), { once: true });
  });
  // The object tells the registry after it has accepted the socket, so the device is listed as online a moment after the open.
  await Bun.sleep(1_000);
  const beat = setInterval(() => {
    try {
      ws.send(JSON.stringify({ type: "keepalive" }));
    } catch {
      clearInterval(beat);
    }
  }, 20_000);
  ws.addEventListener("close", () => clearInterval(beat));
  return ws;
}
